import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { adapterRegistry } from './adapters.js';
import { config } from './config.js';
import { getDb } from './db.js';
import { nowIso, sha256 } from './id.js';
import { verifyStoredPackages, type PackageIntegrityFinding } from './packages.js';

type JsonRecord = Record<string, unknown>;

export interface BackupResult {
  backupId: string;
  databaseFile: string;
  manifestFile: string;
  databaseHash: string;
  objectCount: number;
  verified: boolean;
  createdAt: string;
}

export interface BackupIntegrityFinding extends JsonRecord {
  code: string;
  severity: 'high' | 'medium';
  resource_type: 'backup';
  resource_id: string;
  message: string;
  expected_sha256?: string;
  actual_sha256?: string;
}

export interface BackupVerification extends JsonRecord {
  artifact_type: 'backup';
  artifact_id: string;
  backup_id: string;
  valid: boolean;
  checked_at: string;
  findings: BackupIntegrityFinding[];
}

interface BackupManifestObject {
  path: string;
  sha256: string;
  bytes: number;
}

interface BackupManifest {
  schema_version: string;
  backup_id: string;
  tenant_id?: string;
  created_at: string;
  database: { filename: string; sha256: string; bytes: number };
  object_store_name?: string;
  objects: BackupManifestObject[];
}

function listFiles(root: string): string[] {
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
    if (entry.isSymbolicLink()) return [];
    const absolute = path.join(root, entry.name);
    return entry.isDirectory() ? listFiles(absolute) : entry.isFile() ? [absolute] : [];
  });
}

function pathWithin(root: string, relative: string): string | null {
  if (!relative || path.isAbsolute(relative) || relative.includes('\0')) return null;
  const absoluteRoot = path.resolve(root);
  const absolute = path.resolve(absoluteRoot, ...relative.replaceAll('\\', '/').split('/'));
  return absolute === absoluteRoot || absolute.startsWith(`${absoluteRoot}${path.sep}`) ? absolute : null;
}

function manifestPath(input: string): string {
  if (fs.existsSync(input)) {
    const stats = fs.statSync(input);
    return stats.isDirectory() ? path.join(input, 'manifest.json') : input;
  }
  return path.join(config.backupPath, input, 'manifest.json');
}

function parseManifest(input: string): { path: string; manifest?: BackupManifest; error?: string } {
  const resolved = manifestPath(input);
  if (!fs.existsSync(resolved)) return { path: resolved, error: 'Backup manifest is missing.' };
  try {
    const value = JSON.parse(fs.readFileSync(resolved, 'utf8')) as BackupManifest;
    if (!value || typeof value !== 'object' || Array.isArray(value)
      || value.schema_version !== '1.0.0' || typeof value.backup_id !== 'string'
      || !value.database || typeof value.database.filename !== 'string'
      || typeof value.database.sha256 !== 'string' || !Number.isSafeInteger(value.database.bytes)
      || !Array.isArray(value.objects)) {
      return { path: resolved, error: 'Backup manifest schema is invalid.' };
    }
    return { path: resolved, manifest: value };
  } catch (error) {
    return { path: resolved, error: error instanceof Error ? error.message : String(error) };
  }
}

export function verifyBackup(input: string): BackupVerification {
  const checkedAt = nowIso();
  const parsed = parseManifest(input);
  const backupId = parsed.manifest?.backup_id || path.basename(path.dirname(parsed.path)) || String(input);
  const findings: BackupIntegrityFinding[] = [];
  const finding = (code: string, message: string, details: Partial<BackupIntegrityFinding> = {}): void => {
    findings.push({
      code, severity: 'high', resource_type: 'backup', resource_id: backupId, message, ...details,
    });
  };
  if (!parsed.manifest) {
    finding('BACKUP_MANIFEST_INVALID', parsed.error || 'Backup manifest is invalid.');
    return { artifact_type: 'backup', artifact_id: backupId, backup_id: backupId, valid: false, checked_at: checkedAt, findings };
  }
  const { manifest } = parsed;
  const backupDir = path.dirname(parsed.path);
  const databaseFile = pathWithin(backupDir, manifest.database.filename);
  if (!databaseFile) {
    finding('BACKUP_PATH_INVALID', 'The database path escapes the backup directory.');
  } else if (!fs.existsSync(databaseFile)) {
    finding('BACKUP_DATABASE_MISSING', 'The backup database file is missing.');
  } else {
    let regularDatabase = false;
    try {
      const stats = fs.lstatSync(databaseFile);
      regularDatabase = stats.isFile() && !stats.isSymbolicLink();
      if (!regularDatabase) throw new Error('The backup database path is not a regular file.');
      const actualHash = sha256(fs.readFileSync(databaseFile));
      if (stats.size !== manifest.database.bytes || actualHash !== manifest.database.sha256) {
        finding('BACKUP_DATABASE_HASH_INVALID', 'The backup database failed manifest hash verification.', {
          expected_sha256: manifest.database.sha256,
          actual_sha256: actualHash,
          expected_bytes: manifest.database.bytes,
          actual_bytes: stats.size,
        });
      }
    } catch (error) {
      finding('BACKUP_DATABASE_HASH_INVALID', error instanceof Error ? error.message : String(error));
    }
    if (regularDatabase) {
      let probe: DatabaseSync | undefined;
      try {
        probe = new DatabaseSync(databaseFile, { readOnly: true });
        const integrity = probe.prepare('PRAGMA integrity_check').get() as Record<string, unknown>;
        const smoke = probe.prepare('SELECT count(*) AS count FROM documents').get() as { count: number };
        const versions = probe.prepare('SELECT object_path, content_hash FROM document_versions').all() as Array<{ object_path: string; content_hash: string }>;
        const manifestObjects = new Map(manifest.objects.filter(Boolean).map((entry) => [entry.path, entry]));
        for (const version of versions) {
          const entry = manifestObjects.get(version.object_path.replaceAll('\\', '/'));
          if (!entry) finding('BACKUP_REFERENCE_MISSING', 'A document version references an object absent from the manifest.', { object_path: version.object_path });
          else if (entry.sha256 !== version.content_hash) finding('BACKUP_REFERENCE_HASH_INVALID', 'Document version and object hashes disagree.', { object_path: version.object_path });
        }
        if (!Object.values(integrity).includes('ok') || smoke.count < 0) {
          finding('BACKUP_DATABASE_INTEGRITY_INVALID', 'SQLite integrity verification failed.');
        }
      } catch (error) {
        finding('BACKUP_DATABASE_INTEGRITY_INVALID', error instanceof Error ? error.message : String(error));
      } finally {
        try { probe?.close(); } catch { /* integrity finding above is sufficient */ }
      }
    }
  }
  const seen = new Set<string>();
  for (const entry of manifest.objects) {
    if (!entry || typeof entry.path !== 'string' || typeof entry.sha256 !== 'string'
      || !Number.isSafeInteger(entry.bytes) || entry.bytes < 0 || seen.has(entry.path)) {
      finding('BACKUP_OBJECT_MANIFEST_INVALID', 'A backup object manifest entry is invalid or duplicated.');
      continue;
    }
    seen.add(entry.path);
    const objectFile = pathWithin(path.join(backupDir, 'objects'), entry.path);
    if (!objectFile) {
      finding('BACKUP_PATH_INVALID', `Object path ${entry.path} escapes the backup directory.`, { object_path: entry.path });
      continue;
    }
    if (!fs.existsSync(objectFile)) {
      finding('BACKUP_OBJECT_MISSING', `Backup object ${entry.path} is missing.`, { object_path: entry.path });
      continue;
    }
    try {
      const stats = fs.lstatSync(objectFile);
      if (!stats.isFile() || stats.isSymbolicLink()) throw new Error('The backup object is not a regular file.');
      const actualHash = sha256(fs.readFileSync(objectFile));
      if (stats.size !== entry.bytes || actualHash !== entry.sha256) {
        finding('BACKUP_OBJECT_HASH_INVALID', `Backup object ${entry.path} failed manifest hash verification.`, {
          object_path: entry.path,
          expected_sha256: entry.sha256,
          actual_sha256: actualHash,
          expected_bytes: entry.bytes,
          actual_bytes: stats.size,
        });
      }
    } catch (error) {
      finding('BACKUP_OBJECT_HASH_INVALID', error instanceof Error ? error.message : String(error), {
        object_path: entry.path,
        expected_sha256: entry.sha256,
      });
    }
  }
  const objectsRoot = path.join(backupDir, 'objects');
  for (const absolute of listFiles(objectsRoot)) {
    const relative = path.relative(objectsRoot, absolute).replaceAll('\\', '/');
    if (!seen.has(relative)) {
      finding('BACKUP_OBJECT_UNLISTED', `Backup object ${relative} is not covered by the manifest.`, {
        object_path: relative,
      });
    }
  }
  return {
    artifact_type: 'backup', artifact_id: backupId, backup_id: backupId,
    valid: findings.length === 0, checked_at: checkedAt, findings,
  };
}

export function createBackup(tenantId?: string): BackupResult {
  const db = getDb();
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  const createdAt = nowIso();
  const backupId = `${createdAt.replace(/[.:]/g, '-')}-${sha256(`${tenantId || 'all'}:${createdAt}`).slice(0, 8)}`;
  const backupDir = path.join(config.backupPath, backupId);
  fs.mkdirSync(backupDir, { recursive: true });
  const databaseFile = path.join(backupDir, 'paikp.sqlite');
  fs.copyFileSync(config.databasePath, databaseFile, fs.constants.COPYFILE_EXCL);
  const databaseHash = sha256(fs.readFileSync(databaseFile));
  const objectStoreName = adapterRegistry.selectedName('objectStore');
  const objectStore = adapterRegistry.resolve('objectStore');
  const objectEntries = objectStore.list().map((metadata) => {
    const content = objectStore.read(metadata.key);
    const destination = pathWithin(path.join(backupDir, 'objects'), metadata.key);
    if (!destination) throw new Error(`Object-store key escapes the backup directory: ${metadata.key}`);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.writeFileSync(destination, content, { flag: 'wx' });
    return { path: metadata.key, sha256: sha256(content), bytes: content.byteLength };
  });
  const manifest: BackupManifest = {
    schema_version: '1.0.0',
    backup_id: backupId,
    ...(tenantId ? { tenant_id: tenantId } : {}),
    created_at: createdAt,
    database: { filename: 'paikp.sqlite', sha256: databaseHash, bytes: fs.statSync(databaseFile).size },
    object_store_name: objectStoreName,
    objects: objectEntries,
  };
  const manifestFile = path.join(backupDir, 'manifest.json');
  fs.writeFileSync(manifestFile, JSON.stringify(manifest, null, 2), { flag: 'wx' });
  const verification = verifyBackup(manifestFile);
  return {
    backupId, databaseFile, manifestFile, databaseHash, objectCount: objectEntries.length,
    verified: verification.valid, createdAt,
  };
}

export function listBackups(tenantId?: string): Array<Record<string, unknown>> {
  if (!fs.existsSync(config.backupPath)) return [];
  return fs.readdirSync(config.backupPath, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(config.backupPath, entry.name, 'manifest.json'))
    .filter((manifest) => fs.existsSync(manifest))
    .flatMap((manifest) => {
      try { return [JSON.parse(fs.readFileSync(manifest, 'utf8')) as Record<string, unknown>]; } catch { return []; }
    })
    .filter((manifest) => !tenantId || manifest.tenant_id === tenantId)
    .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
}

export interface StoredArtifactSweep extends JsonRecord {
  valid: boolean;
  checked_at: string;
  checked: number;
  artifacts: Array<BackupVerification | JsonRecord>;
  findings: Array<BackupIntegrityFinding | PackageIntegrityFinding>;
}

export function verifyStoredArtifacts(tenantId?: string): StoredArtifactSweep {
  const checkedAt = nowIso();
  const backups = fs.existsSync(config.backupPath)
    ? fs.readdirSync(config.backupPath, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(config.backupPath, entry.name, 'manifest.json'))
      .filter((entry) => {
        if (!tenantId) return true;
        const parsed = parseManifest(entry);
        // A malformed manifest cannot be trusted as its own routing index. Include
        // it so corruption is visible instead of silently disappearing from a sweep.
        return !parsed.manifest || parsed.manifest.tenant_id === tenantId;
      })
      .map(verifyBackup)
    : [];
  const packages = verifyStoredPackages(tenantId);
  const artifacts = [...backups, ...packages];
  const findings = artifacts.flatMap((artifact) => artifact.findings as Array<BackupIntegrityFinding | PackageIntegrityFinding>);
  return { valid: findings.length === 0, checked_at: checkedAt, checked: artifacts.length, artifacts, findings };
}

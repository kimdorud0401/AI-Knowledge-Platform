import fs from 'node:fs';
import path from 'node:path';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { config } from './config.js';
import { getDb } from './db.js';
import { id, nowIso, sha256 } from './id.js';
import { configuredTenantKeyResolver } from './enterprise.js';

export interface AuditInput {
  tenantId: string;
  principalId: string;
  action: string;
  resourceType?: string;
  resourceId?: string;
  decision?: 'allow' | 'deny' | 'error';
  correlationId: string;
  details?: Record<string, unknown>;
  policyId?: string;
  policyVersion?: string;
}

const AUDIT_EXPORT_FORMAT = 'paikp.audit.worm.v1' as const;
const AUDIT_EXPORT_SIGNATURE_ALGORITHM = 'HMAC-SHA256' as const;
const EMPTY_HMAC = '0'.repeat(64);

interface AuditExportRow extends Record<string, unknown> {
  seq: number;
  id: string;
  tenant_id: string;
  previous_hash: string;
  entry_hash: string;
  created_at: string;
}

export interface AuditExportRange {
  from?: string;
  to?: string;
}

export interface AuditExportManifest {
  format: typeof AUDIT_EXPORT_FORMAT;
  tenant_id: string;
  created_at: string;
  range: {
    from: string | null;
    to: string | null;
    from_seq: number | null;
    to_seq: number | null;
  };
  actual_range: {
    from: string | null;
    to: string | null;
    from_seq: number | null;
    to_seq: number | null;
  };
  row_count: number;
  content_sha256: string;
  key_reference: string;
  key_version: number;
  signature_algorithm: typeof AUDIT_EXPORT_SIGNATURE_ALGORITHM;
  signature_hmac: string;
  signature: {
    algorithm: typeof AUDIT_EXPORT_SIGNATURE_ALGORITHM;
    key_reference: string;
    key_version: number;
    hmac: string;
  };
}

export interface AuditExportDocument {
  rows: AuditExportRow[];
  manifest: AuditExportManifest;
}

export interface AuditExportVerification {
  valid: boolean;
  checked: number;
  brokenAt?: string;
  reason?: string;
  manifest?: AuditExportManifest;
}

interface TenantSigningKey {
  keyReference: string;
  keyVersion: number;
  key: Buffer;
}

export interface PersistedAuditExport {
  id: string;
  path: string;
  filename: string;
  content: Buffer;
}

function tenantSigningKey(
  tenantId: string,
  requested?: { keyReference: string; keyVersion: number },
): TenantSigningKey {
  const row = getDb().prepare('SELECT encryption_key_ref, key_version FROM tenants WHERE id = ?')
    .get(tenantId) as { encryption_key_ref: string; key_version: number } | undefined;
  const keyReference = requested?.keyReference || row?.encryption_key_ref || `tenant:${tenantId}`;
  const keyVersion = requested?.keyVersion || Number(row?.key_version || 1);
  const key = configuredTenantKeyResolver(keyReference, keyVersion);
  if (!key) throw new Error(`Tenant signing key ${keyReference} version ${keyVersion} is unavailable.`);
  const domainSeparatedKey = createHmac('sha256', Buffer.from(key))
    .update(`paikp.audit.worm.v1\0${tenantId}\0${keyReference}\0${keyVersion}`, 'utf8').digest();
  return { keyReference, keyVersion, key: domainSeparatedKey };
}

function hmac(content: string | Buffer, key: Buffer): string {
  return createHmac('sha256', key).update(content).digest('hex');
}

function rowCanonical(row: Record<string, unknown>): string {
  return JSON.stringify({
    auditId: row.id,
    tenantId: row.tenant_id,
    principalId: row.principal_id,
    action: row.action,
    resourceType: row.resource_type,
    resourceId: row.resource_id,
    decision: row.decision,
    correlationId: row.correlation_id,
    details: row.details_json,
    previousHash: row.previous_hash,
    createdAt: row.created_at,
  });
}

function unsignedExportBytes(serialized: string): { bytes: Buffer; signature: string } | null {
  const topLevel = [...serialized.matchAll(/"signature_hmac":"([a-f0-9]{64})"/gu)];
  const nested = [...serialized.matchAll(/"hmac":"([a-f0-9]{64})"/gu)];
  if (topLevel.length !== 1 || nested.length !== 1 || topLevel[0][1] !== nested[0][1]) return null;
  const signature = topLevel[0][1];
  const unsigned = serialized
    .replace(/"signature_hmac":"[a-f0-9]{64}"/u, `"signature_hmac":"${EMPTY_HMAC}"`)
    .replace(/"hmac":"[a-f0-9]{64}"/u, `"hmac":"${EMPTY_HMAC}"`);
  return { bytes: Buffer.from(unsigned, 'utf8'), signature };
}

// Append order stays authoritative when the wall clock moves backward.
function auditTimeBounds(rows: AuditExportRow[]): {from: string | null; to: string | null} {
  return rows.reduce<{from: string | null; to: string | null}>((range, row) => ({
    from: range.from === null || row.created_at < range.from ? row.created_at : range.from,
    to: range.to === null || row.created_at > range.to ? row.created_at : range.to,
  }), {from: null, to: null});
}
/**
 * Creates a finalized, append-only audit export. The response bytes are
 * covered verbatim by the tenant-key HMAC after replacing only the two
 * fixed-width signature fields with zero placeholders.
 */
export function createAuditExport(tenantId: string, range: AuditExportRange = {}): Buffer {
  const sourceChain = verifyAuditChain(tenantId);
  if (!sourceChain.valid) {
    throw new Error(`Audit chain is invalid at ${sourceChain.brokenAt || 'an unknown row'}; export refused.`);
  }
  const clauses = ['tenant_id = ?'];
  const parameters: string[] = [tenantId];
  if (range.from) { clauses.push('created_at >= ?'); parameters.push(range.from); }
  if (range.to) { clauses.push('created_at <= ?'); parameters.push(range.to); }
  const rows = getDb().prepare(`SELECT * FROM audit_log WHERE ${clauses.join(' AND ')} ORDER BY seq ASC`)
    .all(...parameters) as AuditExportRow[];
  const signingKey = tenantSigningKey(tenantId);
  const first = rows[0];
  const last = rows.at(-1);
  const times = auditTimeBounds(rows);
  const manifest: AuditExportManifest = {
    format: AUDIT_EXPORT_FORMAT,
    tenant_id: tenantId,
    created_at: nowIso(),
    range: {
      from: range.from || times.from,
      to: range.to || times.to,
      from_seq: first?.seq ?? null,
      to_seq: last?.seq ?? null,
    },
    actual_range: {
      from: times.from,
      to: times.to,
      from_seq: first?.seq ?? null,
      to_seq: last?.seq ?? null,
    },
    row_count: rows.length,
    content_sha256: sha256(JSON.stringify(rows)),
    key_reference: signingKey.keyReference,
    key_version: signingKey.keyVersion,
    signature_algorithm: AUDIT_EXPORT_SIGNATURE_ALGORITHM,
    signature_hmac: EMPTY_HMAC,
    signature: {
      algorithm: AUDIT_EXPORT_SIGNATURE_ALGORITHM,
      key_reference: signingKey.keyReference,
      key_version: signingKey.keyVersion,
      hmac: EMPTY_HMAC,
    },
  };
  const unsigned = JSON.stringify({ rows, manifest } satisfies AuditExportDocument);
  const signature = hmac(unsigned, signingKey.key);
  return Buffer.from(unsigned
    .replace(`"signature_hmac":"${EMPTY_HMAC}"`, `"signature_hmac":"${signature}"`)
    .replace(`"hmac":"${EMPTY_HMAC}"`, `"hmac":"${signature}"`), 'utf8');
}

/** Alias retained for callers that describe the operation rather than the artifact. */
export const exportAuditLog = createAuditExport;

/** Finalizes an export with exclusive-create semantics so an existing artifact is never overwritten. */
export function writeAuditExport(tenantId: string, range: AuditExportRange = {}): PersistedAuditExport {
  const content = createAuditExport(tenantId, range);
  const exportId = id('aex');
  const filename = `${exportId}.json`;
  const exportDirectory = path.join(config.dataDir, 'audit-exports', sha256(tenantId).slice(0, 24));
  fs.mkdirSync(exportDirectory, { recursive: true });
  const exportPath = path.join(exportDirectory, filename);
  fs.writeFileSync(exportPath, content, { flag: 'wx', mode: 0o440 });
  return { id: exportId, path: exportPath, filename, content };
}

/**
 * Verifies the tenant HMAC, manifest, row digests, and all chain links within
 * an exported range. Malformed input is reported as invalid rather than thrown.
 */
export function verifyAuditExport(
  content: string | Buffer | Uint8Array,
  expectedTenantId?: string,
): AuditExportVerification {
  const serialized = typeof content === 'string' ? content : Buffer.from(content).toString('utf8');
  let document: AuditExportDocument;
  try {
    document = JSON.parse(serialized) as AuditExportDocument;
  } catch {
    return { valid: false, checked: 0, reason: 'EXPORT_MALFORMED' };
  }
  if (!document || !Array.isArray(document.rows) || !document.manifest || typeof document.manifest !== 'object') {
    return { valid: false, checked: 0, reason: 'EXPORT_MALFORMED' };
  }
  const { rows, manifest } = document;
  if (manifest.format !== AUDIT_EXPORT_FORMAT
    || manifest.signature_algorithm !== AUDIT_EXPORT_SIGNATURE_ALGORITHM
    || manifest.signature?.algorithm !== AUDIT_EXPORT_SIGNATURE_ALGORITHM
    || typeof manifest.tenant_id !== 'string'
    || (expectedTenantId !== undefined && manifest.tenant_id !== expectedTenantId)
    || !Number.isSafeInteger(manifest.key_version)
    || manifest.key_version < 1
    || manifest.signature?.key_reference !== manifest.key_reference
    || manifest.signature?.key_version !== manifest.key_version
    || manifest.signature?.hmac !== manifest.signature_hmac) {
    return { valid: false, checked: 0, reason: 'MANIFEST_INVALID' };
  }
  const unsigned = unsignedExportBytes(serialized);
  if (!unsigned) return { valid: false, checked: 0, reason: 'SIGNATURE_INVALID' };
  let key: TenantSigningKey;
  try {
    key = tenantSigningKey(manifest.tenant_id, {
      keyReference: manifest.key_reference,
      keyVersion: manifest.key_version,
    });
  } catch {
    return { valid: false, checked: 0, reason: 'SIGNING_KEY_UNAVAILABLE' };
  }
  const expected = Buffer.from(hmac(unsigned.bytes, key.key), 'hex');
  const supplied = Buffer.from(unsigned.signature, 'hex');
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
    return { valid: false, checked: 0, reason: 'SIGNATURE_INVALID' };
  }
  if (manifest.row_count !== rows.length || manifest.content_sha256 !== sha256(JSON.stringify(rows))) {
    return { valid: false, checked: 0, reason: 'CONTENT_INVALID', manifest };
  }
  const first = rows[0];
  const last = rows.at(-1);
  const actualRange = manifest.actual_range;
  const times = auditTimeBounds(rows);
  if (!actualRange
    || actualRange.from !== times.from
    || actualRange.to !== times.to
    || actualRange.from_seq !== (first?.seq ?? null)
    || actualRange.to_seq !== (last?.seq ?? null)
    || manifest.range?.from_seq !== (first?.seq ?? null)
    || manifest.range?.to_seq !== (last?.seq ?? null)
    || (manifest.range?.from !== null && rows.some((row) => row.created_at < manifest.range.from!))
    || (manifest.range?.to !== null && rows.some((row) => row.created_at > manifest.range.to!))) {
    return { valid: false, checked: 0, reason: 'RANGE_INVALID', manifest };
  }
  let previousHash = first?.previous_hash;
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    if (!row || row.tenant_id !== manifest.tenant_id
      || (index > 0 && row.previous_hash !== previousHash)
      || sha256(rowCanonical(row)) !== row.entry_hash) {
      return { valid: false, checked: index, brokenAt: String(row?.id || index), reason: 'AUDIT_CHAIN_INVALID', manifest };
    }
    previousHash = row.entry_hash;
  }
  return { valid: true, checked: rows.length, manifest };
}

export function appendAudit(input: AuditInput): string {
  const db = getDb();
  const previous = db.prepare('SELECT entry_hash FROM audit_log WHERE tenant_id = ? ORDER BY seq DESC LIMIT 1')
    .get(input.tenantId) as { entry_hash?: string } | undefined;
  const auditId = id('aud');
  const createdAt = nowIso();
  const previousHash = previous?.entry_hash || 'GENESIS';
  const details = JSON.stringify(input.details || {});
  const canonical = JSON.stringify({
    auditId,
    tenantId: input.tenantId,
    principalId: input.principalId,
    action: input.action,
    resourceType: input.resourceType || null,
    resourceId: input.resourceId || null,
    decision: input.decision || 'allow',
    correlationId: input.correlationId,
    details,
    previousHash,
    createdAt,
  });
  const entryHash = sha256(canonical);
  db.prepare(`INSERT INTO audit_log
    (id, tenant_id, principal_id, action, resource_type, resource_id, decision, policy_id, policy_version,
     correlation_id, details_json, previous_hash, entry_hash, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(
      auditId, input.tenantId, input.principalId, input.action, input.resourceType || null,
      input.resourceId || null, input.decision || 'allow', input.policyId || 'knowledge-access',
      input.policyVersion || '1.1.0', input.correlationId, details, previousHash, entryHash, createdAt,
    );
  return auditId;
}

export function verifyAuditChain(tenantId: string): { valid: boolean; checked: number; brokenAt?: string } {
  const rows = getDb().prepare('SELECT * FROM audit_log WHERE tenant_id = ? ORDER BY seq ASC').all(tenantId) as Record<string, unknown>[];
  const checkpoint = getDb().prepare(`SELECT last_deleted_hash FROM audit_retention_checkpoints
    WHERE tenant_id = ?`).get(tenantId) as { last_deleted_hash: string } | undefined;
  let previousHash = checkpoint && rows[0]?.previous_hash === checkpoint.last_deleted_hash
    ? checkpoint.last_deleted_hash
    : 'GENESIS';
  for (const row of rows) {
    if (row.previous_hash !== previousHash) return { valid: false, checked: rows.indexOf(row), brokenAt: String(row.id) };
    if (sha256(rowCanonical(row)) !== row.entry_hash) return { valid: false, checked: rows.indexOf(row), brokenAt: String(row.id) };
    previousHash = String(row.entry_hash);
  }
  return { valid: true, checked: rows.length };
}

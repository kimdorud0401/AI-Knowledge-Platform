import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { getDb, transaction } from './db.js';
import { id, nowIso, sha256 } from './id.js';

type JsonRecord = Record<string, unknown>;

interface PackageLockEntry extends JsonRecord {
  version?: string;
  integrity?: string;
  dependencies?: Record<string, string>;
}

interface PackageLock extends JsonRecord {
  name?: string;
  version?: string;
  lockfileVersion?: number;
  packages?: Record<string, PackageLockEntry>;
  dependencies?: Record<string, PackageLockEntry>;
}

export type LockfileInput = string | Buffer | PackageLock;

export interface SbomDependency {
  name: string;
  version: string;
  integrity: string;
  integrity_hash: string;
}

export interface SbomLite {
  format: 'sbom-lite';
  format_version: 1;
  source: string;
  package: { name: string; version: string };
  lockfile_version: number;
  dependencies: SbomDependency[];
  content_sha256: string;
}

export interface StoredSbomAttestation {
  id: string;
  tenant_id: string;
  attestation_type: 'sbom-lite';
  source_path: string;
  content_json: string;
  content_sha256: string;
  created_at: string;
  updated_at: string;
  sbom: SbomLite;
}

export interface SupplyChainFinding extends JsonRecord {
  code: string;
  severity: 'high' | 'medium';
  resource_type: 'sbom' | 'dependency' | 'model_registry' | 'prompt' | 'tool_schema';
  resource_id: string;
  message: string;
  expected_sha256?: string;
  actual_sha256?: string;
}

export interface SbomVerification {
  valid: boolean;
  expected_sha256: string;
  actual_sha256: string;
  findings: SupplyChainFinding[];
  expected: SbomLite;
  actual: SbomLite;
}

export interface SupplyChainVerification {
  valid: boolean;
  ok: boolean;
  verified_at: string;
  attestation_id: string;
  sbom: SbomVerification;
  findings: SupplyChainFinding[];
}

interface ToolCatalogEntry extends JsonRecord {
  name: string;
  version?: string;
  inputSchema?: unknown;
  outputSchema?: unknown;
}

interface ToolSchemaRecord {
  tenant_id: string;
  name: string;
  version: string;
  schema_json: string;
  content_sha256: string;
  created_at: string;
  updated_at: string;
}

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as JsonRecord;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

/** Matches the deterministic SQLite function used by the registry insert triggers. */
export function registryContentSha256(...parts: unknown[]): string {
  return sha256(JSON.stringify(parts));
}

export function modelRegistryContentSha256(row: JsonRecord): string {
  return registryContentSha256(
    String(row.name),
    String(row.kind),
    String(row.endpoint),
    String(row.capabilities_json),
    String(row.cost_json),
    String(row.data_policy),
  );
}

export function promptContentSha256(row: JsonRecord): string {
  return registryContentSha256(
    String(row.name),
    Number(row.version),
    String(row.body),
    String(row.variables_json),
    String(row.evaluation_json),
  );
}

export function toolSchemaContentSha256(row: Pick<ToolSchemaRecord, 'name' | 'version' | 'schema_json'>): string {
  return registryContentSha256(row.name, row.version, row.schema_json);
}

function readJsonInput(input: LockfileInput): { value: PackageLock; source: string } {
  if (Buffer.isBuffer(input)) {
    return { value: JSON.parse(input.toString('utf8')) as PackageLock, source: 'package-lock.json' };
  }
  if (typeof input === 'string') {
    const trimmed = input.trim();
    if (trimmed.startsWith('{')) {
      return { value: JSON.parse(trimmed) as PackageLock, source: 'package-lock.json' };
    }
    return { value: JSON.parse(fs.readFileSync(input, 'utf8')) as PackageLock, source: path.basename(input) };
  }
  return { value: input, source: 'package-lock.json' };
}

function sbomPayload(sbom: Omit<SbomLite, 'content_sha256'> | SbomLite): Omit<SbomLite, 'content_sha256'> {
  return {
    format: 'sbom-lite',
    format_version: 1,
    source: sbom.source,
    package: { name: sbom.package.name, version: sbom.package.version },
    lockfile_version: Number(sbom.lockfile_version),
    dependencies: sbom.dependencies.map((dependency) => ({
      name: dependency.name,
      version: dependency.version,
      integrity: dependency.integrity,
      integrity_hash: dependency.integrity_hash || dependency.integrity,
    })).sort((left, right) => left.name.localeCompare(right.name)),
  };
}

function withSbomHash(sbom: Omit<SbomLite, 'content_sha256'> | SbomLite): SbomLite {
  const payload = sbomPayload(sbom);
  return { ...payload, content_sha256: sha256(canonicalJson(payload)) };
}

export function generateSbom(lockfile: LockfileInput = path.join(config.rootDir, 'package-lock.json')): SbomLite {
  const { value: lock, source } = readJsonInput(lockfile);
  const root = lock.packages?.[''] || {};
  const declared = root.dependencies && typeof root.dependencies === 'object'
    ? root.dependencies
    : lock.dependencies || {};
  const dependencies = Object.keys(declared).sort().map((name): SbomDependency => {
    const entry = lock.packages?.[`node_modules/${name}`] || lock.dependencies?.[name] || {};
    const version = typeof entry.version === 'string' ? entry.version : String(declared[name] || 'unknown');
    const integrity = typeof entry.integrity === 'string' && entry.integrity
      ? entry.integrity
      : `sha256-${sha256(canonicalJson(entry))}`;
    return { name, version, integrity, integrity_hash: integrity };
  });
  return withSbomHash({
    format: 'sbom-lite',
    format_version: 1,
    source,
    package: {
      name: String(root.name || lock.name || ''),
      version: String(root.version || lock.version || ''),
    },
    lockfile_version: Number(lock.lockfileVersion || 0),
    dependencies,
  });
}

export const generateSbomLite = generateSbom;

function isSbom(value: unknown): value is SbomLite {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value)
    && Array.isArray((value as JsonRecord).dependencies)
    && ((value as JsonRecord).format === 'sbom-lite' || (value as JsonRecord).format_version === 1));
}

function embeddedSbom(value: unknown): SbomLite | undefined {
  if (isSbom(value)) return value;
  if (!value || typeof value !== 'object' || Array.isArray(value) || Buffer.isBuffer(value)) return undefined;
  const record = value as JsonRecord;
  if (typeof record.content_json === 'string') {
    const parsed = JSON.parse(record.content_json) as unknown;
    if (isSbom(parsed)) return parsed;
  }
  return isSbom(record.sbom) ? record.sbom : undefined;
}

function sbomFromAttestation(input: SbomLite | StoredSbomAttestation | LockfileInput): SbomLite {
  if (typeof input === 'object' && input !== null && !Buffer.isBuffer(input)) {
    const embedded = embeddedSbom(input);
    if (embedded) return embedded;
  }
  if (typeof input === 'string') {
    const trimmed = input.trim();
    const parsed = trimmed.startsWith('{')
      ? JSON.parse(trimmed) as unknown
      : JSON.parse(fs.readFileSync(input, 'utf8')) as unknown;
    const embedded = embeddedSbom(parsed);
    if (embedded) return embedded;
  }
  return generateSbom(input as LockfileInput);
}

export function verifySbom(
  storedAttestation: SbomLite | StoredSbomAttestation | LockfileInput,
  currentLockfile: SbomLite | LockfileInput = path.join(config.rootDir, 'package-lock.json'),
): SbomVerification {
  const expected = sbomFromAttestation(storedAttestation);
  const actual = isSbom(currentLockfile) ? withSbomHash(currentLockfile) : generateSbom(currentLockfile);
  const expectedComputed = withSbomHash(expected);
  const findings: SupplyChainFinding[] = [];
  const storedColumnHash = storedAttestation && typeof storedAttestation === 'object'
    && !Buffer.isBuffer(storedAttestation) && 'attestation_type' in storedAttestation
    ? String((storedAttestation as StoredSbomAttestation).content_sha256 || '') : undefined;

  if (storedColumnHash !== undefined && storedColumnHash !== expected.content_sha256) {
    findings.push({
      code: 'SBOM_STORED_HASH_MISMATCH', severity: 'high', resource_type: 'sbom', resource_id: expected.source,
      message: 'The stored attestation hash does not match the embedded SBOM hash.',
      expected_sha256: storedColumnHash, actual_sha256: expected.content_sha256,
    });
  }

  if (expected.content_sha256 !== expectedComputed.content_sha256) {
    findings.push({
      code: 'SBOM_ATTESTATION_HASH_MISMATCH', severity: 'high', resource_type: 'sbom', resource_id: expected.source,
      message: 'The stored SBOM content does not match its attested SHA-256.',
      expected_sha256: expected.content_sha256, actual_sha256: expectedComputed.content_sha256,
    });
  }

  const expectedByName = new Map(expected.dependencies.map((dependency) => [dependency.name, dependency]));
  const actualByName = new Map(actual.dependencies.map((dependency) => [dependency.name, dependency]));
  for (const [name, dependency] of expectedByName) {
    const current = actualByName.get(name);
    if (!current) {
      findings.push({
        code: 'SBOM_DEPENDENCY_MISSING', severity: 'high', resource_type: 'dependency', resource_id: name,
        message: `Attested dependency ${name} is missing from the current lockfile.`,
        expected_sha256: dependency.integrity_hash,
      });
      continue;
    }
    if (current.version !== dependency.version || current.integrity_hash !== dependency.integrity_hash) {
      findings.push({
        code: 'SBOM_DEPENDENCY_DRIFT', severity: 'high', resource_type: 'dependency', resource_id: name,
        message: `Dependency ${name} no longer matches the stored version and integrity attestation.`,
        expected_sha256: dependency.integrity_hash, actual_sha256: current.integrity_hash,
        expected_version: dependency.version, actual_version: current.version,
      });
    }
  }
  for (const [name, dependency] of actualByName) {
    if (expectedByName.has(name)) continue;
    findings.push({
      code: 'SBOM_DEPENDENCY_ADDED', severity: 'medium', resource_type: 'dependency', resource_id: name,
      message: `Dependency ${name} was added after the stored attestation.`, actual_sha256: dependency.integrity_hash,
    });
  }
  if (expectedComputed.content_sha256 !== actual.content_sha256 && findings.length === 0) {
    findings.push({
      code: 'SBOM_METADATA_DRIFT', severity: 'high', resource_type: 'sbom', resource_id: actual.source,
      message: 'The current lockfile metadata no longer matches the stored SBOM attestation.',
      expected_sha256: expectedComputed.content_sha256, actual_sha256: actual.content_sha256,
    });
  }
  return {
    valid: findings.length === 0,
    expected_sha256: expected.content_sha256,
    actual_sha256: actual.content_sha256,
    findings,
    expected,
    actual,
  };
}

function serializeAttestation(row: Omit<StoredSbomAttestation, 'sbom'>): StoredSbomAttestation {
  return { ...row, sbom: JSON.parse(row.content_json) as SbomLite };
}

export function getStoredSbomAttestation(tenantId: string): StoredSbomAttestation | null {
  const row = getDb().prepare(`SELECT * FROM supply_chain_attestations
    WHERE tenant_id = ? AND attestation_type = 'sbom-lite'`).get(tenantId) as Omit<StoredSbomAttestation, 'sbom'> | undefined;
  return row ? serializeAttestation(row) : null;
}

export function storeSbomAttestation(
  tenantId: string,
  input: SbomLite | LockfileInput = path.join(config.rootDir, 'package-lock.json'),
  sourcePath = path.join(config.rootDir, 'package-lock.json'),
): StoredSbomAttestation {
  const sbom = isSbom(input) ? withSbomHash(input) : generateSbom(input);
  const createdAt = nowIso();
  const attestationId = id('att');
  getDb().prepare(`INSERT OR IGNORE INTO supply_chain_attestations
    (id, tenant_id, attestation_type, source_path, content_json, content_sha256, created_at, updated_at)
    VALUES (?, ?, 'sbom-lite', ?, ?, ?, ?, ?)`)
    .run(attestationId, tenantId, sourcePath, canonicalJson(sbom), sbom.content_sha256, createdAt, createdAt);
  return getStoredSbomAttestation(tenantId)!;
}

export const createSbomAttestation = storeSbomAttestation;

export function ensureSbomAttestation(
  tenantId: string,
  lockfile: LockfileInput = path.join(config.rootDir, 'package-lock.json'),
): StoredSbomAttestation {
  return getStoredSbomAttestation(tenantId) || storeSbomAttestation(tenantId, lockfile,
    typeof lockfile === 'string' && !lockfile.trim().startsWith('{') ? lockfile : 'package-lock.json');
}

function readToolCatalog(catalogPath: string): ToolCatalogEntry[] {
  const parsed = JSON.parse(fs.readFileSync(catalogPath, 'utf8')) as { tools?: ToolCatalogEntry[] };
  return Array.isArray(parsed.tools) ? parsed.tools : [];
}

function normalizedToolSchema(tool: ToolCatalogEntry): Pick<ToolSchemaRecord, 'name' | 'version' | 'schema_json'> {
  return {
    name: String(tool.name),
    version: String(tool.version || '1.0.0'),
    schema_json: canonicalJson({ inputSchema: tool.inputSchema || {}, outputSchema: tool.outputSchema || {} }),
  };
}

export function toolDefinitionContentSha256(tool: JsonRecord): string {
  return toolSchemaContentSha256(normalizedToolSchema(tool as ToolCatalogEntry));
}

export function registerToolSchemaAttestations(tenantId: string, catalogPath = config.toolCatalogPath): number {
  const tools = readToolCatalog(catalogPath).map(normalizedToolSchema);
  const timestamp = nowIso();
  return transaction((db) => {
    let inserted = 0;
    const statement = db.prepare(`INSERT OR IGNORE INTO tool_schema_registry
      (tenant_id, name, version, schema_json, content_sha256, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`);
    for (const tool of tools) {
      const result = statement.run(
        tenantId, tool.name, tool.version, tool.schema_json, toolSchemaContentSha256(tool), timestamp, timestamp,
      );
      inserted += Number(result.changes);
    }
    return inserted;
  });
}

function mismatchFinding(
  resourceType: 'model_registry' | 'prompt' | 'tool_schema',
  resourceId: string,
  expected: string,
  actual: string,
): SupplyChainFinding {
  return {
    code: 'REGISTRY_CONTENT_HASH_MISMATCH', severity: 'high', resource_type: resourceType, resource_id: resourceId,
    message: `${resourceType} entry ${resourceId} no longer matches its recorded content SHA-256.`,
    expected_sha256: expected, actual_sha256: actual,
  };
}

export function verifyRegistryIntegrity(tenantId: string, catalogPath = config.toolCatalogPath): SupplyChainFinding[] {
  const findings: SupplyChainFinding[] = [];
  const models = getDb().prepare('SELECT * FROM model_registry WHERE tenant_id = ?').all(tenantId) as JsonRecord[];
  for (const model of models) {
    const actual = modelRegistryContentSha256(model);
    if (String(model.content_sha256 || '') !== actual) {
      findings.push(mismatchFinding('model_registry', String(model.id), String(model.content_sha256 || ''), actual));
    }
  }
  const prompts = getDb().prepare('SELECT * FROM prompts WHERE tenant_id = ?').all(tenantId) as JsonRecord[];
  for (const prompt of prompts) {
    const actual = promptContentSha256(prompt);
    if (String(prompt.content_sha256 || '') !== actual) {
      findings.push(mismatchFinding('prompt', String(prompt.id), String(prompt.content_sha256 || ''), actual));
    }
  }

  const expectedTools = new Map<string, Pick<ToolSchemaRecord, 'name' | 'version' | 'schema_json'>>(
    readToolCatalog(catalogPath).map((tool) => {
    const normalized = normalizedToolSchema(tool);
    return [`${normalized.name}@${normalized.version}`, normalized] as const;
    }),
  );
  const registered = getDb().prepare('SELECT * FROM tool_schema_registry WHERE tenant_id = ?')
    .all(tenantId) as unknown as ToolSchemaRecord[];
  for (const tool of registered) {
    const key = `${tool.name}@${tool.version}`;
    const actual = toolSchemaContentSha256(tool);
    if (tool.content_sha256 !== actual) {
      findings.push(mismatchFinding('tool_schema', key, tool.content_sha256, actual));
    }
    const expected = expectedTools.get(key);
    if (!expected) {
      findings.push({
        code: 'TOOL_SCHEMA_CATALOG_MISSING', severity: 'high', resource_type: 'tool_schema', resource_id: key,
        message: `Registered tool schema ${key} is no longer present in the build catalog.`,
        expected_sha256: tool.content_sha256,
      });
    } else if (expected.schema_json !== tool.schema_json) {
      findings.push({
        code: 'TOOL_SCHEMA_DRIFT', severity: 'high', resource_type: 'tool_schema', resource_id: key,
        message: `Tool schema ${key} no longer matches the build catalog.`,
        expected_sha256: toolSchemaContentSha256(tool),
        actual_sha256: toolSchemaContentSha256(expected),
      });
    }
  }
  const registeredKeys = new Set(registered.map((tool) => `${tool.name}@${tool.version}`));
  for (const [key, expected] of expectedTools) {
    if (registeredKeys.has(key)) continue;
    findings.push({
      code: 'TOOL_SCHEMA_ATTESTATION_MISSING', severity: 'high', resource_type: 'tool_schema', resource_id: key,
      message: `Tool schema ${key} has no stored build attestation.`,
      actual_sha256: toolSchemaContentSha256(expected),
    });
  }
  return findings;
}

export function verifySupplyChain(
  tenantId: string,
  options: { lockfile?: LockfileInput; toolCatalogPath?: string } = {},
): SupplyChainVerification {
  const lockfile = options.lockfile || path.join(config.rootDir, 'package-lock.json');
  const attestation = getStoredSbomAttestation(tenantId);
  const current = generateSbom(lockfile);
  const sbom = attestation ? verifySbom(attestation, lockfile) : {
    valid: false,
    expected_sha256: '',
    actual_sha256: current.content_sha256,
    findings: [{
      code: 'SBOM_ATTESTATION_MISSING', severity: 'high' as const, resource_type: 'sbom' as const,
      resource_id: current.source, message: 'No stored SBOM build attestation exists for this tenant.',
      actual_sha256: current.content_sha256,
    }],
    expected: current,
    actual: current,
  };
  const findings = [...sbom.findings, ...verifyRegistryIntegrity(tenantId, options.toolCatalogPath || config.toolCatalogPath)];
  return {
    valid: findings.length === 0,
    ok: findings.length === 0,
    verified_at: nowIso(),
    attestation_id: attestation?.id || '',
    sbom,
    findings,
  };
}

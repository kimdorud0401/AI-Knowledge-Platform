import { appendAudit } from './audit.js';
import { config } from './config.js';
import {
  decryptTenantField,
  deriveTenantKey,
  encryptTenantField,
  inspectTenantEncryptedField,
  isTenantEncryptedField,
  type TenantKeyResolver,
} from './crypto.js';
import { getDb, transaction } from './db.js';
import { id, nowIso } from './id.js';

type JsonRecord = Record<string, unknown>;
type RetentionClass = 'documents' | 'conversations' | 'audit_artifacts';

export interface RetentionPolicy {
  documents: { days: number };
  conversations: { days: number };
  audit_artifacts: { days: number };
}

interface TenantRow {
  id: string;
  name: string;
  settings_json: string;
  encryption_key_ref: string;
  key_version: number;
  quota_profile_json: string;
  feature_flags_json: string;
  status: 'active' | 'deleted';
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

interface LegalHoldRow {
  id: string;
  tenant_id: string;
  target_type: 'document' | 'conversation' | 'audit_range';
  target_id: string | null;
  range_start: string | null;
  range_end: string | null;
  reason: string;
  active: number;
  created_by: string;
  created_at: string;
  updated_at: string;
  released_by: string | null;
  released_at: string | null;
}

export interface LegalHoldRecord extends Omit<LegalHoldRow, 'active'> {
  active: boolean;
}

export class EnterpriseError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly title = 'Enterprise administration request failed',
  ) {
    super(message);
    this.name = 'EnterpriseError';
  }
}

const TENANT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const SECRET_FIELDS = [
  { table: 'model_registry', column: 'credential_ref', versionColumn: 'credential_key_version' },
  { table: 'agent_registry', column: 'credential_ref', versionColumn: 'credential_key_version' },
  { table: 'connectors', column: 'credential_ref', versionColumn: 'credential_key_version' },
  { table: 'webhooks', column: 'secret_ref', versionColumn: 'secret_key_version' },
] as const;

function parseJson<T>(value: string, fallback: T): T {
  try { return JSON.parse(value) as T; } catch { return fallback; }
}

function jsonRecord(value: unknown, field: string, fallback: JsonRecord = {}): JsonRecord {
  if (value === undefined) return { ...fallback };
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new EnterpriseError(400, `${field.toLocaleUpperCase()}_INVALID`, `${field} must be a JSON object.`);
  }
  try { return JSON.parse(JSON.stringify(value)) as JsonRecord; } catch {
    throw new EnterpriseError(400, `${field.toLocaleUpperCase()}_INVALID`, `${field} must be JSON serializable.`);
  }
}

function requiredString(value: unknown, code: string, field: string, maximum = 256): string {
  const normalized = typeof value === 'string' ? value.trim() : '';
  if (!normalized || normalized.length > maximum) {
    throw new EnterpriseError(400, code, `${field} must be a non-empty string of at most ${maximum} characters.`);
  }
  return normalized;
}

function validInstant(value: unknown, code: string, field: string): string {
  const raw = requiredString(value, code, field, 64);
  const instant = new Date(raw);
  if (!Number.isFinite(instant.getTime())) throw new EnterpriseError(400, code, `${field} must be a valid date-time.`);
  return instant.toISOString();
}

export function defaultRetentionPolicy(): RetentionPolicy {
  return {
    documents: { days: config.documentRetentionDays },
    conversations: { days: config.conversationRetentionDays },
    audit_artifacts: { days: config.auditArtifactRetentionDays },
  };
}

function retentionDays(value: unknown, field: RetentionClass, fallback: number): number {
  const raw = value && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonRecord).days
    : value;
  if (raw === undefined) return fallback;
  const days = Number(raw);
  if (!Number.isSafeInteger(days) || days < 0 || days > 36_500) {
    throw new EnterpriseError(400, 'RETENTION_POLICY_INVALID', `${field}.days must be an integer from 0 to 36500.`);
  }
  return days;
}

export function normalizeRetentionPolicy(value: unknown, fallback = defaultRetentionPolicy()): RetentionPolicy {
  if (value === undefined) return structuredClone(fallback);
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new EnterpriseError(400, 'RETENTION_POLICY_INVALID', 'retention must be an object keyed by artifact class.');
  }
  const source = value as JsonRecord;
  const auditValue = source.audit_artifacts ?? source.audit ?? source.auditArtifacts;
  return {
    documents: { days: retentionDays(source.documents, 'documents', fallback.documents.days) },
    conversations: { days: retentionDays(source.conversations, 'conversations', fallback.conversations.days) },
    audit_artifacts: { days: retentionDays(auditValue, 'audit_artifacts', fallback.audit_artifacts.days) },
  };
}

function normalizeQuotaProfile(value: unknown): JsonRecord {
  if (value === undefined) return { name: 'default' };
  if (typeof value === 'string') return { name: requiredString(value, 'QUOTA_PROFILE_INVALID', 'quota_profile', 120) };
  return jsonRecord(value, 'quota_profile');
}

function normalizeFeatureFlags(value: unknown): JsonRecord {
  if (value === undefined) return {};
  return jsonRecord(value, 'feature_flags');
}

function serializeTenant(row: TenantRow): JsonRecord {
  const settings = parseJson<JsonRecord>(row.settings_json, {});
  const retention = normalizeRetentionPolicy(settings.retention, defaultRetentionPolicy());
  return {
    id: row.id,
    name: row.name,
    settings: { ...settings, retention },
    encryption_key_reference: row.encryption_key_ref,
    encryption_key_ref: row.encryption_key_ref,
    key_version: Number(row.key_version),
    retention_defaults: retention,
    quota_profile: parseJson<JsonRecord>(row.quota_profile_json, { name: 'default' }),
    feature_flags: parseJson<JsonRecord>(row.feature_flags_json, {}),
    status: row.status,
    created_at: row.created_at,
    updated_at: row.updated_at || row.created_at,
    deleted_at: row.deleted_at,
  };
}

function featureFlagRows(flags: JsonRecord): Array<{
  name: string;
  enabled: boolean;
  environment: string;
  profile: string;
  percentage: number | null;
  stage: string | null;
}> {
  return Object.entries(flags).map(([name, raw]) => {
    if (!name.trim()) throw new EnterpriseError(400, 'FEATURE_FLAGS_INVALID', 'Feature flag names must be non-empty.');
    if (typeof raw === 'boolean') {
      return { name, enabled: raw, environment: '*', profile: '*', percentage: null, stage: null };
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new EnterpriseError(400, 'FEATURE_FLAGS_INVALID', `Feature flag ${name} must be boolean or an object.`);
    }
    const record = raw as JsonRecord;
    const percentage = record.percentage == null ? null : Number(record.percentage);
    if (percentage !== null && (!Number.isInteger(percentage) || percentage < 0 || percentage > 100)) {
      throw new EnterpriseError(400, 'FEATURE_FLAGS_INVALID', `Feature flag ${name} percentage must be 0 to 100.`);
    }
    return {
      name,
      enabled: record.enabled === undefined ? true : Boolean(record.enabled),
      environment: String(record.environment || '*'),
      profile: String(record.profile || '*'),
      percentage,
      stage: record.stage == null ? null : String(record.stage),
    };
  });
}

function upsertFeatureFlags(tenantId: string, flags: JsonRecord, changedAt: string): void {
  const db = getDb();
  for (const flag of featureFlagRows(flags)) {
    db.prepare(`INSERT INTO feature_flags
      (id, tenant_id, environment, profile, name, enabled, percentage, stage, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(tenant_id, environment, profile, name) DO UPDATE SET
        enabled = excluded.enabled, percentage = excluded.percentage, stage = excluded.stage, updated_at = excluded.updated_at`)
      .run(id('flg'), tenantId, flag.environment, flag.profile, flag.name, flag.enabled ? 1 : 0,
        flag.percentage, flag.stage, changedAt, changedAt);
  }
}

export function createTenant(input: {
  tenantId: unknown;
  name: unknown;
  settings?: unknown;
  encryptionKeyReference?: unknown;
  retention?: unknown;
  quotaProfile?: unknown;
  featureFlags?: unknown;
  principalId: string;
  correlationId: string;
}): JsonRecord {
  const tenantId = requiredString(input.tenantId, 'TENANT_ID_REQUIRED', 'id', 64);
  if (!TENANT_ID_PATTERN.test(tenantId)) {
    throw new EnterpriseError(400, 'TENANT_ID_INVALID', 'id must contain only letters, numbers, dots, underscores, or hyphens.');
  }
  const name = requiredString(input.name, 'TENANT_NAME_REQUIRED', 'name', 200);
  const encryptionKeyReference = requiredString(
    input.encryptionKeyReference ?? `tenant:${tenantId}`,
    'ENCRYPTION_KEY_REFERENCE_REQUIRED',
    'encryption_key_reference',
  );
  const settings = jsonRecord(input.settings, 'settings');
  const retention = normalizeRetentionPolicy(input.retention ?? settings.retention);
  settings.retention = retention;
  const quotaProfile = normalizeQuotaProfile(input.quotaProfile);
  const featureFlags = normalizeFeatureFlags(input.featureFlags);
  const createdAt = nowIso();

  return transaction((db) => {
    if (db.prepare('SELECT 1 FROM tenants WHERE id = ?').get(tenantId)) {
      throw new EnterpriseError(409, 'TENANT_ALREADY_EXISTS', 'A tenant with this id already exists.');
    }
    db.prepare(`INSERT INTO tenants
      (id, name, settings_json, encryption_key_ref, key_version, quota_profile_json,
       feature_flags_json, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, 1, ?, ?, 'active', ?, ?)`)
      .run(tenantId, name, JSON.stringify(settings), encryptionKeyReference,
        JSON.stringify(quotaProfile), JSON.stringify(featureFlags), createdAt, createdAt);
    upsertFeatureFlags(tenantId, featureFlags, createdAt);
    appendAudit({
      tenantId,
      principalId: input.principalId,
      action: 'tenant.create',
      resourceType: 'tenant',
      resourceId: tenantId,
      correlationId: input.correlationId,
      details: {
        retention,
        quota_profile: quotaProfile,
        feature_flag_names: Object.keys(featureFlags).sort(),
        encryption_key_reference: encryptionKeyReference,
        key_version: 1,
      },
    });
    return serializeTenant(db.prepare('SELECT * FROM tenants WHERE id = ?').get(tenantId) as unknown as TenantRow);
  });
}

export function listTenants(): JsonRecord[] {
  return (getDb().prepare('SELECT * FROM tenants ORDER BY created_at, id').all() as unknown as TenantRow[]).map(serializeTenant);
}

export function getTenant(tenantId: string): JsonRecord | null {
  const row = getDb().prepare('SELECT * FROM tenants WHERE id = ?').get(tenantId) as unknown as TenantRow | undefined;
  return row ? serializeTenant(row) : null;
}

export function updateTenant(input: {
  tenantId: string;
  patch: JsonRecord;
  principalId: string;
  correlationId: string;
}): JsonRecord {
  const row = getDb().prepare('SELECT * FROM tenants WHERE id = ?').get(input.tenantId) as unknown as TenantRow | undefined;
  if (!row) throw new EnterpriseError(404, 'TENANT_NOT_FOUND', 'The tenant was not found.');
  if (row.status === 'deleted') throw new EnterpriseError(409, 'TENANT_DELETED', 'Deleted tenant settings cannot be changed.');
  const changedFields: string[] = [];
  let name = row.name;
  let settings = parseJson<JsonRecord>(row.settings_json, {});
  let quotaProfile = parseJson<JsonRecord>(row.quota_profile_json, { name: 'default' });
  let featureFlags = parseJson<JsonRecord>(row.feature_flags_json, {});
  if (input.patch.name !== undefined) {
    name = requiredString(input.patch.name, 'TENANT_NAME_REQUIRED', 'name', 200);
    changedFields.push('name');
  }
  if (input.patch.settings !== undefined) {
    settings = { ...settings, ...jsonRecord(input.patch.settings, 'settings') };
    changedFields.push('settings');
  }
  const retentionInput = input.patch.retention_defaults ?? input.patch.retention
    ?? (input.patch.settings && typeof input.patch.settings === 'object' && !Array.isArray(input.patch.settings)
      ? (input.patch.settings as JsonRecord).retention
      : undefined);
  if (retentionInput !== undefined) {
    settings.retention = normalizeRetentionPolicy(retentionInput, normalizeRetentionPolicy(settings.retention));
    changedFields.push('retention');
  } else {
    settings.retention = normalizeRetentionPolicy(settings.retention);
  }
  if (input.patch.quota_profile !== undefined) {
    quotaProfile = normalizeQuotaProfile(input.patch.quota_profile);
    changedFields.push('quota_profile');
  }
  if (input.patch.feature_flags !== undefined) {
    featureFlags = normalizeFeatureFlags(input.patch.feature_flags);
    changedFields.push('feature_flags');
  }
  if (changedFields.length === 0) throw new EnterpriseError(400, 'TENANT_PATCH_EMPTY', 'No supported tenant settings were supplied.');
  const updatedAt = nowIso();
  return transaction((db) => {
    db.prepare(`UPDATE tenants SET name = ?, settings_json = ?, quota_profile_json = ?,
      feature_flags_json = ?, updated_at = ? WHERE id = ? AND status = 'active'`)
      .run(name, JSON.stringify(settings), JSON.stringify(quotaProfile), JSON.stringify(featureFlags), updatedAt, input.tenantId);
    if (input.patch.feature_flags !== undefined) upsertFeatureFlags(input.tenantId, featureFlags, updatedAt);
    appendAudit({
      tenantId: input.tenantId,
      principalId: input.principalId,
      action: 'tenant.settings.update',
      resourceType: 'tenant',
      resourceId: input.tenantId,
      correlationId: input.correlationId,
      details: { changed_fields: [...new Set(changedFields)].sort(), retention: settings.retention },
    });
    return serializeTenant(db.prepare('SELECT * FROM tenants WHERE id = ?').get(input.tenantId) as unknown as TenantRow);
  });
}

function registryMaterial(keyReference: string, keyVersion: number): string | undefined {
  let parsed: unknown;
  try { parsed = JSON.parse(config.encryptionKeyRegistry) as unknown; } catch {
    throw new EnterpriseError(500, 'ENCRYPTION_KEY_REGISTRY_INVALID', 'PAIKP_KEY_REGISTRY is not valid JSON.');
  }
  if (Array.isArray(parsed)) {
    const entry = parsed.find((item) => item && typeof item === 'object'
      && String((item as JsonRecord).key_reference ?? (item as JsonRecord).keyReference) === keyReference
      && Number((item as JsonRecord).key_version ?? (item as JsonRecord).keyVersion) === keyVersion) as JsonRecord | undefined;
    const material = entry?.master_material ?? entry?.masterMaterial ?? entry?.material;
    return material == null ? undefined : String(material);
  }
  if (!parsed || typeof parsed !== 'object') return undefined;
  const record = parsed as JsonRecord;
  const direct = record[`${keyReference}@${keyVersion}`];
  if (direct != null) return String(direct);
  const byReference = record[keyReference];
  if (byReference && typeof byReference === 'object' && !Array.isArray(byReference)) {
    const material = (byReference as JsonRecord)[String(keyVersion)];
    return material == null ? undefined : String(material);
  }
  return undefined;
}

export const configuredTenantKeyResolver: TenantKeyResolver = (keyReference, keyVersion) => {
  const material = registryMaterial(keyReference, keyVersion) || config.encryptionMasterKey;
  if (!material) return undefined;
  return deriveTenantKey(material, keyReference, keyVersion);
};

function tenantKeyRow(tenantId: string): Pick<TenantRow, 'encryption_key_ref' | 'key_version'> {
  const row = getDb().prepare("SELECT encryption_key_ref, key_version FROM tenants WHERE id = ? AND status = 'active'")
    .get(tenantId) as Pick<TenantRow, 'encryption_key_ref' | 'key_version'> | undefined;
  // Legacy/demo tenants may predate ADM-001 registration. Give those rows a
  // stable version-1 derivation until an administrator creates the tenant.
  return row || { encryption_key_ref: `tenant:${tenantId}`, key_version: 1 };
}

export function encryptTenantSecret(tenantId: string, plaintext: string): { ciphertext: string; keyVersion: number } {
  const key = tenantKeyRow(tenantId);
  return {
    ciphertext: encryptTenantField(plaintext, {
      keyReference: key.encryption_key_ref,
      keyVersion: Number(key.key_version),
      resolveKey: configuredTenantKeyResolver,
      associatedData: tenantId,
    }),
    keyVersion: Number(key.key_version),
  };
}

export function decryptTenantSecret(tenantId: string, value: string | null): string | null {
  if (value == null || !isTenantEncryptedField(value)) return value;
  return decryptTenantField(value, { resolveKey: configuredTenantKeyResolver, associatedData: tenantId });
}

export function rotateTenantKey(input: {
  tenantId: string;
  newKeyReference?: unknown;
  newKeyVersion?: unknown;
  principalId: string;
  correlationId: string;
}): JsonRecord {
  const current = getDb().prepare('SELECT * FROM tenants WHERE id = ?').get(input.tenantId) as unknown as TenantRow | undefined;
  if (!current) throw new EnterpriseError(404, 'TENANT_NOT_FOUND', 'The tenant was not found.');
  if (current.status === 'deleted') throw new EnterpriseError(409, 'TENANT_DELETED', 'Deleted tenant keys cannot be rotated.');
  const newKeyReference = input.newKeyReference === undefined
    ? current.encryption_key_ref
    : requiredString(input.newKeyReference, 'ENCRYPTION_KEY_REFERENCE_REQUIRED', 'new_key_reference');
  const newKeyVersion = input.newKeyVersion === undefined ? Number(current.key_version) + 1 : Number(input.newKeyVersion);
  if (!Number.isSafeInteger(newKeyVersion) || newKeyVersion <= Number(current.key_version)) {
    throw new EnterpriseError(400, 'KEY_VERSION_INVALID', 'new_key_version must be greater than the current key version.');
  }
  if (!configuredTenantKeyResolver(newKeyReference, newKeyVersion)) {
    throw new EnterpriseError(503, 'ENCRYPTION_KEY_UNAVAILABLE', 'The requested new encryption key version is unavailable.');
  }
  const rotatedAt = nowIso();
  let secretsRotated = 0;
  transaction((db) => {
    const rotatedByPlaintext = new Map<string, string>();
    const rotateValue = (secret: string): string => {
      const plaintext = decryptTenantSecret(input.tenantId, secret);
      if (plaintext == null) return secret;
      const existing = rotatedByPlaintext.get(plaintext);
      if (existing) return existing;
      const ciphertext = encryptTenantField(plaintext, {
        keyReference: newKeyReference,
        keyVersion: newKeyVersion,
        resolveKey: configuredTenantKeyResolver,
        associatedData: input.tenantId,
      });
      rotatedByPlaintext.set(plaintext, ciphertext);
      return ciphertext;
    };
    for (const field of SECRET_FIELDS) {
      const rows = db.prepare(`SELECT id, ${field.column} AS secret FROM ${field.table}
        WHERE tenant_id = ? AND ${field.column} IS NOT NULL AND ${field.column} <> ''`).all(input.tenantId) as Array<{ id: string; secret: string }>;
      const update = db.prepare(`UPDATE ${field.table} SET ${field.column} = ?, ${field.versionColumn} = ? WHERE tenant_id = ? AND id = ?`);
      for (const row of rows) {
        update.run(rotateValue(row.secret), newKeyVersion, input.tenantId, row.id);
        secretsRotated += 1;
      }
    }
    const revokedRows = db.prepare(`SELECT credential_ref FROM revoked_credentials
      WHERE tenant_id = ?`).all(input.tenantId) as Array<{ credential_ref: string }>;
    for (const row of revokedRows) {
      db.prepare(`UPDATE revoked_credentials SET credential_ref = ?, credential_key_version = ?
        WHERE tenant_id = ? AND credential_ref = ?`)
        .run(rotateValue(row.credential_ref), newKeyVersion, input.tenantId, row.credential_ref);
      secretsRotated += 1;
    }
    db.prepare('UPDATE tenants SET encryption_key_ref = ?, key_version = ?, updated_at = ? WHERE id = ?')
      .run(newKeyReference, newKeyVersion, rotatedAt, input.tenantId);
    appendAudit({
      tenantId: input.tenantId,
      principalId: input.principalId,
      action: 'tenant.key.rotate',
      resourceType: 'tenant',
      resourceId: input.tenantId,
      correlationId: input.correlationId,
      details: {
        previous_key_reference: current.encryption_key_ref,
        previous_key_version: Number(current.key_version),
        key_reference: newKeyReference,
        key_version: newKeyVersion,
        secrets_rotated: secretsRotated,
      },
    });
  });
  return {
    tenant_id: input.tenantId,
    encryption_key_reference: newKeyReference,
    previous_key_version: Number(current.key_version),
    key_version: newKeyVersion,
    secrets_rotated: secretsRotated,
    rotated_at: rotatedAt,
  };
}

export function encryptedSecretMetadata(value: string): ReturnType<typeof inspectTenantEncryptedField> | null {
  return isTenantEncryptedField(value) ? inspectTenantEncryptedField(value) : null;
}

function serializeLegalHold(row: LegalHoldRow): LegalHoldRecord {
  return { ...row, active: Boolean(row.active) };
}

function normalizeHoldType(value: unknown): LegalHoldRow['target_type'] {
  const normalized = String(value || '').trim().toLocaleLowerCase().replaceAll('-', '_');
  if (normalized === 'audit') return 'audit_range';
  if (normalized === 'session') return 'conversation';
  if (!['document', 'conversation', 'audit_range'].includes(normalized)) {
    throw new EnterpriseError(400, 'LEGAL_HOLD_TARGET_INVALID', 'target_type must be document, conversation, or audit_range.');
  }
  return normalized as LegalHoldRow['target_type'];
}

export function putLegalHold(input: {
  tenantId: string;
  body: JsonRecord;
  principalId: string;
  correlationId: string;
}): LegalHoldRecord {
  const active = input.body.active === undefined
    ? !['released', 'lifted', 'inactive'].includes(String(input.body.status || '').toLocaleLowerCase())
    : Boolean(input.body.active);
  const holdIdValue = input.body.hold_id ?? input.body.id;
  if (!active) {
    const holdId = requiredString(holdIdValue, 'LEGAL_HOLD_ID_REQUIRED', 'hold_id', 160);
    const existing = getDb().prepare('SELECT * FROM legal_holds WHERE tenant_id = ? AND id = ?')
      .get(input.tenantId, holdId) as unknown as LegalHoldRow | undefined;
    if (!existing) throw new EnterpriseError(404, 'LEGAL_HOLD_NOT_FOUND', 'The legal hold was not found.');
    if (!existing.active) return serializeLegalHold(existing);
    const releasedAt = nowIso();
    return transaction((db) => {
      db.prepare(`UPDATE legal_holds SET active = 0, released_by = ?, released_at = ?, updated_at = ?
        WHERE tenant_id = ? AND id = ? AND active = 1`)
        .run(input.principalId, releasedAt, releasedAt, input.tenantId, holdId);
      appendAudit({
        tenantId: input.tenantId,
        principalId: input.principalId,
        action: 'legal_hold.release',
        resourceType: existing.target_type,
        resourceId: existing.target_id || holdId,
        correlationId: input.correlationId,
        details: { hold_id: holdId, range_start: existing.range_start, range_end: existing.range_end },
      });
      return serializeLegalHold(db.prepare('SELECT * FROM legal_holds WHERE tenant_id = ? AND id = ?')
        .get(input.tenantId, holdId) as unknown as LegalHoldRow);
    });
  }

  const targetType = normalizeHoldType(input.body.target_type ?? input.body.artifact_class ?? input.body.type);
  const reason = requiredString(input.body.reason, 'LEGAL_HOLD_REASON_REQUIRED', 'reason', 1_000);
  let targetId: string | null = null;
  let rangeStart: string | null = null;
  let rangeEnd: string | null = null;
  if (targetType === 'audit_range') {
    rangeStart = validInstant(input.body.range_start ?? input.body.from ?? input.body.audit_from, 'LEGAL_HOLD_RANGE_INVALID', 'range_start');
    rangeEnd = validInstant(input.body.range_end ?? input.body.to ?? input.body.audit_to, 'LEGAL_HOLD_RANGE_INVALID', 'range_end');
    if (rangeStart > rangeEnd) throw new EnterpriseError(400, 'LEGAL_HOLD_RANGE_INVALID', 'range_start must not be later than range_end.');
  } else {
    targetId = requiredString(
      input.body.target_id ?? input.body.document_id ?? input.body.conversation_id ?? input.body.session_id,
      'LEGAL_HOLD_TARGET_REQUIRED',
      'target_id',
      160,
    );
    const table = targetType === 'document' ? 'documents' : 'sessions';
    if (!getDb().prepare(`SELECT 1 FROM ${table} WHERE tenant_id = ? AND id = ?`).get(input.tenantId, targetId)) {
      throw new EnterpriseError(404, 'LEGAL_HOLD_TARGET_NOT_FOUND', 'The legal hold target was not found.');
    }
  }
  const existing = targetType === 'audit_range'
    ? getDb().prepare(`SELECT * FROM legal_holds WHERE tenant_id = ? AND target_type = 'audit_range'
        AND range_start = ? AND range_end = ? AND active = 1 LIMIT 1`).get(input.tenantId, rangeStart, rangeEnd)
    : getDb().prepare(`SELECT * FROM legal_holds WHERE tenant_id = ? AND target_type = ?
        AND target_id = ? AND active = 1 LIMIT 1`).get(input.tenantId, targetType, targetId);
  if (existing) return serializeLegalHold(existing as unknown as LegalHoldRow);
  const holdId = id('hold');
  const createdAt = nowIso();
  return transaction((db) => {
    db.prepare(`INSERT INTO legal_holds
      (id, tenant_id, target_type, target_id, range_start, range_end, reason, active,
       created_by, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`)
      .run(holdId, input.tenantId, targetType, targetId, rangeStart, rangeEnd, reason,
        input.principalId, createdAt, createdAt);
    appendAudit({
      tenantId: input.tenantId,
      principalId: input.principalId,
      action: 'legal_hold.place',
      resourceType: targetType,
      resourceId: targetId || holdId,
      correlationId: input.correlationId,
      details: { hold_id: holdId, reason, range_start: rangeStart, range_end: rangeEnd },
    });
    return serializeLegalHold(db.prepare('SELECT * FROM legal_holds WHERE tenant_id = ? AND id = ?')
      .get(input.tenantId, holdId) as unknown as LegalHoldRow);
  });
}

export function getActiveLegalHold(
  tenantId: string,
  targetType: 'document' | 'conversation' | 'audit_range',
  targetIdOrInstant: string,
): LegalHoldRecord | null {
  const row = targetType === 'audit_range'
    ? getDb().prepare(`SELECT * FROM legal_holds WHERE tenant_id = ? AND target_type = 'audit_range'
        AND active = 1 AND range_start <= ? AND range_end >= ? ORDER BY created_at LIMIT 1`)
      .get(tenantId, targetIdOrInstant, targetIdOrInstant)
    : getDb().prepare(`SELECT * FROM legal_holds WHERE tenant_id = ? AND target_type = ?
        AND target_id = ? AND active = 1 ORDER BY created_at LIMIT 1`)
      .get(tenantId, targetType, targetIdOrInstant);
  return row ? serializeLegalHold(row as unknown as LegalHoldRow) : null;
}

export function recordLegalHoldBlock(input: {
  tenantId: string;
  targetType: 'document' | 'conversation' | 'audit_range';
  targetId: string;
  holdId: string;
  principalId: string;
  correlationId: string;
  operation: string;
}): void {
  appendAudit({
    tenantId: input.tenantId,
    principalId: input.principalId,
    action: 'legal_hold.enforce',
    resourceType: input.targetType,
    resourceId: input.targetId,
    decision: 'deny',
    correlationId: input.correlationId,
    details: { hold_id: input.holdId, operation: input.operation, code: 'LEGAL_HOLD_ACTIVE' },
  });
}

export function tenantRetentionPolicy(tenantId: string): RetentionPolicy {
  const row = getDb().prepare('SELECT settings_json FROM tenants WHERE id = ?').get(tenantId) as { settings_json: string } | undefined;
  if (!row) return defaultRetentionPolicy();
  const settings = parseJson<JsonRecord>(row.settings_json, {});
  return normalizeRetentionPolicy(settings.retention);
}

function retentionCutoff(asOf: string, days: number): string {
  return new Date(Date.parse(asOf) - days * 24 * 60 * 60 * 1_000).toISOString();
}

export function sweepConversationRetention(input: {
  tenantId: string;
  asOf: string;
  principalId: string;
  correlationId: string;
}): { deleted: number; conversationIds: string[]; held: number } {
  const cutoff = retentionCutoff(input.asOf, tenantRetentionPolicy(input.tenantId).conversations.days);
  const rows = getDb().prepare('SELECT id FROM sessions WHERE tenant_id = ? AND created_at <= ? ORDER BY created_at, id')
    .all(input.tenantId, cutoff) as Array<{ id: string }>;
  const conversationIds: string[] = [];
  let held = 0;
  for (const row of rows) {
    const hold = getActiveLegalHold(input.tenantId, 'conversation', row.id);
    if (hold) { held += 1; continue; }
    transaction((db) => {
      db.prepare('DELETE FROM session_messages WHERE tenant_id = ? AND session_id = ?').run(input.tenantId, row.id);
      db.prepare('DELETE FROM context_packs WHERE tenant_id = ? AND session_id = ?').run(input.tenantId, row.id);
      db.prepare('DELETE FROM agent_delegations WHERE task_id IN (SELECT id FROM tasks WHERE tenant_id=? AND session_id=?)').run(input.tenantId, row.id);
      db.prepare('DELETE FROM tasks WHERE tenant_id = ? AND session_id = ?').run(input.tenantId, row.id);
      db.prepare('DELETE FROM tool_calls WHERE tenant_id = ? AND session_id = ?').run(input.tenantId, row.id);
      db.prepare('DELETE FROM agent_runs WHERE tenant_id = ? AND session_id = ?').run(input.tenantId, row.id);
      db.prepare('DELETE FROM sessions WHERE tenant_id = ? AND id = ?').run(input.tenantId, row.id);
      appendAudit({
        tenantId: input.tenantId,
        principalId: input.principalId,
        action: 'conversation.retention.delete',
        resourceType: 'conversation',
        resourceId: row.id,
        correlationId: input.correlationId,
        details: { retention_cutoff: cutoff },
      });
    });
    conversationIds.push(row.id);
  }
  return { deleted: conversationIds.length, conversationIds, held };
}

export function sweepAuditArtifactRetention(input: {
  tenantId: string;
  asOf: string;
  principalId: string;
  correlationId: string;
}): { deleted: number; held: number; lastDeletedSeq: number | null } {
  const cutoff = retentionCutoff(input.asOf, tenantRetentionPolicy(input.tenantId).audit_artifacts.days);
  const rows = getDb().prepare(`SELECT seq, id, entry_hash, created_at FROM audit_log
    WHERE tenant_id = ? ORDER BY seq`).all(input.tenantId) as Array<{
      seq: number;
      id: string;
      entry_hash: string;
      created_at: string;
    }>;
  const deletable: typeof rows = [];
  let held = 0;
  for (const row of rows) {
    if (row.created_at > cutoff) break;
    if (getActiveLegalHold(input.tenantId, 'audit_range', row.created_at)) {
      held += 1;
      break;
    }
    deletable.push(row);
  }
  if (deletable.length === 0) return { deleted: 0, held, lastDeletedSeq: null };
  const last = deletable.at(-1)!;
  transaction((db) => {
    db.prepare('DELETE FROM audit_log WHERE tenant_id = ? AND seq <= ?').run(input.tenantId, last.seq);
    db.prepare(`INSERT INTO audit_retention_checkpoints
      (tenant_id, last_deleted_seq, last_deleted_hash, deleted_count, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(tenant_id) DO UPDATE SET
        last_deleted_seq = excluded.last_deleted_seq,
        last_deleted_hash = excluded.last_deleted_hash,
        deleted_count = audit_retention_checkpoints.deleted_count + excluded.deleted_count,
        updated_at = excluded.updated_at`)
      .run(input.tenantId, last.seq, last.entry_hash, deletable.length, input.asOf);
  });
  appendAudit({
    tenantId: input.tenantId,
    principalId: input.principalId,
    action: 'audit.retention.sweep',
    resourceType: 'audit_range',
    resourceId: String(last.seq),
    correlationId: input.correlationId,
    details: { deleted: deletable.length, last_deleted_seq: last.seq, retention_cutoff: cutoff },
  });
  return { deleted: deletable.length, held, lastDeletedSeq: last.seq };
}

export function softDeleteTenant(input: {
  tenantId: string;
  principalId: string;
  correlationId: string;
  approvalId: string;
}): JsonRecord {
  const tenant = getDb().prepare('SELECT * FROM tenants WHERE id = ?').get(input.tenantId) as unknown as TenantRow | undefined;
  if (!tenant) throw new EnterpriseError(404, 'TENANT_NOT_FOUND', 'The tenant was not found.');
  if (tenant.status === 'deleted') return serializeTenant(tenant);
  const deletedAt = nowIso();
  return transaction((db) => {
    appendAudit({
      tenantId: input.tenantId,
      principalId: input.principalId,
      action: 'tenant.delete',
      resourceType: 'tenant',
      resourceId: input.tenantId,
      correlationId: input.correlationId,
      details: { approval_id: input.approvalId, deletion: 'soft' },
    });
    db.prepare("UPDATE tenants SET status = 'deleted', deleted_at = ?, updated_at = ? WHERE id = ? AND status = 'active'")
      .run(deletedAt, deletedAt, input.tenantId);
    db.prepare('DELETE FROM local_auth_sessions WHERE user_id IN (SELECT id FROM local_users WHERE tenant_id = ?)').run(input.tenantId);
    db.prepare('UPDATE agent_connections SET revoked_at = COALESCE(revoked_at, ?) WHERE tenant_id = ?').run(deletedAt, input.tenantId);
    db.prepare("UPDATE sessions SET status = 'cancelled', cancelled_at = ?, cancelled_by = ? WHERE tenant_id = ? AND status = 'active'").run(deletedAt, input.principalId, input.tenantId);
    db.prepare("UPDATE tasks SET status = 'cancelled', updated_at = ? WHERE tenant_id = ? AND status IN ('queued', 'running')").run(deletedAt, input.tenantId);
    return serializeTenant(db.prepare('SELECT * FROM tenants WHERE id = ?').get(input.tenantId) as unknown as TenantRow);
  });
}

export function recordKnowledgePackageImportHook(input: {
  tenantId: string;
  principalId: string;
  correlationId: string;
  approvalId: string;
  packageHash: string;
}): JsonRecord {
  appendAudit({
    tenantId: input.tenantId,
    principalId: input.principalId,
    action: 'knowledge_package.import.hook',
    resourceType: 'knowledge_package',
    resourceId: input.packageHash,
    correlationId: input.correlationId,
    details: { approval_id: input.approvalId, status: 'approved_for_import', implementation: 'placeholder' },
  });
  return { status: 'approved_for_import', hook: 'placeholder', package_hash: input.packageHash };
}

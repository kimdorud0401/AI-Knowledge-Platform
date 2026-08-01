import { isTenantEncryptedField } from './crypto.js';
import { getDb, transaction } from './db.js';
import { decryptTenantSecret, encryptTenantSecret } from './enterprise.js';
import { id as makeId, nowIso } from './id.js';

export const SECRET_REDACTION = '[REDACTED_SECRET]' as const;

export type SecretBrokerErrorCode =
  | 'SECRET_REF_INVALID'
  | 'SECRET_VALUE_INVALID'
  | 'SECRET_NOT_FOUND'
  | 'SECRET_REF_AMBIGUOUS'
  | 'SECRET_STORAGE_INVALID'
  | 'CREDENTIAL_TTL_INVALID'
  | 'CREDENTIAL_EXPIRED'
  | 'SECRET_OUTPUT_UNSAFE';

export class SecretBrokerError extends Error {
  constructor(
    public readonly code: SecretBrokerErrorCode,
    message: string,
    public readonly status = 400,
  ) {
    super(message);
    this.name = 'SecretBrokerError';
  }
}

export interface StoredSecret {
  id: string;
  tenant_id: string;
  ref: string;
  reference_name: string;
  key_version: number;
  created_at: string;
  updated_at: string;
}

export interface StoreSecretInput {
  tenantId?: string;
  tenant_id?: string;
  ref: string;
  value: string;
}

export interface IssueCredentialInput {
  tenantId?: string;
  tenant_id?: string;
  ref: string;
  ttlSeconds?: number;
  ttl_seconds?: number;
}

interface SecretRow {
  id: string;
  tenant_id: string;
  reference_name: string;
  encrypted_value: string;
  key_version: number;
  created_at: string;
  updated_at: string;
}

interface CredentialGrant {
  tenantId: string;
  ref: string;
  value: string;
  expiresAt: number;
}

const credentialGrants = new Map<string, CredentialGrant>();
const MAX_CREDENTIAL_TTL_SECONDS = 24 * 60 * 60;

function requiredTenantId(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value !== value.trim()) {
    throw new SecretBrokerError('SECRET_REF_INVALID', 'tenantId must be a non-empty, trimmed string.');
  }
  return value;
}

function requiredReference(value: unknown): string {
  if (
    typeof value !== 'string'
    || !value
    || value !== value.trim()
    || value.length > 256
    || /[\u0000-\u001f\u007f]/u.test(value)
  ) {
    throw new SecretBrokerError(
      'SECRET_REF_INVALID',
      'Secret references must be non-empty, trimmed strings without control characters.',
    );
  }
  return value;
}

function requiredSecretValue(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new SecretBrokerError('SECRET_VALUE_INVALID', 'Secret values must be non-empty strings.');
  }
  return value;
}

function storedSecret(row: SecretRow): StoredSecret {
  return {
    id: row.id,
    tenant_id: row.tenant_id,
    ref: row.reference_name,
    reference_name: row.reference_name,
    key_version: Number(row.key_version),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

/**
 * Stores or rotates a named secret. Only its tenant-encrypted envelope is
 * persisted; the returned metadata deliberately excludes both plaintext and
 * ciphertext.
 */
export function storeSecret(tenantId: string, ref: string, value: string): StoredSecret;
export function storeSecret(input: StoreSecretInput): StoredSecret;
export function storeSecret(
  tenantOrInput: string | StoreSecretInput,
  suppliedRef?: string,
  suppliedValue?: string,
): StoredSecret {
  const tenantId = requiredTenantId(typeof tenantOrInput === 'string'
    ? tenantOrInput : tenantOrInput.tenantId ?? tenantOrInput.tenant_id);
  const ref = requiredReference(typeof tenantOrInput === 'string' ? suppliedRef : tenantOrInput.ref);
  const value = requiredSecretValue(typeof tenantOrInput === 'string' ? suppliedValue : tenantOrInput.value);
  const encrypted = encryptTenantSecret(tenantId, value);
  const timestamp = nowIso();

  return transaction((db) => {
    db.prepare(`INSERT INTO secrets
      (id, tenant_id, reference_name, encrypted_value, key_version, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(tenant_id, reference_name) DO UPDATE SET
        encrypted_value = excluded.encrypted_value,
        key_version = excluded.key_version,
        updated_at = excluded.updated_at`)
      .run(makeId('sec'), tenantId, ref, encrypted.ciphertext, encrypted.keyVersion, timestamp, timestamp);
    const row = db.prepare(`SELECT id, tenant_id, reference_name, key_version, created_at, updated_at
      FROM secrets WHERE tenant_id = ? AND reference_name = ?`)
      .get(tenantId, ref) as unknown as SecretRow;
    return storedSecret(row);
  });
}

function secretRows(ref: string, tenantId?: string): SecretRow[] {
  if (tenantId) {
    const row = getDb().prepare(`SELECT * FROM secrets WHERE tenant_id = ? AND reference_name = ?`)
      .get(tenantId, ref) as unknown as SecretRow | undefined;
    return row ? [row] : [];
  }
  return getDb().prepare(`SELECT * FROM secrets WHERE reference_name = ? ORDER BY tenant_id LIMIT 2`)
    .all(ref) as unknown as SecretRow[];
}

function resolveSecret(ref: string, tenantId?: string): SecretRow {
  const rows = secretRows(ref, tenantId);
  if (rows.length === 0) {
    throw new SecretBrokerError('SECRET_NOT_FOUND', 'The requested secret reference does not exist.', 404);
  }
  if (rows.length > 1) {
    throw new SecretBrokerError(
      'SECRET_REF_AMBIGUOUS',
      'The secret reference exists in multiple tenants; use tenant-scoped credential issuance.',
      409,
    );
  }
  return rows[0];
}

function decryptedSecret(row: SecretRow): string {
  if (!isTenantEncryptedField(row.encrypted_value)) {
    throw new SecretBrokerError('SECRET_STORAGE_INVALID', 'The stored secret is not a valid encrypted envelope.', 500);
  }
  const value = decryptTenantSecret(row.tenant_id, row.encrypted_value);
  if (value == null) {
    throw new SecretBrokerError('SECRET_STORAGE_INVALID', 'The stored secret could not be decrypted.', 500);
  }
  return value;
}

function requiredTtl(value: unknown): number {
  if (!Number.isSafeInteger(value) || Number(value) < 1 || Number(value) > MAX_CREDENTIAL_TTL_SECONDS) {
    throw new SecretBrokerError(
      'CREDENTIAL_TTL_INVALID',
      `ttlSeconds must be an integer between 1 and ${MAX_CREDENTIAL_TTL_SECONDS}.`,
    );
  }
  return Number(value);
}

function pruneExpiredCredentials(now = Date.now()): void {
  for (const [token, grant] of credentialGrants) {
    if (grant.expiresAt <= now) credentialGrants.delete(token);
  }
}

/** Issues an opaque credential for a globally unique secret reference. */
export function issueCredential(ref: string, ttlSeconds: number): string;
/** Issues an opaque credential for a tenant-scoped secret reference. */
export function issueCredential(tenantId: string, ref: string, ttlSeconds: number): string;
export function issueCredential(input: IssueCredentialInput): string;
export function issueCredential(
  refTenantOrInput: string | IssueCredentialInput,
  refOrTtl?: string | number,
  suppliedTtl?: number,
): string {
  let tenantId: string | undefined;
  let ref: string;
  let ttlSeconds: number;
  if (typeof refTenantOrInput === 'object') {
    const tenant = refTenantOrInput.tenantId ?? refTenantOrInput.tenant_id;
    tenantId = tenant === undefined ? undefined : requiredTenantId(tenant);
    ref = requiredReference(refTenantOrInput.ref);
    ttlSeconds = requiredTtl(refTenantOrInput.ttlSeconds ?? refTenantOrInput.ttl_seconds);
  } else if (typeof refOrTtl === 'string') {
    tenantId = requiredTenantId(refTenantOrInput);
    ref = requiredReference(refOrTtl);
    ttlSeconds = requiredTtl(suppliedTtl);
  } else {
    ref = requiredReference(refTenantOrInput);
    ttlSeconds = requiredTtl(refOrTtl);
  }

  const row = resolveSecret(ref, tenantId);
  const value = decryptedSecret(row);
  const now = Date.now();
  pruneExpiredCredentials(now);
  let token = makeId('cred');
  while (credentialGrants.has(token)) token = makeId('cred');
  credentialGrants.set(token, {
    tenantId: row.tenant_id,
    ref: row.reference_name,
    value,
    expiresAt: now + ttlSeconds * 1_000,
  });
  return token;
}

function expiredCredential(): SecretBrokerError {
  // Unknown, malformed, expired, and already-consumed credentials intentionally
  // share one response so token validity cannot be probed as an oracle.
  return new SecretBrokerError(
    'CREDENTIAL_EXPIRED',
    'The credential is invalid, expired, or has already been consumed.',
    401,
  );
}

/**
 * Exchanges a credential for its server-side plaintext exactly once. Deleting
 * before returning makes one-time consumption atomic within this process.
 */
export function redeemCredential(token: string): string {
  if (typeof token !== 'string' || !token) throw expiredCredential();
  const grant = credentialGrants.get(token);
  if (!grant) throw expiredCredential();
  credentialGrants.delete(token);
  if (grant.expiresAt <= Date.now()) throw expiredCredential();
  return grant.value;
}

function tenantSecretValues(tenantId: string): string[] {
  const rows = getDb().prepare(`SELECT * FROM secrets WHERE tenant_id = ? ORDER BY reference_name`)
    .all(requiredTenantId(tenantId)) as unknown as SecretRow[];
  return [...new Set(rows.map(decryptedSecret).filter((value) => value.length > 0))]
    .sort((left, right) => right.length - left.length);
}

function redactionMarker(secrets: readonly string[]): string {
  return [SECRET_REDACTION, '[REDACTED]', '***', '']
    .find((candidate) => secrets.every((secret) => !candidate.includes(secret))) ?? '';
}

function redactString(value: string, secrets: readonly string[], marker: string): string {
  let redacted = value;
  for (const secret of secrets) redacted = redacted.split(secret).join(marker);
  return redacted;
}

function sanitizeValue(
  value: unknown,
  secrets: readonly string[],
  marker: string,
  seen: WeakMap<object, unknown>,
): unknown {
  if (typeof value === 'string') return redactString(value, secrets, marker);
  if (value === null || typeof value !== 'object') return value;
  if (Buffer.isBuffer(value)) return Buffer.from(redactString(value.toString('utf8'), secrets, marker), 'utf8');
  if (value instanceof Uint8Array) {
    return new Uint8Array(Buffer.from(redactString(Buffer.from(value).toString('utf8'), secrets, marker), 'utf8'));
  }
  if (value instanceof Date) return redactString(value.toISOString(), secrets, marker);
  const previous = seen.get(value);
  if (previous !== undefined) return previous;
  if (Array.isArray(value)) {
    const output: unknown[] = [];
    seen.set(value, output);
    for (const item of value) output.push(sanitizeValue(item, secrets, marker, seen));
    return output;
  }
  const output: Record<string, unknown> = {};
  seen.set(value, output);
  for (const [key, item] of Object.entries(value)) {
    output[redactString(key, secrets, marker)] = sanitizeValue(item, secrets, marker, seen);
  }
  return output;
}

/** Returns a deep, JSON-safe copy with every registered raw secret removed. */
export function sanitizeSecretOutput<T>(tenantId: string, value: T): T {
  const secrets = tenantSecretValues(tenantId);
  if (secrets.length === 0) return value;
  return sanitizeValue(value, secrets, redactionMarker(secrets), new WeakMap()) as T;
}

function valueContainsSecret(value: unknown, secrets: readonly string[], seen: WeakSet<object>): boolean {
  if (typeof value === 'string') return secrets.some((secret) => value.includes(secret));
  if (value === null || typeof value !== 'object') return false;
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    const text = Buffer.from(value).toString('utf8');
    return secrets.some((secret) => text.includes(secret));
  }
  if (value instanceof Date) return secrets.some((secret) => value.toISOString().includes(secret));
  if (seen.has(value)) return false;
  seen.add(value);
  if (Array.isArray(value)) return value.some((item) => valueContainsSecret(item, secrets, seen));
  return Object.entries(value).some(([key, item]) => secrets.some((secret) => key.includes(secret))
    || valueContainsSecret(item, secrets, seen));
}

export function containsRawSecret(tenantId: string, value: unknown): boolean {
  const secrets = tenantSecretValues(tenantId);
  return secrets.length > 0 && valueContainsSecret(value, secrets, new WeakSet());
}

/** Fails closed before an execution result or artifact is persisted. */
export function assertNoRawSecrets(tenantId: string, value: unknown): void {
  if (containsRawSecret(tenantId, value)) {
    throw new SecretBrokerError(
      'SECRET_OUTPUT_UNSAFE',
      'Execution output contains protected secret material.',
      500,
    );
  }
}

// Purpose-specific names make the safe persistence boundary obvious to tool and
// workflow execution code while retaining one canonical implementation.
export const sanitizeExecutionOutput = sanitizeSecretOutput;
export const sanitizeToolCallResult = sanitizeSecretOutput;
export const sanitizeWorkflowArtifact = sanitizeSecretOutput;
export const assertSecretSafeOutput = assertNoRawSecrets;

/** Test-process lifecycle hook; it never mutates encrypted secret storage. */
export function resetCredentialBrokerForTests(): void {
  credentialGrants.clear();
}

import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';

export const TENANT_ENCRYPTION_ENVELOPE_PREFIX = 'paikp:enc:v1:';
export const TENANT_ENCRYPTION_ALGORITHM = 'A256GCM' as const;

const ENVELOPE_VERSION = 1 as const;
const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const AUTH_TAG_BYTES = 16;
const MINIMUM_MASTER_MATERIAL_BYTES = 16;
const HKDF_SALT = Buffer.from('paikp:tenant-field-encryption:hkdf:v1', 'utf8');

export type TenantKeyMaterial = string | Buffer | Uint8Array;
export type TenantAesKey = Buffer | Uint8Array;

export interface TenantArtifactSigningOptions extends TenantKeyIdentity {
  tenantId: string;
  purpose: string;
}

export interface TenantKeyIdentity {
  keyReference: string;
  keyVersion: number;
}

export type TenantKeyResolver = (
  keyReference: string,
  keyVersion: number,
) => TenantAesKey | null | undefined;

export interface TenantKeyRegistryEntry extends TenantKeyIdentity {
  /** Version-specific master material. It is expanded to an AES-256 key with HKDF. */
  masterMaterial: TenantKeyMaterial;
}

export interface TenantKeyRegistry {
  resolve: TenantKeyResolver;
  has(keyReference: string, keyVersion: number): boolean;
  identities(): TenantKeyIdentity[];
}

export interface TenantEncryptionMetadata extends TenantKeyIdentity {
  envelopeVersion: 1;
  algorithm: typeof TENANT_ENCRYPTION_ALGORITHM;
}

export interface TenantFieldEncryptionOptions extends TenantKeyIdentity {
  resolveKey: TenantKeyResolver;
  associatedData?: string | Buffer | Uint8Array;
}

export interface TenantFieldDecryptionOptions {
  resolveKey: TenantKeyResolver;
  associatedData?: string | Buffer | Uint8Array;
}

export interface TenantFieldRotationOptions extends TenantFieldDecryptionOptions {
  newKeyReference: string;
  newKeyVersion: number;
}

export type TenantCryptoErrorCode =
  | 'ENCRYPTION_INPUT_INVALID'
  | 'ENCRYPTION_ENVELOPE_INVALID'
  | 'ENCRYPTION_KEY_INVALID'
  | 'ENCRYPTION_KEY_UNAVAILABLE'
  | 'ENCRYPTION_KEY_RESOLUTION_FAILED'
  | 'ENCRYPTION_FAILED'
  | 'DECRYPTION_FAILED';

export class TenantCryptoError extends Error {
  constructor(
    public readonly code: TenantCryptoErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'TenantCryptoError';
  }
}

interface SerializedEnvelope {
  v: 1;
  alg: typeof TENANT_ENCRYPTION_ALGORITHM;
  key_ref: string;
  key_version: number;
  nonce: string;
  ciphertext: string;
  tag: string;
}

const ENVELOPE_KEYS = [
  'alg',
  'ciphertext',
  'key_ref',
  'key_version',
  'nonce',
  'tag',
  'v',
] as const;

function validateIdentity(keyReference: string, keyVersion: number): TenantKeyIdentity {
  if (
    typeof keyReference !== 'string'
    || keyReference.length === 0
    || keyReference.length > 256
    || keyReference.trim() !== keyReference
    || /[\u0000-\u001f\u007f]/u.test(keyReference)
  ) {
    throw new TenantCryptoError(
      'ENCRYPTION_INPUT_INVALID',
      'keyReference must be a non-empty, trimmed string without control characters.',
    );
  }
  if (!Number.isSafeInteger(keyVersion) || keyVersion < 1) {
    throw new TenantCryptoError(
      'ENCRYPTION_INPUT_INVALID',
      'keyVersion must be a positive safe integer.',
    );
  }
  return { keyReference, keyVersion };
}

function strictBase64(value: string): Buffer {
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(value)) {
    throw new TenantCryptoError('ENCRYPTION_KEY_INVALID', 'Base64 key material is malformed.');
  }
  const decoded = Buffer.from(value, 'base64');
  if (decoded.toString('base64') !== value) {
    throw new TenantCryptoError('ENCRYPTION_KEY_INVALID', 'Base64 key material is not canonical.');
  }
  return decoded;
}

function masterMaterialBytes(material: TenantKeyMaterial): Buffer {
  let bytes: Buffer;
  if (typeof material === 'string') {
    if (material.startsWith('hex:')) {
      const encoded = material.slice(4);
      if (!/^(?:[0-9a-fA-F]{2})+$/u.test(encoded)) {
        throw new TenantCryptoError('ENCRYPTION_KEY_INVALID', 'Hex key material is malformed.');
      }
      bytes = Buffer.from(encoded, 'hex');
    } else if (material.startsWith('base64:')) {
      bytes = strictBase64(material.slice(7));
    } else {
      bytes = Buffer.from(material, 'utf8');
    }
  } else if (Buffer.isBuffer(material) || material instanceof Uint8Array) {
    bytes = Buffer.from(material);
  } else {
    throw new TenantCryptoError('ENCRYPTION_KEY_INVALID', 'Key material has an unsupported type.');
  }
  if (bytes.length < MINIMUM_MASTER_MATERIAL_BYTES) {
    throw new TenantCryptoError(
      'ENCRYPTION_KEY_INVALID',
      `Master key material must contain at least ${MINIMUM_MASTER_MATERIAL_BYTES} bytes.`,
    );
  }
  return bytes;
}

function exactAesKeyBytes(key: TenantAesKey): Buffer {
  if (!Buffer.isBuffer(key) && !(key instanceof Uint8Array)) {
    throw new TenantCryptoError('ENCRYPTION_KEY_INVALID', 'The resolved AES key has an unsupported type.');
  }
  const bytes = Buffer.from(key);
  if (bytes.length !== KEY_BYTES) {
    throw new TenantCryptoError(
      'ENCRYPTION_KEY_INVALID',
      `The resolved AES-256 key must contain exactly ${KEY_BYTES} bytes.`,
    );
  }
  return bytes;
}

/**
 * Expands config/env-friendly master material into an exact, version-bound
 * AES-256 key. `hex:` and canonical `base64:` string prefixes are supported;
 * any other string is treated as UTF-8.
 */
export function deriveTenantKey(
  masterMaterial: TenantKeyMaterial,
  keyReference: string,
  keyVersion: number,
): Buffer {
  const identity = validateIdentity(keyReference, keyVersion);
  const info = Buffer.from(JSON.stringify({
    purpose: 'paikp.tenant-field-encryption',
    keyReference: identity.keyReference,
    keyVersion: identity.keyVersion,
  }), 'utf8');
  return Buffer.from(hkdfSync('sha256', masterMaterialBytes(masterMaterial), HKDF_SALT, info, KEY_BYTES));
}

/** Builds a resolver when one master secret is used to derive all tenant key versions. */
export function createDerivedTenantKeyResolver(masterMaterial: TenantKeyMaterial): TenantKeyResolver {
  // Validate once so configuration errors fail at startup instead of first use.
  const material = masterMaterialBytes(masterMaterial);
  return (keyReference, keyVersion) => deriveTenantKey(material, keyReference, keyVersion);
}

/**
 * Builds an immutable historical registry. Each `(keyReference, keyVersion)`
 * has independent master material, so old material can be retained solely for
 * decrypting envelopes that identify that historical version.
 */
export function createTenantKeyRegistry(entries: readonly TenantKeyRegistryEntry[]): TenantKeyRegistry {
  const keys = new Map<string, Buffer>();
  const identities: TenantKeyIdentity[] = [];
  for (const entry of entries) {
    const identity = validateIdentity(entry.keyReference, entry.keyVersion);
    const registryKey = JSON.stringify([identity.keyReference, identity.keyVersion]);
    if (keys.has(registryKey)) {
      throw new TenantCryptoError(
        'ENCRYPTION_INPUT_INVALID',
        `Duplicate tenant key registry entry for ${identity.keyReference} version ${identity.keyVersion}.`,
      );
    }
    keys.set(registryKey, deriveTenantKey(entry.masterMaterial, identity.keyReference, identity.keyVersion));
    identities.push(identity);
  }
  const registryKey = (keyReference: string, keyVersion: number): string => {
    const identity = validateIdentity(keyReference, keyVersion);
    return JSON.stringify([identity.keyReference, identity.keyVersion]);
  };
  return Object.freeze({
    resolve: (keyReference: string, keyVersion: number) => {
      const key = keys.get(registryKey(keyReference, keyVersion));
      return key ? Buffer.from(key) : undefined;
    },
    has: (keyReference: string, keyVersion: number) => keys.has(registryKey(keyReference, keyVersion)),
    identities: () => identities.map((identity) => ({ ...identity })),
  });
}

function resolveKey(resolve: TenantKeyResolver, identity: TenantKeyIdentity): Buffer {
  if (typeof resolve !== 'function') {
    throw new TenantCryptoError('ENCRYPTION_INPUT_INVALID', 'resolveKey must be a function.');
  }
  let key: TenantAesKey | null | undefined;
  try {
    key = resolve(identity.keyReference, identity.keyVersion);
  } catch (cause) {
    if (cause instanceof TenantCryptoError) throw cause;
    throw new TenantCryptoError(
      'ENCRYPTION_KEY_RESOLUTION_FAILED',
      `Unable to resolve key ${identity.keyReference} version ${identity.keyVersion}.`,
      { cause },
    );
  }
  if (key == null) {
    throw new TenantCryptoError(
      'ENCRYPTION_KEY_UNAVAILABLE',
      `Key ${identity.keyReference} version ${identity.keyVersion} is unavailable.`,
    );
  }
  return exactAesKeyBytes(key);
}

function optionalBytes(value: string | Buffer | Uint8Array | undefined): Buffer {
  if (value === undefined) return Buffer.alloc(0);
  if (typeof value === 'string') return Buffer.from(value, 'utf8');
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return Buffer.from(value);
  throw new TenantCryptoError('ENCRYPTION_INPUT_INVALID', 'associatedData has an unsupported type.');
}

function authenticatedMetadata(
  identity: TenantKeyIdentity,
  associatedData?: string | Buffer | Uint8Array,
): Buffer {
  const metadata = Buffer.from(JSON.stringify({
    v: ENVELOPE_VERSION,
    alg: TENANT_ENCRYPTION_ALGORITHM,
    key_ref: identity.keyReference,
    key_version: identity.keyVersion,
  }), 'utf8');
  return Buffer.concat([metadata, Buffer.from([0]), optionalBytes(associatedData)]);
}

function strictBase64Url(value: string, field: string, allowEmpty = false): Buffer {
  if ((value.length === 0 && !allowEmpty) || !/^[A-Za-z0-9_-]*$/u.test(value) || value.length % 4 === 1) {
    throw new TenantCryptoError('ENCRYPTION_ENVELOPE_INVALID', `${field} is not valid base64url.`);
  }
  const decoded = Buffer.from(value, 'base64url');
  if (decoded.toString('base64url') !== value) {
    throw new TenantCryptoError('ENCRYPTION_ENVELOPE_INVALID', `${field} is not canonical base64url.`);
  }
  return decoded;
}

function parseEnvelope(value: string): { envelope: SerializedEnvelope; nonce: Buffer; ciphertext: Buffer; tag: Buffer } {
  if (typeof value !== 'string' || !value.startsWith(TENANT_ENCRYPTION_ENVELOPE_PREFIX)) {
    throw new TenantCryptoError('ENCRYPTION_ENVELOPE_INVALID', 'The value is not a tenant encryption envelope.');
  }
  const encoded = value.slice(TENANT_ENCRYPTION_ENVELOPE_PREFIX.length);
  let parsed: unknown;
  try {
    parsed = JSON.parse(strictBase64Url(encoded, 'envelope payload').toString('utf8')) as unknown;
  } catch (cause) {
    if (cause instanceof TenantCryptoError) throw cause;
    throw new TenantCryptoError('ENCRYPTION_ENVELOPE_INVALID', 'The encryption envelope is not valid JSON.', { cause });
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new TenantCryptoError('ENCRYPTION_ENVELOPE_INVALID', 'The encryption envelope must be an object.');
  }
  const record = parsed as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  if (keys.length !== ENVELOPE_KEYS.length || keys.some((key, index) => key !== ENVELOPE_KEYS[index])) {
    throw new TenantCryptoError('ENCRYPTION_ENVELOPE_INVALID', 'The encryption envelope has unexpected fields.');
  }
  if (record.v !== ENVELOPE_VERSION || record.alg !== TENANT_ENCRYPTION_ALGORITHM) {
    throw new TenantCryptoError('ENCRYPTION_ENVELOPE_INVALID', 'The encryption envelope version or algorithm is unsupported.');
  }
  if (typeof record.key_ref !== 'string' || typeof record.key_version !== 'number') {
    throw new TenantCryptoError('ENCRYPTION_ENVELOPE_INVALID', 'The encryption envelope key metadata is invalid.');
  }
  let identity: TenantKeyIdentity;
  try {
    identity = validateIdentity(record.key_ref, record.key_version);
  } catch (cause) {
    throw new TenantCryptoError('ENCRYPTION_ENVELOPE_INVALID', 'The encryption envelope key metadata is invalid.', { cause });
  }
  if (typeof record.nonce !== 'string' || typeof record.ciphertext !== 'string' || typeof record.tag !== 'string') {
    throw new TenantCryptoError('ENCRYPTION_ENVELOPE_INVALID', 'The encryption envelope payload is invalid.');
  }
  const nonce = strictBase64Url(record.nonce, 'nonce');
  const ciphertext = strictBase64Url(record.ciphertext, 'ciphertext', true);
  const tag = strictBase64Url(record.tag, 'authentication tag');
  if (nonce.length !== NONCE_BYTES || tag.length !== AUTH_TAG_BYTES) {
    throw new TenantCryptoError('ENCRYPTION_ENVELOPE_INVALID', 'The encryption envelope nonce or authentication tag has an invalid size.');
  }
  return {
    envelope: {
      v: ENVELOPE_VERSION,
      alg: TENANT_ENCRYPTION_ALGORITHM,
      key_ref: identity.keyReference,
      key_version: identity.keyVersion,
      nonce: record.nonce,
      ciphertext: record.ciphertext,
      tag: record.tag,
    },
    nonce,
    ciphertext,
    tag,
  };
}

function seal(
  plaintext: string | Buffer | Uint8Array,
  identity: TenantKeyIdentity,
  key: Buffer,
  associatedData?: string | Buffer | Uint8Array,
): string {
  if (typeof plaintext !== 'string' && !Buffer.isBuffer(plaintext) && !(plaintext instanceof Uint8Array)) {
    throw new TenantCryptoError('ENCRYPTION_INPUT_INVALID', 'The plaintext has an unsupported type.');
  }
  const bytes = typeof plaintext === 'string' ? Buffer.from(plaintext, 'utf8') : Buffer.from(plaintext);
  try {
    const nonce = randomBytes(NONCE_BYTES);
    const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: AUTH_TAG_BYTES });
    cipher.setAAD(authenticatedMetadata(identity, associatedData));
    const ciphertext = Buffer.concat([cipher.update(bytes), cipher.final()]);
    const envelope: SerializedEnvelope = {
      v: ENVELOPE_VERSION,
      alg: TENANT_ENCRYPTION_ALGORITHM,
      key_ref: identity.keyReference,
      key_version: identity.keyVersion,
      nonce: nonce.toString('base64url'),
      ciphertext: ciphertext.toString('base64url'),
      tag: cipher.getAuthTag().toString('base64url'),
    };
    return `${TENANT_ENCRYPTION_ENVELOPE_PREFIX}${Buffer.from(JSON.stringify(envelope), 'utf8').toString('base64url')}`;
  } catch (cause) {
    if (cause instanceof TenantCryptoError) throw cause;
    throw new TenantCryptoError('ENCRYPTION_FAILED', 'Unable to encrypt the tenant field.', { cause });
  }
}

function open(
  value: string,
  key: Buffer,
  associatedData?: string | Buffer | Uint8Array,
): Buffer {
  const parsed = parseEnvelope(value);
  const identity = { keyReference: parsed.envelope.key_ref, keyVersion: parsed.envelope.key_version };
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, parsed.nonce, { authTagLength: AUTH_TAG_BYTES });
    decipher.setAAD(authenticatedMetadata(identity, associatedData));
    decipher.setAuthTag(parsed.tag);
    return Buffer.concat([decipher.update(parsed.ciphertext), decipher.final()]);
  } catch (cause) {
    throw new TenantCryptoError(
      'DECRYPTION_FAILED',
      'Unable to authenticate or decrypt the tenant field.',
      { cause },
    );
  }
}

export function isTenantEncryptedField(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  try {
    parseEnvelope(value);
    return true;
  } catch {
    return false;
  }
}

export function inspectTenantEncryptedField(value: string): TenantEncryptionMetadata {
  const { envelope } = parseEnvelope(value);
  return {
    envelopeVersion: envelope.v,
    algorithm: envelope.alg,
    keyReference: envelope.key_ref,
    keyVersion: envelope.key_version,
  };
}

export function encryptTenantField(
  plaintext: string | Buffer | Uint8Array,
  options: TenantFieldEncryptionOptions,
): string {
  const identity = validateIdentity(options.keyReference, options.keyVersion);
  return seal(plaintext, identity, resolveKey(options.resolveKey, identity), options.associatedData);
}

export function decryptTenantFieldBytes(value: string, options: TenantFieldDecryptionOptions): Buffer {
  const metadata = inspectTenantEncryptedField(value);
  const identity = { keyReference: metadata.keyReference, keyVersion: metadata.keyVersion };
  return open(value, resolveKey(options.resolveKey, identity), options.associatedData);
}

export function decryptTenantField(value: string, options: TenantFieldDecryptionOptions): string {
  return decryptTenantFieldBytes(value, options).toString('utf8');
}

/** Low-level test/interop helper that attempts decryption with one exact AES key. */
export function decryptTenantFieldWithKey(
  value: string,
  exactKey: TenantAesKey,
  associatedData?: string | Buffer | Uint8Array,
): string {
  return open(value, exactAesKeyBytes(exactKey), associatedData).toString('utf8');
}

export function rotateTenantField(value: string, options: TenantFieldRotationOptions): string {
  const plaintext = decryptTenantFieldBytes(value, options);
  return encryptTenantField(plaintext, {
    keyReference: options.newKeyReference,
    keyVersion: options.newKeyVersion,
    resolveKey: options.resolveKey,
    associatedData: options.associatedData,
  });
}

/**
 * Signs portable artifact metadata with a purpose- and tenant-separated key.
 * The caller supplies the resolved tenant key so key lookup remains compatible
 * with local, KMS, and externally managed registries.
 */
export function signTenantArtifact(
  content: string | Buffer | Uint8Array,
  exactKey: TenantAesKey,
  options: TenantArtifactSigningOptions,
): string {
  const identity = validateIdentity(options.keyReference, options.keyVersion);
  if (!options.tenantId.trim() || !options.purpose.trim()) {
    throw new TenantCryptoError('ENCRYPTION_INPUT_INVALID', 'Artifact tenantId and purpose are required.');
  }
  const signingKey = createHmac('sha256', exactAesKeyBytes(exactKey))
    .update(`paikp:artifact-signing:v1\0${options.purpose}\0${options.tenantId}\0${identity.keyReference}\0${identity.keyVersion}`, 'utf8')
    .digest();
  return createHmac('sha256', signingKey).update(content).digest('hex');
}

export function verifyTenantArtifactSignature(
  content: string | Buffer | Uint8Array,
  signature: string,
  exactKey: TenantAesKey,
  options: TenantArtifactSigningOptions,
): boolean {
  if (!/^[a-f0-9]{64}$/u.test(signature)) return false;
  const expected = Buffer.from(signTenantArtifact(content, exactKey, options), 'hex');
  const supplied = Buffer.from(signature, 'hex');
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

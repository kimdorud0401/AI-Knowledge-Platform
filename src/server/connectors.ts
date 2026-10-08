import fs from 'node:fs';
import path from 'node:path';
import { appendAudit } from './audit.js';
import { decryptTenantSecret, encryptTenantSecret } from './enterprise.js';
import { getDb, transaction } from './db.js';
import { deleteDocumentCascade, ingestDocument } from './ingest.js';
import { id, nowIso, sha256 } from './id.js';
import { acquireJobLane } from './quota.js';
import { invalidateSearchCache } from './search.js';
import { assertConnectorRuntimeAllowed } from './security-ops.js';
import type { SecurityLabel } from '../shared/types.js';

export const CONNECTOR_ERROR_TAXONOMY = [
  'AUTH_EXPIRED',
  'RATE_LIMITED',
  'NOT_FOUND',
  'CONFLICT',
  'TRANSIENT',
  'PERMANENT',
] as const;

export type ConnectorErrorCode = typeof CONNECTOR_ERROR_TAXONOMY[number];

export const CONNECTOR_CAPABILITIES = [
  'read',
  'delta_sync',
  'webhook',
  'action',
  'permission_sync',
  'identity_resolution',
] as const;

export type ConnectorCapability = typeof CONNECTOR_CAPABILITIES[number];

export const OPAQUE_CURSOR_SEMANTICS =
  'opaque, monotonic, at-least-once resume; duplicate delivery is allowed and consumers must be idempotent';

export interface ConnectorDescriptor {
  connector_type: string;
  version: string;
  capabilities: Record<ConnectorCapability, boolean>;
  cursor_semantics: string;
  rate_profile: {
    requests_per_window: number;
    concurrency: number;
  };
  credential_requirements: Array<{
    scope: string;
    rotation_supported: boolean;
  }>;
  error_taxonomy: readonly ConnectorErrorCode[];
}

export interface ConnectorItem {
  source_id: string;
  title: string;
  content?: Buffer | string;
  filename?: string;
  mime_type?: string;
  revision?: string;
  modified_at?: string;
  deleted?: boolean;
  metadata?: Record<string, unknown>;
}

export interface ConnectorPrincipalMapping {
  source_account: string;
  principal_id: string;
}

export interface ConnectorItemAcl {
  item_id: string;
  accounts: string[];
}

export interface ConnectorPermissions {
  principal_mappings: ConnectorPrincipalMapping[];
  item_acls: ConnectorItemAcl[];
}

export interface ConnectorItemFailure {
  item_id?: string;
  code: ConnectorErrorCode;
  message: string;
  retry_after_ms?: number;
}

export interface ConnectorChangePage {
  items: ConnectorItem[];
  next_cursor: string;
  permissions?: ConnectorPermissions | ConnectorItemAcl[];
  errors?: ConnectorItemFailure[];
}

export type ConnectorPermissionScope = string | {
  item_ids?: string[];
  cursor?: string | null;
};

export interface Connector {
  readonly descriptor: ConnectorDescriptor;
  listChanges(cursor?: string | null): Promise<ConnectorChangePage>;
  listPermissions(scope: ConnectorPermissionScope): Promise<ConnectorPermissions>;
}

const connectorStatus: Record<ConnectorErrorCode, number> = {
  AUTH_EXPIRED: 401,
  RATE_LIMITED: 429,
  NOT_FOUND: 404,
  CONFLICT: 409,
  TRANSIENT: 503,
  PERMANENT: 422,
};

export class ConnectorError extends Error {
  readonly status: number;

  constructor(
    readonly code: ConnectorErrorCode,
    message: string,
    status = connectorStatus[code],
  ) {
    super(message);
    this.name = 'ConnectorError';
    this.status = status;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function descriptorIssues(descriptor: unknown): string[] {
  const issues: string[] = [];
  if (!isRecord(descriptor)) return ['descriptor must be an object'];
  if (!nonEmptyString(descriptor.connector_type)) issues.push('connector_type must be a non-empty string');
  if (!nonEmptyString(descriptor.version)) issues.push('version must be a non-empty string');
  if (!isRecord(descriptor.capabilities)) {
    issues.push('capabilities must declare every standard capability');
  } else {
    for (const capability of CONNECTOR_CAPABILITIES) {
      if (typeof descriptor.capabilities[capability] !== 'boolean') issues.push(`capabilities.${capability} must be boolean`);
    }
  }
  if (!nonEmptyString(descriptor.cursor_semantics)
    || !descriptor.cursor_semantics.toLocaleLowerCase().includes('opaque')
    || (!descriptor.cursor_semantics.toLocaleLowerCase().includes('monotonic') && !descriptor.cursor_semantics.includes('단조'))
    || !descriptor.cursor_semantics.toLocaleLowerCase().includes('at-least-once')) {
    issues.push('cursor_semantics must declare opaque, monotonic, at-least-once resume semantics');
  }
  if (!isRecord(descriptor.rate_profile)
    || !Number.isFinite(descriptor.rate_profile.requests_per_window)
    || Number(descriptor.rate_profile.requests_per_window) <= 0
    || !Number.isInteger(descriptor.rate_profile.concurrency)
    || Number(descriptor.rate_profile.concurrency) <= 0) {
    issues.push('rate_profile must contain positive requests_per_window and concurrency values');
  }
  if (!Array.isArray(descriptor.credential_requirements)
    || descriptor.credential_requirements.some((requirement) => !isRecord(requirement)
      || !nonEmptyString(requirement.scope)
      || typeof requirement.rotation_supported !== 'boolean'
      || Object.keys(requirement).some((key) => !['scope', 'rotation_supported'].includes(key)))) {
    issues.push('credential_requirements must be reference-only scope declarations');
  }
  const taxonomy = Array.isArray(descriptor.error_taxonomy) ? descriptor.error_taxonomy : [];
  for (const code of CONNECTOR_ERROR_TAXONOMY) {
    if (!taxonomy.includes(code)) issues.push(`error_taxonomy is missing ${code}`);
  }
  if (taxonomy.some((code) => !CONNECTOR_ERROR_TAXONOMY.includes(code as ConnectorErrorCode))) {
    issues.push('error_taxonomy contains a non-standard code');
  }
  return issues;
}

export function assertConnectorDescriptor(descriptor: unknown): asserts descriptor is ConnectorDescriptor {
  const issues = descriptorIssues(descriptor);
  if (issues.length) throw new ConnectorError('PERMANENT', `Invalid connector descriptor: ${issues.join('; ')}`);
}

export interface ConformanceCheck {
  name: 'capability_declaration' | 'cursor_resume' | 'idempotent_consumption' | 'partial_failure_taxonomy' | 'permission_collection';
  passed: boolean;
  detail: string;
  skipped?: boolean;
}

export interface ConformanceReport {
  connector_type: string;
  version: string;
  passed: boolean;
  checks: ConformanceCheck[];
  failures: Array<{ check: string; detail: string }>;
}

function itemIdentity(item: ConnectorItem): string {
  const content = Buffer.isBuffer(item.content) ? item.content : String(item.content ?? '');
  return `${item.source_id}:${item.revision || sha256(content)}`;
}

function validPermissionSnapshot(value: unknown): value is ConnectorPermissions {
  if (!isRecord(value) || !Array.isArray(value.principal_mappings) || !Array.isArray(value.item_acls)) return false;
  return value.principal_mappings.every((mapping) => isRecord(mapping)
    && nonEmptyString(mapping.source_account) && nonEmptyString(mapping.principal_id))
    && value.item_acls.every((acl) => isRecord(acl) && nonEmptyString(acl.item_id)
      && Array.isArray(acl.accounts) && acl.accounts.every(nonEmptyString));
}

function validItemAclList(value: unknown): value is ConnectorItemAcl[] {
  return Array.isArray(value) && value.every((acl) => isRecord(acl) && nonEmptyString(acl.item_id)
    && Array.isArray(acl.accounts) && acl.accounts.every(nonEmptyString));
}

function changePageIssues(value: unknown, requireStandardFailureCodes: boolean): string[] {
  if (!isRecord(value)) return ['listChanges must return an object'];
  const issues: string[] = [];
  if (!Array.isArray(value.items)) {
    issues.push('items must be an array');
  } else {
    for (const item of value.items) {
      if (!isRecord(item)) {
        issues.push('every item must be an object');
        continue;
      }
      if (!nonEmptyString(item.source_id)) issues.push('every item must have a non-empty source_id');
      if (!nonEmptyString(item.title)) issues.push('every item must have a non-empty title');
      if (item.deleted !== undefined && typeof item.deleted !== 'boolean') issues.push('item.deleted must be boolean when supplied');
      if (item.deleted !== true && typeof item.content !== 'string' && !Buffer.isBuffer(item.content)) {
        issues.push('every non-deleted item must contain string or Buffer content');
      }
    }
  }
  if (!nonEmptyString(value.next_cursor)) issues.push('next_cursor must be a non-empty opaque string');
  if (value.permissions !== undefined
    && !validPermissionSnapshot(value.permissions)
    && !validItemAclList(value.permissions)) {
    issues.push('permissions must be a permission snapshot or item ACL array');
  }
  if (value.errors !== undefined) {
    if (!Array.isArray(value.errors)) {
      issues.push('errors must be an array');
    } else {
      for (const failure of value.errors) {
        if (!isRecord(failure) || !nonEmptyString(failure.code) || typeof failure.message !== 'string') {
          issues.push('every partial failure must contain code and message');
          continue;
        }
        if (requireStandardFailureCodes && !CONNECTOR_ERROR_TAXONOMY.includes(failure.code as ConnectorErrorCode)) {
          issues.push(`partial failure ${failure.code} is outside the standard taxonomy`);
        }
      }
    }
  }
  return issues;
}

function connectorErrorCode(error: unknown): ConnectorErrorCode | undefined {
  if (error instanceof ConnectorError) return error.code;
  if (isRecord(error) && nonEmptyString(error.code)
    && CONNECTOR_ERROR_TAXONOMY.includes(error.code as ConnectorErrorCode)) return error.code as ConnectorErrorCode;
  return undefined;
}

function normalizeConnectorCallError(error: unknown, operation: string): ConnectorError {
  if (error instanceof ConnectorError) return error;
  const code = connectorErrorCode(error) || 'TRANSIENT';
  const message = error instanceof Error ? error.message : isRecord(error) && nonEmptyString(error.message) ? error.message : String(error);
  return new ConnectorError(code, `${operation} failed: ${message}`);
}

async function readConnectorChanges(connector: Connector, cursor: string | null): Promise<ConnectorChangePage> {
  let value: unknown;
  try {
    value = await connector.listChanges(cursor);
  } catch (error) {
    throw normalizeConnectorCallError(error, 'listChanges');
  }
  const issues = changePageIssues(value, true);
  if (issues.length) throw new ConnectorError('PERMANENT', `Invalid listChanges page: ${issues.join('; ')}`);
  return value as ConnectorChangePage;
}

async function readConnectorPermissions(connector: Connector, scope: ConnectorPermissionScope): Promise<ConnectorPermissions> {
  let value: unknown;
  try {
    value = await connector.listPermissions(scope);
  } catch (error) {
    throw normalizeConnectorCallError(error, 'listPermissions');
  }
  if (!validPermissionSnapshot(value)) {
    throw new ConnectorError('PERMANENT', 'Invalid listPermissions response: principal_mappings and item_acls are required arrays.');
  }
  return value;
}

function observedFailures(...pages: Array<ConnectorChangePage | undefined>): ConnectorItemFailure[] {
  return pages.flatMap((page) => page?.errors || []);
}

/**
 * Executes the portable SPI checks without mutating connector state. The kit
 * deliberately replays an old cursor and models a de-duplicating consumer,
 * because at-least-once connectors are allowed to redeliver items.
 */
export async function runConformanceKit(connector: Connector): Promise<ConformanceReport> {
  const checks: ConformanceCheck[] = [];
  const rawDescriptor = connector.descriptor as unknown;
  const descriptor = isRecord(rawDescriptor) ? rawDescriptor : {};
  const capabilities = isRecord(descriptor.capabilities) ? descriptor.capabilities : {};
  const readDeclared = capabilities.read === true;
  const permissionSyncDeclared = capabilities.permission_sync === true;
  const descriptorProblems = descriptorIssues(rawDescriptor);
  checks.push({
    name: 'capability_declaration',
    passed: descriptorProblems.length === 0 && readDeclared,
    detail: descriptorProblems.length ? descriptorProblems.join('; ')
      : readDeclared ? 'all standard capabilities and descriptor contracts are declared' : 'read capability must be enabled',
  });

  let first: ConnectorChangePage | undefined;
  let replay: ConnectorChangePage | undefined;
  let resumed: ConnectorChangePage | undefined;
  let firstValue: unknown;
  let replayValue: unknown;
  let resumedValue: unknown;
  let firstReturned = false;
  let replayReturned = false;
  let resumedReturned = false;
  let listError: unknown;
  try {
    firstValue = await connector.listChanges(null);
    firstReturned = true;
    replayValue = await connector.listChanges(null);
    replayReturned = true;
    if (isRecord(firstValue) && nonEmptyString(firstValue.next_cursor)) {
      resumedValue = await connector.listChanges(firstValue.next_cursor);
      resumedReturned = true;
    }
  } catch (error) {
    listError = error;
  }

  const firstProblems = firstReturned ? changePageIssues(firstValue, false) : [];
  const replayProblems = replayReturned ? changePageIssues(replayValue, false) : [];
  const resumedProblems = resumedReturned
    ? changePageIssues(resumedValue, false)
    : listError ? [] : ['next_cursor was not resumable'];
  const pageValidationProblems = [...firstProblems, ...replayProblems, ...resumedProblems];
  if (firstProblems.length === 0) first = firstValue as ConnectorChangePage;
  if (replayProblems.length === 0) replay = replayValue as ConnectorChangePage;
  if (resumedProblems.length === 0) resumed = resumedValue as ConnectorChangePage;

  const pageShapeValid = Boolean(first && replay
    && nonEmptyString(first.next_cursor) && first.next_cursor === replay.next_cursor
    && JSON.stringify(first.items.map(itemIdentity)) === JSON.stringify(replay.items.map(itemIdentity)));
  checks.push({
    name: 'cursor_resume',
    passed: pageShapeValid && Boolean(resumed),
    detail: listError instanceof Error ? listError.message
      : pageValidationProblems.length ? pageValidationProblems.join('; ')
      : pageShapeValid && resumed ? 'old-cursor replay is deterministic and the opaque next cursor is resumable'
        : 'listChanges did not provide deterministic replay and a resumable opaque cursor',
  });

  const consumed = new Set<string>();
  for (const item of first?.items || []) consumed.add(itemIdentity(item));
  const onceCount = consumed.size;
  for (const item of replay?.items || []) consumed.add(itemIdentity(item));
  const comparablePages = Boolean(first && replay);
  const stableIds = [...(first?.items || []), ...(replay?.items || [])]
    .every((item) => nonEmptyString(item.source_id) && (item.deleted || item.content !== undefined));
  checks.push({
    name: 'idempotent_consumption',
    passed: !listError && comparablePages && stableIds && onceCount === consumed.size,
    detail: !listError && comparablePages && stableIds && onceCount === consumed.size
      ? `replayed delivery remained ${consumed.size} unique item(s)`
      : 'items need stable source_id/revision identities for idempotent consumption',
  });

  const failures = observedFailures(first, replay, resumed);
  const thrownCode = connectorErrorCode(listError);
  const declaredTaxonomy = Array.isArray(descriptor.error_taxonomy) ? descriptor.error_taxonomy : [];
  const taxonomyDeclared = CONNECTOR_ERROR_TAXONOMY.every((code) => declaredTaxonomy.includes(code))
    && declaredTaxonomy.every((code) => CONNECTOR_ERROR_TAXONOMY.includes(code as ConnectorErrorCode));
  const validFailures = pageValidationProblems.length === 0
    && failures.every((failure) => CONNECTOR_ERROR_TAXONOMY.includes(failure.code))
    && (!listError || Boolean(thrownCode && CONNECTOR_ERROR_TAXONOMY.includes(thrownCode)));
  checks.push({
    name: 'partial_failure_taxonomy',
    passed: taxonomyDeclared && validFailures,
    detail: taxonomyDeclared && validFailures
      ? `${failures.length + (thrownCode ? 1 : 0)} observed failure(s) use the standard taxonomy`
      : 'a partial or thrown failure was not classified with the standard taxonomy',
  });

  if (permissionSyncDeclared) {
    try {
      const permissions = await connector.listPermissions('*');
      checks.push({
        name: 'permission_collection',
        passed: validPermissionSnapshot(permissions),
        detail: validPermissionSnapshot(permissions)
          ? `${permissions.principal_mappings.length} mapping(s), ${permissions.item_acls.length} item ACL(s)`
          : 'permission_sync requires valid principal_mappings and item_acls arrays',
      });
    } catch (error) {
      checks.push({
        name: 'permission_collection',
        passed: false,
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  } else {
    checks.push({
      name: 'permission_collection',
      passed: true,
      skipped: true,
      detail: 'permission_sync is not declared',
    });
  }

  const failuresReport = checks.filter((check) => !check.passed).map((check) => ({ check: check.name, detail: check.detail }));
  return {
    connector_type: nonEmptyString(descriptor.connector_type) ? descriptor.connector_type : 'unknown',
    version: nonEmptyString(descriptor.version) ? descriptor.version : 'unknown',
    passed: failuresReport.length === 0,
    checks,
    failures: failuresReport,
  };
}

const supportedFileExtensions = new Set([
  '.pdf', '.docx', '.xlsx', '.pptx', '.html', '.htm', '.md', '.markdown', '.txt', '.eml', '.json', '.csv',
  '.png', '.jpg', '.jpeg', '.webp',
]);

const mimeByExtension: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.txt': 'text/plain',
  '.eml': 'message/rfc822',
  '.json': 'application/json',
  '.csv': 'text/csv',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
};

function normalizeSourcePath(value: string): string {
  return value.replaceAll('\\', '/').replace(/^\.\//, '').replace(/^\/+/, '');
}

function encodeCursor(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}

function decodeCursor<T>(cursor: string | null | undefined, fallback: T): T {
  if (!cursor) return fallback;
  try {
    const value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as T;
    return value;
  } catch {
    throw new ConnectorError('PERMANENT', 'The connector cursor is invalid or was created by an incompatible version.');
  }
}

export interface FilesystemConnectorConfig {
  directory: string;
  permissions_file?: string;
}

interface FilesystemCursor {
  watermark: number;
  files: Record<string, string>;
}

interface LocalFile {
  absolutePath: string;
  sourceId: string;
  mtimeMs: number;
  size: number;
}

export class FilesystemConnector implements Connector {
  readonly descriptor: ConnectorDescriptor = {
    connector_type: 'filesystem',
    version: '1.0.0',
    capabilities: {
      read: true,
      delta_sync: true,
      webhook: false,
      action: false,
      permission_sync: true,
      identity_resolution: true,
    },
    cursor_semantics: OPAQUE_CURSOR_SEMANTICS,
    rate_profile: { requests_per_window: 10_000, concurrency: 8 },
    credential_requirements: [],
    error_taxonomy: CONNECTOR_ERROR_TAXONOMY,
  };

  private readonly root: string;

  constructor(readonly config: FilesystemConnectorConfig) {
    this.root = path.resolve(String(config.directory || ''));
  }

  private assertDirectory(): void {
    if (!nonEmptyString(this.config.directory)) throw new ConnectorError('PERMANENT', 'filesystem config.directory is required');
    let stat: fs.Stats;
    try {
      stat = fs.statSync(this.root);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      throw new ConnectorError(code === 'ENOENT' ? 'NOT_FOUND' : 'PERMANENT', `Cannot read connector directory: ${this.root}`);
    }
    if (!stat.isDirectory()) throw new ConnectorError('NOT_FOUND', `Connector directory is not a directory: ${this.root}`);
  }

  private sidecarName(): string {
    const configured = this.config.permissions_file;
    return configured && !path.isAbsolute(configured) ? path.basename(configured) : '.permissions.json';
  }

  private walkFiles(): { files: LocalFile[]; directories: string[]; errors: ConnectorItemFailure[] } {
    this.assertDirectory();
    const files: LocalFile[] = [];
    const directories: string[] = [];
    const errors: ConnectorItemFailure[] = [];
    const visit = (directory: string): void => {
      directories.push(directory);
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(directory, { withFileTypes: true });
      } catch (error) {
        errors.push({
          item_id: normalizeSourcePath(path.relative(this.root, directory)) || '.',
          code: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'NOT_FOUND' : 'PERMANENT',
          message: error instanceof Error ? error.message : String(error),
        });
        return;
      }
      for (const entry of entries) {
        const absolutePath = path.join(directory, entry.name);
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
          visit(absolutePath);
          continue;
        }
        if (!entry.isFile() || entry.name === this.sidecarName() || entry.name === '.permissions.json') continue;
        if (this.config.permissions_file && path.isAbsolute(this.config.permissions_file)
          && path.resolve(absolutePath) === path.resolve(this.config.permissions_file)) continue;
        const extension = path.extname(entry.name).toLocaleLowerCase();
        if (!supportedFileExtensions.has(extension)) continue;
        try {
          const stat = fs.statSync(absolutePath);
          files.push({
            absolutePath,
            sourceId: normalizeSourcePath(path.relative(this.root, absolutePath)),
            mtimeMs: stat.mtimeMs,
            size: stat.size,
          });
        } catch (error) {
          errors.push({
            item_id: normalizeSourcePath(path.relative(this.root, absolutePath)),
            code: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'NOT_FOUND' : 'PERMANENT',
            message: error instanceof Error ? error.message : String(error),
          });
        }
      }
    };
    visit(this.root);
    files.sort((left, right) => left.sourceId.localeCompare(right.sourceId));
    directories.sort();
    return { files, directories, errors };
  }

  async listChanges(cursor: string | null = null): Promise<ConnectorChangePage> {
    const previous = decodeCursor<FilesystemCursor>(cursor, { watermark: 0, files: {} });
    if (!isRecord(previous.files) || Object.values(previous.files).some((revision) => typeof revision !== 'string')
      || !Number.isFinite(previous.watermark)) {
      throw new ConnectorError('PERMANENT', 'The filesystem cursor has an invalid shape.');
    }
    const scanned = this.walkFiles();
    const currentFiles: Record<string, string> = {};
    let watermark = Math.max(0, Number(previous.watermark));
    const items: ConnectorItem[] = [];
    for (const file of scanned.files) {
      const revision = `${file.mtimeMs}:${file.size}`;
      currentFiles[file.sourceId] = revision;
      watermark = Math.max(watermark, file.mtimeMs);
      if (previous.files[file.sourceId] === revision && file.mtimeMs < previous.watermark) continue;
      try {
        items.push({
          source_id: file.sourceId,
          title: path.basename(file.sourceId),
          filename: path.basename(file.sourceId),
          mime_type: mimeByExtension[path.extname(file.sourceId).toLocaleLowerCase()] || 'application/octet-stream',
          content: fs.readFileSync(file.absolutePath),
          revision,
          modified_at: new Date(file.mtimeMs).toISOString(),
          metadata: { relative_path: file.sourceId },
        });
      } catch (error) {
        scanned.errors.push({
          item_id: file.sourceId,
          code: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'NOT_FOUND' : 'PERMANENT',
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
    if (scanned.errors.length === 0) {
      for (const removed of Object.keys(previous.files).filter((sourceId) => !(sourceId in currentFiles)).sort()) {
        items.push({ source_id: removed, title: path.basename(removed), revision: previous.files[removed], deleted: true });
      }
    }
    const cursorFiles = scanned.errors.length === 0 ? currentFiles : { ...previous.files, ...currentFiles };
    return {
      items,
      next_cursor: encodeCursor({ watermark, files: cursorFiles } satisfies FilesystemCursor),
      permissions: await this.listPermissions('*'),
      errors: scanned.errors,
    };
  }

  private parseSidecar(sidecarPath: string, baseDirectory: string): ConnectorPermissions {
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(sidecarPath, 'utf8')) as unknown;
    } catch (error) {
      throw new ConnectorError('PERMANENT', `Invalid filesystem permission sidecar ${sidecarPath}: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!isRecord(parsed)) throw new ConnectorError('PERMANENT', `Permission sidecar ${sidecarPath} must contain an object.`);
    const principalMappings: ConnectorPrincipalMapping[] = [];
    const rawMappings = parsed.principal_mappings;
    if (Array.isArray(rawMappings)) {
      for (const mapping of rawMappings) {
        if (!isRecord(mapping)) continue;
        const sourceAccount = String(mapping.source_account || mapping.source || mapping.account || '').trim();
        const principalId = String(mapping.principal_id || mapping.platform_principal || mapping.principal || '').trim();
        if (sourceAccount && principalId) principalMappings.push({ source_account: sourceAccount, principal_id: principalId });
      }
    } else if (isRecord(rawMappings)) {
      for (const [sourceAccount, principalId] of Object.entries(rawMappings)) {
        if (nonEmptyString(principalId)) principalMappings.push({ source_account: sourceAccount, principal_id: principalId });
      }
    }

    const itemAcls: ConnectorItemAcl[] = [];
    const addAcl = (itemValue: unknown, accountsValue: unknown): void => {
      if (!nonEmptyString(itemValue)) return;
      const rawAccounts = Array.isArray(accountsValue)
        ? accountsValue
        : isRecord(accountsValue)
          ? accountsValue.accounts || accountsValue.source_accounts || accountsValue.principals
          : [];
      if (!Array.isArray(rawAccounts)) return;
      const relativeBase = normalizeSourcePath(path.relative(this.root, baseDirectory));
      const itemId = normalizeSourcePath(path.posix.join(relativeBase, normalizeSourcePath(itemValue)));
      itemAcls.push({ item_id: itemId, accounts: rawAccounts.map(String).map((value) => value.trim()).filter(Boolean) });
    };
    if (Array.isArray(parsed.item_acls)) {
      for (const acl of parsed.item_acls) {
        if (!isRecord(acl)) continue;
        addAcl(acl.item_id || acl.source_id || acl.path, acl.accounts || acl.source_accounts || acl.principals);
      }
    }
    const aclMap = isRecord(parsed.files) ? parsed.files : isRecord(parsed.permissions) ? parsed.permissions : undefined;
    if (aclMap) for (const [itemId, accounts] of Object.entries(aclMap)) addAcl(itemId, accounts);
    if (!parsed.item_acls && !aclMap) {
      for (const [itemId, accounts] of Object.entries(parsed)) {
        if (['principal_mappings', 'mappings'].includes(itemId)) continue;
        addAcl(itemId, accounts);
      }
    }
    return { principal_mappings: principalMappings, item_acls: itemAcls };
  }

  async listPermissions(_scope: ConnectorPermissionScope): Promise<ConnectorPermissions> {
    const scanned = this.walkFiles();
    if (scanned.errors.length > 0) {
      const first = scanned.errors[0];
      throw new ConnectorError(first.code, `Permission scan failed for ${first.item_id || 'directory'}: ${first.message}`);
    }
    const configured = this.config.permissions_file;
    const sidecars = configured && path.isAbsolute(configured)
      ? [configured]
      : scanned.directories.map((directory) => path.join(directory, this.sidecarName())).filter((candidate) => fs.existsSync(candidate));
    const mappings = new Map<string, ConnectorPrincipalMapping>();
    const acls = new Map<string, Set<string>>();
    for (const sidecar of [...new Set(sidecars)]) {
      if (!fs.existsSync(sidecar)) continue;
      const snapshot = this.parseSidecar(sidecar, configured && path.isAbsolute(configured) ? this.root : path.dirname(sidecar));
      for (const mapping of snapshot.principal_mappings) mappings.set(`${mapping.source_account}\u0000${mapping.principal_id}`, mapping);
      for (const acl of snapshot.item_acls) {
        const accounts = acls.get(acl.item_id) || new Set<string>();
        acl.accounts.forEach((account) => accounts.add(account));
        acls.set(acl.item_id, accounts);
      }
    }
    return {
      principal_mappings: [...mappings.values()].sort((left, right) => left.source_account.localeCompare(right.source_account)),
      item_acls: [...acls.entries()].sort(([left], [right]) => left.localeCompare(right))
        .map(([item_id, accounts]) => ({ item_id, accounts: [...accounts].sort() })),
    };
  }
}

export { FilesystemConnector as FileSystemConnector };

export interface HttpConnectorItemConfig {
  url: string;
  id?: string;
  source_id?: string;
  title?: string;
  filename?: string;
  mime_type?: string;
  headers?: Record<string, string>;
}

export interface HttpConnectorConfig {
  urls?: Array<string | HttpConnectorItemConfig>;
  items?: Array<string | HttpConnectorItemConfig>;
}

interface HttpCursor {
  etags: Record<string, string>;
}

function httpFailure(status: number): ConnectorErrorCode {
  if (status === 401 || status === 403) return 'AUTH_EXPIRED';
  if (status === 404) return 'NOT_FOUND';
  if (status === 409 || status === 412) return 'CONFLICT';
  if (status === 429) return 'RATE_LIMITED';
  if (status >= 500) return 'TRANSIENT';
  return 'PERMANENT';
}

function filenameForHttp(item: HttpConnectorItemConfig, contentType: string): string {
  const requested = nonEmptyString(item.filename) ? path.basename(item.filename) : undefined;
  let pathname = '';
  try { pathname = new URL(item.url).pathname; } catch { pathname = item.url; }
  let filename = requested || path.basename(pathname) || 'document';
  if (supportedFileExtensions.has(path.extname(filename).toLocaleLowerCase())) return filename;
  const normalizedMime = contentType.toLocaleLowerCase().split(';')[0].trim();
  const extension = Object.entries(mimeByExtension).find(([, mime]) => mime === normalizedMime)?.[0]
    || (normalizedMime.startsWith('text/html') ? '.html'
      : normalizedMime.startsWith('application/json') ? '.json'
        : normalizedMime.startsWith('text/csv') ? '.csv'
          : normalizedMime.startsWith('image/') && normalizedMime.endsWith('png') ? '.png'
            : '.txt');
  filename += extension;
  return filename;
}

export class HttpConnector implements Connector {
  readonly descriptor: ConnectorDescriptor = {
    connector_type: 'http',
    version: '1.0.0',
    capabilities: {
      read: true,
      delta_sync: true,
      webhook: false,
      action: false,
      permission_sync: false,
      identity_resolution: false,
    },
    cursor_semantics: OPAQUE_CURSOR_SEMANTICS,
    rate_profile: { requests_per_window: 600, concurrency: 4 },
    credential_requirements: [{ scope: 'http.read', rotation_supported: true }],
    error_taxonomy: CONNECTOR_ERROR_TAXONOMY,
  };

  private readonly items: HttpConnectorItemConfig[];

  constructor(readonly config: HttpConnectorConfig, private readonly fetchImpl: typeof globalThis.fetch = globalThis.fetch) {
    const values = config.items || config.urls || [];
    this.items = values.map((value) => typeof value === 'string' ? { url: value } : value);
  }

  async listChanges(cursor: string | null = null): Promise<ConnectorChangePage> {
    if (!Array.isArray(this.items) || this.items.length === 0) {
      throw new ConnectorError('PERMANENT', 'http config.items or config.urls must contain at least one URL item');
    }
    const previous = decodeCursor<HttpCursor>(cursor, { etags: {} });
    if (!isRecord(previous.etags)) throw new ConnectorError('PERMANENT', 'The HTTP cursor has an invalid shape.');
    const etags: Record<string, string> = { ...previous.etags };
    const items: ConnectorItem[] = [];
    const errors: ConnectorItemFailure[] = [];
    for (const configured of this.items) {
      const sourceId = String(configured.source_id || configured.id || configured.url || '').trim();
      if (!sourceId || !nonEmptyString(configured.url)) {
        errors.push({ item_id: sourceId || undefined, code: 'PERMANENT', message: 'HTTP item URL is required.' });
        continue;
      }
      const headers: Record<string, string> = { ...(configured.headers || {}) };
      if (previous.etags[sourceId]) headers['if-none-match'] = previous.etags[sourceId];
      try {
        const response = await this.fetchImpl(configured.url, { method: 'GET', headers });
        if (response.status === 304) continue;
        if (!response.ok) {
          const retryAfter = Number(response.headers.get('retry-after'));
          errors.push({
            item_id: sourceId,
            code: httpFailure(response.status),
            message: `HTTP ${response.status} while fetching ${configured.url}`,
            retry_after_ms: Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1_000 : undefined,
          });
          continue;
        }
        const content = Buffer.from(await response.arrayBuffer());
        const etag = response.headers.get('etag') || sha256(content);
        etags[sourceId] = etag;
        if (previous.etags[sourceId] === etag) continue;
        const contentType = configured.mime_type || response.headers.get('content-type')?.split(';')[0].trim() || 'text/plain';
        const filename = filenameForHttp(configured, contentType);
        items.push({
          source_id: sourceId,
          title: configured.title || filename,
          filename,
          mime_type: contentType,
          content,
          revision: etag,
          modified_at: response.headers.get('last-modified') || undefined,
          metadata: { url: configured.url },
        });
      } catch (error) {
        errors.push({ item_id: sourceId, code: 'TRANSIENT', message: error instanceof Error ? error.message : String(error) });
      }
    }
    return { items, next_cursor: encodeCursor({ etags } satisfies HttpCursor), errors };
  }

  async listPermissions(_scope: ConnectorPermissionScope): Promise<ConnectorPermissions> {
    return { principal_mappings: [], item_acls: [] };
  }
}

export { HttpConnector as HTTPConnector };

export type ConnectorFactory = (config: Record<string, unknown>) => Connector;

export class ConnectorRegistry {
  private readonly factories = new Map<string, ConnectorFactory>();

  register(connectorType: string, factory: ConnectorFactory, replace = false): void {
    if (!nonEmptyString(connectorType)) throw new ConnectorError('PERMANENT', 'connector type is required');
    if (this.factories.has(connectorType) && !replace) throw new ConnectorError('CONFLICT', `Connector type is already registered: ${connectorType}`);
    this.factories.set(connectorType, factory);
  }

  has(connectorType: string): boolean {
    return this.factories.has(connectorType);
  }

  get(connectorType: string): ConnectorFactory | undefined {
    return this.factories.get(connectorType);
  }

  types(): string[] {
    return [...this.factories.keys()].sort();
  }

  list(): string[] {
    return this.types();
  }

  create(connectorType: string, config: Record<string, unknown>): Connector {
    const factory = this.factories.get(connectorType);
    if (!factory) throw new ConnectorError('NOT_FOUND', `Unknown connector type: ${connectorType}`);
    const connector = factory(config);
    assertConnectorDescriptor(connector.descriptor);
    if (connector.descriptor.connector_type !== connectorType) {
      throw new ConnectorError('PERMANENT', `Connector factory ${connectorType} returned descriptor type ${connector.descriptor.connector_type}`);
    }
    return connector;
  }
}

export const connectorRegistry = new ConnectorRegistry();
connectorRegistry.register('filesystem', (config) => new FilesystemConnector(config as unknown as FilesystemConnectorConfig));
connectorRegistry.register('http', (config) => new HttpConnector(config as unknown as HttpConnectorConfig));

export interface ConnectorInstance {
  id: string;
  tenant_id: string;
  connector_type: string;
  config: Record<string, unknown>;
  credential_ref: string | null;
  schedule_expression: string | null;
  enabled: boolean;
  quarantined: boolean;
  quarantine_reason: string | null;
  quarantined_at: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
  state?: {
    cursor: string | null;
    last_sync_at: string | null;
    last_job_id: string | null;
  };
}

interface ConnectorRow {
  id: string;
  tenant_id: string;
  connector_type: string;
  config_json: string;
  credential_ref: string | null;
  schedule_expression: string | null;
  enabled: number;
  quarantined: number;
  quarantine_reason: string | null;
  quarantined_at: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
  cursor?: string | null;
  last_sync_at?: string | null;
  last_job_id?: string | null;
}

function instanceFromRow(row: ConnectorRow): ConnectorInstance {
  let config: Record<string, unknown>;
  try { config = JSON.parse(row.config_json) as Record<string, unknown>; } catch { config = {}; }
  return {
    id: row.id,
    tenant_id: row.tenant_id,
    connector_type: row.connector_type,
    config,
    credential_ref: decryptTenantSecret(row.tenant_id, row.credential_ref),
    schedule_expression: row.schedule_expression,
    enabled: row.enabled === 1,
    quarantined: row.quarantined === 1,
    quarantine_reason: row.quarantine_reason,
    quarantined_at: row.quarantined_at,
    created_by: row.created_by,
    created_at: row.created_at,
    updated_at: row.updated_at,
    state: {
      cursor: row.cursor ?? null,
      last_sync_at: row.last_sync_at ?? null,
      last_job_id: row.last_job_id ?? null,
    },
  };
}

function rawSecretPath(value: unknown, at = 'config'): string | undefined {
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      const found = rawSecretPath(item, `${at}[${index}]`);
      if (found) return found;
    }
    return undefined;
  }
  if (!isRecord(value)) return undefined;
  for (const [key, nested] of Object.entries(value)) {
    const normalized = key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLocaleLowerCase().replace(/[^a-z0-9]+/g, '_');
    if (/(^|_)(password|secret|token|api_key|apikey|authorization|authentication|credential|private_key|signing_key|encryption_key|cookie|session_key)($|_)/.test(normalized)) {
      return `${at}.${key}`;
    }
    if ((normalized === 'url' || normalized.endsWith('_url')) && typeof nested === 'string') {
      try {
        const parsed = new URL(nested);
        if (parsed.username || parsed.password
          || [...parsed.searchParams.keys()].some((name) => /password|secret|token|api[-_]?key|signature|credential/i.test(name))) {
          return `${at}.${key}`;
        }
      } catch {
        // Connector validation reports malformed URLs during its own dry run.
      }
    }
    const found = rawSecretPath(nested, `${at}.${key}`);
    if (found) return found;
  }
  return undefined;
}

function validateCredentialReference(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(value)) {
    throw new ConnectorError('PERMANENT', 'credential_ref must be a reference name, never a raw credential value');
  }
  if (/^(?:sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-|AKIA[A-Z0-9]{12,}|eyJ[A-Za-z0-9_-]{20,})/.test(value)) {
    throw new ConnectorError('PERMANENT', 'credential_ref looks like raw credential material; supply its reference name instead');
  }
  return value;
}

export interface RegisterConnectorInput {
  tenantId: string;
  principalId: string;
  correlationId: string;
  connectorType: string;
  config: Record<string, unknown>;
  credentialRef?: unknown;
  scheduleExpression?: string | null;
  enabled?: boolean;
}

export function registerConnectorInstance(input: RegisterConnectorInput): ConnectorInstance {
  if (!connectorRegistry.has(input.connectorType)) throw new ConnectorError('NOT_FOUND', `Unknown connector type: ${input.connectorType}`);
  if (!isRecord(input.config)) throw new ConnectorError('PERMANENT', 'config must be an object');
  const secretPath = rawSecretPath(input.config);
  if (secretPath) throw new ConnectorError('PERMANENT', `Raw credentials are not allowed at ${secretPath}; use credential_ref.`);
  const credentialRef = validateCredentialReference(input.credentialRef);
  const protectedCredential = credentialRef ? encryptTenantSecret(input.tenantId, credentialRef) : null;
  const connector = connectorRegistry.create(input.connectorType, input.config);
  assertConnectorDescriptor(connector.descriptor);
  const scheduleExpression = input.scheduleExpression == null || input.scheduleExpression === ''
    ? null
    : String(input.scheduleExpression).trim();
  if (scheduleExpression && scheduleExpression.length > 160) throw new ConnectorError('PERMANENT', 'schedule_expression is too long');
  const connectorId = id('con');
  const createdAt = nowIso();
  transaction((db) => {
    db.prepare(`INSERT INTO connectors
      (id, tenant_id, connector_type, config_json, credential_ref, credential_key_version,
       schedule_expression, enabled, created_by, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(connectorId, input.tenantId, input.connectorType, JSON.stringify(input.config),
        protectedCredential?.ciphertext || null, protectedCredential?.keyVersion || null,
        scheduleExpression, input.enabled === false ? 0 : 1, input.principalId, createdAt, createdAt);
    db.prepare(`INSERT INTO connector_state (tenant_id, connector_id, cursor, last_sync_at, last_job_id, updated_at)
      VALUES (?, ?, NULL, NULL, NULL, ?)`)
      .run(input.tenantId, connectorId, createdAt);
  });
  appendAudit({
    tenantId: input.tenantId,
    principalId: input.principalId,
    action: 'connector.register',
    resourceType: 'connector',
    resourceId: connectorId,
    correlationId: input.correlationId,
    details: { connectorType: input.connectorType, enabled: input.enabled !== false, scheduleExpression },
  });
  return getConnectorInstance(input.tenantId, connectorId)!;
}

export function getConnectorInstance(tenantId: string, connectorId: string): ConnectorInstance | undefined {
  const row = getDb().prepare(`SELECT c.*, s.cursor, s.last_sync_at, s.last_job_id
    FROM connectors c LEFT JOIN connector_state s ON s.tenant_id = c.tenant_id AND s.connector_id = c.id
    WHERE c.tenant_id = ? AND c.id = ?`).get(tenantId, connectorId) as unknown as ConnectorRow | undefined;
  return row ? instanceFromRow(row) : undefined;
}

export function listConnectorInstances(tenantId: string): ConnectorInstance[] {
  const rows = getDb().prepare(`SELECT c.*, s.cursor, s.last_sync_at, s.last_job_id
    FROM connectors c LEFT JOIN connector_state s ON s.tenant_id = c.tenant_id AND s.connector_id = c.id
    WHERE c.tenant_id = ? ORDER BY c.created_at DESC, c.id DESC`).all(tenantId) as unknown as ConnectorRow[];
  return rows.map(instanceFromRow);
}

function connectorForInstance(instance: ConnectorInstance): Connector {
  return connectorRegistry.create(instance.connector_type, instance.config);
}

export interface ConnectorDryRunResult {
  passed: boolean;
  descriptor: ConnectorDescriptor;
  items: number;
  partial_failures: ConnectorItemFailure[];
  next_cursor: string;
  cursor_persisted: false;
}

export async function testConnectorInstance(input: {
  tenantId: string;
  principalId: string;
  connectorId: string;
  correlationId: string;
}): Promise<ConnectorDryRunResult> {
  const instance = getConnectorInstance(input.tenantId, input.connectorId);
  if (!instance) throw new ConnectorError('NOT_FOUND', 'Connector instance not found');
  assertConnectorRuntimeAllowed(input.tenantId, input.connectorId);
  const connector = connectorForInstance(instance);
  assertConnectorDescriptor(connector.descriptor);
  const page = await readConnectorChanges(connector, instance.state?.cursor || null);
  const result: ConnectorDryRunResult = {
    passed: (page.errors || []).length === 0,
    descriptor: connector.descriptor,
    items: page.items.length,
    partial_failures: page.errors || [],
    next_cursor: page.next_cursor,
    cursor_persisted: false,
  };
  appendAudit({
    tenantId: input.tenantId,
    principalId: input.principalId,
    action: 'connector.test',
    resourceType: 'connector',
    resourceId: input.connectorId,
    correlationId: input.correlationId,
    decision: result.passed ? 'allow' : 'error',
    details: { items: result.items, partialFailures: result.partial_failures.map((failure) => failure.code) },
  });
  return result;
}

function normalizePermissions(value: ConnectorChangePage['permissions'] | ConnectorPermissions | undefined): ConnectorPermissions {
  if (!value) return { principal_mappings: [], item_acls: [] };
  if (Array.isArray(value)) return { principal_mappings: [], item_acls: value };
  return {
    principal_mappings: Array.isArray(value.principal_mappings) ? value.principal_mappings : [],
    item_acls: Array.isArray(value.item_acls) ? value.item_acls : [],
  };
}

function securityLabel(value: unknown): SecurityLabel {
  return ['public', 'internal', 'confidential', 'restricted'].includes(String(value))
    ? String(value) as SecurityLabel
    : 'internal';
}

const securityLabelRank: Record<SecurityLabel, number> = {
  public: 0,
  internal: 1,
  confidential: 2,
  restricted: 3,
};

interface PermissionDrift {
  kind: 'unmapped_account' | 'mapping_conflict' | 'missing_item_acl';
  source_account?: string;
  item_id?: string;
  expected_principal?: string;
  observed_principal?: string;
}

function updateDocumentSecurityLabel(
  db: ReturnType<typeof getDb>, tenantId: string, documentId: string, label: SecurityLabel, updatedAt: string,
): void {
  const current = db.prepare('SELECT security_label, source_type FROM documents WHERE tenant_id = ? AND id = ?')
    .get(tenantId, documentId) as { security_label?: string; source_type?: string } | undefined;
  const currentLabel = securityLabel(current?.security_label);
  // Connector-owned documents may return to their configured classification
  // after drift is repaired. A deduplicated document owned by another source
  // retains its higher intrinsic classification.
  const connectorOwned = current?.source_type?.startsWith('connector:') === true;
  const effectiveLabel = !connectorOwned && securityLabelRank[currentLabel] > securityLabelRank[label]
    ? currentLabel
    : label;
  db.prepare('UPDATE documents SET security_label = ?, updated_at = ? WHERE tenant_id = ? AND id = ?')
    .run(effectiveLabel, updatedAt, tenantId, documentId);
  db.prepare('UPDATE fragments SET security_label = ? WHERE tenant_id = ? AND document_id = ?')
    .run(effectiveLabel, tenantId, documentId);
  db.prepare('UPDATE evidence SET security_label = ? WHERE tenant_id = ? AND document_id = ?')
    .run(effectiveLabel, tenantId, documentId);
  db.prepare("UPDATE entities SET security_label = ?, updated_at = ? WHERE tenant_id = ? AND type = 'Document' AND external_id = ?")
    .run(effectiveLabel, updatedAt, tenantId, documentId);
  db.prepare(`UPDATE fragment_fts_morph SET security_label = ?
    WHERE fragment_id IN (SELECT id FROM fragments WHERE tenant_id = ? AND document_id = ?)`)
    .run(effectiveLabel, tenantId, documentId);
  db.prepare(`UPDATE fragment_fts_ngram SET security_label = ?
    WHERE fragment_id IN (SELECT id FROM fragments WHERE tenant_id = ? AND document_id = ?)`)
    .run(effectiveLabel, tenantId, documentId);
}

function recordPermissionDrift(input: {
  tenantId: string;
  principalId: string;
  connectorId: string;
  correlationId: string;
  drift: PermissionDrift;
}): void {
  const createdAt = nowIso();
  const aggregateId = `${input.connectorId}:${sha256(JSON.stringify(input.drift)).slice(0, 16)}`;
  const alreadyRecorded = getDb().prepare(`SELECT 1 AS present FROM outbox
    WHERE tenant_id = ? AND event_type = 'connector.permission_drift' AND aggregate_id = ?
      AND json_extract(payload_json, '$.correlation_id') = ? LIMIT 1`)
    .get(input.tenantId, aggregateId, input.correlationId) as { present: number } | undefined;
  if (alreadyRecorded) return;
  getDb().prepare(`INSERT INTO outbox (id, tenant_id, event_type, aggregate_id, payload_json, created_at)
    VALUES (?, ?, 'connector.permission_drift', ?, ?, ?)`)
    .run(id('evt'), input.tenantId, aggregateId,
      JSON.stringify({ connector_id: input.connectorId, correlation_id: input.correlationId, ...input.drift }), createdAt);
  appendAudit({
    tenantId: input.tenantId,
    principalId: input.principalId,
    action: 'connector.permission_drift',
    resourceType: 'connector',
    resourceId: input.connectorId,
    decision: 'error',
    correlationId: input.correlationId,
    policyId: 'connector-permission-sync',
    policyVersion: '1.0.0',
    details: { ...input.drift },
  });
}

function applyPermissionSnapshot(input: {
  tenantId: string;
  principalId: string;
  connectorId: string;
  correlationId: string;
  permissions: ConnectorPermissions;
  baseSecurityLabel: SecurityLabel;
}): { permissionsApplied: number; driftCount: number } {
  const drift: PermissionDrift[] = [];
  const conflictingAccounts = new Set<string>();
  const proposals = new Map<string, Set<string>>();
  for (const mapping of input.permissions.principal_mappings) {
    if (!nonEmptyString(mapping.source_account) || !nonEmptyString(mapping.principal_id)) continue;
    const targets = proposals.get(mapping.source_account) || new Set<string>();
    targets.add(mapping.principal_id);
    proposals.set(mapping.source_account, targets);
  }
  const itemAclById = new Map<string, ConnectorItemAcl>();
  for (const acl of input.permissions.item_acls) {
    if (!nonEmptyString(acl.item_id) || !Array.isArray(acl.accounts)) continue;
    itemAclById.set(normalizeSourcePath(acl.item_id), {
      item_id: normalizeSourcePath(acl.item_id),
      accounts: [...new Set(acl.accounts.map(String).map((account) => account.trim()).filter(Boolean))],
    });
  }

  const result = transaction((db) => {
    const timestamp = nowIso();
    const proposedAccounts = [...proposals.keys()];
    if (proposedAccounts.length === 0) {
      db.prepare(`DELETE FROM connector_principal_map
        WHERE tenant_id = ? AND connector_id = ? AND managed_by_connector = 1`)
        .run(input.tenantId, input.connectorId);
    } else {
      db.prepare(`DELETE FROM connector_principal_map
        WHERE tenant_id = ? AND connector_id = ? AND managed_by_connector = 1
          AND source_account NOT IN (${proposedAccounts.map(() => '?').join(',')})`)
        .run(input.tenantId, input.connectorId, ...proposedAccounts);
    }
    for (const [sourceAccount, targets] of proposals) {
      if (targets.size > 1) {
        conflictingAccounts.add(sourceAccount);
        const values = [...targets];
        drift.push({ kind: 'mapping_conflict', source_account: sourceAccount, expected_principal: values[0], observed_principal: values[1] });
        continue;
      }
      const proposed = [...targets][0];
      const existing = db.prepare(`SELECT principal_id FROM connector_principal_map
        WHERE tenant_id = ? AND connector_id = ? AND source_account = ?`)
        .get(input.tenantId, input.connectorId, sourceAccount) as { principal_id: string } | undefined;
      if (existing && existing.principal_id !== proposed) {
        conflictingAccounts.add(sourceAccount);
        drift.push({ kind: 'mapping_conflict', source_account: sourceAccount, expected_principal: existing.principal_id, observed_principal: proposed });
        continue;
      }
      db.prepare(`INSERT INTO connector_principal_map
        (tenant_id, connector_id, source_account, principal_id, managed_by_connector, created_at, updated_at)
        VALUES (?, ?, ?, ?, 1, ?, ?)
        ON CONFLICT(tenant_id, connector_id, source_account) DO UPDATE SET
          managed_by_connector = CASE
            WHEN connector_principal_map.managed_by_connector = 0 THEN 0 ELSE excluded.managed_by_connector END,
          updated_at = excluded.updated_at`)
        .run(input.tenantId, input.connectorId, sourceAccount, proposed, timestamp, timestamp);
    }

    const links = db.prepare(`SELECT source_item_id, document_id FROM connector_items
      WHERE tenant_id = ? AND connector_id = ? ORDER BY source_item_id`)
      .all(input.tenantId, input.connectorId) as Array<{ source_item_id: string; document_id: string }>;
    const restrictedDocuments = new Set<string>();
    for (const documentId of new Set(links.map((link) => link.document_id))) {
      // A permission snapshot replaces the connector's complete grant set.
      // Delete once per document, then union grants from every source item
      // bound to that document (content-hash de-duplication can create this).
      db.prepare(`DELETE FROM resource_acl
        WHERE tenant_id = ? AND resource_type = 'document' AND resource_id = ? AND connector_id = ?`)
        .run(input.tenantId, documentId, input.connectorId);
    }
    for (const link of links) {
      const acl = itemAclById.get(normalizeSourcePath(link.source_item_id));
      const accounts = acl?.accounts || [];
      let restrictedByDrift = false;
      if (!acl) {
        drift.push({ kind: 'missing_item_acl', item_id: link.source_item_id });
        restrictedByDrift = true;
      }
      for (const sourceAccount of accounts) {
        if (conflictingAccounts.has(sourceAccount)) {
          restrictedByDrift = true;
          if (!drift.some((item) => item.kind === 'mapping_conflict' && item.source_account === sourceAccount && item.item_id === link.source_item_id)) {
            drift.push({ kind: 'mapping_conflict', source_account: sourceAccount, item_id: link.source_item_id });
          }
          continue;
        }
        const mapping = db.prepare(`SELECT principal_id FROM connector_principal_map
          WHERE tenant_id = ? AND connector_id = ? AND source_account = ?`)
          .get(input.tenantId, input.connectorId, sourceAccount) as { principal_id: string } | undefined;
        if (!mapping) {
          restrictedByDrift = true;
          drift.push({ kind: 'unmapped_account', source_account: sourceAccount, item_id: link.source_item_id });
          continue;
        }
        db.prepare(`INSERT OR IGNORE INTO resource_acl
          (tenant_id, resource_type, resource_id, principal_id, source_account, connector_id, permission, created_at, updated_at)
          VALUES (?, 'document', ?, ?, ?, ?, 'read', ?, ?)`)
          .run(input.tenantId, link.document_id, mapping.principal_id, sourceAccount, input.connectorId, timestamp, timestamp);
      }
      db.prepare(`UPDATE connector_items SET permission_managed = 1, updated_at = ?
        WHERE tenant_id = ? AND connector_id = ? AND source_item_id = ?`)
        .run(timestamp, input.tenantId, input.connectorId, link.source_item_id);
      if (restrictedByDrift) restrictedDocuments.add(link.document_id);
    }
    for (const documentId of new Set(links.map((link) => link.document_id))) {
      const sensitivity = db.prepare('SELECT sensitivity_summary FROM documents WHERE tenant_id = ? AND id = ?')
        .get(input.tenantId, documentId) as { sensitivity_summary?: string } | undefined;
      let hasSecret = false;
      try { hasSecret = Number((JSON.parse(sensitivity?.sensitivity_summary || '{}') as { secret?: number }).secret || 0) > 0; } catch { hasSecret = true; }
      updateDocumentSecurityLabel(db, input.tenantId, documentId,
        restrictedDocuments.has(documentId) || hasSecret ? 'restricted' : input.baseSecurityLabel, timestamp);
    }
    return { permissionsApplied: links.length, driftCount: drift.length };
  });
  for (const item of drift) recordPermissionDrift({ ...input, drift: item });
  invalidateSearchCache();
  return result;
}

function itemBuffer(item: ConnectorItem): Buffer {
  if (Buffer.isBuffer(item.content)) return item.content;
  if (typeof item.content === 'string') return Buffer.from(item.content, 'utf8');
  throw new ConnectorError('PERMANENT', `Connector item ${item.source_id} has no content`);
}

function safeFilename(item: ConnectorItem): string {
  let filename = path.basename(item.filename || item.source_id || 'document.txt');
  if (!path.extname(filename)) filename += '.txt';
  return filename;
}

async function ingestConnectorContent(input: Parameters<typeof ingestDocument>[0]): Promise<Awaited<ReturnType<typeof ingestDocument>>> {
  let result = await ingestDocument(input);
  if (result.status !== 'duplicate') return result;
  const duplicate = getDb().prepare('SELECT status FROM documents WHERE tenant_id = ? AND id = ?')
    .get(input.tenantId, result.documentId) as { status: string } | undefined;
  if (duplicate?.status !== 'deleted') return result;

  // A source can disappear and later return with its original bytes. The
  // ingest pipeline keeps deletion tombstones, so retire an unlinked tombstone
  // before asking that same pipeline to index the reappeared item again.
  const linkCount = Number((getDb().prepare(`SELECT count(*) AS count FROM connector_items
    WHERE tenant_id = ? AND document_id = ?`).get(input.tenantId, result.documentId) as { count: number }).count);
  if (linkCount > 0) {
    throw new ConnectorError('CONFLICT', 'A deleted duplicate is still bound to a connector item and cannot be re-indexed safely.');
  }
  transaction((db) => {
    db.prepare(`DELETE FROM resource_acl WHERE tenant_id = ? AND resource_type = 'document' AND resource_id = ?`)
      .run(input.tenantId, result.documentId);
    db.prepare('DELETE FROM document_versions WHERE tenant_id = ? AND document_id = ?')
      .run(input.tenantId, result.documentId);
    db.prepare('DELETE FROM documents WHERE tenant_id = ? AND id = ? AND status = \'deleted\'')
      .run(input.tenantId, result.documentId);
  });
  result = await ingestDocument(input);
  return result;
}

export interface ConnectorSyncResult {
  job_id: string;
  connector_id: string;
  status: 'completed';
  items_seen: number;
  ingested: number;
  duplicates: number;
  deleted: number;
  permissions_applied: number;
  drift_count: number;
  next_cursor: string;
}

function deleteConnectorDocumentIfLastLink(input: {
  tenantId: string;
  principalId: string;
  correlationId: string;
  documentId: string;
}): void {
  const linkCount = Number((getDb().prepare(`SELECT count(*) AS count FROM connector_items
    WHERE tenant_id = ? AND document_id = ?`).get(input.tenantId, input.documentId) as { count: number }).count);
  const document = getDb().prepare('SELECT source_type, status FROM documents WHERE tenant_id = ? AND id = ?')
    .get(input.tenantId, input.documentId) as { source_type: string; status: string } | undefined;
  if (linkCount <= 1 && document?.status !== 'deleted' && document?.source_type.startsWith('connector:')) {
    deleteDocumentCascade({ tenantId: input.tenantId, documentId: input.documentId,
      principalId: input.principalId, correlationId: input.correlationId, reason: 'manual' });
  }
}

const activeConnectorSyncs = new Set<string>();

async function runConnectorSyncCycle(input: {
  tenantId: string;
  principalId: string;
  connectorId: string;
  correlationId: string;
}): Promise<ConnectorSyncResult> {
  const instance = getConnectorInstance(input.tenantId, input.connectorId);
  if (!instance) throw new ConnectorError('NOT_FOUND', 'Connector instance not found');
  assertConnectorRuntimeAllowed(input.tenantId, input.connectorId);
  if (!instance.enabled) throw new ConnectorError('CONFLICT', 'Connector instance is disabled');
  const connector = connectorForInstance(instance);
  const jobId = id('job');
  const startedAt = nowIso();
  try {
    const staleBefore = new Date(Date.now() - 2 * 60 * 60_000).toISOString();
    getDb().prepare(`UPDATE jobs SET status = 'failed', stage = 'dead_letter',
      error = COALESCE(error, 'stale connector sync lease recovered'), updated_at = ?
      WHERE tenant_id = ? AND resource_id = ? AND job_type = 'connector_sync'
        AND status = 'running' AND updated_at < ?`)
      .run(startedAt, input.tenantId, input.connectorId, staleBefore);
    getDb().prepare(`INSERT INTO jobs
      (id, tenant_id, job_type, lane, resource_id, status, stage, progress, attempts, checkpoint_json, created_at, updated_at)
      VALUES (?, ?, 'connector_sync', 'batch', ?, 'running', 'list_changes', 0.05, 1, ?, ?, ?)`)
      .run(jobId, input.tenantId, input.connectorId, JSON.stringify({ connectorId: input.connectorId }), startedAt, startedAt);
  } catch (error) {
    if (error instanceof Error && /unique|constraint/i.test(error.message)) {
      throw new ConnectorError('CONFLICT', 'A synchronization cycle is already running for this connector instance.');
    }
    throw error;
  }

  let itemsSeen = 0;
  let ingested = 0;
  let duplicates = 0;
  let deleted = 0;
  let releaseLane: () => void = () => undefined;
  try {
    releaseLane = await acquireJobLane('batch');
    const page = await readConnectorChanges(connector, instance.state?.cursor || null);
    itemsSeen = page.items.length;
    let permissions: ConnectorPermissions | undefined;
    let permissionsApplied = 0;
    let driftCount = 0;
    if (connector.descriptor.capabilities.permission_sync) {
      getDb().prepare("UPDATE jobs SET stage = 'permission_preflight', progress = 0.15, updated_at = ? WHERE id = ?")
        .run(nowIso(), jobId);
      permissions = normalizePermissions(await readConnectorPermissions(connector, '*'));
      const preflight = applyPermissionSnapshot({
        tenantId: input.tenantId,
        principalId: input.principalId,
        connectorId: input.connectorId,
        correlationId: input.correlationId,
        permissions,
        baseSecurityLabel: securityLabel(instance.config.security_label),
      });
      permissionsApplied = preflight.permissionsApplied;
      driftCount = preflight.driftCount;
    }

    // A page cursor is advanced only when every item in the page is usable.
    // Content mutations are aborted on partial failure, while the independent
    // authoritative permission snapshot above still revokes stale access.
    if ((page.errors || []).length > 0) {
      const first = page.errors![0];
      throw new ConnectorError(first.code, `Connector partial failure for ${first.item_id || 'item'}: ${first.message}`);
    }
    getDb().prepare("UPDATE jobs SET stage = 'ingest', progress = 0.2, checkpoint_json = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify({ connectorId: input.connectorId, itemsSeen }), nowIso(), jobId);

    for (const item of page.items) {
      if (!nonEmptyString(item.source_id)) throw new ConnectorError('PERMANENT', 'Connector item source_id is required');
      const existing = getDb().prepare(`SELECT document_id FROM connector_items
        WHERE tenant_id = ? AND connector_id = ? AND source_item_id = ?`)
        .get(input.tenantId, input.connectorId, item.source_id) as { document_id: string } | undefined;
      if (item.deleted) {
        if (!existing) continue;
        // Keep the source binding until cascade succeeds. If deletion fails,
        // replaying the old cursor can safely try the same deletion again.
        deleteConnectorDocumentIfLastLink({ ...input, documentId: existing.document_id });
        transaction((db) => {
          db.prepare(`DELETE FROM resource_acl WHERE tenant_id = ? AND resource_type = 'document'
            AND resource_id = ? AND connector_id = ?`).run(input.tenantId, existing.document_id, input.connectorId);
          db.prepare(`DELETE FROM connector_items WHERE tenant_id = ? AND connector_id = ? AND source_item_id = ?`)
            .run(input.tenantId, input.connectorId, item.source_id);
        });
        deleted += 1;
        continue;
      }
      const filename = safeFilename(item);
      const result = await ingestConnectorContent({
        tenantId: input.tenantId,
        principalId: input.principalId,
        provenance: { actorKind: 'connector', originalUrl: typeof item.metadata?.url === 'string' ? item.metadata.url : undefined },
        title: item.title || filename,
        filename,
        mimeType: item.mime_type || mimeByExtension[path.extname(filename).toLocaleLowerCase()] || 'text/plain',
        buffer: itemBuffer(item),
        collectionId: String(instance.config.collection_id || 'col_connectors'),
        projectId: nonEmptyString(instance.config.project_id) ? instance.config.project_id : undefined,
        securityLabel: securityLabel(instance.config.security_label),
        author: nonEmptyString(instance.config.author) ? instance.config.author : input.principalId,
        // The outer connector_sync job owns the batch lease for the complete
        // fetch/ingest/permission cycle, so the child remains batch metadata
        // without acquiring that same lease a second time.
        bulk: true,
        batchLeaseHeld: true,
      });
      if (result.status === 'duplicate') duplicates += 1;
      else ingested += 1;
      const timestamp = nowIso();
      if (existing && existing.document_id !== result.documentId) {
        deleteConnectorDocumentIfLastLink({ ...input, documentId: existing.document_id });
      }
      transaction((db) => {
        if (existing && existing.document_id !== result.documentId) {
          db.prepare(`DELETE FROM resource_acl WHERE tenant_id = ? AND resource_type = 'document'
            AND resource_id = ? AND connector_id = ?`).run(input.tenantId, existing.document_id, input.connectorId);
        }
        if (result.status === 'indexed') {
          db.prepare("UPDATE documents SET source_type = ?, updated_at = ? WHERE tenant_id = ? AND id = ?")
            .run(`connector:${instance.connector_type}`, timestamp, input.tenantId, result.documentId);
        }
        db.prepare(`INSERT INTO connector_items
          (tenant_id, connector_id, source_item_id, document_id, source_revision, permission_managed, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(tenant_id, connector_id, source_item_id) DO UPDATE SET
            document_id = excluded.document_id, source_revision = excluded.source_revision,
            permission_managed = excluded.permission_managed, updated_at = excluded.updated_at`)
          .run(input.tenantId, input.connectorId, item.source_id, result.documentId, item.revision || result.contentHash,
            connector.descriptor.capabilities.permission_sync ? 1 : 0, timestamp, timestamp);
      });
    }

    if (permissions) {
      getDb().prepare("UPDATE jobs SET stage = 'permission_sync', progress = 0.75, updated_at = ? WHERE id = ?")
        .run(nowIso(), jobId);
      const applied = applyPermissionSnapshot({
        tenantId: input.tenantId,
        principalId: input.principalId,
        connectorId: input.connectorId,
        correlationId: input.correlationId,
        permissions,
        baseSecurityLabel: securityLabel(instance.config.security_label),
      });
      permissionsApplied = applied.permissionsApplied;
      driftCount = applied.driftCount;
    }

    const completedAt = nowIso();
    const result: ConnectorSyncResult = {
      job_id: jobId,
      connector_id: input.connectorId,
      status: 'completed',
      items_seen: itemsSeen,
      ingested,
      duplicates,
      deleted,
      permissions_applied: permissionsApplied,
      drift_count: driftCount,
      next_cursor: page.next_cursor,
    };
    transaction((db) => {
      db.prepare(`INSERT INTO connector_state (tenant_id, connector_id, cursor, last_sync_at, last_job_id, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(tenant_id, connector_id) DO UPDATE SET cursor = excluded.cursor,
          last_sync_at = excluded.last_sync_at, last_job_id = excluded.last_job_id, updated_at = excluded.updated_at`)
        .run(input.tenantId, input.connectorId, page.next_cursor, completedAt, jobId, completedAt);
      db.prepare(`UPDATE jobs SET status = 'completed', stage = 'completed', progress = 1,
        checkpoint_json = ?, updated_at = ? WHERE id = ?`)
        .run(JSON.stringify({ connectorId: input.connectorId, itemsSeen, ingested, duplicates, deleted,
          permissionsApplied, driftCount }), completedAt, jobId);
      appendAudit({
        tenantId: input.tenantId,
        principalId: input.principalId,
        action: 'connector.sync',
        resourceType: 'connector',
        resourceId: input.connectorId,
        correlationId: input.correlationId,
        details: { jobId, itemsSeen, ingested, duplicates, deleted, permissionsApplied, driftCount },
      });
    });
    invalidateSearchCache();
    return result;
  } catch (error) {
    getDb().prepare(`UPDATE jobs SET status = 'failed', stage = 'dead_letter', error = ?,
      checkpoint_json = ?, updated_at = ? WHERE id = ?`)
      .run(error instanceof Error ? error.message : String(error), JSON.stringify({ connectorId: input.connectorId,
        itemsSeen, ingested, duplicates, deleted }), nowIso(), jobId);
    appendAudit({
      tenantId: input.tenantId,
      principalId: input.principalId,
      action: 'connector.sync',
      resourceType: 'connector',
      resourceId: input.connectorId,
      correlationId: input.correlationId,
      decision: 'error',
      details: { jobId, error: error instanceof ConnectorError ? error.code : 'TRANSIENT' },
    });
    throw error;
  } finally {
    releaseLane();
  }
}

export async function syncConnectorInstance(input: {
  tenantId: string;
  principalId: string;
  connectorId: string;
  correlationId: string;
}): Promise<ConnectorSyncResult> {
  const lockKey = `${input.tenantId}\u0000${input.connectorId}`;
  if (activeConnectorSyncs.has(lockKey)) {
    throw new ConnectorError('CONFLICT', 'A synchronization cycle is already running for this connector instance.');
  }
  activeConnectorSyncs.add(lockKey);
  try {
    return await runConnectorSyncCycle(input);
  } finally {
    activeConnectorSyncs.delete(lockKey);
  }
}

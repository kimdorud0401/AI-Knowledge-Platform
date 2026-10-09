import { config } from './config.js';
import { getDb, transaction, prepareRead } from './db.js';
import { nowIso, sha256 } from './id.js';
import { canonicalJson } from './supplychain.js';
import { appendAudit } from './audit.js';
import { PackageError } from './package-error.js';
import type { Principal } from '../shared/types.js';

type Row = Record<string, any>;
type ConnectorOrigin = {kind: 'connector'; connector_id: string; connector_type: string; source_items: string[];
  accounts: {source_account: string; principal_id: string}[]};
type PackageOrigin = {kind: 'package'; source_tenant_id: string; package_id: string; source_acl_sha256: string};
export interface SourceAccess {
  document_id: string;
  restricted: boolean;
  principals: string[];
  origins: (ConnectorOrigin | PackageOrigin)[];
}
export interface PackageIdentityMapping {source_principal_id: string; destination_principal_id: string | null}
export function packageIdentityRealm(): string {
  return config.authMode === 'oidc' ? canonicalJson({mode: 'oidc', issuer: config.oidcIssuer, audience: config.oidcAudience}) : config.authMode;
}
function invalid(message: string): never {throw new PackageError(400, 'PACKAGE_SOURCE_ACL_INVALID', message);}
function text(value: unknown): value is string {return typeof value === 'string' && value.trim() === value && value.length > 0 && value.length <= 512 && !/[\u0000-\u001f\u007f]/u.test(value);}
function record(value: unknown): value is Row {return Boolean(value && typeof value === 'object' && !Array.isArray(value));}
function keys(value: Row, names: string[]): boolean {return Object.keys(value).length === names.length && names.every(key => Object.hasOwn(value, key));}
function strings(value: unknown): value is string[] {return Array.isArray(value) && value.every(text) && new Set(value).size === value.length;}
const sorted = (values: string[]) => [...new Set(values)].sort();

export function assertPackageAdministrator(principal: Principal, tenantId: string): void {
  if (principal.tenantId !== tenantId || principal.agent || !principal.roles.some(role => ['admin','knowledge-admin','platform-admin'].includes(role.toLowerCase()))) {
    throw new PackageError(403, 'ADMIN_REQUIRED', 'Package transfer and access mapping require a human administrator.');
  }
}

/** The snapshot is an additional document restriction, independent of any live connector. */
export function packageDocumentReadable(tenantId: string, documentId: string, principalId: string): boolean {
  const row = prepareRead('SELECT identity_realm,principals_json FROM package_document_access WHERE tenant_id=? AND document_id=?')
    .get(tenantId, documentId) as Row | undefined;
  if (!row) return true;
  try {return row.identity_realm === packageIdentityRealm() && JSON.parse(row.principals_json).includes(principalId);} catch {return false;}
}
export function packageAccessRevision(tenantId: string): string {
  return sha256(canonicalJson({realm: packageIdentityRealm(), rows: getDb().prepare(
    'SELECT document_id,identity_realm,principals_json,revision FROM package_document_access WHERE tenant_id=? ORDER BY document_id').all(tenantId)}));
}

/** No live connector configuration, credential, or schedule leaves the source. */
export function collectSourceAccess(tenantId: string, documents: Row[]): SourceAccess[] {
  const db = getDb();
  return documents.map(document => {
    const links = db.prepare('SELECT connector_id,source_item_id,permission_managed FROM connector_items WHERE tenant_id=? AND document_id=? ORDER BY connector_id,source_item_id')
      .all(tenantId, document.id) as Row[];
    const imported = db.prepare('SELECT * FROM package_document_access WHERE tenant_id=? AND document_id=?').get(tenantId, document.id) as Row | undefined;
    const managed = links.some(link => link.permission_managed === 1), origins: SourceAccess['origins'] = [];
    let principals: string[] = [];
    if (managed) {
      const grants = db.prepare("SELECT connector_id,source_account,principal_id FROM resource_acl WHERE tenant_id=? AND resource_type='document' AND resource_id=? AND permission='read' ORDER BY connector_id,source_account,principal_id")
        .all(tenantId, document.id) as Row[];
      const connectorIds = sorted(links.map(link => link.connector_id));
      if (grants.some(grant => !connectorIds.includes(grant.connector_id))) invalid('A source grant has no matching connector item.');
      for (const connectorId of connectorIds) {
        const connector = db.prepare('SELECT connector_type FROM connectors WHERE tenant_id=? AND id=?').get(tenantId, connectorId) as Row | undefined;
        if (!connector) throw new PackageError(409, 'PACKAGE_SOURCE_ACL_UNMAPPED', 'A permission-managed document has no connector identity. Repair its connector metadata before export.');
        origins.push({kind: 'connector', connector_id: connectorId, connector_type: connector.connector_type,
          source_items: sorted(links.filter(link => link.connector_id === connectorId).map(link => link.source_item_id)),
          accounts: grants.filter(grant => grant.connector_id === connectorId).map(grant => ({source_account: grant.source_account, principal_id: grant.principal_id}))});
      }
      principals = sorted(grants.map(grant => grant.principal_id));
    }
    if (imported) {
      const allowed: string[] = imported.identity_realm === packageIdentityRealm() ? JSON.parse(imported.principals_json) : [];
      principals = managed ? principals.filter(principal => allowed.includes(principal)) : sorted(allowed);
      origins.push({kind: 'package', source_tenant_id: imported.source_tenant_id, package_id: imported.package_id,
        source_acl_sha256: sha256(imported.source_access_json)});
    }
    return {document_id: document.id, restricted: managed || Boolean(imported), principals, origins};
  });
}

export function validateSourceAccess(provenance: Row, version: string): SourceAccess[] {
  if (version !== '1.3.0') {
    if (provenance.source_access !== undefined) invalid('Source access snapshots require package format 1.3.0.');
    return [];
  }
  const rows = provenance.source_access, ids = new Set<string>();
  if (!Array.isArray(rows) || rows.length !== provenance.documents.length) invalid('Every document needs an explicit source access snapshot.');
  const documents = new Set(provenance.documents.map((row: Row) => row.id));
  for (const row of rows) {
    if (!record(row) || !keys(row, ['document_id','restricted','principals','origins']) || !documents.has(row.document_id) || ids.has(row.document_id)
      || typeof row.restricted !== 'boolean' || !strings(row.principals) || !Array.isArray(row.origins)
      || row.restricted && row.origins.length === 0 || !row.restricted && (row.principals.length > 0 || row.origins.length > 0)) invalid('Invalid document access snapshot.');
    ids.add(row.document_id);
    const originIds = new Set<string>();
    for (const origin of row.origins) {
      if (!record(origin)) invalid('Invalid access origin.');
      if (origin.kind === 'connector') {
        if (!keys(origin, ['kind','connector_id','connector_type','source_items','accounts']) || !text(origin.connector_id) || !text(origin.connector_type)
          || !strings(origin.source_items) || !origin.source_items.length || !Array.isArray(origin.accounts)
          || origin.accounts.some(account => !record(account) || !keys(account, ['source_account','principal_id']) || !text(account.source_account) || !text(account.principal_id))
          || new Set(origin.accounts.map(account => account.source_account)).size !== origin.accounts.length) invalid('Invalid connector access origin.');
      } else if (origin.kind === 'package') {
        if (!keys(origin, ['kind','source_tenant_id','package_id','source_acl_sha256']) || !text(origin.source_tenant_id) || !text(origin.package_id)
          || typeof origin.source_acl_sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(origin.source_acl_sha256)) invalid('Invalid package access origin.');
      } else invalid('Unknown access origin.');
      const key = origin.kind === 'connector' ? `connector:${origin.connector_id}` : `package:${origin.source_tenant_id}:${origin.package_id}`;
      if (originIds.has(key)) invalid('Duplicate access origin.');
      originIds.add(key);
    }
  }
  return rows as SourceAccess[];
}

export function requiredPackageIdentities(entries: SourceAccess[]): string[] {return sorted(entries.flatMap(entry => entry.principals));}
export function normalizePackageMappings(tenantId: string, entries: SourceAccess[], input: unknown): PackageIdentityMapping[] {
  const required = requiredPackageIdentities(entries);
  if (input === undefined && required.length === 0) return [];
  if (!Array.isArray(input)) throw new PackageError(409, 'PACKAGE_SOURCE_ACL_UNMAPPED', 'Map every source principal to a destination principal, or explicitly deny it with null.', {required_source_principals: required});
  const mappings = new Map<string, string | null>();
  for (const row of input) {
    if (!record(row) || !keys(row, ['source_principal_id','destination_principal_id']) || !text(row.source_principal_id)
      || row.destination_principal_id !== null && !text(row.destination_principal_id) || mappings.has(row.source_principal_id) || !required.includes(row.source_principal_id)) {
      throw new PackageError(400, 'PACKAGE_IDENTITY_MAPPING_INVALID', 'Identity mappings must be unique, explicit, and limited to the source principals in this package.');
    }
    if (row.destination_principal_id !== null && config.authMode === 'local'
      && !getDb().prepare("SELECT 1 FROM local_users WHERE tenant_id=? AND id=? AND status='active'").get(tenantId, row.destination_principal_id)) {
      throw new PackageError(400, 'PACKAGE_DESTINATION_IDENTITY_INVALID', 'Choose an active destination account in this tenant, or deny the source principal.');
    }
    mappings.set(row.source_principal_id, row.destination_principal_id);
  }
  const missing = required.filter(principal => !mappings.has(principal));
  if (missing.length) throw new PackageError(409, 'PACKAGE_SOURCE_ACL_UNMAPPED', 'Every source principal needs an explicit destination or denial.', {required_source_principals: missing});
  return required.map(source => ({source_principal_id: source, destination_principal_id: mappings.get(source)!}));
}
function mappedPrincipals(entry: SourceAccess, mappings: PackageIdentityMapping[]): string[] {
  return sorted(mappings.filter(mapping => entry.principals.includes(mapping.source_principal_id) && mapping.destination_principal_id !== null)
    .map(mapping => mapping.destination_principal_id!));
}
function accessConflict(): never {throw new PackageError(409, 'PACKAGE_SOURCE_ACL_CONFLICT', 'An existing document has different source access ownership or restrictions. Use a clean destination; only an explicitly approved overwrite can replace an earlier imported snapshot from the same source.');}
export function assertPackageAccessCompatible(tenantId: string, sourceTenantId: string, entries: SourceAccess[], overwrite: boolean): void {
  const db = getDb();
  for (const entry of entries.filter(entry => entry.restricted)) {
    const existing = db.prepare('SELECT tenant_id FROM documents WHERE id=?').get(entry.document_id) as Row | undefined;
    if (!existing) continue;
    const imported = db.prepare('SELECT source_tenant_id,source_access_json FROM package_document_access WHERE tenant_id=? AND document_id=?').get(tenantId, entry.document_id) as Row | undefined;
    if (existing.tenant_id !== tenantId || !imported || imported.source_tenant_id !== sourceTenantId
      || !overwrite && imported.source_access_json !== canonicalJson(entry)) accessConflict();
  }
}
/** Runs inside the same transaction as document, proof, and migration insertion. */
export function importPackageAccess(input: {tenantId: string; principalId: string; correlationId: string; sourceTenantId: string; packageId: string; packageHash: string;
  entries: SourceAccess[]; mappings: PackageIdentityMapping[]; overwrite: boolean}): {created: number; replaced: number; retained: number} {
  const db = getDb(), counts = {created: 0, replaced: 0, retained: 0}, at = nowIso();
  for (const entry of input.entries.filter(entry => entry.restricted)) {
    if (!db.prepare('SELECT 1 FROM documents WHERE tenant_id=? AND id=?').get(input.tenantId, entry.document_id)) accessConflict();
    const existing = db.prepare('SELECT * FROM package_document_access WHERE tenant_id=? AND document_id=?').get(input.tenantId, entry.document_id) as Row | undefined;
    if (existing && !input.overwrite) {counts.retained++; continue;}
    const values = [input.sourceTenantId, input.packageId, input.packageHash, canonicalJson(entry), canonicalJson(input.mappings.filter(mapping => entry.principals.includes(mapping.source_principal_id))),
      canonicalJson(mappedPrincipals(entry, input.mappings)), packageIdentityRealm()];
    if (existing) {
      db.prepare(`UPDATE package_document_access SET source_tenant_id=?,package_id=?,package_sha256=?,source_access_json=?,identity_mappings_json=?,principals_json=?,identity_realm=?,revision=revision+1,updated_by=?,updated_at=? WHERE tenant_id=? AND document_id=?`)
        .run(...values, input.principalId, at, input.tenantId, entry.document_id); counts.replaced++;
    } else {
      db.prepare(`INSERT INTO package_document_access(source_tenant_id,package_id,package_sha256,source_access_json,identity_mappings_json,principals_json,identity_realm,revision,updated_by,updated_at,tenant_id,document_id,created_at)
        VALUES (?,?,?,?,?,?,?,1,?,?,?,?,?)`).run(...values, input.principalId, at, input.tenantId, entry.document_id, at); counts.created++;
    }
    appendAudit({tenantId: input.tenantId, principalId: input.principalId, correlationId: input.correlationId, action: 'package.access.import', resourceType: 'document', resourceId: entry.document_id,
      details: {package_id: input.packageId, package_sha256: input.packageHash, source_tenant_id: input.sourceTenantId, revision: Number(existing?.revision || 0) + 1,
        source_access: entry, identity_mappings: JSON.parse(String(values[4])),
        before: existing ? {source_tenant_id: existing.source_tenant_id, package_id: existing.package_id, package_sha256: existing.package_sha256,
          source_access: JSON.parse(existing.source_access_json), identity_mappings: JSON.parse(existing.identity_mappings_json), identity_realm: existing.identity_realm, revision: existing.revision} : null}});
  }
  return counts;
}
export function packageIdentityState(tenantId: string): unknown {
  return {realm: packageIdentityRealm(), users: config.authMode === 'local' ? getDb().prepare(
    'SELECT id,status,roles_json,collection_ids_json,project_ids_json,clearance,must_change_password FROM local_users WHERE tenant_id=? ORDER BY id').all(tenantId) : []};
}
export function packageIdentityOptions(tenantId: string): Row {
  return {auth_mode: config.authMode, oidc_issuer: config.authMode === 'oidc' ? config.oidcIssuer : undefined,
    destination_accounts: config.authMode === 'local' ? getDb().prepare("SELECT id,display_name FROM local_users WHERE tenant_id=? AND status='active' ORDER BY display_name,id").all(tenantId) : []};
}
export function listPackageAccess(principal: Principal): Row[] {
  assertPackageAdministrator(principal, principal.tenantId);
  return (getDb().prepare('SELECT * FROM package_document_access WHERE tenant_id=? ORDER BY document_id').all(principal.tenantId) as Row[]).map(row => ({
    document_id: row.document_id, source_tenant_id: row.source_tenant_id, package_id: row.package_id, package_sha256: row.package_sha256,
    source_access: JSON.parse(row.source_access_json), identity_mappings: JSON.parse(row.identity_mappings_json), destination_principals: JSON.parse(row.principals_json),
    identity_realm_matches: row.identity_realm === packageIdentityRealm(), revision: row.revision, updated_by: row.updated_by, updated_at: row.updated_at,
  }));
}
export function remapPackageAccess(principal: Principal, documentId: string, input: Row, correlationId: string): Row {
  assertPackageAdministrator(principal, principal.tenantId);
  return transaction(db => {
    const row = db.prepare('SELECT * FROM package_document_access WHERE tenant_id=? AND document_id=?').get(principal.tenantId, documentId) as Row | undefined;
    if (!row) throw new PackageError(404, 'PACKAGE_SOURCE_ACL_NOT_FOUND', 'The imported access snapshot was not found.');
    if (!Number.isSafeInteger(input.revision) || input.revision !== row.revision) throw new PackageError(409, 'PACKAGE_SOURCE_ACL_REVISION_CONFLICT', 'Access mappings changed. Reload the current snapshot before applying another change.');
    const source = JSON.parse(row.source_access_json) as SourceAccess, mappings = normalizePackageMappings(principal.tenantId, [source], input.identity_mappings);
    const principals = mappedPrincipals(source, mappings), at = nowIso();
    db.prepare('UPDATE package_document_access SET identity_mappings_json=?,principals_json=?,identity_realm=?,revision=revision+1,updated_by=?,updated_at=? WHERE tenant_id=? AND document_id=?')
      .run(canonicalJson(mappings), canonicalJson(principals), packageIdentityRealm(), principal.principalId, at, principal.tenantId, documentId);
    appendAudit({tenantId: principal.tenantId, principalId: principal.principalId, action: 'package.access.remap', resourceType: 'document', resourceId: documentId,
      correlationId, details: {before_revision: row.revision, revision: row.revision + 1, before_mappings: JSON.parse(row.identity_mappings_json), identity_mappings: mappings}});
    return {document_id: documentId, revision: row.revision + 1, destination_principals: principals, updated_at: at};
  });
}

import { getDb } from './db.js';
import { nowIso } from './id.js';
import { PackageError } from './package-error.js';
import { canonicalJson } from './supplychain.js';

type Row = Record<string, any>;
export const provenanceTransferTables = ['source_provenance', 'source_reviews', 'verified_source_versions',
  'verified_source_links', 'deleted_evidence_access', 'source_imports'] as const;
const labels = ['public', 'internal', 'confidential', 'restricted'];
function invalid(message: string): never {throw new PackageError(400, 'PACKAGE_PROVENANCE_INVALID', message);}
function conflict(): never {throw new PackageError(409, 'PACKAGE_PROVENANCE_CONFLICT', 'Existing source identities or proof dependencies differ from this package. Import into a clean destination or resolve the source conflict first.');}
function array(value: unknown, label: string): Row[] {
  if (!Array.isArray(value) || value.some(row => !row || typeof row !== 'object' || Array.isArray(row))) invalid(`${label} must contain records.`);
  return value;
}
function json(value: unknown): any {
  if (typeof value !== 'string') invalid('Provenance JSON must be a string.');
  try {return JSON.parse(value);} catch {return invalid('Provenance JSON is invalid.');}
}
function text(value: unknown): value is string {return typeof value === 'string' && value.length > 0;}
function timestamp(value: unknown): boolean {return typeof value === 'string' && Number.isFinite(Date.parse(value));}
function hash(value: unknown): boolean {return typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);}
function sourceUrl(value: unknown): boolean {
  if (value == null) return true;
  if (typeof value !== 'string') return false;
  try {const url = new URL(value); return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password;} catch {return false;}
}
function index(rows: Row[], key: string): Map<string, Row> {
  const result = new Map<string, Row>();
  for (const row of rows) {
    if (!text(row[key]) || result.has(row[key])) invalid(`Duplicate or missing ${key}.`);
    result.set(row[key], row);
  }
  return result;
}
function unknownProvenance(version: Row): Row {
  return {version_id: version.id, tenant_id: version.tenant_id, document_id: version.document_id,
    original_hash: version.content_hash, original_url: null, ingested_by: 'package:unknown', actor_kind: 'system',
    content_origin: 'unknown', derived_from_json: '[]', source_class: 'unknown', trust_level: 'unreviewed',
    origin_group: `content:${version.content_hash}`, published_at: null, valid_from: null, valid_to: null,
    reviewed_by: null, reviewed_at: null, captured_at: version.created_at, updated_at: version.created_at};
}

/** Export only the requested scope. A derived source requires its complete proof ancestry in that scope. */
export function collectPackageProvenance(tenantId: string, documents: Row[], versions: Row[], fragments: Row[], evidence: Row[]): Record<string, Row[]> {
  const documentIds = new Set(documents.map(row => row.id)), versionIds = new Set(versions.map(row => row.id));
  if ((getDb().prepare('SELECT document_id FROM connector_items WHERE tenant_id=? AND permission_managed=1').all(tenantId) as Row[])
    .some(row => documentIds.has(row.document_id))) throw new PackageError(409, 'PACKAGE_SOURCE_ACL_UNMAPPED',
    'Permission-managed connector sources need destination identity mapping. Reconnect them at the destination before transferring their derived knowledge.');
  const result: Record<string, Row[]> = {};
  for (const table of provenanceTransferTables) result[table] = (getDb().prepare(`SELECT * FROM ${table} WHERE tenant_id=?`).all(tenantId) as Row[])
    .filter(row => table === 'deleted_evidence_access' ? documentIds.has(row.document_id) : versionIds.has(row.version_id))
    .sort((a, b) => canonicalJson(a).localeCompare(canonicalJson(b)));
  const recorded = new Set(result.source_provenance.map(row => row.version_id));
  result.source_provenance.push(...versions.filter(row => !recorded.has(row.id)).map(unknownProvenance));
  if (result.verified_source_links.some(row => !documentIds.has(row.source_document_id) || !versionIds.has(row.source_version_id))) {
    throw new PackageError(409, 'PACKAGE_PROVENANCE_SCOPE_INCOMPLETE', 'The requested collection has derived sources whose proof documents are outside it. Export the tenant scope to preserve their ancestry.');
  }
  validatePackageProvenance({documents, document_versions: versions, fragments, evidence, ...result}, tenantId, true);
  return result;
}

/** A valid signature authenticates bytes; these checks enforce the relationships those bytes claim. */
export function validatePackageProvenance(input: Row, tenantId: string, modern: boolean): void {
  if (!modern) {
    if (provenanceTransferTables.some(table => input[table] !== undefined)) invalid('Source provenance requires package schema 1.1.0.');
    return;
  }
  const documents = index(array(input.documents, 'documents'), 'id');
  const versions = index(array(input.document_versions, 'document_versions'), 'id');
  const fragments = index(array(input.fragments, 'fragments'), 'id');
  const evidence = index(array(input.evidence, 'evidence'), 'id');
  for (const table of provenanceTransferTables) {
    for (const row of array(input[table], table)) if (row.tenant_id !== tenantId) invalid('Provenance tenant does not match its signed source.');
  }
  const origins = index(input.source_provenance, 'version_id');
  const states = index(input.verified_source_versions, 'version_id');
  const deleted = index(input.deleted_evidence_access, 'evidence_id');
  if (origins.size !== versions.size) invalid('Every source version needs its provenance record.');
  for (const row of documents.values()) if (row.tenant_id !== tenantId || !labels.includes(row.security_label)) invalid('Document provenance is invalid.');
  for (const row of versions.values()) {
    if (row.tenant_id !== tenantId || !documents.has(row.document_id) || !hash(row.content_hash) || !origins.has(row.id)) invalid('Source version identity is invalid.');
  }
  for (const row of fragments.values()) {
    const version = versions.get(row.version_id), document = documents.get(row.document_id);
    if (row.tenant_id !== tenantId || !version || !document || version.document_id !== row.document_id
      || row.collection_id !== document.collection_id || !labels.includes(row.security_label)) invalid('Fragment provenance is invalid.');
  }
  for (const row of evidence.values()) {
    const fragment = fragments.get(row.fragment_id);
    if (row.tenant_id !== tenantId || !fragment || fragment.document_id !== row.document_id || !labels.includes(row.security_label)) invalid('Evidence provenance is invalid.');
  }
  for (const row of origins.values()) {
    const version = versions.get(row.version_id), derived = json(row.derived_from_json);
    if (!version || row.document_id !== version.document_id || row.original_hash !== version.content_hash
      || !['human', 'agent', 'connector', 'system'].includes(row.actor_kind) || !['unknown', 'human', 'ai_generated'].includes(row.content_origin)
      || !['unknown', 'primary', 'secondary', 'personal_note'].includes(row.source_class) || !['unreviewed', 'verified', 'disputed'].includes(row.trust_level)
      || !text(row.ingested_by) || !text(row.origin_group) || !sourceUrl(row.original_url) || !Array.isArray(derived) || !derived.every(text)
      || derived.length > 0 && row.content_origin !== 'ai_generated' || !timestamp(row.captured_at) || !timestamp(row.updated_at)
      || ['published_at', 'valid_from', 'valid_to', 'reviewed_at'].some(key => row[key] != null && !timestamp(row[key]))) invalid('Source origin, hash or ancestry is invalid.');
  }
  for (const row of input.source_reviews) {
    if (!text(row.id) || !versions.has(row.version_id) || !text(row.reviewer_id) || !text(row.reason) || !timestamp(row.created_at)) invalid('Source review is invalid.');
    for (const snapshot of [json(row.before_json), json(row.after_json)]) {
      if (!snapshot || snapshot.version_id !== row.version_id || snapshot.tenant_id !== tenantId) invalid('Source review snapshot identity is invalid.');
    }
  }
  for (const row of deleted.values()) {
    if (!documents.has(row.document_id) || !labels.includes(row.evidence_label) || !labels.includes(row.fragment_label)
      || evidence.has(row.evidence_id) || row.version_id != null && versions.get(row.version_id)?.document_id !== row.document_id) invalid('Deleted evidence access metadata is invalid.');
  }
  const linked = new Set<string>(), linkKeys = new Set<string>();
  for (const row of input.verified_source_links) {
    const state = states.get(row.version_id), sourceVersion = versions.get(row.source_version_id), proof = evidence.get(row.evidence_id);
    const tombstone = deleted.get(row.evidence_id), origin = origins.get(row.version_id), key = `${row.version_id}:${row.evidence_id}`;
    if (!state || !sourceVersion || state.document_id === row.source_document_id || sourceVersion.document_id !== row.source_document_id
      || !hash(row.provenance_revision) || linkKeys.has(key) || !origin
      || !json(origin.derived_from_json).includes(`pkp://document/${row.source_document_id}/version/${sourceVersion.version}`)
      || !(proof && proof.document_id === row.source_document_id && fragments.get(proof.fragment_id)?.version_id === row.source_version_id
        || tombstone && tombstone.document_id === row.source_document_id && tombstone.version_id === row.source_version_id)) invalid('Verified proof ancestry is incomplete or inconsistent.');
    linkKeys.add(key); linked.add(row.version_id);
  }
  for (const row of states.values()) {
    const expectedAncestry = [...new Set((input.verified_source_links as Row[]).filter(link => link.version_id === row.version_id)
      .map(link => `pkp://document/${link.source_document_id}/version/${versions.get(link.source_version_id)!.version}`))].sort();
    const actualAncestry = origins.has(row.version_id) ? [...new Set(json(origins.get(row.version_id)!.derived_from_json))].sort() : [];
    if (versions.get(row.version_id)?.document_id !== row.document_id || origins.get(row.version_id)?.content_origin !== 'ai_generated'
      || !linked.has(row.version_id) || !text(row.change_id) || ![0, 1].includes(row.stale)
      || row.as_of != null && !timestamp(row.as_of) || !timestamp(row.created_at)
      || canonicalJson(expectedAncestry) !== canonicalJson(actualAncestry)) invalid('Verified source state is invalid.');
  }
  for (const row of input.source_imports) {
    const snapshot = json(row.snapshot_json);
    if (!versions.has(row.version_id) || !text(row.source_tenant_id) || !text(row.package_id) || !hash(row.package_sha256)
      || !timestamp(row.imported_at) || !text(row.imported_by) || !snapshot?.provenance
      || snapshot.provenance.version_id !== row.version_id || snapshot.provenance.tenant_id !== row.source_tenant_id
      || snapshot.provenance.original_hash !== versions.get(row.version_id)?.content_hash || !Array.isArray(snapshot.links)
      || !Array.isArray(snapshot.reviews) || snapshot.reviews.some((review: Row) => !review || !text(review.id)
        || !text(review.reason) || !text(review.reviewer_id) || !timestamp(review.created_at))) invalid('Imported source history is invalid.');
  }
}

/** Runs in the package transaction, after source rows. Imported reviews never grant local verification. */
export function importPackageProvenance(input: Row, context: {tenantId: string; principalId: string; sourceTenantId: string; packageId: string; packageHash: string}) {
  const db = getDb(), {tenantId} = context, at = nowIso();
  const origins = new Map<string, Row>((input.source_provenance || []).map((row: Row) => [row.version_id, row]));
  const states = new Map<string, Row>((input.verified_source_versions || []).map((row: Row) => [row.version_id, row]));
  const fresh = new Set<string>(), owned = new Set<string>();
  let archived = 0;
  for (const version of input.document_versions as Row[]) {
    const actual = db.prepare('SELECT * FROM document_versions WHERE tenant_id=? AND id=?').get(tenantId, version.id) as Row | undefined;
    if (!actual) continue; // The normal package merge may skip identifiers belonging to another tenant.
    if (['document_id', 'version', 'content_hash', 'normalized_content'].some(key => actual[key] !== version[key])) conflict();
    owned.add(version.id);
    const origin = origins.get(version.id) || unknownProvenance(version);
    const existing = db.prepare('SELECT * FROM source_provenance WHERE tenant_id=? AND version_id=?').get(tenantId, version.id) as Row | undefined;
    if (existing) {
      if (existing.original_hash !== origin.original_hash || existing.document_id !== origin.document_id
        || origin.content_origin === 'ai_generated' && existing.content_origin !== 'ai_generated'
        || canonicalJson(json(existing.derived_from_json)) !== canonicalJson(json(origin.derived_from_json))) conflict();
    } else {
      db.prepare(`INSERT INTO source_provenance (version_id,tenant_id,document_id,original_hash,original_url,ingested_by,actor_kind,content_origin,
        derived_from_json,source_class,trust_level,origin_group,published_at,valid_from,valid_to,reviewed_by,reviewed_at,captured_at,updated_at)
        VALUES (?,?,?,?,?,?,'system',?,?,?,'unreviewed',?,?,?,?,NULL,NULL,?,?)`)
        .run(version.id, tenantId, version.document_id, origin.original_hash, origin.original_url || null, `package:${context.packageId}`,
          origin.content_origin, origin.derived_from_json, origin.source_class, origin.origin_group, origin.published_at || null,
          origin.valid_from || null, origin.valid_to || null, origin.captured_at, at);
      fresh.add(version.id);
    }
    const snapshot = {provenance: origin, reviews: (input.source_reviews || []).filter((row: Row) => row.version_id === version.id),
      verified_source: states.get(version.id) || null, links: (input.verified_source_links || []).filter((row: Row) => row.version_id === version.id)};
    archived += Number(db.prepare('INSERT OR IGNORE INTO source_imports VALUES (?,?,?,?,?,?,?,?)').run(tenantId, version.id, context.sourceTenantId,
      context.packageId, context.packageHash, JSON.stringify(snapshot), context.principalId, at).changes);
  }
  for (const row of input.source_imports || []) if (owned.has(row.version_id)) {
    archived += Number(db.prepare('INSERT OR IGNORE INTO source_imports VALUES (?,?,?,?,?,?,?,?)').run(tenantId, row.version_id, row.source_tenant_id,
      row.package_id, row.package_sha256, row.snapshot_json, row.imported_by, row.imported_at).changes);
  }
  for (const row of input.deleted_evidence_access || []) {
    const document = db.prepare('SELECT 1 FROM documents WHERE tenant_id=? AND id=?').get(tenantId, row.document_id);
    if (!document || row.version_id && !owned.has(row.version_id)) continue;
    const existing = db.prepare('SELECT * FROM deleted_evidence_access WHERE tenant_id=? AND evidence_id=?').get(tenantId, row.evidence_id) as Row | undefined;
    if (existing && ['document_id', 'version_id', 'evidence_label', 'fragment_label'].some(key => existing[key] !== row[key])) conflict();
    db.prepare(`INSERT OR IGNORE INTO deleted_evidence_access (tenant_id,evidence_id,document_id,evidence_label,fragment_label,deleted_at,version_id)
      VALUES (?,?,?,?,?,?,?)`).run(tenantId, row.evidence_id, row.document_id, row.evidence_label, row.fragment_label, row.deleted_at, row.version_id || null);
  }
  let quarantined = 0;
  for (const state of states.values()) {
    if (!owned.has(state.version_id)) continue;
    const existing = db.prepare('SELECT * FROM verified_source_versions WHERE tenant_id=? AND version_id=?').get(tenantId, state.version_id) as Row | undefined;
    const links = (input.verified_source_links as Row[]).filter(row => row.version_id === state.version_id);
    for (const link of links) {
      const source = db.prepare(`SELECT e.document_id,f.version_id,e.security_label AS evidence_label,f.security_label AS fragment_label FROM evidence e
        JOIN fragments f ON f.tenant_id=e.tenant_id AND f.id=e.fragment_id WHERE e.tenant_id=? AND e.id=?
        UNION ALL SELECT document_id,version_id,evidence_label,fragment_label FROM deleted_evidence_access WHERE tenant_id=? AND evidence_id=? LIMIT 1`)
        .get(tenantId, link.evidence_id, tenantId, link.evidence_id) as Row | undefined;
      const expectedDocument = (input.documents as Row[]).find(row => row.id === link.source_document_id)!;
      const actualDocument = db.prepare('SELECT * FROM documents WHERE tenant_id=? AND id=?').get(tenantId, link.source_document_id) as Row | undefined;
      const expectedEvidence = (input.evidence as Row[]).find(row => row.id === link.evidence_id);
      const expectedFragment = expectedEvidence && (input.fragments as Row[]).find(row => row.id === expectedEvidence.fragment_id);
      const expectedDeleted = (input.deleted_evidence_access as Row[]).find(row => row.evidence_id === link.evidence_id);
      const expectedLabels = expectedEvidence ? [expectedEvidence.security_label, expectedFragment?.security_label]
        : [expectedDeleted?.evidence_label, expectedDeleted?.fragment_label];
      if (!source || !owned.has(link.source_version_id) || source.document_id !== link.source_document_id || source.version_id !== link.source_version_id
        || source.evidence_label !== expectedLabels[0] || source.fragment_label !== expectedLabels[1]
        || !actualDocument || ['collection_id', 'project_id', 'security_label'].some(key => actualDocument[key] !== expectedDocument[key])) conflict();
      if (expectedEvidence) {
        const actual = db.prepare(`SELECT e.quote,f.content FROM evidence e JOIN fragments f ON f.tenant_id=e.tenant_id AND f.id=e.fragment_id
          WHERE e.tenant_id=? AND e.id=?`).get(tenantId, link.evidence_id) as Row | undefined;
        if (actual?.quote !== expectedEvidence.quote || actual?.content !== expectedFragment?.content) conflict();
      }
    }
    if (existing) {
      const localLinks = db.prepare('SELECT evidence_id,source_document_id,source_version_id FROM verified_source_links WHERE tenant_id=? AND version_id=? ORDER BY evidence_id')
        .all(tenantId, state.version_id);
      const incomingLinks = links.map(({evidence_id, source_document_id, source_version_id}) => ({evidence_id, source_document_id, source_version_id})).sort((a, b) => a.evidence_id.localeCompare(b.evidence_id));
      if (canonicalJson(localLinks) !== canonicalJson(incomingLinks)) conflict();
      continue;
    }
    db.prepare(`INSERT INTO verified_source_versions (tenant_id,version_id,document_id,change_id,as_of,stale,stale_reason,created_at,invalidated_at)
      VALUES (?,?,?,?,?,1,'IMPORTED_SOURCE_REQUIRES_VERIFICATION',?,?)`).run(tenantId, state.version_id, state.document_id,
      `package:${context.packageId}:${state.change_id}`, state.as_of || null, state.created_at, at);
    for (const link of links) db.prepare('INSERT INTO verified_source_links VALUES (?,?,?,?,?,?)')
      .run(tenantId, link.version_id, link.evidence_id, link.source_document_id, link.source_version_id, link.provenance_revision);
    quarantined++;
  }
  return {sources: fresh.size, archived, quarantined};
}

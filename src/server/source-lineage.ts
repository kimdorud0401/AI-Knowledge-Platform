import { getDb, prepareRead } from './db.js';
import { AuthorizationService } from './authz.js';
import { nowIso, sha256 } from './id.js';
import type { EffectiveScope } from '../shared/types.js';
import type { FactVerification } from './fact-verifier.js';

type Row = Record<string, any>;
/** Only the verified-change transaction calls this after storing an explicitly derived version. */
export function recordVerifiedSource(input: {tenantId: string; documentId: string; versionId: string; changeId: string; asOf?: string; sources: FactVerification['sources']}) {
  const db = getDb(), version = prepareRead('SELECT p.* FROM source_provenance p JOIN document_versions v ON v.id=p.version_id AND v.tenant_id=p.tenant_id WHERE p.tenant_id=? AND p.version_id=? AND v.document_id=?')
    .get(input.tenantId, input.versionId, input.documentId) as Row | undefined;
  const derived = version && JSON.parse(version.derived_from_json);
  if (!version || version.content_origin !== 'ai_generated' || !Array.isArray(derived) || !input.sources.length
    || input.sources.some(source => source.document_id === input.documentId || !derived.includes(`pkp://document/${source.document_id}/version/${source.version}`))) throw new Error('INVALID_VERIFIED_SOURCE_LINEAGE');
  db.prepare('INSERT INTO verified_source_versions(tenant_id,version_id,document_id,change_id,as_of,created_at) VALUES (?,?,?,?,?,?)')
    .run(input.tenantId, input.versionId, input.documentId, input.changeId, input.asOf || null, nowIso());
  for (const source of input.sources) db.prepare('INSERT INTO verified_source_links VALUES (?,?,?,?,?,?)')
    .run(input.tenantId, input.versionId, source.evidence_id, source.document_id, source.version_id, source.provenance_revision);
}
/** A human rollback retains the old proof ancestry and its stale state instead of laundering it into a new primary source. */
export function copyVerifiedSource(tenantId: string, oldVersionId: string, newVersionId: string, changeId: string): void {
  const db = getDb();
  db.prepare(`INSERT INTO verified_source_versions(tenant_id,version_id,document_id,change_id,as_of,stale,stale_reason,created_at,invalidated_at)
    SELECT tenant_id,?,document_id,?,as_of,stale,stale_reason,?,invalidated_at FROM verified_source_versions WHERE tenant_id=? AND version_id=?`)
    .run(newVersionId, changeId, nowIso(), tenantId, oldVersionId);
  db.prepare(`INSERT INTO verified_source_links SELECT tenant_id,?,evidence_id,source_document_id,source_version_id,provenance_revision FROM verified_source_links WHERE tenant_id=? AND version_id=?`)
    .run(newVersionId, tenantId, oldVersionId);
}

function dependencies(tenantId: string, versionId: string): Row[] {
  return prepareRead(`SELECT l.*,d.collection_id,d.project_id,d.status,d.security_label,d.current_version,
    v.version,COALESCE(e.security_label,deleted.evidence_label) AS evidence_label,COALESCE(f.security_label,deleted.fragment_label) AS fragment_label
    FROM verified_source_links l LEFT JOIN documents d ON d.tenant_id=l.tenant_id AND d.id=l.source_document_id
    LEFT JOIN document_versions v ON v.tenant_id=l.tenant_id AND v.id=l.source_version_id AND v.document_id=d.id
    LEFT JOIN evidence e ON e.tenant_id=l.tenant_id AND e.id=l.evidence_id AND e.document_id=d.id
    LEFT JOIN fragments f ON f.tenant_id=e.tenant_id AND f.id=e.fragment_id AND f.version_id=v.id
    LEFT JOIN deleted_evidence_access deleted ON deleted.tenant_id=l.tenant_id AND deleted.evidence_id=l.evidence_id AND deleted.document_id=l.source_document_id
    WHERE l.tenant_id=? AND l.version_id=?`).all(tenantId, versionId) as Row[];
}
export function verifiedSourceState(tenantId: string, versionId: string): {stale: boolean; reason: string | null} | null {
  const db = getDb(), state = prepareRead('SELECT * FROM verified_source_versions WHERE tenant_id=? AND version_id=?').get(tenantId, versionId) as Row | undefined;
  if (!state) return null;
  if (state.stale) return {stale: true, reason: state.stale_reason};
  const links = dependencies(tenantId, versionId), at = state.as_of || nowIso();
  if (!links.length) return {stale: true, reason: 'SOURCE_LINEAGE_MISSING'};
  for (const source of links) {
    if (!['published', 'approved', 'validated'].includes(source.status) || source.current_version !== source.version || !source.evidence_label || !source.fragment_label) return {stale: true, reason: 'SOURCE_CHANGED'};
    const provenance = prepareRead('SELECT * FROM source_provenance WHERE tenant_id=? AND version_id=?').get(tenantId, source.source_version_id) as Row | undefined;
    if (!provenance || sha256(JSON.stringify(provenance)) !== source.provenance_revision) return {stale: true, reason: 'SOURCE_TRUST_CHANGED'};
    if (provenance.published_at && provenance.published_at > at || provenance.valid_from && provenance.valid_from > at || provenance.valid_to && provenance.valid_to <= at) return {stale: true, reason: 'SOURCE_TIME_CHANGED'};
  }
  return {stale: false, reason: null};
}
export function verifiedSourceReadable(scope: EffectiveScope, documentId: string, depth: number, forReview = false): boolean {
  const row = prepareRead(`SELECT s.version_id FROM verified_source_versions s JOIN document_versions v ON v.tenant_id=s.tenant_id AND v.id=s.version_id
    JOIN documents d ON d.tenant_id=v.tenant_id AND d.id=v.document_id AND d.current_version=v.version WHERE d.tenant_id=? AND d.id=?`).get(scope.tenantId, documentId) as Row | undefined;
  if (!row) return true;
  return verifiedSourceVersionReadable(scope, row.version_id, depth, forReview);
}
/** Historical version/evidence reads must retain the proof ACL even after a manual replacement. */
export function verifiedSourceVersionReadable(scope: EffectiveScope, versionId: string, depth = 0, forReview = false): boolean {
  const state = verifiedSourceState(scope.tenantId, versionId);
  if (!state) return true;
  if (depth > 8 || !forReview && state.stale) return false;
  const links = dependencies(scope.tenantId, versionId);
  return links.length > 0 && links.every(source => AuthorizationService.canRead(scope, {tenantId: scope.tenantId,
    collectionId: source.collection_id, projectId: source.project_id, securityLabel: source.security_label, ...(forReview ? {} : {status: source.status}),
    resourceType: 'document', resourceId: source.source_document_id}, depth + 1, forReview)
    && [source.evidence_label, source.fragment_label].every(securityLabel => AuthorizationService.canRead(scope, {tenantId: scope.tenantId, securityLabel})));
}

/** SQL filtering keeps counts and pagination within the intersection of destination and all proof-source ACLs. */
export function verifiedSourcePushdown(scope: EffectiveScope, alias: string, versionExpression?: string) {
  const source = AuthorizationService.documentPushdown(scope, 'lineage_source', false);
  const labels = ['public', 'internal', 'confidential', 'restricted'].slice(0, ['public', 'internal', 'confidential', 'restricted'].indexOf(scope.pushdown.securityLabelMax) + 1);
  const placeholders = labels.map(() => '?').join(','), at = nowIso();
  return {clause: `NOT EXISTS (SELECT 1 FROM verified_source_versions lineage_state
    JOIN document_versions lineage_version ON lineage_version.tenant_id=lineage_state.tenant_id AND lineage_version.id=lineage_state.version_id
    WHERE lineage_state.tenant_id=${alias}.tenant_id AND lineage_state.document_id=${alias}.id AND ${versionExpression ? `lineage_state.version_id=${versionExpression}` : `lineage_version.version=${alias}.current_version`}
    AND (lineage_state.stale=1 OR NOT EXISTS (SELECT 1 FROM verified_source_links empty_links WHERE empty_links.tenant_id=lineage_state.tenant_id AND empty_links.version_id=lineage_state.version_id)
      OR EXISTS (SELECT 1 FROM verified_source_links lineage_link
        LEFT JOIN documents lineage_source ON lineage_source.tenant_id=lineage_link.tenant_id AND lineage_source.id=lineage_link.source_document_id
        LEFT JOIN document_versions proof_version ON proof_version.tenant_id=lineage_link.tenant_id AND proof_version.id=lineage_link.source_version_id AND proof_version.document_id=lineage_source.id
        LEFT JOIN evidence proof_evidence ON proof_evidence.tenant_id=lineage_link.tenant_id AND proof_evidence.id=lineage_link.evidence_id AND proof_evidence.document_id=lineage_source.id
        LEFT JOIN fragments proof_fragment ON proof_fragment.tenant_id=proof_evidence.tenant_id AND proof_fragment.id=proof_evidence.fragment_id AND proof_fragment.version_id=proof_version.id
        LEFT JOIN source_provenance proof_origin ON proof_origin.tenant_id=proof_version.tenant_id AND proof_origin.version_id=proof_version.id
        WHERE lineage_link.tenant_id=lineage_state.tenant_id AND lineage_link.version_id=lineage_state.version_id
        AND (lineage_source.id IS NULL OR proof_version.id IS NULL OR proof_origin.version_id IS NULL OR proof_evidence.id IS NULL OR proof_fragment.id IS NULL
          OR lineage_source.current_version<>proof_version.version OR NOT (${source.clause})
          OR proof_evidence.security_label NOT IN (${placeholders}) OR proof_fragment.security_label NOT IN (${placeholders})
          OR proof_origin.content_origin<>'human' OR proof_origin.trust_level<>'verified' OR json_array_length(proof_origin.derived_from_json)>0
          OR proof_origin.published_at>COALESCE(lineage_state.as_of,?) OR proof_origin.valid_from>COALESCE(lineage_state.as_of,?) OR proof_origin.valid_to<=COALESCE(lineage_state.as_of,?)))))`,
    params: [...source.params, ...labels, ...labels, at, at, at]};
}

/** Cache identity includes every currently readable attestation, including historical versions.
 * Time boundaries and proof ACL changes can affect results and off-page counts without editing the output document. */
export function verifiedSourceVisibilityRevision(scope: EffectiveScope): string {
  const document = AuthorizationService.documentPushdown(scope, 'snapshot_document', false);
  const lineage = verifiedSourcePushdown(scope, 'snapshot_document', 'snapshot_state.version_id');
  const rows = prepareRead(`SELECT snapshot_state.version_id FROM verified_source_versions snapshot_state
    JOIN documents snapshot_document ON snapshot_document.tenant_id=snapshot_state.tenant_id AND snapshot_document.id=snapshot_state.document_id
    WHERE snapshot_state.tenant_id=? AND ${document.clause} AND ${lineage.clause} ORDER BY snapshot_state.version_id`)
    .all(...[scope.tenantId, ...document.params, ...lineage.params] as Array<string | number>);
  return sha256(JSON.stringify(rows));
}

/** Called inside the source mutation transaction; stale outputs stay in history but cannot serve as current knowledge. */
export function invalidateVerifiedSources(tenantId: string, sourceDocumentId: string, reason: string): void {
  const db = getDb(), at = nowIso(), pending = [sourceDocumentId], seen = new Set<string>();
  while (pending.length) {
    const source = pending.shift()!; if (seen.has(source)) continue; seen.add(source);
    const children = prepareRead(`SELECT DISTINCT s.version_id,s.document_id FROM verified_source_links l
      JOIN verified_source_versions s ON s.tenant_id=l.tenant_id AND s.version_id=l.version_id
      WHERE l.tenant_id=? AND l.source_document_id=? AND s.stale=0`).all(tenantId, source) as Row[];
    for (const child of children) {
      db.prepare('UPDATE verified_source_versions SET stale=1,stale_reason=?,invalidated_at=? WHERE tenant_id=? AND version_id=?').run(reason, at, tenantId, child.version_id);
      const evidence = 'SELECT e.id FROM evidence e JOIN fragments f ON f.tenant_id=e.tenant_id AND f.id=e.fragment_id WHERE e.tenant_id=? AND f.version_id=?';
      db.prepare(`UPDATE materialized_pages SET stale=1,updated_at=? WHERE tenant_id=? AND EXISTS (SELECT 1 FROM json_each(evidence_ids_json) WHERE value IN (${evidence}))`).run(at, tenantId, tenantId, child.version_id);
      db.prepare(`UPDATE statements SET knowledge_status='deprecated',deprecation_reason='source_changed',superseded=1,superseded_at=? WHERE tenant_id=? AND EXISTS (SELECT 1 FROM json_each(evidence_ids_json) WHERE value IN (${evidence}))`).run(at, tenantId, tenantId, child.version_id);
      db.prepare(`UPDATE relations SET status='deprecated',superseded=1,superseded_at=? WHERE tenant_id=? AND evidence_id IN (${evidence})`).run(at, tenantId, tenantId, child.version_id);
      // Historical attestations remain stale without invalidating an unrelated replacement version.
      const current = prepareRead(`SELECT 1 FROM documents d JOIN document_versions v ON v.tenant_id=d.tenant_id AND v.document_id=d.id AND v.version=d.current_version
        WHERE d.tenant_id=? AND d.id=? AND v.id=?`).get(tenantId, child.document_id, child.version_id);
      if (current) {
        pending.push(child.document_id);
        db.prepare("UPDATE context_packs SET expires_at='1970-01-01T00:00:00.000Z' WHERE tenant_id=? AND EXISTS (SELECT 1 FROM json_tree(payload_json) WHERE key='document_id' AND value=?)").run(tenantId, child.document_id);
      }
    }
  }
}

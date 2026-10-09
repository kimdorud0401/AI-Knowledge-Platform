import {getDb} from './db.js';
import {sha256} from './id.js';
import {evidenceReadableForReview} from './knowledge-visibility.js';
import {provenanceRevision} from './source-provenance.js';
import type {EffectiveScope} from '../shared/types.js';

type Row = Record<string, any>;
export interface FactConflictReference {
  evidence_id: string; document_id: string; version_id: string; document_version: number;
  content_hash: string; fragment_hash: string; provenance_revision: string | null;
}
export function factConflictReference(tenantId: string, row: Row): FactConflictReference {
  const provenance = getDb().prepare('SELECT * FROM source_provenance WHERE tenant_id=? AND version_id=?').get(tenantId, row.version_id);
  return {evidence_id: row.evidence_id, document_id: row.document_id, version_id: row.version_id, document_version: row.version,
    content_hash: row.content_hash, fragment_hash: sha256(row.content), provenance_revision: provenance ? provenanceRevision(provenance) : null};
}
/** Stored references are private. Resolve text under the caller's current ACL on every read. */
export function factConflictComparisons(scope: EffectiveScope, references: FactConflictReference[]): Row[] {
  const comparisons: Row[] = [], seen = new Set<string>(); let unavailable = false;
  for (const ref of references.slice(0, 32)) {
    if (!evidenceReadableForReview(scope, ref.evidence_id)) {unavailable = true; continue;}
    const row = getDb().prepare(`SELECT e.id AS evidence_id,d.id AS document_id,d.title,d.current_version,d.status,
      f.id AS fragment_id,f.content,v.id AS version_id,v.version,v.content_hash FROM evidence e
      JOIN fragments f ON f.tenant_id=e.tenant_id AND f.id=e.fragment_id
      JOIN documents d ON d.tenant_id=e.tenant_id AND d.id=e.document_id
      JOIN document_versions v ON v.tenant_id=f.tenant_id AND v.id=f.version_id AND v.document_id=d.id
      WHERE e.tenant_id=? AND e.id=?`).get(scope.tenantId, ref.evidence_id) as Row | undefined;
    if (!row || row.document_id !== ref.document_id || row.version_id !== ref.version_id) {unavailable = true; continue;}
    // A corpus passage and a cited evidence ID can refer to the same physical
    // fragment. Showing both must not suggest two independent sources.
    const key = JSON.stringify([row.fragment_id, ref.document_version, ref.content_hash, ref.fragment_hash, ref.provenance_revision]);
    if (seen.has(key)) continue;
    seen.add(key);
    const pinned = row.version === ref.document_version && row.content_hash === ref.content_hash && sha256(row.content) === ref.fragment_hash;
    const provenance = getDb().prepare('SELECT * FROM source_provenance WHERE tenant_id=? AND version_id=?').get(scope.tenantId, ref.version_id);
    const provenanceChanged = (provenance ? provenanceRevision(provenance) : null) !== ref.provenance_revision;
    const state = !pinned ? 'changed' : row.status === 'deleted' ? 'deleted' : row.current_version !== ref.document_version ? 'superseded' : provenanceChanged ? 'provenance_changed' : 'current';
    comparisons.push({state, evidence_id: ref.evidence_id, document_id: ref.document_id, title: row.title,
      document_version: ref.document_version, content_hash: ref.content_hash, current_version: row.current_version,
      ...(pinned ? {text: row.content} : {})});
  }
  // Collapse inaccessible references; never disclose their IDs, titles, hashes or count.
  if (unavailable) comparisons.push({state: 'unavailable'});
  return comparisons;
}

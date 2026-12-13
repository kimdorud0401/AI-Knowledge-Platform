import type { DatabaseSync } from 'node:sqlite';
import { nowIso, sha256 } from './id.js';

type Row = Record<string, any>;
export const ONTOLOGY_AUTO_RELATION_EXTRACTOR_VERSION = 'ontology-auto@3.4.0';
export const autoRelationRevision = (row: Row) => sha256(JSON.stringify(row));

/** An extraction candidate is not a fact. It retains the original source and the row it may replace. */
export function recordAutoRelationCandidate(db: DatabaseSync, input: {
  tenantId: string; documentId: string; versionId: string; extractorVersion: string; ontologyRevision: string; sentence: string; relation: Row;
}): void {
  const prior = db.prepare('SELECT * FROM ontology_relation_candidates WHERE tenant_id=? AND relation_id=?')
    .get(input.tenantId, input.relation.id) as Row | undefined;
  const revision = autoRelationRevision(input.relation), at = nowIso();
  if (prior && prior.extractor_version === input.extractorVersion && prior.version_id === input.versionId && prior.ontology_revision === input.ontologyRevision
    && prior.sentence === input.sentence && prior.baseline_revision === revision) return;
  db.prepare(`INSERT INTO ontology_relation_candidates(relation_id,tenant_id,document_id,version_id,extractor_version,ontology_revision,sentence,baseline_revision,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(relation_id) DO UPDATE SET version_id=excluded.version_id,extractor_version=excluded.extractor_version,
      ontology_revision=excluded.ontology_revision,sentence=excluded.sentence,baseline_revision=excluded.baseline_revision,
      state='pending',reasons_json='[]',fingerprint=NULL,task_id=NULL,updated_at=excluded.updated_at,checked_at=NULL`)
    .run(input.relation.id,input.tenantId,input.documentId,input.versionId,input.extractorVersion,input.ontologyRevision,input.sentence,revision,at,at);
}

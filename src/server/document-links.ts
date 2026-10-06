import type { DatabaseSync } from 'node:sqlite';
import { stableId } from './id.js';
import { activeOntologyPackForCollection, assertOntologyRelation } from './ontology.js';
import { WORLD_HISTORY_CURATED_EXTRACTOR_VERSION, WORLD_HISTORY_ONTOLOGY_ID } from './world-history-ontology.js';

type LinkFragment = Record<string, unknown> & { evidence_id: string; document_id: string };

function topicNodesForDocument(db: DatabaseSync, tenantId: string, documentEntityId: string): Array<{ id: string }> {
  return db.prepare(`SELECT t.id FROM relations r JOIN entities t ON t.tenant_id = r.tenant_id AND t.id = r.source_id
    WHERE r.tenant_id = ? AND r.target_id = ? AND r.type = 'DOCUMENTED_BY'
      AND r.status IN ('approved','published','validated') AND t.type = 'HistoricalTopic'`)
    .all(tenantId, documentEntityId) as Array<{ id: string }>;
}

function retireMissingLinks(db: DatabaseSync, tenantId: string, sourceId: string, extractorVersion: string,
  relationType: string, expectedIds: Set<string>, timestamp: string): void {
  const stale = expectedIds.size
    ? db.prepare(`SELECT id FROM relations WHERE tenant_id = ? AND source_id = ? AND type = ?
        AND extractor_version = ? AND id NOT IN (${[...expectedIds].map(() => '?').join(',')})`)
      .all(tenantId, sourceId, relationType, extractorVersion, ...expectedIds) as Array<{ id: string }>
    : db.prepare(`SELECT id FROM relations WHERE tenant_id = ? AND source_id = ? AND type = ? AND extractor_version = ?`)
      .all(tenantId, sourceId, relationType, extractorVersion) as Array<{ id: string }>;
  for (const relation of stale) db.prepare(`UPDATE relations SET status = 'deprecated', superseded = 1,
      superseded_at = COALESCE(superseded_at, ?), valid_to = COALESCE(valid_to, ?)
    WHERE tenant_id = ? AND id = ?`).run(timestamp, timestamp, tenantId, relation.id);
}

function upsertTopicReference(input: {
  db: DatabaseSync; tenantId: string; packageId: string; sourceId: string; targetId: string; evidenceId: string; timestamp: string;
}): string | undefined {
  try {
    assertOntologyRelation(input.tenantId,
      { source_id: input.sourceId, target_id: input.targetId, type: 'REFERENCES_TOPIC' }, input.packageId);
  } catch {
    return undefined; // An administrator may deliberately remove this optional graph projection.
  }
  const relationId = stableId('rel', `${input.tenantId}:world-history:REFERENCES_TOPIC:${input.sourceId}:${input.targetId}:${input.evidenceId}`);
  input.db.prepare(`INSERT INTO relations
    (id, tenant_id, source_id, target_id, type, label, confidence, status, extractor_version, evidence_id, security_label, created_at)
    VALUES (?, ?, ?, ?, 'REFERENCES_TOPIC', 'Wiki 내부 주제 링크', 1, 'approved', ?, ?, 'public', ?)
    ON CONFLICT(id) DO UPDATE SET status = 'approved', evidence_id = excluded.evidence_id, security_label = 'public',
      superseded = 0, superseded_at = NULL, superseded_by = NULL, valid_to = NULL`)
    .run(relationId, input.tenantId, input.sourceId, input.targetId,
      WORLD_HISTORY_CURATED_EXTRACTOR_VERSION, input.evidenceId, input.timestamp);
  return relationId;
}

/** Index explicit internal references only; never fetch untrusted document URLs. */
export function indexDocumentLinks(db: DatabaseSync, tenantId: string, documentId: string, timestamp: string): void {
  const document = db.prepare('SELECT id, collection_id FROM documents WHERE tenant_id = ? AND id = ?')
    .get(tenantId, documentId) as { id: string; collection_id: string } | undefined;
  const documentEntity = db.prepare("SELECT id FROM entities WHERE tenant_id = ? AND type = 'Document' AND external_id = ?")
    .get(tenantId, documentId) as { id: string } | undefined;
  if (!document || !documentEntity) return;

  // Outgoing and inbound references are read only from each source's current version.
  const fragments = db.prepare(`SELECT f.*, e.id AS evidence_id FROM fragments f
    JOIN evidence e ON e.fragment_id = f.id AND e.tenant_id = f.tenant_id
    JOIN documents d ON d.tenant_id = f.tenant_id AND d.id = f.document_id
    JOIN document_versions dv ON dv.tenant_id = f.tenant_id AND dv.id = f.version_id
      AND dv.document_id = d.id AND dv.version = d.current_version
    WHERE f.tenant_id = ? AND (f.document_id = ? OR instr(f.content, ?) > 0)`)
    .all(tenantId, documentId, `pkp://document/${documentId}`) as LinkFragment[];
  const outgoingDocumentRelationIds = new Set<string>();
  const outgoingTopicRelationIds = new Map<string, Set<string>>();
  const packageId = activeOntologyPackForCollection(tenantId, document.collection_id);

  for (const fragment of fragments) {
    const targets = new Set([...String(fragment.content).matchAll(/pkp:\/\/document\/([A-Za-z0-9_-]+)(?=[\s)\]}>'"?#.,;:]|$)/g)]
      .map((match) => match[1]));
    for (const targetId of targets) {
      const sourceId = String(fragment.document_id);
      if (sourceId === targetId || (sourceId !== documentId && targetId !== documentId)) continue;
      const endpoints = db.prepare(`SELECT id, external_id, security_label FROM entities
        WHERE tenant_id = ? AND type = 'Document' AND status = 'published' AND external_id IN (?, ?)`)
        .all(tenantId, sourceId, targetId) as Array<{ id: string; external_id: string; security_label: string }>;
      const source = endpoints.find((row) => row.external_id === sourceId);
      const target = endpoints.find((row) => row.external_id === targetId);
      if (!source || !target) continue;
      const labels = ['public', 'internal', 'confidential', 'restricted'];
      const security = labels[Math.max(labels.indexOf(source.security_label), labels.indexOf(target.security_label))];
      assertOntologyRelation(tenantId, { source_id: source.id, target_id: target.id, type: 'REFERENCES' });
      const relationId = stableId('rel', `${tenantId}:document-link:${sourceId}:${targetId}:${fragment.id}`);
      db.prepare(`INSERT INTO relations
        (id, tenant_id, source_id, target_id, type, label, confidence, status, observed_at, extractor_version, evidence_id, security_label, created_at)
        VALUES (?, ?, ?, ?, 'REFERENCES', '문서 참조', 1, 'approved', ?, 'explicit-document-link@1', ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET status = 'approved', evidence_id = excluded.evidence_id,
          security_label = excluded.security_label, observed_at = excluded.observed_at, superseded = 0,
          superseded_at = NULL, superseded_by = NULL, valid_to = NULL`)
        .run(relationId, tenantId, source.id, target.id, timestamp, String(fragment.evidence_id), security, timestamp);
      if (sourceId === documentId) outgoingDocumentRelationIds.add(relationId);

      if (packageId === WORLD_HISTORY_ONTOLOGY_ID) {
        const sourceTopics = topicNodesForDocument(db, tenantId, source.id);
        const targetTopics = topicNodesForDocument(db, tenantId, target.id);
        for (const sourceTopic of sourceTopics) for (const targetTopic of targetTopics) {
          const topicRelationId = upsertTopicReference({ db, tenantId, packageId, sourceId: sourceTopic.id,
            targetId: targetTopic.id, evidenceId: String(fragment.evidence_id), timestamp });
          if (sourceId === documentId && topicRelationId) {
            const expected = outgoingTopicRelationIds.get(sourceTopic.id) || new Set<string>();
            expected.add(topicRelationId);
            outgoingTopicRelationIds.set(sourceTopic.id, expected);
          }
        }
      }
    }
  }

  retireMissingLinks(db, tenantId, documentEntity.id, 'explicit-document-link@1', 'REFERENCES', outgoingDocumentRelationIds, timestamp);
  if (packageId === WORLD_HISTORY_ONTOLOGY_ID) {
    for (const topic of topicNodesForDocument(db, tenantId, documentEntity.id)) {
      retireMissingLinks(db, tenantId, topic.id, WORLD_HISTORY_CURATED_EXTRACTOR_VERSION, 'REFERENCES_TOPIC',
        outgoingTopicRelationIds.get(topic.id) || new Set(), timestamp);
    }
  }
}

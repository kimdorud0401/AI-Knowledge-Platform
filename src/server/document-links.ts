import type { DatabaseSync } from 'node:sqlite';
import { stableId } from './id.js';
import { assertOntologyRelation } from './ontology.js';

/** Index explicit internal references only; never fetch untrusted document URLs. */
export function indexDocumentLinks(db: DatabaseSync, tenantId: string, documentId: string, timestamp: string): void {
  // Include inbound references so uploading/restoring their target resolves them too.
  const fragments = db.prepare(`SELECT f.*, e.id AS evidence_id FROM fragments f
    JOIN evidence e ON e.fragment_id = f.id AND e.tenant_id = f.tenant_id
    WHERE f.tenant_id = ? AND (f.document_id = ? OR instr(f.content, ?) > 0)`).all(tenantId, documentId, `pkp://document/${documentId}`) as Array<Record<string, unknown>>;
  for (const fragment of fragments) {
    const targets = new Set([...String(fragment.content).matchAll(/pkp:\/\/document\/([A-Za-z0-9_-]+)(?=[\s)\]}>"'?#.,;:]|$)/g)].map((match) => match[1]));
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
      db.prepare(`INSERT INTO relations
        (id, tenant_id, source_id, target_id, type, label, confidence, status, observed_at, extractor_version, evidence_id, security_label, created_at)
        VALUES (?, ?, ?, ?, 'REFERENCES', '문서 참조', 1, 'approved', ?, 'explicit-document-link@1', ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET status = 'approved', evidence_id = excluded.evidence_id,
          security_label = excluded.security_label, observed_at = excluded.observed_at`)
        .run(stableId('rel', `${tenantId}:document-link:${sourceId}:${targetId}:${fragment.id}`), tenantId,
          source.id, target.id, timestamp, String(fragment.evidence_id), security, timestamp);
    }
  }
}

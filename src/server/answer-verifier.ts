import type {AnswerSentence, EffectiveScope, EvidenceRef} from '../shared/types.js';
import {getDb} from './db.js';
import {factConflictReference} from './fact-conflicts.js';
import type {FactVerification, ProposedClaim} from './fact-verifier.js';
import {nowIso, sha256} from './id.js';
import {evidenceVisible} from './knowledge-visibility.js';
import {verifySemantics, type SemanticContext} from './semantic-fact-verifier.js';

/** Answer checks cover retrieved sources; they never authorize publication of derived knowledge. */
export async function verifyAnswerGrounding(scope: EffectiveScope, sentences: AnswerSentence[], evidence: EvidenceRef[]): Promise<{passed: boolean; repairable: boolean; reasons: string[]}> {
  const context = (): SemanticContext => {
    const documents: SemanticContext['documents'] = [], passages: SemanticContext['evidence'] = [];
    let characters = 0, reason: string | undefined;
    for (const anchor of evidence) {
      if (!evidenceVisible(scope, anchor.evidenceId)) {reason = 'EVIDENCE_UNAVAILABLE'; break;}
      const row = getDb().prepare(`SELECT e.id AS evidence_id,f.content,v.id AS version_id,v.version,v.content_hash,
        length(v.normalized_content) AS characters,d.id AS document_id,d.title,p.published_at,p.valid_from,p.valid_to
        FROM evidence e JOIN fragments f ON f.tenant_id=e.tenant_id AND f.id=e.fragment_id
        JOIN documents d ON d.tenant_id=e.tenant_id AND d.id=e.document_id
        JOIN document_versions v ON v.tenant_id=d.tenant_id AND v.id=f.version_id AND v.document_id=d.id AND v.version=d.current_version
        LEFT JOIN source_provenance p ON p.tenant_id=v.tenant_id AND p.version_id=v.id
        WHERE e.tenant_id=? AND e.id=?`).get(scope.tenantId, anchor.evidenceId) as Record<string, any> | undefined;
      if (!row || !row.content.includes(anchor.quote)) {reason = 'SOURCE_VERSION_CHANGED'; break;}
      if (!documents.some(doc => doc.id === row.document_id)) {
        characters += row.characters;
        if (characters > 160_000) {reason = 'SEMANTIC_SCAN_BUDGET_EXCEEDED'; break;}
        const original = getDb().prepare('SELECT normalized_content FROM document_versions WHERE tenant_id=? AND id=?')
          .get(scope.tenantId, row.version_id)!;
        documents.push({id: row.document_id, version: row.version, title: row.title, text: String(original.normalized_content)});
      }
      passages.push({id: anchor.evidenceId, document_id: row.document_id, text: row.content,
        published_at: row.published_at, valid_from: row.valid_from, valid_to: row.valid_to, source: factConflictReference(scope.tenantId, row)});
    }
    return {documents, evidence: passages, corpus: passages, reason, fingerprint: sha256(JSON.stringify([documents, passages, reason]))};
  };
  const initial = context();
  if (initial.reason) return {passed: false, repairable: false, reasons: [initial.reason]};
  const claims: ProposedClaim[] = sentences.map((sentence, index) => ({id: `answer_${index}`, text: sentence.text,
    evidence: sentence.evidenceIds.map(id => {
      const passage = initial.evidence.find(item => item.id === id)!;
      return {evidence_id: id, quote: passage.text, document_version: passage.source.document_version, content_hash: passage.source.content_hash};
    })}));
  const timestamp = nowIso();
  // "complete" refers only to the retrieved set above, never a tenant-wide conflict scan.
  const baseline: FactVerification = {rule_version: 'answer-grounding@1.0.0', method: 'retrieved_sources', passed: false,
    checked_at: timestamp, as_of: timestamp, conflict_scan_complete: true, sources: [],
    claims: claims.map(claim => ({claim_id: claim.id, supported: false, reasons: ['SEMANTIC_REVIEW_REQUIRED'], evidence_ids: claim.evidence.map(anchor => anchor.evidence_id)}))};
  const result = await verifySemantics(scope, claims, baseline, context);
  const reasons = [...new Set(result.claims.flatMap(claim => claim.reasons))].filter(reason => reason !== 'SEMANTIC_REVIEW_REQUIRED');
  const repairable = Boolean(result.semantic) && reasons.length > 0 && reasons.every(reason =>
    ['SEMANTIC_NOT_ENTAILED','SEMANTIC_CONTRADICTION','SEMANTIC_DIMENSION_MISMATCH','SEMANTIC_SOURCE_CONFLICT','SEMANTIC_REVIEW_INCOMPLETE','SEMANTIC_VERIFIER_UNAVAILABLE'].includes(reason));
  return {passed: result.passed, repairable, reasons};
}

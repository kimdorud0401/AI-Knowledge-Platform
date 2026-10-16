import type { EffectiveScope } from '../shared/types.js';
import { AuthorizationService } from './authz.js';
import { getDb } from './db.js';
import { nowIso, sha256 } from './id.js';
import { provenanceRevision } from './source-provenance.js';
import { evidenceVisible } from './knowledge-visibility.js';
import {factConflictReference, type FactConflictReference} from './fact-conflicts.js';
import {RELATION_CONTEXT_POLICY, relationContextIndependent} from './relation-context.js';
import {recheckSemanticVerification, verifySemantics, type FactVerificationOptions, type SemanticContext, type SemanticPassage, type SemanticReceipt} from './semantic-fact-verifier.js';

type Row = Record<string, any>;
export interface ClaimEvidence {
  evidence_id: string;
  document_version: number;
  content_hash: string;
  quote: string;
}
export interface ProposedClaim { id: string; text: string; evidence: ClaimEvidence[] }
export interface ClaimCheck { claim_id: string; supported: boolean; reasons: string[]; evidence_ids: string[]; conflicts?: FactConflictReference[]; conflicts_truncated?: boolean }
export interface FactVerification {
  rule_version: string; passed: boolean; method: string; checked_at: string; as_of: string;
  claims: ClaimCheck[]; sources: Array<{ evidence_id: string; document_id: string; version_id: string; version: number;
    content_hash: string; normalized_hash: string; title_hash?: string; provenance_revision: string; origin_group: string }>;
  context_policy?: string;
  conflict_scan_complete: boolean;
  semantic?: SemanticReceipt;
  verifier_policy?: {mode: string; revision: number; adapter: string; model_id: string | null};
}
export class FactVerificationError extends Error {
  constructor(public readonly code: string, message: string, public readonly status = 400) { super(message); }
}
const normalize = (text: string) => text.normalize('NFKC').replace(/\s+/gu, ' ').trim();
const sentenceKey = (text: string) => normalize(text).replace(/^[#>*\-•]+\s+/u, '').replace(/[.!?。]+$/u, '').trim();
function sentences(text: string): string[] {
  return text.split(/\n+|(?<=[.!?。])\s+/u).map(sentenceKey).filter(Boolean);
}
function sourceSentences(row: Row): string[] {
  // Retrieval chunks flatten whitespace; preserve sentence/paragraph boundaries from the immutable parsed version.
  const fragment = sentenceKey(row.content);
  if (typeof row.normalized_content === 'string') return sentences(row.normalized_content).filter((sentence) => fragment.includes(sentence));
  const prefix = normalize(`# ${row.heading || ''}`);
  return sentences(normalize(row.content).startsWith(`${prefix} `) ? normalize(row.content).slice(prefix.length + 1) : row.content);
}
function negated(text: string): boolean { return /않|아니|없다|불가|금지|\b(?:not|never|cannot|no)\b/iu.test(text); }
function skeleton(text: string): string {
  return sentenceKey(text).replace(/\d+(?:[.,]\d+)*/gu, '<n>')
    .replace(/되지\s*않는다/gu, '된다').replace(/하지\s*않는다/gu, '한다').replace(/아니다/gu, '이다').replace(/없다/gu, '있다')
    .replace(/\b(?:not|never)\s+/giu, '').replace(/\s+/gu, ' ');
}
const numbers = (text: string): string[] => text.match(/\d+(?:[.,]\d+)*(?:\s*(?:년|월|일|시간|분|초|회|개|원|%|kg|km|ms|days?|hours?|years?))?/giu) || [];
const sourceInTime = (source: Row, asOf: string) => (!source.published_at || source.published_at <= asOf)
  && (!source.valid_from || source.valid_from <= asOf) && (!source.valid_to || source.valid_to > asOf);
const ambiguous = /(?:허위|잘못된\s*주장|잘못\s*알려|가정하|가설|미확인|예시|\b(?:false claim|hypothetical|allegedly|for example)\b)/iu;

export function parseProposedClaims(value: unknown): ProposedClaim[] {
  if (!Array.isArray(value) || !value.length || value.length > 50) throw new FactVerificationError('INVALID_CLAIMS', '검증할 주장은 1~50개여야 합니다.');
  const seen = new Set<string>();
  return value.map((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item) || Object.keys(item).some((key) => !['id','text','evidence'].includes(key))
      || typeof item.id !== 'string' || !/^[\w-]{1,80}$/u.test(item.id) || seen.has(item.id)
      || typeof item.text !== 'string' || item.text.trim().length < 4 || item.text.length > 4000 || !Array.isArray(item.evidence)
      || !item.evidence.length || item.evidence.length > 8) throw new FactVerificationError('INVALID_CLAIMS', '주장과 원문 근거 형식을 확인하세요.');
    seen.add(item.id);
    const evidence: ClaimEvidence[] = item.evidence.map((anchor: Row) => {
      if (!anchor || typeof anchor !== 'object' || Array.isArray(anchor) || Object.keys(anchor).some((key) => !['evidence_id','document_version','content_hash','quote'].includes(key))
        || typeof anchor.evidence_id !== 'string' || !anchor.evidence_id || anchor.evidence_id.length > 150
        || !Number.isSafeInteger(anchor.document_version) || anchor.document_version < 1
        || typeof anchor.content_hash !== 'string' || !/^[a-f0-9]{64}$/u.test(anchor.content_hash)
        || typeof anchor.quote !== 'string' || !anchor.quote.trim() || anchor.quote.length > 30000) {
        throw new FactVerificationError('INVALID_CLAIMS', '근거 ID, 버전, 원문 해시와 인용문이 필요합니다.');
      }
      return { evidence_id: anchor.evidence_id, document_version: anchor.document_version, content_hash: anchor.content_hash, quote: anchor.quote };
    });
    return { id: item.id, text: item.text.trim(), evidence };
  });
}

/**
 * Conservative automatic path for complete extractive claims. Paraphrases and
 * ambiguous passages are held for semantic review; valid IDs alone never pass.
 * This proves source consistency under the recorded trust policy, not universal truth.
 */
function inspectProposedClaims(scope: EffectiveScope, claims: ProposedClaim[], asOfValue?: string, options: FactVerificationOptions = {}): {verification: FactVerification; context: () => SemanticContext} {
  const db = getDb();
  if (asOfValue !== undefined && !Number.isFinite(Date.parse(asOfValue))) throw new FactVerificationError('INVALID_AS_OF', '검증 시점을 확인하세요.');
  const asOf = asOfValue === undefined ? nowIso() : new Date(asOfValue).toISOString();
  if (asOf > nowIso()) throw new FactVerificationError('INVALID_AS_OF', '미래 시점의 사실은 자동 검증할 수 없습니다.');
  const acl = AuthorizationService.documentPushdown(scope, 'd');
  const sourceQuery = `SELECT e.id AS evidence_id, e.quote, e.security_label AS evidence_label, f.id AS fragment_id, f.content, f.heading, f.security_label AS fragment_label,
      v.id AS version_id, v.version, v.content_hash, d.id AS document_id, d.title,
      p.trust_level, p.content_origin, p.derived_from_json, p.source_class, p.origin_group, p.published_at, p.valid_from, p.valid_to
    FROM evidence e JOIN documents d ON d.id = e.document_id AND d.tenant_id = e.tenant_id
    JOIN fragments f ON f.id = e.fragment_id AND f.tenant_id = e.tenant_id
    JOIN document_versions v ON v.id = f.version_id AND v.document_id = d.id AND v.version = d.current_version
    LEFT JOIN source_provenance p ON p.version_id = v.id AND p.tenant_id = v.tenant_id
    WHERE ${acl.clause}`;
  const proofIds = [...new Set(claims.flatMap(claim => claim.evidence.map(anchor => anchor.evidence_id)))];
  const labels = ['public','internal','confidential','restricted'].filter(securityLabel => AuthorizationService.canRead(scope, {tenantId: scope.tenantId, securityLabel}));
  const visible: Row[] = [], seen = new Set<string>(), scannedFragments = new Set<string>();
  let complete = true, corpusBytes = 0;
  const collect = (row: Row) => {
    if (seen.has(row.evidence_id) || ![row.fragment_label, row.evidence_label].every(securityLabel => AuthorizationService.canRead(scope, {tenantId: scope.tenantId, securityLabel}))
      || !evidenceVisible(scope, row.evidence_id)) return;
    corpusBytes += Buffer.byteLength(JSON.stringify(row));
    if (corpusBytes > 4 * 1024 * 1024) {complete = false; return;}
    visible.push(row); seen.add(row.evidence_id); scannedFragments.add(row.fragment_id);
  };
  if (proofIds.length) for (const row of db.prepare(`${sourceQuery} AND e.id IN (${proofIds.map(() => '?').join(',')}) ORDER BY e.id`).iterate(...acl.params as any[], ...proofIds)) {
    collect(row); if (!complete) break;
  }
  // Many evidence anchors can point at the same passage; scan its full text once, retaining every cited anchor.
  if (complete) for (const row of db.prepare(`${sourceQuery} AND e.id=(SELECT anchor.id FROM evidence anchor
    WHERE anchor.tenant_id=e.tenant_id AND anchor.fragment_id=e.fragment_id AND anchor.security_label IN (${labels.map(() => '?').join(',')})
    ORDER BY anchor.created_at,anchor.id LIMIT 1) ORDER BY f.id`).iterate(...acl.params as any[], ...labels)) {
    if (!scannedFragments.has(String(row.fragment_id))) collect(row);
    if (!complete) break;
  }
  // Full parsed versions are loaded once for claimed sources only, under a combined bound.
  const originals = new Map<string, string>();
  let parsedCharacters = 0;
  const sources: FactVerification['sources'] = [];
  const checks = claims.map((claim): ClaimCheck => {
    const reasons = new Set<string>();
    const supportedSources: Row[] = [];
    const claimKey = sentenceKey(claim.text);
    if (!complete) reasons.add('CONFLICT_SCAN_INCOMPLETE');
    for (const anchor of claim.evidence) {
      const row = visible.find((item) => item.evidence_id === anchor.evidence_id);
      if (!row) { reasons.add('EVIDENCE_UNAVAILABLE'); continue; }
      if (!originals.has(row.version_id)) {
        const size = db.prepare('SELECT length(normalized_content) AS size FROM document_versions WHERE id = ?').get(row.version_id) as { size: number };
        if (parsedCharacters + size.size > 2_000_000) { reasons.add('SOURCE_CHECK_BUDGET_EXCEEDED'); continue; }
        const original = db.prepare('SELECT normalized_content FROM document_versions WHERE id = ?').get(row.version_id) as { normalized_content: string };
        parsedCharacters += size.size; originals.set(row.version_id, original.normalized_content);
      }
      row.normalized_content = originals.get(row.version_id)!;
      if (row.version !== anchor.document_version || row.content_hash !== anchor.content_hash) reasons.add('SOURCE_VERSION_CHANGED');
      if (!normalize(row.content).includes(normalize(anchor.quote)) || !normalize(row.normalized_content).includes(normalize(anchor.quote))) reasons.add('QUOTE_NOT_IN_SOURCE');
      // Require the complete fragment: omitted surrounding denial/qualification must not alter meaning.
      if (normalize(anchor.quote) !== normalize(row.content)) reasons.add('INCOMPLETE_QUOTE_CONTEXT');
      if (options.relationTemplate && !relationContextIndependent(scope.tenantId, row.version_id, row.normalized_content, row.title, claim.text, options.relationTemplate)) {
        reasons.add('SEMANTIC_REVIEW_REQUIRED');
      }
      if (!sourceSentences(row).includes(claimKey)) {
        reasons.add('SEMANTIC_REVIEW_REQUIRED');
        if (numbers(claim.text).some((number) => !numbers(row.content).includes(number))) reasons.add('NUMBER_DATE_OR_UNIT_MISMATCH');
        if (negated(claim.text) !== negated(anchor.quote)) reasons.add('NEGATION_MISMATCH');
      }
      if (ambiguous.test(row.content)) reasons.add('QUALIFIED_OR_AMBIGUOUS_SOURCE');
      if (row.content_origin === 'ai_generated' || JSON.parse(row.derived_from_json || '[]').length) reasons.add('DERIVED_OR_CIRCULAR_SOURCE');
      if (row.content_origin !== 'human' || row.trust_level !== 'verified') reasons.add('SOURCE_NOT_VERIFIED');
      if (!sourceInTime(row, asOf)) reasons.add('SOURCE_TIME_MISMATCH');
      const provenance = db.prepare('SELECT * FROM source_provenance WHERE version_id = ? AND tenant_id = ?').get(row.version_id, scope.tenantId) as Row | undefined;
      if (!provenance || provenance.original_hash !== row.content_hash) reasons.add('SOURCE_PROVENANCE_MISSING');
      else sources.push({ evidence_id: anchor.evidence_id, document_id: row.document_id, version_id: row.version_id, version: row.version,
        content_hash: row.content_hash, normalized_hash: sha256(row.normalized_content), ...(options.relationTemplate ? {title_hash: sha256(row.title)} : {}), provenance_revision: provenanceRevision(provenance), origin_group: row.origin_group });
      supportedSources.push(row);
    }
    const independent = new Set(supportedSources.map((row) => row.origin_group));
    const distinctContent = new Set(supportedSources.map((row) => row.content_hash));
    if (!supportedSources.some((row) => row.source_class === 'primary') && (independent.size < 2 || distinctContent.size < 2)) reasons.add('INDEPENDENT_SOURCE_REQUIRED');
    const shape = skeleton(claim.text);
    const conflicts: FactConflictReference[] = []; let conflictsTruncated = false;
    for (const row of visible) {
      if (!sourceInTime(row, asOf) || row.content_origin === 'ai_generated' || row.derived_from_json && JSON.parse(row.derived_from_json).length) continue;
      if (sourceSentences(row).some((text) => skeleton(text) === shape && text !== claimKey)) {
        reasons.add('UNRESOLVED_SOURCE_CONFLICT');
        if (conflicts.length < 32) conflicts.push(factConflictReference(scope.tenantId, row)); else conflictsTruncated = true;
      }
    }
    return { claim_id: claim.id, supported: reasons.size === 0, reasons: [...reasons], evidence_ids: claim.evidence.map((item) => item.evidence_id),
      ...(conflicts.length ? {conflicts, conflicts_truncated: conflictsTruncated} : {}) };
  });
  const verification: FactVerification = { rule_version: 'fact-gate@1.0.0', method: 'extractive_evidence_consistency', passed: checks.every((check) => check.supported),
    checked_at: nowIso(), as_of: asOf, claims: checks, sources: [...new Map(sources.map((source) => [source.evidence_id, source])).values()], conflict_scan_complete: complete,
    ...(options.relationTemplate ? {context_policy: RELATION_CONTEXT_POLICY} : {}) };
  const context = (): SemanticContext => {
    const proofIds = new Set(claims.flatMap(claim => claim.evidence.map(anchor => anchor.evidence_id)));
    const proofRows = visible.filter(row => proofIds.has(row.evidence_id));
    const proofVersions = [...new Set(proofRows.map(row => row.version_id))].sort();
    let reason: string | undefined;
    // Full document context can be sent only if every fragment and evidence label is readable.
    // A source fragment's visibility must never expose a restricted sibling paragraph.
    for (const versionId of proofVersions) {
      const labels = db.prepare(`SELECT f.security_label AS fragment_label,e.security_label AS evidence_label
        FROM fragments f LEFT JOIN evidence e ON e.tenant_id=f.tenant_id AND e.fragment_id=f.id WHERE f.tenant_id=? AND f.version_id=?`)
        .all(scope.tenantId, versionId) as Row[];
      if (labels.some(row => [row.fragment_label, row.evidence_label].some(label => label
        && !AuthorizationService.canRead(scope, {tenantId: scope.tenantId, securityLabel: label})))) reason = 'SEMANTIC_SOURCE_CONTEXT_INCOMPLETE';
    }
    const passage = (row: Row): SemanticPassage => ({id: row.evidence_id, document_id: row.document_id, text: row.content, source: factConflictReference(scope.tenantId, row),
      published_at: row.published_at || null, valid_from: row.valid_from || null, valid_to: row.valid_to || null});
    const candidates = visible.filter(row => sourceInTime(row, asOf) && row.content_origin !== 'ai_generated'
      && !JSON.parse(row.derived_from_json || '[]').length && !proofIds.has(row.evidence_id));
    const documents = proofVersions.map(versionId => {
      const row = proofRows.find(item => item.version_id === versionId)!;
      return {id: row.document_id, version: row.version as number, title: row.title as string, text: originals.get(versionId) || ''};
    });
    const evidence = proofRows.map(passage), scan = candidates.map(passage);
    const fingerprint = sha256(JSON.stringify({scope: [scope.tenantId, scope.principalId, scope.pushdown, scope.aclFingerprint, scope.policyVersions, scope.aclPrincipalId],
      claims, checks: verification.claims, as_of: asOfValue === undefined ? null : asOf, sources: verification.sources, documents, evidence, corpus: candidates.map(row => ({...row, normalized_content: undefined})),
      corpus_bindings: scan.map(passage => passage.source),
      proof_policy: proofRows.map(row => [row.evidence_id, row.fragment_label, row.evidence_label]), reason: reason || null, complete}));
    return {fingerprint, documents, evidence, corpus: scan, reason};
  };
  return {verification, context};
}

export function verifyProposedClaims(scope: EffectiveScope, claims: ProposedClaim[], asOf?: string, options: FactVerificationOptions = {}): FactVerification {
  return inspectProposedClaims(scope, claims, asOf, options).verification;
}

export const factVerifier = {
  verify: async (scope: EffectiveScope, claims: ProposedClaim[], asOf?: string, options: FactVerificationOptions = {}): Promise<FactVerification> => {
    const initial = inspectProposedClaims(scope, claims, asOf, options);
    return verifySemantics(scope, claims, initial.verification, () => inspectProposedClaims(scope, claims, asOf, options).context(), options);
  },
};

/** Re-run hard checks and bind any semantic verdict to the same inputs and model under the write transaction. */
export function recheckFactVerification(scope: EffectiveScope, claims: ProposedClaim[], previous: FactVerification, asOf?: string, options: FactVerificationOptions = {}): FactVerification {
  const current = inspectProposedClaims(scope, claims, asOf, options);
  return recheckSemanticVerification(scope, current.verification, previous, current.context);
}

/** Discovery is not a verdict. The normal verifier rechecks every suggested anchor. */
export function suggestExactClaims(scope:EffectiveScope,texts:string[]):ProposedClaim[] {
  const acl=AuthorizationService.documentPushdown(scope,'d'),db=getDb();
  const rows=db.prepare(`SELECT e.id,f.content,f.heading,f.security_label AS fragment_label,e.security_label AS evidence_label,
    v.id AS version_id,v.version,v.content_hash,p.trust_level,p.source_class FROM evidence e
    JOIN fragments f ON f.tenant_id=e.tenant_id AND f.id=e.fragment_id JOIN documents d ON d.tenant_id=e.tenant_id AND d.id=e.document_id
    JOIN document_versions v ON v.tenant_id=d.tenant_id AND v.id=f.version_id AND v.version=d.current_version
    LEFT JOIN source_provenance p ON p.tenant_id=v.tenant_id AND p.version_id=v.id WHERE ${acl.clause}
      AND p.trust_level='verified' AND p.content_origin='human' AND p.derived_from_json='[]'
    ORDER BY (p.trust_level='verified') DESC,(p.source_class='primary') DESC,e.id LIMIT 5001`).all(...acl.params as any[]) as Row[];
  const originals=new Map<string,string>();let size=0;
  const claims:ProposedClaim[]=[];
  for(const [index,text] of texts.entries()) {
    if(index>=50)break;
    if(text.length<4||text.length>4000||claims.length>=50)continue;
    const key=sentenceKey(text),anchors:ClaimEvidence[]=[];
    for(const row of rows) {
      if(row.content.length>30000||!sentenceKey(row.content).includes(key)||!evidenceVisible(scope,row.id))continue;
      if(!originals.has(row.version_id)){
        const count=Number(db.prepare('SELECT length(normalized_content) AS n FROM document_versions WHERE id=?').get(row.version_id)!.n);
        if(size+count>2_000_000)continue;
        originals.set(row.version_id,String(db.prepare('SELECT normalized_content FROM document_versions WHERE id=?').get(row.version_id)!.normalized_content));size+=count;
      }
      if(!sourceSentences({...row,normalized_content:originals.get(row.version_id)}).includes(key))continue;
      anchors.push({evidence_id:row.id,document_version:row.version,content_hash:row.content_hash,quote:row.content});
      if(row.trust_level==='verified'&&row.source_class==='primary'||anchors.length===8)break;
    }
    if(anchors.length)claims.push({id:`wiki_${index+1}`,text,evidence:anchors});
  }
  return claims;
}

import { describe, expect, it } from 'vitest';
import { getDb } from './db.js';
import { AuthorizationService } from './authz.js';
import { ingestDocument } from './ingest.js';
import { getSourceProvenance, reviewSourceProvenance } from './source-provenance.js';
import { parseProposedClaims, verifyProposedClaims } from './fact-verifier.js';
import type { Principal } from '../shared/types.js';

async function fixture() {
  const key = crypto.randomUUID();
  const principal: Principal = { tenantId: `facts_${key}`, principalId: `curator_${key}`, roles: ['knowledge-curator'],
    displayName: '검수자', collectionIds: [`collection_${key}`], projectIds: [], clearance: 'internal', locale: 'ko-KR' };
  const scope = AuthorizationService.resolveScope(principal);
  const text = '정기 점검 간격은 7일이다.';
  const upload = async (content: string, title = '점검 지침') => ingestDocument({ tenantId: principal.tenantId, principalId: principal.principalId,
    collectionId: principal.collectionIds[0], title, filename: 'source.md', mimeType: 'text/markdown', buffer: Buffer.from(content), actingPrincipal: principal });
  const first = await upload(`# 점검 지침\n\n${text}`);
  const evidence = getDb().prepare('SELECT e.id,f.content FROM evidence e JOIN fragments f ON f.id=e.fragment_id WHERE e.document_id=?').get(first.documentId)!;
  const claims = parseProposedClaims([{ id: 'interval', text, evidence: [{ evidence_id: evidence.id, document_version: 1, content_hash: first.contentHash, quote: evidence.content }] }]);
  const review = (documentId = first.documentId, changes: Record<string, unknown> = {}) => reviewSourceProvenance(principal, scope, documentId, {
    revision: getSourceProvenance(scope, documentId)!.revision, reason: '발행된 원문 지침과 수집 내용을 직접 대조했습니다.', trust_level: 'verified', source_class: 'primary', content_origin: 'human', ...changes });
  return { principal, scope, first, claims, upload, review };
}
describe('source-grounded automatic verification', () => {
  it('preserves original hash and ingestion actor, and requires a recorded source review before passing', async () => {
    const f = await fixture();
    expect(getSourceProvenance(f.scope, f.first.documentId)).toMatchObject({ original_hash: f.first.contentHash, actor_kind: 'human', trust_level: 'unreviewed' });
    expect(verifyProposedClaims(f.scope, f.claims).claims[0].reasons).toContain('SOURCE_NOT_VERIFIED');
    f.review();
    expect(verifyProposedClaims(f.scope, f.claims).passed).toBe(true);
    expect(getDb().prepare('SELECT count(*) AS count FROM source_reviews WHERE version_id=?').get(f.first.versionId)?.count).toBe(1);
    expect(() => reviewSourceProvenance({ ...f.principal, agent: { connectionId: 'untrusted', ownerId: f.principal.principalId, scopes: ['knowledge:propose'], credentialId: 'any' } }, f.scope, f.first.documentId,
      { revision: getSourceProvenance(f.scope, f.first.documentId)!.revision, reason: 'Agent가 스스로 신뢰를 선언합니다.' })).toThrow('지식 관리자가');
  });
  it('holds numeric distortion, negation, unavailable evidence, changed hashes and omitted context even with valid IDs', async () => {
    const f = await fixture(); f.review();
    const check = (edit: (claims: typeof f.claims) => void) => { const claims = structuredClone(f.claims); edit(claims); return verifyProposedClaims(f.scope, claims); };
    expect(check((claims) => { claims[0].text = claims[0].text.replace('7일', '70일'); }).claims[0].reasons).toContain('NUMBER_DATE_OR_UNIT_MISMATCH');
    expect(check((claims) => { claims[0].text = '정기 점검 간격은 7일이 아니다.'; }).claims[0].reasons).toContain('NEGATION_MISMATCH');
    expect(check((claims) => { claims[0].evidence[0].evidence_id = 'missing'; }).passed).toBe(false);
    expect(check((claims) => { claims[0].evidence[0].content_hash = '0'.repeat(64); }).claims[0].reasons).toContain('SOURCE_VERSION_CHANGED');
    expect(check((claims) => { claims[0].evidence[0].quote = claims[0].text; }).claims[0].reasons).toContain('INCOMPLETE_QUOTE_CONTEXT');
  });
  it('distinguishes independent sources from copied citations and never treats generated knowledge as original evidence', async () => {
    const f = await fixture(); f.review(f.first.documentId, { source_class: 'secondary', origin_group: 'same-publisher' });
    const copied = structuredClone(f.claims); copied[0].evidence.push(copied[0].evidence[0]);
    expect(verifyProposedClaims(f.scope, copied).claims[0].reasons).toContain('INDEPENDENT_SOURCE_REQUIRED');
    const second = await f.upload('# 별도 기관 기록\n\n정기 점검 간격은 7일이다.', '별도 기록');
    f.review(second.documentId, { source_class: 'secondary', origin_group: 'independent-publisher' });
    const evidence = getDb().prepare('SELECT e.id,f.content FROM evidence e JOIN fragments f ON f.id=e.fragment_id WHERE e.document_id=?').get(second.documentId)!;
    const independent = structuredClone(f.claims); independent[0].evidence.push({ evidence_id: String(evidence.id), document_version: 1, content_hash: second.contentHash, quote: String(evidence.content) });
    expect(verifyProposedClaims(f.scope, independent).passed).toBe(true);
    f.review(f.first.documentId, { content_origin: 'ai_generated' });
    expect(verifyProposedClaims(f.scope, independent).claims[0].reasons).toContain('DERIVED_OR_CIRCULAR_SOURCE');
    expect(() => f.review(f.first.documentId, { content_origin: 'human' })).toThrow('근거 계보');
  });
  it('holds unresolved source conflicts and excludes evidence outside its declared effective period', async () => {
    const f = await fixture(); f.review();
    const contradiction = await f.upload('# 다른 지침\n\n정기 점검 간격은 70일이다.');
    expect(verifyProposedClaims(f.scope, f.claims).claims[0].reasons).toContain('UNRESOLVED_SOURCE_CONFLICT');
    f.review(contradiction.documentId, { valid_from: '2000-01-01', valid_to: '2001-01-01' });
    expect(verifyProposedClaims(f.scope, f.claims).passed).toBe(true);
    f.review(f.first.documentId, { valid_to: '2001-01-01' });
    expect(verifyProposedClaims(f.scope, f.claims).claims[0].reasons).toContain('SOURCE_TIME_MISMATCH');
  });
  it('does not backdate evidence published later and validates real calendar dates and private URL fields', async () => {
    const f = await fixture();
    f.review(f.first.documentId, { published_at: '2025-01-01', original_url: 'https://example.test/source?id=7&token=private#session' });
    expect(verifyProposedClaims(f.scope, f.claims, '2020-01-01').claims[0].reasons).toContain('SOURCE_TIME_MISMATCH');
    expect(getSourceProvenance(f.scope, f.first.documentId)!.original_url).toBe('https://example.test/source?id=7');
    expect(() => f.review(f.first.documentId, { published_at: '2025-02-31' })).toThrow('날짜를 확인');
    f.review(f.first.documentId, { original_url: null });
    expect(getSourceProvenance(f.scope, f.first.documentId)!.original_url).toBeNull();
  });
});

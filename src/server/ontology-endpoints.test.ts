import { beforeAll, expect, it } from 'vitest';
import { ensureAutomaticOntology, SEMICONDUCTOR_COLLECTION_ID } from './automatic-knowledge.js';
import { AuthorizationService } from './authz.js';
import { ingestDocument } from './ingest.js';
import { listAutomaticRelationCandidates, recoverAutomaticRelationVerifications } from './ontology-auto-verification.js';
import { getDb } from './db.js';
import { id, nowIso } from './id.js';
import { getEffectiveOntology } from './ontology.js';
import { extractOntologyRelations } from './ontology-relations.js';

const tenantId = id('endpoints'), collectionId = SEMICONDUCTOR_COLLECTION_ID;
let ontology: ReturnType<typeof getEffectiveOntology>;

beforeAll(() => {
  getDb().prepare('INSERT INTO collections (id,tenant_id,name,updated_at) VALUES (?,?,?,?)')
    .run(collectionId, tenantId, '반도체', nowIso());
  ontology = getEffectiveOntology(tenantId, ensureAutomaticOntology(tenantId, collectionId));
});

function extract(sentence: string) {
  return extractOntologyRelations({ fragmentId: 'fragment', content: sentence, sentences: [sentence], ontology });
}

it.each([
  ['시스템은 문서를 사용한다.', 'System', 'Document'],
  ['문서는 시스템을 사용한다.', 'Document', 'System'],
])('keeps the subject as the source regardless of the length of the object in %s', (sentence, sourceType, targetType) => {
  expect(extract(sentence)).toMatchObject([{ relationType: 'USES', sourceType, targetType, sentence }]);
});

it.each([
  ['The system uses the document.', 'USES', 'System', 'Document'],
  ['If the system uses the document, review it.', 'USES', 'System', 'Document'],
  ['웨이퍼 기판은 공정 단계의 일부이다.', 'PART_OF', 'WaferSubstrate', 'ProcessStage'],
  ['“The system” uses (the document)！', 'USES', 'System', 'Document'],
])('keeps the whole evidence but no extraneous qualifiers for generic concepts in %s',
  (sentence, relationType, sourceType, targetType) => {
    expect(extract(sentence)).toMatchObject([{
      sentence, relationType, sourceType, targetType, sourceName: undefined, targetName: undefined,
    }]);
  });

it.each([
  ['Server A never uses Storage X.', 'Server A', 'Storage X'],
  ['Although Server A uses Storage X, review it.', 'Server A', 'Storage X'],
  ['Server never uses Storage.', undefined, undefined],
  ['If the Primary Server uses Fast Storage X-2, review it.', 'Primary Server', 'Fast Storage X-2'],
  ['Server AX uses Storage BY; check the document.', 'Server AX', 'Storage BY'],
  ['“Server A” uses “Storage X”.', 'Server A', 'Storage X'],
  ['The document says Server A uses Storage X.', 'Server A', 'Storage X'],
])('preserves only adjacent name qualifiers and identifiers in %s', (sentence, sourceName, targetName) => {
  const inventory = { ...ontology, classes: [...ontology.classes, 'Server', 'Storage'] };
  expect(extractOntologyRelations({ fragmentId: 'fragment', content: sentence, sentences: [sentence], ontology: inventory }))
    .toMatchObject([{ sentence, relationType: 'USES', sourceType: 'Server', targetType: 'Storage', sourceName, targetName }]);
});

it.each([
  ['문서는 시스템을 사용한다, 제품 설명 참조.', undefined, undefined],
  ['그러나 문서는 시스템을 사용한다.', undefined, undefined],
  ['제품 설명에서, 문서는 시스템을 사용한다.', undefined, undefined],
  ['내부 문서는 새 시스템을 사용한다.', '내부 문서', '새 시스템'],
  ['문서 A는 새 시스템 B를 사용한다.', '문서 A', '새 시스템 B'],
])('uses the marked Korean subject to separate the endpoint names in %s', (sentence, sourceName, targetName) => {
  expect(extract(sentence)).toMatchObject([{
    sentence, relationType: 'USES', sourceType: 'Document', targetType: 'System', sourceName, targetName,
  }]);
});

it('retains the conditional context for review after trimming both endpoints during ingestion', async () => {
  const sentence = 'If the system uses the product, review it.';
  const scope = AuthorizationService.resolveScope({ tenantId, principalId: 'reviewer', displayName: 'Reviewer',
    roles: ['knowledge-curator'], collectionIds: [collectionId], projectIds: [], clearance: 'internal', locale: 'en' });
  const doc = await ingestDocument({ tenantId, principalId: 'reviewer', collectionId, title: 'Source',
    filename: 'source.md', mimeType: 'text/markdown', buffer: Buffer.from(sentence) });
  recoverAutomaticRelationVerifications(100);
  expect(listAutomaticRelationCandidates(scope).items.filter(item => item.document_id === doc.documentId))
    .toMatchObject([{ sentence, type: 'USES', state: 'held', reasons: ['RELATION_CONDITIONAL'] }]);
});

import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { referenceCollectionId } from '../shared/reference-packs.js';
import { AuthorizationService } from './authz.js';
import { getDb } from './db.js';
import { findPath, getGraph } from './graph.js';
import { id, nowIso } from './id.js';
import { deleteDocumentCascade, ingestDocument, type IngestInput } from './ingest.js';

function fixture(collectionId = id('col')) {
  const tenantId = id('ten'), principalId = id('reader');
  getDb().prepare('INSERT INTO tenants (id,name,created_at) VALUES (?,?,?)').run(tenantId, '그래프 검증', nowIso());
  getDb().prepare('INSERT INTO collections (id,tenant_id,name,updated_at) VALUES (?,?,?,?)')
    .run(collectionId, tenantId, '그래프 자료', nowIso());
  const scope = AuthorizationService.resolveScope({ tenantId, principalId, displayName: '독자', roles: ['employee'],
    collectionIds: [collectionId], projectIds: [], clearance: 'public', locale: 'ko' });
  const ingest = (title: string, fields: string, options: Partial<IngestInput> = {}) =>
    ingestDocument({ tenantId, principalId, title, filename: title + '.md', mimeType: 'text/markdown', collectionId,
      securityLabel: 'public', buffer: Buffer.from(`---\n${fields}\n---\n# ${title}\n\n## 개요\n\n${title} 자료입니다.`), ...options });
  return { scope, ingest };
}

it('shows one node for each explicit value and type, preserving both documents’ evidence and separate sections', async () => {
  const { scope, ingest } = fixture(referenceCollectionId('natural-science'));
  for (const title of ['에너지 전환', '기후 변화']) {
    await ingest(title, 'concepts: ["태양광"]\nsources: ["IPCC AR6 WGIII Ch.6: Energy Systems"]\nkeywords: ["태양광"]');
  }
  const { nodes, edges } = getGraph(scope);
  expect(nodes.filter(node => node.label === '개요')).toHaveLength(2);
  for (const type of ['NaturalScienceConcept', 'ReferenceSource', 'DocumentKeyword']) {
    const matching = nodes.filter(node => node.type === type);
    expect(matching, type).toHaveLength(1);
    const links = edges.filter(edge => edge.target === matching[0].id);
    expect(new Set(links.map(edge => edge.source)).size).toBe(2);
    expect(new Set(links.map(edge => edge.evidenceId)).size).toBe(2);
  }
});

it('reaches other readable documents through exact keywords only within a collection and project', async () => {
  const { scope, ingest } = fixture();
  const other = id('col');
  getDb().prepare('INSERT INTO collections (id,tenant_id,name,updated_at) VALUES (?,?,?,?)')
    .run(other, scope.tenantId, '다른 자료', nowIso());
  const curator = AuthorizationService.resolveScope({ tenantId: scope.tenantId, principalId: id('curator'), displayName: '검수자',
    roles: ['knowledge-curator'], collectionIds: [...scope.pushdown.collectionIds, other], projectIds: ['private'],
    clearance: 'restricted', locale: 'ko' });
  const field = 'keywords: ["공통 주제"]';
  await ingest('기밀', field, { securityLabel: 'confidential' });
  const hidden = getGraph(curator, { relationTypes: ['HAS_KEYWORD'] }).edges[0];
  await ingest('공개 가', field);
  await ingest('공개 나', field);
  await ingest('프로젝트', field, { projectId: 'private' });
  await ingest('다른 자료함', field, { collectionId: other });
  await ingest('띄어쓰기', 'keywords: ["공통주제"]');
  const all = getGraph(curator);
  const rootId = all.nodes.find(node => node.type === 'Document' && node.label === '공개 가')!.id;
  const docs = (graph: ReturnType<typeof getGraph>) => graph.nodes.filter(n => n.type === 'Document').map(n => n.label).sort();
  const options = { rootId, relationTypes: ['HAS_KEYWORD'], depth: 2 };
  expect(docs(getGraph(curator, options))).toEqual(['공개 가', '공개 나', '기밀']);
  const publicGraph = getGraph(scope, options);
  expect(docs(publicGraph)).toEqual(['공개 가', '공개 나']);
  expect(publicGraph.nodes.map(node => node.id)).not.toContain(hidden.target);
  expect(publicGraph.edges.map(edge => edge.evidenceId)).not.toContain(hidden.evidenceId);
  expect(getGraph(scope, { rootId: hidden.target }).nodes).toEqual([]);
  expect(findPath(scope, rootId, hidden.target)).toBeNull();
  expect(docs(getGraph(curator, { ...options, direction: 'out' }))).toEqual(['공개 가']);
  expect(docs(getGraph(curator, { ...options, relationTypes: ['HAS_SECTION'] }))).toEqual(['공개 가']);
  expect(getGraph(scope, { ...options, maxNodes: 2 }).truncated).toBe(true);
  // Bound expansion before reading every occurrence of a popular value. Hidden mentions do not count.
  const limited = { ...options, maxNodes: 2, depth: 1 };
  expect(getGraph(scope, limited).truncated).toBe(false);
  expect(getGraph(curator, limited)).toMatchObject({ truncated: true, edges: [{ source: rootId }] });
});

it('finds paths using only current metadata, keeping each remaining document’s evidence after replacement and deletion', async () => {
  const { scope, ingest } = fixture();
  const field = 'keywords: ["공통"]';
  const first = await ingest('문서 하나', field);
  const second = await ingest('문서 둘', field);
  await ingest('문서 셋', field);
  const { nodes, edges } = getGraph(scope);
  const doc = (label: string) => nodes.find(node => node.type === 'Document' && node.label === label)!.id;
  const a = doc('문서 하나'), b = doc('문서 둘'), c = doc('문서 셋');
  const proof = (source: string) => edges.find(edge => edge.type === 'HAS_KEYWORD' && edge.source === source)!.evidenceId;
  expect(findPath(scope, a, b, 1)).toBeNull();
  const path = findPath(scope, a, b, 2);
  expect(path?.nodes.map(node => node.label)).toEqual(['문서 하나', '공통', '문서 둘']);
  expect(path?.edges).toMatchObject([
    { source: a, target: path!.nodes[1].id, evidenceId: proof(a) },
    { source: b, target: path!.nodes[1].id, evidenceId: proof(b) },
  ]);
  await ingest('문서 하나', 'keywords: ["변경"]', { documentId: first.documentId });
  expect(findPath(scope, a, b)).toBeNull();
  expect(findPath(scope, b, c)?.edges.map(edge => edge.evidenceId)).toEqual([proof(b), proof(c)]);
  deleteDocumentCascade({ tenantId: scope.tenantId, principalId: scope.principalId, documentId: second.documentId, correlationId: id('cor') });
  expect(findPath(scope, b, c)).toBeNull();
  expect(getGraph(scope, { rootId: c, relationTypes: ['HAS_KEYWORD'] }).edges)
    .toMatchObject([{ source: c, evidenceId: proof(c) }]);
});

it('returns the same shared keyword from either document and follows it back to both', async () => {
  const { scope, ingest } = fixture();
  await ingest('첫 문서', 'keywords: ["탄소"]');
  await ingest('둘째 문서', 'keywords: ["탄소"]');
  const { nodes } = getGraph(scope);
  const keyword = nodes.find(node => node.type === 'DocumentKeyword')!;
  const docs = nodes.filter(node => node.type === 'Document');
  for (const doc of docs) {
    expect(getGraph(scope, { rootId: doc.id, depth: 1, relationTypes: ['HAS_KEYWORD'] }).edges)
      .toMatchObject([{ source: doc.id, target: keyword.id }]);
    expect(findPath(scope, doc.id, keyword.id, 1)?.nodes).toEqual([doc, keyword]);
  }
  expect(getGraph(scope, { rootId: keyword.id, depth: 1, direction: 'in' }).edges).toHaveLength(2);
});

it('connects all three bundled climate topics citing the same IPCC chapter', async () => {
  const { scope, ingest } = fixture(referenceCollectionId('climate-energy'));
  const pack = JSON.parse(readFileSync('packs/climate-energy/document-pack.json', 'utf8')) as {
    documents: Array<{ title: string; markdown: string }>;
  };
  const chapter = 'IPCC AR6 WGIII Ch.6: Energy Systems';
  for (const doc of pack.documents.filter(doc => doc.markdown.includes(chapter))) {
    await ingest(doc.title, '', { buffer: Buffer.from(doc.markdown) });
  }
  const root = getGraph(scope, { maxNodes: 120 }).nodes.find(node => node.type === 'ReferenceSource' && node.label === chapter)!;
  const graph = getGraph(scope, { rootId: root.id, relationTypes: ['CITES_REFERENCE_SOURCE'], direction: 'in', depth: 1 });
  expect(graph.nodes.filter(node => node.type === 'ClimateEnergyTopic').map(node => node.label).sort())
    .toEqual(['전기화와 배출 전환', '전력망·송전·배전·유연성', '탄소 포집·저장과 제거']);
  expect(new Set(graph.edges.map(edge => edge.evidenceId)).size).toBe(3);
});

it('shares path relation budgets across readable metadata matches and excludes expired or hidden mentions', async () => {
  const { scope, ingest } = fixture();
  const field = 'keywords: ["공통"]';
  await ingest('공개 가', field);
  const first = getGraph(scope).edges.find(edge => edge.type === 'HAS_KEYWORD')!;
  await ingest('비공개', field, { securityLabel: 'confidential' });
  await ingest('공개 나', field);
  const second = getGraph(scope).edges.find(edge => edge.type === 'HAS_KEYWORD' && edge.source !== first.source)!;
  const asOf = '2024-01-01T00:00:00.000Z';
  const path = () => findPath(scope, first.target, first.source, 1, { maxRelations: 2, asOf });
  expect(path).toThrow('relation_scan_limit');
  getDb().prepare('UPDATE relations SET valid_to=? WHERE id=?').run(asOf, second.id);
  expect(path()?.edges).toMatchObject([{ id: first.id }]);
});

it('bounds raw work across metadata and adjacency visits without reporting skipped relationships', async () => {
  const { scope, ingest } = fixture();
  await ingest('공개 자료', 'keywords: ["주제"]');
  const keyword = getGraph(scope).edges.find(edge => edge.type === 'HAS_KEYWORD')!;
  // Each expired row is encountered twice, once in projection and once during adjacency traversal.
  getDb().prepare(`WITH RECURSIVE copies(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM copies WHERE i<10000)
    INSERT INTO relations (id,tenant_id,source_id,target_id,type,label,confidence,status,extractor_version,
      security_label,evidence_id,created_at,observed_at,valid_to)
    SELECT '!' || r.id || '-' || i,r.tenant_id,r.source_id,r.target_id,r.type,r.label,r.confidence,r.status,
      r.extractor_version,r.security_label,r.evidence_id,r.created_at,r.observed_at,'2020-01-01'
    FROM relations r CROSS JOIN copies WHERE r.id=?`).run(keyword.id);
  expect(() => findPath(scope, keyword.target, keyword.source, 1, { maxRelations: 2 })).toThrow(/^traversal_limit$/);
});

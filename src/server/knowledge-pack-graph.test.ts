import { expect, it } from 'vitest';
import { buildKnowledgePackGraph } from './knowledge-pack-graph.js';
import { getDb } from './db.js';
import { id, nowIso } from './id.js';
import { AuthorizationService } from './authz.js';
import type { EffectiveScope } from '../shared/types.js';
import { packageIdentityRealm } from './package-access.js';

function fixture() {
  const db = getDb(), tenant = id('pack_graph'), at = nowIso();
  db.prepare('INSERT INTO tenants(id,name,created_at) VALUES(?,?,?)').run(tenant, tenant, at);
  const collections: string[] = [];
  const pack = (status = 'active') => {
    const collection = id('col'), packageId = id('opk');
    db.prepare('INSERT INTO collections(id,tenant_id,name,updated_at) VALUES(?,?,?,?)').run(collection, tenant, collection, at);
    db.prepare(`INSERT INTO ontology_packs(id,tenant_id,name,description,collection_id,version,status,state_json,created_by,created_at,updated_at)
      VALUES(?,?,?,'',?,'1.0.0',?,'{}','fixture',?,?)`).run(packageId, tenant, packageId, collection, status, at, at);
    collections.push(collection);
    return { id: packageId, collection };
  };
  const entity = (document: { id: string; evidence: string }, type: string, name: string) => {
    const entityId = id('ent');
    db.prepare(`INSERT INTO entities(id,tenant_id,type,name,external_id,status,security_label,evidence_id,created_at,updated_at)
      VALUES(?,?,?,?,?,'published','public',?,?,?)`).run(entityId, tenant, type, name, type === 'Document' ? document.id : `document-knowledge:${document.id}:${entityId}`, document.evidence, at, at);
    return entityId;
  };
  const document = (collection: string, title = id('title')) => {
    const documentId = id('doc'), version = id('ver'), fragment = id('frag'), evidence = id('ev');
    db.prepare(`INSERT INTO documents(id,tenant_id,collection_id,title,source_type,mime_type,status,security_label,content_hash,created_at,updated_at)
      VALUES(?,?,?,?,'file','text/plain','published','public',?,?,?)`).run(documentId, tenant, collection, title, documentId, at, at);
    db.prepare(`INSERT INTO document_versions(id,tenant_id,document_id,version,content_hash,object_path,parser_id,normalized_content,created_at)
      VALUES(?,?,?,1,?,'fixture','plain','fixture',?)`).run(version, tenant, documentId, documentId, at);
    db.prepare(`INSERT INTO fragments(id,tenant_id,document_id,version_id,collection_id,ordinal,content,token_count,location,language,security_label,analyzer_id,analyzer_version,vector_json,created_at)
      VALUES(?,?,?,?,?,0,'fixture',1,'fixture','ko','public','builtin','1','[]',?)`).run(fragment, tenant, documentId, version, collection, at);
    db.prepare(`INSERT INTO evidence(id,tenant_id,document_id,fragment_id,quote,location,confidence,security_label,created_at)
      VALUES(?,?,?,?,'fixture','fixture',1,'public',?)`).run(evidence, tenant, documentId, fragment, at);
    const result = { id: documentId, evidence, version, fragment, collection, title };
    return { ...result, entity: entity(result, 'Document', title) };
  };
  const relation = (source: string, target: string, evidence: string, type = 'REFERENCES', extractor = 'explicit-document-link@1') => {
    const relationId = id('rel');
    db.prepare(`INSERT INTO relations(id,tenant_id,source_id,target_id,type,label,confidence,status,extractor_version,evidence_id,security_label,created_at)
      VALUES(?,?,?,?,?, ?,1,'approved',?,?,'public',?)`).run(relationId, tenant, source, target, type, type, extractor, evidence, at);
    return relationId;
  };
  const concept = (doc: ReturnType<typeof document>, name: string, type = 'ComputingConcept') => {
    const node = entity(doc, type, name);
    return { entity: node, relation: relation(doc.entity, node, doc.evidence, 'DISCUSSES_REFERENCE_CONCEPT', 'document-knowledge@1.0.0') };
  };
  const scope = (): EffectiveScope => AuthorizationService.resolveScope({ tenantId: tenant, principalId: 'viewer', displayName: 'viewer',
    roles: ['employee'], collectionIds: collections, projectIds: [], clearance: 'public', locale: 'ko' });
  return { db, tenant, at, pack, document, entity, relation, concept, scope };
}

it('shows every readable active pack including isolated packs, and an empty tenant', () => {
  const f = fixture();
  expect(buildKnowledgePackGraph(f.scope())).toEqual({ packs: [], connections: [] });
  const visible = f.pack(), hidden = f.pack(), paused = f.pack('paused');
  const scope = f.scope(); scope.pushdown.collectionIds = [visible.collection, paused.collection];
  const graph = buildKnowledgePackGraph(scope);
  expect(graph.packs.map(pack => pack.id)).toEqual([visible.id]);
  expect(graph.packs[0].document_count).toBe(0);
  expect(JSON.stringify(graph)).not.toContain(hidden.id);
  expect(graph.connections).toEqual([]);
});

it('deduplicates document pairs, preserves reference direction, and compares names without merging identities', () => {
  const f = fixture(), a = f.pack(), b = f.pack(), source = f.document(a.collection, '출처'), target = f.document(b.collection, '대상');
  f.relation(source.entity, target.entity, source.evidence);
  f.relation(source.entity, target.entity, source.evidence);
  f.relation(target.entity, source.entity, target.evidence);
  const first = f.concept(source, ' ＡＩ   Ethics '), second = f.concept(target, 'ai ethics', 'PhilosophicalConcept');
  f.concept(source, 'AI Ethics');
  f.concept(source, '소제목', 'DocumentSection'); f.concept(target, '소제목', 'DocumentSection');
  f.concept(source, '주제어', 'DocumentKeyword'); f.concept(target, '주제어', 'DocumentKeyword');
  const before = f.db.prepare('SELECT count(*) n FROM entities WHERE tenant_id=?').get(f.tenant);
  const graph = buildKnowledgePackGraph(f.scope());
  expect(graph.packs.every(pack => pack.document_count === 1)).toBe(true);
  expect(graph.connections.filter(edge => edge.type === 'document_reference').map(edge => [edge.source, edge.target, edge.count]))
    .toEqual(expect.arrayContaining([[a.id, b.id, 1], [b.id, a.id, 1]]));
  const shared = graph.connections.filter(edge => edge.type === 'shared_concept');
  expect(shared).toHaveLength(1); expect(shared[0].count).toBe(1);
  expect([shared[0].source, shared[0].target]).toEqual([a.id, b.id].sort());
  expect(shared[0].examples[0]).toMatchObject({ source_document_id: shared[0].source === a.id ? source.id : target.id });
  expect(f.db.prepare('SELECT count(*) n FROM entities WHERE tenant_id=?').get(f.tenant)).toEqual(before);
  expect(first.entity).not.toBe(second.entity);
});

it('keeps counts complete while limiting deterministic examples to five', () => {
  const f = fixture(), a = f.pack(), b = f.pack(), source = f.document(a.collection);
  for (let i = 0; i < 7; i++) {
    const target = f.document(b.collection);
    f.relation(source.entity, target.entity, source.evidence);
    f.concept(source, `공통 개념 ${i}`); f.concept(target, `공통 개념 ${i}`);
  }
  const graph = buildKnowledgePackGraph(f.scope());
  expect(graph.connections).toHaveLength(2);
  for (const connection of graph.connections) { expect(connection.count).toBe(7); expect(connection.examples).toHaveLength(5); }
  expect(buildKnowledgePackGraph(f.scope())).toEqual(graph);
});

it('skips internal-only references but retains connections between active packs sharing a collection', () => {
  const f = fixture(), a = f.pack(), b = f.pack(), source = f.document(a.collection), target = f.document(a.collection);
  f.relation(source.entity, target.entity, source.evidence);
  f.concept(source, '단일 자료함 개념');
  expect(buildKnowledgePackGraph(f.scope()).connections).toEqual([]);
  f.db.prepare('UPDATE ontology_packs SET collection_id=? WHERE id=?').run(a.collection, b.id);
  const graph = buildKnowledgePackGraph(f.scope());
  expect(graph.packs.every(pack => pack.document_count === 2)).toBe(true);
  expect(graph.connections.filter(edge => edge.type === 'document_reference').map(edge => [edge.source, edge.target, edge.count]))
    .toEqual(expect.arrayContaining([[a.id, b.id, 1], [b.id, a.id, 1]]));
  expect(graph.connections.filter(edge => edge.type === 'shared_concept').map(edge => edge.count)).toEqual([1]);
});

it('does not expose drafts, expired or superseded edges, stale evidence, or orphan metadata', () => {
  const f = fixture(), a = f.pack(), b = f.pack(), source = f.document(a.collection), target = f.document(b.collection);
  f.concept(source, 'current'); f.concept(target, 'current');
  const reference = f.relation(source.entity, target.entity, source.evidence);
  for (const update of ["status='draft'", "status='approved',superseded=1", "superseded=0,valid_to='2000-01-01T00:00:00.000Z'", "valid_to=NULL,valid_from='2999-01-01T00:00:00.000Z'"]) {
    f.db.prepare(`UPDATE relations SET ${update} WHERE id=?`).run(reference);
    expect(buildKnowledgePackGraph(f.scope()).connections.every(edge => edge.type !== 'document_reference')).toBe(true);
  }
  const orphan = f.entity(source, 'ComputingConcept', 'orphan');
  f.concept(target, 'orphan');
  expect(orphan).toBeTruthy();
  expect(buildKnowledgePackGraph(f.scope()).connections[0].count).toBe(1);
  f.db.prepare('UPDATE documents SET current_version=2 WHERE id=?').run(source.id);
  expect(buildKnowledgePackGraph(f.scope()).connections).toEqual([]);
});

it('enforces current document, entity, evidence, collection, package-import and proof-source access', () => {
  const f = fixture(), a = f.pack(), b = f.pack(), source = f.document(a.collection), target = f.document(b.collection);
  const node = f.concept(source, 'secret'); f.concept(target, 'secret');
  f.relation(source.entity, target.entity, source.evidence);
  const graph = () => buildKnowledgePackGraph(f.scope());
  expect(graph().connections).toHaveLength(2);
  for (const table of ['documents', 'entities', 'evidence']) {
    const key = table === 'documents' ? source.id : table === 'entities' ? node.entity : source.evidence;
    f.db.prepare(`UPDATE ${table} SET security_label='restricted' WHERE id=?`).run(key);
    const hidden = graph();
    expect(hidden.connections.some(edge => edge.type === 'shared_concept')).toBe(false);
    if (table !== 'entities') { expect(hidden.connections).toEqual([]); }
    if (table === 'documents') expect(hidden.packs.find(pack => pack.id === a.id)?.document_count).toBe(0);
    f.db.prepare(`UPDATE ${table} SET security_label='public' WHERE id=?`).run(key);
  }
  f.db.prepare("UPDATE documents SET status='draft' WHERE id=?").run(source.id);
  expect(graph().connections).toEqual([]);
  f.db.prepare("UPDATE documents SET status='published' WHERE id=?").run(source.id);
  const narrow = f.scope(); narrow.pushdown.collectionIds = [b.collection];
  expect(buildKnowledgePackGraph(narrow).connections).toEqual([]);
  f.db.prepare(`INSERT INTO package_document_access(tenant_id,document_id,source_tenant_id,package_id,package_sha256,source_access_json,identity_mappings_json,principals_json,identity_realm,updated_by,created_at,updated_at)
    VALUES(?,?,'source','package','hash','{}','[]','["someone-else"]',?,'fixture',?,?)`).run(f.tenant, source.id, packageIdentityRealm(), f.at, f.at);
  expect(graph().connections).toEqual([]);
  f.db.prepare('DELETE FROM package_document_access WHERE tenant_id=? AND document_id=?').run(f.tenant, source.id);
  f.db.prepare(`INSERT INTO verified_source_versions(tenant_id,version_id,document_id,change_id,stale,created_at) VALUES(?,?,?,'fixture',1,?)`).run(f.tenant, source.version, source.id, f.at);
  expect(graph().connections).toEqual([]);
  const other = fixture(); other.pack();
  expect(graph().packs).toHaveLength(2);
});

it('fails explicitly instead of truncating graphs above pack or connection limits', () => {
  const f = fixture();
  for (let i = 0; i < 501; i++) f.pack();
  expect(() => buildKnowledgePackGraph(f.scope())).toThrowError(expect.objectContaining({ status: 422, code: 'GRAPHIFY_NODE_LIMIT' }));
  const dense = fixture();
  for (let i = 0; i < 102; i++) { const pack = dense.pack(); dense.concept(dense.document(pack.collection), '공통'); }
  expect(() => buildKnowledgePackGraph(dense.scope())).toThrowError(expect.objectContaining({ status: 422, code: 'GRAPHIFY_EDGE_LIMIT' }));
});

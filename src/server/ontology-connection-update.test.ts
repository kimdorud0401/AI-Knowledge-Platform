import { expect, it } from 'vitest';
import { getDb } from './db.js';
import { id, nowIso } from './id.js';
import { applyOntologyPackImport, CORE_RELATION_TYPES, getEffectiveOntology } from './ontology.js';
import { planOntologyConnectionUpdates, updateOntologyConnections } from './ontology-connection-update.js';
import { ontologyConnections, definitionName } from '../shared/ontology-graph.js';
import { ingestDocument } from './ingest.js';

it('defines endpoints and meaning for every core relation and keeps package overrides', () => {
  const tenant = id('core_connections'), at = nowIso(), db = getDb();
  db.prepare('INSERT INTO tenants(id,name,created_at) VALUES(?,?,?)').run(tenant, tenant, at);
  const vocabulary = getEffectiveOntology(tenant);
  const linked = new Set(ontologyConnections(vocabulary).map(edge => definitionName(edge.definition)));
  expect(CORE_RELATION_TYPES.every(name => linked.has(name))).toBe(true);
  expect(vocabulary.relation_types.every(item => typeof item === 'object' && item.description && item.label)).toBe(true);
  const pack = id('override');
  const custom = { name: 'USES', domain: ['Document'], range: ['Document'], label: '独自', description: '사용자 의미' };
  applyOntologyPackImport(tenant, 'fixture', pack, id('collection'), { relation_types: [custom] }, true);
  expect(getEffectiveOntology(tenant, pack).relation_types.find(item => definitionName(item) === 'USES')).toEqual(custom);
});

it('updates source-backed connections idempotently without replacing documents, customization or paused packs', async () => {
  const tenant = id('connection_update'), at = nowIso(), db = getDb(), collection = 'col_ancient_philosophy', pack = id('philosophy');
  db.prepare('INSERT INTO tenants(id,name,created_at) VALUES(?,?,?)').run(tenant, tenant, at);
  db.prepare('INSERT INTO collections(id,tenant_id,name,updated_at) VALUES(?,?,?,?)').run(collection, tenant, '고대철학', at);
  const custom = { name: 'PHILOSOPHY_DOCUMENTED_BY', label: '직접 수정한 연결', description: '수동 검토된 정의', domain: ['PhilosophicalTopic'], range: ['Document'] };
  applyOntologyPackImport(tenant, 'fixture', pack, collection, { classes: [{ name: 'PhilosophicalTopic', label: '철학 주제' }], relation_types: [custom] }, true);
  const source = await ingestDocument({ tenantId: tenant, principalId: 'fixture', collectionId: collection, title: '철학 주제', filename: 'philosophy.md',
    mimeType: 'text/markdown', securityLabel: 'public', buffer: Buffer.from('---\nphilosophers: ["철학자 A"]\nschools: ["학파 B"]\n---\n\n# 철학 주제\n\n철학자 A는 학파 B에 속한다.') });
  const paused = id('paused');
  applyOntologyPackImport(tenant, 'fixture', paused, 'col_world_history', { classes: [] }, true);
  db.prepare("UPDATE ontology_packs SET status='paused' WHERE tenant_id=? AND id=?").run(tenant, paused);
  const versionBefore = db.prepare('SELECT current_version FROM documents WHERE tenant_id=? AND id=?').get(tenant, source.documentId);
  const before = db.prepare('SELECT state_json FROM ontology_packs WHERE tenant_id=? AND id=?').get(tenant, pack);
  expect(planOntologyConnectionUpdates(tenant).filter(plan => plan.changed)).toHaveLength(1);
  expect(db.prepare('SELECT state_json FROM ontology_packs WHERE tenant_id=? AND id=?').get(tenant, pack)).toEqual(before);
  const result = updateOntologyConnections(tenant);
  expect(result).toHaveLength(1);
  expect(result[0].candidates_created).toBeGreaterThan(0);
  expect(getEffectiveOntology(tenant, pack).relation_types.find(item => definitionName(item) === custom.name)).toEqual(custom);
  expect(db.prepare('SELECT current_version FROM documents WHERE tenant_id=? AND id=?').get(tenant, source.documentId)).toEqual(versionBefore);
  expect(db.prepare("SELECT count(*) n FROM relations WHERE tenant_id=? AND status='approved' AND type='HAS_SECTION'").get(tenant)?.n).toBe(1);
  expect(db.prepare("SELECT status FROM relations WHERE tenant_id=? AND type='MEMBER_OF_SCHOOL'").get(tenant)?.status).toBe('draft');
  expect(db.prepare('SELECT status FROM ontology_packs WHERE tenant_id=? AND id=?').get(tenant, paused)?.status).toBe('paused');
  const counts = () => db.prepare('SELECT (SELECT count(*) FROM relations WHERE tenant_id=?) relations,(SELECT count(*) FROM ontology_pack_versions WHERE tenant_id=?) versions').get(tenant, tenant);
  const after = counts();
  expect(planOntologyConnectionUpdates(tenant).every(plan => !plan.changed)).toBe(true);
  expect(updateOntologyConnections(tenant).every(row => !row.definition_updated && !row.candidates_created && !row.candidates_retired)).toBe(true);
  expect(counts()).toEqual(after);
});

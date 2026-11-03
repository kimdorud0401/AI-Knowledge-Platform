import { beforeAll, beforeEach, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createApp } from './app.js';
import { seedIfEmpty } from './seed.js';
import { getDb } from './db.js';
import { graphifyInput, GraphifyError, renderOntologyGraph } from './ontology-graphify.js';
import type { GraphifyVisualization } from '../shared/ontology-graph.js';

vi.mock('./ontology-graphify.js', async original => ({ ...await original<typeof import('./ontology-graphify.js')>(), renderOntologyGraph: vi.fn() }));
const app = createApp();
const curator = { 'x-tenant-id': 'acme', 'x-principal-id': 'graphify_curator', 'x-roles': 'employee,knowledge-curator', 'x-collections': 'col_policies', 'x-clearance': 'confidential' };
const reader = { ...curator, 'x-principal-id': 'graphify_reader', 'x-roles': 'employee' };
const result: GraphifyVisualization = { html: '<!DOCTYPE html><p>graph</p>', graph: { directed: true, multigraph: true, graph: {}, nodes: [], links: [] }, version: '0.9.92', unlinked_relations: 0 };
let packageId: string;
it('shows invariant self restrictions for lowercase relation overlays',()=>{
  const graph=graphifyInput({classes:['Entity'],relation_types:[{name:'part_of',domain:['Entity'],range:['Entity']}],properties:[]}, {id:'test',name:'Test',version:'1'});
  expect(graph.links[0].allow_self).toBe(false);
});
beforeAll(async () => {
  seedIfEmpty();
  const response = await request(app).post('/api/v1/ontology/packs').set(curator).set('idempotency-key', crypto.randomUUID())
    .send({ name: 'Graphify 수용시험', collection_id: 'col_policies', status: 'active' }).expect(201);
  packageId = response.body.id;
});
beforeEach(() => { vi.mocked(renderOntologyGraph).mockReset().mockResolvedValue(result); });

it('preserves direction, parallel and self relationships, and reports unbound definitions', () => {
  const input = graphifyInput({ classes: ['A', { name: 'B', label: '한글' }], relation_types: [
    { name: 'first', domain: ['A', 'A'], range: 'B', description: '첫 관계의 의미', inverse_label: '첫 관계의 역방향', allow_self: false }, { name: 'second', domain: 'A', range: 'B' },
    { name: 'self', domain: 'B', range: 'B' }, { name: 'bad', domain: 'A', range: 'missing' }, 'unbound',
  ] }, { id: 'safe', name: '자료팩', version: '1' });
  expect(input.links.map(edge => [edge.source, edge.target, edge.relation_type])).toEqual([['A', 'B', 'first'], ['A', 'B', 'second'], ['B', 'B', 'self']]);
  expect(input.nodes[1].label).toBe('한글');
  expect(input.unlinked_relations).toBe(2);
  expect(input.links.every(edge => edge.confidence === 'EXTRACTED')).toBe(true);
  expect(input.links[0]).toMatchObject({ description: '첫 관계의 의미', inverse_label: '첫 관계의 역방향', allow_self: false });
});
it('bounds graph expansion instead of dropping nodes or relationships silently', () => {
  const pack = { id: 'safe', name: '자료팩', version: '1' };
  expect(() => graphifyInput({ classes: [] }, pack)).toThrow(GraphifyError);
  expect(() => graphifyInput({ classes: Array.from({ length: 501 }, (_, i) => String(i)) }, pack)).toThrow(GraphifyError);
  const classes = Array.from({ length: 100 }, (_, i) => String(i));
  expect(() => graphifyInput({ classes, relation_types: [{ name: 'all', domain: classes, range: classes }] }, pack)).toThrow('5,000');
});
it('uses registered, authorized ontology and prohibits response caching', async () => {
  const response = await request(app).get('/api/v1/ontology/graphify').query({ package_id: packageId }).set(reader).expect(200);
  expect(response.headers['cache-control']).toBe('no-store');
  expect(response.body.version).toBe('0.9.92');
  expect(vi.mocked(renderOntologyGraph).mock.calls[0][0].graph.package_id).toBe(packageId);
});
it('rejects hidden collections, other tenants, missing packs and malformed queries before invoking Graphify', async () => {
  const endpoint = '/api/v1/ontology/graphify';
  for (const headers of [{ ...reader, 'x-collections': 'col_projects' }, { ...reader, 'x-tenant-id': 'another_graphify_tenant' }]) {
    await request(app).get(endpoint).query({ package_id: packageId }).set(headers).expect(404);
  }
  await request(app).get(endpoint).query({ package_id: 'missing' }).set(reader).expect(404);
  await request(app).get(endpoint).set(reader).expect(400);
  await request(app).get(endpoint).query({ package_id: packageId, path: '/etc/passwd' }).set(reader).expect(400);
  expect(renderOntologyGraph).not.toHaveBeenCalled();
});
it('returns a useful failure without exposing child-process diagnostics', async () => {
  vi.mocked(renderOntologyGraph).mockRejectedValue(new GraphifyError(503, 'GRAPHIFY_UNAVAILABLE', 'Graphify 설치를 확인하세요.'));
  const response = await request(app).get('/api/v1/ontology/graphify').query({ package_id: packageId }).set(reader).expect(503);
  expect(response.body.code).toBe('GRAPHIFY_UNAVAILABLE');
});
it('rechecks pack access after rendering before delivering a graph', async () => {
  let finish!: (value: GraphifyVisualization) => void;
  vi.mocked(renderOntologyGraph).mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  const pending = request(app).get('/api/v1/ontology/graphify').query({ package_id: packageId }).set(reader).then(response => response);
  await vi.waitFor(() => expect(renderOntologyGraph).toHaveBeenCalled());
  await request(app).patch(`/api/v1/ontology/packs/${packageId}`).set(curator).set('idempotency-key', crypto.randomUUID()).send({ status: 'paused' }).expect(200);
  finish(result);
  expect((await pending).status).toBe(404);
  await request(app).patch(`/api/v1/ontology/packs/${packageId}`).set(curator).set('idempotency-key', crypto.randomUUID()).send({ status: 'active' }).expect(200);
});
it('rejects a stale graph when definitions change during rendering', async () => {
  let finish!: (value: GraphifyVisualization) => void;
  vi.mocked(renderOntologyGraph).mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  const db = getDb();
  const previous = String(db.prepare('SELECT state_json FROM ontology_packs WHERE tenant_id = ? AND id = ?').get('acme', packageId)!.state_json);
  const pending = request(app).get('/api/v1/ontology/graphify').query({ package_id: packageId }).set(reader).then(response => response);
  await vi.waitFor(() => expect(renderOntologyGraph).toHaveBeenCalled());
  try {
    const changed = JSON.parse(previous); changed.classes.push('ConcurrentDefinition');
    db.prepare('UPDATE ontology_packs SET state_json = ? WHERE tenant_id = ? AND id = ?').run(JSON.stringify(changed), 'acme', packageId);
    finish(result);
    expect((await pending).body.code).toBe('ONTOLOGY_CHANGED');
  } finally { db.prepare('UPDATE ontology_packs SET state_json = ? WHERE tenant_id = ? AND id = ?').run(previous, 'acme', packageId); }
});

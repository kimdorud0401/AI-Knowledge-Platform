import { beforeAll, beforeEach, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createApp } from './app.js';
import { seedIfEmpty } from './seed.js';
import { getDb } from './db.js';
import { config } from './config.js';
import { createLocalSession, deleteLocalSession, registerLocalUser } from './local-auth.js';
import { GraphifyError, knowledgePackGraphifyInput, renderOntologyGraph } from './ontology-graphify.js';
import type { GraphifyVisualization } from '../shared/ontology-graph.js';

vi.mock('./ontology-graphify.js', async original => ({ ...await original<typeof import('./ontology-graphify.js')>(), renderOntologyGraph: vi.fn() }));
const app = createApp();
const reader = { 'x-tenant-id': 'acme', 'x-principal-id': 'pack_graph_reader', 'x-roles': 'employee', 'x-collections': 'col_policies', 'x-clearance': 'confidential' };
const result: GraphifyVisualization = { html: '<!DOCTYPE html><p>graph</p>', graph: { directed: true, multigraph: true, graph: {}, nodes: [], links: [] }, version: '0.9.92', unlinked_relations: 0 };
let packId: string;
beforeAll(async () => {
  seedIfEmpty();
  const response = await request(app).post('/api/v1/ontology/packs').set({ ...reader, 'x-roles': 'employee,knowledge-curator' })
    .set('idempotency-key', crypto.randomUUID()).send({ name: '전체 팩 그래프 시험', collection_id: 'col_policies', status: 'active' }).expect(201);
  packId = response.body.id;
});
beforeEach(() => { vi.mocked(renderOntologyGraph).mockReset().mockResolvedValue(result); });

it('returns the readable pack graph without caching and renders only that graph', async () => {
  const data = await request(app).get('/api/v1/ontology/pack-graph').set(reader).expect(200);
  expect(data.headers['cache-control']).toBe('no-store');
  expect(data.body.packs.some((pack: { id: string }) => pack.id === packId)).toBe(true);
  const rendered = await request(app).get('/api/v1/ontology/pack-graph/graphify').set(reader).expect(200);
  expect(rendered.headers['cache-control']).toBe('no-store');
  const input = vi.mocked(renderOntologyGraph).mock.calls[0][0];
  expect(input.graph.source).toBe('knowledge_pack_connections');
  expect(input.nodes.map(node => node.id)).toEqual(data.body.packs.map((pack: { id: string }) => pack.id));
});

it('rejects unsupported queries, preserves empty data, and reports unavailable rendering', async () => {
  for (const endpoint of ['/api/v1/ontology/pack-graph', '/api/v1/ontology/pack-graph/graphify']) {
    await request(app).get(endpoint).query({ path: '/private' }).set(reader).expect(400);
  }
  const empty = await request(app).get('/api/v1/ontology/pack-graph').set({ ...reader, 'x-collections': 'missing' }).expect(200);
  expect(empty.body.packs).not.toContainEqual(expect.objectContaining({ id: packId }));
  vi.mocked(renderOntologyGraph).mockRejectedValue(new GraphifyError(503, 'GRAPHIFY_UNAVAILABLE', 'Graphify 설치를 확인하세요.'));
  expect((await request(app).get('/api/v1/ontology/pack-graph/graphify').set(reader).expect(503)).body.code).toBe('GRAPHIFY_UNAVAILABLE');
});

it('rejects a graph if a pack becomes unavailable while Graphify is rendering', async () => {
  let finish!: (value: GraphifyVisualization) => void;
  vi.mocked(renderOntologyGraph).mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  const pending = request(app).get('/api/v1/ontology/pack-graph/graphify').set(reader).then(response => response);
  await vi.waitFor(() => expect(renderOntologyGraph).toHaveBeenCalled());
  try {
    getDb().prepare("UPDATE ontology_packs SET status='paused' WHERE id=?").run(packId);
    finish(result);
    expect((await pending).body.code).toBe('PACK_GRAPH_CHANGED');
  } finally { getDb().prepare("UPDATE ontology_packs SET status='active' WHERE id=?").run(packId); }
});

it('preserves symmetric shared-name evidence and directional document references', () => {
  const packs = ['A', 'B'].map(id => ({ id, name: id, description: '', version: '1', collection_id: id, document_count: 1 }));
  const input = knowledgePackGraphifyInput({ packs, connections: [
    { id: 'shared', source: 'A', target: 'B', type: 'shared_concept', count: 1, examples: [] },
    { id: 'reference', source: 'B', target: 'A', type: 'document_reference', count: 2, examples: [] },
  ] });
  expect(input.links[0]).toMatchObject({ directed: false, relation: '공통 개념명 1개' });
  expect(input.links[1]).toMatchObject({ source: 'B', target: 'A', directed: true, relation: '문서 참조 2건' });
  expect(() => knowledgePackGraphifyInput({ packs: [], connections: [] })).toThrow(GraphifyError);
});

it.each(['session', 'grants'])('rejects in-flight graphs after local %s revocation', async kind => {
  const authMode = config.authMode, email = `graph-${crypto.randomUUID()}@example.com`;
  await registerLocalUser({ email, displayName: '그래프 시험', password: 'isolated-test-password-123' });
  const userId = getDb().prepare('SELECT id FROM local_users WHERE email=?').get(email)!.id as string;
  getDb().prepare("UPDATE local_users SET status='active',roles_json='[\"employee\"]',collection_ids_json='[\"col_policies\"]',clearance='confidential' WHERE id=?").run(userId);
  const session = createLocalSession(userId);
  let finish!: (value: GraphifyVisualization) => void;
  vi.mocked(renderOntologyGraph).mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  try {
    config.authMode = 'local';
    const pending = request(app).get('/api/v1/ontology/pack-graph/graphify').set('Cookie', `paikp_session=${session.token}`).then(response => response);
    await vi.waitFor(() => expect(renderOntologyGraph).toHaveBeenCalled());
    if (kind === 'session') deleteLocalSession(session.token);
    else getDb().prepare("UPDATE local_users SET collection_ids_json='[]' WHERE id=?").run(userId);
    finish(result);
    const response = await pending;
    expect(response.status).toBe(401);
    expect(response.body).not.toHaveProperty('html');
  } finally { config.authMode = authMode; deleteLocalSession(session.token); }
});

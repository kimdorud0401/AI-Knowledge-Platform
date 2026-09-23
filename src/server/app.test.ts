import { beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from './app.js';
import { seedIfEmpty } from './seed.js';

const employee = {
  'x-principal-id': 'user_minseo',
  'x-clearance': 'confidential',
  'x-collections': 'col_policies,col_projects,col_product',
  'x-projects': 'prj_atlas,prj_portable',
  'x-roles': 'employee',
};

const reviewer = {
  'x-principal-id': 'user_strategy',
  'x-clearance': 'restricted',
  'x-collections': 'col_policies,col_projects,col_product,col_security',
  'x-projects': 'prj_atlas,prj_portable,prj_nebula',
  'x-roles': 'employee,knowledge-curator',
};

const idempotency = () => ({ 'idempotency-key': `test-${crypto.randomUUID()}` });

beforeAll(async () => { await seedIfEmpty(); });

describe('Evidence search and answer contract', () => {
  const app = createApp();

  it('returns a supported Korean answer with sentence-level citations', async () => {
    const response = await request(app).post('/api/v1/ask').set(employee)
      .send({ question: '개인정보 보존 기간과 파기 절차는 어떻게 되나요?' }).expect(200);
    expect(response.body.answerStatus).toBe('supported');
    expect(response.body.sentences.length).toBeGreaterThanOrEqual(2);
    expect(response.body.sentences.every((sentence: { evidenceIds: string[] }) => sentence.evidenceIds.length > 0)).toBe(true);
    expect(response.body.evidence.some((item: { documentTitle: string }) => item.documentTitle.includes('개인정보'))).toBe(true);
    expect(response.body.stages.every((stage: { withinBudget: boolean }) => stage.withinBudget)).toBe(true);
  });

  it('abstains and records a knowledge gap when no evidence exists', async () => {
    const response = await request(app).post('/api/v1/ask').set(employee)
      .send({ question: 'ZyxwvuQ 전용 양자 회계 규칙은 무엇인가요?' }).expect(200);
    expect(response.body.answerStatus).toBe('insufficient');
    expect(response.body.evidence).toHaveLength(0);
    expect(response.body.gap.gapId).toMatch(/^gap_/);
  });

  it('uses analyzer, vector and fusion routes without a remote model', async () => {
    const response = await request(app).get('/api/v1/search').query({ q: 'PII retention 파기' }).set(employee).expect(200);
    expect(response.body.plan.routes).toEqual(expect.arrayContaining(['keyword', 'ngram', 'vector']));
    expect(response.body.plan.expandedTerms).toEqual(expect.arrayContaining(['개인정보']));
    expect(response.body.results[0].title).toContain('개인정보');
  });
});

describe('Central authorization and existence-leak surfaces', () => {
  const app = createApp();

  it('filters restricted content from result list, count, entity and graph surfaces', async () => {
    const search = await request(app).get('/api/v1/search').query({ q: 'Nebula' }).set(employee).expect(200);
    expect(search.body.total).toBe(0);
    expect(JSON.stringify(search.body)).not.toContain('Nebula 인수');

    const entities = await request(app).get('/api/v1/entities').set(employee).expect(200);
    expect(entities.body.entities.some((entity: { id: string }) => entity.id === 'prj_nebula')).toBe(false);

    const graph = await request(app).get('/api/v1/graph').set(employee).expect(200);
    expect(graph.body.nodes.some((node: { id: string }) => node.id === 'prj_nebula')).toBe(false);
  });

  it('returns the same not-found shape for denied and nonexistent resources', async () => {
    const denied = await request(app).get('/api/v1/entities/prj_nebula').set(employee).expect(404);
    const absent = await request(app).get('/api/v1/entities/ent_absent').set(employee).expect(404);
    expect(denied.body).toEqual(absent.body);
  });

  it('allows the same restricted resource for a properly scoped reviewer', async () => {
    const search = await request(app).get('/api/v1/search').query({ q: 'Nebula' }).set(reviewer).expect(200);
    expect(search.body.results[0].title).toContain('Nebula');
    const entity = await request(app).get('/api/v1/entities/prj_nebula').set(reviewer).expect(200);
    expect(entity.body.name).toBe('Project Nebula');
  });
});

describe('Context Pack and MCP interoperability', () => {
  const app = createApp();

  it('builds a schema-valid Context Pack bound to the ACL fingerprint', async () => {
    const pack = await request(app).post('/api/v1/context-packs').set(employee).set(idempotency())
      .send({ objective: 'Atlas 위험 정리', query: 'Atlas 주요 위험', token_budget: 2400 }).expect(201);
    expect(pack.body.schema_version).toBe('1.1.0');
    expect(pack.body.acl_fingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(pack.body.token_budget.used).toBeLessThanOrEqual(2400);
    expect(pack.body.sections.evidence).toMatchObject({ total_available: expect.any(Number), included: expect.any(Number), truncated: expect.any(Boolean) });
    expect(pack.body.evidence.every((item: { resource_uri: string }) => item.resource_uri.startsWith('pkp://'))).toBe(true);
    await request(app).get(`/api/v1/context-packs/${pack.body.context_pack_id}`).set(reviewer).expect(404);
  });

  it('negotiates MCP 2025-11-25 and calls the shared search engine', async () => {
    const init = await request(app).post('/mcp').set(employee)
      .send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1.0.0' } } }).expect(200);
    expect(init.body.result.protocolVersion).toBe('2025-11-25');

    const listed = await request(app).post('/mcp').set(employee)
      .send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }).expect(200);
    expect(listed.body.result.tools.some((tool: { name: string }) => tool.name === 'knowledge.search')).toBe(true);

    const called = await request(app).post('/mcp').set(employee)
      .send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'knowledge.search', arguments: { query: 'Atlas 위험', max_results: 5 } } }).expect(200);
    expect(called.body.result.isError).toBe(false);
    expect(called.body.result.structuredContent.data.results.length).toBeGreaterThan(0);
  });

  it('revalidates ACL when reading an MCP resource URI', async () => {
    const reviewerSearch = await request(app).get('/api/v1/search').query({ q: 'Nebula' }).set(reviewer).expect(200);
    const uri = reviewerSearch.body.results.find((item: { evidence?: unknown }) => item.evidence).evidence.resourceUri;
    await request(app).get('/api/v1/resources/read').query({ uri }).set(employee).expect(404);
    await request(app).get('/api/v1/resources/read').query({ uri }).set(reviewer).expect(200);
  });
});

describe('Ingest and portable operations', () => {
  const app = createApp();

  it('is idempotent for the same immutable content hash', async () => {
    const content = Buffer.from('# 테스트 문서\n\n동일한 원본은 중복 색인하지 않는다.', 'utf8');
    const first = await request(app).post('/api/v1/documents').set(employee)
      .field('collection_id', 'col_product').attach('file', content, { filename: 'idempotency.md', contentType: 'text/markdown' });
    expect([200, 201]).toContain(first.status);
    const second = await request(app).post('/api/v1/documents').set(employee)
      .field('collection_id', 'col_product').attach('file', content, { filename: 'idempotency.md', contentType: 'text/markdown' }).expect(200);
    expect(second.body.status).toBe('duplicate');
    expect(second.body.documentId).toBe(first.body.documentId);
  });

  it('creates and verifies a portable backup', async () => {
    await request(app).post('/api/v1/backups').set(employee).set(idempotency()).send({}).expect(403);
    const backup = await request(app).post('/api/v1/backups').set({ ...reviewer, 'x-roles': 'knowledge-admin' }).set(idempotency()).send({}).expect(201);
    expect(backup.body.verified).toBe(true);
    expect(backup.body.databaseHash).toMatch(/^[a-f0-9]{64}$/);
  });

  it('replays a state-changing request only for the same idempotency key and payload', async () => {
    const key = `test-${crypto.randomUUID()}`;
    const body = { objective: '재시도 안전성 검증', profile: 'knowledge-reader' };
    const retryPrincipal = { ...employee, 'x-principal-id': `user_retry_${crypto.randomUUID()}` };
    const first = await request(app).post('/api/v1/sessions').set(retryPrincipal).set('idempotency-key', key).send(body).expect(201);
    const replay = await request(app).post('/api/v1/sessions').set(retryPrincipal).set('idempotency-key', key).send(body).expect(201);
    expect(replay.headers['idempotency-replayed']).toBe('true');
    expect(replay.body.session_id).toBe(first.body.session_id);
    await request(app).post('/api/v1/sessions').set(retryPrincipal).set('idempotency-key', key).send({ ...body, objective: '다른 요청' }).expect(409);
  });
});

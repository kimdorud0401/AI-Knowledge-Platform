import { beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { createApp } from './app.js';
import { seedIfEmpty } from './seed.js';

const app = createApp();
const headers = {
  'x-principal-id': 'agent_retrieval_review', 'x-roles': 'employee',
  'x-clearance': 'confidential', 'x-collections': 'col_policies,col_projects,col_product',
  'x-projects': 'prj_atlas,prj_portable', 'mcp-protocol-version': '2025-11-25',
  accept: 'application/json, text/event-stream',
};
async function rpc(method: string, params: Record<string, unknown> = {}) {
  const response = await request(app).post('/mcp').set(headers)
    .send({ jsonrpc: '2.0', id: crypto.randomUUID(), method, params }).expect(200);
  expect(response.body.error, JSON.stringify(response.body.error)).toBeUndefined();
  return response.body.result;
}
async function call(name: string, args: Record<string, unknown>) {
  const result = await rpc('tools/call', { name, arguments: args });
  expect(result.isError).toBe(false);
  expect(JSON.parse(result.content[0].text)).toEqual(result.structuredContent);
  const tool = (await rpc('tools/list')).tools.find((item: { name: string }) => item.name === name);
  const validate = new Ajv2020({ strict: false }).compile(tool.outputSchema);
  expect(validate(result.structuredContent), JSON.stringify(validate.errors)).toBe(true);
  return result.structuredContent;
}
beforeAll(async () => { await seedIfEmpty(); });

describe('Agent retrieval over MCP Streamable HTTP', () => {
  it('initializes, accepts notifications without a body, and handles ping', async () => {
    const initialized = await rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'retrieval-review', version: '1.0.0' } });
    expect(initialized.protocolVersion).toBe('2025-11-25');
    expect(initialized.capabilities.tools.listChanged).toBe(false);
    const notification = await request(app).post('/mcp').set(headers)
      .send({ jsonrpc: '2.0', method: 'notifications/initialized' }).expect(202);
    expect(notification.text).toBe('');
    expect(await rpc('ping')).toEqual({});
  });

  it('exposes search, returns schema-valid text and structured evidence, and resolves its source', async () => {
    const catalog = await rpc('tools/list');
    const tool = catalog.tools.find((item: { name: string }) => item.name === 'knowledge.search');
    expect(tool).toBeTruthy();
    const output = await call('knowledge.search', { query: '개인정보 보존', max_results: 5 });
    const validate = new Ajv2020({ strict: false }).compile(tool.outputSchema);
    expect(validate(output), JSON.stringify(validate.errors)).toBe(true);
    expect(output.data.results.length).toBeGreaterThan(0);
    expect(output.evidence.length).toBeGreaterThan(0);
    expect(output.evidence[0].quote.length).toBeGreaterThan(0);
    expect(output.evidence[0].evidence_id).toBe(output.evidence[0].evidenceId);
    expect(output.evidence[0].resource_uri).toBe(output.evidence[0].resourceUri);
    const resource = await rpc('resources/read', { uri: output.evidence[0].resourceUri });
    expect(JSON.parse(resource.contents[0].text).content).toContain(output.evidence[0].quote);
  });

  it('returns citable answers and a schema-valid ACL-bound Context Pack', async () => {
    const answer = await call('knowledge.ask', { question: '개인정보 보존 기간과 파기 절차는 어떻게 되나요?' });
    expect(answer.data.answerStatus).toBe('supported');
    expect(answer.data.sentences.every((item: { evidenceIds: string[] }) => item.evidenceIds.length > 0)).toBe(true);
    const output = await call('agent.build_context_pack', { objective: '개인정보 보존 기간', query: '개인정보 보존', token_budget: 2400 });
    expect(output.data.schema_version).toBe('1.1.0');
    expect(output.data.acl_fingerprint).toBeTruthy();
    expect(output.data.evidence.length).toBeGreaterThan(0);
    expect(output.data.sections.evidence).toHaveProperty('truncated');
  });

  it('does not expose restricted evidence in either content representation', async () => {
    const restricted = await call('knowledge.search', { query: 'Nebula', max_results: 5 });
    expect(restricted.data.total).toBe(0); expect(restricted.evidence).toEqual([]);
    const answer = await call('knowledge.ask', { question: 'ZyxwvuQ 전용 양자 회계 규칙은 무엇인가요?' });
    expect(answer.data.answerStatus).toBe('insufficient');
    expect(answer.data.evidence).toEqual([]);
  });

  it('retrieves every advertised prompt', async () => {
    for (const prompt of (await rpc('prompts/list')).prompts) {
      const result = await rpc('prompts/get', { name: prompt.name });
      expect(result.messages[0].content.text.length).toBeGreaterThan(0);
    }
  });

  it('returns 405 for the unsupported SSE and transport-session deletion methods', async () => {
    await request(app).get('/mcp').set(headers).expect('Allow', 'POST').expect(405);
    await request(app).delete('/mcp').set(headers).expect(405);
  });

  it('rejects untrusted origins, unsupported protocol versions, and malformed envelopes', async () => {
    const body = { jsonrpc: '2.0', id: 1, method: 'ping' };
    await request(app).post('/mcp').set(headers).set('origin', 'https://untrusted.example').send(body).expect(403);
    await request(app).post('/mcp').set(headers).set('origin', 'http://localhost:4311').send(body).expect(200);
    await request(app).post('/mcp').set(headers).set('mcp-protocol-version', 'unsupported').send(body).expect(400);
    await request(app).post('/mcp').set(headers).send([body]).expect(400);
    await request(app).post('/mcp').set(headers).send({ ...body, params: [] }).expect(400);
    await request(app).post('/mcp').set(headers).send({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'knowledge.search', arguments: { query: 'Atlas' } } }).expect(400);
  });
});

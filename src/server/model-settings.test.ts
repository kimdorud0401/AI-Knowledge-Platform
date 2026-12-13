import { afterEach, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createApp } from './app.js';
import { createAgentConnection } from './agent-auth.js';
import { resolveTenantAdapter, tenantAdapterName } from './adapters.js';
import { AuthorizationService } from './authz.js';
import { config } from './config.js';
import { buildContextPackAsync } from './context-pack.js';
import { closeDb, getDb } from './db.js';
import { saveFactVerifierSettings, resolveSemanticModel } from './fact-verifier-settings.js';
import { id, nowIso } from './id.js';
import { ingestDocument } from './ingest.js';
import { createLocalSession, getActiveLocalAccount } from './local-auth.js';
import { callTool } from './mcp.js';
import { modelSelection } from './model-selection.js';
import { getModelSettings, saveModelSettings } from './model-settings.js';
import { indexProviderFragments, providerStructuredModel } from './providers.js';
import { quotaService, resolveActiveModelId } from './quota.js';
import type { Principal } from '../shared/types.js';

const app = createApp(), original = { origins: config.providerOrigins, authMode: config.authMode, publicOrigin: config.publicOrigin };
afterEach(() => { config.providerOrigins = original.origins; config.authMode = original.authMode; config.publicOrigin = original.publicOrigin; vi.unstubAllGlobals(); });
async function fixture() {
  const tenantId = id('model_tenant'), collectionId = id('model_collection');
  const principal: Principal = { tenantId, principalId: id('model_owner'), displayName: 'Model owner',
    roles: ['employee', 'knowledge-admin'], clearance: 'internal', collectionIds: [collectionId], projectIds: [], locale: 'ko-KR' };
  const scope = AuthorizationService.resolveScope(principal);
  const headers = { 'x-tenant-id': tenantId, 'x-principal-id': principal.principalId, 'x-roles': principal.roles.join(','),
    'x-clearance': principal.clearance, 'x-collections': collectionId };
  const models = { answer: id('answer_a'), answerB: id('answer_b'), embedding: id('embedding_a') };
  for (const [key, value] of Object.entries(models)) getDb().prepare(`INSERT INTO model_registry
    (id,tenant_id,name,kind,endpoint,capabilities_json,data_policy,health,status,updated_at)
    VALUES(?,?,?,?,'http://127.0.0.1:9999/v1',?,'local','healthy','active',?)`)
    .run(value, tenantId, value, key === 'embedding' ? 'embedding' : 'llm', JSON.stringify({ model: value }), key === 'answerB' ? '2021-01-01' : '2020-01-01');
  config.providerOrigins = ['http://127.0.0.1:9999'];
  await ingestDocument({ tenantId, principalId: principal.principalId, collectionId, title: 'Retention', filename: 'retention.md',
    mimeType: 'text/markdown', securityLabel: 'internal', buffer: Buffer.from('Customer records must be retained for three years.') });
  const save = (kind: string, mode: string, modelId: string | null = null, revision = 0) => request(app).patch(`/api/v1/model-settings/${kind}`).set(headers)
    .send({ mode, model_id: modelId, revision, reason: 'Choose a model for this component.' });
  return { tenantId, principal, scope, headers, models, save };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
function provider(change: () => void = () => {}) {
  const fetcher = vi.fn(async (url: URL, init: RequestInit) => {
    const body = JSON.parse(String(init.body)); change();
    if (String(url).endsWith('/embeddings')) return Response.json({ data: body.input.map((_: string, index: number) => ({ index, embedding: [1, 0.5, 0.2] })) });
    if (!['knowledge_answer', 'fact_verification'].includes(body.response_format.json_schema?.name)) return Response.json({ choices: [{ finish_reason: 'stop', message: { content: '{}' } }] });
    const payload = JSON.parse(body.messages[1].content), source = payload.evidence[0];
    if (payload.claims) return Response.json({choices: [{message: {content: JSON.stringify({claims: payload.claims.map((claim: any) => ({claim_id: claim.id, verdict: 'supported',
      checks: {entities: true, numbers_dates_units: true, conditions: true, negation: true, time: true, attribution: true},
      support: claim.evidence_ids.map((eid: string) => ({evidence_id: eid, quote: payload.evidence.find((e: any) => e.id === eid).text})), conflicts: []}))})}}]});
    return Response.json({ choices: [{ message: { content: JSON.stringify({ sentences: [{ text: source.text, evidenceIds: [source.id], quotes: [source.text] }] }) } }] });
  });
  vi.stubGlobal('fetch', fetcher); return fetcher;
}
const component = (f: Fixture, kind: string) => getModelSettings(f.principal, f.scope).components.find(item => item.kind === kind)!;

it('pins each component independently with revision and audit, persists across reopening, and leaves other tenants unchanged', async () => {
  const f = await fixture(), other = await fixture(), fetcher = provider();
  expect(resolveActiveModelId(f.tenantId, 'llm')).toBe(f.models.answerB);
  await f.save('llm', 'model', f.models.answer).expect(200);
  await f.save('embedding', 'builtin').expect(200);
  expect(resolveActiveModelId(f.tenantId, 'llm')).toBe(f.models.answer);
  expect(tenantAdapterName(f.tenantId, 'model')).toBe('http');
  expect(tenantAdapterName(f.tenantId, 'vectorIndex')).toBe('builtin');
  expect(modelSelection(other.tenantId, 'llm').revision).toBe(0);
  await f.save('llm', 'model', f.models.answerB).expect(409);
  const audit = getDb().prepare("SELECT details_json FROM audit_log WHERE tenant_id=? AND action='model.selection.configure' ORDER BY seq").all(f.tenantId);
  expect(audit).toHaveLength(2);
  expect(JSON.parse(String(audit[0].details_json))).toMatchObject({ before: { revision: 0 }, after: { revision: 1, model_id: f.models.answer } });
  closeDb();
  expect(modelSelection(f.tenantId, 'llm')).toMatchObject({ mode: 'model', model_id: f.models.answer, revision: 1 });
  expect(component(f, 'llm')).toMatchObject({ adapter: 'http', readiness: 'configured', connection_checked: false });
  expect(fetcher).not.toHaveBeenCalled();
  await f.save('llm', 'server', null, 1).expect(200);
  expect(resolveActiveModelId(f.tenantId, 'llm')).toBe(f.models.answerB);
});

it('probes saved models with synthetic input, admin authorization and a pinned revision', async () => {
  const f = await fixture(); await f.save('llm', 'model', f.models.answer).expect(200);
  const fetcher = vi.fn(async (_url: URL, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    expect(JSON.stringify(body)).not.toContain('Customer records');
    expect(body.model).toBe(f.models.answer);
    return Response.json({choices: [{finish_reason: 'stop', message: {content: '{"ok":true}'}}]});
  });
  vi.stubGlobal('fetch', fetcher);
  const endpoint = '/api/v1/model-settings/llm/test';
  await request(app).post(endpoint).set({...f.headers, 'x-roles': 'employee'}).send({revision: 1}).expect(403);
  await request(app).post(endpoint).set(f.headers).send({revision: 0}).expect(409);
  expect(fetcher).not.toHaveBeenCalled();
  await request(app).post(endpoint).set(f.headers).send({revision: 1}).expect(200)
    .expect(({body}) => expect(body).toMatchObject({model_id: f.models.answer, connection_checked: true}));
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(component(f, 'llm').connection_checked).toBe(false); // A past probe does not promise present availability.
});

it('reports configuration uncertainty and partial indexing without claiming service health', async () => {
  const f = await fixture(); provider();
  await f.save('llm', 'model', f.models.answer).expect(200);
  await request(app).get('/api/v1/health').set(f.headers).expect(200).expect(({body}) => expect(body.status).toBe('unknown'));
  await f.save('embedding', 'model', f.models.embedding).expect(200);
  expect(component(f, 'embedding').index).toMatchObject({pending: 1, indexed: 0});
  await request(app).get('/api/v1/health').set(f.headers).expect(200).expect(({body}) => expect(body.status).toBe('degraded'));
  await indexProviderFragments(f.scope);
  expect(component(f, 'embedding').index).toMatchObject({pending: 0, indexed: 1});
  getDb().prepare("UPDATE model_registry SET status='disabled' WHERE id=?").run(f.models.answer);
  await request(app).get('/api/v1/health').set(f.headers).expect(200).expect(({body}) => expect(body.status).toBe('degraded'));
});

it('uses the same selected providers for REST, MCP, and context packs and reports matching readiness', async () => {
  const f = await fixture(), fetcher = provider();
  await f.save('llm', 'model', f.models.answer).expect(200);
  await f.save('embedding', 'model', f.models.embedding).expect(200);
  await request(app).post('/api/v1/models/embeddings/index').set(f.headers)
    .send({ model_id: f.models.embedding, selection_revision: 1, limit: 128 }).expect(200);
  const answer = await request(app).post('/api/v1/ask').set(f.headers).send({ question: 'customer records' }).expect(200);
  expect(answer.body.sentences).toHaveLength(1);
  const mcp = await callTool('knowledge.ask', { question: 'customer records' }, f.principal, f.scope) as any;
  expect(mcp.data.sentences).toHaveLength(1);
  const pack = await buildContextPackAsync(f.scope, { objective: 'customer records', tokenBudget: 2400 });
  expect(pack.evidence.length).toBeGreaterThan(0);
  const bodyModels = fetcher.mock.calls.map(([, init]) => JSON.parse(String(init.body)).model);
  expect(bodyModels.filter(model => model === f.models.answer)).toHaveLength(9);
  expect(bodyModels).not.toContain(f.models.answerB);
  expect(bodyModels).toContain(f.models.embedding);
  const capabilities = await callTool('agent.get_capabilities', {}, f.principal, f.scope) as any;
  expect(capabilities.data.model_components).toEqual(getModelSettings(f.principal, f.scope).components);
  expect(getDb().prepare("SELECT model_id FROM usage_events WHERE tenant_id=? AND tool_name='model.embeddings.index'").get(f.tenantId)?.model_id).toBe(f.models.embedding);
});

it('retains an unavailable explicit selection and never falls back to another healthy model', async () => {
  const f = await fixture(); await f.save('llm', 'model', f.models.answer).expect(200);
  getDb().prepare("UPDATE model_registry SET status='disabled' WHERE id=?").run(f.models.answer);
  const fetcher = provider();
  expect(resolveActiveModelId(f.tenantId, 'llm')).toBe(f.models.answer);
  expect(component(f, 'llm')).toMatchObject({ readiness: 'unavailable', settings: { model_id: f.models.answer }, effective_model_id: null });
  await expect(resolveTenantAdapter('model', f.scope).answer('customer records', f.scope)).rejects.toMatchObject({ code: 'MODEL_UNAVAILABLE' });
  expect(fetcher).not.toHaveBeenCalled();
  await f.save('llm', 'builtin', null, 1).expect(200);
  expect((await resolveTenantAdapter('model', f.scope).answer('customer records', f.scope)).evidence.length).toBeGreaterThan(0);
  expect(fetcher).not.toHaveBeenCalled();
});

it('uses the selected embedding provider with extractive answers and reports a partial index', async () => {
  const f = await fixture(); await f.save('llm', 'builtin').expect(200);
  await f.save('embedding', 'model', f.models.embedding).expect(200);
  const fetcher = provider();
  expect((await resolveTenantAdapter('model', f.scope).answer('customer records', f.scope)).plan.retrievalWarnings).toContain('EMBEDDING_INDEX_INCOMPLETE');
  expect(fetcher).not.toHaveBeenCalled();
  await indexProviderFragments(f.scope); fetcher.mockClear();
  const answer = await resolveTenantAdapter('model', f.scope).answer('customer records', f.scope);
  expect(answer.evidence.length).toBeGreaterThan(0);
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(String(fetcher.mock.calls[0][0])).toMatch(/\/embeddings$/);
  expect(JSON.parse(String(fetcher.mock.calls[0][1].body)).model).toBe(f.models.embedding);
});

it('rejects foreign, wrong-kind and unapproved models and invalid bodies without saving a selection', async () => {
  const f = await fixture(), other = await fixture();
  for (const model of [other.models.answer, f.models.embedding, 'missing']) await f.save('llm', 'model', model).expect(503);
  config.providerOrigins = [];
  await f.save('llm', 'model', f.models.answer).expect(403);
  config.providerOrigins = ['http://127.0.0.1:9999'];
  for (const body of [{ mode: ['server'] }, { mode: 'model', model_id: '' }, { mode: 'builtin', model_id: f.models.answer }, { mode: 'model', model_id: f.models.answer, ignored: true }, { mode: 'model', model_id: f.models.answer, revision: -1 }]) {
    await request(app).patch('/api/v1/model-settings/llm').set(f.headers).send({ revision: 0, reason: 'Configure a model.', ...body }).expect(400);
  }
  await f.save('reranker', 'builtin').expect(400);
  expect(modelSelection(f.tenantId, 'llm').revision).toBe(0);
});

it('requires a current human administrator and same-origin, while an Agent can read matching status only', async () => {
  const f = await fixture(), stamp = nowIso();
  getDb().prepare(`INSERT INTO local_users(id,tenant_id,username,email,display_name,password_hash,roles_json,collection_ids_json,project_ids_json,clearance,status,created_at,updated_at)
    VALUES(?,?,?,?,'Model owner','test-only',?,?,'[]','internal','active',?,?)`).run(f.principal.principalId, f.tenantId,
      f.principal.principalId, `${f.principal.principalId}@example.test`, JSON.stringify(f.principal.roles), JSON.stringify(f.principal.collectionIds), stamp, stamp);
  config.authMode = 'local'; config.publicOrigin = 'https://model-settings.example';
  const owner = getActiveLocalAccount(f.tenantId, f.principal.principalId)!, cookie = `paikp_session=${createLocalSession(owner.principalId).token}`;
  const credentials = createAgentConnection(owner, { name: 'read models', scopes: ['knowledge:read'] });
  const body = { mode: 'builtin', revision: 0, reason: 'Select the local model.' };
  await request(app).patch('/api/v1/model-settings/llm').set('Cookie', cookie).send(body).expect(403);
  await request(app).patch('/api/v1/model-settings/llm').set('Cookie', cookie).set('Origin', config.publicOrigin).send(body).expect(200);
  const read = await request(app).get('/api/v1/model-settings').set('Authorization', `Bearer ${credentials.access_token}`).expect(200);
  expect(read.body.can_manage).toBe(false); expect(read.body.models).toEqual([]);
  expect(read.body.components[0].settings.updated_by).toBeUndefined();
  expect(JSON.stringify(read.body)).not.toContain('http://127.0.0.1:9999');
  await request(app).patch('/api/v1/model-settings/llm').set('Authorization', `Bearer ${credentials.access_token}`).send({ ...body, revision: 1 }).expect(403);
  getDb().prepare("UPDATE local_users SET roles_json='[\"employee\"]' WHERE id=?").run(owner.principalId);
  expect(() => saveModelSettings(owner, AuthorizationService.resolveScope(owner), 'llm', { ...body, revision: 1 }, id('test'))).toThrow(/권한/);
});

it('keeps an independent fact verifier fixed and invalidates only inherited structured generation when the answer choice changes', async () => {
  const f = await fixture(); await f.save('llm', 'model', f.models.answer).expect(200);
  saveFactVerifierSettings(f.principal, f.scope, { mode: 'model', model_id: f.models.answerB, revision: 0, reason: 'Independent verification model.' });
  const explicit = providerStructuredModel.binding(f.scope, f.models.answerB);
  const inherited = providerStructuredModel.binding(f.scope);
  await f.save('llm', 'builtin', null, 1).expect(200);
  const selected = resolveSemanticModel(f.scope);
  expect(selected.adapter!.binding(f.scope, selected.modelId)).toEqual(explicit);
  const fetcher = provider(), input = { name: 'test', schema: { type: 'object' }, messages: [{ role: 'user' as const, content: 'synthetic' }], maxTokens: 30 };
  await expect(providerStructuredModel.generate(f.scope, inherited, input)).rejects.toMatchObject({ code: 'MODEL_UNAVAILABLE' });
  expect(fetcher).not.toHaveBeenCalled();
  expect(await providerStructuredModel.generate(f.scope, explicit, input)).toBe('{}');
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it('rejects answer and embedding results when the persisted selection changes while a provider responds', async () => {
  const f = await fixture(); await f.save('llm', 'model', f.models.answer).expect(200);
  provider(() => saveModelSettings(f.principal, f.scope, 'llm', { mode: 'model', model_id: f.models.answerB, revision: 1, reason: 'Switch during response.' }, id('change')));
  await expect(resolveTenantAdapter('model', f.scope).answer('customer records', f.scope)).rejects.toMatchObject({ code: 'MODEL_REVISION_CHANGED' });
  await f.save('embedding', 'model', f.models.embedding).expect(200);
  provider(() => saveModelSettings(f.principal, f.scope, 'embedding', { mode: 'model', model_id: f.models.embedding, revision: 1, reason: 'Switch during response.' }, id('change')));
  await expect(indexProviderFragments(f.scope)).rejects.toMatchObject({ code: 'MODEL_REVISION_CHANGED' });
  expect(getDb().prepare('SELECT * FROM provider_vectors WHERE tenant_id=?').all(f.tenantId)).toHaveLength(0);
});

it('pins index pages to the selected revision and enforces model budgets before external calls', async () => {
  const f = await fixture(); await f.save('embedding', 'model', f.models.embedding).expect(200);
  const fetcher = provider();
  await expect(indexProviderFragments(f.scope, { model_id: f.models.embedding, selection_revision: 0 })).rejects.toMatchObject({ code: 'MODEL_REVISION_CHANGED' });
  await expect(indexProviderFragments(f.scope, { model_id: f.models.answer, selection_revision: 1 })).rejects.toMatchObject({ code: 'MODEL_REVISION_CHANGED' });
  quotaService.setBudget({ tenantId: f.tenantId, modelId: f.models.embedding, metric: 'calls', limit: 0 });
  await expect(indexProviderFragments(f.scope, { model_id: f.models.embedding, selection_revision: 1 })).rejects.toMatchObject({ code: 'QUOTA_EXCEEDED' });
  expect(fetcher).not.toHaveBeenCalled();
});

it('restricts local model discovery and registration to knowledge administrators and approved loopback origins', async () => {
  const f = await fixture(), origin = 'http://127.0.0.1:9999';
  config.providerOrigins = [origin, 'https://example.org', 'http://127.0.0.1:8888/path'];
  const fetcher = vi.fn(async () => Response.json({data: [{id:'qwen3:4b'}, {id:'qwen3:4b'}, {}, {id:' '}] }));
  vi.stubGlobal('fetch', fetcher);
  const base = '/api/v1/model-settings', local = {origin, model: 'qwen3:4b'};
  const input = {mode: 'local', local, revision: 0, reason: '로컬 답변 모델로 변경합니다.'};
  const headers = {...f.headers, 'x-roles': 'employee,admin'};
  expect((await request(app).get(base).set(f.headers)).body.local_origins).toEqual([origin]);
  expect((await request(app).get(base).set(headers)).body.local_origins).toBeUndefined();
  await request(app).post(base+'/local-models').set(headers).send({origin}).expect(403);
  await request(app).patch(base+'/llm').set(headers).send(input).expect(403);
  for (const bad of ['https://example.org', origin+'/v1', 'http://127.0.0.1:8000']) {
    await request(app).post(base+'/local-models').set(f.headers).send({origin: bad}).expect(403);
    await request(app).patch(base+'/llm').set(f.headers).send({...input,local: {...local,origin:bad}}).expect(403);
  }
  expect(fetcher).not.toHaveBeenCalled();
  const response = await request(app).post(base+'/local-models').set(f.headers).send({origin}).expect(200);
  expect(response.body.models).toEqual(['qwen3:4b']);
  expect(fetcher).toHaveBeenCalledWith(origin+'/v1/models', expect.objectContaining({redirect:'error'}));
  await request(app).patch(base+'/llm').set(f.headers).send({...input,local:{...local,model:''}}).expect(400);
  await request(app).patch(base+'/llm').set(f.headers).send(input).expect(200);
  const chosen = modelSelection(f.tenantId,'llm');
  expect(chosen).toMatchObject({mode:'model',revision:1});
  expect(getDb().prepare('SELECT endpoint, data_policy, capabilities_json, credential_ref FROM model_registry WHERE id=?').get(chosen.model_id!))
    .toEqual({endpoint: origin+'/v1', data_policy:'local-only', capabilities_json: JSON.stringify({model:local.model}), credential_ref:null});
  await request(app).patch(base+'/llm').set(f.headers).send({...input,local:{...local,model:'other'}}).expect(409);
  await request(app).patch(base+'/llm').set(f.headers).send({...input,revision:1}).expect(200);
  expect(modelSelection(f.tenantId,'llm').model_id).toBe(chosen.model_id);
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it('does not forward credentials or accept malformed catalog responses during local discovery', async () => {
  const f = await fixture(), origin = 'http://127.0.0.1:9999';
  const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.redirect('https://example.org'))
    .mockResolvedValueOnce(Response.json({models: [{name:'missing-data'}]})).mockRejectedValueOnce(new Error('private failure details'));
  vi.stubGlobal('fetch', fetcher);
  const lookup = () => request(app).post('/api/v1/model-settings/local-models').set(f.headers).send({origin});
  await lookup().expect(502);
  expect(fetcher.mock.calls[0][1]?.headers).toBeUndefined();
  await lookup().expect(502);
  expect((await lookup().expect(503)).text).not.toContain('private failure details');
  expect(modelSelection(f.tenantId, 'llm').revision).toBe(0);
});

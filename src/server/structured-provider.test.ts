import {afterEach, expect, it, vi} from 'vitest';
import {AuthorizationService} from './authz.js';
import {config} from './config.js';
import {getDb} from './db.js';
import {id, nowIso} from './id.js';
import {httpModelAdapter, providerStructuredModel} from './providers.js';
import {quotaService} from './quota.js';
import {adapterRegistry, type StructuredModelRequest} from './adapters.js';
import * as codex from './codex-provider.js';

const original = {origins: config.providerOrigins, offline: config.offline, codexEnabled: config.codexEnabled,
  codexTimeout: config.codexTimeoutMs, providerTimeout: config.providerTimeoutMs};
afterEach(() => {config.providerOrigins = original.origins; config.offline = original.offline; config.codexEnabled = original.codexEnabled;
  config.codexTimeoutMs = original.codexTimeout; config.providerTimeoutMs = original.providerTimeout; vi.unstubAllGlobals(); vi.restoreAllMocks();});
function fixture() {
  const tenantId = id('structured_provider'), modelId = id('review_model');
  const scope = AuthorizationService.resolveScope({tenantId, principalId: 'curator', displayName: 'Curator', roles: ['knowledge-curator'],
    clearance: 'internal', collectionIds: [], projectIds: [], locale: 'ko-KR'});
  getDb().prepare(`INSERT INTO model_registry(id,tenant_id,name,kind,endpoint,capabilities_json,data_policy,health,status,updated_at)
    VALUES(?,?,?,'llm','http://127.0.0.1:9999/v1','{"model":"review-fixture"}','local','healthy','active',?)`).run(modelId, tenantId, modelId, nowIso());
  config.providerOrigins = ['http://127.0.0.1:9999'];
  const input: StructuredModelRequest = {name: 'server_review', schema: {type: 'object', additionalProperties: false, required: ['ok'], properties: {ok: {type: 'boolean'}}},
    messages: [{role: 'system', content: 'Return JSON only.'}, {role: 'user', content: 'Synthetic source text.'}], maxTokens: 100};
  return {tenantId, modelId, scope, input};
}

it('uses a strict schema, pins the selected model and records both request and response usage', async () => {
  const f = fixture(), fetcher = vi.fn(async (_url, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    expect(body).toMatchObject({model: 'review-fixture', max_tokens: 100, response_format: {type: 'json_schema', json_schema: {name: 'server_review', strict: true, schema: f.input.schema}}});
    return Response.json({choices: [{finish_reason: 'stop', message: {content: '{"ok":true}'}}]});
  });
  vi.stubGlobal('fetch', fetcher);
  expect(await providerStructuredModel.generate(f.scope, providerStructuredModel.binding(f.scope), f.input)).toBe('{"ok":true}');
  const usage = getDb().prepare('SELECT sum(calls) AS calls,sum(tokens) AS tokens,count(*) AS n FROM usage_events WHERE tenant_id=? AND model_id=?').get(f.tenantId, f.modelId)!;
  expect(usage.calls).toBe(1); expect(usage.n).toBe(2); expect(Number(usage.tokens)).toBeGreaterThan(0);
});
it('stops on changed model policy, denied egress and exhausted budgets before a remote request', async () => {
  const f = fixture(), fetcher = vi.fn(); vi.stubGlobal('fetch', fetcher);
  const binding = providerStructuredModel.binding(f.scope);
  getDb().prepare("UPDATE model_registry SET capabilities_json='{}' WHERE id=?").run(f.modelId);
  await expect(providerStructuredModel.generate(f.scope, binding, f.input)).rejects.toMatchObject({code: 'MODEL_REVISION_CHANGED'});
  const validBinding = providerStructuredModel.binding(f.scope);
  config.providerOrigins = [];
  await expect(providerStructuredModel.generate(f.scope, validBinding, f.input)).rejects.toMatchObject({code: 'MODEL_EGRESS_DENIED'});
  config.providerOrigins = ['http://127.0.0.1:9999'];
  quotaService.setBudget({tenantId: f.tenantId, modelId: f.modelId, metric: 'calls', limit: 0});
  await expect(providerStructuredModel.generate(f.scope, providerStructuredModel.binding(f.scope), f.input)).rejects.toMatchObject({code: 'QUOTA_EXCEEDED'});
  expect(fetcher).not.toHaveBeenCalled();
});
it('rejects truncation, refusal, missing content and a model change during the response', async () => {
  const f = fixture();
  for (const choice of [{finish_reason: 'length', message: {content: '{"ok":true}'}},
    {finish_reason: 'stop', message: {content: '{"ok":true}', refusal: 'cannot review'}}, {message: {content: null}}]) {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({choices: [choice]})));
    await expect(providerStructuredModel.generate(f.scope, providerStructuredModel.binding(f.scope), f.input)).rejects.toMatchObject({code: 'MODEL_RESPONSE_INVALID'});
  }
  vi.stubGlobal('fetch', vi.fn(async () => {
    getDb().prepare("UPDATE model_registry SET data_policy='local-only' WHERE id=?").run(f.modelId);
    return Response.json({choices: [{message: {content: '{"ok":true}'}}]});
  }));
  await expect(providerStructuredModel.generate(f.scope, providerStructuredModel.binding(f.scope), f.input)).rejects.toMatchObject({code: 'MODEL_REVISION_CHANGED'});
});
it('retains the Codex answer deadline when the HTTP provider has a shorter timeout', async () => {
  const f = fixture();
  config.codexEnabled = true; config.offline = false; config.codexTimeoutMs = 2000; config.providerTimeoutMs = 5;
  getDb().prepare(`UPDATE model_registry SET endpoint='codex://local',data_policy='external_allowed',
    capabilities_json='{"model":"gpt-6-luna","reasoning_effort":"high"}' WHERE id=?`).run(f.modelId);
  const restore = adapterRegistry.override('vectorIndex', 'synthetic-deadline', {search: () => ({results: [
    {id: 'synthetic', type: 'fragment', evidence: {evidenceId: 'synthetic', quote: 'Synthetic timeout fixture.'}},
  ], plan: {locale: 'en-US'}, stages: [], correlationId: 'synthetic'} as any)});
  vi.spyOn(codex, 'generateWithCodex').mockImplementation(async (_messages, options) => new Promise((resolve, reject) => {
    const abort = () => {clearTimeout(timer); reject(new codex.CodexProviderError('CODEX_CANCELLED', 'cancelled'));};
    const timer = setTimeout(() => {options?.signal?.removeEventListener('abort', abort); resolve('{"sentences":[]}');}, 30);
    options?.signal?.addEventListener('abort', abort, {once: true});
    if (options?.signal?.aborted) abort();
  }));
  try {expect((await httpModelAdapter.answer('synthetic', f.scope)).answerStatus).toBe('insufficient');}
  finally {restore();}
});

it('uses an explicitly pinned verifier while a newer answer model is active, and refuses cross-tenant or embedding IDs', async () => {
  const f = fixture(), second = fixture();
  const answerId = id('new_answer');
  getDb().prepare(`INSERT INTO model_registry(id,tenant_id,name,kind,endpoint,capabilities_json,data_policy,health,status,updated_at)
    VALUES(?,?,?,'llm','http://127.0.0.1:9999/v1','{"model":"answer-only"}','local','healthy','active','2099-01-01')`).run(answerId, f.tenantId, answerId);
  expect(providerStructuredModel.binding(f.scope).model_id).toBe(answerId);
  const binding = providerStructuredModel.binding(f.scope, f.modelId);
  vi.stubGlobal('fetch', vi.fn(async (_url, init: RequestInit) => {
    expect(JSON.parse(String(init.body)).model).toBe('review-fixture');
    return Response.json({choices: [{message: {content: '{"ok":true}'}}]});
  }));
  expect(await providerStructuredModel.generate(f.scope, binding, f.input)).toBe('{"ok":true}');
  expect(() => providerStructuredModel.binding(f.scope, second.modelId)).toThrow(/모델을 등록/);
  getDb().prepare("UPDATE model_registry SET kind='embedding' WHERE id=?").run(f.modelId);
  await expect(providerStructuredModel.generate(f.scope, binding, f.input)).rejects.toMatchObject({code: 'MODEL_UNAVAILABLE'});
});

it('uses OpenAI Responses with Luna/high, strict JSON and no storage, and rejects incomplete or refused output', async () => {
  const f = fixture(); config.offline = false; config.providerOrigins = ['https://api.openai.com'];
  getDb().prepare(`UPDATE model_registry SET endpoint='https://api.openai.com/v1',data_policy='external_allowed',
    capabilities_json='{"model":"gpt-6-luna","api":"responses","reasoning_effort":"high"}' WHERE id=?`).run(f.modelId);
  const response = {status: 'completed', output: [{type: 'message', role: 'assistant', status: 'completed', content: [{type: 'output_text', text: '{"ok":true}'}]}]};
  const fetcher = vi.fn(async (url, init: RequestInit) => {
    expect(String(url)).toBe('https://api.openai.com/v1/responses');
    const body = JSON.parse(String(init.body));
    expect(body).toMatchObject({model: 'gpt-6-luna', store: false, reasoning: {effort: 'high'}, input: f.input.messages,
      text: {format: {type: 'json_schema', name: f.input.name, strict: true, schema: f.input.schema}}});
    expect(body.temperature).toBeUndefined(); expect(body.max_output_tokens).toBeGreaterThanOrEqual(16000);
    return Response.json(response);
  });
  vi.stubGlobal('fetch', fetcher);
  const binding = providerStructuredModel.binding(f.scope, f.modelId);
  expect(await providerStructuredModel.generate(f.scope, binding, f.input)).toBe('{"ok":true}');
  for (const invalid of [{...response, status: 'incomplete'}, {...response, output: []},
    {...response, output: [{type: 'message', role: 'assistant', status: 'completed', content: [{type: 'refusal', refusal: 'No'}]}]}]) {
    fetcher.mockImplementationOnce(async () => Response.json(invalid));
    await expect(providerStructuredModel.generate(f.scope, binding, f.input)).rejects.toMatchObject({code: 'MODEL_RESPONSE_INVALID'});
  }
});

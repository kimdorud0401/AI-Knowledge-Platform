import {afterEach, expect, it, vi} from 'vitest';
import request from 'supertest';
import {createApp} from './app.js';
import {AuthorizationService} from './authz.js';
import {config} from './config.js';
import {getDb} from './db.js';
import {getFactVerifierSettings, saveFactVerifierSettings} from './fact-verifier-settings.js';
import {id, nowIso} from './id.js';
import {resolveActiveModelId} from './quota.js';
import type {Principal} from '../shared/types.js';

const app = createApp(), origins = config.providerOrigins;
afterEach(() => {config.providerOrigins = origins; vi.restoreAllMocks(); vi.unstubAllGlobals();});
function fixture() {
  const tenantId = id('verifier_tenant'), modelId = id('independent_model'), answerId = id('answer_model');
  const principal: Principal = {tenantId, principalId: 'owner', displayName: 'Owner', roles: ['knowledge-admin'],
    clearance: 'restricted', collectionIds: [], projectIds: [], locale: 'ko-KR'};
  const scope = AuthorizationService.resolveScope(principal);
  const insert = getDb().prepare(`INSERT INTO model_registry(id,tenant_id,name,kind,endpoint,capabilities_json,data_policy,health,status,updated_at)
    VALUES(?,?,?,'llm','http://127.0.0.1:9999/v1','{"model":"synthetic-review"}','local','healthy','active',?)`);
  insert.run(modelId, tenantId, 'Verification', '2020-01-01'); insert.run(answerId, tenantId, 'Answer', nowIso());
  config.providerOrigins = ['http://127.0.0.1:9999'];
  const headers = {'x-tenant-id': tenantId, 'x-principal-id': principal.principalId, 'x-roles': principal.roles.join(','), 'x-clearance': 'restricted'};
  const input = {revision: 0, mode: 'model', model_id: modelId, reason: '사실 검증 전용 모델을 지정합니다.'};
  return {tenantId, modelId, answerId, principal, scope, headers, input};
}
it('saves a tenant-specific verifier with audit and revision checks without changing the answer selection or calling a provider', async () => {
  const f = fixture(), fetcher = vi.fn(); vi.stubGlobal('fetch', fetcher);
  const before = await request(app).get('/api/v1/fact-verifier/settings').set(f.headers).expect(200);
  expect(before.body).toMatchObject({can_manage: true, settings: {mode: 'follow_answer', revision: 0}});
  const saved = await request(app).patch('/api/v1/fact-verifier/settings').set(f.headers).send(f.input).expect(200);
  expect(saved.body).toMatchObject({readiness: 'ready', effective_model_id: f.modelId, settings: {mode: 'model', revision: 1}});
  expect(resolveActiveModelId(f.tenantId, 'llm')).toBe(f.answerId);
  expect(fetcher).not.toHaveBeenCalled();
  await request(app).patch('/api/v1/fact-verifier/settings').set(f.headers).send(f.input).expect(409);
  const audit = getDb().prepare("SELECT details_json FROM audit_log WHERE tenant_id=? AND action='knowledge.fact_verifier.configure'").get(f.tenantId)!;
  expect(JSON.parse(String(audit.details_json))).toMatchObject({before: {revision: 0}, after: {model_id: f.modelId, revision: 1}, reason: f.input.reason});
  const other = fixture();
  expect(getFactVerifierSettings(other.principal, other.scope).settings.revision).toBe(0);
});
it('denies readers and remote agents, hides administrator-only options, and rejects foreign, disabled or non-language models', async () => {
  const f = fixture(), other = fixture();
  await request(app).patch('/api/v1/fact-verifier/settings').set({...f.headers, 'x-roles': 'employee'}).send(f.input).expect(403);
  const reader = await request(app).get('/api/v1/fact-verifier/settings').set({...f.headers, 'x-roles': 'employee'}).expect(200);
  expect(reader.body.models).toEqual([]); expect(reader.body.can_manage).toBe(false);
  expect(() => saveFactVerifierSettings({...f.principal, agent: {} as any}, f.scope, f.input)).toThrow(/관리자 사용자/);
  for (const modelId of [other.modelId, 'missing']) {
    await request(app).patch('/api/v1/fact-verifier/settings').set(f.headers).send({...f.input, model_id: modelId}).expect(503);
  }
  getDb().prepare("UPDATE model_registry SET status='disabled' WHERE id=?").run(f.modelId);
  expect(() => saveFactVerifierSettings(f.principal, f.scope, f.input)).toThrow(/사용할 수 없/);
  getDb().prepare("UPDATE model_registry SET status='active',kind='embedding' WHERE id=?").run(f.modelId);
  expect(() => saveFactVerifierSettings(f.principal, f.scope, f.input)).toThrow(/사용할 수 없/);
  await request(app).patch('/api/v1/fact-verifier/settings').set(f.headers).send({...f.input, approved: true}).expect(400);
});
it('preserves an unavailable explicit selection and supports a revisioned return to inherited or extractive verification', () => {
  const f = fixture(); saveFactVerifierSettings(f.principal, f.scope, f.input);
  getDb().prepare("UPDATE model_registry SET health='unhealthy' WHERE id=?").run(f.modelId);
  expect(getFactVerifierSettings(f.principal, f.scope)).toMatchObject({readiness: 'unavailable', effective_model_id: null, settings: {model_id: f.modelId}});
  const disabled = saveFactVerifierSettings(f.principal, f.scope, {mode: 'disabled', revision: 1, reason: '의미 검토를 잠시 중지합니다.'});
  expect(disabled).toMatchObject({readiness: 'disabled', settings: {model_id: null, revision: 2}});
  const inherited = saveFactVerifierSettings(f.principal, f.scope, {mode: 'follow_answer', revision: 2, reason: '답변 모델 설정을 따릅니다.'});
  expect(inherited.settings).toMatchObject({mode: 'follow_answer', model_id: null, revision: 3});
});

it('persists only a same-tenant OpenAI fallback, audits its revision and clears it when disabled', () => {
  const f = fixture(), other = fixture();
  const offline = config.offline; config.offline = false; config.providerOrigins.push('https://api.openai.com');
  try {
    for (const fallback of [f.modelId, other.modelId, f.answerId]) {
      expect(() => saveFactVerifierSettings(f.principal, f.scope, {...f.input, fallback_model_id: fallback})).toThrow();
    }
    getDb().prepare(`UPDATE model_registry SET endpoint='https://api.openai.com/v1',data_policy='external_allowed',
      capabilities_json='{"model":"gpt-6-luna","api":"responses","reasoning_effort":"high"}' WHERE id=?`).run(f.answerId);
    expect(saveFactVerifierSettings(f.principal, f.scope, {...f.input, fallback_model_id: f.answerId})).toMatchObject({
      settings: {fallback_model_id: f.answerId, revision: 1}, fallback_readiness: 'ready'});
    getDb().prepare("UPDATE model_registry SET health='unhealthy' WHERE id=?").run(f.modelId);
    expect(getFactVerifierSettings(f.principal, f.scope)).toMatchObject({readiness: 'unavailable', fallback_readiness: 'ready'});
    expect(saveFactVerifierSettings(f.principal, f.scope, {mode: 'disabled', revision: 1, reason: '의미 검증을 중지합니다.'}).settings.fallback_model_id).toBeNull();
  } finally {config.offline = offline;}
});

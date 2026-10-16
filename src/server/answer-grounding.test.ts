import {afterEach, expect, it, vi} from 'vitest';
import {AuthorizationService} from './authz.js';
import {config} from './config.js';
import {getDb} from './db.js';
import {id} from './id.js';
import {ingestDocument} from './ingest.js';
import {saveModelSettings} from './model-settings.js';
import {httpModelAdapter} from './providers.js';
import type {Principal} from '../shared/types.js';

const origins = config.providerOrigins;
afterEach(() => {config.providerOrigins = origins; vi.unstubAllGlobals();});
async function fixture(api = 'chat') {
  const tenantId = id('answer_tenant'), modelId = id('answer_model'), collectionId = id('collection');
  const principal: Principal = {tenantId, principalId: 'owner', displayName: 'Owner', roles: ['knowledge-admin'],
    clearance: 'internal', collectionIds: [collectionId], projectIds: [], locale: 'en'};
  const scope = AuthorizationService.resolveScope(principal);
  const doc = await ingestDocument({tenantId, principalId: 'owner', collectionId, title: 'Retention policy', filename: 'policy.md',
    mimeType: 'text/markdown', securityLabel: 'internal', buffer: Buffer.from('Customer records must be retained for three years. Exceptions require written consent.')});
  config.providerOrigins = ['http://127.0.0.1:9999'];
  getDb().prepare(`INSERT INTO model_registry(id,tenant_id,name,kind,endpoint,capabilities_json,data_policy,health,status,updated_at)
    VALUES(?,?,?,'llm','http://127.0.0.1:9999/v1',?,'local','healthy','active','2026-01-01')`).run(modelId, tenantId, modelId, JSON.stringify({api, model: 'selected-answer'}));
  saveModelSettings(principal, scope, 'llm', {mode: 'model', model_id: modelId, revision: 0, reason: 'Test selected answer provider'}, id('test'));
  return {scope, doc, tenantId};
}
function provider(text: string, verdicts: string[] = ['supported', 'supported'], mutate?: () => void) {
  let reviews = 0;
  const fetcher = vi.fn(async (url: URL, init: RequestInit) => {
    const body = JSON.parse(String(init.body)), responses = String(url).endsWith('/responses');
    const payload = JSON.parse((responses ? body.input : body.messages)[1].content);
    expect(body.model).toBe('selected-answer');
    const result = payload.claims ? {claims: payload.claims.map((claim: any) => ({claim_id: claim.id, verdict: verdicts[reviews] || 'insufficient',
      checks: {entities: true, numbers_dates_units: true, conditions: true, negation: true, time: true, attribution: true},
      support: claim.evidence_ids.map((eid: string) => ({evidence_id: eid, quote: payload.evidence.find((e: any) => e.id === eid).text})), conflicts: []}))}
      : {sentences: [{text, evidenceIds: [payload.evidence[0].id]}]};
    if (payload.claims) {reviews++; expect(payload.documents[0].text).toContain('Exceptions require written consent.'); if (reviews === 2) mutate?.();}
    return Response.json(responses ? {status: 'completed', output: [{type: 'message', status: 'completed', role: 'assistant', content: [{type: 'output_text', text: JSON.stringify(result)}]}]}
      : {choices: [{finish_reason: 'stop', message: {content: JSON.stringify(result)}}]});
  });
  vi.stubGlobal('fetch', fetcher); return fetcher;
}

it.each(['chat', 'responses'])('routes %s answers and two independent reviews through the selected API', async api => {
  const f = await fixture(api), fetcher = provider('Records are retained for three years.');
  const result = await httpModelAdapter.answer('customer records retention', f.scope);
  expect(result.answerStatus).toBe('supported'); expect(result.sentences).toHaveLength(1);
  expect(fetcher).toHaveBeenCalledTimes(3);
  const generated = JSON.parse(String(fetcher.mock.calls[0][1].body));
  expect(JSON.parse((api === 'responses' ? generated.input : generated.messages)[1].content).locale).toBe('en-US');
  expect(fetcher.mock.calls.every(([url]) => String(url).endsWith(api === 'responses' ? '/responses' : '/chat/completions'))).toBe(true);
  const reviewInputs = fetcher.mock.calls.slice(1).map(([, init]) => JSON.parse(String(init.body)));
  expect((api === 'responses' ? reviewInputs[1].input : reviewInputs[1].messages)[0].content).toContain('skeptical reviewer');
});
it('uses the selected answer language for an empty draft and an empty retrieval', async () => {
  const f = await fixture();
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({choices: [{message: {content: '{"sentences":[]}'}}]})));
  expect((await httpModelAdapter.answer('customer records', f.scope)).summary).toBe('The available evidence is insufficient to answer this question.');
  expect((await httpModelAdapter.answer('customer records', f.scope, {locale:'ko-KR'})).summary).toBe('현재 근거만으로 답변할 수 없습니다.');
  expect((await httpModelAdapter.answer('zznonexistentxyz', f.scope)).summary).toBe('No accessible evidence was found to support this question.');
});
it.each(['chat', 'responses'])('rejects null %s provider responses with a controlled error', async api => {
  const f = await fixture(api); vi.stubGlobal('fetch', vi.fn(async () => Response.json(null)));
  await expect(httpModelAdapter.answer('customer records retention', f.scope)).rejects.toMatchObject({code: 'MODEL_RESPONSE_INVALID'});
});
it.each(['Records must be retained for ninety-nine years.', 'Customer records must never be retained.', 'No consent is required for exceptions.'])('withholds an unsupported sentence despite a valid quote: %s', async text => {
  const f = await fixture(); provider(text, ['contradicted']);
  const result = await httpModelAdapter.answer('customer records retention', f.scope);
  expect(result.answerStatus).toBe('insufficient'); expect(result.sentences).toEqual([]); expect(result.summary).not.toContain(text);
  expect(result.related.length).toBeGreaterThan(0);
  expect(result.plan.retrievalWarnings).toContain('ANSWER_VERIFICATION_FAILED');
});
it('requires the challenge round and rejects access changes during verification', async () => {
  const f = await fixture(); provider('Records are retained for three years.', ['supported', 'insufficient']);
  expect((await httpModelAdapter.answer('customer records', f.scope)).answerStatus).toBe('insufficient');
  provider('Records are retained for three years.', ['supported', 'supported'], () => {
    getDb().prepare("UPDATE documents SET security_label='restricted' WHERE id=?").run(f.doc.documentId);
  });
  const result = await httpModelAdapter.answer('customer records', f.scope);
  expect(result.answerStatus).toBe('insufficient'); expect(result.evidence).toEqual([]); expect(result.related).toEqual([]);
});
it('does not bypass disabled or malformed verification', async () => {
  const f = await fixture(); provider('Records are retained for three years.', ['invented']);
  expect((await httpModelAdapter.answer('customer records', f.scope)).answerStatus).toBe('insufficient');
  getDb().prepare("INSERT INTO fact_verifier_settings(tenant_id,mode,revision,updated_by,updated_at) VALUES(?,'disabled',1,'owner','2026-01-01')").run(f.tenantId);
  const fetcher = provider('Records are retained for three years.');
  expect((await httpModelAdapter.answer('customer records', f.scope)).answerStatus).toBe('insufficient'); expect(fetcher).toHaveBeenCalledTimes(1);
});
it('allows one repair only after the revised answer independently passes both reviews', async () => {
  const f = await fixture(), fetcher = provider('Records are retained for three years.', ['insufficient','supported','supported']);
  const result = await httpModelAdapter.answer('customer records', f.scope);
  expect(result.answerStatus).toBe('supported'); expect(fetcher).toHaveBeenCalledTimes(5);
  const secondDraft = JSON.parse(JSON.parse(String(fetcher.mock.calls[2][1].body)).messages[1].content);
  expect(secondDraft.revision_instruction).toContain('complete verbatim source clauses');
  expect(getDb().prepare("SELECT sum(calls) n FROM usage_events WHERE tenant_id=? AND tool_name='knowledge.answer_repair'").get(f.tenantId)?.n).toBe(1);
});

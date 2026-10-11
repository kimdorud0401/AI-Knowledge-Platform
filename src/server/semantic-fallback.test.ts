import {afterEach, expect, it, vi} from 'vitest';
import {adapterRegistry, builtinModelAdapter, type StructuredModelRequest} from './adapters.js';
import {AuthorizationService} from './authz.js';
import {getDb} from './db.js';
import {id, nowIso} from './id.js';
import {verifySemantics, recheckSemanticVerification, type SemanticContext} from './semantic-fact-verifier.js';
import type {FactVerification, ProposedClaim} from './fact-verifier.js';

const restores: Array<() => void> = [];
afterEach(() => {while (restores.length) restores.pop()!();});
function answer(input: StructuredModelRequest, verdict = 'supported') {
  const payload = JSON.parse(input.messages[1].content);
  return JSON.stringify({claims: payload.claims.map((claim: any) => ({claim_id: claim.id, verdict,
    checks: {entities: true, numbers_dates_units: true, conditions: true, negation: true, time: true, attribution: true},
    support: [{evidence_id: 'evidence', quote: 'Maintenance occurs every seven days.'}], conflicts: []}))});
}
function fixture() {
  const tenantId = id('fallback'), primary = id('codex'), fallback = id('openai');
  const scope = AuthorizationService.resolveScope({tenantId, principalId: 'reviewer', displayName: 'Reviewer', roles: ['knowledge-admin'],
    collectionIds: [], projectIds: [], clearance: 'restricted', locale: 'en'});
  const db = getDb();
  const insert = db.prepare(`INSERT INTO model_registry(id,tenant_id,name,kind,endpoint,capabilities_json,data_policy,health,status,updated_at)
    VALUES(?,?,?,'llm',?,?,'external_allowed','healthy','active',?)`);
  insert.run(primary, tenantId, primary, 'codex://local', '{"model":"gpt-6-luna","reasoning_effort":"high"}', nowIso());
  insert.run(fallback, tenantId, fallback, 'https://api.openai.com/v1', '{"model":"gpt-6-luna","api":"responses","reasoning_effort":"high"}', nowIso());
  db.prepare(`INSERT INTO fact_verifier_settings(tenant_id,mode,model_id,fallback_model_id,revision,updated_by,updated_at)
    VALUES(?,'model',?,?,1,'reviewer',?)`).run(tenantId, primary, fallback, nowIso());
  const primaryCall = vi.fn(async (input: StructuredModelRequest) => answer(input));
  const fallbackCall = vi.fn(async (input: StructuredModelRequest) => answer(input));
  for (const [name, call] of [['codex', primaryCall], ['http', fallbackCall]] as const) {
    restores.push(adapterRegistry.override('model', name, {...builtinModelAdapter, structured: {
      binding: (_scope, modelId) => ({model_id: modelId!, revision: 'v1'}),
      generate: (_scope, _binding, input) => call(input),
    }}));
  }
  const quote = 'Maintenance occurs every seven days.';
  const claims: ProposedClaim[] = [{id: 'interval', text: 'Maintenance occurs weekly.',
    evidence: [{evidence_id: 'evidence', quote, document_version: 1, content_hash: 'hash'}]}];
  const baseline = {passed: false, as_of: nowIso(), conflict_scan_complete: true,
    claims: [{id: 'interval', supported: false, reasons: ['SEMANTIC_REVIEW_REQUIRED']}]} as FactVerification;
  const context = {fingerprint: 'source-v1', documents: [{id: 'source', title: 'Schedule', version: 1, text: quote}],
    evidence: [{id: 'evidence', document_id: 'source', text: quote, published_at: null, valid_from: null, valid_to: null, source: {}}], corpus: []} as SemanticContext;
  const run = () => verifySemantics(scope, claims, baseline, () => context);
  return {db, tenantId, primary, fallback, scope, primaryCall, fallbackCall, claims, baseline, context, run};
}
it('uses Codex for both passes and does not contact the fallback when successful', async () => {
  const f = fixture(), result = await f.run();
  expect(result.passed).toBe(true); expect(result.semantic?.model.model_id).toBe(f.primary);
  expect(f.primaryCall).toHaveBeenCalledTimes(2); expect(f.fallbackCall).not.toHaveBeenCalled();
});
it('restarts both passes after a challenge connection failure and binds the fallback receipt at commit', async () => {
  const f = fixture();
  f.primaryCall.mockImplementationOnce(async input => answer(input)).mockRejectedValueOnce({code: 'CODEX_TIMEOUT'});
  const result = await f.run();
  expect(result).toMatchObject({passed: true, semantic: {adapter: 'http', model: {model_id: f.fallback},
    fallback: {from_model_id: f.primary, reason: 'CODEX_TIMEOUT'}}});
  expect(f.fallbackCall).toHaveBeenCalledTimes(2); expect(result.semantic?.rounds.map(r => r.kind)).toEqual(['entailment', 'challenge']);
  expect(recheckSemanticVerification(f.scope, f.baseline, result, () => f.context).passed).toBe(true);
  f.db.prepare('UPDATE fact_verifier_settings SET revision=revision+1 WHERE tenant_id=?').run(f.tenantId);
  expect(recheckSemanticVerification(f.scope, f.baseline, result, () => f.context).passed).toBe(false);
});
it.each(['contradicted', 'insufficient'])('never falls back to overturn a %s judgment', async verdict => {
  const f = fixture(); f.primaryCall.mockImplementation(async input => answer(input, verdict));
  expect((await f.run()).passed).toBe(false); expect(f.fallbackCall).not.toHaveBeenCalled();
});
it.each(['TASK_CANCELLED', 'QUOTA_EXCEEDED', 'MODEL_EGRESS_DENIED', 'MODEL_REVISION_CHANGED', 'CODEX_TOOL_DENIED'])('never bypasses %s with the fallback', async code => {
  const f = fixture(); f.primaryCall.mockRejectedValue({code});
  expect((await f.run()).passed).toBe(false); expect(f.fallbackCall).not.toHaveBeenCalled();
});
it('uses the configured fallback when the primary is unavailable before verification', async () => {
  const f = fixture(); f.db.prepare("UPDATE model_registry SET health='unhealthy' WHERE id=?").run(f.primary);
  expect((await f.run()).passed).toBe(true); expect(f.primaryCall).not.toHaveBeenCalled(); expect(f.fallbackCall).toHaveBeenCalledTimes(2);
});
it('holds if source context changes during primary failure', async () => {
  const f = fixture(); f.primaryCall.mockImplementation(async () => {f.context.fingerprint = 'changed'; throw {code: 'CODEX_TIMEOUT'};});
  const result = await f.run(); expect(result.passed).toBe(false); expect(f.fallbackCall).not.toHaveBeenCalled();
});
it('holds after both providers fail and never accepts malformed model JSON', async () => {
  const f = fixture(); f.primaryCall.mockRejectedValue({code: 'CODEX_REQUEST_FAILED'}); f.fallbackCall.mockRejectedValue({code: 'MODEL_HTTP_ERROR'});
  expect((await f.run()).passed).toBe(false);
  f.fallbackCall.mockClear(); f.primaryCall.mockResolvedValue('{');
  expect((await f.run()).passed).toBe(false); expect(f.fallbackCall).not.toHaveBeenCalled();
});
it('rejects fallback attestation after the primary route changes', async () => {
  const f = fixture(); f.primaryCall.mockRejectedValue({code: 'CODEX_TIMEOUT'});
  const result = await f.run(); expect(result.passed).toBe(true);
  f.db.prepare("UPDATE model_registry SET status='disabled' WHERE id=?").run(f.primary);
  expect(recheckSemanticVerification(f.scope, f.baseline, result, () => f.context).passed).toBe(false);
});

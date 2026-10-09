import {afterAll, afterEach, beforeAll, describe, expect, it, vi} from 'vitest';
import request from 'supertest';
import {adapterRegistry, builtinModelAdapter, type StructuredModelAdapter, type StructuredModelRequest} from './adapters.js';
import {createApp} from './app.js';
import {createAgentConnection} from './agent-auth.js';
import {AuthorizationService} from './authz.js';
import {config} from './config.js';
import {getDb} from './db.js';
import {factVerifier, parseProposedClaims, recheckFactVerification, verifyProposedClaims} from './fact-verifier.js';
import {id, nowIso} from './id.js';
import {ingestDocument} from './ingest.js';
import {rollbackKnowledgeChange, submitKnowledgeChange} from './knowledge-changes.js';
import {getSourceProvenance, reviewSourceProvenance} from './source-provenance.js';
import type {Principal} from '../shared/types.js';

const app = createApp(), previousMode = config.authMode;
beforeAll(() => {config.authMode = 'local';});
afterAll(() => {config.authMode = previousMode;});
const restores: Array<() => void> = [];
afterEach(() => {while (restores.length) restores.pop()!(); vi.restoreAllMocks(); vi.useRealTimers();});

async function fixture(content = '정기 점검 간격은 7일이다.') {
  const userId = id('semantic_owner');
  const principal: Principal = {tenantId: 'acme', principalId: userId, displayName: '검수자', roles: ['employee', 'knowledge-curator'],
    collectionIds: [id('semantic_collection')], projectIds: [], clearance: 'internal', locale: 'ko-KR'};
  const scope = AuthorizationService.resolveScope(principal), db = getDb();
  db.prepare(`INSERT INTO local_users(id,tenant_id,username,email,display_name,password_hash,roles_json,collection_ids_json,project_ids_json,clearance,status,created_at,updated_at)
    VALUES(?,'acme',?,?,'검수자','test-only',?,?,'[]','internal','active',?,?)`)
    .run(userId, userId, `${userId}@example.test`, JSON.stringify(principal.roles), JSON.stringify(principal.collectionIds), nowIso(), nowIso());
  const input = {tenantId: 'acme', principalId: userId, actingPrincipal: principal, accessScope: scope, collectionId: principal.collectionIds[0],
    title: '작업 지침', filename: 'source.md', mimeType: 'text/markdown', securityLabel: 'internal' as const};
  const upload = (text: string, title = input.title) => ingestDocument({...input, title, buffer: Buffer.from(`# ${title}\n\n${text}\n\n기록 식별자 ${userId}.`)});
  const source = await upload(content);
  const evidence = db.prepare('SELECT e.id,f.content FROM evidence e JOIN fragments f ON f.id=e.fragment_id WHERE e.document_id=? ORDER BY f.ordinal').get(source.documentId)!;
  const anchor = {evidence_id: String(evidence.id), document_version: 1, content_hash: source.contentHash, quote: String(evidence.content)};
  const claims = parseProposedClaims([{id: 'interval', text: '정기 점검은 7일 간격으로 실시한다.', evidence: [anchor]}]);
  const review = (extra = {}) => reviewSourceProvenance(principal, scope, source.documentId, {revision: getSourceProvenance(scope, source.documentId)!.revision,
    reason: '발행 원문과 수집한 내용을 대조했습니다.', content_origin: 'human', trust_level: 'verified', source_class: 'primary', ...extra});
  review();
  const proposal = (extra = {}) => ({target_type: 'wiki', claims, request_key: id('semantic_request'), ...extra});
  return {principal, scope, source, anchor, claims, proposal, review, upload};
}
function supported(input: StructuredModelRequest) {
  const payload = JSON.parse(input.messages[1].content);
  return {claims: payload.claims.map((claim: any) => ({claim_id: claim.id, verdict: 'supported',
    checks: {entities: true, numbers_dates_units: true, conditions: true, negation: true, time: true, attribution: true},
    support: claim.evidence_ids.map((evidenceId: string) => ({evidence_id: evidenceId, quote: payload.evidence.find((item: any) => item.id === evidenceId).text})), conflicts: []}))};
}
function model(respond: (input: StructuredModelRequest, call: number) => unknown | Promise<unknown> = supported) {
  let revision = 'v1';
  const requests: StructuredModelRequest[] = [];
  const structured: StructuredModelAdapter = {binding: () => ({model_id: 'test-reviewer', revision}),
    generate: vi.fn(async (_scope, _binding, input) => {requests.push(input); return JSON.stringify(await respond(input, requests.length));})};
  restores.push(adapterRegistry.override('model', 'semantic-test', {...builtinModelAdapter, structured}));
  return {requests, structured, changeRevision: () => {revision = 'v2';}};
}

describe('source-grounded semantic publication', () => {
  it('automatically applies paraphrased Wiki, FAQ and source changes with two reviews, idempotence and rollback', async () => {
    const f = await fixture(), reviewer = model();
    expect(verifyProposedClaims(f.scope, f.claims).claims[0].reasons).toEqual(['SEMANTIC_REVIEW_REQUIRED']);
    for (const target_type of ['wiki', 'faq', 'source']) {
      const proposal = f.proposal({target_type, ...(target_type === 'source' ? {collection_id: f.principal.collectionIds[0]} : {})});
      const changed = await submitKnowledgeChange(f.principal, f.scope, proposal);
      expect(changed.status).toBe('applied');
      expect(changed.verification).toMatchObject({passed: true, method: 'source_grounded_semantic_review', rule_version: 'fact-gate@2.0.0',
        semantic: {model: {model_id: 'test-reviewer', revision: 'v1'}, batches: 1}});
      expect(changed.verification.semantic.rounds.map((round: any) => round.kind)).toEqual(['entailment', 'challenge']);
      expect(JSON.stringify(changed.verification)).not.toContain('source_context');
      const count = reviewer.requests.length;
      expect((await submitKnowledgeChange(f.principal, f.scope, proposal)).id).toBe(changed.id);
      expect(reviewer.requests).toHaveLength(count);
      expect((await rollbackKnowledgeChange(f.principal, f.scope, changed.id)).status).toBe('rolled_back');
    }
  });

  it('uses the same verification on remote MCP and REST and keeps the model out of Agent authority', async () => {
    const f = await fixture(); model();
    const remote = createAgentConnection(f.principal, {name: '범용 원격 Agent', scopes: ['knowledge:read', 'knowledge:propose']});
    const response = await request(app).post('/mcp').set('Authorization', `Bearer ${remote.access_token}`).send({jsonrpc: '2.0', id: 'semantic', method: 'tools/call',
      params: {name: 'knowledge.propose_change', arguments: f.proposal()}}).expect(200);
    expect(response.body.error).toBeUndefined(); expect(response.body.result.isError).not.toBe(true);
    const changed = response.body.result.structuredContent.data;
    expect(changed.status).toBe('applied');
    const read = await request(app).get(`/api/v1/knowledge-changes/${changed.id}`).set('Authorization', `Bearer ${remote.access_token}`).expect(200);
    expect(read.body.verification.semantic).toEqual(changed.verification.semantic);
  });

  it('requires both reviews and preserves their different roles without sharing judgments', async () => {
    const f = await fixture('관리자 승인이 있는 경우 정기 점검 간격은 7일이다.');
    const reviewer = model((input, call) => {
      const response = supported(input);
      if (call === 2) {response.claims[0].verdict = 'insufficient'; response.claims[0].checks.conditions = false;}
      return response;
    });
    const result = await submitKnowledgeChange(f.principal, f.scope, f.proposal());
    expect(result.status).toBe('held'); expect(result.verification.claims[0].reasons).toContain('SEMANTIC_DIMENSION_MISMATCH');
    expect(reviewer.requests).toHaveLength(2);
    expect(reviewer.requests[0].messages[1]).toEqual(reviewer.requests[1].messages[1]);
    expect(reviewer.requests[0].messages[0]).not.toEqual(reviewer.requests[1].messages[0]);
  });

  it('does not ask a model to override invalid quantities, negation, source review, circular evidence or incomplete quotes', async () => {
    const f = await fixture(), reviewer = model();
    for (const edit of [
      (claims: typeof f.claims) => {claims[0].text = '정기 점검은 70일 간격으로 실시한다.';},
      (claims: typeof f.claims) => {claims[0].text = '정기 점검은 7일 간격으로 실시하지 않는다.';},
      (claims: typeof f.claims) => {claims[0].evidence[0].content_hash = '0'.repeat(64);},
      (claims: typeof f.claims) => {claims[0].evidence[0].quote = '정기 점검 간격은 7일이다.';},
    ]) {
      const claims = structuredClone(f.claims); edit(claims);
      expect((await factVerifier.verify(f.scope, claims)).passed).toBe(false);
    }
    f.review({trust_level: 'unreviewed'});
    expect((await factVerifier.verify(f.scope, f.claims)).passed).toBe(false);
    f.review({content_origin: 'ai_generated'});
    expect((await factVerifier.verify(f.scope, f.claims)).passed).toBe(false);
    expect(reviewer.requests).toHaveLength(0);
  });

  it('rejects malformed verdicts, invented quotes, forged evidence IDs and missing claim coverage', async () => {
    const f = await fixture();
    for (const edit of [
      (response: any) => {response.claims = [];},
      (response: any) => {response.claims.push(response.claims[0]);},
      (response: any) => {response.claims[0].claim_id = 'different';},
      (response: any) => {response.claims[0].support[0].quote = 'invented exact quotation';},
      (response: any) => {response.claims[0].support[0].evidence_id = 'forged';},
      (response: any) => {response.claims[0].support = [];},
      (response: any) => {response.claims[0].conflicts = ['forged'];},
      (response: any) => {delete response.claims[0].checks.conditions;},
      (response: any) => {response.claims[0].approved = true;},
    ]) {
      model(input => {const response = supported(input); edit(response); return response;});
      const result = await factVerifier.verify(f.scope, f.claims);
      expect(result.passed).toBe(false); expect(result.claims[0].reasons).toContain('SEMANTIC_VERIFIER_UNAVAILABLE');
      restores.pop()!();
    }
  });

  it('includes accessible current sources in conflict review and holds semantically conflicting wording', async () => {
    const f = await fixture();
    const conflicting = await f.upload('정기 점검은 매달 한 번 시행한다.', '동시 적용 지침');
    const reviewer = model(input => {
      const payload = JSON.parse(input.messages[1].content), response = supported(input);
      const conflict = payload.corpus.find((item: any) => item.document_id === conflicting.documentId);
      expect(conflict.text).toContain('매달 한 번');
      response.claims[0].conflicts = [conflict.id]; return response;
    });
    const result = await submitKnowledgeChange(f.principal, f.scope, f.proposal());
    expect(result.status).toBe('held'); expect(result.verification.claims[0].reasons).toContain('SEMANTIC_SOURCE_CONFLICT');
    expect(reviewer.requests).toHaveLength(1);
  });

  it('does not send inaccessible documents or generated sources to the model', async () => {
    const f = await fixture();
    const hidden = await f.upload('접근 제한 자료 내용이다.', '제한 자료');
    const generated = await f.upload('AI가 다시 쓴 자료 내용이다.', '파생 자료');
    getDb().prepare('UPDATE documents SET collection_id=? WHERE id=?').run(id('private_collection'), hidden.documentId);
    getDb().prepare("UPDATE source_provenance SET content_origin='ai_generated' WHERE version_id=?").run(generated.versionId);
    const reviewer = model();
    expect((await factVerifier.verify(f.scope, f.claims)).passed).toBe(true);
    for (const input of reviewer.requests) {
      expect(input.messages[1].content).not.toContain('접근 제한 자료 내용');
      expect(input.messages[1].content).not.toContain('AI가 다시 쓴 자료 내용');
    }
  });

  it('scans later corpus batches and never publishes after a conflict in the final batch', async () => {
    const f = await fixture();
    for (let index = 0; index < 5; index++) await f.upload('여러 주제의 별도 기록이다. '.repeat(1700), `비교 문서 ${index}`);
    const last = getDb().prepare(`SELECT e.id FROM evidence e JOIN documents d ON d.id=e.document_id
      WHERE d.collection_id=? AND d.id<>? ORDER BY e.id DESC LIMIT 1`).get(f.principal.collectionIds[0], f.source.documentId)!;
    const reviewer = model(input => {
      const payload = JSON.parse(input.messages[1].content), response = supported(input);
      if (payload.corpus.some((passage: any) => passage.id === last.id)) response.claims[0].conflicts = [last.id];
      return response;
    });
    const result = await factVerifier.verify(f.scope, f.claims);
    expect(result.passed).toBe(false); expect(result.semantic!.batches).toBeGreaterThan(1);
    expect(result.claims[0].reasons).toContain('SEMANTIC_SOURCE_CONFLICT');
    expect(reviewer.requests.length).toBeGreaterThan(2);
    expect(reviewer.requests.at(-1)!.messages[1].content).toContain(last.id);
  });

  it('never marks another claim fully supported when a paired claim stops review early', async () => {
    const f = await fixture('정기 점검 간격은 7일이다.\n\n자료 보관은 운영팀이 담당한다.');
    const claims = [...f.claims, {id: 'department', text: '감사팀은 자료를 보관한다.', evidence: [f.anchor]}];
    model(input => {const response = supported(input); response.claims[1].verdict = 'contradicted'; return response;});
    const result = await factVerifier.verify(f.scope, claims);
    expect(result.passed).toBe(false); expect(result.claims[0]).toMatchObject({supported: false, reasons: ['SEMANTIC_REVIEW_INCOMPLETE']});
  });

  it('never sends a restricted sibling fragment in full document context', async () => {
    const f = await fixture('정기 점검 간격은 7일이다.\n\n## 내부 보안 기록\n\n' + '비밀 구간 기록이다. '.repeat(300)), reviewer = model();
    expect(f.source.fragmentCount).toBeGreaterThan(1);
    const hidden = getDb().prepare('SELECT id FROM fragments WHERE version_id=? ORDER BY ordinal DESC LIMIT 1').get(f.source.versionId)!;
    getDb().prepare("UPDATE fragments SET security_label='restricted' WHERE id=?").run(hidden.id);
    const result = await factVerifier.verify(f.scope, f.claims);
    expect(result.passed).toBe(false); expect(result.claims[0].reasons).toContain('SEMANTIC_SOURCE_CONTEXT_INCOMPLETE');
    expect(reviewer.requests).toHaveLength(0);
  });

  it('invalidates verdicts when corpus, source validity, model binding or actor changes between review passes', async () => {
    for (const change of ['corpus', 'validity', 'model', 'actor']) {
      const f = await fixture();
      const reviewer = model(async (input, call) => {
        if (call === 1) {
          if (change === 'corpus') await f.upload('점검 주기는 매달이다.', '새 지침');
          if (change === 'validity') getDb().prepare("UPDATE source_provenance SET valid_to='2000-01-01T00:00:00.000Z' WHERE version_id=?").run(f.source.versionId);
          if (change === 'model') reviewer.changeRevision();
          if (change === 'actor') getDb().prepare("UPDATE local_users SET status='disabled' WHERE id=?").run(f.principal.principalId);
        }
        return supported(input);
      });
      const result = await submitKnowledgeChange(f.principal, f.scope, f.proposal());
      expect(result.status, change).toBe('held'); expect(reviewer.requests, change).toHaveLength(1);
      restores.pop()!();
    }
  });

  it('rechecks current validity at commit and never accepts serialized or edited attestations', async () => {
    const f = await fixture(); model();
    const result = await factVerifier.verify(f.scope, f.claims);
    expect(result.passed).toBe(true);
    expect(recheckFactVerification(f.scope, f.claims, result).passed).toBe(true);
    expect(recheckFactVerification(f.scope, f.claims, structuredClone(result)).claims[0].reasons).toContain('SEMANTIC_ATTESTATION_INVALID');
    const changed = structuredClone(f.claims); changed[0].text = '정기 점검은 7일마다 야간에 실시한다.';
    expect(recheckFactVerification(f.scope, changed, result).passed).toBe(false);
    getDb().prepare("UPDATE source_provenance SET valid_to='2000-01-01T00:00:00.000Z' WHERE version_id=?").run(f.source.versionId);
    expect(recheckFactVerification(f.scope, f.claims, result).claims[0].reasons).toContain('SOURCE_TIME_MISMATCH');
  });

  it('holds a new contradiction introduced after model review but before the write transaction', async () => {
    const f = await fixture(); model(); const verify = factVerifier.verify;
    vi.spyOn(factVerifier, 'verify').mockImplementationOnce(async (...args) => {
      const result = await verify(...args);
      expect(result.passed).toBe(true);
      await f.upload('정기 점검은 매달 시행한다.', '추가 지침');
      return result;
    });
    const result = await submitKnowledgeChange(f.principal, f.scope, f.proposal());
    expect(result.status).toBe('held'); expect(result.verification.claims[0].reasons).toContain('SEMANTIC_CONTEXT_CHANGED');
  });

  it('holds oversized full context instead of silently truncating it', async () => {
    const f = await fixture(), reviewer = model();
    getDb().prepare('UPDATE document_versions SET normalized_content=normalized_content || ? WHERE id=?').run('\n별도 기록'.repeat(20000), f.source.versionId);
    const result = await factVerifier.verify(f.scope, f.claims);
    expect(result.passed).toBe(false); expect(result.claims[0].reasons).toContain('SEMANTIC_SCAN_BUDGET_EXCEEDED');
    expect(reviewer.requests).toHaveLength(0);
  });
});

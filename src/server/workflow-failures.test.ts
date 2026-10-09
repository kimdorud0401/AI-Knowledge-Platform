import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from './app.js';
import { createAgentConnection } from './agent-auth.js';
import { config } from './config.js';
import { closeDb, getDb } from './db.js';
import { id, nowIso } from './id.js';
import { createLocalSession, getActiveLocalAccount } from './local-auth.js';
import { recoverInterruptedWork } from './recovery.js';
import { recoverRemoteWorkflows, validateWorkflowDefinition } from './workflows.js';
import { submitWorkflowFailureDecision } from './workflow-failures.js';
import { ingestDocument } from './ingest.js';

type Row = Record<string, any>;
const app = createApp(), origin = 'https://workflow-failures.example';
const previous = { authMode: config.authMode, publicOrigin: config.publicOrigin, mcpAllowedOrigins: config.mcpAllowedOrigins };
beforeAll(() => Object.assign(config, { authMode: 'local', publicOrigin: origin, mcpAllowedOrigins: [origin] }));
afterAll(() => Object.assign(config, previous));
async function fixture() {
  const userId = id('failure_owner');
  getDb().prepare(`INSERT INTO local_users(id,tenant_id,username,email,display_name,password_hash,roles_json,collection_ids_json,project_ids_json,
    clearance,status,created_at,updated_at) VALUES (?,'acme',?,?,'실패 처리 요청자','test-only','["employee","knowledge-curator"]','["col_product"]','[]','internal','active',?,?)`)
    .run(userId, userId, `${userId}@example.test`, nowIso(), nowIso());
  const principal = getActiveLocalAccount('acme', userId)!, cookie = `paikp_session=${createLocalSession(userId).token}`;
  const credentials = createAgentConnection(principal, { name: '실패 처리 실행기', scopes: ['knowledge:read', 'tasks:execute'] });
  const executor = (await request(app).post('/api/v1/agent-executors').set('Cookie', cookie).set('Origin', origin)
    .send({ connection_id: credentials.connection_id, profile: 'general', modes: ['analysis'] }).expect(201)).body;
  return { userId, principal, cookie, credentials, executor };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
const remote = (extra: Row = {}) => ({ id: 'research', type: 'agent', runtime: 'remote', profile: 'general', mode: 'analysis', objective: '근거 조사', ...extra });
const wait = { id: 'after', type: 'wait', until: { duration_seconds: 0 } };
const definition = (steps: Row[] = [remote()], extra: Row = {}) => ({ workflow_id: id('wf'), version: '1.0.0', title: '실패 처리 업무', runtime: 'durable', steps, ...extra });
const post = (f: Fixture, path: string) => request(app).post(path).set('Cookie', f.cookie).set('Origin', origin);
async function start(f: Fixture, steps: Row[] = [remote({ on_failure: 'escalate' }), wait], extra: Row = {}) {
  const wf = (await post(f, '/api/v1/workflows').send(definition(steps, extra)).expect(201)).body;
  return (await post(f, `/api/v1/workflows/${wf.id}/execute`).send({ request_key: id('failure_run') }).expect(201)).body;
}
const read = async (f: Fixture, run: Row) => (await request(app).get(`/api/v1/workflow-runs/${run.id}`).set('Cookie', f.cookie).expect(200)).body;
const worker = (f: Fixture, action: string, body: Row) => request(app).post(`/api/v1/agent-executors/${f.executor.id}/${action}`)
  .set('Authorization', `Bearer ${f.credentials.access_token}`).send(body);
async function failTask(f: Fixture, result: Row = {}) {
  const key = crypto.randomUUID(), job = (await worker(f, 'claim', { claim_key: key }).expect(200)).body.task;
  expect(job).not.toBeNull();
  const completed = await worker(f, 'complete', { task_id: job.task_id, claim_key: key, result: { outcome: 'failed', summary: '필요한 자료를 찾을 수 없음', artifacts: [], ...result } });
  expect(completed.status, JSON.stringify(completed.body)).toBe(200);
  recoverRemoteWorkflows(); return job;
}
const decision = (failure: Row, extra: Row = {}) => ({ request_key: id('decision'), failure_id: failure.failure_id, action: 'continue', reason: '보조 조사이므로 실패를 기록하고 다음 단계 진행', ...extra });
const decide = (f: Fixture, run: Row, body: Row, step = 'research') => post(f, `/api/v1/workflow-runs/${run.id}/steps/${step}/failure-decision`).send(body);
const tasks = (run: Row) => getDb().prepare('SELECT * FROM tasks WHERE run_id=?').all(run.id) as Row[];
const receipts = (run: Row) => getDb().prepare('SELECT * FROM workflow_failure_decisions WHERE run_id=?').all(run.id);

describe('durable workflow failure policies', () => {
  it('exhausts retries before continuing, retains the failed report and actually executes the dependent step', async () => {
    const f = await fixture(), run = await start(f, [remote({ on_failure: 'continue', retry: { max_attempts: 2, backoff_seconds: 0, retryable_errors: ['AGENT_REPORTED_FAILURE'] } }), wait]);
    await failTask(f);
    expect((await read(f, run)).step_state[0].status).toBe('waiting_retry');
    recoverRemoteWorkflows(); await failTask(f); recoverRemoteWorkflows();
    const final = await read(f, run);
    expect(final.status).toBe('completed'); expect(tasks(run)).toHaveLength(2);
    expect(final.step_state[0]).toMatchObject({ status: 'failed', failure_tolerated: true, failure_handling: 'continue', attempt: 2 });
    expect(final.step_state[0].attempt_history).toHaveLength(2);
    expect(final.outputs.research).toMatchObject({ status: 'failed', code: 'AGENT_REPORTED_FAILURE', report: { summary: '필요한 자료를 찾을 수 없음', data: { kind: 'remote_agent_result' } } });
    expect(final.step_state[1].status).toBe('completed');
    expect(final.verification.expected_outcome_checks).toContainEqual({ step_id: 'research', assertion: 'failure_continued_by_policy', passed: true });
    expect(final.verification.policy_check.value.knowledge_verified).toBe(false);
  });

  it('holds one durable failure across restart and accepts exactly one owner decision without replaying the task', async () => {
    const f = await fixture(), run = await start(f); await failTask(f);
    const waiting = await read(f, run), failure = waiting.pending_failures[0], body = decision(failure);
    expect(waiting.status).toBe('running'); expect(waiting.step_state[1].status).toBe('pending');
    closeDb(); recoverInterruptedWork(); recoverRemoteWorkflows(); recoverRemoteWorkflows();
    expect((await read(f, run)).pending_failures[0].failure_id).toBe(failure.failure_id);
    const first = (await decide(f, run, body).expect(200)).body;
    expect((await decide(f, run, body).expect(200)).body).toEqual(first);
    await decide(f, run, { ...body, action: 'stop' }).expect(409);
    await decide(f, run, { ...body, request_key: id('another') }).expect(409);
    closeDb(); recoverInterruptedWork(); recoverRemoteWorkflows();
    const final = await read(f, run);
    expect(final.status).toBe('completed'); expect(final.pending_failures).toEqual([]);
    expect(final.step_state[0]).toMatchObject({ status: 'failed', failure_tolerated: true, failure_decision: { decided_by: f.userId, action: 'continue', reason: body.reason } });
    expect(receipts(run)).toHaveLength(1); expect(tasks(run)).toHaveLength(1);
    expect((await decide(f, run, body).expect(200)).body).toEqual(first);
  });

  it('inherits the root escalation policy and honors an explicit step failure override', async () => {
    for (const override of [undefined, 'fail']) {
      const f = await fixture(), run = await start(f, [remote({ on_failure: override }), wait], { on_failure: 'escalate' });
      await failTask(f); const result = await read(f, run);
      expect(result.status).toBe(override ? 'failed' : 'running');
      expect(result.pending_failures).toHaveLength(override ? 0 : 1);
    }
  });

  it('keeps a map slot while waiting and continues failed items without consuming the map failure threshold', async () => {
    const f = await fixture(), run = await start(f, [{ id: 'batch', type: 'map', items: [0, 1], max_concurrency: 1, failure_threshold: 0, step: remote({ on_failure: 'escalate' }) }, wait]);
    await failTask(f); let waiting = await read(f, run);
    expect(tasks(run)).toHaveLength(1); expect(waiting.step_state[0].map_progress.active).toBe(1);
    await decide(f, run, decision(waiting.pending_failures[0]), waiting.pending_failures[0].step_id).expect(200);
    recoverRemoteWorkflows(); expect(tasks(run)).toHaveLength(2);
    await failTask(f); waiting = await read(f, run);
    await decide(f, run, decision(waiting.pending_failures[0]), waiting.pending_failures[0].step_id).expect(200);
    recoverRemoteWorkflows(); const final = await read(f, run);
    expect(final.status).toBe('completed'); expect(final.outputs.batch.map((value: Row) => value.status)).toEqual(['failed','failed']);
    expect(final.step_state[0].map_progress).toMatchObject({ failed: 2, active: 0 }); expect(receipts(run)).toHaveLength(2);
  });

  it('requires the human owner, an unchanged failure, a reason and the same origin', async () => {
    const f = await fixture(), outsider = await fixture(), run = await start(f); await failTask(f);
    const body = decision((await read(f, run)).pending_failures[0]);
    await decide(outsider, run, body).expect(404);
    await request(app).post(`/api/v1/workflow-runs/${run.id}/steps/research/failure-decision`).set('Cookie', f.cookie).send(body).expect(403);
    await request(app).post(`/api/v1/workflow-runs/${run.id}/steps/research/failure-decision`).set('Authorization', `Bearer ${f.credentials.access_token}`).send(body).expect(403);
    expect(() => submitWorkflowFailureDecision({ tenantId: 'acme', principalId: `agent:${f.credentials.connection_id}`, correlationId: 'test' }, run.id, 'research', body)).toThrow('웹 계정');
    await decide(f, run, { ...body, failure_id: 'outdated' }).expect(409);
    for (const bad of [{ reason: '' }, { reason: ' ' }, { reason: 'x'.repeat(2001) }, { action: 'retry' }, { request_key: '' }, { outputs: {} }]) {
      await decide(f, run, { ...body, ...bad }).expect(400);
    }
    expect(receipts(run)).toHaveLength(0);
  });

  it('atomically stops the run and pending tasks, preserving the decision through restart', async () => {
    const f = await fixture(), run = await start(f, [remote({ on_failure: 'escalate', depends_on: [] }), remote({ id: 'parallel', depends_on: [] }), wait], { max_concurrency: 2 });
    await failTask(f); const waiting = await read(f, run), body = decision(waiting.pending_failures[0], { action: 'stop', reason: '필수 조사 실패로 실행 중단' });
    await decide(f, run, body).expect(200); closeDb(); recoverInterruptedWork(); recoverRemoteWorkflows();
    const final = await read(f, run);
    expect(final.status).toBe('cancelled'); expect(final.pending_failures).toEqual([]);
    expect(tasks(run).some(task => task.status === 'cancelled')).toBe(true);
    expect(final.step_state[0].failure_decision.reason).toBe(body.reason);
    expect(receipts(run)).toHaveLength(1); await decide(f, run, body).expect(200);
  });

  it('rolls back both cursor and receipt if the decision audit cannot be saved', async () => {
    const f = await fixture(), run = await start(f); await failTask(f);
    const body = decision((await read(f, run)).pending_failures[0]);
    getDb().exec(`CREATE TRIGGER fail_failure_decision BEFORE INSERT ON audit_log WHEN NEW.action='workflow.failure.decide' BEGIN SELECT RAISE(ABORT,'audit unavailable'); END;`);
    try { await decide(f, run, body).expect(500); } finally { getDb().exec('DROP TRIGGER fail_failure_decision'); }
    expect(receipts(run)).toHaveLength(0); expect((await read(f, run)).pending_failures).toHaveLength(1);
    await decide(f, run, body).expect(200); recoverRemoteWorkflows(); expect((await read(f, run)).status).toBe('completed');
  });

  it('rechecks the executor binding before a decision and again before advancing after a decision', async () => {
    for (const timing of ['before','after']) {
      const f = await fixture(), run = await start(f); await failTask(f);
      const body = decision((await read(f, run)).pending_failures[0]);
      if (timing === 'after') await decide(f, run, body).expect(200);
      getDb().prepare("UPDATE agent_executors SET revision='changed' WHERE id=?").run(f.executor.id);
      if (timing === 'before') await decide(f, run, body).expect(409);
      recoverRemoteWorkflows(); const final = await read(f, run);
      expect(final.status).toBe('failed'); expect(final.step_state[1].status).toBe('pending');
    }
  });

  it('cannot continue expired, cancelled or worker-revoked runs while a judgment is pending', async () => {
    for (const change of ['deadline','cancel','revoke']) {
      const f = await fixture(), run = await start(f, undefined, { timeouts: { instance_seconds: 600 } }); await failTask(f);
      const body = decision((await read(f, run)).pending_failures[0]);
      if (change === 'deadline') getDb().prepare("UPDATE workflow_runs SET started_at='2000-01-01' WHERE id=?").run(run.id);
      if (change === 'cancel') await post(f, `/api/v1/workflow-runs/${run.id}/cancel`).send({}).expect(200);
      if (change === 'revoke') getDb().prepare('UPDATE agent_connections SET revoked_at=? WHERE id=?').run(nowIso(), f.credentials.connection_id);
      expect((await decide(f, run, body)).status).toBeGreaterThanOrEqual(400);
      recoverRemoteWorkflows(); const final = await read(f, run);
      expect(final.status).toBe(change === 'cancel' ? 'cancelled' : 'failed'); expect(final.pending_failures).toEqual([]); expect(tasks(run)).toHaveLength(1);
    }
  });

  it('rejects unsupported or ambiguous policies including effects and nested steps', () => {
    expect(validateWorkflowDefinition({ version: '1.0.0', title: 'malformed', on_failure: 'escalate', steps: [null] }).valid).toBe(false);
    for (const value of ['ignored', null, 1, {}, ['continue']]) expect(validateWorkflowDefinition(definition([remote({ on_failure: value })])).valid).toBe(false);
    for (const on_failure of ['continue','ignored',null]) expect(validateWorkflowDefinition(definition([remote()], { on_failure })).valid).toBe(false);
    for (const step of [remote({ mode: 'external_action', executor_id: 'x', executor_revision: 'y' }), wait, { id: 'search', type: 'tool', runtime: 'core', tool: 'knowledge.search', inputs: { query: 'x' } }]) {
      for (const on_failure of ['continue','escalate']) expect(validateWorkflowDefinition(definition([{ ...step, on_failure }] as any)).valid).toBe(false);
    }
    expect(validateWorkflowDefinition({ version: '1.0.0', title: 'legacy', steps: [{ id: 'one', type: 'tool', tool: 'local.test', on_failure: 'fail' }] }).valid).toBe(false);
    expect(validateWorkflowDefinition(definition([{ id: 'batch', type: 'map', items: [], step: { ...wait, on_failure: 'continue' } }] as any)).valid).toBe(false);
  });

  it('preserves failure report source lineage and hides reads and decisions after source revocation', async () => {
    for (const handling of ['continue','escalate']) {
      const f = await fixture(), document = await ingestDocument({ tenantId: 'acme', principalId: f.userId, actingPrincipal: f.principal,
        collectionId: 'col_product', title: '분석 실패의 근거', filename: `failure-${handling}.md`, mimeType: 'text/markdown', buffer: Buffer.from(`보조 분석에 필요한 근거 자료입니다. ${handling}`) });
      const evidence = getDb().prepare('SELECT id FROM evidence WHERE document_id=?').get(document.documentId)!;
      const run = await start(f, [remote({ on_failure: handling }), { ...wait, until: { duration_seconds: 3600 } }]);
      await failTask(f, { evidence_ids: [evidence.id] });
      const waiting = await read(f, run), state = waiting.step_state[0];
      expect(JSON.stringify(state.output.report)).toContain(document.documentId);
      getDb().prepare("UPDATE documents SET security_label='restricted' WHERE id=?").run(document.documentId);
      await request(app).get(`/api/v1/workflow-runs/${run.id}`).set('Cookie', f.cookie).expect(404);
      if (handling === 'escalate') await decide(f, run, decision(state)).expect(404);
      recoverRemoteWorkflows();
      expect(getDb().prepare('SELECT status FROM workflow_runs WHERE id=?').get(run.id)?.status).toBe('failed');
    }
  });

  it('does not tolerate cancellation or bypass a required output schema', async () => {
    for (const handling of ['continue','escalate']) {
      const f = await fixture(), run = await start(f, [remote({ on_failure: handling }), wait]);
      getDb().prepare("UPDATE tasks SET status='cancelled',stage='cancelled',result_json='{}' WHERE run_id=?").run(run.id);
      recoverRemoteWorkflows(); const final = await read(f, run);
      expect(final.status).toBe('failed'); expect(final.pending_failures).toEqual([]);
      expect(final.step_state[0].failure_tolerated).not.toBe(true);
    }
    const f = await fixture(), run = await start(f, [remote({ on_failure: 'continue' })], {
      outputs_schema: { type: 'object', required: ['research'], properties: { research: { type: 'object', properties: { status: { const: 'completed' } } } } },
    });
    await failTask(f); const final = await read(f, run);
    expect(final.status).toBe('failed'); expect(final.outputs.research.status).toBe('failed');
    expect(final.verification.expected_outcome_checks).toContainEqual(expect.objectContaining({ assertion: 'outputs_schema', passed: false }));
  });

  it('exposes the same immutable failure through MCP while only the owning human can decide', async () => {
    const f = await fixture(), agent = createAgentConnection(f.principal, { name: '실패 처리 업무 Agent', scopes: ['knowledge:read','tasks:execute','workflows:write','workflows:execute'] });
    const mcp = async (name: string, args: Row) => {
      const response = await request(app).post('/mcp').set('Authorization', `Bearer ${agent.access_token}`)
        .send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }).expect(200);
      expect(response.body.result.isError, JSON.stringify(response.body)).toBe(false); return response.body.result.structuredContent.data;
    };
    const wf = await mcp('workflow.create', { definition: definition([{ id: 'research', type: 'tool', tool: 'agent.delegate', on_failure: 'escalate',
      arguments: { target_profile: 'general', mode: 'analysis', objective: '원격 실패 처리 조사' } }, wait]), request_key: id('save') });
    const run = await mcp('workflow.start', { workflow_id: wf.id, request_key: id('run') }); await failTask(f);
    const waiting = await mcp('workflow.get_status', { workflow_instance_id: run.id }), body = decision(waiting.pending_failures[0]);
    await request(app).post(`/api/v1/workflow-runs/${run.id}/steps/research/failure-decision`).set('Authorization', `Bearer ${agent.access_token}`).send(body).expect(403);
    await decide(f, run, body).expect(200); recoverRemoteWorkflows();
    expect((await mcp('workflow.get_status', { workflow_instance_id: run.id })).status).toBe('completed');
    expect(tasks(run)).toHaveLength(1); expect(tasks(run)[0].principal_id).toBe(`agent:${agent.connection_id}`);
  });
});

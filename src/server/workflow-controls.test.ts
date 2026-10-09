import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import type { Principal } from '../shared/types.js';
import { createApp } from './app.js';
import { createAgentConnection } from './agent-auth.js';
import { config } from './config.js';
import { closeDb, getDb } from './db.js';
import { id, nowIso } from './id.js';
import { createLocalSession } from './local-auth.js';
import { recoverInterruptedWork } from './recovery.js';
import { registerStepExecutor } from './workflow-runtime.js';
import { recoverRemoteWorkflows } from './workflows.js';

type Row = Record<string, any>;
const app = createApp(), origin = 'https://workflow-controls.example';
const previous = { authMode: config.authMode, publicOrigin: config.publicOrigin, mcpAllowedOrigins: config.mcpAllowedOrigins };
beforeAll(() => Object.assign(config, { authMode: 'local', publicOrigin: origin, mcpAllowedOrigins: [origin] }));
afterAll(() => Object.assign(config, previous));

function account(collections = [id('control_collection')], roles = ['employee', 'knowledge-curator']) {
  const userId = id('control_user');
  const principal: Principal = { tenantId: 'acme', principalId: userId, displayName: '입력 담당자', locale: 'ko-KR',
    roles, collectionIds: collections, projectIds: [], clearance: 'internal' };
  getDb().prepare(`INSERT INTO local_users (id,tenant_id,username,email,display_name,password_hash,roles_json,collection_ids_json,project_ids_json,
    clearance,status,created_at,updated_at) VALUES (?,'acme',?,?,'입력 담당자','test-only',?,?,'[]','internal','active',?,?)`)
    .run(userId,userId,`${userId}@example.test`,JSON.stringify(roles),JSON.stringify(collections),nowIso(),nowIso());
  return { principal, cookie: `paikp_session=${createLocalSession(userId).token}` };
}
type Human = ReturnType<typeof account>;
const post = (f: Human, url: string) => request(app).post(url).set('Origin', origin).set('Cookie', f.cookie);
async function fixture(modes = ['analysis'], owner = account()) {
  const credentials = createAgentConnection(owner.principal, { name: '제어 흐름 실행기', scopes: ['knowledge:read', 'tasks:execute'] });
  const executor = (await post(owner, '/api/v1/agent-executors').send({ connection_id: credentials.connection_id, profile: 'general', modes }).expect(201)).body;
  return { ...owner, credentials, executor, auth: `Bearer ${credentials.access_token}` };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
const remote = (extra: Row = {}) => ({ id: 'research', type: 'agent', runtime: 'remote', profile: 'general', objective: '범용 업무 처리', mode: 'analysis', ...extra });
const manual = (extra: Row = {}) => ({ id: 'input', type: 'manual', assignee_role: 'requester',
  form_schema: { type: 'object', additionalProperties: false, required: ['answer'], properties: { answer: { type: 'string', minLength: 1 } } }, ...extra });
const timer = (extra: Row = {}) => ({ id: 'timer', type: 'wait', until: { duration_seconds: 3600 }, ...extra });
const event = (extra: Row = {}) => ({ id: 'event', type: 'wait', until: { event_type: 'report.ready', correlation: '${instance.id}' }, ...extra });
async function create(f: Human, steps: Row[], extra: Row = {}) {
  return (await post(f, '/api/v1/workflows').send({ workflow_id: id('wf'), runtime: 'durable', version: '1.0.0', title: '범용 제어 흐름', steps, ...extra }).expect(201)).body;
}
async function start(f: Human, wf: Row, inputs: Row = {}) {
  return (await post(f, `/api/v1/workflows/${wf.id}/execute`).send({ request_key: id('control_request'), inputs }).expect(201)).body;
}
const read = (f: Human, runId: string) => request(app).get(`/api/v1/workflow-runs/${runId}`).set('Cookie', f.cookie);
const inputUrl = (runId: string, step = 'input') => `/api/v1/workflow-runs/${runId}/steps/${step}/input`;
const eventUrl = (runId: string) => `/api/v1/workflow-runs/${runId}/steps/event/events`;
const worker = (f: Fixture, action: string, body: Row) => request(app).post(`/api/v1/agent-executors/${f.executor.id}/${action}`).set('Authorization', f.auth).send(body);
async function claim(f: Fixture) {
  const key = crypto.randomUUID(), response = await worker(f, 'claim', { claim_key: key }).expect(200);
  return { key, task: response.body.task };
}
const complete = (f: Fixture, job: Awaited<ReturnType<typeof claim>>) => worker(f, 'complete', { task_id: job.task.task_id, claim_key: job.key,
  result: { outcome: 'succeeded', summary: '실제 원격 실행', artifacts: [{ name: '결과', media_type: 'text/plain', content: '완료' }] } });
function editStates(runId: string, edit: (state: Row) => Row) {
  const row = getDb().prepare('SELECT step_state_json FROM workflow_runs WHERE id=?').get(runId)!;
  getDb().prepare('UPDATE workflow_runs SET step_state_json=? WHERE id=?').run(JSON.stringify(JSON.parse(String(row.step_state_json)).map(edit)), runId);
}
const taskCount = (runId: string) => Number(getDb().prepare('SELECT count(*) AS n FROM tasks WHERE run_id=?').get(runId)?.n);

describe('durable workflow controls', () => {
  it('cancels a running remote task and rejects its late result without advancing the next step',async()=>{
    const f=await fixture(),wf=await create(f,[remote(),manual()]),run=await start(f,wf),job=await claim(f);
    expect(job.task).toBeTruthy();
    const cancelled=(await post(f,`/api/v1/workflow-runs/${run.id}/cancel`).send({}).expect(200)).body;
    expect(cancelled.status).toBe('cancelled');
    expect(getDb().prepare('SELECT status FROM tasks WHERE id=?').get(job.task.task_id)?.status).toBe('cancelled');
    await complete(f,job).expect(409); recoverRemoteWorkflows();
    expect((await read(f,run.id).expect(200)).body.step_state.every((state:Row)=>state.status==='cancelled')).toBe(true);
    expect((await request(app).get('/api/v1/workflow-inputs').set('Cookie',f.cookie).expect(200)).body.items).toEqual([]);
  });
  it('executes only the selected branch, propagates skips, and merges selected branches explicitly', async () => {
    const f = await fixture();
    const wf = await create(f, [
      { id: 'gate', type: 'condition', checks: [{ left: '${inputs.score}', op: 'gte', right: 2 }], then: ['yes'], else: ['no'] },
      remote({ id: 'yes', depends_on: ['gate'] }),
      remote({ id: 'no', depends_on: ['gate'] }),
      timer({ id: 'false_child', depends_on: ['no'], until: { duration_seconds: 0 } }),
      timer({ id: 'merge', depends_on: ['yes', 'false_child'], join: 'any', until: { duration_seconds: 0 } }),
      timer({ id: 'strict_merge', depends_on: ['yes', 'no'], until: { duration_seconds: 0 } }),
    ]);
    const run = await start(f, wf, { score: 2 });
    expect(run.outputs).toMatchObject({ gate: { matched: true, selected_steps: ['yes'] }, no: { status: 'skipped' }, false_child: { status: 'skipped' } });
    expect(taskCount(run.id)).toBe(1);
    await complete(f, await claim(f)).expect(200); recoverRemoteWorkflows();
    const final = (await read(f, run.id).expect(200)).body;
    expect(final).toMatchObject({ status: 'completed', outputs: { merge: { status: 'completed' }, strict_merge: { status: 'skipped' } }, verification: { passed: true } });
    expect(final.step_state.filter((state: Row) => state.status === 'skipped')).toHaveLength(3);
    const handoff = (await post(f, `/api/v1/workflow-runs/${run.id}/handoff`).send({}).expect(201)).body;
    expect(handoff.remaining_steps).toEqual([]);
    const other = await start(f, wf, { score: '2' });
    expect(other.outputs.gate).toMatchObject({ matched: false, selected_steps: ['no'] });
    await complete(f, await claim(f)).expect(200); recoverRemoteWorkflows();
    expect((await read(f, other.id).expect(200)).body.status).toBe('completed');
  });

  it('evaluates typed comparisons and optional references without executing expressions or trusting passed flags', async () => {
    const f = account();
    const checks = [
      { left: '${inputs.object}', op: 'eq', right: { a: 1, b: 2 } },
      { left: '${inputs.object}', op: 'ne', right: { a: 2, b: 2 } },
      { left: '${inputs.choice}', op: 'in', right: ['alpha', 'beta'] },
      { left: '${inputs.count}', op: 'gt', right: 0 },
      { left: '${inputs.count}', op: 'lt', right: 3 },
      { left: '${inputs.count}', op: 'lte', right: 2 },
    ];
    const wf = await create(f, [timer({ id: 'typed', until: { duration_seconds: 0 }, when: checks }),
      timer({ id: 'missing', depends_on: [], until: { duration_seconds: 0 }, when: [{ left: 'prefix-${inputs.absent}', op: 'exists' }] }),
      timer({ id: 'null_exists', depends_on: [], until: { duration_seconds: 0 }, when: [{ left: '${inputs.null}', op: 'exists' }] })]);
    const run = await start(f, wf, { object: { b: 2, a: 1 }, choice: 'beta', count: 2, null: null });
    expect(run).toMatchObject({ status: 'completed', outputs: { typed: { status: 'completed' }, missing: { status: 'skipped' }, null_exists: { status: 'completed' } } });
    for (const steps of [
      [timer({ when: [{ passed: true }] })], [timer({ when: [{ left: '${process.env.SECRET}', op: 'exists' }] })],
      [timer({ conditions: [], when: [{ left: 1, op: 'eq', right: 2 }] })],
      [timer({ when: [{ left: '${inputs.constructor}', op: 'exists' }] })],
      [{ id: 'gate', type: 'condition', checks: [{ left: 1, op: 'eq', right: 1 }], then: ['yes'], else: ['yes'] }, timer({ id: 'yes' })],
      [{ id: 'gate', type: 'condition', checks: [{ left: 1, op: 'eq', right: 1 }], then: ['yes'] }, timer({ id: 'yes', depends_on: [] })],
      [timer({ file: { path: 'unexpected.txt', content: 'no' } })], [timer({ retry: { max_attempts: 2 } })],
      [event({ until: { event_type: 'event', correlation: 'x', source_connection_id: 123 } })],
    ]) await post(f, '/api/v1/workflows').send({ runtime: 'durable', version: '1.0.0', title: '거절할 정의', steps }).expect(400);
  });

  it('keeps independent input and Agent steps running while a timer waits, then resumes its saved due time after restart', async () => {
    const f = await fixture();
    const wf = await create(f, [timer(), manual({ depends_on: [] }), remote({ depends_on: [] })]);
    const run = await start(f, wf);
    expect(run.pending_inputs).toHaveLength(1); expect(run.pending_waits).toHaveLength(1); expect(taskCount(run.id)).toBe(1);
    closeDb(); recoverInterruptedWork(); recoverRemoteWorkflows();
    expect((await read(f, run.id).expect(200)).body.pending_waits[0].due_at).toBe(run.pending_waits[0].due_at);
    await post(f, inputUrl(run.id)).send({ request_key: id('signal'), data: { answer: '확인' } }).expect(202);
    await complete(f, await claim(f)).expect(200);
    const due = new Date(Date.now() - 60_000).toISOString();
    editStates(run.id, (state) => state.step_id === 'timer' ? { ...state, due_at: due, deadline_at: new Date(Date.now() - 30_000).toISOString() } : state);
    closeDb(); recoverInterruptedWork(); recoverRemoteWorkflows();
    expect((await read(f, run.id).expect(200)).body).toMatchObject({ status: 'completed', outputs: { timer: { due_at: due }, input: { data: { answer: '확인' } } } });
  });

  it('validates assigned human input, returns idempotent receipts, and passes actual input to the next executor exactly once', async () => {
    const f = await fixture(), assigned = account(f.principal.collectionIds, ['employee']), other = account();
    const wf = await create(f, [manual({ assignee_role: 'employee', assignee_principal_id: assigned.principal.principalId, inputs: { prompt: '검토할 항목' } }),
      remote({ inputs: { answer: '${steps.input.output.data.answer}' } })]);
    const run = await start(f, wf), url = inputUrl(run.id), key = id('signal');
    expect((await request(app).get(url).set('Cookie', assigned.cookie).expect(200)).body).toMatchObject({ status: 'waiting_input', context: { prompt: '검토할 항목' } });
    await request(app).get(url).set('Cookie', other.cookie).expect(404);
    await post(f, url).send({ request_key: key, data: { answer: '다른 담당자' } }).expect(404);
    await request(app).post(url).set('Authorization', f.auth).send({ request_key: key, data: { answer: 'Agent 입력' } }).expect(403);
    await request(app).post(url).set('Cookie', assigned.cookie).send({ request_key: key, data: { answer: '외부 출처' } }).expect(403);
    await post(assigned, url).send({ request_key: key, data: { answer: 4 } }).expect(400);
    await post(assigned, url).send({ request_key: key, data: { answer: '답', extra: true } }).expect(400);
    const receipt = (await post(assigned, url).send({ request_key: key, data: { answer: '검토 완료' } }).expect(202)).body;
    expect(receipt.status).toBe('received'); expect(taskCount(run.id)).toBe(0);
    expect((await post(assigned, url).send({ request_key: key, data: { answer: '검토 완료' } }).expect(202)).body).toEqual(receipt);
    await post(assigned, url).send({ request_key: key, data: { answer: '다른 값' } }).expect(409);
    await post(assigned, url).send({ request_key: id('different'), data: { answer: '검토 완료' } }).expect(409);
    closeDb(); recoverInterruptedWork(); recoverRemoteWorkflows(); recoverRemoteWorkflows();
    const job = await claim(f); expect(job.task.inputs).toEqual({ answer: '검토 완료' }); expect(taskCount(run.id)).toBe(1);
    await complete(f, job).expect(200); recoverRemoteWorkflows();
    expect((await read(f, run.id).expect(200)).body.status).toBe('completed');
    expect((await post(assigned, url).send({ request_key: key, data: { answer: '검토 완료' } }).expect(202)).body).toMatchObject({ signal_id: receipt.signal_id, status: 'consumed' });
  });

  it('consumes input received before its deadline even when the scheduler resumes after that deadline', async () => {
    const f = account(), wf = await create(f, [manual({ timeout_seconds: 60 })]), run = await start(f, wf);
    await post(f, inputUrl(run.id)).send({ request_key: id('signal'), data: { answer: '기한 내 제출' } }).expect(202);
    // Model a process outage after receipt and before consumption, without wall-clock sleeps.
    getDb().prepare('UPDATE workflow_signals SET received_at=? WHERE run_id=?').run(new Date(Date.now() - 60_000).toISOString(), run.id);
    editStates(run.id, (state) => ({ ...state, deadline_at: new Date(Date.now() - 30_000).toISOString() }));
    closeDb(); recoverInterruptedWork(); recoverRemoteWorkflows();
    expect((await read(f, run.id).expect(200)).body.status).toBe('completed');
  });

  it('isolates schemas with identical ids across inputs, forms and outputs and repeated runs', async () => {
    const f = account(), schemaId = 'https://schemas.example/workflow-local';
    const wf = await create(f, [manual({ form_schema: { ...manual().form_schema, $id: schemaId } })], {
      inputs_schema: { $id: schemaId, type: 'object', required: ['topic'], properties: { topic: { type: 'string' } } },
      outputs_schema: { $id: schemaId, type: 'object', required: ['input'] },
    });
    for (let attempt = 0; attempt < 2; attempt++) {
      const run = await start(f, wf, { topic: '범용 입력' });
      closeDb(); recoverInterruptedWork(); recoverRemoteWorkflows();
      await post(f, inputUrl(run.id)).send({ request_key: id('signal'), data: { topic: '잘못된 입력 스키마' } }).expect(400);
      await post(f, inputUrl(run.id)).send({ request_key: id('signal'), data: { answer: '폼 스키마 통과' } }).expect(202);
      recoverRemoteWorkflows();
      expect((await read(f, run.id).expect(200)).body.status).toBe('completed');
    }
  });

  it('rejects late input, stops other active remote work on timeout, and rejects late worker completion', async () => {
    for (const timeout of ['step', 'instance']) {
      const f = await fixture(), wf = await create(f, [manual({ timeout_seconds: 60 }), remote({ depends_on: [] })], timeout === 'instance' ? { timeouts: { instance_seconds: 60 } } : {});
      const run = await start(f, wf), job = await claim(f);
      if (timeout === 'step') editStates(run.id, (state) => state.step_id === 'input' ? { ...state, deadline_at: new Date(Date.now() - 1000).toISOString() } : state);
      else getDb().prepare('UPDATE workflow_runs SET started_at=? WHERE id=?').run(new Date(Date.now() - 120_000).toISOString(), run.id);
      await post(f, inputUrl(run.id)).send({ request_key: id('late_signal'), data: { answer: '늦음' } }).expect(409);
      recoverRemoteWorkflows();
      expect((await read(f, run.id).expect(200)).body.status).toBe('failed');
      expect(getDb().prepare('SELECT status FROM tasks WHERE id=?').get(job.task.task_id)?.status).toBe('cancelled');
      await complete(f, job).expect(409);
    }
  });

  it('rechecks the assignee and owner permissions before consuming stored input', async () => {
    for (const revoked of ['assignee', 'owner']) {
      const f = account(), assigned = account(f.principal.collectionIds, ['employee']);
      const wf = await create(f, [manual({ assignee_role: 'employee', assignee_principal_id: assigned.principal.principalId })]), run = await start(f, wf);
      await post(assigned, inputUrl(run.id)).send({ request_key: id('signal'), data: { answer: '검토' } }).expect(202);
      getDb().prepare("UPDATE local_users SET collection_ids_json='[]' WHERE id=?").run(revoked === 'owner' ? f.principal.principalId : assigned.principal.principalId);
      closeDb(); recoverInterruptedWork(); recoverRemoteWorkflows();
      expect(getDb().prepare('SELECT status FROM workflow_runs WHERE id=?').get(run.id)?.status).toBe('failed');
      expect(getDb().prepare('SELECT consumed_at FROM workflow_signals WHERE run_id=?').get(run.id)?.consumed_at).toBeNull();
    }
  });

  it('accepts a bound Agent event early, persists it through restart, and consumes it only when dependencies complete', async () => {
    const f = await fixture();
    const wf = await create(f, [manual(), event({ until: { event_type: 'report.ready', correlation: '${instance.id}', source_connection_id: '${inputs.connection}' },
      event_schema: { type: 'object', required: ['ok'], additionalProperties: false, properties: { ok: { type: 'boolean' } } } }),
      remote({ inputs: { ready: '${steps.event.output.data.ok}' } })]);
    const run = await start(f, wf, { connection: f.credentials.connection_id }), url = eventUrl(run.id);
    const body = { request_key: id('event_signal'), event_type: 'report.ready', correlation: run.id, data: { ok: true } };
    const agentPost = (value: Row, auth = f.auth) => request(app).post(url).set('Authorization', auth).send(value);
    await request(app).get(`/api/v1/workflow-runs/${run.id}`).set('Authorization', f.auth).expect(200);
    await agentPost({ ...body, correlation: 'wrong' }).expect(409);
    await agentPost({ ...body, event_type: 'wrong' }).expect(409);
    await agentPost({ ...body, data: { ok: 'true' } }).expect(400);
    await post(f, url).send(body).expect(403);
    const alternate = createAgentConnection(f.principal, { name: '다른 제공자', scopes: ['knowledge:read','tasks:execute'] });
    await agentPost(body, `Bearer ${alternate.access_token}`).expect(403);
    const readonly = createAgentConnection(f.principal, { name: '읽기 전용', scopes: ['knowledge:read'] });
    await agentPost(body, `Bearer ${readonly.access_token}`).expect(403);
    const foreign = await fixture(); await agentPost(body, foreign.auth).expect(404);
    const receipt = (await agentPost(body).expect(202)).body;
    closeDb(); recoverInterruptedWork(); recoverRemoteWorkflows();
    expect((await agentPost(body).expect(202)).body).toEqual(receipt); expect(taskCount(run.id)).toBe(0);
    await post(f, inputUrl(run.id)).send({ request_key: id('signal'), data: { answer: '후속 단계 허용' } }).expect(202);
    recoverRemoteWorkflows();
    expect((await agentPost(body).expect(202)).body).toMatchObject({ status: 'consumed', signal_id: receipt.signal_id });
    const job = await claim(f); expect(job.task.inputs.ready).toBe(true);
    await complete(f, job).expect(200); recoverRemoteWorkflows();
    expect((await read(f, run.id).expect(200)).body.status).toBe('completed');
  });

  it('stops when an event producer is revoked after receipt', async () => {
    const f = await fixture(), wf = await create(f, [event()]), run = await start(f, wf);
    await request(app).post(eventUrl(run.id)).set('Authorization', f.auth)
      .send({ request_key: id('event_signal'), event_type: 'report.ready', correlation: run.id, data: { result: 'ready' } }).expect(202);
    getDb().prepare('UPDATE agent_connections SET revoked_at=? WHERE id=?').run(nowIso(), f.credentials.connection_id);
    closeDb(); recoverInterruptedWork(); recoverRemoteWorkflows();
    expect((await read(f, run.id).expect(200)).body.status).toBe('failed');
    expect(getDb().prepare('SELECT consumed_at FROM workflow_signals WHERE run_id=?').get(run.id)?.consumed_at).toBeNull();
  });

  it('checks the current resource scope of both the input assignee and an early event producer', async () => {
    const f = account(), assigned = account([], ['employee']);
    const provenance = { delegation_access: { collection_ids: f.principal.collectionIds, project_ids: [], clearance: 'internal' } };
    const input = manual({ assignee_role: 'employee', assignee_principal_id: assigned.principal.principalId, form_schema: { type: 'object' } });
    const wf = await create(f, [input]), run = await start(f, wf);
    await post(assigned, inputUrl(run.id)).send({ request_key: id('signal'), data: provenance }).expect(403);
    const restricted = await start(f, wf, provenance);
    await request(app).get(inputUrl(restricted.id)).set('Cookie', assigned.cookie).expect(404);

    const credentials = createAgentConnection(f.principal, { name: '좁은 이벤트 제공자', collection_ids: [], scopes: ['knowledge:read', 'tasks:execute'] });
    const early = await start(f, await create(f, [manual({ form_schema: { type: 'object' } }), event()]));
    await request(app).post(eventUrl(early.id)).set('Authorization', `Bearer ${credentials.access_token}`)
      .send({ request_key: id('event_signal'), event_type: 'report.ready', correlation: early.id, data: {} }).expect(202);
    await post(f, inputUrl(early.id)).send({ request_key: id('signal'), data: provenance }).expect(202);
    recoverRemoteWorkflows();
    expect((await read(f, early.id).expect(200)).body.status).toBe('failed');
    expect(getDb().prepare("SELECT consumed_at FROM workflow_signals WHERE run_id=? AND kind='event'").get(early.id)?.consumed_at).toBeNull();
  });

  it('does not dispatch an approved action through the resume API after the overall deadline', async () => {
    const f = await fixture(['external_action']);
    const wf = await create(f, [remote({ mode: 'external_action', executor_id: f.executor.id, executor_revision: f.executor.revision })], { timeouts: { instance_seconds: 60 } });
    const run = await start(f, wf);
    await post(account(), `/api/v1/approvals/${run.pending_approval.approval_id}/decision`).send({ decision: 'approved', reason: '실행 검토' }).expect(200);
    getDb().prepare('UPDATE workflow_runs SET started_at=? WHERE id=?').run(new Date(Date.now() - 120_000).toISOString(), run.id);
    const response = await post(f, `/api/v1/workflow-runs/${run.id}/resume`).send({ approval_id: run.pending_approval.approval_id }).expect(409);
    expect(response.body.code).toBe('WORKFLOW_TIMEOUT'); expect(taskCount(run.id)).toBe(0);
    recoverRemoteWorkflows(); expect((await read(f, run.id).expect(200)).body.status).toBe('failed');
  });

  it('queues independent remote steps up to max_concurrency and preserves pending approval while other work proceeds', async () => {
    const f = await fixture(['analysis', 'external_action']), g = await fixture(['analysis'], f);
    const wf = await create(f, [
      remote({ id: 'approval', mode: 'external_action', executor_id: f.executor.id, executor_revision: f.executor.revision }),
      remote({ id: 'one', depends_on: [], executor_id: f.executor.id }),
      remote({ id: 'two', depends_on: [], executor_id: g.executor.id }),
      manual({ depends_on: [] }),
    ], { max_concurrency: 2 });
    const run = await start(f, wf); expect(taskCount(run.id)).toBe(2); expect(run.pending_inputs).toHaveLength(1);
    const first = await claim(f), second = await claim(g);
    await post(account(), `/api/v1/approvals/${run.pending_approval.approval_id}/decision`).send({ decision: 'approved', reason: '입력과 실행기 검토 완료' }).expect(200);
    recoverRemoteWorkflows(); expect(taskCount(run.id)).toBe(2);
    expect(getDb().prepare('SELECT status FROM approvals WHERE id=?').get(run.pending_approval.approval_id)?.status).toBe('approved');
    await complete(f, first).expect(200); await complete(g, second).expect(200); recoverRemoteWorkflows(); recoverRemoteWorkflows();
    expect(taskCount(run.id)).toBe(3);
    await complete(f, await claim(f)).expect(200);
    await post(f, inputUrl(run.id)).send({ request_key: id('signal'), data: { answer: '완료' } }).expect(202);
    recoverRemoteWorkflows();
    expect((await read(f, run.id).expect(200)).body.status).toBe('completed');
  });

  it('compensates in reverse actual completion order after independent branches finish out of definition order', async () => {
    const f = account(), order: string[] = [];
    const undo = registerStepExecutor('tool:workflow.undo', (_context, step) => { order.push(String(step.id)); return { status: 'completed' }; });
    const sink = registerStepExecutor('tool:workflow.sink', (_context, step) => step.id === 'failure' ? { status: 'failed' } : { status: 'completed' });
    try {
      const compensation = { action: 'undo', tool: 'workflow.undo', arguments: {} };
      const wf = await create(f, [manual(), { id: 'first', type: 'tool', tool: 'workflow.sink', compensation },
        { id: 'second', type: 'tool', tool: 'workflow.sink', depends_on: [], compensation },
        { id: 'failure', type: 'tool', tool: 'workflow.sink', depends_on: ['first','second'] }]);
      const run = await start(f, wf); expect(run.outputs.second.status).toBe('completed');
      await post(f, inputUrl(run.id)).send({ request_key: id('signal'), data: { answer: '진행' } }).expect(202);
      recoverRemoteWorkflows();
      expect(order).toEqual(['first_compensation', 'second_compensation']);
      expect((await read(f, run.id).expect(200)).body.status).toBe('compensated');
    } finally { undo(); sink(); }
  });

  it('does not replay a real local side effect when the process exits between execution and completion recording', async () => {
    const f = account(), tool = `workflow.crash_${id('test')}`, counter = path.join(config.dataDir, `${id('effects')}.txt`);
    const wf = await create(f, [manual(), { id: 'local_write', type: 'tool', tool }]), run = await start(f, wf);
    await post(f, inputUrl(run.id)).send({ request_key: id('signal'), data: { answer: '작업 시작' } }).expect(202);
    closeDb();
    const script = `
      import fs from 'node:fs';
      import { registerStepExecutor } from './src/server/workflow-runtime.ts';
      import { resumeWorkflowRun } from './src/server/workflows.ts';
      registerStepExecutor(${JSON.stringify(`tool:${tool}`)}, () => {
        fs.appendFileSync(process.env.WORKFLOW_TEST_COUNTER, 'x');
        process.exit(73);
      });
      resumeWorkflowRun(${JSON.stringify({ tenantId: 'acme', principalId: f.principal.principalId, correlationId: run.id })}, ${JSON.stringify(run.id)});
    `;
    const interrupted = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
      cwd: config.rootDir, env: { ...process.env, PAIKP_DATA_DIR: config.dataDir, PAIKP_AUTH_MODE: 'local', WORKFLOW_TEST_COUNTER: counter },
      encoding: 'utf8', timeout: 10_000, windowsHide: true,
    });
    expect(interrupted.status, interrupted.stderr).toBe(73);
    expect(fs.readFileSync(counter, 'utf8')).toBe('x');
    const unregister = registerStepExecutor(`tool:${tool}`, () => { fs.appendFileSync(counter, 'x'); return { status: 'completed' }; });
    try {
      recoverInterruptedWork(); recoverRemoteWorkflows();
      expect(fs.readFileSync(counter, 'utf8')).toBe('x');
      expect((await read(f, run.id).expect(200)).body).toMatchObject({ status: 'failed', error: expect.stringContaining('로컬 단계') });
      expect(getDb().prepare('SELECT consumed_at FROM workflow_signals WHERE run_id=?').get(run.id)?.consumed_at).not.toBeNull();
    } finally { unregister(); }
  });

  it('rolls back signal consumption if storing the completed step fails', async () => {
    const f = account(), run = await start(f, await create(f, [manual()]));
    await post(f, inputUrl(run.id)).send({ request_key: id('signal'), data: { answer: '수신만 완료' } }).expect(202);
    getDb().exec(`CREATE TEMP TRIGGER reject_control_completion BEFORE UPDATE OF step_state_json ON workflow_runs
      WHEN NEW.id='${run.id}' AND json_extract(NEW.step_state_json,'$[0].status')='completed'
      BEGIN SELECT RAISE(ABORT,'test: completion storage failed'); END;`);
    try {
      recoverRemoteWorkflows();
      expect((await read(f, run.id).expect(200)).body).toMatchObject({ status: 'failed', outputs: { input: { status: 'waiting_input' } } });
      expect(getDb().prepare('SELECT consumed_at FROM workflow_signals WHERE run_id=?').get(run.id)?.consumed_at).toBeNull();
    } finally { getDb().exec('DROP TRIGGER reject_control_completion'); }
  });
});

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Principal } from '../shared/types.js';
import { createApp } from './app.js';
import { createAgentConnection, revokeAgentConnection } from './agent-auth.js';
import { config } from './config.js';
import { closeDb, getDb } from './db.js';
import { id, nowIso } from './id.js';
import { createLocalSession } from './local-auth.js';
import { recoverInterruptedWork } from './recovery.js';
import { registerStepExecutor } from './workflow-runtime.js';
import { recoverRemoteWorkflows, validateWorkflowDefinition } from './workflows.js';
import { resolveWorkflowValue } from './workflow-bindings.js';
import { workflowExecutionSteps } from './workflow-map.js';

type Row = Record<string, any>;
const app = createApp(), origin = 'https://workflow-map.example';
const previous = { authMode: config.authMode, publicOrigin: config.publicOrigin, mcpAllowedOrigins: config.mcpAllowedOrigins };
beforeAll(() => Object.assign(config, { authMode: 'local', publicOrigin: origin, mcpAllowedOrigins: [origin] }));
afterAll(() => Object.assign(config, previous));
function account() {
  const userId = id('map_user');
  const principal: Principal = { tenantId: 'acme', principalId: userId, displayName: '반복 처리 사용자', locale: 'ko-KR',
    roles: ['employee', 'knowledge-curator'], collectionIds: [id('map_collection')], projectIds: [], clearance: 'internal' };
  getDb().prepare(`INSERT INTO local_users (id,tenant_id,username,email,display_name,password_hash,roles_json,collection_ids_json,project_ids_json,
    clearance,status,created_at,updated_at) VALUES (?,'acme',?,?,'반복 처리 사용자','test-only',?,?,'[]','internal','active',?,?)`)
    .run(userId, userId, `${userId}@example.test`, JSON.stringify(principal.roles), JSON.stringify(principal.collectionIds), nowIso(), nowIso());
  return { principal, cookie: `paikp_session=${createLocalSession(userId).token}` };
}
type Human = ReturnType<typeof account>;
const post = (f: Human, url: string) => request(app).post(url).set('Origin', origin).set('Cookie', f.cookie);
async function fixture(modes = ['analysis']) {
  const owner = account(), credentials = createAgentConnection(owner.principal, { name: '항목 실행기', scopes: ['knowledge:read', 'tasks:execute'] });
  const executor = (await post(owner, '/api/v1/agent-executors').send({ connection_id: credentials.connection_id, profile: 'general', modes }).expect(201)).body;
  return { ...owner, credentials, executor, auth: `Bearer ${credentials.access_token}` };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
const remote = (extra: Row = {}) => ({ id: 'research', type: 'agent', runtime: 'remote', profile: 'general', mode: 'analysis', objective: '항목 ${item_index} 조사', inputs: { item: '${item}', index: '${item_index}' }, ...extra });
const map = (step: Row = remote(), extra: Row = {}) => ({ id: 'batch', type: 'map', items: '${inputs.items}', max_concurrency: 2, step, ...extra });
const timer = (extra: Row = {}) => ({ id: 'timer', type: 'wait', until: { duration_seconds: 0 }, ...extra });
async function create(f: Human, steps: Row[], extra: Row = {}) {
  return (await post(f, '/api/v1/workflows').send({ workflow_id: id('wf'), runtime: 'durable', version: '1.0.0', title: '자료별 처리', max_concurrency: 4, steps, ...extra }).expect(201)).body;
}
async function start(f: Human, wf: Row, items: unknown, extra: Row = {}) {
  return (await post(f, `/api/v1/workflows/${wf.id}/execute`).send({ request_key: id('map_request'), inputs: { items }, ...extra }).expect(201)).body;
}
const read = async (f: Human, run: Row) => (await request(app).get(`/api/v1/workflow-runs/${run.id}`).set('Cookie', f.cookie).expect(200)).body;
const worker = (f: Fixture, action: string, body: Row) => request(app).post(`/api/v1/agent-executors/${f.executor.id}/${action}`).set('Authorization', f.auth).send(body);
async function claim(f: Fixture) {
  const key = crypto.randomUUID(), response = await worker(f, 'claim', { claim_key: key }).expect(200);
  return { key, task: response.body.task };
}
const complete = (f: Fixture, job: Awaited<ReturnType<typeof claim>>, extra: Row = {}) => worker(f, 'complete', { task_id: job.task.task_id, claim_key: job.key,
  result: { outcome: 'succeeded', summary: `항목 ${job.task.inputs.index}`, artifacts: [], ...extra } });
const taskCount = (run: Row) => Number(getDb().prepare('SELECT count(*) AS n FROM tasks WHERE run_id=?').get(run.id)?.n);

describe('durable map workflows', () => {
  it('bounds parallel items, freezes data and definitions across restart, preserves order and does not re-evaluate inserted expressions', async () => {
    const f = await fixture(), wf = await create(f, [map(), timer({ id: 'after' })], {
      outputs_schema: { type: 'object', additionalProperties: false, required: ['batch', 'after'], properties: { batch: { type: 'array', minItems: 3, maxItems: 3 }, after: { type: 'object' } } },
    });
    const run = await start(f, wf, ['${inputs.secret}', { text: '둘째' }, '셋째']);
    expect(run.step_state[0]).toMatchObject({ status: 'waiting_map', map_items: ['${inputs.secret}', { text: '둘째' }, '셋째'] });
    expect(taskCount(run)).toBe(2);
    expect(run.runtime_steps.filter((step: Row) => step.parent_id === 'batch')).toHaveLength(3);
    const first = await claim(f);
    expect(first.task.inputs).toEqual({ item: '${inputs.secret}', index: 0 });
    getDb().prepare('UPDATE workflows SET definition_json=? WHERE id=?').run(JSON.stringify({ ...wf, steps: [timer()] }), wf.id);
    closeDb(); recoverInterruptedWork(); recoverRemoteWorkflows();
    expect(taskCount(run)).toBe(2);
    await complete(f, first).expect(200); await complete(f, first).expect(200); recoverRemoteWorkflows();
    expect(taskCount(run)).toBe(3);
    for (let index = 1; index < 3; index++) { const job = await claim(f); expect(job.task.inputs.index).toBe(index); await complete(f, job).expect(200); recoverRemoteWorkflows(); }
    const final = await read(f, run);
    expect(final.status).toBe('completed'); expect(final.verification.passed).toBe(true);
    expect(final.outputs.batch.map((output: Row) => output.summary)).toEqual(['항목 0', '항목 1', '항목 2']);
    expect(Object.keys(final.outputs).sort()).toEqual(['after', 'batch']); expect(taskCount(run)).toBe(3);
  });

  it('handles empty lists, nested lists, per-item filters and global remote concurrency', async () => {
    const f = await fixture();
    const empty = await start(f, await create(f, [map(), timer({ id: 'after' })]), []);
    expect(empty).toMatchObject({ status: 'completed', outputs: { batch: [], after: { status: 'completed' } } });
    const nested = map(map(remote({ when: [{ left: '${item.run}', op: 'eq', right: true }] }), { id: 'inner', items: '${item}' }));
    const run = await start(f, await create(f, [nested], { max_concurrency: 1 }), [[{ run: false }, { run: true }], [{ run: true }]]);
    expect(taskCount(run)).toBe(1);
    await complete(f, await claim(f)).expect(200); recoverRemoteWorkflows(); expect(taskCount(run)).toBe(2);
    await complete(f, await claim(f)).expect(200); recoverRemoteWorkflows();
    const final = await read(f, run);
    expect(final.status).toBe('completed'); expect(final.outputs.batch).toHaveLength(2);
    expect(final.outputs.batch[0][0]).toMatchObject({ status: 'skipped', reason: 'condition_not_met' });
    expect(final.outputs.batch[0][1].status).toBe('completed'); expect(final.outputs.batch[1][0].status).toBe('completed');
  });

  it('records permitted failures in ordered output and stops all siblings once the threshold is exceeded', async () => {
    const f = await fixture(), wf = await create(f, [map(remote(), { failure_threshold: 1 })]);
    const run = await start(f, wf, [0, 1, 2]);
    await complete(f, await claim(f), { outcome: 'failed' }).expect(200); recoverRemoteWorkflows();
    expect(taskCount(run)).toBe(3);
    await complete(f, await claim(f)).expect(200); recoverRemoteWorkflows();
    await complete(f, await claim(f)).expect(200); recoverRemoteWorkflows();
    const final = await read(f, run);
    expect(final.status).toBe('completed'); expect(final.outputs.batch[0]).toMatchObject({ status: 'failed', code: 'WORKFLOW_REMOTE_STEP_FAILED' });
    expect(final.step_state[1]).toMatchObject({ status: 'failed', failure_tolerated: true });
    const stopped = await start(f, await create(f, [map()]), [0, 1, 2]);
    await complete(f, await claim(f), { outcome: 'failed' }).expect(200); recoverRemoteWorkflows();
    expect((await read(f, stopped)).status).toBe('failed'); expect(taskCount(stopped)).toBe(2);
    expect(getDb().prepare("SELECT count(*) AS n FROM tasks WHERE run_id=? AND status IN ('queued','running')").get(stopped.id)?.n).toBe(0);
  });

  it('routes per-item human input and events through durable IDs, with separate concurrency slots and receipts', async () => {
    const f = account();
    const wf = await create(f, [map({ id: 'input', type: 'manual', assignee_role: 'requester', inputs: { item: '${item}' },
      form_schema: { type: 'object', required: ['answer'], properties: { answer: { type: 'string' } }, additionalProperties: false } }, { max_concurrency: 1 })]);
    const run = await start(f, wf, ['가', '나']);
    expect(run.pending_inputs).toHaveLength(1);
    for (let index = 0; index < 2; index++) {
      const url = `/api/v1/workflow-runs/${run.id}/steps/batch__map_${index}/input`;
      const input = (await request(app).get(url).set('Cookie', f.cookie).expect(200)).body;
      expect(input).toMatchObject({ item_index: index, parent_id: 'batch', context: { item: ['가', '나'][index] } });
      const body = { request_key: id('map_input'), data: { answer: `답 ${index}` } };
      await post(f, url).send(body).expect(202); closeDb(); recoverRemoteWorkflows(); await post(f, url).send(body).expect(202);
    }
    expect((await read(f, run)).outputs.batch.map((output: Row) => output.data.answer)).toEqual(['답 0', '답 1']);
    const events = await start(f, await create(f, [map({ id: 'signal', type: 'wait', until: { event_type: 'item.done', correlation: '${item}' } })]), ['one', 'two']);
    for (let index = 1; index >= 0; index--) await post(f, `/api/v1/workflow-runs/${events.id}/steps/batch__map_${index}/events`)
      .send({ request_key: id('map_event'), event_type: 'item.done', correlation: ['one', 'two'][index], data: { number: index } }).expect(202);
    recoverRemoteWorkflows(); expect((await read(f, events)).status).toBe('completed');
  });

  it('cancels queued and active map jobs and rejects late completion', async () => {
    const f = await fixture(), run = await start(f, await create(f, [map()]), [0, 1, 2]), job = await claim(f);
    await post(f, `/api/v1/workflow-runs/${run.id}/cancel`).send({}).expect(200);
    await complete(f, job).expect(409); recoverRemoteWorkflows();
    const final = await read(f, run); expect(final.status).toBe('cancelled');
    expect(final.step_state.every((state: Row) => state.status === 'cancelled')).toBe(true); expect(taskCount(run)).toBe(2);
  });

  it('validates nested definitions, lexical binding scope, resource limits and reserved runtime fields', () => {
    const definition = (step: Row) => ({ version: '1.0.0', title: '검사', runtime: 'durable', steps: [step] });
    const invalid = [map(remote({ mode: 'invalid' })), map({ id: 'x', type: 'bad' }), map(remote({ depends_on: ['outside'] })),
      map(remote(), { max_concurrency: 0 }), map(remote(), { failure_threshold: -1 }), map(remote(), { items: '${item}' }),
      map(remote(), { items: Array(1025).fill(0) }), remote(), map(remote({ _map: { item: 'forged' } })), map(remote(), { id: 'x__map_0' }),
      map(remote(), { items: '${inputs.constructor}' })];
    for (const step of invalid) expect(validateWorkflowDefinition(definition(step)).valid, JSON.stringify(step).slice(0, 100)).toBe(false);
    expect(validateWorkflowDefinition(definition(map(map(timer(), { items: '${item}' })))).valid).toBe(true);
    expect(resolveWorkflowValue('${item}', {}, {}, 'run', false, { parent_id: 'map', item_index: 0, item: '${inputs.secret}' })).toBe('${inputs.secret}');
    expect(resolveWorkflowValue('${inputs.list[item_index].value}', { list: [{ value: 7 }] }, {}, 'run', false, { parent_id: 'map', item_index: 0, item: null })).toBe(7);
    expect(() => resolveWorkflowValue('${item.__proto__}', {}, {}, 'run', false, { parent_id: 'map', item_index: 0, item: {} })).toThrow('WORKFLOW_EXPRESSION_INVALID');
    const nested = definition(map(map(timer(), { items: '${item}' })));
    expect(() => workflowExecutionSteps(nested, [{ step_id: 'batch', map_items: [[], [], [], []] },
      ...[0,1,2,3].map(index => ({ step_id: `batch__map_${index}`, map_items: Array(1024).fill(0) }))])).toThrow('WORKFLOW_MAP_LIMIT_EXCEEDED');
  });

  it('keeps accepted approval cursors when another item is rejected and requires separate approvals for each external action', async () => {
    const f = await fixture(['external_action']), approver = account();
    const wf = await create(f, [map(remote({ mode: 'external_action', executor_id: f.executor.id, executor_revision: f.executor.revision }), { failure_threshold: 1 })]);
    const run = await start(f, wf, ['write one', 'write two']); expect(taskCount(run)).toBe(0);
    const pending = run.step_state.filter((state: Row) => state.status === 'approval_required'); expect(pending).toHaveLength(2);
    await post(approver, `/api/v1/approvals/${pending[0].approval_id}/decision`).send({ decision: 'approved', reason: '첫 항목의 외부 변경 확인' }).expect(200);
    await post(approver, `/api/v1/approvals/${pending[1].approval_id}/decision`).send({ decision: 'rejected', reason: '둘째 항목 제외' }).expect(200);
    recoverRemoteWorkflows(); closeDb(); recoverRemoteWorkflows(); expect(taskCount(run)).toBe(1);
    const waiting = await read(f, run); expect(waiting.step_state[1].status).toBe('waiting_agent'); expect(waiting.step_state[2].status).toBe('failed');
    await complete(f, await claim(f)).expect(200); recoverRemoteWorkflows();
    const final = await read(f, run); expect(final.status).toBe('completed'); expect(final.outputs.batch[1].code).toBe('WORKFLOW_APPROVAL_STOPPED');
    expect(getDb().prepare('SELECT status FROM approvals WHERE id=?').get(pending[0].approval_id)?.status).toBe('executed');
    const stop = await start(f, await create(f, [map(remote({ mode: 'external_action', executor_id: f.executor.id, executor_revision: f.executor.revision }))]), ['a', 'b']);
    const stopped = stop.step_state.filter((state: Row) => state.status === 'approval_required');
    await post(approver, `/api/v1/approvals/${stopped[0].approval_id}/decision`).send({ decision: 'rejected', reason: '첫 항목 거절' }).expect(200);
    await post(approver, `/api/v1/approvals/${stopped[1].approval_id}/decision`).send({ decision: 'approved', reason: '둘째 항목 승인' }).expect(200);
    recoverRemoteWorkflows(); expect((await read(f, stop)).status).toBe('failed'); expect(taskCount(stop)).toBe(0);
  });

  it('applies map scope checks through REST and MCP, reports nested readiness and stops when the initiating connection is revoked', async () => {
    const f = await fixture();
    const agent = createAgentConnection(f.principal, { name: '반복 업무 요청자', scopes: ['knowledge:read','tasks:execute','workflows:execute','workflows:write'] });
    const auth = `Bearer ${agent.access_token}`;
    const call = (name: string, args: Row) => request(app).post('/mcp').set('Authorization', auth).send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
    const wf = await create(f, [map()]);
    const ready = (await call('workflow.readiness', { workflow_id: wf.id }).expect(200)).body.result.structuredContent.data;
    // Worker presence is established by a claim, even if its queue is empty.
    await claim(f);
    expect(ready.steps.map((step: Row) => step.step_id)).toEqual(['batch', 'batch.research']);
    const key = id('mcp_map_start'), args = { workflow_id: wf.id, request_key: key, inputs: { items: ['one', 'two'] } };
    const run = (await call('workflow.start', args).expect(200)).body.result.structuredContent.data;
    const replay = (await request(app).post(`/api/v1/workflows/${wf.id}/execute`).set('Authorization', auth).send({ request_key: key, inputs: args.inputs }).expect(201)).body;
    expect(replay.id).toBe(run.id); expect(taskCount(run)).toBe(2);
    const narrow = createAgentConnection(f.principal, { name: '읽기 전용 작업 연결', scopes: ['knowledge:read','workflows:execute'] });
    await request(app).post(`/api/v1/workflows/${wf.id}/execute`).set('Authorization', `Bearer ${narrow.access_token}`).send({ request_key: id('map_no_tasks'), inputs: { items: [] } }).expect(403);
    const unsafe = await create(f, [map({ id: 'local', type: 'tool', tool: 'local.authority', idempotency_key: '${instance.id}:${item_index}', compensation: 'manual' })]);
    expect((await call('workflow.start', { workflow_id: unsafe.id, request_key: id('map_local'), inputs: { items: [] } }).expect(200)).body.error.data.code).toBe('WORKFLOW_AGENT_RUNTIME_UNSUPPORTED');
    const simulation = (await call('workflow.simulate', { workflow_id: wf.id, inputs: args.inputs }).expect(200)).body.result.structuredContent.data;
    expect(simulation.steps[1]).toMatchObject({ per_item: true, map_parent_id: 'batch', external_calls: [{ kind: 'agent' }] });
    expect(simulation.summary.external_call_count).toBeNull();
    revokeAgentConnection(f.principal, agent.connection_id);
    recoverRemoteWorkflows(); expect((await read(f, run)).status).toBe('failed');
    expect(getDb().prepare("SELECT count(*) AS n FROM tasks WHERE run_id=? AND status IN ('queued','running')").get(run.id)?.n).toBe(0);
  });

  it('resolves compensation against ordered partial results in completion reverse order', async () => {
    const f = account(), compensated: number[] = [];
    const unregister = registerStepExecutor('connector:map_store', (_context, step) => {
      const args = step.inputs as Row;
      if (step.action === 'undo') { compensated.push(args.record); return { status: 'completed' }; }
      if (args.number === 2) throw new Error('local write failed');
      return { record: args.number };
    });
    try {
      const wf = await create(f, [map({ id: 'write', type: 'connector', connector: 'map_store', action: 'create',
        inputs: { number: '${item_index}' }, idempotency_key: '${instance.id}:record:${item_index}',
        compensation: { connector: 'map_store', action: 'undo', arguments: { record: '${steps.batch.output[item_index].record}' } } })]);
      const run = await start(f, wf, ['one', 'two', 'three']);
      expect(compensated).toEqual([1, 0]); expect(run.status).toBe('failed'); expect(run.manual_escalation).toBe(true);
      expect(run.recovery.errors.some((error: Row) => error.step_id === 'batch__map_2' && error.error.includes('확인할 수 없습니다'))).toBe(true);
      expect(run.recovery.compensations.map((item: Row) => item.step_id)).toEqual(['batch__map_1', 'batch__map_0']);
      const nested = await create(f, [map(map({ id: 'write', type: 'connector', connector: 'map_store', action: 'create',
        inputs: { number: '${item.number}' }, idempotency_key: '${instance.id}:${item.uid}:${item_index}',
        compensation: { connector: 'map_store', action: 'undo', arguments: { record: '${steps.inner.output[item_index].record}' } },
      }, { id: 'inner', items: '${item}' }))]);
      const nestedRun = await start(f, nested, [[{ number: 0, uid: 'a' }, { number: 1, uid: 'b' }], [{ number: 2, uid: 'c' }]]);
      expect(nestedRun.status).toBe('failed'); expect(compensated).toEqual([1, 0, 1, 0]);
    } finally { unregister(); }
  });

  it('rejects non-arrays at runtime, respects map deadlines and never replays uncertain local effects', async () => {
    const f = account();
    const bad = await start(f, await create(f, [map(timer())]), { value: 1 }); expect(bad.status).toBe('failed');
    const run = await start(f, await create(f, [map(timer({ until: { duration_seconds: 3600 } }), { timeout_seconds: 1 })]), [1, 2]);
    const row = getDb().prepare('SELECT step_state_json FROM workflow_runs WHERE id=?').get(run.id)!;
    const states = JSON.parse(String(row.step_state_json)); states[0].started_at = '2000-01-01T00:00:00.000Z';
    getDb().prepare('UPDATE workflow_runs SET step_state_json=? WHERE id=?').run(JSON.stringify(states), run.id);
    recoverRemoteWorkflows(); expect((await read(f, run)).status).toBe('failed');
    let calls = 0;
    const unregister = registerStepExecutor('tool:map.test_local', () => { calls++; return { value: 'done' }; });
    try {
      const local = await start(f, await create(f, [map({ id: 'local', type: 'tool', tool: 'map.test_local', idempotency_key: '${instance.id}:${item_index}', compensation: 'manual' })]), [1]);
      expect(local.status).toBe('completed'); expect(calls).toBe(1);
      const saved = JSON.parse(String(getDb().prepare('SELECT step_state_json FROM workflow_runs WHERE id=?').get(local.id)?.step_state_json));
      saved[0].status = 'waiting_map'; saved[1].status = 'running';
      getDb().prepare("UPDATE workflow_runs SET status='running',step_state_json=? WHERE id=?").run(JSON.stringify(saved), local.id);
      recoverRemoteWorkflows(); expect((await read(f, local)).status).toBe('failed'); expect(calls).toBe(1);
    } finally { unregister(); }
  });
});

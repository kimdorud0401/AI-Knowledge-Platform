import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from './app.js';
import { createAgentConnection } from './agent-auth.js';
import { config } from './config.js';
import { closeDb, getDb } from './db.js';
import { id, nowIso } from './id.js';
import { createLocalSession, getActiveLocalAccount } from './local-auth.js';
import { recoverInterruptedWork } from './recovery.js';
import { quotaService } from './quota.js';
import { recoverRemoteWorkflows, validateWorkflowDefinition } from './workflows.js';

type Row = Record<string, any>;
const app = createApp(), origin = 'https://workflow-retry.example';
const previous = { authMode: config.authMode, publicOrigin: config.publicOrigin, mcpAllowedOrigins: config.mcpAllowedOrigins };
beforeAll(() => Object.assign(config, { authMode: 'local', publicOrigin: origin, mcpAllowedOrigins: [origin] }));
afterAll(() => Object.assign(config, previous));
async function fixture() {
  const userId = id('retry_owner'), collectionId = id('retry_collection');
  getDb().prepare(`INSERT INTO local_users(id,tenant_id,username,email,display_name,password_hash,roles_json,collection_ids_json,project_ids_json,
    clearance,status,created_at,updated_at) VALUES (?,'acme',?,?,'재시도 요청자','test-only','["employee","knowledge-curator"]',?,'[]','internal','active',?,?)`)
    .run(userId, userId, `${userId}@example.test`, JSON.stringify([collectionId]), nowIso(), nowIso());
  const principal = getActiveLocalAccount('acme', userId)!, cookie = `paikp_session=${createLocalSession(userId).token}`;
  const credentials = createAgentConnection(principal, { name: '재시도 실행기', scopes: ['knowledge:read', 'tasks:execute'] });
  const executor = (await request(app).post('/api/v1/agent-executors').set('Cookie', cookie).set('Origin', origin)
    .send({ connection_id: credentials.connection_id, profile: 'general', modes: ['analysis'] }).expect(201)).body;
  return { userId, principal, cookie, credentials, executor };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
const policy = (extra: Row = {}) => ({ max_attempts: 2, backoff_seconds: 60, retryable_errors: ['AGENT_REPORTED_FAILURE'], ...extra });
const remote = (extra: Row = {}) => ({ id: 'research', type: 'agent', runtime: 'remote', profile: 'general', mode: 'analysis', objective: '근거 조사', retry: policy(), ...extra });
const definition = (steps: Row[] = [remote()], extra: Row = {}) => ({ workflow_id: id('wf'), version: '1.0.0', title: '재시도 업무', runtime: 'durable', steps, ...extra });
const post = (f: Fixture, path: string) => request(app).post(path).set('Cookie', f.cookie).set('Origin', origin);
const create = async (f: Fixture, steps = [remote()], extra: Row = {}) => (await post(f, '/api/v1/workflows').send(definition(steps, extra)).expect(201)).body;
const start = async (f: Fixture, wf: Row, extra: Row = {}) => (await post(f, `/api/v1/workflows/${wf.id}/execute`).send({ request_key: id('retry_run'), ...extra }).expect(201)).body;
const read = async (f: Fixture, run: Row) => (await request(app).get(`/api/v1/workflow-runs/${run.id}`).set('Cookie', f.cookie).expect(200)).body;
const worker = (f: Fixture, action: string, body: Row) => request(app).post(`/api/v1/agent-executors/${f.executor.id}/${action}`)
  .set('Authorization', `Bearer ${f.credentials.access_token}`).send(body);
async function claim(f: Fixture) {
  const key = crypto.randomUUID(), job = (await worker(f, 'claim', { claim_key: key }).expect(200)).body.task;
  expect(job).not.toBeNull(); return { key, job };
}
const complete = (f: Fixture, received: Awaited<ReturnType<typeof claim>>, outcome = 'succeeded') => worker(f, 'complete', {
  task_id: received.job.task_id, claim_key: received.key, result: { outcome, summary: '확인한 결과', artifacts: [] },
});
function editStates(run: Row, transform: (state: Row) => Row) {
  const row = getDb().prepare('SELECT step_state_json FROM workflow_runs WHERE id=?').get(run.id)!;
  getDb().prepare('UPDATE workflow_runs SET step_state_json=? WHERE id=?').run(JSON.stringify(JSON.parse(String(row.step_state_json)).map(transform)), run.id);
}
const due = (run: Row) => editStates(run, state => state.status === 'waiting_retry' ? { ...state, retry_at: '2000-01-01T00:00:00.000Z' } : state);
const tasks = (run: Row) => getDb().prepare('SELECT * FROM tasks WHERE run_id=? ORDER BY created_at,id').all(run.id) as Row[];
const calls = (f: Fixture) => Number(getDb().prepare("SELECT sum(call_count) AS n FROM usage_counters WHERE dimension='principal' AND dimension_id=?").get(f.userId)?.n || 0);

describe('durable analysis retry policy', () => {
  it('persists backoff, pins inputs and executor, and resumes an interrupted retry cursor without duplicate tasks', async () => {
    const f = await fixture(), wf = await create(f, [remote({ inputs: { text: '${inputs.text}' } })]);
    const run = await start(f, wf, { inputs: { text: '${inputs.do_not_evaluate}' } }), first = await claim(f);
    await complete(f, first, 'failed').expect(200); recoverRemoteWorkflows();
    const waiting = await read(f, run);
    expect(waiting).toMatchObject({ status: 'running', pending_agent: null, pending_retries: [{ attempt: 1, next_attempt: 2, status: 'waiting_retry', failure_code: 'AGENT_REPORTED_FAILURE' }] });
    expect(Date.parse(waiting.pending_retries[0].retry_at) - Date.parse(waiting.step_state[0].attempt_history[0].completed_at)).toBeGreaterThanOrEqual(59_000);
    expect(waiting.step_state[0].attempt_history).toHaveLength(1);
    closeDb(); recoverInterruptedWork(); recoverRemoteWorkflows(); recoverRemoteWorkflows();
    expect(tasks(run)).toHaveLength(1); expect(calls(f)).toBe(1);
    expect((await read(f, run)).pending_retries[0].retry_at).toBe(waiting.pending_retries[0].retry_at);
    getDb().prepare('UPDATE workflows SET definition_json=? WHERE id=?').run(JSON.stringify({ ...wf, steps: [remote({ objective: 'changed' })] }), wf.id);
    due(run); editStates(run, state => ({ ...state, status: 'running' })); // Cursor committed just before the queue transaction.
    closeDb(); recoverInterruptedWork(); recoverRemoteWorkflows(); recoverRemoteWorkflows();
    expect(tasks(run)).toHaveLength(2); expect(calls(f)).toBe(2);
    const second = await claim(f), stored = tasks(run), old = stored.find(task => task.id === first.job.task_id)!;
    const next = stored.find(task => task.id === second.job.task_id)!;
    expect(next.retry_of).toBe(old.id); expect(next.request_key).not.toBe(old.request_key);
    expect({ ...JSON.parse(next.args_json), request_key: old.request_key }).toEqual(JSON.parse(old.args_json));
    expect(second.job.inputs.text).toBe('${inputs.do_not_evaluate}'); expect(second.job.objective).toBe('근거 조사');
    await complete(f, first, 'failed').expect(200); recoverRemoteWorkflows();
    expect((await read(f, run)).pending_agent.task_id).toBe(second.job.task_id);
    const simulation = (await post(f, `/api/v1/workflows/${wf.id}/simulate`).send({}).expect(200)).body;
    expect(simulation.summary).toMatchObject({ external_call_count: 1, max_external_call_count: 2 });
    await complete(f, second).expect(200); await complete(f, second).expect(200); recoverRemoteWorkflows();
    const final = await read(f, run);
    expect(final).toMatchObject({ status: 'completed', pending_retries: [], outputs: { research: { task_id: next.id, status: 'completed' } } });
    expect(final.step_state[0].attempt_history.map((entry: Row) => [entry.attempt, entry.status])).toEqual([[1, 'failed'], [2, 'completed']]);
    expect(final.verification.policy_check.value.knowledge_verified).toBe(false);
    expect(tasks(run)).toHaveLength(2);
  });

  it('retries server-observed lease and lifetime expiry and rejects a late report from the old attempt', async () => {
    for (const reason of ['lease', 'lifetime']) {
      const f = await fixture(), run = await start(f, await create(f, [remote({ retry: { max_attempts: 2, backoff_seconds: 0 } })]));
      const first = await claim(f);
      getDb().prepare(`UPDATE agent_delegations SET ${reason === 'lease' ? 'lease_expires_at' : 'deadline_at'}='2000-01-01' WHERE task_id=?`).run(first.job.task_id);
      recoverRemoteWorkflows();
      expect((await read(f, run)).pending_retries[0].failure_code).toBe(reason === 'lease' ? 'DELEGATION_LEASE_EXPIRED' : 'DELEGATION_EXPIRED');
      await complete(f, first).expect(409); recoverRemoteWorkflows();
      const next = await claim(f); expect(next.job.task_id).not.toBe(first.job.task_id);
      await complete(f, next).expect(200); recoverRemoteWorkflows();
      expect((await read(f, run)).status).toBe('completed'); expect(tasks(run)).toHaveLength(2);
    }
  });

  it('requires an explicit retry policy for reported failure and stops at the configured attempt limit', async () => {
    for (const settings of [undefined, { max_attempts: 3 }, policy({ max_attempts: 1 }), policy({ retryable_errors: [] })]) {
      const f = await fixture(), run = await start(f, await create(f, [remote({ retry: settings })]));
      await complete(f, await claim(f), 'failed').expect(200); recoverRemoteWorkflows(); recoverRemoteWorkflows();
      expect((await read(f, run)).status).toBe('failed'); expect(tasks(run)).toHaveLength(1);
    }
    const f = await fixture(), run = await start(f, await create(f, [remote({ retry: policy({ backoff_seconds: 0 }) })]));
    for (let n = 0; n < 2; n++) {
      await complete(f, await claim(f), 'failed').expect(200); recoverRemoteWorkflows(); recoverRemoteWorkflows();
    }
    const final = await read(f, run);
    expect(final.status).toBe('failed'); expect(final.step_state[0].attempt_history).toHaveLength(2); expect(tasks(run)).toHaveLength(2);
  });

  it('holds the map item slot during backoff and applies the failure threshold only after retries are exhausted', async () => {
    const f = await fixture(), wf = await create(f, [{ id: 'batch', type: 'map', items: [0, 1], max_concurrency: 1, failure_threshold: 1, step: remote() }]);
    const run = await start(f, wf);
    await complete(f, await claim(f), 'failed').expect(200); recoverRemoteWorkflows();
    expect(tasks(run)).toHaveLength(1); expect((await read(f, run)).step_state[0].map_progress).toMatchObject({ active: 1, failed: 0 });
    due(run); recoverRemoteWorkflows(); await complete(f, await claim(f), 'failed').expect(200); recoverRemoteWorkflows();
    expect(tasks(run)).toHaveLength(3);
    await complete(f, await claim(f)).expect(200); recoverRemoteWorkflows();
    const final = await read(f, run);
    expect(final.status).toBe('completed'); expect(Object.keys(final.outputs)).toEqual(['batch']);
    expect(final.outputs.batch.map((item: Row) => item.status)).toEqual(['failed', 'completed']);
    expect(final.step_state[1]).toMatchObject({ status: 'failed', failure_tolerated: true, attempt: 2 });
    expect(final.step_state[1].attempt_history).toHaveLength(2);
  });

  it('does not resume cancelled or expired workflows while waiting for a retry', async () => {
    for (const stop of ['cancel', 'deadline']) {
      const f = await fixture(), run = await start(f, await create(f, [remote()], { timeouts: { instance_seconds: 600 } }));
      await complete(f, await claim(f), 'failed').expect(200); recoverRemoteWorkflows();
      if (stop === 'cancel') await post(f, `/api/v1/workflow-runs/${run.id}/cancel`).send({}).expect(200);
      else getDb().prepare("UPDATE workflow_runs SET started_at='2000-01-01' WHERE id=?").run(run.id);
      closeDb(); recoverInterruptedWork(); due(run); recoverRemoteWorkflows();
      const final = await read(f, run);
      expect(final.status).toBe(stop === 'cancel' ? 'cancelled' : 'failed'); expect(final.pending_retries).toEqual([]); expect(tasks(run)).toHaveLength(1);
    }
  });

  it('rechecks executor identity and worker grants during backoff', async () => {
    for (const change of ['revision', 'worker_scope', 'worker_revoke']) {
      const f = await fixture(), run = await start(f, await create(f));
      await complete(f, await claim(f), 'failed').expect(200); recoverRemoteWorkflows();
      if (change === 'revision') getDb().prepare("UPDATE agent_executors SET revision='changed' WHERE id=?").run(f.executor.id);
      if (change === 'worker_scope') getDb().prepare("UPDATE agent_connections SET collection_ids_json='[]' WHERE id=?").run(f.credentials.connection_id);
      if (change === 'worker_revoke') getDb().prepare('UPDATE agent_connections SET revoked_at=? WHERE id=?').run(nowIso(), f.credentials.connection_id);
      recoverRemoteWorkflows(); expect((await read(f, run)).status).toBe('failed'); expect(tasks(run)).toHaveLength(1);
    }
  });

  it('never counts a worker permission failure as an allowed map failure, including simultaneous lease expiry', async () => {
    const f = await fixture(), run = await start(f, await create(f, [{ id: 'batch', type: 'map', items: [0, 1], failure_threshold: 2, step: remote() }]));
    const first = await claim(f);
    getDb().prepare("UPDATE agent_delegations SET lease_expires_at='2000-01-01' WHERE task_id=?").run(first.job.task_id);
    getDb().prepare('UPDATE agent_connections SET revoked_at=? WHERE id=?').run(nowIso(), f.credentials.connection_id);
    recoverRemoteWorkflows(); const final = await read(f, run);
    expect(final.status).toBe('failed'); expect(final.step_state.some((state: Row) => state.failure_tolerated)).toBe(false); expect(tasks(run)).toHaveLength(1);
  });

  it('charges quota per submitted attempt and rolls back task creation when saving the retry cursor fails', async () => {
    const f = await fixture(); quotaService.setQuota({ tenantId: 'acme', dimension: 'principal', dimensionId: f.userId, metric: 'calls', limit: 2, windowSeconds: 3600 });
    const run = await start(f, await create(f, [remote({ retry: policy({ max_attempts: 3, backoff_seconds: 0 }) })]));
    for (let n = 0; n < 2; n++) { await complete(f, await claim(f), 'failed').expect(200); recoverRemoteWorkflows(); recoverRemoteWorkflows(); }
    expect((await read(f, run)).status).toBe('failed'); expect(tasks(run)).toHaveLength(2); expect(calls(f)).toBe(2);
    const other = await fixture(), interrupted = await start(other, await create(other));
    await complete(other, await claim(other), 'failed').expect(200); recoverRemoteWorkflows(); due(interrupted);
    getDb().exec(`CREATE TRIGGER fail_retry_cursor BEFORE UPDATE OF step_state_json ON workflow_runs
      WHEN NEW.id='${interrupted.id}' AND json_extract(NEW.step_state_json,'$[0].status')='waiting_agent' AND json_extract(NEW.step_state_json,'$[0].attempt')=2
      BEGIN SELECT RAISE(ABORT,'retry cursor storage failed'); END;`);
    try { recoverRemoteWorkflows(); } finally { getDb().exec('DROP TRIGGER fail_retry_cursor'); }
    expect((await read(other, interrupted)).status).toBe('failed'); expect(tasks(interrupted)).toHaveLength(1); expect(calls(other)).toBe(1);
  });

  it('uses the same persisted retry state and immutable task lineage through MCP and REST Agent calls', async () => {
    const f = await fixture(), agent = createAgentConnection(f.principal, { name: '업무 Agent', scopes: ['knowledge:read', 'workflows:write', 'workflows:execute', 'tasks:execute'] });
    const mcp = async (name: string, args: Row) => {
      const response = await request(app).post('/mcp').set('Authorization', `Bearer ${agent.access_token}`)
        .send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }).expect(200);
      expect(response.body.error, JSON.stringify(response.body)).toBeUndefined(); expect(response.body.result.isError).toBe(false);
      return response.body.result.structuredContent.data;
    };
    const wf = await mcp('workflow.create', { definition: definition([{ id: 'research', type: 'tool', tool: 'agent.delegate', retry: policy(),
      arguments: { target_profile: 'general', mode: 'analysis', objective: '연결된 Agent의 조사' } }]), request_key: id('save') });
    const run = await mcp('workflow.start', { workflow_id: wf.id, request_key: id('run') });
    await complete(f, await claim(f), 'failed').expect(200); recoverRemoteWorkflows();
    expect((await mcp('workflow.get_status', { workflow_instance_id: run.id })).pending_retries).toHaveLength(1);
    closeDb(); due(run); recoverRemoteWorkflows();
    const second = await claim(f); await complete(f, second).expect(200); recoverRemoteWorkflows();
    expect((await mcp('workflow.get_status', { workflow_instance_id: run.id })).status).toBe('completed');
    expect(tasks(run).every(task => task.principal_id === `agent:${agent.connection_id}`)).toBe(true);
    expect((await read(f, run)).step_state[0].attempt).toBe(2);
    const waiting = await mcp('workflow.start', { workflow_id: wf.id, request_key: id('run') });
    await complete(f, await claim(f), 'failed').expect(200); recoverRemoteWorkflows();
    getDb().prepare('UPDATE agent_connections SET revoked_at=? WHERE id=?').run(nowIso(), agent.connection_id);
    recoverRemoteWorkflows(); expect((await read(f, waiting)).status).toBe('failed'); expect(tasks(waiting)).toHaveLength(1);
  });

  it('rejects unsafe or malformed retry settings before execution, including nested and legacy definitions', () => {
    const bad = [null, [], { max_attempts: 0 }, { max_attempts: 11 }, { max_attempts: 1.5 }, { backoff_seconds: -1 }, { backoff_seconds: 86401 },
      { retryable_errors: ['TASK_CANCELLED'] }, { retryable_errors: ['AGENT_REPORTED_FAILURE', 'AGENT_REPORTED_FAILURE'] }, { retryable_errors: '*' }, { unknown: true }];
    for (const retry of bad) expect(validateWorkflowDefinition(definition([remote({ retry })])).valid, JSON.stringify(retry)).toBe(false);
    const unsafe = [remote({ mode: 'external_action', executor_id: 'x', executor_revision: 'y' }), remote({ approval_policy: 'manual' }),
      { id: 'local', type: 'tool', tool: 'local.test', retry: policy() }, { id: 'input', type: 'manual', assignee_role: 'requester', retry: policy() },
      { id: 'batch', type: 'map', items: [], step: remote(), retry: policy() }];
    for (const step of unsafe) {
      expect(validateWorkflowDefinition(definition([step])).valid, JSON.stringify(step)).toBe(false);
      expect(validateWorkflowDefinition({ version: '1.0.0', title: 'legacy', steps: [step] }).valid).toBe(false);
    }
    expect(validateWorkflowDefinition(definition([{ id: 'batch', type: 'map', items: [], step: remote({ retry: { max_attempts: 10, backoff_seconds: 86400 } }) }])).valid).toBe(true);
  });
});

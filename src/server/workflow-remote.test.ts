import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from './app.js';
import { createAgentConnection } from './agent-auth.js';
import { config } from './config.js';
import { closeDb, getDb } from './db.js';
import { id, nowIso } from './id.js';
import { createLocalSession } from './local-auth.js';
import { recoverInterruptedWork } from './recovery.js';
import { quotaService } from './quota.js';
import { registerStepExecutor } from './workflow-runtime.js';
import { recoverRemoteWorkflows } from './workflows.js';
import { resolveWorkflowValue } from './workflow-bindings.js';
import type { Principal } from '../shared/types.js';

type Row = Record<string, any>;
const app = createApp(), origin = 'https://workflows.example';
const previous = { authMode: config.authMode, publicOrigin: config.publicOrigin, mcpAllowedOrigins: config.mcpAllowedOrigins };
beforeAll(() => Object.assign(config, { authMode: 'local', publicOrigin: origin, mcpAllowedOrigins: [origin] }));
afterAll(() => Object.assign(config, previous));
function account() {
  const userId = id('workflow_user');
  const principal: Principal = { tenantId: 'acme', principalId: userId, displayName: 'Workflow 요청자', locale: 'ko-KR',
    roles: ['employee', 'knowledge-curator'], collectionIds: [id('workflow_collection')], projectIds: [], clearance: 'internal' };
  getDb().prepare(`INSERT INTO local_users (id,tenant_id,username,email,display_name,password_hash,roles_json,collection_ids_json,project_ids_json,
    clearance,status,created_at,updated_at) VALUES (?,'acme',?,?,'Workflow 요청자','test-only',?,?,'[]','internal','active',?,?)`)
    .run(userId, userId, `${userId}@example.test`, JSON.stringify(principal.roles), JSON.stringify(principal.collectionIds), nowIso(), nowIso());
  return { principal, cookie: `paikp_session=${createLocalSession(userId).token}` };
}
async function fixture(modes = ['analysis']) {
  const shared = account();
  const credentials = createAgentConnection(shared.principal, { name: 'Workflow 실행기', scopes: ['knowledge:read', 'tasks:execute'] });
  const registered = await request(app).post('/api/v1/agent-executors').set('Origin', origin).set('Cookie', shared.cookie)
    .send({ connection_id: credentials.connection_id, profile: 'general', modes }).expect(201);
  return { ...shared, credentials, executor: registered.body, auth: `Bearer ${credentials.access_token}` };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
const remote = (extra: Row = {}) => ({ id: 'research', type: 'agent', runtime: 'remote', profile: 'general', objective: '자료를 조사한다.', mode: 'analysis', ...extra });
const humanPost = (f: { cookie: string }, url: string) => request(app).post(url).set('Origin', origin).set('Cookie', f.cookie);
async function create(f: Fixture, steps: Row[] = [remote()], extra: Row = {}) {
  const body = { workflow_id: id('wf'), version: '1.0.0', title: '범용 원격 작업', steps, ...extra };
  return (await humanPost(f, '/api/v1/workflows').send(body).expect(201)).body;
}
async function start(f: Fixture, wf: Row, body: Row = {}) {
  return (await humanPost(f, `/api/v1/workflows/${wf.id}/execute`).send({ request_key: id('workflow_request'), ...body }).expect(201)).body;
}
const read = (f: { cookie: string }, runId: string) => request(app).get(`/api/v1/workflow-runs/${runId}`).set('Cookie', f.cookie);
const worker = (f: Fixture, action: string, body: Row) => request(app).post(`/api/v1/agent-executors/${f.executor.id}/${action}`).set('Authorization', f.auth).send(body);
async function claim(f: Fixture) {
  const key = crypto.randomUUID(), response = await worker(f, 'claim', { claim_key: key }).expect(200);
  return { key, task: response.body.task };
}
async function complete(f: Fixture, job: Awaited<ReturnType<typeof claim>>, extra: Row = {}) {
  return worker(f, 'complete', { task_id: job.task.task_id, claim_key: job.key,
    result: { outcome: 'succeeded', summary: '원격 처리 결과', artifacts: [{ name: '결과', media_type: 'text/plain', content: '실행 결과 본문' }], ...extra } }).expect(200);
}
const taskCount = (runId: string) => Number(getDb().prepare('SELECT count(*) AS n FROM tasks WHERE run_id=?').get(runId)?.n);

describe('durable remote workflows', () => {
  it('waits for real remote results, follows dependencies, binds values, survives database reopen, and pins the original definition', async () => {
    const f = await fixture();
    let localExecutions = 0;
    const unregister = registerStepExecutor('tool:workflow.test_sink', (_context, step) => {
      localExecutions += 1; return { summary: (step.inputs as Row).summary, verified: false };
    });
    try {
      const wf = await create(f, [
        remote({ id: 'summarize', depends_on: ['research'], objective: '정리: ${steps.research.output.summary}',
          inputs: { prior: '${steps.research.output.data.artifacts}', payload: '${inputs.payload}' } }),
        remote({ depends_on: [], inputs: { payload: '${inputs.payload}' }, expected_outputs: ['조사 기록'] }),
        { id: 'save', type: 'tool', tool: 'workflow.test_sink', depends_on: ['summarize'], inputs: { summary: '${steps.summarize.output.summary}' } },
      ], { inputs_schema: { type: 'object', required: ['payload'], properties: { payload: { type: 'object' } } } });
      expect(wf.steps.map((step: Row) => step.id)).toEqual(['research', 'summarize', 'save']);
      const run = await start(f, wf, { inputs: { payload: { count: 3 } } });
      expect(run).toMatchObject({ status: 'running', pending_agent: { step_id: 'research', status: 'waiting_agent' } });
      recoverRemoteWorkflows(); recoverRemoteWorkflows();
      expect(taskCount(run.id)).toBe(1);
      const first = await claim(f);
      expect(first.task.inputs.payload).toEqual({ count: 3 });
      expect(localExecutions).toBe(0);
      getDb().prepare("UPDATE workflows SET version='9.0.0',definition_json=? WHERE id=?")
        .run(JSON.stringify({ ...wf, version: '9.0.0', steps: [remote({ objective: '변경된 정의는 실행되면 안 된다.' })] }), wf.id);
      closeDb(); recoverInterruptedWork(); recoverRemoteWorkflows();
      expect((await read(f, run.id).expect(200)).body.pending_agent.task_id).toBe(first.task.task_id);
      await complete(f, first); await complete(f, first);
      recoverRemoteWorkflows(); recoverRemoteWorkflows();
      const second = await claim(f);
      expect(second.task.objective).toBe('정리: 원격 처리 결과');
      expect(second.task.inputs).toMatchObject({ payload: { count: 3 }, prior: [{ content: '실행 결과 본문' }] });
      expect(taskCount(run.id)).toBe(2);
      await complete(f, second, { summary: '최종 산출물' });
      closeDb(); recoverInterruptedWork(); recoverRemoteWorkflows(); recoverRemoteWorkflows();
      const completed = (await read(f, run.id).expect(200)).body;
      expect(completed).toMatchObject({ status: 'completed', workflow_version: '1.0.0', pending_agent: null,
        outputs: { research: { status: 'completed', data: { verification: 'agent_reported' } }, save: { summary: '최종 산출물', verified: false } },
        verification: { passed: true, policy_check: { value: { knowledge_verified: false } } } });
      expect(localExecutions).toBe(1);
      getDb().prepare("UPDATE workflow_runs SET status='verifying' WHERE id=?").run(run.id);
      closeDb(); recoverInterruptedWork(); recoverRemoteWorkflows();
      expect((await read(f, run.id).expect(200)).body.status).toBe('completed');
      expect(localExecutions).toBe(1);
      expect(completed.knowledge_candidates.every((item: Row) => item.knowledge_status === 'candidate')).toBe(true);
      const handoff = (await humanPost(f, `/api/v1/workflow-runs/${run.id}/handoff`).send({}).expect(201)).body;
      expect(handoff.completed_steps).toHaveLength(3);
      expect(handoff.remaining_steps).toEqual([]);
    } finally { unregister(); }
  });

  it('replays a lost run receipt without new tasks and rejects conflicting keys and injected outputs', async () => {
    const f = await fixture(), wf = await create(f), key = id('request');
    const run = await start(f, wf, { request_key: key, inputs: { topic: '범용' } });
    expect((await start(f, wf, { request_key: key, inputs: { topic: '범용' } })).id).toBe(run.id);
    expect(taskCount(run.id)).toBe(1);
    await humanPost(f, `/api/v1/workflows/${wf.id}/execute`).send({ request_key: key, inputs: { topic: '다른 작업' } }).expect(409);
    await humanPost(f, `/api/v1/workflows/${wf.id}/execute`).send({}).expect(400);
    await humanPost(f, `/api/v1/workflows/${wf.id}/execute`).send({ request_key: id('request'), outputs: { research: { status: 'completed' } } }).expect(400);
    const job = await claim(f); await complete(f, job); recoverRemoteWorkflows();
    await humanPost(f, `/api/v1/workflow-runs/${run.id}/verify`).send({ outputs: { research: 'forged' }, policy_check: true }).expect(400);
  });

  it('binds an external action approval to its saved input and executor, then consumes it once', async () => {
    const f = await fixture(['analysis', 'external_action']);
    const wf = await create(f, [remote({ mode: 'external_action', executor_id: f.executor.id, executor_revision: f.executor.revision })]);
    const run = await start(f, wf), approvalId = run.pending_approval.approval_id;
    expect(taskCount(run.id)).toBe(0);
    closeDb(); recoverInterruptedWork(); recoverRemoteWorkflows();
    expect((await claim(f)).task).toBeNull();
    await humanPost(f, `/api/v1/workflow-runs/${run.id}/resume`).send({}).expect(409);
    await humanPost(account(), `/api/v1/approvals/${approvalId}/decision`).send({ decision: 'approved', reason: '외부 작업의 입력과 실행기를 검토함' }).expect(200);
    recoverRemoteWorkflows(); recoverRemoteWorkflows();
    expect(taskCount(run.id)).toBe(1);
    expect(getDb().prepare('SELECT status FROM approvals WHERE id=?').get(approvalId)?.status).toBe('executed');
    const job = await claim(f); expect(job.task.mode).toBe('external_action');
    await complete(f, job); recoverRemoteWorkflows();
    expect((await read(f, run.id).expect(200)).body.status).toBe('completed');
    expect((await humanPost(f, `/api/v1/workflow-runs/${run.id}/resume`).send({ approval_id: approvalId }).expect(200)).body.status).toBe('completed');
    expect(taskCount(run.id)).toBe(1);
  });

  it('never dispatches after an approval rejection or executor revision change', async () => {
    for (const reject of [true, false]) {
      const f = await fixture(['external_action']), wf = await create(f, [remote({ mode: 'external_action', executor_id: f.executor.id, executor_revision: f.executor.revision })]);
      const run = await start(f, wf);
      await humanPost(account(), `/api/v1/approvals/${run.pending_approval.approval_id}/decision`)
        .send({ decision: reject ? 'rejected' : 'approved', reason: '검토 결과' }).expect(200);
      if (!reject) await request(app).patch(`/api/v1/agent-executors/${f.executor.id}`).set('Cookie', f.cookie).set('Origin', origin)
        .send({ enabled: false, revision: f.executor.revision }).expect(200);
      recoverRemoteWorkflows();
      expect((await read(f, run.id).expect(200)).body.status).toBe('failed');
      expect(taskCount(run.id)).toBe(0);
    }
  });

  it('does not advance past failed, cancelled, or expired remote tasks', async () => {
    for (const outcome of ['failed', 'cancelled', 'expired']) {
      const f = await fixture(), wf = await create(f, [remote(), remote({ id: 'next' })]);
      const run = await start(f, wf), job = await claim(f);
      if (outcome === 'failed') await complete(f, job, { outcome: 'failed' });
      else if (outcome === 'cancelled') await humanPost(f, `/api/v1/tasks/${job.task.task_id}/cancel`).send({}).expect(200);
      else getDb().prepare("UPDATE agent_delegations SET lease_expires_at='2000-01-01' WHERE task_id=?").run(job.task.task_id);
      recoverRemoteWorkflows(); recoverRemoteWorkflows();
      const stored = (await read(f, run.id).expect(200)).body;
      expect(stored.status).toBe('failed'); expect(stored.step_state[1].status).toBe('pending');
      expect(taskCount(run.id)).toBe(1);
      expect((await claim(f)).task).toBeNull();
    }
  });

  it('enforces owner access through REST and MCP and stops background work after grants change', async () => {
    const f = await fixture(), other = account(), wf = await create(f), run = await start(f, wf);
    await read(other, run.id).expect(404);
    await humanPost(other, `/api/v1/workflow-runs/${run.id}/resume`).send({}).expect(404);
    const mcp = await humanPost(other, '/mcp').send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'workflow.get_status', arguments: { workflow_instance_id: run.id } } }).expect(200);
    expect(JSON.stringify(mcp.body)).not.toContain(run.pending_agent.task_id);
    getDb().prepare("UPDATE local_users SET collection_ids_json='[]' WHERE id=?").run(f.principal.principalId);
    recoverRemoteWorkflows();
    expect(getDb().prepare('SELECT status FROM workflow_runs WHERE id=?').get(run.id)?.status).toBe('failed');
    expect(getDb().prepare('SELECT status FROM tasks WHERE run_id=?').get(run.id)?.status).toBe('cancelled');
    expect(taskCount(run.id)).toBe(1);
  });

  it('does not replay an interrupted local side effect', async () => {
    const f = await fixture(), wf = await create(f, [remote(), { id: 'write', type: 'tool', tool: 'workflow.uncertain' }]);
    const run = await start(f, wf), job = await claim(f);
    await complete(f, job);
    getDb().prepare('UPDATE workflow_runs SET step_state_json=? WHERE id=?')
      .run(JSON.stringify([{ step_id: 'research', status: 'completed' }, { step_id: 'write', status: 'running' }]), run.id);
    let ran = false;
    const unregister = registerStepExecutor('tool:workflow.uncertain', () => { ran = true; return {}; });
    try { closeDb(); recoverInterruptedWork(); recoverRemoteWorkflows(); expect(ran).toBe(false);
      expect((await read(f, run.id).expect(200)).body).toMatchObject({ status: 'failed', error: expect.stringContaining('로컬 단계') });
    } finally { unregister(); }
  });

  it('keeps prior result access provenance when only a summary is passed to a narrower worker', async () => {
    const f = await fixture();
    const narrow = createAgentConnection(f.principal, { name: '좁은 실행기', scopes: ['knowledge:read', 'tasks:execute'], collection_ids: [] });
    await humanPost(f, '/api/v1/agent-executors').send({ connection_id: narrow.connection_id, profile: 'narrow', modes: ['analysis'] }).expect(201);
    const wf = await create(f, [remote(), remote({ id: 'next', profile: 'narrow', inputs: { text: '${steps.research.output.summary}' } })]);
    const run = await start(f, wf), job = await claim(f);
    await complete(f, job); recoverRemoteWorkflows();
    expect(taskCount(run.id)).toBe(1);
    expect((await read(f, run.id).expect(200)).body).toMatchObject({ status: 'failed', error: expect.stringContaining('모두 읽을 수') });
  });

  it('rejects unsafe/missing references, unsupported gates and invalid input/output schemas', async () => {
    const f = await fixture();
    for (const step of [remote({ inputs: { x: '${inputs.constructor}' } }), remote({ inputs: { x: '${process.env.SECRET}' } }),
      remote({ inputs: { x: '${steps.research.output}' } }), remote({ mode: undefined }), remote({ conditions: [true] })]) {
      await humanPost(f, '/api/v1/workflows').send({ version: '1.0.0', title: 'invalid', steps: [step] }).expect(400);
    }
    const wf = await create(f, [remote({ inputs: { missing: '${inputs.missing}' } })]);
    const run = await start(f, wf); expect(run.status).toBe('failed'); expect(taskCount(run.id)).toBe(0);
    const schema = await create(f, [remote()], { inputs_schema: { type: 'object', required: ['topic'] } });
    await humanPost(f, `/api/v1/workflows/${schema.id}/execute`).send({ request_key: id('request'), inputs: {} }).expect(400);
    const output = await create(f, [remote()], { outputs_schema: { type: 'object', required: ['missing_field'] } });
    const badOutput = await start(f, output), job = await claim(f); await complete(f, job); recoverRemoteWorkflows();
    expect((await read(f, badOutput.id).expect(200)).body).toMatchObject({ status: 'failed', verification: { passed: false } });
    expect(resolveWorkflowValue('${steps.done.output.text}', {}, { done: { text: '${process.env.SECRET}' } }, 'run')).toBe('${process.env.SECRET}');
  });

  it('charges the existing call quota once per dispatched step and stops before exceeding it', async () => {
    const f = await fixture();
    quotaService.setQuota({ tenantId: 'acme', dimension: 'principal', dimensionId: f.principal.principalId, metric: 'calls', limit: 1, windowSeconds: 3600 });
    const wf = await create(f, [remote(), remote({ id: 'next' })]), key = id('quota_request');
    const run = await start(f, wf, { request_key: key });
    expect((await start(f, wf, { request_key: key })).id).toBe(run.id);
    const job = await claim(f); await complete(f, job); recoverRemoteWorkflows();
    expect((await read(f, run.id).expect(200)).body).toMatchObject({ status: 'failed', error: expect.stringContaining('call window') });
    expect(taskCount(run.id)).toBe(1);
    expect(getDb().prepare("SELECT SUM(call_count) AS n FROM usage_counters WHERE dimension='principal' AND dimension_id=?")
      .get(f.principal.principalId)?.n).toBe(1);
  });
});

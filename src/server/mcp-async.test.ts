import { beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from './app.js';
import { getDb } from './db.js';
import { nowIso } from './id.js';
import { seedIfEmpty } from './seed.js';

type Headers = Record<string, string>;
type JsonRecord = Record<string, any>;

const app = createApp();

function principal(principalId: string): Headers {
  return {
    'x-principal-id': principalId,
    'x-clearance': 'restricted',
    'x-collections': 'col_policies,col_projects,col_product,col_security',
    'x-projects': 'prj_atlas,prj_portable,prj_nebula',
    'x-roles': 'employee,knowledge-curator',
  };
}

function registerHermes(principalId: string): void {
  const timestamp = nowIso();
  getDb().prepare(`INSERT INTO agent_registry
    (id, tenant_id, name, agent_type, profile, credential_ref, status, default_scope_json, callback_metadata_json, created_at, updated_at)
    VALUES (?, 'acme', ?, 'hermes-orchestrator', 'knowledge-orchestrator', ?, 'active', '{}', '{}', ?, ?)`)
    .run(principalId, `Hermes test ${principalId}`, `test:${principalId}`, timestamp, timestamp);
}

async function createSession(headers: Headers, profile: 'knowledge-orchestrator' | 'knowledge-reader'): Promise<string> {
  const response = await request(app)
    .post('/api/v1/sessions')
    .set(headers)
    .set('idempotency-key', `test-${crypto.randomUUID()}`)
    .send({ objective: `MCP orchestration ${crypto.randomUUID()}`, profile })
    .expect(201);
  return String(response.body.session_id);
}

async function rawToolCall(headers: Headers, name: string, args: JsonRecord): Promise<JsonRecord> {
  const response = await request(app).post('/mcp').set(headers).send({
    jsonrpc: '2.0',
    id: crypto.randomUUID(),
    method: 'tools/call',
    params: { name, arguments: args },
  }).expect(200);
  return response.body as JsonRecord;
}

async function callTool(headers: Headers, name: string, args: JsonRecord): Promise<JsonRecord> {
  const body = await rawToolCall(headers, name, args);
  expect(body.error, JSON.stringify(body.error)).toBeUndefined();
  return body.result.structuredContent as JsonRecord;
}

async function listTools(headers: Headers, sessionId: string): Promise<string[]> {
  const response = await request(app).post('/mcp').set(headers).send({
    jsonrpc: '2.0',
    id: crypto.randomUUID(),
    method: 'tools/list',
    params: { session_id: sessionId },
  }).expect(200);
  expect(response.body.error, JSON.stringify(response.body.error)).toBeUndefined();
  return (response.body.result.tools as JsonRecord[]).map((tool) => String(tool.name));
}

async function waitForTask(headers: Headers, sessionId: string, taskId: string): Promise<JsonRecord> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const response = await callTool(headers, 'task.status', { session_id: sessionId, task_id: taskId });
    const task = response.data as JsonRecord;
    expect(Number(task.progress)).toBeGreaterThanOrEqual(0);
    expect(Number(task.progress)).toBeLessThanOrEqual(100);
    if (['succeeded', 'failed', 'cancelled'].includes(String(task.status))) return task;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`Task ${taskId} did not reach a terminal state.`);
}

beforeAll(async () => { await seedIfEmpty(); });

describe('MCP gateway orchestration', () => {
  it('MCP-007 submits a knowledge.search task, reports progress, returns its result, and rejects finished cancellation', async () => {
    const headers = principal(`user_async_success_${crypto.randomUUID()}`);
    registerHermes(headers['x-principal-id']);
    const sessionId = await createSession(headers, 'knowledge-orchestrator');
    const submitted = await callTool(headers, 'task.submit', {
      session_id: sessionId,
      tool: 'knowledge.search',
      args: { query: 'Atlas', max_results: 5 },
    });

    expect(submitted).toMatchObject({
      status: 'queued',
      task_id: expect.stringMatching(/^tsk_/),
      data: {
        task_id: expect.stringMatching(/^tsk_/),
        status: 'queued',
        progress: 0,
      },
    });
    const taskId = String(submitted.data.task_id);
    expect(submitted.task_id).toBe(taskId);

    const terminal = await waitForTask(headers, sessionId, taskId);
    expect(terminal).toMatchObject({ task_id: taskId, status: 'succeeded', progress: 100 });

    const completed = await callTool(headers, 'task.result', { session_id: sessionId, task_id: taskId });
    expect(completed.data).toMatchObject({
      task_id: taskId,
      status: 'succeeded',
      result: {
        status: 'succeeded',
        data: { results: expect.any(Array) },
      },
    });
    expect(completed.data.result.data.results.length).toBeGreaterThan(0);

    const row = getDb().prepare(`SELECT tenant_id, tool, args_json, status, progress, result_json
      FROM tasks WHERE id = ?`).get(taskId) as JsonRecord;
    expect(row).toMatchObject({ tenant_id: 'acme', tool: 'knowledge.search', status: 'succeeded', progress: 100 });
    expect(JSON.parse(String(row.args_json))).toMatchObject({ query: 'Atlas', max_results: 5 });
    expect(JSON.parse(String(row.result_json))).toMatchObject({ status: 'succeeded' });

    const invalidCancel = await rawToolCall(headers, 'task.cancel', { session_id: sessionId, task_id: taskId });
    expect(invalidCancel.error).toMatchObject({ data: { code: 'TASK_STATE_INVALID' } });
  });

  it('MCP-007 returns an RFC 9457 problem for unfinished results and cancels queued work exactly once', async () => {
    const headers = principal(`user_async_cancel_${crypto.randomUUID()}`);
    registerHermes(headers['x-principal-id']);
    const sessionId = await createSession(headers, 'knowledge-orchestrator');
    const submitted = await callTool(headers, 'task.submit', {
      session_id: sessionId,
      tool: 'knowledge.search',
      args: { query: 'queued cancellation test' },
    });
    const taskId = String(submitted.data.task_id);

    const unfinished = await rawToolCall(headers, 'task.result', { session_id: sessionId, task_id: taskId });
    expect(unfinished.error).toMatchObject({
      data: {
        type: 'https://errors.paikp.local/task-not-finished',
        title: expect.any(String),
        status: 409,
        code: 'TASK_NOT_FINISHED',
        detail: expect.any(String),
      },
    });

    const cancelled = await callTool(headers, 'task.cancel', { session_id: sessionId, task_id: taskId });
    expect(cancelled.data).toMatchObject({ task_id: taskId, status: 'cancelled' });
    expect((getDb().prepare('SELECT status FROM tasks WHERE tenant_id = ? AND id = ?')
      .get('acme', taskId) as JsonRecord).status).toBe('cancelled');

    const repeated = await rawToolCall(headers, 'task.cancel', { session_id: sessionId, task_id: taskId });
    expect(repeated.error).toMatchObject({ data: { code: 'TASK_STATE_INVALID' } });
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect((getDb().prepare('SELECT status FROM tasks WHERE tenant_id = ? AND id = ?')
      .get('acme', taskId) as JsonRecord).status).toBe('cancelled');
  });

  it('MCP-014 groups direct tool calls and async tasks under one run and completes it with a summary', async () => {
    const headers = principal(`user_agent_run_${crypto.randomUUID()}`);
    registerHermes(headers['x-principal-id']);
    const sessionId = await createSession(headers, 'knowledge-orchestrator');
    const started = await callTool(headers, 'run.start', {
      session_id: sessionId,
      objective: 'Group direct and asynchronous Atlas searches',
    });
    expect(started.data).toMatchObject({ run_id: expect.stringMatching(/^run_/), status: 'running' });
    const runId = String(started.data.run_id);

    const direct = await callTool(headers, 'knowledge.search', {
      session_id: sessionId,
      run_id: runId,
      query: 'Atlas',
      max_results: 3,
    });
    expect(direct).toMatchObject({ status: 'succeeded', invocation_id: expect.stringMatching(/^inv_/) });

    const submitted = await callTool(headers, 'task.submit', {
      session_id: sessionId,
      run_id: runId,
      tool: 'knowledge.search',
      args: { query: 'Atlas risk', max_results: 3 },
    });
    const taskId = String(submitted.data.task_id);
    expect((await waitForTask(headers, sessionId, taskId)).status).toBe('succeeded');

    const status = await callTool(headers, 'run.status', { session_id: sessionId, run_id: runId });
    expect(status.data).toMatchObject({
      run_id: runId,
      status: 'running',
      tool_calls: expect.any(Array),
      tasks: expect.any(Array),
    });
    expect((status.data.tool_calls as JsonRecord[]).some((call) =>
      String(call.tool_name ?? call.tool) === 'knowledge.search' && String(call.status) === 'succeeded')).toBe(true);
    expect((status.data.tasks as JsonRecord[]).some((task) =>
      String(task.task_id ?? task.id) === taskId && String(task.status) === 'succeeded')).toBe(true);

    const recorded = getDb().prepare(`SELECT run_id, tool_name, status FROM tool_calls
      WHERE tenant_id = ? AND id = ?`).get('acme', direct.invocation_id) as JsonRecord;
    expect(recorded).toMatchObject({ run_id: runId, tool_name: 'knowledge.search', status: 'succeeded' });

    const summary = 'Direct and asynchronous searches completed with evidence.';
    const completed = await callTool(headers, 'run.complete', { session_id: sessionId, run_id: runId, summary });
    expect(completed.data).toMatchObject({ run_id: runId, status: 'completed', summary });

    const finalStatus = await callTool(headers, 'run.status', { session_id: sessionId, run_id: runId });
    expect(finalStatus.data).toMatchObject({ run_id: runId, status: 'completed', summary });
    expect(finalStatus.data.tool_calls).toEqual(expect.any(Array));
    expect(finalStatus.data.tasks).toEqual(expect.any(Array));
  });

  it('MCP-009 exposes Hermes orchestration tools while a knowledge-reader session cannot discover or call them', async () => {
    const unregistered = principal(`user_unregistered_orchestrator_${crypto.randomUUID()}`);
    const rejectedProfile = await request(app)
      .post('/api/v1/sessions')
      .set(unregistered)
      .set('idempotency-key', `test-${crypto.randomUUID()}`)
      .send({ objective: 'Unregistered Hermes escalation', profile: 'knowledge-orchestrator' })
      .expect(403);
    expect(rejectedProfile.body).toMatchObject({ status: 403, code: 'PROFILE_NOT_ALLOWED' });

    const headers = principal(`user_hermes_profile_${crypto.randomUUID()}`);
    registerHermes(headers['x-principal-id']);
    const hermes = getDb().prepare(`SELECT agent_type, profile, status FROM agent_registry
      WHERE tenant_id = ? AND id = ? AND agent_type = 'hermes-orchestrator'`).get('acme', headers['x-principal-id']) as JsonRecord;
    expect(hermes).toMatchObject({ agent_type: 'hermes-orchestrator', profile: 'knowledge-orchestrator', status: 'active' });

    const hermesSessionId = await createSession(headers, 'knowledge-orchestrator');
    const readerSessionId = await createSession(headers, 'knowledge-reader');
    const hermesTools = await listTools(headers, hermesSessionId);
    expect(hermesTools).toEqual(expect.arrayContaining([
      'knowledge.search',
      'knowledge.ask',
      'document.find_related',
      'workflow.plan',
      'workflow.simulate',
      'agent.delegate',
      'task.submit',
      'task.status',
      'task.cancel',
      'task.result',
      'run.start',
      'run.status',
      'run.complete',
    ]));
    for (const mutatingTool of ['wiki.generate_draft', 'faq.generate_draft', 'memory.create_handoff', 'approval.request']) {
      expect(hermesTools).not.toContain(mutatingTool);
    }

    const readerTools = await listTools(headers, readerSessionId);
    expect(readerTools).not.toContain('task.submit');
    expect(readerTools).not.toContain('run.start');

    const started = await callTool(headers, 'run.start', {
      session_id: hermesSessionId,
      objective: 'Hermes profile callable-tool proof',
    });
    const runId = String(started.data.run_id);
    const submitted = await callTool(headers, 'task.submit', {
      session_id: hermesSessionId,
      run_id: runId,
      tool: 'knowledge.search',
      args: { query: 'Atlas', max_results: 2 },
    });
    await waitForTask(headers, hermesSessionId, String(submitted.data.task_id));
    await callTool(headers, 'run.complete', {
      session_id: hermesSessionId,
      run_id: runId,
      summary: 'Hermes profile invocation completed.',
    });

    const deniedTask = await rawToolCall(headers, 'task.submit', {
      session_id: readerSessionId,
      tool: 'knowledge.search',
      args: { query: 'Atlas' },
    });
    expect(deniedTask.error).toMatchObject({ data: { code: 'TOOL_NOT_VISIBLE' } });

    const deniedRun = await rawToolCall(headers, 'run.start', {
      session_id: readerSessionId,
      objective: 'Reader profile must not orchestrate',
    });
    expect(deniedRun.error).toMatchObject({ data: { code: 'TOOL_NOT_VISIBLE' } });
  });
});

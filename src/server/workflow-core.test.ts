import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createApp } from './app.js';
import { adapterRegistry } from './adapters.js';
import { createAgentConnection, refreshAgentCredential } from './agent-auth.js';
import { AuthorizationService } from './authz.js';
import { config } from './config.js';
import { closeDb, getDb } from './db.js';
import { factVerifier, verifyProposedClaims } from './fact-verifier.js';
import { id, nowIso } from './id.js';
import { ingestDocument } from './ingest.js';
import { createLocalSession, getActiveLocalAccount } from './local-auth.js';
import { getToolCatalog } from './mcp.js';
import { getEffectiveOntology, rollbackOntology } from './ontology.js';
import { ProviderError } from './providers.js';
import { answerQuestion } from './search.js';
import { getSourceProvenance, reviewSourceProvenance } from './source-provenance.js';
import { recoverTaskQueue } from './task-runtime.js';
import { recoverRemoteWorkflows } from './workflows.js';

type Row = Record<string, any>;
const app = createApp(), origin = 'https://workflow-core.example';
const previous = { authMode: config.authMode, publicOrigin: config.publicOrigin, mcpAllowedOrigins: config.mcpAllowedOrigins };
beforeAll(() => Object.assign(config, { authMode: 'local', publicOrigin: origin, mcpAllowedOrigins: [origin] }));
afterAll(() => Object.assign(config, previous));
function account(roles = ['employee','knowledge-curator']) {
  const user = id('core_user');
  getDb().prepare(`INSERT INTO local_users (id,tenant_id,username,email,display_name,password_hash,roles_json,collection_ids_json,project_ids_json,
    clearance,status,created_at,updated_at) VALUES (?,'acme',?,?,'도구 사용자','test-only',?,'["col_product","col_policies"]','[]','internal','active',?,?)`)
    .run(user, user, `${user}@example.test`, JSON.stringify(roles), nowIso(), nowIso());
  const principal = getActiveLocalAccount('acme', user)!;
  return { principal, scope: AuthorizationService.resolveScope(principal), cookie: `paikp_session=${createLocalSession(user).token}` };
}
type Owner = ReturnType<typeof account>;
const post = (owner: Owner, url: string) => request(app).post(url).set('Cookie', owner.cookie).set('Origin', origin);
const get = (owner: Owner, url: string) => request(app).get(url).set('Cookie', owner.cookie);
const core = (tool = 'knowledge.search', inputs: Row = { query: '개인정보 보존 기간', max_results: 2 }, extra: Row = {}) => ({ id: 'search', type: 'tool', runtime: 'core', tool, inputs, ...extra });
const definition = (steps: Row[], extra: Row = {}) => ({ workflow_id: id('wf'), version: '1.0.0', title: '내장 도구 흐름', runtime: 'durable', steps, ...extra });
const create = async (owner: Owner, steps: Row[], extra: Row = {}) => (await post(owner, '/api/v1/workflows').send(definition(steps, extra)).expect(201)).body;
const start = async (owner: Owner, workflow: Row, extra: Row = {}) => (await post(owner, `/api/v1/workflows/${workflow.id}/execute`).send({ request_key: id('run'), ...extra }).expect(201)).body;
const count = (runId: string) => Number(getDb().prepare('SELECT count(*) AS n FROM workflow_tool_tasks WHERE run_id=?').get(runId)?.n);
const run = (runId: string) => getDb().prepare('SELECT * FROM workflow_runs WHERE id=?').get(runId) as Row;
const tick = () => new Promise(resolve => setTimeout(resolve, 25));
async function until(predicate: () => boolean) {
  for (let i = 0; i < 160; i++) { if (predicate()) return; await tick(); }
  throw new Error('Workflow did not reach the expected state');
}
async function advance(owner: Owner, runId: string, state = 'completed') {
  await until(() => { recoverRemoteWorkflows(); return run(runId).status === state || !['planned','running','verifying'].includes(run(runId).status); });
  return (await get(owner, `/api/v1/workflow-runs/${runId}`).expect(200)).body;
}
async function source(owner: Owner) {
  const marker = id('core_instrument'), text = `${marker} 장비의 검사 주기는 17일이다.`;
  const document = await ingestDocument({ tenantId: 'acme', principalId: owner.principal.principalId, collectionId: 'col_product', title: marker,
    filename: 'core.md', mimeType: 'text/markdown', actingPrincipal: owner.principal, buffer: Buffer.from(`# ${marker}\n\n${text}`) });
  reviewSourceProvenance(owner.principal, owner.scope, document.documentId, { revision: getSourceProvenance(owner.scope, document.documentId)!.revision,
    reason: '원본 문서와 작성 주체를 확인함', trust_level: 'verified', source_class: 'primary', content_origin: 'human' });
  const evidence = getDb().prepare('SELECT e.id,f.content FROM evidence e JOIN fragments f ON f.id=e.fragment_id WHERE e.document_id=?').get(document.documentId)!;
  return { ...document, text, proposal: { target_type: 'wiki', claims: [{ id: 'interval', text, evidence: [{ evidence_id: evidence.id, document_version: 1, content_hash: document.contentHash, quote: evidence.content }] }] } };
}

describe('durable, governed Workflow tool execution', () => {
  it('resolves resource ID bindings through a remote MCP workflow without treating expressions as resource IDs', async () => {
    const owner = account(), doc = await source(owner);
    const connection = createAgentConnection(owner.principal, { name: '문서 참조 Agent', scopes: ['knowledge:read','workflows:write','workflows:execute'], collection_ids: ['col_product'] });
    const mcp = async (name: string, args: Row) => {
      const response = await request(app).post('/mcp').set('Authorization', `Bearer ${connection.access_token}`)
        .send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }).expect(200);
      expect(response.body.result?.isError, JSON.stringify(response.body)).toBe(false);
      return response.body.result.structuredContent.data;
    };
    const wf = await mcp('workflow.create', { request_key: id('create'), definition: definition([
      core('knowledge.search', { query: doc.text, max_results: 1, filters: { collection_id: 'col_product', type: 'fragment' } }),
      core('document.get', { document_id: '${steps.search.output.data.results[0].documentId}' }, { id: 'read', retry: { max_attempts: 2 } }),
    ]) });
    const first = await mcp('workflow.start', { workflow_id: wf.id, request_key: id('execute') });
    const result = await advance(owner, first.id);
    expect(result.status, JSON.stringify(result)).toBe('completed'); expect(result.outputs.read.data.id).toBe(doc.documentId);
    const remote = await mcp('workflow.get_status', { workflow_instance_id: first.id });
    expect(remote.outputs).toEqual(result.outputs);
    getDb().prepare("UPDATE documents SET security_label='restricted' WHERE id=?").run(doc.documentId);
    await get(owner, `/api/v1/workflow-runs/${first.id}`).expect(404);
    await get(owner, `/api/v1/tasks/${result.step_state[1].task_id}/result`).expect(404);
  });

  it('defers only definition expressions and still rejects hidden static references and concrete runtime IDs', async () => {
    const owner = account(), doc = await source(owner);
    getDb().prepare("UPDATE documents SET security_label='restricted' WHERE id=?").run(doc.documentId);
    await post(owner, '/api/v1/workflows').send(definition([
      core('knowledge.ask', { question: '검토', document_ids: ['${inputs.document_id}', doc.documentId] }),
    ])).expect(404);
    for (const reference of [
      { verification_json: JSON.stringify({ document_id: doc.documentId, version: '${inputs.version}' }) },
      { resource_uri: `pkp://document/${doc.documentId}/version/` + '${inputs.version}' },
    ]) await post(owner, '/api/v1/workflows').send(definition([core('knowledge.ask', { question: '검토', ...reference })])).expect(404);
    const wf = await create(owner, [core('document.get', { document_id: '${inputs.document_id}' })]);
    for (const document_id of [doc.documentId, '${inputs.another_id}']) {
      const blocked = await post(owner, `/api/v1/workflows/${wf.id}/execute`).send({ request_key: id('run'), inputs: { document_id } });
      expect(blocked.status, JSON.stringify(blocked.body)).toBe(404);
    }
    expect(Number(getDb().prepare('SELECT count(*) AS n FROM tasks WHERE principal_id=?').get(owner.principal.principalId)?.n)).toBe(0);
  });

  it('persists read-tool backoff, frozen input and task lineage across a database reopening', async () => {
    const owner = account(), questions: string[] = [];
    const restore = adapterRegistry.override('model', 'core-retry', { answer: async (question, scope) => {
      questions.push(question);
      if (questions.length === 1) throw new ProviderError('MODEL_CONNECTION_FAILED', 'Temporary model connection failure', 503);
      return answerQuestion(question, scope);
    } });
    try {
      const wf = await create(owner, [core('knowledge.ask', { question: '${inputs.question}' }, { retry: { max_attempts: 3, backoff_seconds: 60 } })]);
      const first = await start(owner, wf, { inputs: { question: '개인정보 보존 기간' } });
      await until(() => { recoverRemoteWorkflows(); return JSON.parse(run(first.id).step_state_json)[0].status === 'waiting_retry'; });
      const pending = (await get(owner, `/api/v1/workflow-runs/${first.id}`).expect(200)).body;
      expect(pending.pending_retries[0]).toMatchObject({ attempt: 1, next_attempt: 2, failure_code: 'MODEL_CONNECTION_FAILED' });
      recoverRemoteWorkflows(); expect(count(first.id)).toBe(1);
      closeDb(); recoverTaskQueue(); recoverRemoteWorkflows(); expect(count(first.id)).toBe(1);
      const state = JSON.parse(run(first.id).step_state_json); state[0].retry_at = '2000-01-01T00:00:00Z';
      getDb().prepare('UPDATE workflow_runs SET step_state_json=? WHERE id=?').run(JSON.stringify(state), first.id);
      const result = await advance(owner, first.id);
      expect(result.status, JSON.stringify(result)).toBe('completed'); expect(questions).toEqual(['개인정보 보존 기간', '개인정보 보존 기간']);
      expect(result.step_state[0].attempt_history.map((item: Row) => item.status)).toEqual(['failed','completed']);
      expect(result.pending_retries).toEqual([]); expect(count(first.id)).toBe(2);
      const tasks = getDb().prepare('SELECT t.* FROM tasks t JOIN workflow_tool_tasks l ON t.id=l.task_id WHERE l.run_id=? ORDER BY t.created_at').all(first.id) as Row[];
      expect(tasks[1].retry_of).toBe(tasks[0].id); expect(tasks[1].args_json).toBe(tasks[0].args_json);
      recoverRemoteWorkflows(); expect(count(first.id)).toBe(2);
    } finally { restore(); }
  });

  it('retries only configured transient failures and stops at the total attempt limit', async () => {
    for (const [code, retry, attempts] of [
      ['MODEL_TIMEOUT', { max_attempts: 3, backoff_seconds: 0 }, 3],
      ['MODEL_CONNECTION_FAILED', { max_attempts: 3, backoff_seconds: 0, retryable_errors: [] }, 1],
      ['MODEL_TIMEOUT', undefined, 1],
      ['MODEL_REVISION_CHANGED', { max_attempts: 3, backoff_seconds: 0 }, 1],
      ['MODEL_CITATION_INVALID', { max_attempts: 3, backoff_seconds: 0 }, 1],
      ['MODEL_HTTP_ERROR', { max_attempts: 3, backoff_seconds: 0 }, 1],
    ] as [string, Row | undefined, number][]) {
      const restore = adapterRegistry.override('model', 'core-retry-limit', { answer: async () => { throw new ProviderError(code, code, 503); } });
      try {
        const owner = account(), wf = await create(owner, [core('knowledge.ask', { question: '보존 기간' }, { retry })]);
        const first = await start(owner, wf), result = await advance(owner, first.id, 'failed');
        expect(result.status).toBe('failed'); expect(count(first.id), code).toBe(attempts);
        expect(result.step_state[0].attempt_history).toHaveLength(attempts);
      } finally { restore(); }
    }
  });

  it('stops read-tool retry on cancellation, deadline, account scope, binding or receipt changes', async () => {
    const restore = adapterRegistry.override('model', 'core-retry-stop', { answer: async () => { throw new ProviderError('MODEL_TIMEOUT', 'Temporary timeout', 503); } });
    try {
      for (const change of ['cancel','deadline','scope','binding','receipt']) {
        const owner = account(), wf = await create(owner, [core('knowledge.ask', { question: '보존 기간' }, { timeout_seconds: 120, retry: { max_attempts: 2, backoff_seconds: 60 } })]);
        const first = await start(owner, wf);
        await until(() => { recoverRemoteWorkflows(); return JSON.parse(run(first.id).step_state_json)[0].status === 'waiting_retry'; });
        const tool = getToolCatalog(owner.principal).find(tool => tool.name === 'knowledge.ask')!, schema = tool.inputSchema;
        try {
          if (change === 'cancel') await post(owner, `/api/v1/workflow-runs/${first.id}/cancel`).send({}).expect(200);
          if (change === 'deadline' || change === 'receipt') {
            const states = JSON.parse(run(first.id).step_state_json);
            if (change === 'deadline') states[0].started_at = '2000-01-01T00:00:00Z';
            else states[0].tool_arguments = { question: 'changed input' };
            getDb().prepare('UPDATE workflow_runs SET step_state_json=? WHERE id=?').run(JSON.stringify(states), first.id);
          }
          if (change === 'scope') getDb().prepare("UPDATE local_users SET collection_ids_json='[]' WHERE id=?").run(owner.principal.principalId);
          if (change === 'binding') tool.inputSchema = { ...schema, description: 'changed after failure' };
          recoverRemoteWorkflows(); expect(run(first.id).status, change).toBe(change === 'cancel' ? 'cancelled' : 'failed'); expect(count(first.id)).toBe(1);
        } finally { tool.inputSchema = schema; }
      }
    } finally { restore(); }
  });

  it('rejects change-tool retries at readiness and execution, and mismatched failure codes at validation', async () => {
    const owner = account();
    for (const tool of ['memory.checkpoint','knowledge.propose_change']) {
      const wf = await create(owner, [core(tool, {}, { retry: { max_attempts: 2 } })]);
      expect((await get(owner, `/api/v1/workflows/${wf.id}/readiness`).expect(200)).body.ready).toBe(false);
      const blocked = await post(owner, `/api/v1/workflows/${wf.id}/execute`).send({ request_key: id('blocked') }).expect(400);
      expect(blocked.body.code).toBe('WORKFLOW_RETRY_UNSAFE');
    }
    await post(owner, '/api/v1/workflows').send(definition([core('knowledge.ask', {}, { retry: { retryable_errors: ['AGENT_REPORTED_FAILURE'] } })])).expect(400);
  });

  it('keeps map items pending during backoff and produces each read result once after recovery', async () => {
    const seen = new Set<string>();
    const restore = adapterRegistry.override('model', 'core-retry-map', { answer: async (question, scope) => {
      if (!seen.has(question)) { seen.add(question); throw new ProviderError('MODEL_TIMEOUT', 'Temporary timeout', 503); }
      return answerQuestion(question, scope);
    } });
    try {
      const owner = account(), wf = await create(owner, [{ id: 'each', type: 'map', items: ['보존 기간','개인정보'], max_concurrency: 1,
        step: core('knowledge.ask', { question: '${item}' }, { retry: { max_attempts: 2, backoff_seconds: 0 } }) }]);
      const first = await start(owner, wf), result = await advance(owner, first.id);
      expect(result.status, JSON.stringify(result)).toBe('completed'); expect(result.outputs.each).toHaveLength(2); expect(count(first.id)).toBe(4);
      expect(result.step_state.filter((state: Row) => state.task_id).every((state: Row) => state.attempt_history.length === 2)).toBe(true);
    } finally { restore(); }
  });

  it('advertises implemented tools with schemas and executes dependencies once without mixing Agent Run IDs', async () => {
    const owner = account(), doc = await source(owner);
    const registry = (await get(owner, '/api/v1/workflow-tools').expect(200)).body.tools as Row[];
    expect(registry.find(tool => tool.name === 'knowledge.propose_change')).toMatchObject({ replay_policy: 'verified', approval_required: false });
    expect(registry.find(tool => tool.name === 'knowledge.propose_change').input_schema.required).not.toContain('request_key');
    expect(registry.some(tool => ['task.submit','workflow.start','workspace.apply_patch','document.ingest','wiki.publish'].includes(tool.name))).toBe(false);
    const wf = await create(owner, [core('document.get', { document_id: doc.documentId }, { id: 'read' }), core('knowledge.search', { query: '${steps.read.output.data.title}', max_results: 1 })]);
    expect((await get(owner, `/api/v1/workflows/${wf.id}/readiness`).expect(200)).body.ready).toBe(true);
    const key = id('stable_run'), first = await start(owner, wf, { request_key: key });
    expect(first.pending_tools).toHaveLength(1);
    expect((await start(owner, wf, { request_key: key })).id).toBe(first.id);
    const result = await advance(owner, first.id);
    expect(result.status, JSON.stringify(result)).toBe('completed'); expect(result.step_state.map((step: Row) => step.status)).toEqual(['completed','completed']);
    expect(count(first.id)).toBe(2);
    const tasks = getDb().prepare('SELECT t.* FROM tasks t JOIN workflow_tool_tasks l ON l.task_id=t.id WHERE l.run_id=?').all(first.id) as Row[];
    expect(tasks.every(task => task.run_id === null && task.attempts === 1)).toBe(true);
    await get(account(), `/api/v1/tasks/${tasks[0].id}/result`).expect(404);
  });

  it('uses one global concurrency limit and aggregates actual map tool results', async () => {
    const owner = account(), wf = await create(owner, [{ id: 'each', type: 'map', items: ['개인정보','보존 기간','파기'], max_concurrency: 3, step: core() }], { max_concurrency: 2 });
    const first = await start(owner, wf);
    expect(first.pending_tools).toHaveLength(2); expect(count(first.id)).toBe(2);
    const result = await advance(owner, first.id);
    expect(result.status, JSON.stringify(result)).toBe('completed'); expect(result.outputs.each).toHaveLength(3); expect(count(first.id)).toBe(3);
  });

  it('keeps an approval across database reopening and executes its frozen arguments only once', async () => {
    const owner = account(), approver = account();
    const wf = await create(owner, [core('memory.checkpoint', { memory_scope: 'personal', content: { text: id('memo') }, objective: '저장할 메모' })]);
    const first = await start(owner, wf);
    await until(() => { recoverRemoteWorkflows(); return JSON.parse(run(first.id).step_state_json)[0].status === 'approval_required'; });
    const pending = (await get(owner, `/api/v1/workflow-runs/${first.id}`).expect(200)).body, approvalId = pending.pending_approval.approval_id;
    expect(count(first.id)).toBe(1);
    await post(owner, `/api/v1/workflow-runs/${first.id}/resume`).send({ approval_id: id('wrong') }).expect(409);
    const selfDecision = await post(owner, `/api/v1/approvals/${approvalId}/decision`).send({ decision: 'approved', reason: '자기 승인 시도' }).expect(409);
    expect(selfDecision.body.code).toBe('SELF_APPROVAL_FORBIDDEN');
    await tick(); closeDb(); recoverTaskQueue(); recoverRemoteWorkflows();
    expect(count(first.id)).toBe(1);
    await post(approver, `/api/v1/approvals/${approvalId}/decision`).send({ decision: 'approved', reason: '내용과 범위를 확인함' }).expect(200);
    const result = await advance(owner, first.id);
    expect(result.status, JSON.stringify(result)).toBe('completed'); expect(count(first.id)).toBe(2);
    expect(result.step_state[0].approval_task_id).toBe(pending.step_state[0].task_id);
    expect(getDb().prepare('SELECT status FROM approvals WHERE id=?').get(approvalId)?.status).toBe('executed');
    recoverRemoteWorkflows(); expect(count(first.id)).toBe(2);
  });

  it('stops rejected approvals without executing the change', async () => {
    const owner = account(), wf = await create(owner, [core('memory.checkpoint', { memory_scope: 'personal', content: { text: '미승인 메모' }, objective: '보류' })]);
    const first = await start(owner, wf);
    await until(() => { recoverRemoteWorkflows(); return JSON.parse(run(first.id).step_state_json)[0].status === 'approval_required'; });
    const approvalId = JSON.parse(run(first.id).step_state_json)[0].approval_id;
    await post(account(), `/api/v1/approvals/${approvalId}/decision`).send({ decision: 'rejected', reason: '기록하지 않음' }).expect(200);
    expect((await advance(owner, first.id, 'failed')).status).toBe('failed'); expect(count(first.id)).toBe(1);
  });

  it('applies grounded knowledge, holds unsupported changes, and uses server-owned proposal keys', async () => {
    const owner = account(), doc = await source(owner);
    for (const grounded of [true, false]) {
      const proposal = structuredClone(doc.proposal);
      if (!grounded) proposal.claims[0].text = proposal.claims[0].text.replace('17일', '170일');
      const wf = await create(owner, [core('knowledge.propose_change', { ...proposal, request_key: 'caller-collision-key' })]);
      const first = await start(owner, wf), result = await advance(owner, first.id);
      expect(result.status, JSON.stringify(result)).toBe('completed');
      expect(result.outputs.search.data.status, JSON.stringify(result.outputs.search)).toBe(grounded ? 'applied' : 'held');
      expect(result.outputs.search.data.request_key).not.toBe('caller-collision-key');
      expect(result.pending_approval).toBeNull();
    }
  });

  it('cancels a pending fact verification before publication and forbids detached retries', async () => {
    const owner = account(), doc = await source(owner);
    let release!: () => void, entered!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; }), started = new Promise<void>(resolve => { entered = resolve; });
    const spy = vi.spyOn(factVerifier, 'verify').mockImplementationOnce(async (scope, claims, asOf) => {
      const result = verifyProposedClaims(scope, claims, asOf); expect(result.passed).toBe(true); entered(); await blocked; return result;
    });
    let first: Row;
    try {
      const wf = await create(owner, [core('knowledge.propose_change', doc.proposal)]); first = await start(owner, wf);
      await started;
      await post(owner, `/api/v1/workflow-runs/${first.id}/cancel`).send({}).expect(200);
      release(); await until(() => getDb().prepare('SELECT status FROM knowledge_changes WHERE task_id=?').get(first.pending_tools[0].task_id)?.status === 'held');
      const change = getDb().prepare('SELECT * FROM knowledge_changes WHERE task_id=?').get(first.pending_tools[0].task_id)!;
      expect(change.status).toBe('held'); expect(change.target_id).toBeNull();
      await post(owner, `/api/v1/tasks/${first.pending_tools[0].task_id}/retry`).send({ request_key: id('retry') }).expect(409);
      expect((await get(owner, `/api/v1/tasks/${first.pending_tools[0].task_id}`).expect(200)).body.can_retry).toBe(false);
    } finally { release(); spy.mockRestore(); await tick(); }
  });

  it('rechecks parent source lineage after a model await and hides the detached Task result after revocation', async () => {
    const owner = account(), doc = await source(owner);
    let release!: () => void, entered!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; }), started = new Promise<void>(resolve => { entered = resolve; });
    const restore = adapterRegistry.override('model', 'workflow-core-acl', { answer: async (question, scope) => {
      const answer = answerQuestion(question, scope); entered(); await blocked; return { ...answer, evidence: [] };
    } });
    try {
      const wf = await create(owner, [core('document.get', { document_id: doc.documentId }, { id: 'read' }), core('knowledge.ask', { question: '${steps.read.output.data.title}' })]);
      const first = await start(owner, wf);
      await until(() => { recoverRemoteWorkflows(); return count(first.id) === 2; }); await started;
      const task = JSON.parse(run(first.id).step_state_json)[1].task_id;
      getDb().prepare("UPDATE documents SET security_label='restricted' WHERE id=?").run(doc.documentId);
      release(); await until(() => getDb().prepare('SELECT status FROM tasks WHERE id=?').get(task)?.status === 'failed');
      await get(owner, `/api/v1/tasks/${task}/result`).expect(404);
      await get(owner, `/api/v1/workflow-runs/${first.id}`).expect(404);
      recoverRemoteWorkflows(); expect(run(first.id).status).toBe('failed');
    } finally { release(); restore(); await tick(); }
  });

  it('pins the catalog binding before dispatch and refuses a changed tool schema', async () => {
    const owner = account(), tool = getToolCatalog(owner.principal).find(tool => tool.name === 'knowledge.search')!, schema = tool.inputSchema;
    const wf = await create(owner, [core()]), first = await start(owner, wf);
    try {
      tool.inputSchema = { ...schema, description: 'changed schema' };
      await until(() => getDb().prepare('SELECT status FROM tasks WHERE id=?').get(first.pending_tools[0].task_id)?.status === 'failed');
      expect(JSON.parse(String(getDb().prepare('SELECT result_json FROM tasks WHERE id=?').get(first.pending_tools[0].task_id)?.result_json)).code).toBe('WORKFLOW_TOOL_CHANGED');
      expect((await advance(owner, first.id, 'failed')).status).toBe('failed');
    } finally { tool.inputSchema = schema; }
  });

  it('does not pass invalid arguments, reserved metadata or arbitrary local adapters into the core gateway', async () => {
    const owner = account();
    for (const inputs of [{ approval_id: 'forged' }, { metadata: { run_id: 'forged' } }]) {
      await post(owner, '/api/v1/workflows').send(definition([core('knowledge.search', inputs)])).expect(400);
    }
    await post(owner, '/api/v1/workflows').send(definition([core('knowledge.search', {}, { file: { path: 'unsafe' } })])).expect(400);
    const unsupported = await create(owner, [core('workspace.apply_patch', {})]);
    expect((await get(owner, `/api/v1/workflows/${unsupported.id}/readiness`).expect(200)).body.ready).toBe(false);
    await post(owner, `/api/v1/workflows/${unsupported.id}/execute`).send({ request_key: id('run') }).expect(403);
    const invalid = await create(owner, [core('knowledge.search', { max_results: 1 }), core('knowledge.search', { query: 'must not run' }, { id: 'next' })]);
    const first = await start(owner, invalid);
    expect((await advance(owner, first.id, 'failed')).status).toBe('failed'); expect(count(first.id)).toBe(1);
  });

  it('allows scoped remote clients to use core tools and stops queued work if the connection is revoked', async () => {
    const owner = account(), connection = createAgentConnection(owner.principal, { name: '도구 Agent', scopes: ['knowledge:read','workflows:write','workflows:execute'], collection_ids: ['col_product'] });
    const agentPost = (url: string) => request(app).post(url).set('Authorization', `Bearer ${connection.access_token}`);
    const response = await agentPost('/mcp').send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'workflow.create', arguments: { definition: definition([core()]), request_key: id('save') } } }).expect(200);
    expect(response.body.error, JSON.stringify(response.body)).toBeUndefined();
    const wf = response.body.result.structuredContent.data;
    const first = (await agentPost(`/api/v1/workflows/${wf.id}/execute`).send({ request_key: id('run') }).expect(201)).body;
    const renewed = refreshAgentCredential(connection.refresh_token);
    const completed = await advance(owner, first.id);
    expect(completed.status, JSON.stringify(completed)).toBe('completed');
    await agentPost(`/api/v1/workflows/${wf.id}/execute`).send({ request_key: id('run') }).expect(401);
    const second = (await request(app).post(`/api/v1/workflows/${wf.id}/execute`).set('Authorization', `Bearer ${renewed.access_token}`).send({ request_key: id('run') }).expect(201)).body;
    await request(app).delete(`/api/v1/agent-connections/${connection.connection_id}`).set('Cookie', owner.cookie).set('Origin', origin).expect(204);
    await until(() => !['queued','running'].includes(String(getDb().prepare('SELECT status FROM tasks WHERE id=?').get(second.pending_tools[0].task_id)?.status)));
    recoverRemoteWorkflows(); expect(run(second.id).status).toBe('failed');
  });

  it('recovers reads and verified changes after real process exits without replaying an uncertain mutation', async () => {
    for (const tool of ['knowledge.search', 'knowledge.propose_change', 'wiki.generate_draft']) {
      const owner = account(), doc = await source(owner), counter = path.join(config.dataDir, `${id('core_effects')}.txt`);
      const wf = await create(owner, [{ id: 'wait', type: 'wait', until: { duration_seconds: 3600 } }, core(tool,
        tool === 'knowledge.search' ? { query: doc.text } : tool === 'knowledge.propose_change' ? doc.proposal : { objective: doc.text, source_ids: [doc.documentId] })]);
      const first = await start(owner, wf), states = JSON.parse(run(first.id).step_state_json);
      states[0].due_at = '2000-01-01T00:00:00Z';
      getDb().prepare('UPDATE workflow_runs SET step_state_json=? WHERE id=?').run(JSON.stringify(states), first.id);
      closeDb();
      const script = `
        import fs from 'node:fs';
        import { callTool } from './src/server/mcp.ts';
        import { bindTaskDriver } from './src/server/task-runtime.ts';
        import { recoverRemoteWorkflows } from './src/server/workflows.ts';
        bindTaskDriver(async (...args) => {
          const output = await callTool(...args);
          fs.appendFileSync(process.env.WORKFLOW_TEST_COUNTER, 'x');
          process.exit(73);
          return output;
        });
        recoverRemoteWorkflows();
      `;
      const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
        cwd: config.rootDir, env: { ...process.env, PAIKP_DATA_DIR: config.dataDir, PAIKP_AUTH_MODE: 'local', WORKFLOW_TEST_COUNTER: counter },
        encoding: 'utf8', timeout: 10_000, windowsHide: true,
      });
      expect(child.status, `${child.stderr}\n${JSON.stringify({ tool, status: run(first.id).status, error: run(first.id).error,
        tasks: getDb().prepare('SELECT t.status,t.result_json FROM tasks t JOIN workflow_tool_tasks l ON l.task_id=t.id WHERE l.run_id=?').all(first.id) })}`).toBe(73);
      expect(fs.readFileSync(counter, 'utf8')).toBe('x');
      expect(JSON.parse(run(first.id).step_state_json)[1].status).toBe('waiting_tool');
      recoverTaskQueue();
      const replayable = tool !== 'wiki.generate_draft';
      const result = await advance(owner, first.id, replayable ? 'completed' : 'failed');
      expect(result.status, JSON.stringify(result)).toBe(replayable ? 'completed' : 'failed');
      expect(count(first.id)).toBe(1);
      const task = getDb().prepare('SELECT t.* FROM tasks t JOIN workflow_tool_tasks l ON l.task_id=t.id WHERE l.run_id=?').get(first.id) as Row;
      expect(task.attempts).toBe(replayable ? 2 : 1);
      if (tool === 'knowledge.propose_change') {
        expect(result.outputs.search.data.status).toBe('applied');
        expect(getDb().prepare('SELECT count(*) AS n FROM knowledge_changes WHERE task_id=?').get(task.id)?.n).toBe(1);
      }
      expect(fs.readFileSync(counter, 'utf8')).toBe('x');
    }
  });

  it('rolls back queued work when the durable Workflow link cannot be committed', async () => {
    const owner = account(), wf = await create(owner, [core()]);
    getDb().exec("CREATE TEMP TRIGGER reject_core_link BEFORE INSERT ON workflow_tool_tasks BEGIN SELECT RAISE(ABORT,'test: link storage failed'); END;");
    try {
      const first = await start(owner, wf);
      expect(first.status).toBe('failed'); expect(count(first.id)).toBe(0);
      expect(getDb().prepare('SELECT count(*) AS n FROM tasks WHERE principal_id=?').get(owner.principal.principalId)?.n).toBe(0);
    } finally { getDb().exec('DROP TRIGGER reject_core_link'); }
  });

  it('enforces a core step deadline before executing its queued call', async () => {
    const owner = account(), wf = await create(owner, [core('knowledge.search', { query: '기한 검사' }, { timeout_seconds: 1 })]);
    const first = await start(owner, wf), states = JSON.parse(run(first.id).step_state_json);
    states[0].started_at = '2000-01-01T00:00:00Z'; getDb().prepare('UPDATE workflow_runs SET step_state_json=? WHERE id=?').run(JSON.stringify(states), first.id);
    await until(() => getDb().prepare('SELECT status FROM tasks WHERE id=?').get(first.pending_tools[0].task_id)?.status === 'failed');
    const task = getDb().prepare('SELECT result_json FROM tasks WHERE id=?').get(first.pending_tools[0].task_id)!;
    expect(JSON.parse(String(task.result_json)).code).toBe('WORKFLOW_STEP_TIMEOUT');
    expect((await advance(owner, first.id, 'failed')).status).toBe('failed');
  });

  it('executes applied aliases through the original gateway without overriding their fixed scope', async () => {
    const owner = account(['employee','knowledge-curator','knowledge-admin']), doc = await source(owner), name = `${id('domain')}.search`;
    const previousVersion = String(getEffectiveOntology('acme').version);
    const extension = await post(owner, '/api/v1/ontology/extensions').set('Idempotency-Key', id('alias_save')).send({ scope_type: 'tenant', description: 'Workflow 도구 별칭',
      tool_aliases: { [name]: { core_tool: 'knowledge.search', preset_arguments: { filters: { collection_id: 'col_product' } } } }, change_kind: 'addition' }).expect(201);
    expect(extension.body.extension.status).toBe('applied');
    try {
      const wf = await create(owner, [core(name, { query: doc.text, filters: { collection_id: 'col_policies' } })]), first = await start(owner, wf);
      const completed = await advance(owner, first.id);
      expect(completed.status, JSON.stringify(completed)).toBe('completed');
      expect(JSON.stringify(completed.outputs.search.data)).toContain(doc.documentId);
      expect(completed.step_state[0].core_tool).toBe('knowledge.search');
      expect(getDb().prepare('SELECT tool_name FROM tool_calls WHERE principal_id=? AND tool_name=?').get(owner.principal.principalId, name)?.tool_name).toBe(name);
    } finally { rollbackOntology('acme', previousVersion, owner.principal.principalId, id('test_cleanup')); }
  });

  it('connects real remote Agent results to a core tool and shares the execution limit', async () => {
    const owner = account(), credentials = createAgentConnection(owner.principal, { name: 'Workflow 작업자', scopes: ['knowledge:read','tasks:execute'] });
    const executor = (await post(owner, '/api/v1/agent-executors').send({ connection_id: credentials.connection_id, profile: 'general', modes: ['analysis'] }).expect(201)).body;
    const wf = await create(owner, [{ id: 'agent', type: 'agent', runtime: 'remote', profile: 'general', mode: 'analysis', objective: '후속 검색어 제공' },
      core('knowledge.search', { query: '${steps.agent.output.summary}' })]);
    const first = await start(owner, wf);
    expect(first.pending_agent).not.toBeNull(); expect(count(first.id)).toBe(0);
    const worker = (action: string) => request(app).post(`/api/v1/agent-executors/${executor.id}/${action}`).set('Authorization', `Bearer ${credentials.access_token}`);
    const key = crypto.randomUUID(), job = (await worker('claim').send({ claim_key: key }).expect(200)).body.task;
    await worker('complete').send({ task_id: job.task_id, claim_key: key, result: { outcome: 'succeeded', summary: '개인정보 보존 기간', artifacts: [] } }).expect(200);
    const completed = await advance(owner, first.id);
    expect(completed.status, JSON.stringify(completed)).toBe('completed'); expect(count(first.id)).toBe(1);
    expect(completed.step_state[1].tool_arguments.query).toBe('개인정보 보존 기간');
  });

  it('keeps an approved tool waiting while a remote step occupies the shared concurrency slot', async () => {
    const owner = account(), credentials = createAgentConnection(owner.principal, { name: '동시 실행 검사', scopes: ['knowledge:read','tasks:execute'] });
    const executor = (await post(owner, '/api/v1/agent-executors').send({ connection_id: credentials.connection_id, profile: 'general', modes: ['analysis'] }).expect(201)).body;
    const wf = await create(owner, [core('memory.checkpoint', { memory_scope: 'personal', content: { text: id('cap') }, objective: '승인 후 저장' }),
      { id: 'agent', type: 'agent', runtime: 'remote', profile: 'general', mode: 'analysis', objective: '독립 조사', depends_on: [] }], { max_concurrency: 1 });
    const first = await start(owner, wf);
    await until(() => { recoverRemoteWorkflows(); return JSON.parse(run(first.id).step_state_json)[1].status === 'waiting_agent'; });
    const approvalId = JSON.parse(run(first.id).step_state_json)[0].approval_id;
    await post(account(), `/api/v1/approvals/${approvalId}/decision`).send({ decision: 'approved', reason: '작업 범위 확인' }).expect(200);
    recoverRemoteWorkflows();
    expect(count(first.id)).toBe(1); expect(JSON.parse(run(first.id).step_state_json)[0].status).toBe('approval_required');
    const worker = (action: string) => request(app).post(`/api/v1/agent-executors/${executor.id}/${action}`).set('Authorization', `Bearer ${credentials.access_token}`);
    const key = crypto.randomUUID(), job = (await worker('claim').send({ claim_key: key }).expect(200)).body.task;
    await worker('complete').send({ task_id: job.task_id, claim_key: key, result: { outcome: 'succeeded', summary: '조사 완료', artifacts: [] } }).expect(200);
    expect((await advance(owner, first.id)).status).toBe('completed'); expect(count(first.id)).toBe(2);
  });
});

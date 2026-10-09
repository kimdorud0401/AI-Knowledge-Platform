import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createApp } from './app.js';
import { config } from './config.js';
import { getDb } from './db.js';
import { seedIfEmpty } from './seed.js';

// State-machine tests use an explicit test executor. Production has no manual,
// connector, or agent runner; audit-remediation.test.ts covers that fail-closed boundary.
vi.mock('./workflow-runtime.js', async importOriginal => ({
  ...await importOriginal<typeof import('./workflow-runtime.js')>(),
  executeRegisteredStep: (_context: unknown, step: Record<string, any>, inputs: Record<string, any>) =>
    inputs.fixture_result ?? step.output ?? step.outputs ?? { status: 'completed' },
}));

type Headers = Record<string, string>;
type JsonRecord = Record<string, any>;

const app = createApp();

function principal(principalId = `user_workflow_${randomUUID()}`): Headers {
  return {
    'x-principal-id': principalId,
    'x-clearance': 'restricted',
    'x-collections': 'col_policies,col_projects,col_product,col_security',
    'x-projects': 'prj_atlas,prj_portable,prj_nebula',
    'x-roles': 'employee,knowledge-curator',
  };
}

function workflowId(label: string): string {
  return `wf_${label}_${randomUUID().replaceAll('-', '')}`;
}

function definition(id: string, steps: JsonRecord[]): JsonRecord {
  return {
    workflow_id: id,
    version: '1.2.3',
    title: `Workflow test ${id}`,
    description: 'A workflow definition used by the workflow requirement tests.',
    risk: 'R3',
    inputs_schema: { type: 'object' },
    outputs_schema: { type: 'object' },
    roles: { analyst: { profile: 'knowledge-curator' }, reviewer: { profile: 'knowledge-curator' } },
    steps,
  };
}

async function createWorkflow(headers: Headers, workflow: JsonRecord): Promise<JsonRecord> {
  const response = await request(app).post('/api/v1/workflows').set(headers).send(workflow).expect(201);
  return response.body as JsonRecord;
}

async function callMcpTool(headers: Headers, name: string, args: JsonRecord): Promise<JsonRecord> {
  const response = await request(app).post('/mcp').set(headers).send({
    jsonrpc: '2.0',
    id: randomUUID(),
    method: 'tools/call',
    params: { name, arguments: args },
  }).expect(200);
  expect(response.body.error, JSON.stringify(response.body.error)).toBeUndefined();
  return response.body.result.structuredContent as JsonRecord;
}

async function approve(headers: Headers, approvalId: string, reason = 'Reviewed workflow preview and diff') {
  return request(app)
    .post(`/api/v1/approvals/${approvalId}/decision`)
    .set(headers)
    .send({ decision: 'approved', reason })
    .expect(200);
}

beforeAll(async () => { await seedIfEmpty(); });

describe('Workflow requirements', () => {
  it('WFL-001 validates, normalizes, persists, and retrieves workflow definitions', async () => {
    const headers = principal();
    const correlationId = `trc_${randomUUID()}`;
    const invalid = await request(app)
      .post('/api/v1/workflows')
      .set(headers)
      .set('x-correlation-id', correlationId)
      .send({ workflow_id: workflowId('invalid'), version: 'not-semver', title: '', steps: [] })
      .expect(400)
      .expect('content-type', /application\/problem\+json/);
    expect(invalid.body).toMatchObject({
      type: 'https://errors.paikp.local/workflow-definition-invalid',
      title: 'Invalid workflow definition',
      status: 400,
      code: 'WORKFLOW_DEFINITION_INVALID',
      detail: expect.any(String),
      correlation_id: correlationId,
    });

    const id = workflowId('definition');
    const created = await createWorkflow(headers, definition(id, [{
      id: 'collect',
      type: 'tool',
      tool: 'knowledge.search',
    }]));
    expect(created).toMatchObject({ workflow_id: id, id, version: '1.2.3', status: 'published' });
    expect(created.steps).toHaveLength(1);
    expect(created.steps[0]).toMatchObject({
      role: 'system',
      inputs: {},
      outputs: {},
      conditions: [],
      compensation: null,
      approval_policy: null,
    });

    const fetched = await request(app).get(`/api/v1/workflows/${id}`).set(headers).expect(200);
    expect(fetched.body).toEqual(created);
    const row = getDb().prepare('SELECT tenant_id, version, definition_json FROM workflows WHERE id = ?').get(id) as JsonRecord;
    expect(row).toMatchObject({ tenant_id: 'acme', version: '1.2.3' });
    expect(JSON.parse(String(row.definition_json)).steps[0]).toMatchObject(created.steps[0]);
  });

  it('WFL-003 generates and persists execution plans through REST and workflow.plan MCP', async () => {
    const headers = principal();
    const id = workflowId('plan');
    await createWorkflow(headers, definition(id, [
      {
        id: 'draft',
        type: 'manual',
        role: 'analyst',
        inputs: { target_id: 'policy-atlas' },
        changes: ['prepare policy update'],
        risks: ['R2'],
      },
      {
        id: 'review',
        type: 'manual',
        role: 'reviewer',
        inputs: { target_id: 'policy-atlas' },
        changes: ['review policy update'],
        depends_on: ['draft'],
      },
    ]));

    const rest = await request(app).post(`/api/v1/workflows/${id}/plan`).set(headers)
      .send({ inputs: { policy_id: 'policy-atlas' } }).expect(201);
    expect(rest.body).toMatchObject({
      id: expect.stringMatching(/^wfp_/),
      plan_id: expect.stringMatching(/^wfp_/),
      workflow_id: id,
      status: 'planned',
      targets: ['policy-atlas'],
      changes: ['prepare policy update', 'review policy update'],
      owners: ['analyst', 'reviewer'],
      risks: expect.arrayContaining(['R2', 'R3']),
    });
    expect(rest.body.steps[1]).toMatchObject({
      step_id: 'review',
      owner: 'reviewer',
      dependencies: ['draft'],
      target: 'policy-atlas',
      change: 'review policy update',
    });
    const persisted = getDb().prepare('SELECT tenant_id, workflow_id, plan_json FROM workflow_plans WHERE id = ?')
      .get(rest.body.plan_id) as JsonRecord;
    expect(persisted).toMatchObject({ tenant_id: 'acme', workflow_id: id });
    expect(JSON.parse(String(persisted.plan_json))).toEqual(rest.body);

    const mcp = await callMcpTool(headers, 'workflow.plan', { workflow_id: id, inputs: { source: 'mcp' } });
    expect(mcp).toMatchObject({
      status: 'succeeded',
      data: { workflow_id: id, plan_id: expect.stringMatching(/^wfp_/), status: 'planned' },
    });
    expect(getDb().prepare('SELECT id FROM workflow_plans WHERE tenant_id = ? AND id = ?')
      .get('acme', mcp.data.plan_id)).toBeTruthy();
  });

  it('WFL-004 simulates every step with registry risk and performs no real tool call', async () => {
    const headers = principal();
    const id = workflowId('simulate');
    await createWorkflow(headers, definition(id, [{
      id: 'checkpoint',
      type: 'tool',
      tool: 'memory.checkpoint',
      role: 'analyst',
      inputs: { target: 'handoff-memory' },
      outputs: { checkpoint_id: 'predicted' },
    }]));
    const before = (getDb().prepare('SELECT count(*) AS count FROM tool_calls WHERE tenant_id = ?')
      .get('acme') as JsonRecord).count;

    const response = await request(app).post(`/api/v1/workflows/${id}/simulate`).set(headers)
      .send({ inputs: { dry_run_marker: randomUUID() } }).expect(200);
    expect(response.body).toMatchObject({
      id: expect.stringMatching(/^wfs_/),
      workflow_id: id,
      dry_run: true,
      summary: { step_count: 1, external_call_count: 1, required_approval_count: 1 },
    });
    expect(response.body.steps[0]).toMatchObject({
      step_id: 'checkpoint',
      impact: { targets: ['handoff-memory'], risk_level: 'R3' },
      external_calls: [{ kind: 'tool', name: 'memory.checkpoint', executed: false }],
      required_approvals: [{ risk_level: 'R3', reason: 'tool registry policy' }],
      risk_level: 'R3',
      estimated_cost: expect.any(Number),
      estimated_cost_currency: 'USD',
      expected_outcome: { checkpoint_id: 'predicted' },
    });
    expect(response.body.steps[0].estimated_cost).toBeGreaterThan(0);
    const after = (getDb().prepare('SELECT count(*) AS count FROM tool_calls WHERE tenant_id = ?')
      .get('acme') as JsonRecord).count;
    expect(after).toBe(before);
  });

  it('WFL-012 keeps runs verifying until assertions, policy, and artifact hash verification complete', async () => {
    const headers = principal();
    const id = workflowId('verify');
    await createWorkflow(headers, definition(id, [{
      id: 'produce',
      type: 'manual',
      role: 'analyst',
      outputs: { done: true },
    }]));

    const started = await request(app).post(`/api/v1/workflows/${id}/execute`).set(headers)
      .send({ outputs: { produce: { done: true } } }).expect(201);
    expect(started.body).toMatchObject({ status: 'verifying', artifact_hash: null });
    expect(started.body.verification.state_history).toEqual(['planned', 'running', 'verifying']);
    const stillVerifying = await request(app).get(`/api/v1/workflow-runs/${started.body.run_id}`).set(headers).expect(200);
    expect(stillVerifying.body.status).toBe('verifying');

    const verified = await request(app).post(`/api/v1/workflow-runs/${started.body.run_id}/verify`).set(headers)
      .send({
        expected_outcome_assertions: [{ step_id: 'produce', path: 'done', op: 'eq', expected: true }],
        policy_check: { decision: 'allow' },
      }).expect(200);
    const expectedHash = createHash('sha256').update(JSON.stringify({ produce: { done: true } })).digest('hex');
    expect(verified.body).toMatchObject({
      status: 'completed',
      artifact_hash: expectedHash,
      verification: {
        expected_outcomes_passed: true,
        policy_check: { passed: true },
        artifact_hash_recorded: true,
        artifact_hash: expectedHash,
        passed: true,
      },
    });
    expect(verified.body.completed_at).toEqual(expect.any(String));

    const failedStart = await request(app).post(`/api/v1/workflows/${id}/execute`).set(headers)
      .send({ inputs: { fixture_result: { done: false } } }).expect(201);
    const failed = await request(app).post(`/api/v1/workflow-runs/${failedStart.body.run_id}/verify`).set(headers)
      .send({ policy_check: { decision: 'allow' } }).expect(200);
    expect(failed.body).toMatchObject({
      status: 'failed',
      artifact_hash: expect.stringMatching(/^[a-f0-9]{64}$/),
      verification: { expected_outcomes_passed: false, artifact_hash_recorded: true, passed: false },
    });
  });

  it('WFL-014 persists and retrieves an end-to-end define-plan-simulate-execute-verify-handoff document', async () => {
    const headers = principal();
    const id = workflowId('handoff');
    const created = await createWorkflow(headers, definition(id, [
      {
        id: 'prepare',
        type: 'manual',
        role: 'analyst',
        inputs: { target_id: 'policy-nebula' },
        outputs: { draft_ready: true },
        conditions: [{ path: 'inputs.authorized', op: 'eq', value: true }],
        compensation: { action: 'discard_draft' },
      },
      {
        id: 'checkpoint',
        type: 'tool',
        tool: 'memory.checkpoint',
        role: 'reviewer',
        inputs: { target: 'policy-nebula' },
        outputs: { checkpointed: true },
        depends_on: ['prepare'],
        approval_policy: { mode: 'policy' },
      },
    ]));
    expect(created.workflow_id).toBe(id);

    const plan = await request(app).post(`/api/v1/workflows/${id}/plan`).set(headers)
      .send({ inputs: { authorized: true } }).expect(201);
    const simulation = await request(app).post(`/api/v1/workflows/${id}/simulate`).set(headers)
      .send({ inputs: { authorized: true } }).expect(200);
    expect(simulation.body).toMatchObject({ dry_run: true, workflow_id: id, summary: { step_count: 2 } });

    const outputs = { prepare: { draft_ready: true }, checkpoint: { checkpointed: true } };
    const run = await request(app).post(`/api/v1/workflows/${id}/execute`).set(headers).send({
      plan_id: plan.body.plan_id,
      inputs: { authorized: true },
      outputs,
      evidence_references: ['ev_workflow_handoff'],
    }).expect(201);
    expect(run.body.status).toBe('verifying');
    const verified = await request(app).post(`/api/v1/workflow-runs/${run.body.run_id}/verify`).set(headers)
      .send({ policy_check: { decision: 'allow', policy_version: 'workflow-test-v1' } }).expect(200);
    expect(verified.body.status).toBe('completed');

    const posted = await request(app).post(`/api/v1/workflow-runs/${run.body.run_id}/handoff`).set(headers)
      .send({ notes: 'Continue from the verified artifact.', evidence_references: ['ev_workflow_handoff'] }).expect(201);
    expect(posted.body).toMatchObject({
      id: expect.stringMatching(/^wfh_/),
      handoff_id: expect.stringMatching(/^wfh_/),
      run_id: run.body.run_id,
      workflow_id: id,
      completed_steps: [
        { step_id: 'prepare', output: outputs.prepare, evidence_references: ['ev_workflow_handoff'] },
        { step_id: 'checkpoint', output: outputs.checkpoint, evidence_references: ['ev_workflow_handoff'] },
      ],
      current_state: {
        status: 'completed',
        artifact_hash: verified.body.artifact_hash,
        verification: { passed: true },
      },
      remaining_steps: [],
      risks: ['R3'],
      evidence_references: ['ev_workflow_handoff'],
      notes: 'Continue from the verified artifact.',
    });
    const persisted = getDb().prepare('SELECT tenant_id, run_id, handoff_json FROM workflow_handoffs WHERE id = ?')
      .get(posted.body.handoff_id) as JsonRecord;
    expect(persisted).toMatchObject({ tenant_id: 'acme', run_id: run.body.run_id });
    expect(JSON.parse(String(persisted.handoff_json))).toEqual(posted.body);

    const fetched = await request(app).get(`/api/v1/workflow-runs/${run.body.run_id}/handoff`).set(headers).expect(200);
    expect(fetched.body).toMatchObject(posted.body);
    expect(fetched.body.updated_at).toEqual(expect.any(String));
  });

  it('WFL-011 persists a unified file preview and binds its diff to approval before mutating the workspace', async () => {
    const requester = principal(`user_preview_${randomUUID()}`);
    const approver = principal(`user_preview_approver_${randomUUID()}`);
    const id = workflowId('preview');
    const target = `artifacts/preview-${randomUUID()}.md`;
    const content = '# Approved workspace change\n\nThis content must not exist before approval.\n';
    await createWorkflow(requester, definition(id, [{
      id: 'write',
      type: 'tool',
      tool: 'workspace.apply_patch',
      role: 'analyst',
      arguments: { path: target, content, allowed_paths: ['artifacts/**'] },
      outputs: { written: true },
    }]));

    const blocked = await request(app).post(`/api/v1/workflows/${id}/execute`).set(requester)
      .send({ outputs: { write: { written: true } } }).expect(201);
    expect(blocked.body).toMatchObject({
      status: 'running',
      pending_approval: {
        approval_id: expect.stringMatching(/^apr_/),
        preview_id: expect.stringMatching(/^prv_/),
        step_id: 'write',
      },
    });
    const runId = String(blocked.body.run_id);
    const approvalId = String(blocked.body.pending_approval.approval_id);
    const previewId = String(blocked.body.pending_approval.preview_id);
    const workspaceFile = path.join(config.dataDir, 'workspaces', 'acme', runId, ...target.split('/'));
    expect(fs.existsSync(workspaceFile)).toBe(false);

    const preview = getDb().prepare('SELECT * FROM previews WHERE tenant_id = ? AND id = ?').get('acme', previewId) as JsonRecord;
    expect(preview).toMatchObject({ run_id: runId, step_id: 'write', approval_id: approvalId, target });
    expect(preview.before_hash).toBe(createHash('sha256').update('').digest('hex'));
    expect(preview.after_hash).toBe(createHash('sha256').update(content).digest('hex'));
    expect(preview.diff_text).toContain(`--- a/${target}`);
    expect(preview.diff_text).toContain(`+++ b/${target}`);
    expect(preview.diff_text).toContain('+# Approved workspace change');

    const approvals = await request(app).get('/api/v1/approvals').query({ status: 'pending' }).set(approver).expect(200);
    const approval = (approvals.body.approvals as JsonRecord[]).find((item) => item.id === approvalId);
    expect(approval).toMatchObject({
      id: approvalId,
      status: 'pending',
      preview: {
        preview_id: previewId,
        target,
        before_content_hash: preview.before_hash,
        after_content_hash: preview.after_hash,
        diff: preview.diff_text,
      },
      diff: preview.diff_text,
    });

    await approve(approver, approvalId);
    const resumed = await request(app).post(`/api/v1/workflow-runs/${runId}/resume`).set(requester)
      .send({ approval_id: approvalId }).expect(200);
    expect(resumed.body).toMatchObject({
      status: 'verifying',
      pending_approval: null,
      outputs: { write: { written: true, status: 'completed', approval_id: approvalId, preview_id: previewId } },
      artifacts: [{ run_id: runId, step_id: 'write', preview_id: previewId, workspace_path: target }],
    });
    expect(fs.readFileSync(workspaceFile, 'utf8')).toBe(content);
    expect((getDb().prepare('SELECT status FROM approvals WHERE tenant_id = ? AND id = ?')
      .get('acme', approvalId) as JsonRecord).status).toBe('executed');
  });

  it('WFL-015 emits artifact-linked candidate statements and requires the existing status transition API for publication', async () => {
    const headers = principal(`user_candidate_${randomUUID()}`);
    const id = workflowId('candidate');
    await createWorkflow(headers, definition(id, [{
      id: 'produce',
      type: 'manual',
      role: 'analyst',
      outputs: { done: true },
    }]));
    const run = await request(app).post(`/api/v1/workflows/${id}/execute`).set(headers)
      .send({ outputs: { produce: { done: true } } }).expect(201);
    const completed = await request(app).post(`/api/v1/workflow-runs/${run.body.run_id}/verify`).set(headers)
      .send({ policy_check: { decision: 'allow' } }).expect(200);
    expect(completed.body.status).toBe('completed');
    expect(completed.body.artifacts).toHaveLength(1);
    expect(completed.body.knowledge_candidates).toHaveLength(1);
    const artifactId = String(completed.body.artifacts[0].id);
    const candidate = completed.body.knowledge_candidates[0] as JsonRecord;
    expect(candidate).toMatchObject({
      id: expect.stringMatching(/^stm_/),
      source_run_id: run.body.run_id,
      knowledge_type: 'Generated',
      knowledge_status: 'candidate',
      artifact_ids: [artifactId],
    });

    const skipped = await request(app).patch(`/api/v1/statements/${candidate.id}/status`).set(headers)
      .send({ status: 'published' }).expect(409);
    expect(skipped.body).toMatchObject({ code: 'KNOWLEDGE_STATUS_TRANSITION_INVALID', status: 409 });
    expect((getDb().prepare('SELECT knowledge_status FROM statements WHERE tenant_id = ? AND id = ?')
      .get('acme', candidate.id) as JsonRecord).knowledge_status).toBe('candidate');

    for (const status of ['validated', 'approved', 'published']) {
      const transition = await request(app).patch(`/api/v1/statements/${candidate.id}/status`).set(headers)
        .send({ status }).expect(200);
      expect(transition.body.knowledge_status).toBe(status);
    }
    const transitions = getDb().prepare(`SELECT action FROM audit_log
      WHERE tenant_id = ? AND resource_type = 'statement' AND resource_id = ? AND action = 'statement.status.transition'`)
      .all('acme', candidate.id) as JsonRecord[];
    expect(transitions).toHaveLength(3);
  });

  it('BR-006 BR-011 proves the Find-Understand-Act-Govern flow with isolated execution and governance evidence', async () => {
    const requesterId = `user_flow_${randomUUID()}`;
    const approverId = `user_flow_approver_${randomUUID()}`;
    const requester = principal(requesterId);
    const approver = principal(approverId);

    const found = await request(app).get('/api/v1/search').query({ q: 'Atlas' }).set(requester).expect(200);
    expect(found.body.total).toBeGreaterThan(0);
    expect(found.body.results.length).toBeGreaterThan(0);

    const id = workflowId('find_understand_act_govern');
    const target = `reports/atlas-${randomUUID()}.md`;
    const content = `# Atlas execution report\n\nSearch returned ${found.body.total} governed result(s).\n`;
    await createWorkflow(requester, definition(id, [{
      id: 'write_report',
      type: 'tool',
      tool: 'workspace.apply_patch',
      role: 'analyst',
      arguments: { path: target, content, allowed_paths: ['reports/**'] },
      outputs: { written: true },
    }]));
    const plan = await request(app).post(`/api/v1/workflows/${id}/plan`).set(requester)
      .send({ inputs: { source_query: 'Atlas' } }).expect(201);
    expect(plan.body).toMatchObject({ workflow_id: id, status: 'planned', plan_id: expect.stringMatching(/^wfp_/) });

    const gated = await request(app).post(`/api/v1/workflows/${id}/execute`).set(requester).send({
      plan_id: plan.body.plan_id,
      inputs: { source_query: 'Atlas' },
      outputs: { write_report: { written: true } },
    }).expect(201);
    expect(gated.body.pending_approval).toMatchObject({ approval_id: expect.stringMatching(/^apr_/), preview_id: expect.stringMatching(/^prv_/) });
    const runId = String(gated.body.run_id);
    const approvalId = String(gated.body.pending_approval.approval_id);
    await approve(approver, approvalId, 'Atlas report diff and execution boundary reviewed');

    const executed = await request(app).post(`/api/v1/workflows/${id}/execute`).set(requester)
      .send({ run_id: runId, approval_id: approvalId }).expect(201);
    expect(executed.body).toMatchObject({ status: 'verifying', outputs: { write_report: { written: true } } });
    const completed = await request(app).post(`/api/v1/workflow-runs/${runId}/verify`).set(requester)
      .send({ policy_check: { decision: 'allow', policy_version: 'find-understand-act-govern-v1' } }).expect(200);
    expect(completed.body).toMatchObject({
      status: 'completed',
      artifacts: [{ run_id: runId, workspace_path: target }],
      knowledge_candidates: [{ source_run_id: runId, knowledge_status: 'candidate' }],
    });
    expect(completed.body.knowledge_candidates.every((item: JsonRecord) => item.knowledge_status !== 'published')).toBe(true);

    const auditRows = getDb().prepare(`SELECT principal_id, action, resource_type, resource_id, decision FROM audit_log
      WHERE tenant_id = ? AND principal_id IN (?, ?) ORDER BY seq`)
      .all('acme', requesterId, approverId) as JsonRecord[];
    const actions = new Set(auditRows.map((row) => String(row.action)));
    for (const action of [
      'search',
      'workflow.plan',
      'workflow.preview.create',
      'approval.request',
      'approval.decision',
      'workspace.write',
      'workflow.artifact.write',
      'workflow.execute',
      'workflow.verify',
      'workflow.knowledge_candidate',
    ]) {
      expect(actions.has(action), `missing governance audit action ${action}`).toBe(true);
    }
    expect(auditRows.some((row) => row.action === 'approval.decision' && row.principal_id === approverId)).toBe(true);
    expect(auditRows.some((row) => row.action === 'workspace.write' && row.principal_id === requesterId && row.decision === 'allow')).toBe(true);
  });
});

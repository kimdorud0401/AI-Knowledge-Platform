import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createApp } from './app.js';
import { appendAudit, createAuditExport, verifyAuditExport } from './audit.js';
import { config } from './config.js';
import { getDb } from './db.js';
import { sha256 } from './id.js';
import {
  assertNoRawSecrets, issueCredential, redeemCredential, SecretBrokerError, storeSecret,
} from './secrets.js';
import { generateSbom, getStoredSbomAttestation, verifySbom } from './supplychain.js';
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

function principal(principalId: string, roles = 'employee,knowledge-curator'): Headers {
  return {
    'x-principal-id': principalId,
    'x-clearance': 'restricted',
    'x-collections': 'col_policies,col_projects,col_product,col_security',
    'x-projects': 'prj_atlas,prj_portable,prj_nebula',
    'x-roles': roles,
  };
}

function workflowId(label: string): string {
  return `wf_${label}_${randomUUID().replaceAll('-', '')}`;
}

function workflowDefinition(id: string, steps: JsonRecord[], extra: JsonRecord = {}): JsonRecord {
  return {
    workflow_id: id,
    version: '1.0.0',
    title: `Execution trust ${id}`,
    description: 'Execution trust requirement test workflow.',
    risk: 'R3',
    steps,
    ...extra,
  };
}

async function createWorkflow(headers: Headers, definition: JsonRecord): Promise<JsonRecord> {
  const response = await request(app).post('/api/v1/workflows').set(headers).send(definition).expect(201);
  return response.body as JsonRecord;
}

async function decide(headers: Headers, approvalId: string, decision: 'approved' | 'rejected' = 'approved') {
  return request(app).post(`/api/v1/approvals/${approvalId}/decision`).set(headers).send({
    decision,
    reason: `Execution trust ${decision} review`,
  });
}

function expectCredentialExpired(operation: () => unknown): void {
  try {
    operation();
    throw new Error('Expected credential redemption to fail.');
  } catch (error) {
    expect(error).toBeInstanceOf(SecretBrokerError);
    expect((error as SecretBrokerError).code).toBe('CREDENTIAL_EXPIRED');
  }
}

beforeAll(async () => { await seedIfEmpty(); });

describe('Execution trust requirements', () => {
  it('exports the actual time bounds after a clock rollback while retaining append order and tamper checks', () => {
    const tenantId = `audit_clock_${randomUUID()}`, later = '2026-10-09T12:00:00.000Z', earlier = '2026-10-09T11:59:00.000Z';
    vi.useFakeTimers({toFake: ['Date']});
    try {
      for (const at of [later, earlier]) {
        vi.setSystemTime(new Date(at));
        appendAudit({tenantId, principalId: 'fixture', action: 'clock.adjustment', resourceType: 'fixture', correlationId: randomUUID()});
      }
    } finally {vi.useRealTimers();}
    const exported = createAuditExport(tenantId), document = JSON.parse(exported.toString());
    expect(document.rows.map((row: JsonRecord) => row.created_at)).toEqual([later, earlier]);
    expect(document.manifest.actual_range).toMatchObject({from: earlier, to: later});
    expect(verifyAuditExport(exported, tenantId)).toMatchObject({valid: true, checked: 2});
    document.rows[0].action = 'tampered';
    expect(verifyAuditExport(JSON.stringify(document), tenantId).valid).toBe(false);
  });

  it('SEC-010 exports a tenant-key signed WORM audit range and detects a one-byte row tamper', async () => {
    appendAudit({
      tenantId: 'acme',
      principalId: `user_audit_export_${randomUUID()}`,
      action: 'execution_trust.audit_export_test',
      resourceType: 'test',
      resourceId: randomUUID(),
      correlationId: `trc_${randomUUID()}`,
      details: { requirement: 'SEC-010' },
    });

    const response = await request(app).get('/api/v1/audit/export')
      .set(principal(`user_audit_reader_${randomUUID()}`, 'knowledge-admin')).expect(200);
    expect(response.headers['content-disposition']).toMatch(/attachment/);
    expect(response.headers['x-audit-export-id']).toMatch(/^aex_/);
    expect(response.body).toMatchObject({
      rows: expect.any(Array),
      manifest: {
        format: 'paikp.audit.worm.v1',
        tenant_id: 'acme',
        row_count: expect.any(Number),
        content_sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
        signature_hmac: expect.stringMatching(/^[a-f0-9]{64}$/),
      },
    });
    const persistedExport = path.join(config.dataDir, 'audit-exports', sha256('acme').slice(0, 24),
      `${String(response.headers['x-audit-export-id'])}.json`);
    expect(fs.existsSync(persistedExport)).toBe(true);
    expect(verifyAuditExport(fs.readFileSync(persistedExport), 'acme').valid).toBe(true);

    const exported = createAuditExport('acme');
    expect(verifyAuditExport(exported, 'acme')).toMatchObject({ valid: true, checked: response.body.manifest.row_count });
    const tampered = Buffer.from(exported);
    const field = Buffer.from('"principal_id":"', 'utf8');
    const fieldIndex = tampered.indexOf(field);
    expect(fieldIndex).toBeGreaterThanOrEqual(0);
    const byteIndex = fieldIndex + field.length;
    tampered[byteIndex] = tampered[byteIndex] === 0x61 ? 0x62 : 0x61;
    expect(verifyAuditExport(tampered, 'acme')).toMatchObject({ valid: false });
  });

  it('SEC-014 generates and verifies SBOM attestations and flags registry content drift', async () => {
    const endpoint = await request(app).get('/api/v1/sbom')
      .set(principal(`user_sbom_${randomUUID()}`)).expect(200);
    expect(endpoint.body).toMatchObject({
      format: 'sbom-lite',
      content_sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
      dependencies: expect.any(Array),
      attestation_id: expect.stringMatching(/^att_/),
    });
    expect(endpoint.body.dependencies.length).toBeGreaterThan(0);
    expect(endpoint.body.dependencies[0]).toMatchObject({
      name: expect.any(String), version: expect.any(String), integrity_hash: expect.any(String),
    });

    const attested = generateSbom();
    const drifted = structuredClone(attested);
    drifted.dependencies[0].version = `${drifted.dependencies[0].version}-drift`;
    const drift = verifySbom(attested, drifted);
    expect(drift.valid).toBe(false);
    expect(drift.findings.some((finding) => finding.code === 'SBOM_DEPENDENCY_DRIFT')).toBe(true);
    const storedAttestation = getStoredSbomAttestation('acme');
    expect(storedAttestation).toBeTruthy();
    const forgedStoredHash = verifySbom({ ...storedAttestation!, content_sha256: '0'.repeat(64) });
    expect(forgedStoredHash.findings.some((finding) => finding.code === 'SBOM_STORED_HASH_MISMATCH')).toBe(true);

    const model = getDb().prepare(`SELECT id, endpoint, content_sha256 FROM model_registry
      WHERE tenant_id = ? ORDER BY id LIMIT 1`).get('acme') as JsonRecord;
    // This suite must also pass on a fresh database or when run on its own.
    const createdPrompt = await request(app).post('/api/v1/prompts')
      .set(principal(`supplychain-prompt-${randomUUID()}`, 'employee,knowledge-admin'))
      .send({ name: `supplychain-${randomUUID()}`, body: 'Use {{evidence}}.', variables: ['evidence'] }).expect(201);
    const prompt = getDb().prepare(`SELECT content_sha256 FROM prompts
      WHERE tenant_id = ? AND id = ?`).get('acme', createdPrompt.body.id) as JsonRecord;
    const tool = getDb().prepare(`SELECT content_sha256 FROM tool_schema_registry
      WHERE tenant_id = ? ORDER BY name LIMIT 1`).get('acme') as JsonRecord;
    expect(model.content_sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(prompt.content_sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(tool.content_sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(() => getDb().prepare('UPDATE model_registry SET content_sha256 = ? WHERE tenant_id = ? AND id = ?')
      .run('0'.repeat(64), 'acme', model.id)).toThrow(/immutable/);

    getDb().prepare('UPDATE model_registry SET endpoint = ? WHERE tenant_id = ? AND id = ?')
      .run(`${model.endpoint}?tampered=${randomUUID()}`, 'acme', model.id);
    try {
      const verification = await request(app).post('/api/v1/supplychain/verify')
        .set(principal(`user_supply_verify_${randomUUID()}`)).send({}).expect(200);
      expect(verification.body.valid).toBe(false);
      expect(verification.body.findings).toEqual(expect.arrayContaining([
        expect.objectContaining({ resource_type: 'model_registry', resource_id: model.id }),
      ]));
    } finally {
      getDb().prepare('UPDATE model_registry SET endpoint = ? WHERE tenant_id = ? AND id = ?')
        .run(model.endpoint, 'acme', model.id);
    }
  });

  it('WFL-010 brokers one-time credentials and removes raw secrets from tool results and workflow artifacts', async () => {
    const secret = `secret-${randomUUID()}-value`;
    const ref = `execution-trust/${randomUUID()}`;
    const stored = storeSecret('acme', ref, secret);
    expect(stored).not.toHaveProperty('value');
    const encrypted = getDb().prepare('SELECT encrypted_value FROM secrets WHERE tenant_id = ? AND reference_name = ?')
      .get('acme', ref) as JsonRecord;
    expect(encrypted.encrypted_value).not.toContain(secret);

    const token = issueCredential(ref, 30);
    expect(token).toMatch(/^cred_/);
    expect(token).not.toContain(secret);
    expect(redeemCredential(token)).toBe(secret);
    expectCredentialExpired(() => redeemCredential(token));

    const expiringToken = issueCredential('acme', ref, 1);
    const currentTime = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(currentTime + 2_000);
    try { expectCredentialExpired(() => redeemCredential(expiringToken)); } finally { clock.mockRestore(); }

    const requesterId = `user_secret_workflow_${randomUUID()}`;
    const requester = principal(requesterId);
    const id = workflowId('secret_redaction');
    await createWorkflow(requester, workflowDefinition(id, [
      { id: 'collect', type: 'manual', outputs: {}, credential_ref: ref, credential_ttl_seconds: 30 },
      {
        id: 'write',
        type: 'tool',
        tool: 'workspace.write_file',
        file: { path: 'artifacts/result.txt', allowed_paths: ['artifacts/**'] },
      },
    ]));

    const toolResult = await request(app).post('/mcp').set(requester).send({
      jsonrpc: '2.0',
      id: randomUUID(),
      method: 'tools/call',
      params: { name: 'workflow.plan', arguments: { workflow_id: id, inputs: { protected: secret } } },
    }).expect(200);
    expect(JSON.stringify(toolResult.body)).not.toContain(secret);
    const persistedToolResult = getDb().prepare(`SELECT result_json FROM tool_calls
      WHERE tenant_id = ? AND principal_id = ? AND tool_name = 'workflow.plan' ORDER BY created_at DESC LIMIT 1`)
      .get('acme', requesterId) as JsonRecord;
    expect(String(persistedToolResult.result_json)).not.toContain(secret);

    const started = await request(app).post(`/api/v1/workflows/${id}/execute`).set(requester).send({
      outputs: { collect: { raw: secret, nested: [`prefix-${secret}-suffix`] } },
      inputs: { fixture_result: { raw: secret }, steps: { write: { content: `artifact:${secret}` } } },
    }).expect(201);
    expect(JSON.stringify(started.body)).not.toContain(secret);
    const approvalId = String(started.body.pending_approval.approval_id);
    await decide(principal(`user_secret_approver_${randomUUID()}`), approvalId).then((result) => {
      expect(result.status).toBe(200);
    });
    const resumed = await request(app).post(`/api/v1/workflow-runs/${started.body.run_id}/resume`)
      .set(requester).send({ approval_id: approvalId }).expect(200);
    expect(resumed.body.status).toBe('verifying');
    expect(JSON.stringify(resumed.body)).not.toContain(secret);
    assertNoRawSecrets('acme', resumed.body);
    const persistedRun = getDb().prepare('SELECT outputs_json, step_state_json FROM workflow_runs WHERE tenant_id = ? AND id = ?')
      .get('acme', started.body.run_id) as JsonRecord;
    expect(JSON.stringify(persistedRun)).not.toContain(secret);
    expect(getDb().prepare(`SELECT id FROM audit_log WHERE tenant_id = ? AND resource_id = ?
      AND action = 'secret.credential.redeem' ORDER BY seq DESC LIMIT 1`).get('acme', ref)).toBeTruthy();
    const artifactPath = path.join(config.dataDir, 'workspaces', 'acme', String(started.body.run_id), 'artifacts', 'result.txt');
    expect(fs.readFileSync(artifactPath, 'utf8')).not.toContain(secret);
  });

  it('WFL-013 compensates in reverse, restores snapshots, and escalates unresolved failures', async () => {
    const requester = principal(`user_recovery_${randomUUID()}`);
    const reverseId = workflowId('reverse_compensation');
    await createWorkflow(requester, workflowDefinition(reverseId, [
      {
        id: 'first', type: 'manual',
        compensation: { type: 'manual', action: 'undo-first', arguments: {}, output: { undone: 'first' } },
      },
      {
        id: 'second', type: 'manual',
        compensation: { type: 'manual', action: 'undo-second', arguments: {}, output: { undone: 'second' } },
      },
      { id: 'fail', type: 'manual', simulate_failure: true },
    ]));
    const compensated = await request(app).post(`/api/v1/workflows/${reverseId}/execute`)
      .set(requester).send({}).expect(201);
    expect(compensated.body.status).toBe('compensated');
    expect(compensated.body.recovery).toMatchObject({ status: 'compensated', manual_escalation: false });
    expect(compensated.body.recovery.compensations.map((entry: JsonRecord) => entry.step_id)).toEqual(['second', 'first']);

    const snapshotId = workflowId('snapshot_restore');
    await createWorkflow(requester, workflowDefinition(snapshotId, [
      {
        id: 'write', type: 'tool', tool: 'workspace.write_file', snapshot: true,
        file: { path: 'state/deployed.txt', content: 'temporary deployment', allowed_paths: ['state/**'] },
      },
      { id: 'fail', type: 'manual', simulate_failure: true },
    ]));
    const pending = await request(app).post(`/api/v1/workflows/${snapshotId}/execute`)
      .set(requester).send({}).expect(201);
    const snapshotApprovalId = String(pending.body.pending_approval.approval_id);
    await decide(principal(`user_snapshot_approver_${randomUUID()}`), snapshotApprovalId).then((result) => {
      expect(result.status).toBe(200);
    });
    const restored = await request(app).post(`/api/v1/workflow-runs/${pending.body.run_id}/resume`)
      .set(requester).send({ approval_id: snapshotApprovalId }).expect(200);
    expect(restored.body.status).toBe('compensated');
    expect(restored.body.recovery.snapshots).toEqual(expect.arrayContaining([
      expect.objectContaining({ step_id: 'write', path: 'state/deployed.txt', restored: true }),
    ]));
    expect(fs.existsSync(path.join(config.dataDir, 'workspaces', 'acme', String(pending.body.run_id), 'state', 'deployed.txt')))
      .toBe(false);

    const escalationId = workflowId('manual_escalation');
    await createWorkflow(requester, workflowDefinition(escalationId, [
      { id: 'completed_without_recovery', type: 'manual' },
      { id: 'fail', type: 'manual', simulate_failure: true },
    ]));
    const escalated = await request(app).post(`/api/v1/workflows/${escalationId}/execute`)
      .set(requester).send({}).expect(201);
    expect(escalated.body).toMatchObject({
      status: 'failed',
      manual_escalation: true,
      escalation_approval_id: expect.stringMatching(/^apr_/),
      recovery: { status: 'manual_escalation', manual_escalation: true },
    });
    const escalation = getDb().prepare('SELECT status, action_json FROM approvals WHERE tenant_id = ? AND id = ?')
      .get('acme', escalated.body.escalation_approval_id) as JsonRecord;
    expect(escalation.status).toBe('pending');
    expect(JSON.parse(String(escalation.action_json))).toMatchObject({
      manual_escalation: true, workflow_id: escalationId, run_id: escalated.body.run_id,
    });
  });

  it('WFL-016 requires the dedicated dual-control deployment channel', async () => {
    const requesterId = `admin_deployer_${randomUUID()}`;
    const requester = principal(requesterId, 'employee,knowledge-admin');
    const approver = principal(`admin_deployment_approver_${randomUUID()}`, 'employee,knowledge-admin');
    const invalidId = workflowId('invalid_deployment');
    const invalid = await request(app).post('/api/v1/workflows').set(requester).send(workflowDefinition(invalidId, [
      { id: 'deploy', type: 'manual' },
    ], { workflow_type: 'deployment' })).expect(400);
    expect(invalid.body.code).toBe('WORKFLOW_DEFINITION_INVALID');

    const id = workflowId('deployment');
    const artifactHash = sha256(`artifact-${randomUUID()}`);
    const rollbackPlan = { strategy: 'redeploy-previous', previous_artifact_hash: sha256('previous') };
    await createWorkflow(requester, workflowDefinition(id, [
      { id: 'deploy', type: 'manual', outputs: {} },
    ], {
      workflow_type: 'deployment',
      environment: 'production',
      artifact_hash: artifactHash,
      rollback_plan: rollbackPlan,
    }));

    const generic = await request(app).post(`/api/v1/workflows/${id}/execute`)
      .set(requester).send({}).expect(409);
    expect(generic.body.code).toBe('DEPLOYMENT_CHANNEL_REQUIRED');
    const toolLevel = await request(app).post('/mcp').set(requester).send({
      jsonrpc: '2.0', id: randomUUID(), method: 'tools/call',
      params: { name: 'workflow.start', arguments: { workflow_id: id, inputs: {} } },
    }).expect(200);
    expect(toolLevel.body.error.data.code).toBe('DEPLOYMENT_CHANNEL_REQUIRED');

    const initiated = await request(app).post('/api/v1/deployments').set(requester).send({
      workflow_id: id,
      environment: 'production',
      artifact_hash: artifactHash,
      rollback_plan: rollbackPlan,
    }).expect(202);
    expect(initiated.body).toMatchObject({
      deployment_id: expect.stringMatching(/^dep_/),
      approval_id: expect.stringMatching(/^apr_/),
      status: 'approval_required',
      environment: 'production',
      artifact_hash: artifactHash,
      approval: { dual_control: true, status: 'pending' },
    });
    const approvalId = String(initiated.body.approval_id);
    const self = await decide(requester, approvalId);
    expect(self.status).toBe(409);
    expect(self.body.code).toBe('SELF_APPROVAL_FORBIDDEN');
    const approved = await decide(approver, approvalId);
    expect(approved.status).toBe(200);
    expect(approved.body).toMatchObject({ status: 'approved', dual_control: true });

    const deployed = await request(app).post('/api/v1/deployments').set(requester).send({
      workflow_id: id,
      environment: 'production',
      artifact_hash: artifactHash,
      rollback_plan: rollbackPlan,
      approval_id: approvalId,
    }).expect(201);
    expect(deployed.body).toMatchObject({
      deployment_id: initiated.body.deployment_id,
      approval_id: approvalId,
      approved_by: expect.any(String),
      status: 'verifying',
      run: { workflow_id: id, status: 'verifying' },
    });
    expect((getDb().prepare('SELECT status FROM approvals WHERE tenant_id = ? AND id = ?')
      .get('acme', approvalId) as JsonRecord).status).toBe('executed');

    const resumableId = workflowId('deployment_resume');
    const resumableArtifactHash = sha256(`artifact-resume-${randomUUID()}`);
    await createWorkflow(requester, workflowDefinition(resumableId, [
      {
        id: 'deploy_file', type: 'tool', tool: 'workspace.write_file',
        file: { path: 'release/version.txt', content: 'v2', allowed_paths: ['release/**'] },
      },
    ], {
      workflow_type: 'deployment', environment: 'production', artifact_hash: resumableArtifactHash,
      rollback_plan: rollbackPlan,
    }));
    const resumableRequest = await request(app).post('/api/v1/deployments').set(requester).send({
      workflow_id: resumableId, environment: 'production', artifact_hash: resumableArtifactHash,
      rollback_plan: rollbackPlan,
    }).expect(202);
    await decide(approver, String(resumableRequest.body.approval_id)).then((result) => expect(result.status).toBe(200));
    const pausedDeployment = await request(app).post('/api/v1/deployments').set(requester).send({
      workflow_id: resumableId, environment: 'production', artifact_hash: resumableArtifactHash,
      rollback_plan: rollbackPlan, approval_id: resumableRequest.body.approval_id,
    }).expect(201);
    expect(pausedDeployment.body).toMatchObject({ status: 'running', run: { pending_approval: expect.any(Object) } });
    const mutationApprovalId = String(pausedDeployment.body.run.pending_approval.approval_id);
    await decide(approver, mutationApprovalId).then((result) => expect(result.status).toBe(200));
    const genericResume = await request(app).post(`/api/v1/workflow-runs/${pausedDeployment.body.run_id}/resume`)
      .set(requester).send({ approval_id: mutationApprovalId }).expect(409);
    expect(genericResume.body.code).toBe('DEPLOYMENT_CHANNEL_REQUIRED');
    const dedicatedResume = await request(app).post('/api/v1/deployments').set(requester).send({
      deployment_id: pausedDeployment.body.deployment_id,
      run_id: pausedDeployment.body.run_id,
      approval_id: mutationApprovalId,
      resume: true,
    }).expect(201);
    expect(dedicatedResume.body).toMatchObject({ status: 'verifying', run: { status: 'verifying' } });
  });
});

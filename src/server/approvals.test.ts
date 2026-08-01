import { beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from './app.js';
import { computeApprovalBindingHash } from './approvals.js';
import { getDb } from './db.js';
import { seedIfEmpty } from './seed.js';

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

async function callTool(headers: Headers, name: string, args: JsonRecord): Promise<JsonRecord> {
  const response = await request(app).post('/mcp').set(headers).send({
    jsonrpc: '2.0',
    id: crypto.randomUUID(),
    method: 'tools/call',
    params: { name, arguments: args },
  }).expect(200);
  expect(response.body.error, JSON.stringify(response.body.error)).toBeUndefined();
  return response.body.result.structuredContent as JsonRecord;
}

async function decide(headers: Headers, approvalId: string, decision: 'approved' | 'rejected', reason: string) {
  return request(app)
    .post(`/api/v1/approvals/${approvalId}/decision`)
    .set(headers)
    .set('idempotency-key', `test-${crypto.randomUUID()}`)
    .send({ decision, reason });
}

beforeAll(async () => { await seedIfEmpty(); });

describe('GRO-03 Approval Center', () => {
  it('WFL-005 blocks an R3 tool until persisted approval is granted, then executes it on retry', async () => {
    const requesterId = `user_checkpoint_${crypto.randomUUID()}`;
    const approverId = `user_approver_${crypto.randomUUID()}`;
    const requester = principal(requesterId);
    const approver = principal(approverId, 'employee');
    const checkpoint = { memory_scope: 'personal', content: { marker: crypto.randomUUID() }, objective: 'approval-gated checkpoint' };

    const blocked = await callTool(requester, 'memory.checkpoint', checkpoint);
    expect(blocked.status).toBe('approval_required');
    expect(blocked.data).toMatchObject({ approval_id: expect.stringMatching(/^apr_/), status: 'pending' });
    expect(blocked.data.id).toBeUndefined();
    const approvalId = String(blocked.data.approval_id);

    const persisted = getDb().prepare('SELECT status, risk_level, requested_by FROM approvals WHERE id = ?').get(approvalId) as JsonRecord;
    expect(persisted).toMatchObject({ status: 'pending', risk_level: 'R3', requested_by: requesterId });

    const pending = await request(app).get('/api/v1/approvals').query({ status: 'pending' }).set(approver).expect(200);
    const pendingItem = (pending.body.approvals as JsonRecord[]).find((item) => (item.id ?? item.approval_id) === approvalId);
    expect(pendingItem).toMatchObject({
      status: 'pending',
      summary: expect.any(String),
      risk_level: 'R3',
      requested_by: requesterId,
      expires_at: expect.any(String),
    });
    expect(pendingItem?.preview ?? pendingItem?.diff ?? pendingItem?.preview_payload ?? pendingItem?.diff_payload).toBeDefined();

    const approved = await decide(approver, approvalId, 'approved', 'Checkpoint contents reviewed');
    expect(approved.status).toBe(200);
    expect(approved.body.status).toBe('approved');

    const executed = await callTool(requester, 'memory.checkpoint', { ...checkpoint, approval_id: approvalId });
    expect(executed.status).toBe('succeeded');
    expect(executed.data.id).toMatch(/^mem_/);
    expect(executed.data.approval_id ?? approvalId).toBe(approvalId);

    const auditRows = getDb().prepare('SELECT principal_id, action FROM audit_log WHERE tenant_id = ? AND resource_id = ?')
      .all('acme', approvalId) as JsonRecord[];
    expect(auditRows.some((row) => row.principal_id === requesterId && String(row.action).startsWith('approval.'))).toBe(true);
    expect(auditRows.some((row) => row.principal_id === approverId && String(row.action).startsWith('approval.'))).toBe(true);
  });

  it('WFL-006 binds approved retries to tool version, arguments, target, principal, and session', async () => {
    const requesterId = `user_binding_${crypto.randomUUID()}`;
    const approverId = `user_binding_approver_${crypto.randomUUID()}`;
    const requester = principal(requesterId);
    const checkpoint = {
      memory_scope: 'personal',
      content: { marker: crypto.randomUUID() },
      objective: 'immutable approval binding',
    };

    const blocked = await callTool(requester, 'memory.checkpoint', checkpoint);
    const approvalId = String(blocked.data.approval_id);
    const persisted = getDb().prepare('SELECT binding_hash, action_json FROM approvals WHERE tenant_id = ? AND id = ?')
      .get('acme', approvalId) as JsonRecord;
    expect(persisted.binding_hash).toMatch(/^[a-f0-9]{64}$/);
    const action = JSON.parse(String(persisted.action_json)) as JsonRecord;
    const binding = {
      toolName: String(action.toolName),
      toolVersion: String(action.toolVersion),
      argumentsHash: String(action.argumentsHash),
      target: action.target,
      principalId: requesterId,
      sessionId: action.sessionId == null ? null : String(action.sessionId),
    };
    expect(computeApprovalBindingHash(binding)).toBe(persisted.binding_hash);
    for (const mutation of [
      { toolName: 'different.tool' },
      { toolVersion: 'different-version' },
      { argumentsHash: 'different-arguments' },
      { target: 'different-target' },
      { principalId: 'different-principal' },
      { sessionId: 'different-session' },
    ]) {
      expect(computeApprovalBindingHash({ ...binding, ...mutation })).not.toBe(persisted.binding_hash);
    }
    expect((await decide(principal(approverId, 'employee'), approvalId, 'approved', 'Approved exactly as proposed')).status).toBe(200);

    const wrongPrincipal = await request(app).post('/mcp').set(principal(`user_binding_other_${crypto.randomUUID()}`)).send({
      jsonrpc: '2.0',
      id: crypto.randomUUID(),
      method: 'tools/call',
      params: { name: 'memory.checkpoint', arguments: { ...checkpoint, approval_id: approvalId } },
    }).expect(200);
    expect(wrongPrincipal.body.error).toMatchObject({ data: { code: 'APPROVAL_BINDING_MISMATCH' } });

    const mismatched = await request(app).post('/mcp').set(requester).send({
      jsonrpc: '2.0',
      id: crypto.randomUUID(),
      method: 'tools/call',
      params: {
        name: 'memory.checkpoint',
        arguments: { ...checkpoint, objective: 'mutated after approval', approval_id: approvalId },
      },
    }).expect(200);
    expect(mismatched.body.error).toMatchObject({
      data: { code: 'APPROVAL_BINDING_MISMATCH' },
    });

    const deniedAudit = getDb().prepare(`SELECT decision, details_json FROM audit_log
      WHERE tenant_id = ? AND resource_id = ? AND action = 'approval.execution.denied'
      ORDER BY seq DESC LIMIT 1`).get('acme', approvalId) as JsonRecord;
    expect(deniedAudit.decision).toBe('deny');
    expect(JSON.parse(String(deniedAudit.details_json))).toMatchObject({ code: 'APPROVAL_BINDING_MISMATCH' });
    expect((getDb().prepare('SELECT status FROM approvals WHERE tenant_id = ? AND id = ?')
      .get('acme', approvalId) as JsonRecord).status).toBe('approved');

    const executed = await callTool(requester, 'memory.checkpoint', { ...checkpoint, approval_id: approvalId });
    expect(executed.status).toBe('succeeded');
  });

  it('WFL-017 filters approvals by expiry and re-notifies pending requests through the outbox', async () => {
    const requester = principal(`user_renotify_${crypto.randomUUID()}`);
    const near = await callTool(requester, 'memory.checkpoint', {
      memory_scope: 'personal',
      content: { marker: crypto.randomUUID() },
      objective: 'near-expiry approval',
    });
    const far = await callTool(requester, 'memory.checkpoint', {
      memory_scope: 'personal',
      content: { marker: crypto.randomUUID() },
      objective: 'far-expiry approval',
    });
    const nearId = String(near.data.approval_id);
    const farId = String(far.data.approval_id);
    getDb().prepare('UPDATE approvals SET expires_at = ? WHERE tenant_id = ? AND id = ?')
      .run(new Date(Date.now() + 30 * 60_000).toISOString(), 'acme', nearId);
    getDb().prepare('UPDATE approvals SET expires_at = ? WHERE tenant_id = ? AND id = ?')
      .run(new Date(Date.now() + 2 * 60 * 60_000).toISOString(), 'acme', farId);

    const expiring = await request(app).get('/api/v1/approvals')
      .query({ status: 'pending', expiring_within_minutes: 60 })
      .set(requester)
      .expect(200);
    const filteredIds = (expiring.body.approvals as JsonRecord[]).map((approval) => approval.id);
    expect(filteredIds).toContain(nearId);
    expect(filteredIds).not.toContain(farId);

    const renotified = await request(app).post('/api/v1/approvals/renotify')
      .set(requester)
      .set('idempotency-key', `test-${crypto.randomUUID()}`)
      .send({})
      .expect(200);
    expect((renotified.body.approvals as JsonRecord[]).map((approval) => approval.id)).toContain(nearId);
    expect((renotified.body.approvals as JsonRecord[]).map((approval) => approval.id)).not.toContain(farId);

    const nearRow = getDb().prepare(`SELECT renotify_count, last_notified_at
      FROM approvals WHERE tenant_id = ? AND id = ?`).get('acme', nearId) as JsonRecord;
    const farRow = getDb().prepare(`SELECT renotify_count, last_notified_at
      FROM approvals WHERE tenant_id = ? AND id = ?`).get('acme', farId) as JsonRecord;
    expect(nearRow.renotify_count).toBe(1);
    expect(nearRow.last_notified_at).toEqual(expect.any(String));
    expect(farRow).toMatchObject({ renotify_count: 0, last_notified_at: null });

    const events = getDb().prepare(`SELECT event_type, payload_json FROM outbox
      WHERE tenant_id = ? AND aggregate_id = ? AND event_type = 'approval.renotified'`).all('acme', nearId) as JsonRecord[];
    expect(events).toHaveLength(1);
    expect(JSON.parse(String(events[0].payload_json))).toMatchObject({
      approval_id: nearId,
      renotify_count: 1,
      notified_at: nearRow.last_notified_at,
    });
  });

  it('WFL-007 rejects self-approval and agent approval and audit-logs both attempts', async () => {
    const requesterId = `user_no_self_${crypto.randomUUID()}`;
    const agentId = `agt_no_approval_${crypto.randomUUID()}`;
    const requester = principal(requesterId);
    const agent = principal(agentId);
    const blocked = await callTool(requester, 'memory.checkpoint', {
      memory_scope: 'personal',
      content: { marker: crypto.randomUUID() },
      objective: 'separation-of-duties check',
    });
    const approvalId = String(blocked.data.approval_id);

    const selfDecision = await decide(requester, approvalId, 'approved', 'Trying to approve my own request');
    expect([403, 409]).toContain(selfDecision.status);
    expect(selfDecision.body).toMatchObject({
      type: expect.stringMatching(/^https:\/\//),
      status: selfDecision.status,
      code: expect.any(String),
      detail: expect.any(String),
    });

    const agentDecision = await decide(agent, approvalId, 'approved', 'Agents must not approve');
    expect([403, 409]).toContain(agentDecision.status);
    expect(agentDecision.body).toMatchObject({
      type: expect.stringMatching(/^https:\/\//),
      status: agentDecision.status,
      code: expect.any(String),
      detail: expect.any(String),
    });

    const approval = getDb().prepare('SELECT status, decided_by FROM approvals WHERE id = ?').get(approvalId) as JsonRecord;
    expect(approval.status).toBe('pending');
    expect(approval.decided_by).toBeNull();

    const deniedAudits = getDb().prepare('SELECT principal_id, action, decision FROM audit_log WHERE tenant_id = ? AND resource_id = ? AND principal_id IN (?, ?)')
      .all('acme', approvalId, requesterId, agentId) as JsonRecord[];
    expect(deniedAudits.some((row) => row.principal_id === requesterId && row.decision !== 'allow')).toBe(true);
    expect(deniedAudits.some((row) => row.principal_id === agentId && row.decision !== 'allow')).toBe(true);
  });

  it('EXP-005 moves Wiki drafts through approved publish and rejected rework states', async () => {
    const requesterId = `user_wiki_${crypto.randomUUID()}`;
    const approverId = `user_wiki_approver_${crypto.randomUUID()}`;
    const requester = principal(requesterId);
    const approver = principal(approverId, 'employee');

    const approvedDraft = await callTool(requester, 'wiki.generate_draft', {
      objective: `Approval Center approved Wiki ${crypto.randomUUID()}`,
    });
    expect(approvedDraft.status).toBe('succeeded');
    expect(approvedDraft.data).toMatchObject({ page_id: expect.stringMatching(/^page_/), status: 'draft' });
    const approvedPageId = String(approvedDraft.data.page_id);
    expect((getDb().prepare('SELECT status FROM materialized_pages WHERE id = ?').get(approvedPageId) as JsonRecord).status).toBe('draft');

    const publishRequest = await callTool(requester, 'wiki.publish', { draft_id: approvedPageId });
    expect(publishRequest.status).toBe('approval_required');
    const publishApprovalId = String(publishRequest.data.approval_id);
    expect(publishApprovalId).toMatch(/^apr_/);
    expect((getDb().prepare('SELECT status FROM materialized_pages WHERE id = ?').get(approvedPageId) as JsonRecord).status).toBe('pending_approval');

    expect((await decide(approver, publishApprovalId, 'approved', 'Wiki evidence and wording reviewed')).status).toBe(200);
    expect((getDb().prepare('SELECT status FROM materialized_pages WHERE id = ?').get(approvedPageId) as JsonRecord).status).toBe('published');

    const rejectedDraft = await callTool(requester, 'wiki.generate_draft', {
      objective: `Approval Center rejected Wiki ${crypto.randomUUID()}`,
    });
    const rejectedPageId = String(rejectedDraft.data.page_id);
    expect((getDb().prepare('SELECT status FROM materialized_pages WHERE id = ?').get(rejectedPageId) as JsonRecord).status).toBe('draft');

    const rejectedPublish = await callTool(requester, 'wiki.publish', { draft_id: rejectedPageId });
    const rejectedApprovalId = String(rejectedPublish.data.approval_id);
    expect((getDb().prepare('SELECT status FROM materialized_pages WHERE id = ?').get(rejectedPageId) as JsonRecord).status).toBe('pending_approval');

    expect((await decide(approver, rejectedApprovalId, 'rejected', 'Add stronger evidence before publishing')).status).toBe(200);
    expect((getDb().prepare('SELECT status FROM materialized_pages WHERE id = ?').get(rejectedPageId) as JsonRecord).status).toBe('rework');
  });

  it('WFL-005 expires stale requests and refuses a later approval decision', async () => {
    const requesterId = `user_expiry_${crypto.randomUUID()}`;
    const approverId = `user_expiry_approver_${crypto.randomUUID()}`;
    const blocked = await callTool(principal(requesterId), 'memory.checkpoint', {
      memory_scope: 'personal',
      content: { marker: crypto.randomUUID() },
      objective: 'expired checkpoint',
    });
    const approvalId = String(blocked.data.approval_id);
    getDb().prepare('UPDATE approvals SET expires_at = ? WHERE id = ?')
      .run(new Date(Date.now() - 60_000).toISOString(), approvalId);

    const expiredDecision = await decide(principal(approverId, 'employee'), approvalId, 'approved', 'Too late');
    expect(expiredDecision.status).toBe(409);
    expect(expiredDecision.body).toMatchObject({
      type: expect.stringMatching(/^https:\/\//),
      status: 409,
      code: expect.any(String),
      detail: expect.any(String),
    });

    const approval = getDb().prepare('SELECT status, decided_by FROM approvals WHERE id = ?').get(approvalId) as JsonRecord;
    expect(approval.status).toBe('expired');
    expect(approval.decided_by).toBeNull();
    const expiryAudit = getDb().prepare('SELECT action FROM audit_log WHERE tenant_id = ? AND resource_id = ? AND lower(action) LIKE ?')
      .get('acme', approvalId, '%expir%');
    expect(expiryAudit).toBeTruthy();
  });
});

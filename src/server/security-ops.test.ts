import { beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { appendAudit } from './audit.js';
import { createApp } from './app.js';
import { getDb } from './db.js';
import { nowIso } from './id.js';
import { seedIfEmpty } from './seed.js';
import { verifyIncidentEvidenceChain } from './security-ops.js';

type Headers = Record<string, string>;
type JsonRecord = Record<string, any>;

const app = createApp();

beforeAll(async () => { await seedIfEmpty(); });

function testScope() {
  const token = crypto.randomUUID().replaceAll('-', '').slice(0, 16);
  const tenantId = `ten_sec_${token}`;
  const common = {
    'x-tenant-id': tenantId,
    'x-clearance': 'restricted',
    'x-collections': `col_sec_${token}`,
    'x-projects': `prj_sec_${token}`,
  };
  return {
    tenantId,
    token,
    adminId: `user_sec_admin_${token}`,
    admin: {
      ...common,
      'x-principal-id': `user_sec_admin_${token}`,
      'x-roles': 'employee,knowledge-admin',
    } satisfies Headers,
    userId: `user_sec_${token}`,
    user: {
      ...common,
      'x-principal-id': `user_sec_${token}`,
      'x-roles': 'employee',
    } satisfies Headers,
  };
}

async function mcp(headers: Headers, method: string, params: JsonRecord): Promise<JsonRecord> {
  const response = await request(app).post('/mcp').set(headers).send({
    jsonrpc: '2.0',
    id: crypto.randomUUID(),
    method,
    params,
  }).expect(200);
  return response.body as JsonRecord;
}

function expectAudit(tenantId: string, action: string, resourceId?: string): void {
  const params: unknown[] = [tenantId, action];
  const resourceClause = resourceId ? ' AND resource_id = ?' : '';
  if (resourceId) params.push(resourceId);
  const row = getDb().prepare(`SELECT id FROM audit_log WHERE tenant_id = ? AND action = ?${resourceClause}
    ORDER BY seq DESC LIMIT 1`).get(...params);
  expect(row, `missing audit action ${action}`).toBeTruthy();
}

describe('Security incident response and policy regression simulation', () => {
  it('SEC-015 denies every incident response action to a non-admin principal', async () => {
    const scope = testScope();
    const attempts = [
      ['/api/v1/security/credentials/revoke', { credential_ref: `cred-${scope.token}` }],
      [`/api/v1/security/agents/agt_${scope.token}/disable`, {}],
      [`/api/v1/security/sessions/ses_${scope.token}/cancel`, {}],
      [`/api/v1/security/connectors/con_${scope.token}/quarantine`, {}],
      ['/api/v1/security/evidence/preserve', { incident_id: `inc_${scope.token}`, audit_ids: [] }],
    ] as const;
    for (const [path, body] of attempts) {
      const denied = await request(app).post(path).set(scope.user).send(body).expect(403);
      expect(denied.body).toMatchObject({ status: 403, code: 'ADMIN_REQUIRED' });
    }
  });

  it('SEC-015 revokes a model credential and subsequent MCP use fails with CREDENTIAL_REVOKED', async () => {
    const scope = testScope();
    const modelId = `mdl_sec_${scope.token}`;
    const credentialRef = `vault:model:${scope.token}`;
    const timestamp = nowIso();
    getDb().prepare(`INSERT INTO model_registry
      (id, tenant_id, name, kind, endpoint, credential_ref, capabilities_json, cost_json,
       data_policy, health, status, updated_at)
      VALUES (?, ?, ?, 'embedding', 'local://security-test', ?, '[]', '{}',
        'local-only', 'healthy', 'active', ?)`)
      .run(modelId, scope.tenantId, `Security embedding ${scope.token}`, credentialRef, timestamp);

    const before = await mcp(scope.user, 'tools/call', {
      name: 'knowledge.search',
      arguments: { query: 'credential revocation preflight', max_results: 3 },
    });
    expect(before.error, JSON.stringify(before.error)).toBeUndefined();

    const revoked = await request(app)
      .post('/api/v1/security/credentials/revoke')
      .set(scope.admin)
      .send({ resource_type: 'model', resource_id: modelId, reason: 'Incident drill credential containment' })
      .expect(200);
    expect(revoked.body.revocation).toMatchObject({
      credential_ref: credentialRef,
      resource_type: 'model',
      resource_id: modelId,
      status: 'revoked',
    });

    const blocked = await mcp(scope.user, 'tools/call', {
      name: 'knowledge.search',
      arguments: { query: 'credential revocation must block this call', max_results: 3 },
    });
    expect(blocked.error).toMatchObject({
      code: -32001,
      data: { status: 403, code: 'CREDENTIAL_REVOKED' },
    });
    expect(getDb().prepare(`SELECT resource_type, resource_id FROM revoked_credentials
      WHERE tenant_id = ? AND credential_ref = ?`).get(scope.tenantId, credentialRef))
      .toMatchObject({ resource_type: 'model', resource_id: modelId });
    expectAudit(scope.tenantId, 'security.credential.revoke');
  });

  it('SEC-015 disables an agent and its next MCP initialize fails with AGENT_DISABLED', async () => {
    const scope = testScope();
    const agentId = `agt_sec_${scope.token}`;
    const agentHeaders = { ...scope.user, 'x-principal-id': agentId };
    const timestamp = nowIso();
    getDb().prepare(`INSERT INTO agent_registry
      (id, tenant_id, name, agent_type, profile, credential_ref, status, enabled,
       default_scope_json, callback_metadata_json, created_at, updated_at)
      VALUES (?, ?, ?, 'mcp-client', 'knowledge-reader', ?, 'active', 1, '{}', '{}', ?, ?)`)
      .run(agentId, scope.tenantId, `Security agent ${scope.token}`, `vault:agent:${scope.token}`, timestamp, timestamp);

    const initialized = await mcp(agentHeaders, 'initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'security-test', version: '1.0.0' },
    });
    expect(initialized.result.protocolVersion).toBe('2025-11-25');

    const disabled = await request(app)
      .post(`/api/v1/security/agents/${agentId}/disable`)
      .set(scope.admin)
      .send({ reason: 'Compromised agent identity' })
      .expect(200);
    expect(disabled.body).toMatchObject({ agent_id: agentId, enabled: false, status: 'disabled' });

    const refused = await mcp(agentHeaders, 'initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'security-test', version: '1.0.0' },
    });
    expect(refused.error).toMatchObject({
      code: -32001,
      data: { status: 403, code: 'AGENT_DISABLED' },
    });
    expect(getDb().prepare('SELECT enabled, status FROM agent_registry WHERE tenant_id = ? AND id = ?')
      .get(scope.tenantId, agentId)).toMatchObject({ enabled: 0, status: 'disabled' });
    expectAudit(scope.tenantId, 'security.agent.disable', agentId);
  });

  it('SEC-015 cancels an active session and later MCP tool calls fail with SESSION_CANCELLED', async () => {
    const scope = testScope();
    const sessionId = `ses_sec_${scope.token}`;
    const timestamp = nowIso();
    getDb().prepare(`INSERT INTO sessions
      (id, tenant_id, principal_id, objective, scope_json, profile, status, expires_at, created_at)
      VALUES (?, ?, ?, 'Incident cancellation drill', '{}', 'knowledge-reader', 'active', ?, ?)`)
      .run(sessionId, scope.tenantId, scope.userId, new Date(Date.now() + 60_000).toISOString(), timestamp);

    const cancelled = await request(app)
      .post(`/api/v1/security/sessions/${sessionId}/cancel`)
      .set(scope.admin)
      .send({ reason: 'Terminate active incident session' })
      .expect(200);
    expect(cancelled.body).toMatchObject({ session_id: sessionId, status: 'cancelled' });

    const refused = await mcp(scope.user, 'tools/call', {
      name: 'knowledge.search',
      arguments: { query: 'cancelled session call', session_id: sessionId },
    });
    expect(refused.error).toMatchObject({
      code: -32001,
      data: { status: 409, code: 'SESSION_CANCELLED' },
    });
    expect(getDb().prepare(`SELECT status, cancelled_by, cancelled_at FROM sessions
      WHERE tenant_id = ? AND id = ?`).get(scope.tenantId, sessionId)).toMatchObject({
      status: 'cancelled',
      cancelled_by: scope.adminId,
      cancelled_at: expect.any(String),
    });
    expectAudit(scope.tenantId, 'security.session.cancel', sessionId);
  });

  it('SEC-015 quarantines a connector and synchronization fails with CONNECTOR_QUARANTINED', async () => {
    const scope = testScope();
    const connectorId = `con_sec_${scope.token}`;
    const timestamp = nowIso();
    getDb().prepare(`INSERT INTO connectors
      (id, tenant_id, connector_type, config_json, credential_ref, enabled, quarantined,
       created_by, created_at, updated_at)
      VALUES (?, ?, 'filesystem', '{}', NULL, 1, 0, ?, ?, ?)`)
      .run(connectorId, scope.tenantId, scope.adminId, timestamp, timestamp);

    const quarantined = await request(app)
      .post(`/api/v1/security/connectors/${connectorId}/quarantine`)
      .set(scope.admin)
      .send({ reason: 'Connector emitted suspicious content' })
      .expect(200);
    expect(quarantined.body).toMatchObject({
      connector_id: connectorId,
      quarantined: true,
      status: 'quarantined',
    });

    const refused = await request(app)
      .post(`/api/v1/connectors/${connectorId}/sync`)
      .set(scope.admin)
      .set('idempotency-key', `security-sync-${crypto.randomUUID()}`)
      .send({})
      .expect(409);
    expect(refused.body).toMatchObject({ status: 409, code: 'CONNECTOR_QUARANTINED' });
    expect(getDb().prepare(`SELECT quarantined, quarantine_reason, quarantined_at FROM connectors
      WHERE tenant_id = ? AND id = ?`).get(scope.tenantId, connectorId)).toMatchObject({
      quarantined: 1,
      quarantine_reason: 'Connector emitted suspicious content',
      quarantined_at: expect.any(String),
    });
    expectAudit(scope.tenantId, 'security.connector.quarantine', connectorId);
  });

  it('SEC-015 preserves referenced audit rows in an immutable, independently hash-chained incident bundle', async () => {
    const scope = testScope();
    const firstAuditId = appendAudit({
      tenantId: scope.tenantId,
      principalId: scope.userId,
      action: 'security.drill.detect',
      resourceType: 'incident',
      resourceId: `inc_${scope.token}`,
      correlationId: `trc_${scope.token}_1`,
    });
    const secondAuditId = appendAudit({
      tenantId: scope.tenantId,
      principalId: scope.adminId,
      action: 'security.drill.triage',
      resourceType: 'incident',
      resourceId: `inc_${scope.token}`,
      correlationId: `trc_${scope.token}_2`,
    });

    const preserved = await request(app)
      .post('/api/v1/security/evidence/preserve')
      .set(scope.admin)
      .send({
        incident_id: `inc_${scope.token}`,
        audit_ids: [secondAuditId, firstAuditId],
        reason: 'Preserve the initial detection and triage evidence',
      })
      .expect(201);
    const bundle = preserved.body.bundle as JsonRecord;
    expect(bundle).toMatchObject({
      bundle_id: expect.stringMatching(/^irb_/),
      incident_id: `inc_${scope.token}`,
      audit_ids: [firstAuditId, secondAuditId],
      previous_hash: 'GENESIS',
      bundle_hash: expect.stringMatching(/^[a-f0-9]{64}$/),
    });

    const stored = getDb().prepare(`SELECT * FROM incident_evidence_bundles
      WHERE tenant_id = ? AND id = ?`).get(scope.tenantId, bundle.bundle_id) as JsonRecord;
    expect(JSON.parse(String(stored.audit_ids_json))).toEqual([firstAuditId, secondAuditId]);
    const entries = JSON.parse(String(stored.audit_entries_json)) as JsonRecord[];
    expect(entries.map((entry) => entry.id)).toEqual([firstAuditId, secondAuditId]);
    expect(entries.every((entry) => /^[a-f0-9]{64}$/.test(String(entry.entry_hash)))).toBe(true);
    expect(verifyIncidentEvidenceChain(scope.tenantId)).toMatchObject({
      valid: true,
      checked: 1,
      audit_entries_checked: 2,
    });
    expect(() => getDb().prepare(`UPDATE incident_evidence_bundles SET reason = 'tampered'
      WHERE tenant_id = ? AND id = ?`).run(scope.tenantId, bundle.bundle_id)).toThrow(/immutable/i);
    expectAudit(scope.tenantId, 'security.evidence.preserve', bundle.bundle_id);
  });

  it('SEC-016 replays risk and profile visibility changes without applying the proposed policy', async () => {
    const scope = testScope();
    const timestamp = nowIso();
    const history = [
      [`inv_gate_${scope.token}`, 'knowledge.ask', 'knowledge-curator', 'R1'],
      [`inv_hidden_${scope.token}`, 'knowledge.search', 'knowledge-reader', 'R1'],
      [`inv_same_${scope.token}`, 'document.get', 'knowledge-reader', 'R1'],
    ] as const;
    for (const [callId, toolName, profile, riskLevel] of history) {
      getDb().prepare(`INSERT INTO tool_calls
        (id, tenant_id, principal_id, tool_name, status, arguments_hash, policy_decision,
         risk_level, profile, created_at, updated_at)
        VALUES (?, ?, ?, ?, 'succeeded', ?, 'allow', ?, ?, ?, ?)`)
        .run(callId, scope.tenantId, scope.userId, toolName, `hash-${callId}`, riskLevel, profile, timestamp, timestamp);
    }

    const simulated = await request(app)
      .post('/api/v1/policy/simulate')
      .set(scope.admin)
      .send({
        proposed_policy: {
          risk_level_overrides: { 'knowledge.ask': 'R3' },
          profile_visibility_changes: [
            { profile: 'knowledge-reader', tool_name: 'knowledge.search', visible: false },
          ],
        },
      })
      .expect(200);
    expect(simulated.body).toMatchObject({
      total: 3,
      counts: { denied: 1, newly_approval_gated: 1, unchanged: 1 },
      applied: false,
      proposal_hash: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(simulated.body.denied.map((item: JsonRecord) => item.call_id)).toEqual([`inv_hidden_${scope.token}`]);
    expect(simulated.body.newly_approval_gated.map((item: JsonRecord) => item.call_id)).toEqual([`inv_gate_${scope.token}`]);
    expect(simulated.body.unchanged.map((item: JsonRecord) => item.call_id)).toEqual([`inv_same_${scope.token}`]);

    for (const [callId, toolName, profile, riskLevel] of history) {
      expect(getDb().prepare(`SELECT tool_name, profile, risk_level, policy_decision FROM tool_calls
        WHERE tenant_id = ? AND id = ?`).get(scope.tenantId, callId)).toMatchObject({
        tool_name: toolName,
        profile,
        risk_level: riskLevel,
        policy_decision: 'allow',
      });
    }
    const stillAllowed = await mcp(scope.user, 'tools/call', {
      name: 'knowledge.search',
      arguments: { query: 'simulation must not change live policy', max_results: 3 },
    });
    expect(stillAllowed.error, JSON.stringify(stillAllowed.error)).toBeUndefined();
    expect(stillAllowed.result.structuredContent.status).toBe('succeeded');
    expectAudit(scope.tenantId, 'policy.simulate', simulated.body.proposal_hash);
  });
});

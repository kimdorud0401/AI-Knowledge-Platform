import { beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from './app.js';
import {
  decryptTenantField,
  decryptTenantFieldWithKey,
  inspectTenantEncryptedField,
} from './crypto.js';
import { getDb } from './db.js';
import { configuredTenantKeyResolver } from './enterprise.js';
import { id, nowIso } from './id.js';
import { runRetentionSweep } from './ingest.js';
import { seedIfEmpty } from './seed.js';

type Headers = Record<string, string>;
type JsonRecord = Record<string, any>;

const app = createApp();

beforeAll(async () => { await seedIfEmpty(); });

function token(): string {
  return crypto.randomUUID().replaceAll('-', '').slice(0, 16);
}

function principal(
  tenantId: string,
  principalId: string,
  roles = 'employee,knowledge-admin',
  collectionId = `col_${tenantId}`,
): Headers {
  return {
    'x-tenant-id': tenantId,
    'x-principal-id': principalId,
    'x-roles': roles,
    'x-clearance': 'restricted',
    'x-collections': collectionId,
    'x-projects': `prj_${tenantId}`,
  };
}

function idempotency(prefix: string): string {
  return `${prefix}-${crypto.randomUUID()}`;
}

async function createTenant(
  headers: Headers,
  tenantId: string,
  overrides: JsonRecord = {},
): Promise<JsonRecord> {
  const response = await request(app)
    .post('/api/v1/tenants')
    .set(headers)
    .send({
      id: tenantId,
      name: `Enterprise tenant ${tenantId}`,
      settings: { data_region: 'kr' },
      encryption_key_reference: `key:${tenantId}`,
      retention_defaults: {
        documents: { days: 365 },
        conversations: { days: 365 },
        audit_artifacts: { days: 2_555 },
      },
      quota_profile: { name: 'enterprise', storage_bytes: 1_000_000 },
      feature_flags: { enterprise_foundation: true },
      ...overrides,
    })
    .expect(201);
  return response.body as JsonRecord;
}

async function uploadDocument(
  headers: Headers,
  collectionId: string,
  marker: string,
): Promise<JsonRecord> {
  const response = await request(app)
    .post('/api/v1/documents')
    .set(headers)
    .field('collection_id', collectionId)
    .field('title', marker)
    .field('security_label', 'internal')
    .attach('file', Buffer.from(`# ${marker}\n\n${marker} is tenant-isolated enterprise evidence.`), {
      filename: `${marker}.md`,
      contentType: 'text/markdown',
    })
    .expect(201);
  return response.body as JsonRecord;
}

function insertDocuments(tenantId: string, collectionId: string, count: number): string[] {
  const createdAt = nowIso();
  getDb().prepare(`INSERT INTO collections (id, tenant_id, name, description, updated_at)
    VALUES (?, ?, ?, '', ?)`).run(collectionId, tenantId, collectionId, createdAt);
  const insert = getDb().prepare(`INSERT INTO documents
    (id, tenant_id, collection_id, project_id, title, source_type, mime_type, status,
     security_label, author, language, content_hash, current_version, summary,
     sensitivity_summary, created_at, updated_at)
    VALUES (?, ?, ?, NULL, ?, 'upload', 'text/plain', 'published', 'internal', ?, 'en', ?, 1, '', '{}', ?, ?)`);
  return Array.from({ length: count }, (_, index) => {
    const documentId = id('doc');
    insert.run(
      documentId,
      tenantId,
      collectionId,
      `Bulk delete document ${index + 1}`,
      `admin:${tenantId}`,
      `enterprise-${tenantId}-${index}-${crypto.randomUUID()}`,
      createdAt,
      createdAt,
    );
    return documentId;
  });
}

async function decide(
  headers: Headers,
  approvalId: string,
  decision: 'approved' | 'rejected',
  reason: string,
) {
  return request(app)
    .post(`/api/v1/approvals/${approvalId}/decision`)
    .set(headers)
    .send({ decision, reason });
}

describe('Enterprise foundation requirements', () => {
  it('ADM-001 manages tenant configuration and isolates tenant documents across list, detail, and search APIs', async () => {
    const suffix = token();
    const tenantA = `ten_adm_a_${suffix}`;
    const tenantB = `ten_adm_b_${suffix}`;
    const collectionA = `col_adm_a_${suffix}`;
    const collectionB = `col_adm_b_${suffix}`;
    const administratorId = `admin_adm_${suffix}`;
    const managementHeaders = principal('acme', administratorId);
    const retention = {
      documents: { days: 90 },
      conversations: { days: 30 },
      audit_artifacts: { days: 2_555 },
    };

    const createdA = await createTenant(managementHeaders, tenantA, {
      name: 'ADM tenant A',
      settings: { data_region: 'kr', classification: 'regulated' },
      encryption_key_reference: `kms:${tenantA}:primary`,
      retention_defaults: retention,
      quota_profile: { name: 'regulated', storage_bytes: 4_000_000 },
      feature_flags: { enterprise_search: true, experimental_answers: false },
    });
    await createTenant(managementHeaders, tenantB, { name: 'ADM tenant B' });
    expect(createdA).toMatchObject({
      id: tenantA,
      name: 'ADM tenant A',
      settings: { data_region: 'kr', classification: 'regulated', retention },
      encryption_key_reference: `kms:${tenantA}:primary`,
      key_version: 1,
      retention_defaults: retention,
      quota_profile: { name: 'regulated', storage_bytes: 4_000_000 },
      feature_flags: { enterprise_search: true, experimental_answers: false },
      status: 'active',
    });

    const listed = await request(app).get('/api/v1/tenants').set(managementHeaders).expect(200);
    expect((listed.body.tenants as JsonRecord[]).map((tenant) => tenant.id)).toEqual(
      expect.arrayContaining([tenantA, tenantB]),
    );
    await request(app).get(`/api/v1/tenants/${tenantA}`).set(managementHeaders).expect(200)
      .expect(({ body }) => expect(body).toMatchObject({ id: tenantA, retention_defaults: retention }));

    const patched = await request(app)
      .patch(`/api/v1/tenants/${tenantA}`)
      .set(managementHeaders)
      .send({
        settings: { data_region: 'us', support_tier: 'platinum' },
        quota_profile: { name: 'regulated-plus', storage_bytes: 8_000_000 },
        feature_flags: { enterprise_search: true, legal_hold_ui: true },
      })
      .expect(200);
    expect(patched.body).toMatchObject({
      id: tenantA,
      settings: { data_region: 'us', classification: 'regulated', support_tier: 'platinum' },
      quota_profile: { name: 'regulated-plus', storage_bytes: 8_000_000 },
      feature_flags: { enterprise_search: true, legal_hold_ui: true },
    });
    const settingsAudit = getDb().prepare(`SELECT principal_id, details_json FROM audit_log
      WHERE tenant_id = ? AND resource_type = 'tenant' AND resource_id = ?
        AND action = 'tenant.settings.update' ORDER BY seq DESC LIMIT 1`)
      .get(tenantA, tenantA) as JsonRecord;
    expect(settingsAudit.principal_id).toBe(administratorId);
    expect(JSON.parse(String(settingsAudit.details_json)).changed_fields).toEqual(
      expect.arrayContaining(['settings', 'quota_profile', 'feature_flags']),
    );

    const tenantAHeaders = principal(tenantA, `reader_a_${suffix}`, 'employee,knowledge-admin', collectionA);
    const tenantBHeaders = principal(tenantB, `reader_b_${suffix}`, 'employee,knowledge-admin', collectionB);
    const marker = `TENANTISOLATION${suffix.toUpperCase()}`;
    const uploaded = await uploadDocument(tenantAHeaders, collectionA, marker);
    const documentId = String(uploaded.documentId);

    const ownList = await request(app).get('/api/v1/documents').set(tenantAHeaders).expect(200);
    expect((ownList.body.documents as JsonRecord[]).some((document) => document.id === documentId)).toBe(true);
    const otherList = await request(app).get('/api/v1/documents').set(tenantBHeaders).expect(200);
    expect((otherList.body.documents as JsonRecord[]).some((document) => document.id === documentId)).toBe(false);
    await request(app).get(`/api/v1/documents/${documentId}`).set(tenantBHeaders).expect(404);
    const otherSearch = await request(app).get('/api/v1/search').query({ q: marker }).set(tenantBHeaders).expect(200);
    expect((otherSearch.body.results as JsonRecord[]).some((result) => result.documentId === documentId)).toBe(false);
    expect(JSON.stringify(otherSearch.body.results)).not.toContain(marker);
  });

  it('SEC-008 encrypts stored credentials and rotates them while retaining versioned historical decryption', async () => {
    const suffix = token();
    const tenantId = `ten_crypto_${suffix}`;
    const keyReference = `kms:${tenantId}:data`;
    const administratorId = `admin_crypto_${suffix}`;
    const managementHeaders = principal('acme', administratorId);
    await createTenant(managementHeaders, tenantId, {
      name: 'Encrypted tenant',
      encryption_key_reference: keyReference,
    });
    const tenantHeaders = principal(tenantId, administratorId);
    const modelId = `mdl_crypto_${suffix}`;
    const secret = `credential-${crypto.randomUUID()}`;

    await request(app)
      .post('/api/v1/models')
      .set(tenantHeaders)
      .set('idempotency-key', idempotency('model-encryption'))
      .send({
        id: modelId,
        name: `Encrypted model ${suffix}`,
        kind: 'llm',
        endpoint: 'http://model.internal/v1',
        credential_ref: secret,
        capabilities: ['chat'],
        cost: { input: 0, output: 0 },
        data_policy: 'local-only',
      })
      .expect(201);

    const before = getDb().prepare(`SELECT credential_ref, credential_key_version FROM model_registry
      WHERE tenant_id = ? AND id = ?`).get(tenantId, modelId) as JsonRecord;
    const oldEnvelope = String(before.credential_ref);
    expect(oldEnvelope).not.toContain(secret);
    expect(before.credential_key_version).toBe(1);
    expect(inspectTenantEncryptedField(oldEnvelope)).toMatchObject({
      algorithm: 'A256GCM',
      keyReference,
      keyVersion: 1,
    });
    expect(decryptTenantField(oldEnvelope, {
      resolveKey: configuredTenantKeyResolver,
      associatedData: tenantId,
    })).toBe(secret);

    const rotated = await request(app)
      .post(`/api/v1/tenants/${tenantId}/rotate-key`)
      .set(tenantHeaders)
      .send({ new_key_reference: keyReference, new_key_version: 2 })
      .expect(200);
    expect(rotated.body).toMatchObject({
      tenant_id: tenantId,
      encryption_key_reference: keyReference,
      previous_key_version: 1,
      key_version: 2,
      secrets_rotated: 1,
    });

    const after = getDb().prepare(`SELECT credential_ref, credential_key_version FROM model_registry
      WHERE tenant_id = ? AND id = ?`).get(tenantId, modelId) as JsonRecord;
    const newEnvelope = String(after.credential_ref);
    expect(newEnvelope).not.toBe(oldEnvelope);
    expect(newEnvelope).not.toContain(secret);
    expect(after.credential_key_version).toBe(2);
    expect(inspectTenantEncryptedField(newEnvelope)).toMatchObject({ keyReference, keyVersion: 2 });
    expect(decryptTenantField(newEnvelope, {
      resolveKey: configuredTenantKeyResolver,
      associatedData: tenantId,
    })).toBe(secret);

    const newVersionKey = configuredTenantKeyResolver(keyReference, 2);
    expect(newVersionKey).toBeDefined();
    expect(() => decryptTenantFieldWithKey(oldEnvelope, newVersionKey!, tenantId)).toThrowError(
      expect.objectContaining({ code: 'DECRYPTION_FAILED' }),
    );
    expect(decryptTenantField(oldEnvelope, {
      resolveKey: configuredTenantKeyResolver,
      associatedData: tenantId,
    })).toBe(secret);
    await request(app).get('/api/v1/models').set(tenantHeaders).expect(200)
      .expect(({ body }) => {
        const model = (body.models as JsonRecord[]).find((item) => item.id === modelId);
        expect(model).toMatchObject({ credential_configured: true });
        expect(model).not.toHaveProperty('credential_ref');
        expect(model).not.toHaveProperty('credential_key_version');
      });
  });

  it('SEC-011 enforces document, conversation, and audit legal holds throughout retention until release', async () => {
    const suffix = token();
    const tenantId = `ten_hold_${suffix}`;
    const collectionId = `col_hold_${suffix}`;
    const administratorId = `admin_hold_${suffix}`;
    const managementHeaders = principal('acme', administratorId);
    await createTenant(managementHeaders, tenantId, {
      name: 'Short retention tenant',
      retention_defaults: {
        documents: { days: 0 },
        conversations: { days: 0 },
        audit_artifacts: { days: 0 },
      },
    });
    const tenantHeaders = principal(tenantId, administratorId, 'employee,knowledge-admin', collectionId);
    const marker = `LEGALHOLD${suffix.toUpperCase()}`;
    const uploaded = await uploadDocument(tenantHeaders, collectionId, marker);
    const documentId = String(uploaded.documentId);
    const session = await request(app)
      .post('/api/v1/sessions')
      .set(tenantHeaders)
      .set('idempotency-key', idempotency('held-session'))
      .send({ objective: 'Conversation retained under legal hold', profile: 'knowledge-reader' })
      .expect(201);
    const sessionId = String(session.body.session_id);
    const asOf = new Date(Date.now() + 2 * 24 * 60 * 60 * 1_000).toISOString();

    const documentHold = await request(app).put('/api/v1/legal-holds').set(tenantHeaders).send({
      target_type: 'document',
      target_id: documentId,
      reason: 'Litigation preservation order',
    }).expect(201);
    const conversationHold = await request(app).put('/api/v1/legal-holds').set(tenantHeaders).send({
      target_type: 'conversation',
      target_id: sessionId,
      reason: 'Investigation preservation order',
    }).expect(201);
    const auditHold = await request(app).put('/api/v1/legal-holds').set(tenantHeaders).send({
      target_type: 'audit_range',
      range_start: '1970-01-01T00:00:00.000Z',
      range_end: asOf,
      reason: 'Preserve the complete audit interval',
    }).expect(201);

    const blocked = await request(app).delete(`/api/v1/documents/${documentId}`)
      .set(tenantHeaders).expect(409);
    expect(blocked.body).toMatchObject({ status: 409, code: 'LEGAL_HOLD_ACTIVE' });
    expect((getDb().prepare('SELECT status FROM documents WHERE tenant_id = ? AND id = ?')
      .get(tenantId, documentId) as JsonRecord).status).toBe('published');

    const heldSweep = runRetentionSweep({
      tenantId,
      asOf,
      principalId: 'system:enterprise-retention',
      correlationId: id('trc'),
    });
    expect(heldSweep).toMatchObject({
      deleted: 0,
      held: 1,
      heldDocumentIds: [documentId],
      conversationsDeleted: 0,
      auditArtifactsDeleted: 0,
    });
    expect(getDb().prepare('SELECT id FROM sessions WHERE tenant_id = ? AND id = ?')
      .get(tenantId, sessionId)).toBeDefined();
    const holdAudits = getDb().prepare(`SELECT action, decision FROM audit_log
      WHERE tenant_id = ? AND action IN ('legal_hold.place', 'legal_hold.enforce')`).all(tenantId) as JsonRecord[];
    expect(holdAudits.filter((entry) => entry.action === 'legal_hold.place')).toHaveLength(3);
    expect(holdAudits.some((entry) => entry.action === 'legal_hold.enforce' && entry.decision === 'deny')).toBe(true);

    for (const holdId of [documentHold.body.id, conversationHold.body.id, auditHold.body.id]) {
      await request(app).put('/api/v1/legal-holds').set(tenantHeaders)
        .send({ hold_id: holdId, active: false }).expect(200);
    }
    expect((getDb().prepare(`SELECT count(*) AS count FROM audit_log
      WHERE tenant_id = ? AND action = 'legal_hold.release'`).get(tenantId) as JsonRecord).count).toBe(3);

    const releasedSweep = runRetentionSweep({
      tenantId,
      asOf,
      principalId: 'system:enterprise-retention',
      correlationId: id('trc'),
    });
    expect(releasedSweep.deleted).toBe(1);
    expect(releasedSweep.documentIds).toEqual([documentId]);
    expect(releasedSweep.conversationsDeleted).toBe(1);
    expect(releasedSweep.conversationIds).toEqual([sessionId]);
    expect(releasedSweep.auditArtifactsDeleted).toBeGreaterThan(0);
    expect((getDb().prepare('SELECT status FROM documents WHERE tenant_id = ? AND id = ?')
      .get(tenantId, documentId) as JsonRecord).status).toBe('deleted');
    expect(getDb().prepare('SELECT id FROM sessions WHERE tenant_id = ? AND id = ?')
      .get(tenantId, sessionId)).toBeUndefined();
    expect(getDb().prepare('SELECT deleted_count FROM audit_retention_checkpoints WHERE tenant_id = ?')
      .get(tenantId)).toBeDefined();
  });

  it('SEC-013 requires two distinct administrators before executing a six-document bulk delete', async () => {
    const suffix = token();
    const tenantId = `ten_dual_${suffix}`;
    const collectionId = `col_dual_${suffix}`;
    const initiatorId = `admin_dual_requester_${suffix}`;
    const approverId = `admin_dual_approver_${suffix}`;
    const managementHeaders = principal('acme', initiatorId);
    await createTenant(managementHeaders, tenantId, { name: 'Dual-control tenant' });
    const initiator = principal(tenantId, initiatorId, 'employee,knowledge-admin', collectionId);
    const nonAdmin = principal(tenantId, `employee_dual_${suffix}`, 'employee', collectionId);
    const approver = principal(tenantId, approverId, 'employee,knowledge-admin', collectionId);
    const documentIds = insertDocuments(tenantId, collectionId, 6);

    const initiated = await request(app)
      .post('/api/v1/documents/bulk-delete')
      .set(initiator)
      .send({ document_ids: [...documentIds].reverse() })
      .expect(202);
    expect(initiated.body).toMatchObject({
      status: 'approval_required',
      approval_id: expect.stringMatching(/^apr_/),
      total: 6,
      threshold: 5,
      approval: {
        status: 'pending',
        requested_by: initiatorId,
        action: { kind: 'bulk_document_delete', dual_control: true },
      },
    });
    const approvalId = String(initiated.body.approval_id);
    expect((getDb().prepare(`SELECT count(*) AS count FROM documents
      WHERE tenant_id = ? AND id IN (${documentIds.map(() => '?').join(',')}) AND status = 'published'`)
      .get(tenantId, ...documentIds) as JsonRecord).count).toBe(6);

    const selfApproval = await decide(initiator, approvalId, 'approved', 'Attempting to approve my own delete');
    expect(selfApproval.status).toBe(409);
    expect(selfApproval.body).toMatchObject({ code: 'SELF_APPROVAL_FORBIDDEN', status: 409 });
    const nonAdminApproval = await decide(nonAdmin, approvalId, 'approved', 'I am distinct but not an administrator');
    expect(nonAdminApproval.status).toBe(403);
    expect(nonAdminApproval.body).toMatchObject({ code: 'DUAL_CONTROL_ADMIN_REQUIRED', status: 403 });
    expect((getDb().prepare('SELECT status FROM approvals WHERE tenant_id = ? AND id = ?')
      .get(tenantId, approvalId) as JsonRecord).status).toBe('pending');

    const approved = await decide(approver, approvalId, 'approved', 'Second administrator reviewed the six-document set');
    expect(approved.status).toBe(200);
    expect(approved.body).toMatchObject({
      status: 'executed',
      decided_by: approverId,
      enterprise: {
        kind: 'bulk_document_delete',
        status: 'deleted',
        total: 6,
        approval_id: approvalId,
        approval_status: 'executed',
      },
    });
    const rows = getDb().prepare(`SELECT id, status FROM documents
      WHERE tenant_id = ? AND id IN (${documentIds.map(() => '?').join(',')})`)
      .all(tenantId, ...documentIds) as JsonRecord[];
    expect(rows).toHaveLength(6);
    expect(rows.every((row) => row.status === 'deleted')).toBe(true);
    expect((getDb().prepare('SELECT status, requested_by, decided_by FROM approvals WHERE tenant_id = ? AND id = ?')
      .get(tenantId, approvalId) as JsonRecord)).toMatchObject({
      status: 'executed',
      requested_by: initiatorId,
      decided_by: approverId,
    });
    const bulkAudit = getDb().prepare(`SELECT principal_id, details_json FROM audit_log
      WHERE tenant_id = ? AND resource_id = ? AND action = 'document.bulk_delete' ORDER BY seq DESC LIMIT 1`)
      .get(tenantId, approvalId) as JsonRecord;
    expect(bulkAudit.principal_id).toBe(approverId);
    expect(JSON.parse(String(bulkAudit.details_json))).toMatchObject({
      approval_id: approvalId,
      initiated_by: initiatorId,
      approved_by: approverId,
      dual_control: true,
      threshold: 5,
    });
  });
});

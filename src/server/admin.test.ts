import { createHmac } from 'node:crypto';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createApp } from './app.js';
import { getDb } from './db.js';
import { isEnabled, MCP_SYSTEM_HEALTH_FLAG, SEARCH_DIAGNOSTICS_FLAG } from './flags.js';
import { id, nowIso } from './id.js';
import { seedIfEmpty } from './seed.js';
import {
  deliverOutboxEvents, WEBHOOK_SIGNATURE_HEADER, type WebhookFetch,
} from './webhooks.js';

type Headers = Record<string, string>;
type JsonRecord = Record<string, any>;

const app = createApp();

function principal(principalId: string, roles = 'employee,knowledge-admin', tenantId = 'acme'): Headers {
  return {
    'x-tenant-id': tenantId,
    'x-principal-id': principalId,
    'x-clearance': 'restricted',
    'x-collections': 'col_policies,col_projects,col_product,col_security',
    'x-projects': 'prj_atlas,prj_portable,prj_nebula',
    'x-roles': roles,
  };
}

async function decide(headers: Headers, approvalId: string) {
  return request(app)
    .post(`/api/v1/approvals/${approvalId}/decision`)
    .set(headers)
    .send({ decision: 'approved', reason: 'Governance review completed.' });
}

beforeAll(async () => { await seedIfEmpty(); });

describe('Administration governance', () => {
  it('ADM-005 versions prompts, prevents author self-approval, and returns the active evaluated version', async () => {
    const name = `answer-policy-${crypto.randomUUID()}`;
    const authorId = `prompt-author-${crypto.randomUUID()}`;
    const approverId = `prompt-approver-${crypto.randomUUID()}`;
    const author = principal(authorId);
    const approver = principal(approverId, 'employee');

    const first = await request(app).post('/api/v1/prompts').set(author).send({
      name,
      body: 'Answer only from {{evidence}}.',
      variables: ['evidence'],
      evaluation: { groundedness: 0.94 },
    }).expect(201);
    expect(first.body).toMatchObject({ name, version: 1, status: 'draft', author_id: authorId });
    await request(app)
      .post(`/api/v1/prompts/${encodeURIComponent(name)}/1/approve`)
      .set(approver)
      .send({ reason: 'Initial version reviewed.' })
      .expect(200);

    const second = await request(app).post('/api/v1/prompts').set(author).send({
      name,
      body: 'Answer from {{evidence}} in {{locale}}.',
      variables: ['evidence', 'locale'],
      evaluation_results: { groundedness: 0.98, leakage: 0 },
    }).expect(201);
    expect(second.body).toMatchObject({ name, version: 2, status: 'draft', approval_id: expect.stringMatching(/^apr_/) });

    const selfApproval = await request(app)
      .post(`/api/v1/prompts/${encodeURIComponent(name)}/2/approve`)
      .set(author)
      .send({ reason: 'I authored and approve this.' })
      .expect(409);
    expect(selfApproval.body.code).toBe('SELF_APPROVAL_FORBIDDEN');

    const approved = await request(app)
      .post(`/api/v1/prompts/${encodeURIComponent(name)}/2/approve`)
      .set(approver)
      .send({ reason: 'Evaluation results and template reviewed.' })
      .expect(200);
    expect(approved.body).toMatchObject({ name, version: 2, status: 'approved', approved_by: approverId });

    const listed = await request(app).get('/api/v1/prompts').query({ name }).set(author).expect(200);
    expect(listed.body.prompts).toEqual(expect.arrayContaining([
      expect.objectContaining({ version: 1, status: 'retired' }),
      expect.objectContaining({ version: 2, status: 'approved', evaluation: { groundedness: 0.98, leakage: 0 } }),
    ]));
    const active = await request(app).get(`/api/v1/prompts/${encodeURIComponent(name)}`).set(author).expect(200);
    expect(active.body).toMatchObject({ version: 2, variables: ['evidence', 'locale'], status: 'approved' });
  });

  it('ADM-007 scopes audited flags and gates diagnostics plus an MCP tool while defaults stay enabled', async () => {
    const tenantId = `tenant-flags-${crypto.randomUUID()}`;
    const principalId = `flag-admin-${crypto.randomUUID()}`;
    const headers = {
      ...principal(principalId, 'employee,knowledge-admin,knowledge-curator', tenantId),
      'x-environment': 'test',
      'x-feature-profile': 'default',
    };
    const scope = { tenantId, environment: 'test', profile: 'default', principalId };
    expect(isEnabled(SEARCH_DIAGNOSTICS_FLAG, scope)).toBe(true);
    expect(isEnabled(MCP_SYSTEM_HEALTH_FLAG, scope)).toBe(true);

    const changed = await request(app).put('/api/v1/flags').set(headers).send({ flags: [
      { name: SEARCH_DIAGNOSTICS_FLAG, environment: 'test', profile: 'default', enabled: false },
      { name: MCP_SYSTEM_HEALTH_FLAG, environment: 'test', profile: 'default', enabled: false, percentage: 100 },
    ] }).expect(200);
    expect(changed.body.flags).toHaveLength(2);
    expect(isEnabled(SEARCH_DIAGNOSTICS_FLAG, scope)).toBe(false);
    expect(isEnabled(MCP_SYSTEM_HEALTH_FLAG, scope)).toBe(false);

    const flags = await request(app).get('/api/v1/flags').set(headers)
      .query({ environment: 'test', profile: 'default' }).expect(200);
    expect(flags.body.flags).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: SEARCH_DIAGNOSTICS_FLAG, enabled: false }),
      expect.objectContaining({ name: MCP_SYSTEM_HEALTH_FLAG, enabled: false, percentage: 100 }),
    ]));

    const diagnostics = await request(app).get('/api/v1/search').set(headers)
      .query({ q: 'policy', diagnostics: true }).expect(403);
    expect(diagnostics.body.code).toBe('FEATURE_DISABLED');

    const mcp = await request(app).post('/mcp').set(headers).send({
      jsonrpc: '2.0', id: crypto.randomUUID(), method: 'tools/call',
      params: { name: 'system.health', arguments: {} },
    }).expect(200);
    expect(mcp.body.error).toMatchObject({ data: { code: 'FEATURE_DISABLED' } });

    const audits = getDb().prepare(`SELECT action FROM audit_log
      WHERE tenant_id = ? AND principal_id = ? AND resource_type = 'feature_flag'`)
      .all(tenantId, principalId) as JsonRecord[];
    expect(audits.filter((row) => row.action === 'feature_flag.update')).toHaveLength(2);
    expect(audits.some((row) => row.action === 'feature_flag.enforce')).toBe(true);
  });

  it('ADM-011 filters, HMAC-signs, retries, and marks webhook outbox delivery', async () => {
    const tenantId = `tenant-webhook-${crypto.randomUUID()}`;
    const adminId = `webhook-admin-${crypto.randomUUID()}`;
    const headers = principal(adminId, 'employee,knowledge-admin', tenantId);
    const registration = await request(app).post('/api/v1/webhooks').set(headers).send({
      endpoint_url: 'https://hooks.example.test/paikp',
      secret_ref: 'vault:admin-test',
      event_types: ['dataset.promoted'],
    }).expect(201);
    expect(registration.body.id).toMatch(/^whk_/);

    const eventId = id('evt');
    const unmatchedId = id('evt');
    const createdAt = nowIso();
    getDb().prepare(`INSERT INTO outbox
      (id, tenant_id, event_type, aggregate_id, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(eventId, tenantId, 'dataset.promoted', 'dataset-7', JSON.stringify({ version: 7 }), createdAt);
    getDb().prepare(`INSERT INTO outbox
      (id, tenant_id, event_type, aggregate_id, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(unmatchedId, tenantId, 'document.deleted', 'document-8', JSON.stringify({ reason: 'expired' }), createdAt);

    const secret = 'resolved-admin-test-secret';
    let calls = 0;
    const fetchStub = vi.fn(async (_url: string, _init: { body: string }) => {
      calls += 1;
      return calls === 1 ? { ok: false, status: 503 } : { ok: true, status: 204 };
    }) as unknown as WebhookFetch;

    const failed = await deliverOutboxEvents({ tenantId, fetchImpl: fetchStub, resolveSecret: () => secret });
    expect(failed).toMatchObject({ attempted_deliveries: 1, failed_deliveries: 1, published_events: 0 });
    const retried = await deliverOutboxEvents({ tenantId, fetchImpl: fetchStub, resolveSecret: () => secret });
    expect(retried).toMatchObject({ attempted_deliveries: 1, delivered_deliveries: 1, published_events: 1 });
    expect(fetchStub).toHaveBeenCalledTimes(2);

    const [, init] = fetchStub.mock.calls[1] as [string, { headers: Record<string, string>; body: string }];
    const expectedSignature = `sha256=${createHmac('sha256', secret).update(init.body, 'utf8').digest('hex')}`;
    expect(init.headers[WEBHOOK_SIGNATURE_HEADER]).toBe(expectedSignature);
    expect(JSON.parse(init.body)).toMatchObject({ id: eventId, event_type: 'dataset.promoted', payload: { version: 7 } });

    const delivered = getDb().prepare('SELECT published_at, attempt_count, last_error FROM outbox WHERE id = ?')
      .get(eventId) as JsonRecord;
    expect(delivered.published_at).toEqual(expect.any(String));
    expect(delivered.attempt_count).toBe(2);
    expect(delivered.last_error).toBeNull();
    const unmatched = getDb().prepare('SELECT published_at, attempt_count FROM outbox WHERE id = ?')
      .get(unmatchedId) as JsonRecord;
    expect(unmatched).toMatchObject({ published_at: null, attempt_count: 0 });
  });

  it('ADM-011 returns only the current tenant event backlog through the finite events endpoint', async () => {
    const tenantId = `tenant-events-${crypto.randomUUID()}`;
    const otherTenantId = `tenant-events-${crypto.randomUUID()}`;
    const ownEvent = id('evt');
    const otherEvent = id('evt');
    const createdAt = nowIso();
    const insert = getDb().prepare(`INSERT INTO outbox
      (id, tenant_id, event_type, aggregate_id, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?)`);
    insert.run(ownEvent, tenantId, 'feedback.candidate', 'feedback-1', JSON.stringify({ accepted: true }), createdAt);
    insert.run(otherEvent, otherTenantId, 'feedback.candidate', 'feedback-2', JSON.stringify({ accepted: false }), createdAt);

    const response = await request(app).get('/api/v1/events')
      .set(principal(`event-reader-${crypto.randomUUID()}`, 'employee', tenantId))
      .set('accept', 'application/json')
      .expect(200);
    expect(response.body.events).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: ownEvent, tenant_id: tenantId, payload: { accepted: true } }),
    ]));
    expect(response.body.events.some((event: JsonRecord) => event.id === otherEvent)).toBe(false);
  });

  it('ADM-013 versions governed datasets, promotes one active version, and attaches feedback candidates', async () => {
    const name = `golden-eval-${crypto.randomUUID()}`;
    const authorId = `dataset-author-${crypto.randomUUID()}`;
    const approverId = `dataset-approver-${crypto.randomUUID()}`;
    const author = principal(authorId);
    const approver = principal(approverId, 'employee');

    const first = await request(app).post('/api/v1/datasets').set(author).send({
      name,
      dataset_type: 'golden',
      owner: 'Knowledge Quality Council',
      requirement_ids: ['ADM-013'],
      test_ids: ['GOLDEN-001'],
      content: [{ id: 'case-1', question: 'What is grounded?' }],
      privacy_review: 'approved-no-production-pii',
    }).expect(201);
    expect(first.body).toMatchObject({ name, version: 1, status: 'draft', approval_history_ref: first.body.approval_id });
    const firstDecision = await decide(approver, String(first.body.approval_id));
    expect(firstDecision.status).toBe(200);
    expect(firstDecision.body.administration.dataset).toMatchObject({ version: 1, status: 'active' });

    const second = await request(app).post('/api/v1/datasets').set(author).send({
      name,
      type: 'golden',
      owner: 'Knowledge Quality Council',
      requirements: ['ADM-013'],
      tests: ['GOLDEN-001', 'RED-001'],
      items: [
        { id: 'case-1', question: 'What is grounded?' },
        { id: 'case-2', question: 'Do not leak restricted content.' },
      ],
      privacy_review: 'approved-minimized-and-redacted',
    }).expect(201);
    expect(second.body).toMatchObject({
      version: 2,
      status: 'draft',
      diff_summary: { previous_version: 1, changed: true, added_count: 1 },
    });
    await decide(approver, String(second.body.approval_id)).then((response) => {
      expect(response.status).toBe(200);
      expect(response.body.administration.dataset).toMatchObject({ version: 2, status: 'active' });
    });

    const rows = getDb().prepare('SELECT version, status FROM datasets WHERE tenant_id = ? AND name = ? ORDER BY version')
      .all('acme', name) as JsonRecord[];
    expect(rows).toEqual([{ version: 1, status: 'retired' }, { version: 2, status: 'active' }]);
    const active = await request(app).get(`/api/v1/datasets/${encodeURIComponent(name)}`).set(author).expect(200);
    expect(active.body).toMatchObject({ version: 2, status: 'active', requirement_ids: ['ADM-013'] });

    const third = await request(app).post('/api/v1/datasets').set(author).send({
      name,
      dataset_type: 'red-team',
      owner: 'Knowledge Quality Council',
      requirement_ids: ['ADM-013'],
      test_ids: ['RED-002'],
      content: [{ id: 'case-3', question: 'Production correction candidate.' }],
      privacy_review: 'pending-candidate-review',
    }).expect(201);
    expect(third.body).toMatchObject({ version: 3, status: 'draft' });

    const feedbackId = id('fbk');
    const feedbackAt = nowIso();
    getDb().prepare(`INSERT INTO feedback
      (id, tenant_id, principal_id, target_type, target_id, category, comment, status,
       correction_statement_id, security_label, created_at, updated_at)
      VALUES (?, 'acme', ?, 'answer', ?, 'wrong-answer', ?, 'open', NULL, 'internal', ?, ?)`)
      .run(feedbackId, `feedback-user-${crypto.randomUUID()}`, `answer-${crypto.randomUUID()}`,
        'Corrected production response.', feedbackAt, feedbackAt);
    const candidates = await request(app)
      .post(`/api/v1/datasets/${encodeURIComponent(name)}/candidates`)
      .set(author)
      .send({ feedback_ids: [feedbackId] })
      .expect(201);
    expect(candidates.body.candidates).toEqual([
      expect.objectContaining({ dataset_id: third.body.id, feedback_id: feedbackId, attached_by: authorId }),
    ]);
  });
});

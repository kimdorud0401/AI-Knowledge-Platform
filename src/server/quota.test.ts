import { performance } from 'node:perf_hooks';
import { beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from './app.js';
import { config } from './config.js';
import { getDb } from './db.js';
import { id, nowIso } from './id.js';
import { acquireJobLane, claimNextJob, quotaService, resolveActiveModelId } from './quota.js';
import { seedIfEmpty } from './seed.js';

type Headers = Record<string, string>;
type JsonRecord = Record<string, any>;

const app = createApp();

function headers(tenantId: string, principalId: string, roles = 'employee'): Headers {
  return {
    'x-tenant-id': tenantId,
    'x-principal-id': principalId,
    'x-clearance': 'restricted',
    'x-collections': 'col_policies,col_projects,col_product,col_security,col_quota',
    'x-projects': 'prj_atlas,prj_portable,prj_nebula',
    'x-roles': roles,
  };
}

function admin(tenantId: string, principalId = `admin_${crypto.randomUUID()}`): Headers {
  return headers(tenantId, principalId, 'employee,knowledge-admin');
}

function idempotency(): string {
  return `quota-${crypto.randomUUID()}`;
}

function putQuota(adminHeaders: Headers, body: JsonRecord) {
  return request(app).put('/api/v1/quotas').set(adminHeaders).set('idempotency-key', idempotency()).send(body);
}

async function mcpCall(callHeaders: Headers, name: string, args: JsonRecord = {}): Promise<JsonRecord> {
  const response = await request(app).post('/mcp').set(callHeaders).send({
    jsonrpc: '2.0', id: crypto.randomUUID(), method: 'tools/call', params: { name, arguments: args },
  }).expect(200);
  return response.body as JsonRecord;
}

beforeAll(async () => { await seedIfEmpty(); });

describe('Resource governance', () => {
  it('ADM-012 persists configurable call windows and distinguishes RATE_LIMITED from QUOTA_EXCEEDED', async () => {
    const tenantId = `tenant_quota_${crypto.randomUUID()}`;
    const principalId = `user_quota_${crypto.randomUUID()}`;
    const adminHeaders = admin(tenantId);
    const userHeaders = headers(tenantId, principalId);

    await request(app).get('/api/v1/quotas').set(userHeaders).expect(403)
      .expect(({ body }) => expect(body.code).toBe('ADMIN_REQUIRED'));

    const updated = await putQuota(adminHeaders, {
      dimension: 'principal', dimension_id: principalId, metric: 'calls', limit: 1, window_seconds: 3600,
    }).expect(200);
    expect(updated.body.quotas[0]).toMatchObject({
      tenant_id: tenantId, dimension: 'principal', dimension_id: principalId, metric: 'calls', limit_value: 1,
    });

    const inspected = await request(app).get('/api/v1/quotas').set(adminHeaders).expect(200);
    expect(inspected.body.quotas).toEqual(expect.arrayContaining([
      expect.objectContaining({ dimension: 'principal', dimension_id: principalId, limit_value: 1 }),
    ]));

    await request(app).post('/api/v1/ask').set(userHeaders).send({ question: 'first governed model call' }).expect(200);
    const limited = await request(app).post('/api/v1/ask').set(userHeaders).send({ question: 'second governed model call' }).expect(429);
    expect(limited.headers['content-type']).toContain('application/problem+json');
    expect(limited.body).toMatchObject({
      status: 429,
      code: 'RATE_LIMITED',
      type: 'https://errors.paikp.local/rate-limited',
    });

    const counter = getDb().prepare(`SELECT call_count, window_start FROM usage_counters
      WHERE tenant_id = ? AND dimension = 'principal' AND dimension_id = ? ORDER BY window_start DESC LIMIT 1`)
      .get(tenantId, principalId) as JsonRecord;
    expect(counter.call_count).toBe(1);
    expect(Date.parse(String(counter.window_start))).not.toBeNaN();

    await putQuota(adminHeaders, { dimension: 'storage', metric: 'bytes', limit: 1 }).expect(200);
    const exhausted = await request(app).post('/api/v1/documents').set(userHeaders)
      .field('collection_id', 'col_quota').attach('file', Buffer.from('too large'), 'quota.txt').expect(429);
    expect(exhausted.body).toMatchObject({ status: 429, code: 'QUOTA_EXCEEDED' });
    expect(exhausted.body.code).not.toBe('RATE_LIMITED');

    const audit = getDb().prepare("SELECT count(*) AS count FROM audit_log WHERE tenant_id = ? AND action = 'quota.update'")
      .get(tenantId) as { count: number };
    expect(audit.count).toBeGreaterThanOrEqual(2);
  });

  it('ADM-012 enforces per-tool MCP windows with RFC 9457 error data', async () => {
    const tenantId = `tenant_mcp_quota_${crypto.randomUUID()}`;
    const principalId = `user_mcp_quota_${crypto.randomUUID()}`;
    const callHeaders = headers(tenantId, principalId);
    await putQuota(admin(tenantId), {
      dimension: 'tool', dimension_id: 'system.health', metric: 'calls', limit: 1, window_seconds: 3600,
    }).expect(200);

    const first = await mcpCall(callHeaders, 'system.health');
    expect(first.error).toBeUndefined();
    const second = await mcpCall(callHeaders, 'system.health');
    expect(second.error.data).toMatchObject({
      status: 429,
      code: 'RATE_LIMITED',
      type: 'https://errors.paikp.local/rate-limited',
    });
  });

  it('NFR-021 prioritizes interactive jobs and keeps synchronous search within its stage budgets when batch is saturated', async () => {
    const tenantId = `tenant_lane_${crypto.randomUUID()}`;
    const createdAt = nowIso();
    const runningBatchIds = Array.from({ length: config.batchJobConcurrency }, () => id('job'));
    const interactiveId = id('job');
    const queuedBatchId = id('job');
    const allIds = [...runningBatchIds, interactiveId, queuedBatchId];
    const insert = getDb().prepare(`INSERT INTO jobs
      (id, tenant_id, job_type, lane, status, stage, progress, attempts, checkpoint_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 0, 0, '{}', ?, ?)`);
    for (const jobId of runningBatchIds) insert.run(jobId, tenantId, 'graph_rebuild', 'batch', 'running', 'rebuild', createdAt, createdAt);
    insert.run(queuedBatchId, tenantId, 'llm_enrichment', 'batch', 'queued', 'queued', createdAt, createdAt);
    insert.run(interactiveId, tenantId, 'interactive_refresh', 'interactive', 'queued', 'queued', createdAt, createdAt);

    try {
      const claimed = claimNextJob(tenantId);
      expect(claimed).toMatchObject({ id: interactiveId, lane: 'interactive', status: 'running' });
      const batch = getDb().prepare('SELECT status FROM jobs WHERE id = ?').get(queuedBatchId) as JsonRecord;
      expect(batch.status).toBe('queued');

      const beforeSearchJobs = (getDb().prepare("SELECT count(*) AS count FROM jobs WHERE job_type = 'search'").get() as { count: number }).count;
      const started = performance.now();
      const search = await request(app).get('/api/v1/search').query({ q: 'Atlas' })
        .set(headers('acme', `user_isolation_${crypto.randomUUID()}`)).expect(200);
      const elapsedMs = performance.now() - started;
      expect(search.body.stages.length).toBeGreaterThan(0);
      expect(search.body.stages.every((stage: JsonRecord) => stage.withinBudget === true)).toBe(true);
      expect(elapsedMs).toBeLessThan(2_000);
      const afterSearchJobs = (getDb().prepare("SELECT count(*) AS count FROM jobs WHERE job_type = 'search'").get() as { count: number }).count;
      expect(afterSearchJobs).toBe(beforeSearchJobs);

      const heldReleases: Array<() => void> = [];
      try {
        for (let index = 0; index < config.batchJobConcurrency; index += 1) heldReleases.push(await acquireJobLane('batch'));
        let nextBatchStarted = false;
        const waiting = acquireJobLane('batch').then((release) => { nextBatchStarted = true; return release; });
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(nextBatchStarted).toBe(false);
        heldReleases.shift()!();
        const nextRelease = await waiting;
        expect(nextBatchStarted).toBe(true);
        nextRelease();
      } finally {
        for (const release of heldReleases) release();
      }
    } finally {
      getDb().prepare(`DELETE FROM jobs WHERE id IN (${allIds.map(() => '?').join(',')})`).run(...allIds);
    }
  });

  it('NFR-022 meters character-estimated tokens, calls, and bytes and aggregates the requested period by dimension', async () => {
    const tenantId = `tenant_usage_${crypto.randomUUID()}`;
    const principalId = `user_usage_${crypto.randomUUID()}`;
    const callHeaders = headers(tenantId, principalId);

    await request(app).post('/api/v1/ask').set(callHeaders).send({ question: 'meter this model request' }).expect(200);
    const connector = await mcpCall(callHeaders, 'connector.list');
    expect(connector.error).toBeUndefined();
    quotaService.recordUsage({
      tenantId,
      principalId: 'old_usage',
      tool: 'knowledge.ask',
      operationType: 'model',
      modelId: resolveActiveModelId(tenantId, 'llm'),
      text: 'abcdefgh',
      createdAt: new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString(),
    });

    const currentRows = getDb().prepare(`SELECT * FROM usage_events
      WHERE tenant_id = ? AND principal_id = ? ORDER BY created_at`).all(tenantId, principalId) as JsonRecord[];
    expect(currentRows.map((row) => row.operation_type)).toEqual(expect.arrayContaining(['model', 'embedding', 'rerank', 'connector']));
    expect(currentRows.every((row) => row.calls === 1 && row.tokens === Math.ceil(row.characters / 4) && row.bytes > 0)).toBe(true);

    const usage = await request(app).get('/api/v1/usage').set(callHeaders)
      .query({ period: '24h', group_by: 'operation,model' }).expect(200);
    const expected = currentRows.reduce((totals, row) => ({
      tokens: totals.tokens + Number(row.tokens), calls: totals.calls + Number(row.calls), bytes: totals.bytes + Number(row.bytes),
    }), { tokens: 0, calls: 0, bytes: 0 });
    expect(usage.body.totals).toMatchObject(expected);
    expect(usage.body.groupings.operation.length).toBeGreaterThan(0);
    expect(usage.body.groupings.model.length).toBeGreaterThan(0);
    expect(JSON.stringify(usage.body)).not.toContain('old_usage');
  });

  it('NFR-022 emits budget.exceeded once and rejects further model calls with QUOTA_EXCEEDED', async () => {
    const tenantId = `tenant_budget_${crypto.randomUUID()}`;
    const principalId = `user_budget_${crypto.randomUUID()}`;
    const callHeaders = headers(tenantId, principalId);
    const modelId = resolveActiveModelId(tenantId, 'llm');
    const configured = await request(app).put('/api/v1/budgets').set(admin(tenantId))
      .set('idempotency-key', idempotency())
      .send({ dimension: 'model', model_id: modelId, metric: 'calls', limit: 1, period_seconds: 3600 }).expect(200);
    expect(configured.body.budgets[0]).toMatchObject({ tenant_id: tenantId, model_id: modelId, metric: 'calls', limit_value: 1 });

    await request(app).post('/api/v1/ask').set(callHeaders).send({ question: 'spend the single model call budget' }).expect(200);
    const mcpRejected = await mcpCall(callHeaders, 'knowledge.ask', { question: 'blocked MCP model call' });
    expect(mcpRejected.error.data).toMatchObject({ status: 429, code: 'QUOTA_EXCEEDED' });
    expect(mcpRejected.error.data.code).not.toBe('RATE_LIMITED');

    const restRejected = await request(app).post('/api/v1/ask').set(callHeaders)
      .send({ question: 'blocked REST model call' }).expect(429);
    expect(restRejected.body).toMatchObject({ status: 429, code: 'QUOTA_EXCEEDED' });

    const events = getDb().prepare("SELECT * FROM outbox WHERE tenant_id = ? AND event_type = 'budget.exceeded'")
      .all(tenantId) as JsonRecord[];
    expect(events).toHaveLength(1);
    expect(JSON.parse(String(events[0].payload_json))).toMatchObject({ model_id: modelId, metric: 'calls', limit: 1, used: 1 });
  });
});

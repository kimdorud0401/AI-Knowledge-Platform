import { beforeAll, describe, expect, it, vi, afterEach } from 'vitest';
import request from 'supertest';
import { createApp } from './app.js';
import { AuthorizationService } from './authz.js';
import { getDb } from './db.js';
import { seedIfEmpty } from './seed.js';
import { findPath } from './graph.js';
import { nowIso } from './id.js';
import { config } from './config.js';
import { storeSecret } from './secrets.js';
import { encryptTenantSecret } from './enterprise.js';
import { adapterRegistry } from './adapters.js';
import { answerQuestion } from './search.js';
import { buildContextPackAsync } from './context-pack.js';
import { httpModelAdapter, httpVectorIndexAdapter, indexProviderFragments } from './providers.js';
import { callTool } from './mcp.js';
import { decideApproval, getApproval } from './approvals.js';
import { getEffectiveOntology, proposeOntologyExtension } from './ontology.js';
import type { Principal } from '../shared/types.js';

const app = createApp();
beforeAll(async () => { await seedIfEmpty(); });
afterEach(() => vi.unstubAllGlobals());
function fixture() {
  const token = crypto.randomUUID().replaceAll('-', '');
  const principal: Principal = { tenantId: `test_finish_${token}`, principalId: `curator_${token}`, displayName: 'Curator', roles: ['employee', 'knowledge-curator'], collectionIds: [`col_${token}`], projectIds: [], clearance: 'restricted', locale: 'ko-KR' };
  const headers = { 'x-tenant-id': principal.tenantId, 'x-principal-id': principal.principalId, 'x-roles': principal.roles.join(','), 'x-collections': principal.collectionIds.join(','), 'x-clearance': 'restricted' };
  const write = (url: string, body: unknown, method: 'post' | 'patch' = 'post') => request(app)[method](url).set(headers).set('idempotency-key', crypto.randomUUID()).send(body);
  const upload = () => request(app).post('/api/v1/documents').set(headers).field('collection_id', principal.collectionIds[0]).field('security_label', 'internal').attach('file', Buffer.from(`# Retention ${token}\nCustomer records must be retained for three years. ${token}`), 'source.md');
  return { principal, headers, write, upload, scope: AuthorizationService.resolveScope(principal), token };
}
describe('remaining feature completion', () => {
  it('protects async draft retries and rechecks session capacity after model calls', async () => {
    const f = fixture(); await f.upload().expect(201);
    const restore = adapterRegistry.override('model', 'async-test', { async answer(query, scope, options) {
      await new Promise((resolve) => setTimeout(resolve, 20)); return answerQuestion(query, scope, options);
    } });
    try {
      const key = crypto.randomUUID();
      const responses = await Promise.all([0, 1].map(() => request(app).post('/api/v1/page-management').set(f.headers).set('idempotency-key', key).send({ topic: f.token })));
      expect(responses.map((r) => r.status).sort()).toEqual([201, 409]);
      const count = getDb().prepare('SELECT count(*) AS n FROM materialized_pages WHERE tenant_id = ?').get(f.principal.tenantId) as { n: number };
      expect(count.n).toBe(1);
      const session = await f.write('/api/v1/sessions', { objective: f.token }).expect(201);
      getDb().prepare('UPDATE sessions SET context_pack_count = 9 WHERE id = ?').run(session.body.session_id);
      const packs = await Promise.allSettled([0, 1].map(() => buildContextPackAsync(f.scope, { objective: f.token, sessionId: session.body.session_id })));
      expect(packs.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(packs.filter((r) => r.status === 'rejected')).toHaveLength(1);
    } finally { restore(); }
  });
  it('edits pages with revisions, prevents stale writes, publishes through approval, and protects evidence', async () => {
    const f = fixture(); await f.upload().expect(201);
    const evidence = getDb().prepare('SELECT id FROM evidence WHERE tenant_id = ? LIMIT 1').get(f.principal.tenantId) as { id: string };
    const body = { title: f.token, summary: 'Retention policy', sections: ['Three years'], evidence_ids: [evidence.id] };
    const created = await f.write('/api/v1/page-management', body).expect(201);
    const pid = created.body.id;
    await request(app).get('/api/v1/page-management').set({ ...f.headers, 'x-roles': 'employee' }).expect(403);
    await request(app).get('/api/v1/page-management').set({ ...f.headers, 'x-collections': 'other' }).expect(200).expect((r) => expect(r.body.pages).toEqual([]));
    await f.write(`/api/v1/page-management/${pid}`, { ...body, revision: 'old' }, 'patch').expect(409);
    const edited = await f.write(`/api/v1/page-management/${pid}`, { ...body, summary: 'Revised summary', revision: created.body.revision }, 'patch').expect(200);
    const history = await request(app).get(`/api/v1/page-management/${pid}/revisions`).set(f.headers).expect(200);
    expect(history.body.revisions.some((r: any) => r.page.summary === 'Retention policy')).toBe(true);
    const approval = await f.write(`/api/v1/page-management/${pid}/publish`, { revision: edited.body.revision }).expect(202);
    const pending = await request(app).get('/api/v1/page-management').set(f.headers);
    await f.write(`/api/v1/page-management/${pid}`, { ...body, revision: pending.body.pages[0].revision }, 'patch').expect(409);
    // Cache an empty published-page search before approval; publication must invalidate it.
    await request(app).get(`/api/v1/search?q=${f.token}&type=wiki`).set(f.headers).expect(200);
    await request(app).post(`/api/v1/approvals/${approval.body.id}/decision`).set({ ...f.headers, 'x-principal-id': 'other_reviewer' }).send({ decision: 'approved', reason: 'Evidence checked' }).expect(200);
    const searched = await request(app).get(`/api/v1/search?q=${f.token}&type=wiki`).set(f.headers).expect(200);
    expect(searched.body.results.some((r: any) => r.id === pid)).toBe(true);
    await f.write('/api/v1/page-management', { ...body, evidence_ids: ['missing'] }).expect(422);
  });
  it('creates, edits and retires evidence-backed relations through the management API', async () => {
    const f = fixture(); await f.upload().expect(201);
    const db = getDb(), timestamp = nowIso();
    for (const eid of ['a', 'b']) db.prepare("INSERT INTO entities (id, tenant_id, type, name, aliases_json, summary, status, security_label, created_at, updated_at) VALUES (?, ?, 'Project', ?, '[]', '', 'approved', 'internal', ?, ?)")
      .run(`${f.token}_${eid}`, f.principal.tenantId, eid, timestamp, timestamp);
    const evidence = db.prepare('SELECT id FROM evidence WHERE tenant_id = ? LIMIT 1').get(f.principal.tenantId) as any;
    const body = { source_id: `${f.token}_a`, target_id: `${f.token}_b`, type: 'DEPENDS_ON', label: 'Dependency', evidence_id: evidence.id, status: 'approved' };
    const created = await f.write('/api/v1/relation-management', body).expect(201);
    expect(findPath(f.scope, body.source_id, body.target_id)).not.toBeNull();
    const data = await request(app).get('/api/v1/relation-management').set(f.headers).expect(200);
    const row = data.body.relations.find((r: any) => r.id === created.body.id);
    await f.write(`/api/v1/relation-management/${row.id}`, { ...row, status: 'deprecated' }, 'patch').expect(200);
    expect(findPath(f.scope, body.source_id, body.target_id)).toBeNull();
    await f.write('/api/v1/relation-management', { ...body, target_id: body.source_id }).expect(422);
  });
  it('finds shortest paths beyond the 120-node display cap and obeys depth and ACL', () => {
    const f = fixture(), db = getDb(), timestamp = nowIso();
    for (let n = 0; n < 150; n++) {
      db.prepare("INSERT INTO entities (id, tenant_id, type, name, aliases_json, summary, status, security_label, created_at, updated_at) VALUES (?, ?, 'Project', ?, '[]', '', 'approved', 'internal', ?, ?)").run(`${f.token}_${n}`, f.principal.tenantId, `Node ${n}`, timestamp, timestamp);
      if (n) db.prepare("INSERT INTO relations (id, tenant_id, source_id, target_id, type, label, confidence, status, extractor_version, security_label, created_at) VALUES (?, ?, ?, ?, 'DEPENDS_ON', 'test', 1, 'approved', 'test', 'internal', ?)").run(`${f.token}_r${n}`, f.principal.tenantId, `${f.token}_0`, `${f.token}_${n}`, timestamp);
    }
    expect(findPath(f.scope, `${f.token}_1`, `${f.token}_149`, 2)?.nodes.map((n) => n.id)).toEqual([`${f.token}_1`, `${f.token}_0`, `${f.token}_149`]);
    expect(findPath(f.scope, `${f.token}_1`, `${f.token}_149`, 1)).toBeNull();
    expect(findPath(AuthorizationService.resolveScope({ ...f.principal, clearance: 'public' }), `${f.token}_1`, `${f.token}_149`)).toBeNull();
  });
  it('rejects an MCP rollback when the ontology changes after approval without consuming approval', async () => {
    const f = fixture(); f.principal.roles.push('platform-admin'); await f.upload().expect(201);
    const version = getEffectiveOntology(f.principal.tenantId).version;
    const pending = await callTool('ontology.rollback', { target_version: version }, f.principal, f.scope) as any;
    const approvalId = pending.data?.approval_id;
    expect(approvalId).toBeTruthy();
    decideApproval(f.principal.tenantId, approvalId, { ...f.principal, principalId: 'other' }, 'approved', 'Reviewed', f.token);
    proposeOntologyExtension(f.principal.tenantId, f.principal, { classes: [{ name: `Class${f.token}` }] }, f.token);
    await expect(callTool('ontology.rollback', { target_version: version, approval_id: approvalId }, f.principal, f.scope)).rejects.toMatchObject({ code: 'ONTOLOGY_VERSION_CHANGED' });
    expect(getApproval(f.principal.tenantId, approvalId)?.status).toBe('approved');
  });
  it('persists provider embeddings, validates generated citations and blocks unapproved egress', async () => {
    const f = fixture(); await f.upload().expect(201);
    const previousOrigins = config.providerOrigins, previousVector = config.adapterNames.vectorIndex, previousTimeout = config.providerTimeoutMs;
    const restoreVector = adapterRegistry.select('vectorIndex', 'http');
    const restoreModel = adapterRegistry.select('model', 'http');
    config.providerOrigins = ['http://127.0.0.1:9999']; config.adapterNames.vectorIndex = 'http';
    for (const kind of ['embedding', 'llm']) getDb().prepare("INSERT INTO model_registry (id, tenant_id, name, kind, endpoint, capabilities_json, data_policy, health, status, updated_at) VALUES (?, ?, ?, ?, 'http://127.0.0.1:9999/v1', '{}', 'local', 'healthy', 'active', ?)").run(`${f.token}_${kind}`, f.principal.tenantId, kind, kind, nowIso());
    storeSecret(f.principal.tenantId, 'model-key', 'test-only-provider-key');
    const encryptedRef = encryptTenantSecret(f.principal.tenantId, 'model-key');
    getDb().prepare('UPDATE model_registry SET credential_ref = ?, credential_key_version = ? WHERE tenant_id = ?').run(encryptedRef.ciphertext, encryptedRef.keyVersion, f.principal.tenantId);
    let batches = 0, invalidCitation = false;
    const fetcher = vi.fn(async (url: URL, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      expect(new Headers(init.headers).get('authorization')).toBe('Bearer test-only-provider-key');
      if (String(url).endsWith('/embeddings')) { if (body.input[0].includes('Customer records')) batches++; return Response.json({ data: body.input.map((_: string, index: number) => ({ index, embedding: [1, 0.5, 0.2] })) }); }
      const payload = JSON.parse(body.messages[1].content);
      if (payload.claims) return Response.json({choices: [{message: {content: JSON.stringify({claims: payload.claims.map((claim: any) => ({claim_id: claim.id, verdict: 'supported',
        checks: {entities: true, numbers_dates_units: true, conditions: true, negation: true, time: true, attribution: true},
        support: claim.evidence_ids.map((eid: string) => ({evidence_id: eid, quote: payload.evidence.find((e: any) => e.id === eid).text})), conflicts: []}))})}}]});
      return Response.json({ choices: [{ message: { content: JSON.stringify({ sentences: [{ text: 'Records are retained for three years.', evidenceIds: [invalidCitation ? 'invented' : payload.evidence[0].id], quotes: [payload.evidence[0].text] }] }) } }] });
    });
    vi.stubGlobal('fetch', fetcher);
    try {
      expect((await httpVectorIndexAdapter.search('customer records', f.scope)).plan.retrievalWarnings).toContain('EMBEDDING_INDEX_INCOMPLETE');
      expect(fetcher).not.toHaveBeenCalled();
      await indexProviderFragments(f.scope);
      const first = await httpVectorIndexAdapter.search('customer records', f.scope);
      expect(first.results.length).toBeGreaterThan(0);
      await httpVectorIndexAdapter.search('customer records', f.scope);
      expect(batches).toBe(1);
      const answer = await httpModelAdapter.answer('customer records', f.scope);
      expect(answer.sentences).toHaveLength(1); expect(answer.evidence.length).toBeGreaterThan(0);
      invalidCitation = true;
      await expect(httpModelAdapter.answer('customer records', f.scope)).rejects.toMatchObject({ code: 'MODEL_CITATION_INVALID' });
      config.providerOrigins = [];
      await expect(httpVectorIndexAdapter.search('customer records', f.scope)).rejects.toMatchObject({ code: 'MODEL_EGRESS_DENIED' });
      config.providerOrigins = ['http://127.0.0.1:9999'];
      vi.stubGlobal('fetch', vi.fn(async () => Response.json({ data: [null] })));
      await expect(httpVectorIndexAdapter.search('customer records', f.scope)).rejects.toMatchObject({ code: 'EMBEDDING_INVALID' });
      vi.stubGlobal('fetch', vi.fn(async () => new Response('failure', { status: 503 })));
      await expect(httpVectorIndexAdapter.search('customer records', f.scope)).rejects.toMatchObject({ code: 'MODEL_HTTP_ERROR' });
      config.providerTimeoutMs = 10;
      vi.stubGlobal('fetch', vi.fn((_url, init: RequestInit) => new Promise((_resolve, reject) => {
        if (init.signal?.aborted) reject(new Error('aborted'));
        else init.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      })));
      await expect(httpVectorIndexAdapter.search('customer records', f.scope)).rejects.toMatchObject({ code: 'MODEL_TIMEOUT' });
    } finally { restoreVector(); restoreModel(); config.providerOrigins = previousOrigins; config.adapterNames.vectorIndex = previousVector; config.providerTimeoutMs = previousTimeout; }
  });
});

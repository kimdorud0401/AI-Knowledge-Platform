import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createApp } from './app.js';
import { assertAgentActive, authenticateAgentToken } from './agent-auth.js';
import { builtinOcrAdapter } from './analyzers.js';
import { config } from './config.js';
import { getDb } from './db.js';
import { id, nowIso } from './id.js';
import { createLocalSession } from './local-auth.js';

const origin = 'https://agent-test.example';
const previous = { authMode: config.authMode, publicOrigin: config.publicOrigin };
const app = createApp();
beforeAll(() => Object.assign(config, { authMode: 'local', publicOrigin: origin }));
afterAll(() => Object.assign(config, previous));
function owner(roles = ['employee', 'knowledge-curator']) {
  const userId = id('agent_owner');
  getDb().prepare(`INSERT INTO local_users
    (id, tenant_id, username, email, display_name, password_hash, roles_json, collection_ids_json, project_ids_json,
     clearance, status, created_at, updated_at) VALUES (?, 'acme', ?, ?, 'Agent owner', 'test-only', ?, ?, '[]', 'internal', 'active', ?, ?)`)
    .run(userId, userId, `${userId}@example.test`, JSON.stringify(roles), JSON.stringify(['col_product', 'col_policies']), nowIso(), nowIso());
  return { userId, cookie: `paikp_session=${createLocalSession(userId).token}` };
}
async function connection(account = owner(), fields: Record<string, unknown> = {}) {
  const response = await request(app).post('/api/v1/agent-connections').set('Origin', origin).set('Cookie', account.cookie)
    .send({ name: 'Remote research', scopes: ['knowledge:read'], collection_ids: ['col_product'], expires_in_days: 7, ...fields }).expect(201);
  return { ...account, token: response.body.access_token as string, refresh: response.body.refresh_token as string, connectionId: response.body.connection_id as string };
}
const bearer = (token: string) => `Bearer ${token}`;
const refresh = (token: string) => request(app).post('/auth/agent/token').send({ grant_type: 'refresh_token', refresh_token: token });

describe('remote Agent credentials', () => {
  it('authenticates an independent Agent identity with bounded REST and MCP capabilities and no plaintext persistence', async () => {
    const created = await connection();
    const me = await request(app).get('/api/v1/me').set('Authorization', bearer(created.token))
      .set('x-roles', 'admin').set('x-collections', 'col_security').expect(200);
    expect(me.body.principal.principalId).toBe(`agent:${created.connectionId}`);
    expect(me.body.scope.pushdown.collectionIds).toEqual(['col_product']);
    expect(me.body.principal.roles).not.toContain('admin');
    const documents = await request(app).get('/api/v1/documents').set('Authorization', bearer(created.token)).expect(200);
    expect(documents.body.documents.every((document: Record<string, unknown>) => document.collection_id === 'col_product')).toBe(true);
    const catalog = await request(app).post('/mcp').set('Authorization', bearer(created.token))
      .send({ jsonrpc: '2.0', id: 1, method: 'tools/list' }).expect(200);
    expect(catalog.body.result.tools.some((tool: { name: string }) => tool.name === 'knowledge.search')).toBe(true);
    expect(catalog.body.result.tools.some((tool: { name: string }) => ['wiki.publish', 'ontology.apply_change', 'audit.search'].includes(tool.name))).toBe(false);
    const denied = await request(app).post('/mcp').set('Authorization', bearer(created.token))
      .send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'wiki.publish', arguments: { draft_id: 'any' } } }).expect(200);
    expect(denied.body.error.data.status).toBe(403);
    await request(app).patch('/api/v1/wiki/any').set('Authorization', bearer(created.token)).send({ status: 'published' }).expect(403);
    await request(app).get('/api/v1/admin/users').set('Authorization', bearer(created.token)).expect(403);
    await request(app).get('/api/v1/agent-connections').set('Authorization', bearer(created.token)).expect(403);
    const listed = await request(app).get('/api/v1/agent-connections').set('Cookie', created.cookie).expect(200);
    const persisted = JSON.stringify([getDb().prepare('SELECT * FROM agent_credentials WHERE connection_id = ?').all(created.connectionId),
      getDb().prepare('SELECT * FROM audit_log WHERE resource_id = ?').all(created.connectionId), listed.body]);
    expect(persisted).not.toContain(created.token); expect(persisted).not.toContain(created.refresh);
  });
  it('expires access tokens, rotates both credentials and revokes the family on refresh-token replay', async () => {
    const created = await connection();
    getDb().prepare("UPDATE agent_credentials SET access_expires_at = '2000-01-01' WHERE connection_id = ?").run(created.connectionId);
    await request(app).get('/api/v1/me').set('Authorization', bearer(created.token)).expect(401);
    const rotated = await refresh(created.refresh).expect(200);
    expect(rotated.headers['cache-control']).toBe('no-store');
    expect(rotated.body.access_token).not.toBe(created.token);
    await request(app).get('/api/v1/me').set('Authorization', bearer(rotated.body.access_token)).expect(200);
    await refresh(created.refresh).expect(401);
    await request(app).get('/api/v1/me').set('Authorization', bearer(rotated.body.access_token)).expect(401);
    await refresh(rotated.body.refresh_token).expect(401);
  });
  it('protects issuance and revocation from foreign origins and other accounts, and invalidates sessions immediately', async () => {
    const created = await connection(); const other = owner();
    await request(app).post('/api/v1/agent-connections').set('Cookie', created.cookie).send({ name: 'No origin' }).expect(403);
    const otherList = await request(app).get('/api/v1/agent-connections').set('Cookie', other.cookie).expect(200);
    expect(otherList.body.connections).toEqual([]);
    await request(app).delete(`/api/v1/agent-connections/${created.connectionId}`).set('Cookie', other.cookie).set('Origin', origin).expect(404);
    const session = await request(app).post('/api/v1/sessions').set('Authorization', bearer(created.token))
      .set('idempotency-key', id('idem')).send({ objective: 'Read sources', profile: 'knowledge-reader' }).expect(201);
    await request(app).delete(`/api/v1/agent-connections/${created.connectionId}`).set('Cookie', created.cookie).set('Origin', 'https://foreign.example').expect(403);
    await request(app).delete(`/api/v1/agent-connections/${created.connectionId}`).set('Cookie', created.cookie).set('Origin', origin).expect(204);
    await request(app).get('/api/v1/me').set('Authorization', bearer(created.token)).expect(401);
    await refresh(created.refresh).expect(401);
    expect(getDb().prepare('SELECT status FROM sessions WHERE id = ?').get(session.body.session_id)?.status).toBe('cancelled');
  });
  it('intersects live owner grants and rejects stale execution snapshots and disabled owners', async () => {
    const created = await connection(owner(), { scopes: ['knowledge:read', 'documents:write'] });
    const snapshot = authenticateAgentToken(created.token);
    getDb().prepare("UPDATE local_users SET collection_ids_json = '[]', roles_json = '[\"employee\"]' WHERE id = ?").run(created.userId);
    expect(() => assertAgentActive(snapshot)).toThrow('권한이 변경');
    const me = await request(app).get('/api/v1/me').set('Authorization', bearer(created.token)).expect(200);
    expect(me.body.scope.pushdown.collectionIds).toEqual([]);
    await request(app).post('/api/v1/documents').set('Authorization', bearer(created.token)).send({}).expect(403);
    getDb().prepare("UPDATE local_users SET status = 'disabled' WHERE id = ?").run(created.userId);
    await request(app).get('/api/v1/me').set('Authorization', bearer(created.token)).expect(401);
    await refresh(created.refresh).expect(401);
  });
  it('denies grants broader than the owner and connection expiry even with an unexpired credential', async () => {
    const reader = owner(['employee']);
    for (const fields of [{ scopes: ['knowledge:read', 'documents:write'] }, { collection_ids: ['col_security'] }, { clearance: 'restricted' }, { project_ids: ['*'] }]) {
      await request(app).post('/api/v1/agent-connections').set('Origin', origin).set('Cookie', reader.cookie).send({ name: 'Escalation', ...fields }).expect(403);
    }
    const created = await connection(reader);
    getDb().prepare("UPDATE agent_connections SET expires_at = '2000-01-01' WHERE id = ?").run(created.connectionId);
    await request(app).get('/api/v1/me').set('Authorization', bearer(created.token)).expect(401);
    await refresh(created.refresh).expect(401);
    await request(app).get('/api/v1/me').set('Authorization', 'Bearer arbitrary').set('Cookie', reader.cookie).expect(401);
  });
  it('checks revocation again after OCR before an Agent upload can publish evidence', async () => {
    const created = await connection(owner(), { scopes: ['knowledge:read', 'documents:write'] });
    const title = id('revoked_upload');
    const ocr = vi.spyOn(builtinOcrAdapter, 'recognize').mockImplementationOnce(async () => {
      getDb().prepare('UPDATE agent_connections SET revoked_at = ? WHERE id = ?').run(nowIso(), created.connectionId);
      return { text: `${title} 원문입니다.`, regions: [{ text: title, confidence: 1, page: 1 }] };
    });
    try {
      await request(app).post('/api/v1/documents').set('Authorization', bearer(created.token))
        .field('collection_id', 'col_product').field('title', title).attach('file', Buffer.from('test image'), { filename: 'scan.png', contentType: 'image/png' }).expect(401);
      expect(getDb().prepare('SELECT id FROM documents WHERE title = ?').get(title)).toBeUndefined();
    } finally { ocr.mockRestore(); }
  });
});

it('lets only the signed-in owner replace tokens without extending or widening the grant', async () => {
  const created = await connection(owner(['employee']));
  const path = '/api/v1/agent-connections/' + created.connectionId + '/rotate';
  const list = async () => (await request(app).get('/api/v1/agent-connections').set('Cookie', created.cookie).expect(200)).body;
  const before = await list();
  expect(before).toMatchObject({ clearances: ['public', 'internal'], project_ids: [], scopes: ['knowledge:read'] });
  const revision = before.connections[0].revision;
  expect(revision).toBeTruthy();
  const rotate = (cookie: string) => request(app).post(path).set('Cookie', cookie).set('Origin', origin).send({ revision });
  await request(app).post(path).set('Cookie', created.cookie).send({ revision }).expect(403);
  await request(app).post(path).set('Authorization', bearer(created.token)).set('Origin', origin).send({ revision }).expect(403);
  await rotate(owner().cookie).expect(404);
  const next = await rotate(created.cookie).expect(200);
  expect(next.headers['cache-control']).toContain('no-store');
  expect(next.body.refresh_expires_at).toBe(before.connections[0].expires_at);
  expect(next.body.scope).toBe('knowledge:read');
  await rotate(created.cookie).expect(409);
  await request(app).get('/api/v1/me').set('Authorization', bearer(created.token)).expect(401);
  const me = await request(app).get('/api/v1/me').set('Authorization', bearer(next.body.access_token)).expect(200);
  expect(me.body.scope.pushdown.collectionIds).toEqual(['col_product']);
  const after = await list();
  expect(after.connections[0].revision).not.toEqual(revision);
  expect(JSON.stringify(after)).not.toContain(next.body.access_token);
  await refresh(created.refresh).expect(401);
  await request(app).post(path).set('Cookie', created.cookie).set('Origin', origin).send({ revision: after.connections[0].revision }).expect(409);
});

it('keeps explicitly indefinite credentials revocable and rotates with the same lifetime', async () => {
  const account = owner(['employee']);
  const requestGrant = (fields: object) => request(app).post('/api/v1/agent-connections')
    .set('Cookie', account.cookie).set('Origin', origin).send({ name: 'Reader', ...fields });
  for (const invalid of [null, 0, -1, '3600', 90.5, 1e15, 'never']) {
    await requestGrant({ access_lifetime_seconds: invalid }).expect(400);
  }
  const grant = await requestGrant({ expires_in_days: 'never', access_lifetime_seconds: 'never' }).expect(201);
  expect(grant.body).toMatchObject({ expires_in: null, access_expires_at: null, refresh_expires_at: null,
    connection: { expires_at: null, access_lifetime_seconds: 'never' } });
  const next = await refresh(grant.body.refresh_token).expect(200);
  expect(next.body.access_expires_at).toBeNull();
  await request(app).get('/api/v1/me').set('Authorization', bearer(grant.body.access_token)).expect(401);
  await request(app).get('/api/v1/me').set('Authorization', bearer(next.body.access_token)).expect(200);
  await request(app).delete('/api/v1/agent-connections/' + grant.body.connection_id)
    .set('Cookie', account.cookie).set('Origin', origin).expect(204);
  await request(app).get('/api/v1/me').set('Authorization', bearer(next.body.access_token)).expect(401);
  await refresh(next.body.refresh_token).expect(401);
});

it('preserves custom durations on refresh and caps access at the connection expiry', async () => {
  const timed = await connection(owner(), { expires_in_days: 'never', access_lifetime_seconds: 7200 });
  const next = await refresh(timed.refresh).expect(200);
  expect(next.body.expires_in).toBeGreaterThanOrEqual(7198);
  expect(next.body.expires_in).toBeLessThanOrEqual(7200);
  expect(next.body.refresh_expires_at).toBeNull();
  const limited = await connection(owner(), { expires_in_days: 1, access_lifetime_seconds: 172800 });
  const capped = await refresh(limited.refresh).expect(200);
  expect(capped.body.access_expires_at).toBe(capped.body.refresh_expires_at);
});

it('limits wildcard project suggestions to documents visible to the signed-in owner', async () => {
  const admin = owner(['employee', 'admin']);
  const db = getDb();
  db.prepare('UPDATE local_users SET project_ids_json=? WHERE id=?').run('["*"]', admin.userId);
  const visible = id('visible'), hidden = id('hidden');
  for (const [project, label] of [[visible, 'internal'], [hidden, 'restricted']]) {
    db.prepare(`INSERT INTO documents (id, tenant_id, collection_id, project_id, title, source_type, mime_type,
      security_label, content_hash, created_at, updated_at)
      VALUES (?, 'acme', 'col_product', ?, 'project access', 'upload','text/plain', ?, ?, ?, ?)`)
      .run(id('doc'), project, label, id('content'), nowIso(), nowIso());
  }
  const list = await request(app).get('/api/v1/agent-connections').set('Cookie', admin.cookie).expect(200);
  expect(list.body.project_ids).toContain(visible);
  expect(list.body.project_ids).not.toContain(hidden);
});

import fs from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {config} from './config.js';
import { beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from './app.js';
import { AuthorizationService } from './authz.js';
import { adapterRegistry } from './adapters.js';
import { createBackup, verifyBackup } from './backup.js';
import { buildContextPack } from './context-pack.js';
import { getDb } from './db.js';
import { ingestDocument } from './ingest.js';
import { searchKnowledge, visibleFragmentRows } from './search.js';
import { seedIfEmpty } from './seed.js';
import { softDeleteTenant } from './enterprise.js';
import { createLocalSession, getLocalPrincipal, updateLocalUser } from './local-auth.js';
import { nowIso } from './id.js';
import { executeRegisteredStep, registerStepExecutor } from './workflow-runtime.js';

const app = createApp();
beforeAll(seedIfEmpty);
function fixture() {
  const key = crypto.randomUUID().replaceAll('-', '');
  const principal = { tenantId: `fix_${key}`, principalId: `usr_${key}`, displayName: 'Reviewer', roles: ['employee'], collectionIds: [`col_${key}`], projectIds: ['allowed'], clearance: 'internal' as const, locale: 'en' };
  const scope = AuthorizationService.resolveScope(principal);
  const headers = { 'x-tenant-id': principal.tenantId, 'x-principal-id': principal.principalId, 'x-collections': principal.collectionIds.join(','), 'x-projects': 'allowed', 'x-clearance': 'internal', 'x-roles': 'employee' };
  const ingest = (text: string, overrides = {}) => ingestDocument({ tenantId: principal.tenantId, principalId: principal.principalId, collectionId: principal.collectionIds[0], title: text, filename: 'source.md', mimeType: 'text/markdown', buffer: Buffer.from(text), ...overrides });
  return { key, principal, scope, headers, ingest };
}

describe('audit defect regressions', () => {
  it('rejects forbidden upload targets before persisting jobs or objects', async () => {
    const f = fixture(); const db = getDb();
    const before = adapterRegistry.resolve('objectStore').list().length;
    for (const overrides of [{ collectionId: 'forbidden' }, { projectId: 'forbidden' }, { securityLabel: 'restricted' }]) {
      await expect(f.ingest(`blocked ${f.key}`, { ...overrides, accessScope: f.scope })).rejects.toMatchObject({ code: 'RESOURCE_NOT_FOUND' });
    }
    expect(db.prepare('SELECT count(*) AS n FROM jobs WHERE tenant_id = ?').get(f.principal.tenantId)?.n).toBe(0);
    expect(adapterRegistry.resolve('objectStore').list().length).toBe(before);
    await request(app).post('/api/v1/documents').set(f.headers).field('collection_id', 'forbidden').attach('file', Buffer.from(f.key), 'x.md').expect(404);
  });

  it('treats empty project grants as deny and persists explicit local grants', () => {
    const f = fixture(); const db = getDb(); const at = nowIso();
    db.prepare(`INSERT INTO local_users (id, tenant_id, username, email, display_name, password_hash, roles_json, collection_ids_json, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'Test', 'unused', '["employee"]', ?, 'active', ?, ?)`).run(f.principal.principalId, f.principal.tenantId, f.key, `${f.key}@example.test`, JSON.stringify(f.principal.collectionIds), at, at);
    const { token } = createLocalSession(f.principal.principalId);
    const resource = { tenantId: f.principal.tenantId, projectId: 'allowed', securityLabel: 'internal' };
    expect(AuthorizationService.canRead(AuthorizationService.resolveScope(getLocalPrincipal(token)!), resource)).toBe(false);
    updateLocalUser({ tenantId: f.principal.tenantId, actorId: 'administrator', userId: f.principal.principalId, patch: { project_ids: ['allowed'] } });
    expect(AuthorizationService.canRead(AuthorizationService.resolveScope(getLocalPrincipal(token)!), resource)).toBe(true);
    expect(AuthorizationService.canRead(AuthorizationService.resolveScope({ ...f.principal, projectIds: ['*'] }), resource)).toBe(false);
    expect(AuthorizationService.canRead(AuthorizationService.resolveScope({ ...f.principal, roles: ['admin'], projectIds: ['*'] }), resource)).toBe(true);
  });

  it('filters jobs and notifications by current ACL and makes gaps private', async () => {
    const f = fixture(); const db = getDb();
    await request(app).post('/api/v1/subscriptions').set(f.headers).send({ target_type: 'topic', keyword: f.key }).expect(201);
    const hidden = await f.ingest(`secret ${f.key}`, { securityLabel: 'restricted' });
    const jobs = await request(app).get('/api/v1/jobs').set(f.headers).expect(200);
    expect(JSON.stringify(jobs.body)).not.toContain(hidden.documentId);
    const notifications = await request(app).get('/api/v1/notifications').set(f.headers).expect(200);
    expect(notifications.body.total).toBe(0);
    db.prepare("INSERT INTO knowledge_gaps VALUES (?, ?, 'another-user', 'private question', 'missing', '[]', 'open', ?)").run(`gap_${f.key}`, f.principal.tenantId, nowIso());
    const gaps = await request(app).get('/api/v1/gaps').set(f.headers).expect(200);
    expect(gaps.body.gaps).toEqual([]);
    await request(app).get('/api/v1/telemetry/export').set(f.headers).expect(403);
  });

  it('blocks deleted tenants on HTTP and direct ingestion', async () => {
    const f = fixture(); const at = nowIso();
    getDb().prepare('INSERT INTO tenants (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)').run(f.principal.tenantId, f.key, at, at);
    softDeleteTenant({ tenantId: f.principal.tenantId, principalId: 'admin', correlationId: f.key, approvalId: 'approved-test' });
    await request(app).get('/api/v1/overview').set(f.headers).expect(401);
    await expect(f.ingest('deleted tenant')).rejects.toThrow('TENANT_INACTIVE');
  });

  it('fails image ingestion when no OCR engine is installed', async () => {
    const f = fixture();
    await expect(f.ingest('this is image metadata, not OCR', { filename: 'scan.png', mimeType: 'image/png' })).rejects.toMatchObject({ code: 'OCR_UNAVAILABLE' });
    expect(getDb().prepare('SELECT count(*) AS n FROM documents WHERE tenant_id = ?').get(f.principal.tenantId)?.n).toBe(0);
  });

  it('does not turn supplied outputs into completed workflow steps', async () => {
    const f = fixture(); const headers = { ...f.headers, 'x-roles': 'knowledge-curator' };
    const created = await request(app).post('/api/v1/workflows').set(headers).send({ workflow_id: `wf_${f.key}`, version: '1.0.0', title: 'Unsupported wait', risk: 'R1', steps: [{ id: 'wait', type: 'wait', until: { seconds: 3600 } }] }).expect(201);
    const run = await request(app).post(`/api/v1/workflows/${created.body.id}/execute`).set(headers).send({ step_outputs: { wait: { status: 'completed' } } }).expect(201);
    expect(['verifying', 'completed']).not.toContain(run.body.status);
    expect(JSON.stringify(run.body)).toContain('WORKFLOW_RUNTIME_UNAVAILABLE');
    const context = { tenantId: f.principal.tenantId, principalId: f.principal.principalId, correlationId: f.key };
    expect(() => executeRegisteredStep(context, { type: 'connector', connector: 'absent' }, {})).toThrow('WORKFLOW_RUNTIME_UNAVAILABLE');
    let calls = 0;
    const restore = registerStepExecutor('tool:test-counter', () => ({ actual: ++calls }));
    try { expect(executeRegisteredStep(context, { type: 'tool', tool: 'test-counter' }, {})).toEqual({ actual: 1 }); } finally { restore(); }
  });

  it('uses the selected object store and rejects backups missing referenced originals', async () => {
    const f = fixture(); const base = adapterRegistry.resolve('objectStore'); const memory = new Map<string, Buffer>();
    const metadata = (key: string) => ({ key, bytes: memory.get(key)!.length, updatedAt: nowIso() });
    const restore = adapterRegistry.override('objectStore', `memory-${f.key}`, {
      exists: (key) => memory.has(key) || base.exists(key), read: (key) => memory.get(key) || base.read(key),
      write: (key, value) => { memory.set(key, Buffer.from(value)); return metadata(key); },
      list: () => [...base.list(), ...[...memory.keys()].map(metadata)],
    });
    try {
      await f.ingest(`Adapter source ${f.key}`); expect(memory.size).toBe(1);
      const backup = createBackup(); expect(backup.verified).toBe(true);
      const original = fs.readFileSync(backup.manifestFile, 'utf8'); const manifest = JSON.parse(original);
      manifest.objects = manifest.objects.filter((entry: { path: string }) => !memory.has(entry.path));
      try {
        fs.writeFileSync(backup.manifestFile, JSON.stringify(manifest));
        expect(verifyBackup(backup.manifestFile).findings.some((finding) => finding.code === 'BACKUP_REFERENCE_MISSING')).toBe(true);
      } finally { fs.writeFileSync(backup.manifestFile, original); }
    } finally { for (const [key, value] of memory) base.write(key, value); restore(); }
  });

  it('creates an integrity-checked snapshot from a read-only maintenance connection', () => {
    const reader = new DatabaseSync(config.databasePath, {readOnly: true});
    try {expect(createBackup(undefined, reader).verified).toBe(true);}
    finally {reader.close();}
  });

  it('backs up committed WAL writes while another connection retains an older snapshot', () => {
    const reader = new DatabaseSync(config.databasePath, {readOnly: true});
    reader.exec('BEGIN'); reader.prepare('SELECT count(*) FROM collections').get();
    const marker = `snapshot_${crypto.randomUUID()}`;
    try {
      getDb().prepare("INSERT INTO collections(id,tenant_id,name,updated_at) VALUES(?,'acme',?,?)").run(marker, marker, nowIso());
      const backup = createBackup();
      expect(backup.verified).toBe(true);
      const restored = new DatabaseSync(backup.databaseFile, {readOnly: true});
      try {expect(restored.prepare('SELECT name FROM collections WHERE id=?').get(marker)?.name).toBe(marker);}
      finally {restored.close();}
    } finally {reader.exec('ROLLBACK'); reader.close();}
  });

  it('enforces the serialized context budget without falsifying usage', async () => {
    const f = fixture(); await f.ingest(`Context ${f.key}. This sentence supplies a grounded statement for the budget check.`);
    expect(() => buildContextPack(f.scope, { objective: f.key, tokenBudget: 400 })).toThrow(/requires at least/);
    const pack = buildContextPack(f.scope, { objective: f.key, tokenBudget: 1600 });
    expect((pack.token_budget as { used: number }).used).toBe(Math.ceil(JSON.stringify(pack).length / 3.6));
    expect((pack.token_budget as { used: number }).used).toBeLessThanOrEqual(1600);
  });

  it('applies collection metadata filters to document entities and alias hits', async () => {
    const f = fixture(); const other = `other_${f.key}`;
    await f.ingest(`Shared ${f.key}`, { collectionId: other });
    const scope = AuthorizationService.resolveScope({ ...f.principal, collectionIds: [...f.principal.collectionIds, other] });
    const found = searchKnowledge(f.key, scope, { type: 'entity', noCache: true }); expect(found.results.length).toBeGreaterThan(0);
    expect(searchKnowledge(f.key, scope, { type: 'entity', collectionId: f.principal.collectionIds[0], noCache: true }).results).toEqual([]);
  });

  it('selects accessible hits before the FTS and fragment candidate limits', async () => {
    const f = fixture(); const db = getDb();
    const hidden = await f.ingest(`starvation${f.key} hidden source`, { projectId: 'forbidden' });
    const source = db.prepare('SELECT * FROM fragments WHERE document_id = ?').get(hidden.documentId)!;
    const fields = Object.keys(source); const insert = db.prepare(`INSERT INTO fragments (${fields.join(',')}) VALUES (${fields.map(() => '?').join(',')})`);
    db.exec('SAVEPOINT candidate_fixture');
    try {
      for (let i = 0; i < 490; i++) {
        const fragmentId = `hidden_${f.key}_${i}`;
        insert.run(...fields.map((name) => name === 'id' ? fragmentId : source[name]));
        db.prepare('INSERT INTO fragment_fts_morph VALUES (?, ?, ?, ?, ?, ?, ?)').run(fragmentId, f.principal.tenantId, f.principal.collectionIds[0], 'internal', '', '', `starvation${f.key}`);
        db.prepare('INSERT INTO evidence (id, tenant_id, document_id, fragment_id, quote, location, confidence, security_label, created_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)').run(`ev_${fragmentId}`, f.principal.tenantId, hidden.documentId, fragmentId, String(source.content), 'test', 'internal', nowIso());
      }
      db.exec('RELEASE candidate_fixture');
    } catch (error) { db.exec('ROLLBACK TO candidate_fixture; RELEASE candidate_fixture'); throw error; }
    const allowed = await f.ingest(`starvation${f.key} accessible source`, { projectId: 'allowed' });
    db.prepare("UPDATE fragments SET created_at = '2000-01-01' WHERE document_id = ?").run(allowed.documentId);
    expect(visibleFragmentRows(f.scope, {}, 1)[0]?.document_id).toBe(allowed.documentId);
    expect(searchKnowledge(`starvation${f.key}`, f.scope, { noCache: true, type: 'fragment' }).results.some((result) => result.documentId === allowed.documentId)).toBe(true);
  });
});

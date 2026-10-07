import { beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from './app.js';
import { getDb } from './db.js';
import { seedIfEmpty } from './seed.js';
import { AuthorizationService } from './authz.js';
import { buildContextPack, getContextPack } from './context-pack.js';
import { getGraph, findPath } from './graph.js';
import { readResource } from './mcp.js';
import { searchKnowledge } from './search.js';

const app = createApp();
beforeAll(async () => { await seedIfEmpty(); });
function fixture() {
  const token = crypto.randomUUID().replaceAll('-', '');
  const tenantId = `test_${token}`, collectionId = `col_${token}`;
  const principal = { tenantId, principalId: `curator_${token}`, displayName: 'Curator', roles: ['knowledge-curator'], collectionIds: [collectionId], projectIds: [], clearance: 'restricted' as const, locale: 'ko-KR' };
  const headers = { 'x-tenant-id': tenantId, 'x-principal-id': principal.principalId, 'x-roles': 'knowledge-curator', 'x-collections': collectionId, 'x-clearance': 'restricted' };
  const upload = (text: string, override: Record<string, string> = {}, collection = collectionId, label = 'internal') => request(app).post('/api/v1/documents').set({ ...headers, ...override }).field('collection_id', collection).field('security_label', label).attach('file', Buffer.from(text), 'source.md');
  const remove = (id: string) => request(app).delete(`/api/v1/documents/${id}`).set(headers);
  const entity = (id: string) => (getDb().prepare("SELECT id FROM entities WHERE tenant_id = ? AND external_id = ? AND type = 'Document'").get(tenantId, id) as { id: string }).id;
  return { token, tenantId, collectionId, principal, headers, upload, remove, entity, scope: AuthorizationService.resolveScope(principal) };
}

describe('document consistency', () => {
  it('restores a fresh version without weakening scope or resurrecting old packs', async () => {
    const f = fixture(); const content = `# ${f.token}\nUnique lifecycle evidence ${f.token}`;
    const first = await f.upload(content, {}, f.collectionId, 'confidential').expect(201);
    const pack = buildContextPack(f.scope, { objective: f.token });
    expect((pack.evidence as unknown[]).length).toBeGreaterThan(0);
    await f.remove(first.body.documentId).expect(200);
    expect(getContextPack(f.scope, String(pack.context_pack_id))).toBeNull();
    await f.upload(content, { 'x-roles': 'employee' }).expect(403);
    await f.upload(content, { 'x-collections': 'inaccessible' }).expect(404);
    await f.upload(content, {}, 'other_collection', 'public').expect(404);
    const restored = await f.upload(content, {}, f.collectionId, 'public').expect(201);
    expect(restored.body.documentId).toBe(first.body.documentId);
    expect(restored.body.versionId).not.toBe(first.body.versionId);
    const detail = await request(app).get(`/api/v1/documents/${first.body.documentId}`).set(f.headers).expect(200);
    expect(detail.body).toMatchObject({ current_version: 2, collection_id: f.collectionId, security_label: 'confidential', can_delete: true });
    expect(detail.body.versions).toHaveLength(2);
    expect(detail.body.fragments.length).toBeGreaterThan(0);
    expect(getContextPack(f.scope, String(pack.context_pack_id))).toBeNull();
  });

  it('handles simultaneous uploads and simultaneous restoration without duplicate versions', async () => {
    const f = fixture(); const content = `# Concurrent ${f.token}`;
    const first = await Promise.all([f.upload(content), f.upload(content)]);
    expect(first.map((response) => response.status).sort()).toEqual([200, 201]);
    expect(first[0].body.documentId).toBe(first[1].body.documentId);
    await f.remove(first[0].body.documentId).expect(200);
    const second = await Promise.all([f.upload(content), f.upload(content)]);
    expect(second.map((response) => response.status).sort()).toEqual([200, 201]);
    const versions = getDb().prepare('SELECT version FROM document_versions WHERE document_id = ? ORDER BY version').all(first[0].body.documentId);
    expect(versions.map((row) => row.version)).toEqual([1, 2]);
  });

  it('updates explicit links when either endpoint is deleted or restored and enforces collection scope', async () => {
    const f = fixture();
    const targetText = `# Target ${f.token}`;
    const target = await f.upload(targetText).expect(201);
    const sourceText = `# Source ${f.token}\n[Target](pkp://document/${target.body.documentId})\n[Missing](pkp://document/missing)\nhttps://example.com`;
    const source = await f.upload(sourceText).expect(201);
    const sourceEntity = f.entity(source.body.documentId), targetEntity = f.entity(target.body.documentId);
    expect(getGraph(f.scope, { rootId: sourceEntity }).nodes.filter((node) => node.type === 'DocumentSection')).toHaveLength(2);
    expect(getGraph(f.scope, { rootId: sourceEntity, relationTypes: ['REFERENCES'] }).edges).toHaveLength(1);
    const hiddenScope = AuthorizationService.resolveScope({ ...f.principal, collectionIds: ['other'] });
    expect(getGraph(hiddenScope, { rootId: sourceEntity }).nodes).toEqual([]);
    expect(readResource(hiddenScope, `pkp://document/${source.body.documentId}`)).toBeNull();
    const hidden = await request(app).get('/api/v1/entities').set({ ...f.headers, 'x-collections': 'other' }).expect(200);
    expect(hidden.body.entities).toEqual([]);
    await f.remove(target.body.documentId).expect(200);
    expect(getGraph(f.scope, { rootId: sourceEntity, relationTypes: ['REFERENCES'] }).edges).toEqual([]);
    expect(findPath(f.scope, sourceEntity, targetEntity)).toBeNull();
    await f.upload(targetText).expect(201);
    expect(getGraph(f.scope, { rootId: sourceEntity, relationTypes: ['REFERENCES'] }).edges).toHaveLength(1);
    await f.remove(source.body.documentId).expect(200);
    expect(getGraph(f.scope, { rootId: targetEntity, relationTypes: ['REFERENCES'] }).edges).toEqual([]);
    await f.upload(sourceText).expect(201);
    expect(getGraph(f.scope, { rootId: targetEntity, relationTypes: ['REFERENCES'] }).edges).toHaveLength(1);
  });

  it('requires curator deletion while preserving unrelated context packs', async () => {
    const f = fixture();
    const control = await f.upload(`# Control ${f.token}\ncontrolproof${f.token}`).expect(201);
    const pack = buildContextPack(f.scope, { objective: `controlproof${f.token}` });
    const disposable = await f.upload('# Unrelated temporary record').expect(201);
    await request(app).delete(`/api/v1/documents/${disposable.body.documentId}`).set({ ...f.headers, 'x-roles': 'employee' }).expect(403);
    const employeeRead = await request(app).get(`/api/v1/documents/${control.body.documentId}`).set({ ...f.headers, 'x-roles': 'employee' }).expect(200);
    expect(employeeRead.body.can_delete).toBe(false);
    await f.remove(disposable.body.documentId).expect(200);
    expect(getContextPack(f.scope, String(pack.context_pack_id))).not.toBeNull();
  });

  it('marks derived pages stale and removes them from search when their evidence disappears', async () => {
    const f = fixture(), db = getDb();
    const source = await f.upload(`# Page evidence ${f.token}`).expect(201);
    const evidence = db.prepare('SELECT id FROM evidence WHERE document_id = ?').get(source.body.documentId) as { id: string };
    const pageId = `page_${f.token}`, title = `derived${f.token}`;
    db.prepare(`INSERT INTO materialized_pages
      (id, tenant_id, page_type, slug, title, summary, body_json, evidence_ids_json, generator_version,
       source_snapshot, stale, status, security_label, created_at, updated_at)
      VALUES (?, ?, 'wiki', ?, ?, ?, '{}', ?, 'test', '{}', 0, 'published', 'internal', ?, ?)`)
      .run(pageId, f.tenantId, pageId, title, title, JSON.stringify([evidence.id]), new Date().toISOString(), new Date().toISOString());
    expect(searchKnowledge(title, f.scope, { type: 'wiki' }).results.map((row) => row.id)).toContain(pageId);
    await f.remove(source.body.documentId).expect(200);
    expect(db.prepare('SELECT stale FROM materialized_pages WHERE id = ?').get(pageId)?.stale).toBe(1);
    expect(searchKnowledge(title, f.scope, { type: 'wiki' }).results.map((row) => row.id)).not.toContain(pageId);
  });
});

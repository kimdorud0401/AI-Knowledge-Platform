import { beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from './app.js';
import { getDb } from './db.js';
import { seedIfEmpty } from './seed.js';
import { ingestDocument } from './ingest.js';
import { AuthorizationService } from './authz.js';
import { searchKnowledge } from './search.js';
import { buildContextPack, getContextPack } from './context-pack.js';

const app = createApp();
const headers = { 'x-principal-id': 'version-editor', 'x-collections': 'col_product,col_policies', 'x-clearance': 'internal', 'x-roles': 'knowledge-curator,employee' };
const scope = () => AuthorizationService.resolveScope({ tenantId: 'acme', principalId: 'version-editor', displayName: 'Editor',
  roles: ['knowledge-curator','employee'], collectionIds: ['col_product', 'col_policies'], projectIds: [], clearance: 'internal', locale: 'ko-KR' });
const upload = (title: string, content: string) => request(app).post('/api/v1/documents').set(headers)
  .field('title', title).field('collection_id', 'col_product').field('security_label', 'internal').attach('file', Buffer.from(content), 'version.md');
const replace = (documentId: string, content: string, version = 1, overrides = {}) => request(app)
  .post(`/api/v1/documents/${documentId}/versions`).set({ ...headers, ...overrides }).field('base_version', String(version)).attach('file', Buffer.from(content), 'version.md');
beforeAll(seedIfEmpty);

describe('explicit document updates', () => {
  it('keeps one ID, rejects stale writes, deduplicates retries, and invalidates dependent knowledge', async () => {
    const title = `versionflow${crypto.randomUUID().replaceAll('-', '')}`;
    const oldText = `# ${title}\n\n점검 간격은 7일이다.\n\n이전고유표식abc`;
    const newText = `# ${title}\n\n점검 간격은 14일이다.\n\n새로운고유표식xyz`;
    const first = (await upload(title, oldText).expect(201)).body;
    const evidence = getDb().prepare('SELECT id FROM evidence WHERE tenant_id=? AND document_id=? LIMIT 1').get('acme', first.documentId)!;
    const statementId = `statement_${crypto.randomUUID()}`;
    getDb().prepare(`INSERT INTO statements (id,tenant_id,predicate,object_text,knowledge_type,knowledge_status,confidence,evidence_ids_json,security_label,created_at)
      VALUES (?, 'acme', 'inspection.interval', '점검 간격은 7일이다.', 'Fact', 'published', 1, ?, 'internal', ?)`)
      .run(statementId, JSON.stringify([evidence.id]), new Date().toISOString());
    const page = (await request(app).post('/api/v1/page-management').set(headers).set('idempotency-key', crypto.randomUUID())
      .send({ title, summary: '점검 안내', sections: ['점검 간격은 7일이다.'], evidence_ids: [evidence.id] }).expect(201)).body;
    const pack = buildContextPack(scope(), { objective: title, tokenBudget: 6000 });
    expect((pack.evidence as unknown[]).length).toBeGreaterThan(0);
    const updated = (await replace(first.documentId, newText).expect(201)).body;
    expect(updated).toMatchObject({ documentId: first.documentId, version: 2 });
    expect(getDb().prepare('SELECT knowledge_status,superseded,deprecation_reason,valid_to FROM statements WHERE id=?').get(statementId))
      .toMatchObject({ knowledge_status: 'deprecated', superseded: 1, deprecation_reason: 'source_updated', valid_to: null });
    const retry = (await replace(first.documentId, newText).expect(200)).body;
    expect(retry).toMatchObject({ status: 'duplicate', version: 2 });
    const stale = await replace(first.documentId, `${newText}\n다른 변경`).expect(409);
    expect(stale.body.code).toBe('DOCUMENT_VERSION_CONFLICT');
    const detail = (await request(app).get(`/api/v1/documents/${first.documentId}`).set(headers).expect(200)).body;
    expect(detail.versions.map((v: any) => v.version)).toEqual([2, 1]);
    expect(detail.fragments.map((f: any) => f.content).join('\n')).toContain('14일');
    expect(detail.fragments.map((f: any) => f.content).join('\n')).not.toContain('이전고유표식abc');
    expect(detail.affected_pages).toContainEqual(expect.objectContaining({ id: page.id, stale: 1 }));
    expect(getContextPack(scope(), String(pack.context_pack_id))).toBeNull();
    expect((await request(app).get(`/api/v1/documents/${first.documentId}/versions/1`).set(headers).expect(200)).body.normalized_content).toContain('7일');
    const found = searchKnowledge(title, scope(), { collectionId: 'col_product', type: 'fragment', noCache: true });
    for (const hit of found.results.filter((hit) => hit.documentId === first.documentId)) {
      expect(getDb().prepare('SELECT version_id FROM fragments WHERE id=?').get(hit.id)?.version_id).toBe(updated.versionId);
    }
  });

  it('does not redirect an explicit update to another document with identical bytes', async () => {
    const marker = crypto.randomUUID();
    const first = (await upload(`a ${marker}`, `# A ${marker}`).expect(201)).body;
    await upload(`b ${marker}`, `# B ${marker}`).expect(201);
    const response = await replace(first.documentId, `# B ${marker}`).expect(409);
    expect(response.body.code).toBe('DOCUMENT_CONTENT_CONFLICT');
    expect(getDb().prepare('SELECT current_version FROM documents WHERE id=?').get(first.documentId)?.current_version).toBe(1);
  });

  it('permits only one concurrent change from the same base and enforces permissions', async () => {
    const marker = crypto.randomUUID();
    const first = (await upload(marker, `# ${marker}`).expect(201)).body;
    await replace(first.documentId, `# blocked ${marker}`, 1, { 'x-roles': 'employee' }).expect(403);
    await replace(first.documentId, `# hidden ${marker}`, 1, { 'x-collections': 'col_policies' }).expect(404);
    const results = await Promise.all([replace(first.documentId, `# left ${marker}`), replace(first.documentId, `# right ${marker}`)]);
    expect(results.map((result) => result.status).sort()).toEqual([201, 409]);
    expect(getDb().prepare('SELECT count(*) AS n FROM document_versions WHERE document_id=?').get(first.documentId)?.n).toBe(2);
  });

  it('rejects cross-tenant identity collisions before changing stored documents', async () => {
    const marker = crypto.randomUUID();
    const first = (await upload(marker, `# original ${marker}`).expect(201)).body;
    await expect(ingestDocument({ tenantId: `other-${marker}`, principalId: 'other', documentId: first.documentId,
      collectionId: `other-col-${marker}`, title: 'Must not replace', filename: 'source.md', mimeType: 'text/markdown', buffer: Buffer.from('Wrong tenant') }))
      .rejects.toMatchObject({ code: 'RESOURCE_NOT_FOUND' });
    expect(getDb().prepare('SELECT title FROM documents WHERE id=?').get(first.documentId)?.title).toBe(marker);
  });

  it('paginates the same ACL-filtered document registry through REST and MCP', async () => {
    const marker = `paging${crypto.randomUUID()}`;
    for (const n of [1,2,3]) await upload(`${marker} ${n}`, `# ${marker} ${n}`).expect(201);
    const first = (await request(app).get('/api/v1/documents').set(headers).query({ q: marker, collection: 'col_product', limit: 1 }).expect(200)).body;
    expect(first).toMatchObject({ total: 3, documents: [expect.any(Object)], truncated: true });
    const second = (await request(app).get('/api/v1/documents').set(headers).query({ q: marker, collection: 'col_product', limit: 1, cursor: first.cursor }).expect(200)).body;
    expect(second.documents[0].id).not.toBe(first.documents[0].id);
    await request(app).get('/api/v1/documents').set(headers).query({ q: 'changed', cursor: first.cursor }).expect(400);
    const mcp = (await request(app).post('/mcp').set(headers).send({ jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'document.list', arguments: { query: marker, collection_id: 'col_product', max_results: 1 } } }).expect(200)).body;
    expect(mcp.error).toBeUndefined();
    expect(mcp.result.structuredContent.data).toEqual(first);
  });
});

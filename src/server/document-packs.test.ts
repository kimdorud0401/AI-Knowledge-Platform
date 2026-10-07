import { beforeAll, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createApp } from './app.js';
import { getDb } from './db.js';
import { seedIfEmpty } from './seed.js';
import { adapterRegistry } from './adapters.js';
import { recoverDocumentPackJobs, waitForDocumentPack } from './document-packs.js';
import type { AnswerResponse } from '../shared/types.js';
import { quotaService } from './quota.js';
import { ingestDocument } from './ingest.js';

const app = createApp();
const headers = { 'x-principal-id': 'pack-curator', 'x-roles': 'knowledge-curator', 'x-clearance': 'confidential', 'x-collections': 'col_product', 'x-projects': 'prj_atlas' };
const base = '/api/v1/document-packs';
const manifest = (extra = {}) => ({ format: 'document-pack@1', name: `Pack ${crypto.randomUUID()}`, mode: 'import',
  collection_id: 'col_product', security_label: 'internal', documents: [
    { key: 'install', title: 'Pack install', markdown: `# Install\n\nPack installation evidence ${crypto.randomUUID()}. Restart the service after installation.` },
    { key: 'operations', title: 'Pack operations', markdown: `# Operations\n\nPack operational evidence ${crypto.randomUUID()}. Check cluster status before maintenance.` },
  ], ...extra });
async function create(input = manifest()) { return (await request(app).post(base).set(headers).send(input).expect(201)).body; }
async function run(id: string) {
  await request(app).post(`${base}/${id}/start`).set(headers).send({}).expect(202);
  await waitForDocumentPack(id);
  return (await request(app).get(`${base}/${id}`).set(headers).expect(200)).body;
}
beforeAll(async () => { await seedIfEmpty(); });

describe('AI document packs', () => {
  it('previews without writes and validates mode, duplicate keys and collection permissions', async () => {
    const before = getDb().prepare('SELECT count(*) AS n FROM document_packs').get();
    const input = manifest();
    await request(app).post(`${base}/preview`).set(headers).send(input).expect(200);
    expect(getDb().prepare('SELECT count(*) AS n FROM document_packs').get()).toEqual(before);
    await request(app).post(`${base}/preview`).set(headers).send({ ...input, documents: [input.documents[0], input.documents[0]] }).expect(422);
    await request(app).post(`${base}/preview`).set(headers).send({ ...input, collection_id: 'col_security' }).expect(403);
    await request(app).post(base).set({ ...headers, 'x-roles': 'employee' }).send(input).expect(403);
    await request(app).post(`${base}/preview`).set(headers).send({ ...input, mode: 'generate', topic: 'operations' }).expect(422);
    await request(app).post(`${base}/preview`).set(headers).send({ ...input, documents: Array.from({ length: 101 }, (_, i) => ({ ...input.documents[0], key: `k${i}` })) }).expect(422);
  });

  it('indexes imported originals, creates reviewable drafts, accounts storage and deduplicates replay', async () => {
    const input = manifest();
    const beforeBytes = quotaService.storageUsage('acme').usedBytes;
    const pack = await create(input);
    expect(quotaService.storageUsage('acme').usedBytes).toBeGreaterThan(beforeBytes);
    const result = await run(pack.id);
    expect(result.status, JSON.stringify(result)).toBe('completed');
    expect(result.completed).toBe(2);
    const pages = await request(app).get('/api/v1/page-management').set(headers).expect(200);
    for (const item of result.items) {
      expect(item.markdown).toBeUndefined();
      expect(item.evidence_ids.length).toBeGreaterThan(0);
      expect(pages.body.pages.find((p: any) => p.id === item.page_id)).toMatchObject({ status: 'draft', title: item.title });
      const fragments = getDb().prepare('SELECT count(*) AS n FROM fragments WHERE document_id = ?').get(item.document_id) as any;
      expect(fragments.n).toBeGreaterThan(0);
      const search = await request(app).get('/api/v1/search').set(headers).query({ q: input.documents[0].markdown.split('evidence ')[1].split('.')[0], type: 'fragment', collection: 'col_product' }).expect(200);
      expect(search.body.results.some((r: any) => r.documentId === result.items[0].document_id || r.document_id === result.items[0].document_id)).toBe(true);
    }
    expect((await create(input)).id).toBe(pack.id);
    expect((await run(pack.id)).items.map((i: any) => i.page_id)).toEqual(result.items.map((i: any) => i.page_id));
    const automatic = (await request(app).get(base).set(headers).expect(200)).body.packs.find((p: any) => p.automatic);
    for (const item of result.items) expect(automatic.items.find((i: any) => i.document_id === item.document_id)?.page_id).toBe(item.page_id);
    await request(app).get(`${base}/${pack.id}`).set({ ...headers, 'x-principal-id': 'another-curator' }).expect(404);
    await request(app).get(`${base}/${pack.id}`).set({ ...headers, 'x-collections': 'col_policies' }).expect(404);
  });

  it('retries only failed generations, retains source evidence and never indexes generated prose as evidence', async () => {
    const source = await run((await create()).id);
    const eid = source.items[0].evidence_ids[0];
    const count = getDb().prepare('SELECT count(*) AS n FROM documents').get();
    let fail = true;
    const answer = vi.fn(async (query, scope, options) => {
      expect(scope.pushdown.collectionIds).toEqual(['col_product']);
      expect(options.collectionId).toBe('col_product');
      if (query.includes('second') && fail) throw new Error('Temporary model failure');
      return { answerStatus: 'supported', sentences: [{ text: 'Generated draft grounded in the uploaded original.', evidenceIds: [eid] }], evidence: [{ evidenceId: eid }] } as AnswerResponse;
    });
    const restore = adapterRegistry.override('model', 'pack-test', { answer });
    try {
      const pack = await create(manifest({ mode: 'generate', topic: 'operations', documents: [{ key: 'a', title: 'first' }, { key: 'b', title: 'second' }] }));
      const partial = await run(pack.id);
      expect(partial.status).toBe('partial');
      expect(partial.items[1].error).toContain('Temporary');
      const page = partial.items[0].page_id;
      fail = false;
      const complete = await run(pack.id);
      expect(complete.completed).toBe(2);
      expect(complete.items[0].page_id).toBe(page);
      expect(answer).toHaveBeenCalledTimes(3);
      expect(getDb().prepare('SELECT count(*) AS n FROM documents').get()).toEqual(count);
    } finally { restore(); }
  });

  it('anchors imported pack and Wiki drafts only to the current source version', async () => {
    const suffix = crypto.randomUUID();
    const input = { tenantId: 'acme', principalId: 'pack-curator', collectionId: 'col_product',
      title: '버전 근거 검사', filename: 'versioned.md', mimeType: 'text/markdown', securityLabel: 'internal' as const };
    const first = await ingestDocument({ ...input, buffer: Buffer.from(`# 이전 판본\n\n${suffix}`) });
    const markdown = `# 현재 판본\n\n현재 자료 ${suffix}`;
    await ingestDocument({ ...input, documentId: first.documentId, buffer: Buffer.from(markdown) });
    const duplicate = await ingestDocument({ ...input, documentId: first.documentId, buffer: Buffer.from(markdown) });
    expect(duplicate).toMatchObject({ documentId: first.documentId, status: 'duplicate' });
    const pack = await run((await create(manifest({ documents: [{ key: 'versioned', title: input.title, markdown }] }))).id);
    expect(pack.status).toBe('completed');
    expect(pack.items[0].document_id).toBe(first.documentId);
    const wiki = await request(app).post('/api/v1/page-management/import-markdown').set(headers)
      .field('collection_id', input.collectionId).field('security_label', input.securityLabel)
      .attach('files', Buffer.from(markdown), { filename: 'versioned.md', contentType: 'text/markdown' }).expect(202);
    expect(wiki.body.failed).toBe(0);
    for (const pageId of [pack.items[0].page_id, wiki.body.results[0].page_id]) {
      const versions = getDb().prepare(`SELECT DISTINCT dv.version FROM materialized_pages p
        JOIN json_each(p.evidence_ids_json) j JOIN evidence e ON e.id = j.value
        JOIN fragments f ON f.id = e.fragment_id JOIN document_versions dv ON dv.id = f.version_id
        WHERE p.id = ?`).all(pageId);
      expect(versions).toEqual([expect.objectContaining({ version: 2 })]);
    }
  });

  it('rechecks original ACL after model I/O and hides inaccessible results', async () => {
    const source = await run((await create()).id);
    const item = source.items[0];
    const restore = adapterRegistry.override('model', 'pack-acl-test', { answer: async () => {
      getDb().prepare("UPDATE documents SET security_label = 'restricted' WHERE id = ?").run(item.document_id);
      return { answerStatus: 'supported', sentences: [{ text: 'Must not persist.', evidenceIds: item.evidence_ids }], evidence: item.evidence_ids.map((evidenceId: string) => ({ evidenceId })) } as AnswerResponse;
    } });
    try {
      const result = await run((await create(manifest({ mode: 'generate', topic: 'operations', documents: [{ key: 'a', title: 'first' }] }))).id);
      expect(result.status).toBe('failed');
      expect(result.items[0].page_id).toBeUndefined();
      const hidden = (await request(app).get(`${base}/${source.id}`).set(headers).expect(200)).body;
      expect(hidden.items[0]).toMatchObject({ unavailable: true });
      expect(hidden.items[0].document_id).toBeUndefined();
    } finally {
      restore();
      getDb().prepare("UPDATE documents SET security_label = 'internal' WHERE id = ?").run(item.document_id);
    }
  });

  it('coalesces concurrent starts and pauses between items without losing completed work', async () => {
    const source = await run((await create()).id);
    const eid = source.items[0].evidence_ids[0];
    let release!: () => void; let entered!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const answer = vi.fn(async () => {
      entered(); await gate;
      return { answerStatus: 'supported', sentences: [{ text: 'Verified draft.', evidenceIds: [eid] }], evidence: [{ evidenceId: eid }] } as AnswerResponse;
    });
    const restore = adapterRegistry.override('model', 'pack-concurrency-test', { answer });
    let packId = '';
    try {
      packId = (await create(manifest({ mode: 'generate', topic: 'operations', documents: [{ key: 'a', title: 'first' }, { key: 'b', title: 'second' }] }))).id;
      await request(app).post(`${base}/${packId}/start`).set(headers).send({}).expect(202);
      await started;
      await request(app).post(`${base}/${packId}/start`).set(headers).send({}).expect(202);
      await request(app).post(`${base}/${packId}/pause`).set(headers).send({}).expect(200);
      release(); await waitForDocumentPack(packId);
      const paused = (await request(app).get(`${base}/${packId}`).set(headers).expect(200)).body;
      expect(paused.status).toBe('paused'); expect(paused.completed).toBe(1);
      expect(paused.items[1].status).toBe('pending'); expect(answer).toHaveBeenCalledTimes(1);
      expect((await run(packId)).status).toBe('completed');
      expect(answer).toHaveBeenCalledTimes(2);
    } finally { release(); if (packId) await waitForDocumentPack(packId); restore(); }
  });

  it('recovers a server crash after pause without stranding an in-flight item', async () => {
    const pack = await create();
    const completed = { key: 'install', title: 'Install', status: 'completed', page_id: 'kept' };
    getDb().prepare("UPDATE document_packs SET status = 'paused', items_json = ? WHERE id = ?")
      .run(JSON.stringify([completed, { key: 'operations', title: 'Operations', status: 'running' }]), pack.id);
    recoverDocumentPackJobs();
    const recovered = (await request(app).get(`${base}/${pack.id}`).set(headers).expect(200)).body;
    expect(recovered.status).toBe('paused');
    expect(recovered.items[0]).toEqual(completed);
    expect(recovered.items[1].status).toBe('failed');
    expect(recovered.items[1].error).toContain('재시작');
  });
});

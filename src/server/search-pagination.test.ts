import { expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from './app.js';
import { ingestDocument } from './ingest.js';
import { getDb } from './db.js';
import { id } from './id.js';

const app = createApp();
async function fixture() {
  const tenantId = id('paging'), collectionId = id('collection'), query = id('searchterm');
  const headers = { 'x-tenant-id': tenantId, 'x-principal-id': 'reader', 'x-roles': 'employee,knowledge-curator',
    'x-collections': collectionId, 'x-clearance': 'internal' };
  for (let i = 0; i < 6; i++) await ingestDocument({ tenantId, principalId: 'reader', collectionId,
    title: `${query} record ${i}`, filename: `record-${i}.md`, mimeType: 'text/markdown',
    securityLabel: 'public', buffer: Buffer.from(`# ${query} record ${i}\n\n${query} source number ${i}.`) });
  const filters = { collection_id: collectionId, type: 'fragment' };
  const params = { q: query, collection: collectionId, type: 'fragment', limit: 2 };
  async function mcp(extra: Record<string, unknown> = {}, overrides = {}) {
    const response = await request(app).post('/mcp').set({ ...headers, ...overrides }).send({ jsonrpc: '2.0', id: id('rpc'),
      method: 'tools/call', params: { name: 'knowledge.search', arguments: { query, filters, max_results: 2, ...extra } } }).expect(200);
    return response.body;
  }
  return { tenantId, collectionId, query, headers, params, filters, mcp };
}
const data = (response: any) => {
  expect(response.error, JSON.stringify(response.error)).toBeUndefined();
  return response.result.structuredContent.data;
};
const ids = (response: any) => response.results.map((row: any) => row.id);

it('continues MCP and REST pages interchangeably without repeating results', async () => {
  const f = await fixture();
  const first = data(await f.mcp());
  const same = (await request(app).get('/api/v1/search').set(f.headers).query(f.params).expect(200)).body;
  expect(ids(same)).toEqual(ids(first));
  expect(first.total).toBe(6);
  const second = (await request(app).get('/api/v1/search').set(f.headers).query({ ...f.params, cursor: first.cursor }).expect(200)).body;
  expect(ids(data(await f.mcp({ cursor: first.cursor })))).toEqual(ids(second));
  const third = data(await f.mcp({ cursor: second.cursor }));
  expect(new Set([...ids(first), ...ids(second), ...ids(third)]).size).toBe(6);
  expect(third.truncated).toBe(false);
  expect(third.cursor).toBeUndefined();
});

it('rejects malformed, legacy, cross-query and cross-principal cursors consistently', async () => {
  const f = await fixture(), cursor = data(await f.mcp()).cursor;
  for (const invalid of ['not-json', Buffer.from('{"offset":2}').toString('base64url'), 'a'.repeat(513)]) {
    const rest = await request(app).get('/api/v1/search').set(f.headers).query({ ...f.params, cursor: invalid }).expect(400);
    expect(rest.body.code).toBe('CURSOR_INVALID');
  }
  expect((await f.mcp({ cursor: 'not-json' })).error.data).toMatchObject({ code: 'CURSOR_INVALID', status: 400 });
  expect((await f.mcp({ cursor, query: f.query + ' different' })).error.data.code).toBe('CURSOR_INVALID');
  expect((await f.mcp({ cursor }, { 'x-principal-id': 'other' })).error.data.code).toBe('CURSOR_INVALID');
  const malformed = await request(app).get('/api/v1/search').set(f.headers).query({ ...f.params, cursor: ['a','b'] }).expect(400);
  expect(malformed.body.code).toBe('CURSOR_INVALID');
});

it('requires restarting pagination when source knowledge changes', async () => {
  const f = await fixture(), first = data(await f.mcp());
  getDb().prepare("UPDATE documents SET status='deleted',updated_at=? WHERE id=?")
    .run(new Date(Date.now() + 1000).toISOString(), first.results[0].documentId);
  expect((await f.mcp({ cursor: first.cursor })).error.data.code).toBe('CURSOR_INVALID');
  const restarted = data(await f.mcp());
  expect(restarted.results.every((row: any) => row.documentId !== first.results[0].documentId)).toBe(true);
});

it('filters entity classes before totals and paging in both channels', async () => {
  const f = await fixture();
  const filters = { collection_id: f.collectionId, entity_class: 'Document' };
  const first = data(await f.mcp({ filters, max_results: 1 }));
  expect(first.results).toHaveLength(1);
  expect(first.total).toBe(6);
  expect(first.cursor).toBeTruthy();
  const rest = (await request(app).get('/api/v1/search').set(f.headers)
    .query({ q: f.query, collection: f.collectionId, entity_class: 'Document', limit: 1, cursor: first.cursor }).expect(200)).body;
  expect(rest.total).toBe(6);
  expect(ids(rest)).not.toEqual(ids(first));
  expect(ids(data(await f.mcp({ filters, max_results: 1, cursor: first.cursor })))).toEqual(ids(rest));
});

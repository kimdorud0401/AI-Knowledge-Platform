import { afterEach, expect, it, vi } from 'vitest';
import { AuthorizationService } from './authz.js';
import { config } from './config.js';
import { getDb } from './db.js';
import { encryptTenantSecret } from './enterprise.js';
import { id, nowIso } from './id.js';
import { ingestDocument } from './ingest.js';
import { httpVectorIndexAdapter, indexProviderFragments, providerIndexStatus } from './providers.js';
import { resolveActiveModelId } from './quota.js';
import { revokeCredential } from './security-ops.js';
import { storeSecret } from './secrets.js';
import {visibleFragmentRows} from './search.js';
import type { Principal } from '../shared/types.js';

const origins = config.providerOrigins;
afterEach(() => { config.providerOrigins = origins; vi.unstubAllGlobals(); });

async function fixture(content = 'Customer records must be retained for three years.') {
  const tenantId = id('embedding_tenant'), modelId = id('embedding_model'), collectionId = id('collection');
  const principal: Principal = { tenantId, principalId: 'owner', displayName: 'Owner', roles: ['knowledge-admin'],
    clearance: 'internal', collectionIds: [collectionId], projectIds: [], locale: 'ko-KR' };
  const scope = AuthorizationService.resolveScope(principal);
  const document = await ingestDocument({ tenantId, principalId: principal.principalId, collectionId,
    title: 'Retention', filename: 'retention.md', mimeType: 'text/markdown', securityLabel: 'internal',
    buffer: Buffer.from(content) });
  const insertModel = (model: string, kind = 'embedding', timestamp = '2020-01-01') => getDb().prepare(`
    INSERT INTO model_registry(id,tenant_id,name,kind,endpoint,capabilities_json,data_policy,health,status,updated_at)
    VALUES(?,?,?,?,'http://127.0.0.1:9999/v1','{}','local','healthy','active',?)`)
    .run(model, tenantId, model, kind, timestamp);
  insertModel(modelId);
  const answerId = id('answer_model'); insertModel(answerId, 'llm');
  storeSecret(tenantId, 'embedding-key', 'synthetic-embedding-key');
  const encrypted = encryptTenantSecret(tenantId, 'embedding-key');
  getDb().prepare('UPDATE model_registry SET credential_ref=?,credential_key_version=? WHERE id=?')
    .run(encrypted.ciphertext, encrypted.keyVersion, modelId);
  config.providerOrigins = ['http://127.0.0.1:9999'];
  return { tenantId, modelId, answerId, scope, document, insertModel };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
function respond(change: () => void = () => {}) {
  const fetcher = vi.fn(async (_url: URL, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    change();
    return Response.json({ data: body.input.map((_: string, index: number) => ({ index, embedding: [1, 0.5, 0.2] })) });
  });
  vi.stubGlobal('fetch', fetcher);
  return fetcher;
}
const vectors = (f: Fixture) => getDb().prepare('SELECT * FROM provider_vectors WHERE tenant_id=? ORDER BY fragment_id,provider_key').all(f.tenantId);
const mutations: Array<{ name: string; code: string; apply: (f: Fixture) => void }> = [
  { name: 'disabled model', code: 'MODEL_UNAVAILABLE', apply: f => {
    getDb().prepare("UPDATE model_registry SET status='disabled' WHERE id=?").run(f.modelId);
  } },
  { name: 'replacement model', code: 'MODEL_REVISION_CHANGED', apply: f => { f.insertModel(id('replacement'), 'embedding', nowIso()); } },
  { name: 'changed model configuration', code: 'MODEL_REVISION_CHANGED', apply: f => {
    getDb().prepare(`UPDATE model_registry SET capabilities_json='{"model":"replacement-version"}' WHERE id=?`).run(f.modelId);
  } },
  { name: 'removed endpoint permission', code: 'MODEL_EGRESS_DENIED', apply: () => { config.providerOrigins = []; } },
  { name: 'revoked credential', code: 'CREDENTIAL_REVOKED', apply: f => {
    revokeCredential({ tenantId: f.tenantId, principalId: 'owner', correlationId: id('revoke'),
      resourceType: 'model', resourceId: f.modelId, reason: 'Retire model credential' });
  } },
];

for (const operation of ['index', 'search'] as const) {
  it.each(mutations)(`${operation} rejects an in-flight result after $name`, async ({ code, apply }) => {
    const f = await fixture();
    if (operation === 'search') { respond(); await indexProviderFragments(f.scope); }
    const before = vectors(f), fetcher = respond(() => apply(f));
    const pending = operation === 'index' ? indexProviderFragments(f.scope) : httpVectorIndexAdapter.search('customer records', f.scope);
    await expect(pending).rejects.toMatchObject({ code });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(vectors(f)).toEqual(before);
    expect(getDb().prepare('SELECT id FROM documents WHERE tenant_id=? AND id=?').get(f.tenantId, f.document.documentId)).toBeTruthy();
  });
}

it('indexes the replacement separately, preserves knowledge and answer model, and reuses the old index on rollback', async () => {
  const f = await fixture(); respond();
  const original = await indexProviderFragments(f.scope), oldVectors = vectors(f);
  const documents = getDb().prepare('SELECT * FROM documents WHERE tenant_id=?').all(f.tenantId);
  const replacement = id('replacement'); f.insertModel(replacement, 'embedding', nowIso());
  const fetcher = respond();
  const partial = await httpVectorIndexAdapter.search('customer records', f.scope);
  expect(partial.results.length).toBeGreaterThan(0);
  expect(partial.plan.retrievalWarnings).toContain('EMBEDDING_INDEX_INCOMPLETE');
  expect(fetcher).not.toHaveBeenCalled();
  const next = await indexProviderFragments(f.scope);
  expect(next.provider_key).not.toBe(original.provider_key);
  expect(vectors(f)).toHaveLength(oldVectors.length * 2);
  expect(getDb().prepare('SELECT * FROM documents WHERE tenant_id=?').all(f.tenantId)).toEqual(documents);
  expect(resolveActiveModelId(f.tenantId, 'llm')).toBe(f.answerId);
  expect((await httpVectorIndexAdapter.search('customer records', f.scope)).results.length).toBeGreaterThan(0);
  getDb().prepare("UPDATE model_registry SET status='disabled' WHERE id=?").run(replacement);
  fetcher.mockClear();
  expect((await httpVectorIndexAdapter.search('customer records', f.scope)).results.length).toBeGreaterThan(0);
  expect(fetcher).toHaveBeenCalledTimes(1); // Only the query; stored original fragment vectors are reused.
  expect(JSON.parse(String(fetcher.mock.calls[0][1].body)).input).toEqual(['customer records']);
});

it('keeps existing semantic results and keyword retrieval available while new documents await indexing', async () => {
  const f = await fixture(); respond(); await indexProviderFragments(f.scope);
  await ingestDocument({tenantId: f.tenantId, principalId: 'owner', collectionId: f.scope.pushdown.collectionIds[0],
    title: 'New policy', filename: 'new.md', mimeType: 'text/markdown', securityLabel: 'internal', buffer: Buffer.from('A newly published policy about office access.')});
  const old = await httpVectorIndexAdapter.search('customer records', f.scope);
  expect(old.results.some(row => row.documentId === f.document.documentId)).toBe(true);
  expect(old.plan.retrievalWarnings).toContain('EMBEDDING_INDEX_INCOMPLETE');
  expect((await httpVectorIndexAdapter.search('office access', f.scope)).results.some(row => row.title === 'New policy')).toBe(true);
  await indexProviderFragments(f.scope);
  expect((await httpVectorIndexAdapter.search('customer records', f.scope)).plan.retrievalWarnings || []).not.toContain('EMBEDDING_INDEX_INCOMPLETE');
});

it('finds a semantic match beyond 5,000 fragments without truncating coverage', async () => {
  const f = await fixture(), db = getDb(); respond(); await indexProviderFragments(f.scope);
  const original = db.prepare('SELECT * FROM fragments WHERE document_id=?').get(f.document.documentId)!;
  const stored = db.prepare('SELECT * FROM provider_vectors WHERE tenant_id=?').get(f.tenantId)!;
  const fields = Object.keys(original), insert = db.prepare(`INSERT INTO fragments(${fields.join(',')}) VALUES(${fields.map(() => '?').join(',')})`);
  db.prepare("UPDATE fragments SET created_at='2000-01-01' WHERE id=?").run(original.id);
  db.exec('BEGIN');
  try {
    for (let n = 0; n < 5010; n++) {
      const fragmentId = id('newer_fragment');
      insert.run(...fields.map(field => field === 'id' ? fragmentId : field === 'content' ? 'Unrelated material.' : original[field]));
      db.prepare("INSERT INTO evidence(id,tenant_id,document_id,fragment_id,quote,location,confidence,security_label,created_at) VALUES(?,?,?,?,'Unrelated material.','test',1,'internal','2026-01-01')")
        .run(id('evidence'), f.tenantId, f.document.documentId, fragmentId);
      // No provider vector for the newer material: the older indexed evidence must still be searched.
    }
    db.exec('COMMIT');
  } catch (error) {db.exec('ROLLBACK'); throw error;}
  expect(visibleFragmentRows(f.scope, {}, 240).some(row => row.id === stored.fragment_id)).toBe(false);
  expect(providerIndexStatus(f.scope)).toMatchObject({checked: 5011, indexed: 1, pending: 5010, truncated: false});
  const result = await httpVectorIndexAdapter.search('quasarxylophone', f.scope, {type: 'fragment'});
  expect(result.results.some(row => row.id === stored.fragment_id && row.matchedBy.includes('vector'))).toBe(true);
  expect(result.plan.retrievalWarnings).toContain('EMBEDDING_INDEX_INCOMPLETE');
  expect(result.plan.retrievalWarnings).not.toContain('VECTOR_RETRIEVAL_LIMIT');
});

it('rejects index changes during a query and never ranks a forbidden collection', async () => {
  const f = await fixture(); respond(); await indexProviderFragments(f.scope);
  respond(() => getDb().prepare("UPDATE provider_vectors SET vector_json='[0,1,0]' WHERE tenant_id=?").run(f.tenantId));
  await expect(httpVectorIndexAdapter.search('customer records', f.scope)).rejects.toMatchObject({code: 'INDEX_REVISION_CHANGED'});
  const fetcher = respond();
  const hidden = await httpVectorIndexAdapter.search('customer records', f.scope, {collectionId: 'not-readable'});
  expect(hidden.results).toEqual([]); expect(fetcher).not.toHaveBeenCalled();
});

it('reuses unchanged vectors and invalidates a cursor when a partial index becomes complete', async () => {
  const f = await fixture('Customer records retention.\n\n' + 'Retention details '.repeat(2000));
  const fetcher = respond(); await indexProviderFragments(f.scope, {limit: 1});
  const first = await httpVectorIndexAdapter.search('customer records retention', f.scope, {type: 'fragment', limit: 1});
  expect(first.cursor).toBeTruthy();
  await indexProviderFragments(f.scope, {limit: 128}); fetcher.mockClear();
  await indexProviderFragments(f.scope, {limit: 128}); expect(fetcher).not.toHaveBeenCalled();
  await expect(httpVectorIndexAdapter.search('customer records retention', f.scope, {type: 'fragment', limit: 1, cursor: first.cursor}))
    .rejects.toMatchObject({code: 'CURSOR_INVALID'});
  expect(fetcher).not.toHaveBeenCalled();
});

it('does not send later batches or store returned vectors after document access is revoked', async () => {
  const content = Array.from({ length: 35 }, (_, n) => `Batch ${n}. ${'Customer records '.repeat(250)}.`).join('\n\n');
  const f = await fixture(content);
  expect(f.document.fragmentCount).toBeGreaterThan(32);
  const fetcher = respond(() => {
    getDb().prepare("UPDATE documents SET security_label='restricted' WHERE id=?").run(f.document.documentId);
  });
  const result = await indexProviderFragments(f.scope, { limit: 128 });
  expect(result.processed).toBe(f.document.fragmentCount);
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(vectors(f)).toHaveLength(0);
});

it('continues embedding pages with stable candidates and rejects stale model cursors before sending a query', async () => {
  const f = await fixture();
  for (let i = 0; i < 4; i++) await ingestDocument({ tenantId: f.tenantId, principalId: 'owner',
    collectionId: f.scope.pushdown.collectionIds[0], title: `Customer records ${i}`, filename: `records-${i}.md`,
    mimeType: 'text/markdown', securityLabel: 'internal', buffer: Buffer.from(`Customer records retention note ${i}.`) });
  const fetcher = respond();
  await indexProviderFragments(f.scope);
  const options = { type: 'fragment', limit: 2 };
  const first = await httpVectorIndexAdapter.search('customer records', f.scope, options);
  expect(first.cursor).toBeTruthy();
  const second = await httpVectorIndexAdapter.search('customer records', f.scope, { ...options, cursor: first.cursor });
  expect(second.total).toBe(first.total);
  expect(second.results).toHaveLength(2);
  expect(second.results.every(row => !first.results.some(previous => previous.id === row.id))).toBe(true);
  fetcher.mockClear();
  await expect(httpVectorIndexAdapter.search('customer records', f.scope, { ...options, cursor: 'invalid' }))
    .rejects.toMatchObject({ code: 'CURSOR_INVALID' });
  expect(fetcher).not.toHaveBeenCalled();
  f.insertModel(id('replacement'), 'embedding', nowIso());
  await expect(httpVectorIndexAdapter.search('customer records', f.scope, { ...options, cursor: first.cursor }))
    .rejects.toMatchObject({ code: 'CURSOR_INVALID' });
  expect(fetcher).not.toHaveBeenCalled();
});

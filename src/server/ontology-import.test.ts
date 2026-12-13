import { existsSync, readFileSync, readdirSync } from 'node:fs';
import request from 'supertest';
import { expect, it, vi } from 'vitest';
import { createApp } from './app.js';
import { id } from './id.js';
import { applyOntologyPackImport, updateOntologyPack } from './ontology.js';

const app = createApp();
const url = '/api/v1/ontology/import';
const headers = { 'x-tenant-id': id('tenant'), 'x-roles': 'knowledge-curator', 'x-principal-id': 'reviewer',
  'x-collections': id('collection'), 'x-clearance': 'internal' };

function pack(classes: string[] = []) {
  const packageId = id('pack');
  applyOntologyPackImport(headers['x-tenant-id'], 'reviewer', packageId, headers['x-collections'], { classes }, true);
  return packageId;
}

const document = { '@id': 'https://example.org/Archive', '@type': 'http://www.w3.org/2002/07/owl#Class' };

it('allows only human curators and administrators to preview or submit against a readable active pack', async () => {
  const package_id = pack();
  for (const path of [url, url + '/preview']) {
    const body = { package_id, document, ...(path === url && { preview_id: 'stale' }) };
    const post = (overrides = {}) => request(app).post(path).set({ ...headers, ...overrides }).send(body);
    await post({ 'x-roles': 'employee' }).expect(403);
    await post({ 'x-tenant-id': id('other') }).expect(404);
    await post({ 'x-collections': id('other') }).expect(404);
  }
  updateOntologyPack(headers['x-tenant-id'], package_id, { status: 'paused', collection_id: null }, 'reviewer', id('request'));
  await request(app).post(url + '/preview').set(headers).send({ package_id, document }).expect(404);
});

async function download(package_id: string) {
  const file = await request(app).get('/api/v1/ontology/export').query({ package_id, profile: 'portable' }).set(headers).expect(200);
  return file.body;
}

it('previews portable definitions against the selected pack without changing the target', async () => {
  const package_id = pack(['Shelf', 'Holder']);
  const before = await download(package_id);
  const file = await download(pack(['Shelf', 'holder', 'Book']));
  const preview = await request(app).post(url + '/preview').set(headers).send({ package_id, document: file }).expect(200);
  expect(preview.body).toMatchObject({ package_id, definitions: { classes: ['Book'] }, unchanged: 1,
    conflicts: [expect.stringContaining('holder')], preview_id: expect.any(String) });
  expect(await download(package_id)).toEqual(before);
});

it('binds submission to the reviewed file, pack and version and applies new definitions once', async () => {
  const package_id = pack();
  const body = { package_id, document };
  const preview = await request(app).post(url + '/preview').set(headers).send(body).expect(200);
  const submit = (changes = {}) => request(app).post(url).set(headers).send({ ...body, preview_id: preview.body.preview_id, ...changes });
  await submit({ package_id: pack() }).expect(409);
  await submit({ document: { ...document, '@id': 'https://example.org/Other' } }).expect(409);
  await submit({ scope_type: 'tenant', tool_aliases: {}, approval_id: 'invalid' }).expect(400);
  const applied = await submit().expect(201);
  expect(applied.body).toMatchObject({ extension: { package_id, status: 'applied', classes: [{ name: 'Archive' }] },
    relation_sync: expect.any(Object) });
  await submit().expect(409);
  const again = await request(app).post(url + '/preview').set(headers).send(body).expect(200);
  expect(again.body).toMatchObject({ unchanged: 1, definitions: { classes: [] } });
  await submit({ preview_id: again.body.preview_id }).expect(409);
});

it('limits JSON-LD size and nesting before conversion', async () => {
  const package_id = pack();
  const preview = (extra: unknown) => request(app).post(url + '/preview').set(headers)
    .send({ package_id, document: { ...document, 'https://example.org/value': extra } });
  await preview('x'.repeat(2 * 1024 * 1024)).expect(413);
  await preview(Array.from({ length: 65 }).reduce<unknown>(item => [item], 0)).expect(422);
});

it('validates even independent relation endpoints against the target vocabulary', async () => {
  const source = pack();
  applyOntologyPackImport(headers['x-tenant-id'], 'reviewer', source, headers['x-collections'], {
    constraints: [{ name: 'ownership', relation_type: 'OWNED_BY', source_types: ['Missing'] }],
  }, true);
  await request(app).post(url + '/preview').set(headers).send({ package_id: pack(), document: await download(source) }).expect(422);
});

it('retains review for narrowing changes and prevents stale approvals from replacing newer definitions', async () => {
  const source = pack();
  applyOntologyPackImport(headers['x-tenant-id'], 'reviewer', source, headers['x-collections'], {
    properties: [{ name: 'number', domain: ['Person'], value_type: 'integer' }],
  }, true);
  const package_id = pack();
  const input = { package_id, document: await download(source) };
  const preview = await request(app).post(url + '/preview').set(headers).send(input).expect(200);
  const proposal = await request(app).post(url).set(headers).send({ ...input, preview_id: preview.body.preview_id }).expect(202);
  expect(proposal.body.extension.status).toBe('pending_review');
  applyOntologyPackImport(headers['x-tenant-id'], 'reviewer', package_id, headers['x-collections'], {
    properties: [{ name: 'number', domain: ['Person'], value_type: 'string' }],
  }, true);
  const before = await download(package_id);
  await request(app).post('/api/v1/approvals/' + proposal.body.approval_id + '/decision')
    .set({ ...headers, 'x-roles': 'knowledge-admin', 'x-principal-id': 'approver' })
    .send({ decision: 'approved', reason: 'Reviewed the selected pack.' }).expect(409);
  expect(await download(package_id)).toEqual(before);
});

it('previews portable downloads from all 28 published packs in an empty pack', async () => {
  const paths = readdirSync('packs').map(key => 'packs/' + key + '/ontology-pack.json').filter(path => existsSync(path));
  expect(paths).toHaveLength(28);
  const package_id = pack();
  for (const path of paths) {
    const { state } = JSON.parse(readFileSync(path, 'utf8'));
    const source = pack();
    applyOntologyPackImport(headers['x-tenant-id'], 'reviewer', source, headers['x-collections'], state, true);
    const preview = await request(app).post(url + '/preview').set(headers).send({ package_id, document: await download(source) });
    expect(preview.status, path + ' ' + preview.body.detail).toBe(200);
    expect(preview.body.conflicts, path).toEqual([]);
    const { classes, properties, relation_types, constraints } = state;
    expect(preview.body.definitions, path).toEqual({ classes, properties, relation_types, constraints });
  }
}, 30000);

async function proposeImport() {
  const source = pack();
  applyOntologyPackImport(headers['x-tenant-id'], 'reviewer', source, headers['x-collections'], {
    properties: [{ name: 'archivalNumber', domain: ['Person'], value_type: 'integer' }],
  }, true);
  const input = { package_id: pack(), document: await download(source) };
  const preview = await request(app).post(url + '/preview').set(headers).send(input).expect(200);
  const proposal = await request(app).post(url).set(headers).send({ ...input, preview_id: preview.body.preview_id }).expect(202);
  return proposal.body;
}

const reviewer = { ...headers, 'x-principal-id': 'approver' };
const outside = { ...reviewer, 'x-collections': id('other') };

it('limits import approval access and reminders to human curators with active pack access', async () => {
  const { approval_id } = await proposeImport();
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(Date.now() + 23.5 * 3600000);
    for (const viewer of [outside, { ...reviewer, 'x-roles': 'employee' }]) {
      const list = await request(app).get('/api/v1/approvals').set(viewer).expect(200);
      expect(list.text).not.toContain(approval_id);
      const reminders = await request(app).post('/api/v1/approvals/renotify').set(viewer).expect(200);
      expect(reminders.text).not.toContain(approval_id);
      for (const decision of ['approved', 'rejected']) {
        await request(app).post('/api/v1/approvals/' + approval_id + '/decision')
          .set(viewer).send({ decision, reason: 'Reviewed' }).expect(404);
      }
    }
    const list = await request(app).get('/api/v1/approvals').set(reviewer).expect(200);
    expect(list.body.approvals).toContainEqual(expect.objectContaining({ id: approval_id, renotify_count: 0 }));
    vi.setSystemTime(Date.now() + 3600000);
    await request(app).post('/api/v1/ontology/extensions').set('idempotency-key', id('key')).set(outside).send({ approval_id }).expect(404);
    const expired = await request(app).post('/api/v1/ontology/extensions').set('idempotency-key', id('key')).set(reviewer).send({ approval_id }).expect(200);
    expect(expired.body.extension.status).toBe('rejected');
  } finally {
    vi.useRealTimers();
  }
});

it('protects rejected import approvals across MCP and HTTP retries after access changes', async () => {
  const { approval_id, extension } = await proposeImport();
  await request(app).post('/api/v1/approvals/' + approval_id + '/decision')
    .set({ ...reviewer, 'x-roles': 'knowledge-admin' }).send({ decision: 'rejected', reason: 'Reviewed' }).expect(200);
  for (const name of ['approval.get', 'ontology.apply_change']) {
    const args = name === 'approval.get' ? { approval_id } : { approval_id, change_id: extension.id };
    const result = await request(app).post('/mcp').set({ ...outside, 'x-roles': 'knowledge-admin' })
      .send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }).expect(200);
    expect(result.text).not.toContain('archivalNumber');
  }
  const key = id('key');
  const retry = (viewer: typeof reviewer) => request(app).post('/api/v1/ontology/extensions')
    .set('idempotency-key', key).set(viewer).send({ approval_id });
  await retry(reviewer).expect(200);
  await retry(outside).expect(404);
});

it.each(['entity', 'statement', 'relation'])('requires import approval for a global %s constraint bundled with a new class', async target => {
  const source = pack();
  applyOntologyPackImport(headers['x-tenant-id'], 'reviewer', source, headers['x-collections'], {
    classes: ['Shelf'], constraints: [{ target, required_properties: ['origin'] }],
  }, true);
  const input = { package_id: pack(), document: await download(source) };
  const preview = await request(app).post(url + '/preview').set(headers).send(input).expect(200);
  await request(app).post(url).set(headers).send({ ...input, preview_id: preview.body.preview_id }).expect(202);
});

it('returns the executed import approval on successful application', async () => {
  const { approval_id } = await proposeImport();
  const result = await request(app).post('/api/v1/approvals/' + approval_id + '/decision')
    .set({ ...reviewer, 'x-roles': 'knowledge-admin' }).send({ decision: 'approved', reason: 'Reviewed' }).expect(200);
  expect(result.body).toMatchObject({ status: 'executed', executed_at: expect.any(String),
    ontology: { extension: { status: 'applied' } } });
});

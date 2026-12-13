import { existsSync } from 'node:fs';
import { applyOntologyPackImport, updateOntologyPack } from './ontology.js';
import request from 'supertest';
import { expect, it, vi } from 'vitest';
import { createApp } from './app.js';
import { config } from './config.js';
import { id } from './id.js';

const worker = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async importOriginal => {
  const native = await importOriginal<typeof import('node:child_process')>();
  return { ...native, execFile: (file: string, ...args: any[]) =>
    file === 'test-worker' ? worker(...args) : Reflect.apply(native.execFile, native, [file, ...args]) };
});

const app = createApp();
const url = '/api/v1/ontology/reason';
const headers = { 'x-tenant-id': id('tenant'), 'x-roles': 'knowledge-curator', 'x-principal-id': 'reviewer',
  'x-collections': id('collection'), 'x-clearance': 'internal' };

it('reports missing local OWL RL installation without exposing server paths', async () => {
  const python = config.owlPython;
  const missing = id('missing');
  try {
    config.owlPython = missing;
    const result = await request(app).post(url).set(headers).send({}).expect(503).expect('Cache-Control', 'private, no-store');
    expect(result.body.detail).toContain('npm run owl:install');
    expect(result.text).not.toContain(missing);
  } finally { config.owlPython = python; }
});

function pack() {
  const packageId = id('pack');
  applyOntologyPackImport(headers['x-tenant-id'], 'reviewer', packageId, headers['x-collections'],
    { classes: ['Animal', { name: 'Cat', subClassOf: 'Animal' }, { name: 'Kitten', subClassOf: 'Cat' }] }, true);
  return packageId;
}

it('rejects untrusted input and conceals packs outside the human curator’s current scope', async () => {
  const package_id = pack();
  const post = (overrides = {}) => request(app).post(url).set({ ...headers, ...overrides }).send({ package_id });
  await post({ 'x-roles': 'employee' }).expect(403);
  await post({ 'x-tenant-id': id('other') }).expect(404);
  await post({ 'x-collections': id('other') }).expect(404);
  updateOntologyPack(headers['x-tenant-id'], package_id, { status: 'paused', collection_id: null }, 'reviewer', id('request'));
  await post().expect(404);
  for (const body of [[], { package_id: ' ' }, { package_id: 1 }, { facts: [] }, { document: {} }, { tenant_id: 'other' }])
    await request(app).post(url).set(headers).send(body).expect(400);
  await request(app).post(url).query({ package_id }).set(headers).send({}).expect(400);
});

it.runIf(existsSync(config.owlPython))('runs local OWL RL against only the selected saved schema and leaves the export unchanged', async () => {
  const package_id = pack();
  const download = async () => (await request(app).get('/api/v1/ontology/export').set(headers).query({ package_id }).expect(200)).body;
  const before = await download();
  const result = await request(app).post(url).set({ ...headers, 'x-roles': 'admin' }).send({ package_id })
    .expect(200).expect('Cache-Control', 'private, no-store');
  const derived = { source: 'Kitten', predicate: 'rdfs:subClassOf', target: 'Animal' };
  expect(result.body).toMatchObject({ ontology_version: expect.stringContaining(package_id),
    inferred: expect.arrayContaining([derived]), warnings: expect.any(Array), truncated: false });
  expect(result.body.inferred).not.toContainEqual({ ...derived, target: 'Cat' });
  expect(await download()).toEqual(before);
  const tenant = await request(app).post(url).set(headers).send({}).expect(200);
  expect(tenant.text).not.toContain('Kitten');
  expect(tenant.text).not.toContain(package_id);
});

it('discards results after the saved version or pack access changes during analysis', async () => {
  const python = config.owlPython;
  try {
    config.owlPython = 'test-worker';
    const package_id = pack();
    const run = (change: () => void) => {
      worker.mockImplementationOnce((_args, _options, done) => ({
        stdin: { on() {}, end() {
          change();
          done(null, JSON.stringify({ inferred: [], warnings: [], truncated: false }));
        } },
      }));
      return request(app).post(url).set(headers).send({ package_id });
    };
    await run(() => applyOntologyPackImport(headers['x-tenant-id'], 'reviewer', package_id,
      headers['x-collections'], { classes: ['Lynx'] }, true)).expect(409);
    await run(() => updateOntologyPack(headers['x-tenant-id'], package_id, { status: 'paused', collection_id: null },
      'reviewer', id('request'))).expect(404);
  } finally { config.owlPython = python; }
});

it('keeps service secrets out of the worker and refuses results outside the saved vocabulary', async () => {
  const python = config.owlPython;
  vi.stubEnv('PAIKP_MASTER_KEY', 'service-credential');
  try {
    config.owlPython = 'test-worker';
    worker.mockImplementationOnce((_args, options, done) => ({
      stdin: { on() {}, end(payload: string) {
        expect(options.env).not.toHaveProperty('PAIKP_MASTER_KEY');
        expect(payload).not.toContain('service-credential');
        expect(payload).not.toContain(headers['x-principal-id']);
        done(null, JSON.stringify({ inferred: [{ source: 'ForeignTerm', predicate: 'rdfs:subClassOf',
          target: 'Entity' }], warnings: [], truncated: false }));
      } },
    }));
    const result = await request(app).post(url).set(headers).send({}).expect(502);
    expect(result.text).not.toContain('ForeignTerm');
  } finally {
    config.owlPython = python;
    vi.unstubAllEnvs();
  }
});

it('distinguishes rejected OWL input from an unavailable worker without exposing diagnostics', async () => {
  const python = config.owlPython;
  try {
    config.owlPython = 'test-worker';
    worker.mockImplementationOnce((_args, _options, done) => ({
      stdin: { on() {}, end() { done({ code: 65 }, '', 'private worker diagnostics'); } },
    }));
    const result = await request(app).post(url).set(headers).send({}).expect(422);
    expect(result.body.detail).toContain('10,000');
    expect(result.text).not.toContain('private worker diagnostics');
  } finally { config.owlPython = python; }
});

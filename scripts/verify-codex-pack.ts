// Opt-in live integration test: uses Codex account quota and synthetic documents only.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import request from 'supertest';

process.env.PAIKP_DATA_DIR = mkdtempSync(path.join(tmpdir(), 'paikp-luna-integration-'));
process.env.PAIKP_AUTH_MODE = 'demo';
// Intentionally use project defaults, without a local .env.codex or model override.
delete process.env.PAIKP_MODEL_ADAPTER;
delete process.env.PAIKP_CODEX_ENABLED;
delete process.env.PAIKP_OFFLINE;
process.env.PAIKP_VECTOR_INDEX_ADAPTER = 'builtin';
const { getDb } = await import('../src/server/db.js');
const { createApp } = await import('../src/server/app.js');
const { waitForDocumentPack } = await import('../src/server/document-packs.js');
const { ensureProjectModel } = await import('../src/server/project-model.js');
const { config } = await import('../src/server/config.js');
assert.equal(config.adapterNames.model, 'codex');
const db = getDb();
const stamp = new Date().toISOString();
db.prepare('INSERT INTO tenants (id, name, created_at) VALUES (?, ?, ?)').run('luna_verify', 'Synthetic verification', stamp);
db.prepare('INSERT INTO collections (id, tenant_id, name, description, updated_at) VALUES (?, ?, ?, ?, ?)').run('luna_sources', 'luna_verify', 'Synthetic sources', '', stamp);
ensureProjectModel('luna_verify');
const app = createApp();
const headers = { 'x-tenant-id': 'luna_verify', 'x-principal-id': 'verifier', 'x-roles': 'knowledge-curator', 'x-collections': 'luna_sources', 'x-clearance': 'internal' };
await request(app).post('/api/v1/documents').set(headers).field('collection_id', 'luna_sources').field('security_label', 'internal')
  .attach('file', Buffer.from('# Test service restart\n\nThe test service restarts every Sunday at 03:00 UTC. Inspect the health endpoint after restart.'), 'synthetic.md').expect(201);
const pack = await request(app).post('/api/v1/document-packs').set(headers).send({
  format: 'document-pack@1', name: 'Luna live verification', mode: 'generate', collection_id: 'luna_sources', security_label: 'internal',
  topic: 'Write an operational note using the test service restart schedule and verification procedure.',
  documents: [{ key: 'restart', title: 'Test service restart procedure' }],
}).expect(201);
await request(app).post(`/api/v1/document-packs/${pack.body.id}/start`).set(headers).send({}).expect(202);
await waitForDocumentPack(pack.body.id);
const result = (await request(app).get(`/api/v1/document-packs/${pack.body.id}`).set(headers).expect(200)).body;
assert.equal(result.status, 'completed', JSON.stringify(result));
assert.equal(result.items[0].engine, 'codex');
assert.ok(result.items[0].evidence_ids.length > 0);
const draft = db.prepare('SELECT status, generator_version, body_json FROM materialized_pages WHERE id = ?').get(result.items[0].page_id) as any;
assert.equal(draft.status, 'draft'); assert.equal(draft.generator_version, 'document-pack-generate@1');
assert.ok(JSON.parse(draft.body_json).sections.length > 0);
console.log(JSON.stringify({ model: 'gpt-6-luna', reasoning_effort: 'high', pack_status: result.status, wiki_status: draft.status,
  cited_sources: result.items[0].evidence_ids.length, verification: 'passed', synthetic_data_only: true }, null, 2));

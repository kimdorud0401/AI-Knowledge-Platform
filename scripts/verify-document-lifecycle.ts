import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import request from 'supertest';

// Always create a separate database. Never delete documents from the user's DB.
const runId = randomUUID().replaceAll('-', '');
process.env.PAIKP_DATA_DIR = path.resolve('.data', `document-review-${runId}`);
process.env.PAIKP_AUTH_MODE = 'demo';
process.env.PAIKP_SEED_DEMO = 'true';
const { createApp } = await import('../src/server/app.js');
const { seedIfEmpty } = await import('../src/server/seed.js');
const { getDb } = await import('../src/server/db.js');
await seedIfEmpty();
const app = createApp();
const db = getDb();
type Json = Record<string, any>;
const checks: Array<{ name: string; passed: boolean; actual: unknown }> = [];
const check = (name: string, passed: boolean, actual: unknown) => checks.push({ name, passed, actual });
const headers = {
  'x-principal-id': `review_${runId}`, 'x-roles': 'employee,knowledge-curator',
  'x-clearance': 'confidential', 'x-collections': 'col_policies,col_projects,col_product',
  'x-projects': 'prj_atlas,prj_portable',
};
const upload = (content: string, title: string) => request(app).post('/api/v1/documents').set(headers)
  .field('collection_id', 'col_product').field('security_label', 'internal').field('title', title)
  .attach('file', Buffer.from(content), { filename: `${title}.md`, contentType: 'text/markdown' });
const get = (url: string) => request(app).get(url).set(headers);
const count = (sql: string, documentId: string) => Number((db.prepare(sql).get(documentId) as Json).count);
const marker = `LIFECYCLE${runId}`;
const control = await upload(`# CONTROL${runId}\n\nA separate control document.`, `CONTROL${runId}`).expect(201);
const controlUri = `pkp://document/${control.body.documentId}`;
const content = `# ${marker}\n\n${marker} records the document lifecycle verification fact.\n\n[Related document](${controlUri})\n\n[External reference](https://example.com/reference)`;
const created = await upload(content, marker).expect(201);
const documentId = created.body.documentId as string;
const detail = await get(`/api/v1/documents/${documentId}`).expect(200);
check('upload_indexes_document', created.body.status === 'indexed' && detail.body.fragments.length > 0, created.body);
check('document_links_preserved_in_content', detail.body.fragments.some((f: Json) => f.content.includes(controlUri)), controlUri);
const search = await get(`/api/v1/search?q=${marker}`).expect(200);
const evidence = search.body.results.find((item: Json) => item.documentId === documentId)?.evidence;
assert.ok(evidence, 'Uploaded document must be searchable before subsequent probes');
check('new_document_searchable', true, { evidenceId: evidence.evidenceId, resourceUri: evidence.resourceUri });
const source = await get(`/api/v1/resources/read?uri=${encodeURIComponent(evidence.resourceUri)}`).expect(200);
check('evidence_link_resolves', source.body.content.includes(marker), source.status);
const entity = db.prepare("SELECT id FROM entities WHERE type = 'Document' AND external_id = ?").get(documentId) as Json;
const graphBefore = await get(`/api/v1/graph?root=${entity.id}`).expect(200);
check('document_graph_node_created', graphBefore.body.nodes.some((node: Json) => node.id === entity.id), entity.id);
check('explicit_document_link_creates_graph_edge', graphBefore.body.edges.length > 0, { edgeCount: graphBefore.body.edges.length });

// A known existing relation supported by the uploaded document. This is fixture
// setup, not a claim that ingestion automatically extracts the relation.
const relationId = `rel_review_${runId}`;
db.prepare(`INSERT INTO relations (id, tenant_id, source_id, target_id, type, label, confidence,
  status, extractor_version, evidence_id, security_label, created_at)
  VALUES (?, 'acme', 'prj_atlas', 'prj_portable', 'depends_on', 'lifecycle fixture', 1,
  'approved', 'review-fixture', ?, 'internal', ?)`)
  .run(relationId, evidence.evidenceId, new Date().toISOString());
const relationBefore = await get('/api/v1/graph?root=prj_atlas&depth=1').expect(200);
assert.ok(relationBefore.body.edges.some((edge: Json) => edge.id === relationId));
const pack = await request(app).post('/api/v1/context-packs').set(headers)
  .set('idempotency-key', randomUUID()).send({ objective: marker, query: marker, token_budget: 2400 }).expect(201);
assert.ok(pack.body.evidence.some((item: Json) => item.document_id === documentId));
const packId = pack.body.context_pack_id;
const removed = await request(app).delete(`/api/v1/documents/${documentId}`).set(headers).expect(200);
check('delete_api_success', removed.body.status === 'deleted', removed.body.counts);
const absent = await get(`/api/v1/documents/${documentId}`);
check('deleted_document_unavailable', absent.status === 404, absent.status);
const deadLink = await get(`/api/v1/resources/read?uri=${encodeURIComponent(evidence.resourceUri)}`);
check('deleted_evidence_link_unavailable', deadLink.status === 404, deadLink.status);
const searchAfter = await get(`/api/v1/search?q=${marker}`).expect(200);
check('deleted_document_removed_from_cached_search', !searchAfter.body.results.some((item: Json) => item.documentId === documentId || item.id === entity.id), searchAfter.body.total);
check('deleted_indexes_removed', count('SELECT count(*) AS count FROM fragments WHERE document_id = ?', documentId) === 0
  && count('SELECT count(*) AS count FROM evidence WHERE document_id = ?', documentId) === 0, removed.body.counts);
const nodesAfter = await get('/api/v1/entities').expect(200);
check('document_graph_node_removed', !nodesAfter.body.entities.some((node: Json) => node.id === entity.id), entity.id);
const relationState = db.prepare('SELECT status, evidence_id FROM relations WHERE id = ?').get(relationId) as Json;
check('source_relation_marked_deprecated', relationState.status === 'deprecated' && relationState.evidence_id === null, relationState);
const graphAfter = await get('/api/v1/graph?root=prj_atlas&depth=1').expect(200);
check('deprecated_relation_hidden_from_graph', !graphAfter.body.edges.some((edge: Json) => edge.id === relationId), graphAfter.body.edges.find((edge: Json) => edge.id === relationId) || null);
const packAfter = await get(`/api/v1/context-packs/${packId}`);
check('old_context_pack_invalidated', packAfter.status === 404,
  { status: packAfter.status, containsDeletedEvidence: packAfter.body.evidence?.some((item: Json) => item.document_id === documentId) });
const reuploaded = await upload(content, marker);
const reopened = await get(`/api/v1/documents/${reuploaded.body.documentId}`);
check('same_content_can_be_reuploaded_after_delete', [200, 201].includes(reuploaded.status) && reopened.status === 200,
  { status: reuploaded.status, result: reuploaded.body, documentReadStatus: reopened.status });
check('control_document_unchanged', (await get(`/api/v1/documents/${control.body.documentId}`)).status === 200, control.body.documentId);

const employeeTarget = await upload(`# EMPLOYEE${runId}\n\nA disposable permission-check document.`, `EMPLOYEE${runId}`).expect(201);
const employeeDeletion = await request(app).delete(`/api/v1/documents/${employeeTarget.body.documentId}`)
  .set({ ...headers, 'x-principal-id': `reader_${runId}`, 'x-roles': 'employee' });
check('ordinary_reader_cannot_delete_other_users_document', [403, 404].includes(employeeDeletion.status), employeeDeletion.status);

const report = { checkedAt: new Date().toISOString(), databaseDirectory: process.env.PAIKP_DATA_DIR,
  passed: checks.filter((item) => item.passed).length, failed: checks.filter((item) => !item.passed).length, checks };
const reportPath = path.join(process.env.PAIKP_DATA_DIR, 'report.json');
fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
console.log(JSON.stringify({ ...report, reportPath }, null, 2));
// This audit intentionally exits nonzero when a desired lifecycle property fails.
if (report.failed) process.exitCode = 1;

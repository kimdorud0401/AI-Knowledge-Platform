import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance, monitorEventLoopDelay } from 'node:perf_hooks';
import {DatabaseSync} from 'node:sqlite';

const arg = (name, fallback) => Number(process.argv.find((value) => value.startsWith(`--${name}=`))?.split('=')[1] || fallback);
const rows = arg('rows', 100000), concurrency = arg('concurrency', 25), requests = arg('requests', Math.max(100, concurrency * 4));
if (![rows, concurrency, requests].every((value) => Number.isSafeInteger(value) && value > 0) || rows < 8 || concurrency > 100) throw new Error('Invalid benchmark arguments');
// Isolated synthetic corpus, production schema/HTTP server and local session auth.
// This measures retrieval, not upload throughput or external model latency.
const reuse = process.argv.find(value => value.startsWith('--corpus='))?.slice('--corpus='.length);
const dataDir = reuse ? path.resolve(reuse) : fs.mkdtempSync(path.join(os.tmpdir(), 'paikp-http-bench-'));
if (reuse) {
  const manifest = JSON.parse(fs.readFileSync(path.join(dataDir, 'benchmark-corpus.json'), 'utf8'));
  if (manifest.kind !== 'paikp-synthetic-http-benchmark' || manifest.rows !== rows) throw new Error('Not a matching benchmark corpus');
  const check = new DatabaseSync(path.join(dataDir, 'paikp.sqlite'), {readOnly: true});
  try {
    if (check.prepare("SELECT count(*) n FROM documents WHERE tenant_id<>'benchmark'").get().n
      || check.prepare('SELECT count(*) n FROM documents').get().n !== 8
      || check.prepare("SELECT count(*) n FROM local_users WHERE id<>'bench' OR tenant_id<>'benchmark'").get().n
      || check.prepare('SELECT count(*) n FROM fragments').get().n !== rows) throw new Error('Refusing to use non-benchmark data');
  } finally {check.close();}
}
Object.assign(process.env, { PAIKP_DATA_DIR: dataDir, PAIKP_AUTH_MODE: 'local', PAIKP_SEED_DEMO: 'false', PAIKP_EVAL_SAMPLE_RATE: '0',
  PAIKP_SEARCH_WORKERS: process.env.PAIKP_SEARCH_WORKERS || String(Math.min(8, Math.max(1, os.availableParallelism() - 1))) });
const { getDb } = await import('../dist-server/server/db.js');
const { createApp } = await import('../dist-server/server/app.js');
const { ingestDocument } = await import('../dist-server/server/ingest.js');
const { createLocalSession } = await import('../dist-server/server/local-auth.js');
const { invalidateSearchCache } = await import('../dist-server/server/search.js');
const {searchWorkerMemory, closeSearchWorkers} = await import('../dist-server/server/search-service.js');
const db = getDb(), at = new Date().toISOString();
const templates = [];
for (let i = 0; i < 8; i++) {
  const token = `benchmarktopic${i}`;
  const doc = reuse ? {documentId: db.prepare("SELECT id FROM documents WHERE tenant_id='benchmark' AND title=?").get(token)?.id}
    : await ingestDocument({ tenantId: 'benchmark', principalId: 'bench', collectionId: 'bench_collection', projectId: i === 7 ? 'hidden' : 'allowed',
      title: token, filename: `${token}.md`, mimeType: 'text/markdown', buffer: Buffer.from(`${token}. Customer records are retained for three years. 개인정보 기록 보존 기한을 검증합니다.`) });
  if (!doc.documentId) throw new Error('Invalid benchmark source');
  templates.push(db.prepare('SELECT * FROM fragments WHERE document_id = ? ORDER BY ordinal LIMIT 1').get(doc.documentId));
}
const fields = Object.keys(templates[0]);
const insert = db.prepare(`INSERT INTO fragments (${fields.join(',')}) VALUES (${fields.map(() => '?').join(',')})`);
const evidence = db.prepare("INSERT INTO evidence (id, tenant_id, document_id, fragment_id, quote, location, confidence, security_label, created_at) VALUES (?, 'benchmark', ?, ?, ?, 'synthetic benchmark', 1, 'internal', ?)");
const morphRows = templates.map((source) => db.prepare('SELECT * FROM fragment_fts_morph WHERE fragment_id = ?').get(source.id));
const morph = db.prepare('INSERT INTO fragment_fts_morph VALUES (?, ?, ?, ?, ?, ?, ?)');
const ngramRows = templates.map((source) => db.prepare('SELECT * FROM fragment_fts_ngram WHERE fragment_id = ?').get(source.id));
const ngram = db.prepare('INSERT INTO fragment_fts_ngram VALUES (?, ?, ?, ?, ?, ?)');
for (let start = reuse ? rows : 8; start < rows; start += 5000) {
  db.exec('BEGIN');
  try {
    for (let i = start; i < Math.min(rows, start + 5000); i++) {
      const source = templates[i % templates.length], id = `bench_f_${i}`;
      insert.run(...fields.map((field) => field === 'id' ? id : field === 'ordinal' ? i : source[field]));
      evidence.run(`bench_e_${i}`, source.document_id, id, source.content, at); const m = morphRows[i % 8], n = ngramRows[i % 8];
      morph.run(id, m.tenant_id, m.collection_id, m.security_label, m.title, m.heading, m.analyzed);
      ngram.run(id, n.tenant_id, n.collection_id, n.security_label, n.title, n.ngrams);
    }
    db.exec('COMMIT');
    if (start % 100000 === 8) process.stderr.write(`Seeded ${Math.min(rows, start + 5000)}/${rows} fragments\n`);
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}
const graphRows = Math.max(20, Math.ceil(rows / 10));
const entity = db.prepare("INSERT INTO entities (id, tenant_id, type, name, security_label, created_at, updated_at) VALUES (?, 'benchmark', 'System', ?, 'internal', ?, ?)");
const relation = db.prepare("INSERT INTO relations (id, tenant_id, source_id, target_id, type, label, confidence, status, extractor_version, created_at) VALUES (?, 'benchmark', ?, ?, 'depends_on', 'benchmark', 1, 'published', 'benchmark', ?)");
if (!reuse) {db.exec('BEGIN');
for (let i = 0; i < graphRows; i++) { entity.run(`bench_node_${i}`, `Node ${i}`, at, at); if (i) relation.run(`bench_rel_${i}`, `bench_node_${i - 1}`, `bench_node_${i}`, at); }
db.exec('COMMIT');}
db.prepare(`INSERT OR IGNORE INTO local_users (id, tenant_id, username, email, display_name, password_hash, roles_json, collection_ids_json, project_ids_json, clearance, status, created_at, updated_at)
  VALUES ('bench', 'benchmark', 'bench', 'bench@example.test', 'Benchmark', 'unused', '["employee"]', '["bench_collection"]', '["allowed"]', 'internal', 'active', ?, ?)`).run(at, at);
const { token } = createLocalSession('bench');
if (!reuse) fs.writeFileSync(path.join(dataDir, 'benchmark-corpus.json'), JSON.stringify({kind: 'paikp-synthetic-http-benchmark', rows, created_at: at}));
const auditBefore = db.prepare("SELECT count(*) n FROM audit_log WHERE tenant_id='benchmark' AND action='search'").get().n;
const server = createApp().listen(0, '127.0.0.1');
await new Promise((resolve) => server.once('listening', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const lag = monitorEventLoopDelay({ resolution: 10 }); lag.enable();
const results = [], errors = []; let next = 0, hits = 0, searchCount = 0, leaks = 0, cacheMisses = 0;
let peakRss = process.memoryUsage().rss;
const started = performance.now();
try {
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (next < requests) {
      const i = next++, graph = i % 5 === 0, topic = i % 7;
      invalidateSearchCache();
      const target = graph ? `/api/v1/graph?root=bench_node_${i % graphRows}&depth=3` : `/api/v1/search?q=benchmarktopic${topic}%20probe${i}&type=fragment`;
      const t = performance.now();
      const response = await fetch(origin + target, { headers: { cookie: `paikp_session=${token}` } });
      const body = await response.json();
      results.push({ stages: body.stages, route: graph ? 'graph' : 'search', ms: performance.now() - t, status: response.status });
      if (results.length % 500 === 0) process.stderr.write(`Completed ${results.length}/${requests} HTTP requests\n`);
      peakRss = Math.max(peakRss, process.memoryUsage().rss + searchWorkerMemory());
      if (!response.ok) errors.push({ status: response.status, code: body.code });
      if (!graph) { searchCount++; if (body.results?.some((r) => r.documentId === templates[topic].document_id)) hits++; if (body.cache === 'miss') cacheMisses++; }
      if (JSON.stringify(body).includes(templates[7].document_id)) leaks++;
    }
  }));
} finally { await new Promise((resolve) => server.close(resolve)); await closeSearchWorkers(); lag.disable(); }
const percentile = (values, q) => values.length ? values.sort((a, b) => a - b)[Math.ceil(values.length * q) - 1] : null;
const report = { kind: 'production-http-synthetic-corpus', rows, graph_nodes: graphRows, concurrency, requests, data_directory: dataDir,
  limitations: ['Synthetic repeated source fragments; use representative customer corpora before capacity claims.', 'Built-in adapters only; no external provider capacity claim.'],
  elapsed_ms: performance.now() - started, hit_rate_at_20: searchCount ? hits / searchCount : null, acl_leaks: leaks, cache_misses: cacheMisses, errors,
  stage_sample: results.find((row) => row.route === 'search')?.stages,
  latency: Object.fromEntries(['search', 'graph'].map((route) => { const values = results.filter((r) => r.route === route).map((r) => r.ms); return [route, { p95_ms: percentile(values, .95), p99_ms: percentile(values, .99) }]; })),
  event_loop_p99_ms: lag.percentile(99) / 1e6, peak_rss_mb: peakRss / 1024 / 1024,
  memory_measurement: 'Parent RSS plus the sum of each live search child peak RSS sampled after completed queries.', search_workers: Number(process.env.PAIKP_SEARCH_WORKERS),
  audit_search_events: db.prepare("SELECT count(*) AS n FROM audit_log WHERE tenant_id = 'benchmark' AND action = 'search'").get().n - auditBefore };
report.passed = !errors.length && !leaks && report.hit_rate_at_20 >= .9 && report.latency.search.p95_ms <= 2000;
console.log(JSON.stringify(report, null, 2));
if (!report.passed) process.exitCode = 1;

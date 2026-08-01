import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';

function arg(name, fallback) {
  const value = process.argv.find((item) => item.startsWith(`--${name}=`));
  return value ? Number(value.split('=')[1]) : fallback;
}

const templates = [
  '개인정보 보존 기간은 고객 문의 3년 계약 증빙 5년이며 만료 후 안전하게 파기한다',
  'Atlas 프로젝트는 한국어 복합명사 검색 Recall과 Citation 품질을 관리한다',
  '장애 대응 절차는 감지 완화 복구 검증 사후 분석 순서로 진행한다',
  'Portable 노드는 SQLite WAL 로컬 Object Store와 검증 백업을 사용한다',
  'Context Pack은 ACL fingerprint Evidence token budget과 잘림 정보를 포함한다',
  'Knowledge Graph는 Entity Relation Statement Provenance와 영향 경로를 제공한다',
  'Agent Tool은 Risk Policy Approval Audit을 통과하며 최소 권한만 노출한다',
  'Golden Dataset은 한국어 영어 혼합 질의 Recall NDCG Faithfulness를 측정한다',
];

function buildDatabase(databasePath, rows) {
  const db = new DatabaseSync(databasePath);
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=OFF; PRAGMA temp_store=MEMORY;
    CREATE TABLE IF NOT EXISTS fragments (
      id INTEGER PRIMARY KEY, tenant_id TEXT NOT NULL, collection_id TEXT NOT NULL,
      security_label TEXT NOT NULL, created_at INTEGER NOT NULL, content TEXT NOT NULL
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS fragment_fts USING fts5(content);
    CREATE INDEX IF NOT EXISTS idx_scope_recent ON fragments(tenant_id, collection_id, security_label, created_at DESC);
    CREATE TABLE IF NOT EXISTS entities (
      id INTEGER PRIMARY KEY, tenant_id TEXT NOT NULL, type TEXT NOT NULL, label TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS relations (
      id INTEGER PRIMARY KEY, tenant_id TEXT NOT NULL, source_id INTEGER NOT NULL,
      target_id INTEGER NOT NULL, type TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_rel_source ON relations(tenant_id, source_id);
    CREATE INDEX IF NOT EXISTS idx_rel_target ON relations(tenant_id, target_id);`);
  const existing = db.prepare('SELECT count(*) AS count FROM fragments').get().count;
  const insertFragment = db.prepare('INSERT INTO fragments (id, tenant_id, collection_id, security_label, created_at, content) VALUES (?, ?, ?, ?, ?, ?)');
  const insertFts = db.prepare('INSERT INTO fragment_fts (rowid, content) VALUES (?, ?)');
  const batch = 10_000;
  for (let start = existing; start < rows; start += batch) {
    db.exec('BEGIN');
    const end = Math.min(rows, start + batch);
    for (let index = start; index < end; index += 1) {
      const content = `${templates[index % templates.length]} 문서 ${index} PILOT-${String(index).padStart(7, '0')}`;
      insertFragment.run(index + 1, 'acme', `col_${index % 8}`, index % 37 === 0 ? 'confidential' : 'internal', rows - index, content);
      insertFts.run(index + 1, content);
    }
    db.exec('COMMIT');
    if (end % 100_000 === 0 || end === rows) console.log(`indexed ${end.toLocaleString()} / ${rows.toLocaleString()}`);
  }
  const entityRows = Math.min(100_000, Math.max(1, Math.ceil(rows / 10)));
  const relationRows = Math.min(1_000_000, rows);
  const existingEntities = db.prepare('SELECT count(*) AS count FROM entities').get().count;
  const insertEntity = db.prepare('INSERT INTO entities (id, tenant_id, type, label) VALUES (?, ?, ?, ?)');
  for (let start = existingEntities; start < entityRows; start += batch) {
    db.exec('BEGIN');
    const end = Math.min(entityRows, start + batch);
    for (let index = start; index < end; index += 1) insertEntity.run(index + 1, 'acme', ['Project', 'Person', 'System', 'Process'][index % 4], `Entity ${index + 1}`);
    db.exec('COMMIT');
  }
  const existingRelations = db.prepare('SELECT count(*) AS count FROM relations').get().count;
  const insertRelation = db.prepare('INSERT INTO relations (id, tenant_id, source_id, target_id, type) VALUES (?, ?, ?, ?, ?)');
  for (let start = existingRelations; start < relationRows; start += batch) {
    db.exec('BEGIN');
    const end = Math.min(relationRows, start + batch);
    for (let index = start; index < end; index += 1) {
      const source = (index % entityRows) + 1;
      let target = ((index * 17 + 31) % entityRows) + 1;
      if (target === source) target = (target % entityRows) + 1;
      insertRelation.run(index + 1, 'acme', source, target, ['depends_on', 'owned_by', 'uses', 'impacts'][index % 4]);
    }
    db.exec('COMMIT');
    if (end % 250_000 === 0 || end === relationRows) console.log(`linked ${end.toLocaleString()} / ${relationRows.toLocaleString()}`);
  }
  db.exec('PRAGMA optimize; PRAGMA wal_checkpoint(TRUNCATE);');
  db.close();
}

function tinyVectorScore(query, content) {
  let score = 0;
  const terms = query.toLocaleLowerCase().split(/\s+/);
  const normalized = content.toLocaleLowerCase();
  for (const term of terms) if (normalized.includes(term)) score += 1;
  for (let index = 0; index < Math.min(content.length, 80); index += 1) score += (content.charCodeAt(index) % 7) * 0.00001;
  return score;
}

function runQueries(databasePath, iterations, workerIndex) {
  const db = new DatabaseSync(databasePath, { readOnly: true });
  db.exec('PRAGMA query_only=ON; PRAGMA cache_size=-32000; PRAGMA mmap_size=268435456;');
  // FTS5's global ORDER BY rank must score every hit. On million-row corpora a
  // common term can match hundreds of thousands of rows, so candidate
  // generation is deliberately approximate: take a bounded posting-list
  // window, calculate BM25 only for that window, then rerank locally.
  const fts = db.prepare('SELECT rowid, bm25(fragment_fts) AS score FROM fragment_fts WHERE fragment_fts MATCH ? LIMIT 480');
  const visible = db.prepare("SELECT id, content, security_label FROM fragments WHERE tenant_id='acme' AND collection_id IN ('col_0','col_1','col_2','col_3','col_4','col_5','col_6','col_7') AND security_label IN ('public','internal','confidential') ORDER BY created_at DESC LIMIT 240");
  const neighbors = db.prepare("SELECT target_id FROM relations WHERE tenant_id = 'acme' AND source_id = ? LIMIT 100");
  const queries = ['개인정보 보존 파기', 'Atlas 한국어 검색', '장애 대응 절차', 'Portable SQLite 백업', 'Context Pack ACL'];
  const timings = [];
  for (let iteration = 0; iteration < iterations; iteration += 1) {
    const query = queries[(iteration + workerIndex) % queries.length];
    const started = performance.now();
    const keywords = fts.all(query.split(/\s+/).map((term) => `"${term}"`).join(' OR '))
      .sort((left, right) => left.score - right.score)
      .slice(0, 160);
    const candidates = visible.all();
    candidates.map((row) => ({ id: row.id, score: tinyVectorScore(query, row.content) })).sort((a, b) => b.score - a.score).slice(0, 160);
    const allowed = candidates.filter((row) => row.security_label !== 'restricted');
    const fused = new Set([...keywords.slice(0, 60).map((row) => row.rowid), ...allowed.slice(0, 60).map((row) => row.id)]);
    const firstHop = neighbors.all(((iteration * 7919 + workerIndex) % 100_000) + 1);
    for (const row of firstHop.slice(0, 8)) for (const second of neighbors.all(row.target_id).slice(0, 8)) fused.add(second.target_id);
    if (!fused.size) throw new Error('benchmark produced no result');
    timings.push(performance.now() - started);
  }
  db.close();
  return timings;
}

if (!isMainThread) {
  parentPort.postMessage(runQueries(workerData.databasePath, workerData.iterations, workerData.workerIndex));
} else {
  const rows = arg('rows', 100_000);
  const concurrency = Math.min(64, Math.max(1, arg('concurrency', 25)));
  const iterations = Math.max(2, arg('iterations', 4));
  const dataDir = path.resolve('.data', 'benchmarks');
  fs.mkdirSync(dataDir, { recursive: true });
  const databasePath = path.join(dataDir, `paikp-${rows}.sqlite`);
  const buildStarted = performance.now();
  buildDatabase(databasePath, rows);
  const buildSeconds = (performance.now() - buildStarted) / 1000;
  const workers = Array.from({ length: concurrency }, (_, workerIndex) => new Promise((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), { workerData: { databasePath, iterations, workerIndex } });
    worker.once('message', resolve); worker.once('error', reject); worker.once('exit', (code) => code && reject(new Error(`worker exit ${code}`)));
  }));
  const loadStarted = performance.now();
  const nested = await Promise.all(workers);
  const timings = nested.flat().sort((a, b) => a - b);
  const percentile = (value) => timings[Math.min(timings.length - 1, Math.ceil(timings.length * value) - 1)];
  const report = {
    corpus: {
      fragments: rows,
      entities: Math.min(100_000, Math.max(1, Math.ceil(rows / 10))),
      relations: Math.min(1_000_000, rows),
      database_bytes: fs.statSync(databasePath).size,
    },
    load: { concurrent_sessions: concurrency, queries: timings.length, wall_seconds: Number(((performance.now() - loadStarted) / 1000).toFixed(2)) },
    retrieval_ms: { p50: Number(percentile(.5).toFixed(2)), p95: Number(percentile(.95).toFixed(2)), p99: Number(percentile(.99).toFixed(2)), budget: 700 },
    build_seconds: Number(buildSeconds.toFixed(2)),
    passed: percentile(.95) <= 700,
  };
  console.log(JSON.stringify(report, null, 2));
  if (!report.passed) process.exitCode = 1;
}

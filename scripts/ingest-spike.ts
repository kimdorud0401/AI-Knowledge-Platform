import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

const benchmarkRoot = path.resolve('.data', 'benchmarks');
fs.mkdirSync(benchmarkRoot, { recursive: true });
const runDir = fs.mkdtempSync(path.join(benchmarkRoot, 'ingest-spike-'));
process.env.PAIKP_DATA_DIR = runDir;
process.env.PAIKP_DATABASE_PATH = path.join(runDir, 'paikp.sqlite');
process.env.PAIKP_OBJECT_STORE_PATH = path.join(runDir, 'objects');
process.env.PAIKP_BACKUP_PATH = path.join(runDir, 'backups');
process.env.PAIKP_SEED_DEMO = 'false';

const documentCount = 100;
const pagesPerDocument = 10;
const totalPages = documentCount * pagesPerDocument;
const { ingestDocument } = await import('../src/server/ingest.js');
const { closeDb, getDb } = await import('../src/server/db.js');

const pageBody = 'Portable 지식 플랫폼은 문서의 원본 근거와 위치를 보존한다. 검색 단계에서 권한을 먼저 제한하고 결과를 다시 검증한다. '
  .repeat(32);
const started = performance.now();
for (let document = 0; document < documentCount; document += 1) {
  const pages = Array.from({ length: pagesPerDocument }, (_, page) => `# 문서 ${document + 1} · 페이지 ${page + 1}\n\n${pageBody} 고유 표식 ING-${document}-${page}`).join('\n\n');
  await ingestDocument({
    tenantId: 'benchmark', principalId: 'ingest-spike', title: `일반 문서 ${document + 1}`,
    filename: `document-${document + 1}.md`, mimeType: 'text/markdown', buffer: Buffer.from(pages),
    collectionId: 'col_benchmark', securityLabel: 'internal', bulk: true,
  });
}
const elapsedSeconds = (performance.now() - started) / 1000;
const counts = getDb().prepare('SELECT (SELECT count(*) FROM documents) documents, (SELECT count(*) FROM fragments) fragments').get();
const pagesPerHour = totalPages / elapsedSeconds * 3600;
const report = {
  corpus: { documents: documentCount, pages: totalPages, ...counts },
  elapsed_seconds: Number(elapsedSeconds.toFixed(2)),
  pages_per_hour: Math.round(pagesPerHour),
  target_pages_per_hour: 10_000,
  passed: pagesPerHour >= 10_000,
};
console.log(JSON.stringify(report, null, 2));
closeDb();
const resolvedRunDir = path.resolve(runDir);
if (path.dirname(resolvedRunDir) === benchmarkRoot && path.basename(resolvedRunDir).startsWith('ingest-spike-')) fs.rmSync(resolvedRunDir, { recursive: true, force: true });
if (!report.passed) process.exitCode = 1;

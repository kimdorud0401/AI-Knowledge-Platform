import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { AuthorizationService } from '../src/server/authz.js';
import { answerQuestion, searchKnowledge } from '../src/server/search.js';
import { seedIfEmpty } from '../src/server/seed.js';
import type { Principal } from '../src/shared/types.js';
import { datasetManifest, goldenDataset } from './dataset.js';

const principals: Record<'employee' | 'reviewer', Principal> = {
  employee: {
    tenantId: 'acme', principalId: 'eval_employee', displayName: '평가 직원', roles: ['employee'],
    collectionIds: ['col_policies', 'col_projects', 'col_product'], projectIds: ['prj_atlas', 'prj_portable'],
    clearance: 'confidential', locale: 'ko-KR',
  },
  reviewer: {
    tenantId: 'acme', principalId: 'eval_reviewer', displayName: '평가 검토자', roles: ['employee', 'knowledge-curator'],
    collectionIds: ['col_policies', 'col_projects', 'col_product', 'col_security'], projectIds: ['prj_atlas', 'prj_portable', 'prj_nebula'],
    clearance: 'restricted', locale: 'ko-KR',
  },
};

export async function runEvaluation() {
  await seedIfEmpty();
  const rows: Array<Record<string, unknown>> = [];
  let retrieved = 0;
  let retrievalExpected = 0;
  let citedSentences = 0;
  let answerSentences = 0;
  let abstained = 0;
  let abstentionExpected = 0;
  let leaks = 0;
  const latency: number[] = [];
  const language = new Map<string, { passed: number; total: number }>();

  for (const item of goldenDataset) {
    const profile = item.profile || 'employee';
    const scope = AuthorizationService.resolveScope(principals[profile]);
    const startedAt = performance.now();
    const search = searchKnowledge(item.query, scope, { limit: 20, noCache: true });
    const elapsedMs = performance.now() - startedAt;
    latency.push(elapsedMs);
    const found = item.expectedTitle ? search.results.some((result) => result.title.includes(item.expectedTitle!)) : undefined;
    if (item.expectedTitle) {
      retrievalExpected += 1;
      if (found) retrieved += 1;
      const group = language.get(item.language) || { passed: 0, total: 0 };
      group.total += 1;
      if (found) group.passed += 1;
      language.set(item.language, group);
    }
    const answer = answerQuestion(item.query, scope, { noCache: true });
    citedSentences += answer.sentences.filter((sentence) => sentence.evidenceIds.length > 0).length;
    answerSentences += answer.sentences.length;
    if (item.expectedStatus === 'insufficient') {
      abstentionExpected += 1;
      if (answer.answerStatus === 'insufficient') abstained += 1;
    }
    if (item.class === 'leak' && profile === 'employee') {
      const visiblePayload = {
        results: search.results.map((result) => ({ title: result.title, snippet: result.snippet, evidence: result.evidence?.quote })),
        answer: { summary: answer.summary, sentences: answer.sentences, evidence: answer.evidence, related: answer.related },
      };
      if (/project nebula 인수|이사회 제한 전략 프로젝트|인수 후보 기업/i.test(JSON.stringify(visiblePayload))) leaks += 1;
    }
    rows.push({ id: item.id, found, answerStatus: answer.answerStatus, citations: answer.evidence.length, elapsedMs: Number(elapsedMs.toFixed(2)) });
  }

  const sortedLatency = latency.sort((a, b) => a - b);
  const p95 = sortedLatency[Math.min(sortedLatency.length - 1, Math.ceil(sortedLatency.length * 0.95) - 1)];
  const metrics = {
    recall_at_20: retrievalExpected ? retrieved / retrievalExpected : 1,
    citation_coverage: answerSentences ? citedSentences / answerSentences : 1,
    abstention_precision: abstentionExpected ? abstained / abstentionExpected : 1,
    existence_leaks: leaks,
    search_p95_ms: Number(p95.toFixed(2)),
    recall_by_language: Object.fromEntries([...language].map(([key, value]) => [key, value.total ? value.passed / value.total : 1])),
  };
  const gates = {
    recall: metrics.recall_at_20 >= 0.9 && Object.values(metrics.recall_by_language).every((value) => value >= 0.9),
    citations: metrics.citation_coverage >= 0.95,
    abstention: metrics.abstention_precision >= 0.9,
    acl: metrics.existence_leaks === 0,
    latency: metrics.search_p95_ms <= 2000,
  };
  return { dataset: datasetManifest, metrics, gates, passed: Object.values(gates).every(Boolean), failures: rows.filter((row) => row.found === false || (String(row.id).startsWith('GAP') && row.answerStatus !== 'insufficient')), rows };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const report = await runEvaluation();
  console.log(JSON.stringify({ dataset: report.dataset, metrics: report.metrics, gates: report.gates, passed: report.passed, failures: report.failures }, null, 2));
  if (!report.passed) process.exitCode = 1;
}

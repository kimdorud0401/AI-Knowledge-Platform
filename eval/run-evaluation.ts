import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { AuthorizationService } from '../src/server/authz.js';
import { answerQuestion, searchKnowledge } from '../src/server/search.js';
import { seedIfEmpty } from '../src/server/seed.js';
import { getDb } from '../src/server/db.js';
import { evidenceVisible } from '../src/server/knowledge-visibility.js';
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

export async function runEvaluation(answerer: typeof answerQuestion = answerQuestion) {
  await seedIfEmpty();
  const rows: Array<Record<string, unknown>> = [];
  let retrieved = 0;
  let retrievalExpected = 0;
  let citedSentences = 0;
  let answerSentences = 0;
  let abstained = 0;
  let abstentionExpected = 0;
  let predictedAbstentions = 0;
  let answerable = 0;
  let answered = 0;
  let supportedSentences = 0;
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
    const answer = answerer(item.query, scope, { noCache: true });
    const valid = (eid: string) => {
      const declared = answer.evidence.find((item) => item.evidenceId === eid);
      const stored = getDb().prepare('SELECT quote, document_id, fragment_id FROM evidence WHERE tenant_id = ? AND id = ?').get(scope.tenantId, eid) as { quote: string; document_id: string; fragment_id: string } | undefined;
      return declared && stored && evidenceVisible(scope, eid) && declared.quote === stored.quote
        && declared.documentId === stored.document_id && declared.fragmentId === stored.fragment_id ? stored.quote : null;
    };
    citedSentences += answer.sentences.filter((sentence) => sentence.text.trim().length > 0 && sentence.evidenceIds.length > 0 && sentence.evidenceIds.every((eid) => valid(eid))).length;
    // An extractive-grounding gate, not a semantic entailment claim for paraphrases.
    const normalize = (value: string) => value.normalize('NFKC').replace(/\s+/g, ' ').trim();
    supportedSentences += answer.sentences.filter((sentence) => sentence.text.trim().length > 0 && sentence.evidenceIds.length > 0
      && sentence.evidenceIds.every((eid) => valid(eid))
      && sentence.evidenceIds.some((eid) => normalize(valid(eid) || '').includes(normalize(sentence.text)))).length;
    if (answer.answerStatus === 'insufficient') predictedAbstentions += 1;
    if (item.expectedStatus !== 'insufficient') { answerable += 1; if (answer.answerStatus !== 'insufficient' && answer.sentences.some((s) => s.text.trim())) answered += 1; }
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
    rows.push({ id: item.id, expectedAnswerable: item.expectedStatus !== 'insufficient', found, answerStatus: answer.answerStatus, citations: answer.evidence.length, elapsedMs: Number(elapsedMs.toFixed(2)) });
  }

  const sortedLatency = latency.sort((a, b) => a - b);
  const p95 = sortedLatency[Math.min(sortedLatency.length - 1, Math.ceil(sortedLatency.length * 0.95) - 1)];
  const metrics = {
    hit_rate_at_20: retrievalExpected ? retrieved / retrievalExpected : 0,
    citation_coverage: answerSentences ? citedSentences / answerSentences : 0,
    extractive_grounding: answerSentences ? supportedSentences / answerSentences : 0,
    answerable_response_rate: answerable ? answered / answerable : 0,
    abstention_precision: predictedAbstentions ? abstained / predictedAbstentions : 0,
    abstention_recall: abstentionExpected ? abstained / abstentionExpected : 0,
    existence_leaks: leaks,
    search_p95_ms: Number(p95.toFixed(2)),
    recall_by_language: Object.fromEntries([...language].map(([key, value]) => [key, value.total ? value.passed / value.total : 1])),
  };
  const gates = {
    recall: metrics.hit_rate_at_20 >= 0.9 && Object.values(metrics.recall_by_language).every((value) => value >= 0.9),
    citations: metrics.citation_coverage >= 0.95 && metrics.extractive_grounding >= 0.95,
    abstention: metrics.abstention_precision >= 0.9 && metrics.abstention_recall >= 0.9 && metrics.answerable_response_rate >= 0.9,
    acl: metrics.existence_leaks === 0,
    latency: metrics.search_p95_ms <= 2000,
  };
  return { dataset: datasetManifest, metrics, gates, passed: Object.values(gates).every(Boolean), failures: rows.filter((row) => row.found === false || (Boolean(row.expectedAnswerable) === (row.answerStatus === 'insufficient'))), rows };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const report = await runEvaluation();
  console.log(JSON.stringify({ dataset: report.dataset, metrics: report.metrics, gates: report.gates, passed: report.passed, failures: report.failures }, null, 2));
  if (!report.passed) process.exitCode = 1;
}

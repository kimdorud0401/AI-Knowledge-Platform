import { createHash } from 'node:crypto';
import { datasetManifest, goldenDataset } from './dataset.js';
import type { runEvaluation } from './run-evaluation.js';

export type EvaluationReport = Awaited<ReturnType<typeof runEvaluation>>;
type Verdict = 'pass' | 'fail' | 'uncertain' | null;
export interface ReviewedCase {
  id: string;
  grounded: Verdict;
  relevant: Verdict;
  language: Verdict;
  rationale: string;
}
export interface SemanticReview {
  schema_version: 'semantic-review@1';
  report_hash: string;
  reviewer: { name: string; kind: 'human' | 'assistant'; method: string };
  reviewed_at: string | null;
  cases: ReviewedCase[];
}
export const semanticReviewRubric = {
  version: 'semantic-review@1',
  grounded: 'Every factual clause is supported by its cited source; preserve subject, numbers, dates, units, conditions and negation. A correct abstention has no factual assertions.',
  relevant: 'Answer the requested question in the selected scope, or correctly abstain when the supplied material cannot answer it.',
  language: 'Use the question language naturally; a proper name alone may use the user locale. Judge the actual question, not its retrieval-language category.',
  thresholds: { grounded: 0.95, relevant: 0.95, language: 0.90 },
} as const;
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function assertReport(report: EvaluationReport): void {
  if (!report || !Array.isArray(report.rows) || !report.rows.length || report.rows.length > 500
    || new Set(report.rows.map(row => row.id)).size !== report.rows.length || !report.dataset || !report.runtime || !report.metrics || !report.gates
    || report.rows.some(row => typeof row.id !== 'string' || typeof row.query !== 'string' || !Array.isArray(row.reasons))) {
    throw new Error('EVAL_REVIEW_REPORT_INVALID');
  }
}

/** Creates a blank rubric. No automatic verdict or approval is inferred from model output. */
export function createSemanticReview(report: EvaluationReport): SemanticReview {
  assertReport(report);
  return {
    schema_version: 'semantic-review@1', report_hash: hash(report),
    reviewer: { name: '', kind: 'human', method: '' }, reviewed_at: null,
    cases: report.rows.map(row => ({ id: row.id, grounded: null, relevant: null, language: null, rationale: '' })),
  };
}

/** Offline evaluation only. Review files cannot publish knowledge or override source/ACL checks. */
export function assessSemanticReview(report: EvaluationReport, review: SemanticReview) {
  assertReport(report);
  if (!review || review.schema_version !== 'semantic-review@1' || review.report_hash !== hash(report)) throw new Error('EVAL_REVIEW_REPORT_MISMATCH');
  if (!review.reviewer || !['human', 'assistant'].includes(review.reviewer.kind)
    || typeof review.reviewer.name !== 'string' || typeof review.reviewer.method !== 'string'
    || !Array.isArray(review.cases) || review.cases.length !== report.rows.length
    || new Set(review.cases.map(row => row.id)).size !== review.cases.length
    || review.cases.some(row => !report.rows.some(source => source.id === row.id)
      || ![null, 'pass', 'fail', 'uncertain'].includes(row.grounded) || ![null, 'pass', 'fail', 'uncertain'].includes(row.relevant)
      || ![null, 'pass', 'fail', 'uncertain'].includes(row.language) || typeof row.rationale !== 'string')) {
    throw new Error('EVAL_REVIEW_INVALID');
  }
  const completed = Boolean(review.reviewer.name.trim() && review.reviewer.method.trim()
    && review.reviewed_at && Number.isFinite(Date.parse(review.reviewed_at)) && Date.parse(review.reviewed_at) <= Date.now()
    && review.cases.every(row => row.grounded && row.relevant && row.language && row.rationale.trim().length >= 10));
  const metrics = Object.fromEntries((['grounded', 'relevant', 'language'] as const)
    .map(key => [key, review.cases.filter(row => row[key] === 'pass').length / review.cases.length])) as Record<'grounded' | 'relevant' | 'language', number>;
  const datasetComplete = report.dataset.complete && report.dataset.version === datasetManifest.version
    && report.rows.length === goldenDataset.length && goldenDataset.every(item => report.rows.some(row =>
      row.id === item.id && row.query === item.query && row.expectedAnswerable === (item.expectedStatus !== 'insufficient')
      && JSON.stringify(row.selection) === JSON.stringify(item.selection || {})));
  const structuralGates = ['recall', 'abstention', 'acl', 'latency', 'answer_quality', 'execution'] as const;
  const structuralPassed = structuralGates.every(key => report.gates[key] === true)
    && report.metrics.citation_coverage >= 0.95 && (report.metrics.summary_consistency ?? 0) >= 0.95
    && report.metrics.adapter_errors === 0 && report.metrics.scope_violations === 0 && report.metrics.existence_leaks === 0;
  const gates = {
    complete_review: completed,
    resolved_reviews: !review.cases.some(row => [row.grounded, row.relevant, row.language].includes('uncertain')),
    actual_complete_run: datasetComplete && report.runtime.model_adapter !== 'injected-test-answerer',
    automatic_structure: structuralPassed,
    grounded: metrics.grounded >= semanticReviewRubric.thresholds.grounded,
    relevant: metrics.relevant >= semanticReviewRubric.thresholds.relevant,
    language: metrics.language >= semanticReviewRubric.thresholds.language,
  };
  return {
    report_hash: review.report_hash, review_hash: hash(review), reviewer: review.reviewer, reviewed_at: review.reviewed_at,
    rubric: semanticReviewRubric, dataset: report.dataset, runtime: report.runtime,
    original_automatic_passed: report.passed, original_automatic_gates: report.gates,
    review_complete: completed, metrics, gates, reviewed_evaluation_passed: Object.values(gates).every(Boolean),
    concerns: review.cases.filter(row => row.grounded !== 'pass' || row.relevant !== 'pass' || row.language !== 'pass'),
    scope: 'This accepts only the saved synthetic evaluation run under the recorded reviewer rubric. It is not a publication authorization or a complete product release decision.',
  };
}

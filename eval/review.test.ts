import fs from 'node:fs';
import { expect, it } from 'vitest';
import { assessSemanticReview, createSemanticReview, type EvaluationReport } from './review.js';

const captured: EvaluationReport = JSON.parse(fs.readFileSync(new URL('./fixtures/codex-luna-2026-10-09.report.json', import.meta.url), 'utf8'));
function completed(report = captured) {
  const review = createSemanticReview(report);
  review.reviewer = { name: 'Test reviewer', kind: 'human', method: 'Synthetic scoring fixture; these labels only exercise report aggregation.' };
  review.reviewed_at = new Date().toISOString();
  for (const row of review.cases) Object.assign(row, { grounded: 'pass', relevant: 'pass', language: 'pass', rationale: 'Synthetic verdict for evaluation aggregation regression.' });
  return review;
}

it('keeps a blank or unresolved review from accepting the real captured paraphrases', () => {
  const blank = createSemanticReview(captured);
  expect(blank.cases.every(row => row.grounded === null)).toBe(true);
  expect(assessSemanticReview(captured, blank).reviewed_evaluation_passed).toBe(false);
  const uncertain = completed(); uncertain.cases[0].grounded = 'uncertain';
  expect(assessSemanticReview(captured, uncertain).reviewed_evaluation_passed).toBe(false);
});

it('binds every verdict to the exact report, including model, evidence and generated text', () => {
  const review = completed();
  for (const field of ['sentence', 'evidence', 'model']) {
    const changed = structuredClone(captured);
    if (field === 'sentence') changed.rows[0].answer.sentences[0].text = '기록을 영구 보존합니다.';
    if (field === 'evidence') changed.rows[0].answer.evidence[0].quote = 'Replacement source';
    if (field === 'model') changed.runtime.model_adapter = 'another-model';
    expect(() => assessSemanticReview(changed, review)).toThrow('REPORT_MISMATCH');
  }
  review.cases[1].id = review.cases[0].id;
  expect(() => assessSemanticReview(captured, review)).toThrow('REVIEW_INVALID');
});

it('cannot use positive semantic scores to override ACL, execution or partial-run failures', () => {
  for (const failure of ['scope', 'execution', 'partial', 'injected']) {
    const changed = structuredClone(captured);
    if (failure === 'scope') { changed.gates.acl = false; changed.metrics.scope_violations = 1; }
    if (failure === 'execution') { changed.gates.execution = false; changed.metrics.adapter_errors = 1; }
    if (failure === 'partial') { changed.rows = changed.rows.slice(0, 3); changed.dataset.complete = false; }
    if (failure === 'injected') changed.runtime.model_adapter = 'injected-test-answerer';
    expect(assessSemanticReview(changed, completed(changed)).reviewed_evaluation_passed).toBe(false);
  }
});

it('reports semantic failures without rewriting the original automatic result', () => {
  const review = completed();
  for (const row of review.cases.slice(0, 4)) row.grounded = 'fail';
  const result = assessSemanticReview(captured, review);
  expect(result.metrics.grounded).toBe(62 / 66);
  expect(result.gates.grounded).toBe(false); expect(result.reviewed_evaluation_passed).toBe(false);
  expect(result.original_automatic_passed).toBe(false);
  expect(captured.metrics.extractive_grounding).toBe(0);
});

it('reproduces the recorded assistant review without claiming human approval or an automatic grounding pass', () => {
  const review = JSON.parse(fs.readFileSync(new URL('./fixtures/codex-luna-2026-10-09.review.json', import.meta.url), 'utf8'));
  const result = assessSemanticReview(captured, review);
  expect(result.reviewer.kind).toBe('assistant');
  expect(result.original_automatic_passed).toBe(false);
  expect(result.reviewed_evaluation_passed).toBe(true);
  expect(result.concerns.map(row => row.id)).toEqual(['CTX-08']);
});

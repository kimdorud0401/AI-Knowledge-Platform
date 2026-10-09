import fs from 'node:fs';
import {createHash} from 'node:crypto';
import {expect, it} from 'vitest';
import {factCases, factCasePassed} from './fact-dataset.js';

it('does not score downtime, incomplete coverage or budget exhaustion as a correct factual hold', () => {
  for (const reason of ['SEMANTIC_REVIEW_REQUIRED', 'SEMANTIC_VERIFIER_UNAVAILABLE', 'VERIFIER_UNAVAILABLE', 'SEMANTIC_SCAN_BUDGET_EXCEEDED',
    'SEMANTIC_CONTEXT_CHANGED', 'RATE_LIMITED', 'QUOTA_EXCEEDED', 'TASK_CANCELLED']) {
    expect(factCasePassed({expected: 'held'}, 'held', [reason], true, 0)).toBe(false);
  }
  expect(factCasePassed({expected: 'applied'}, 'applied', [], true, 1)).toBe(false);
  expect(factCasePassed({expected: 'applied'}, 'applied', [], false, 2)).toBe(false);
  expect(factCasePassed({expected: 'held'}, 'applied', [], true, 2)).toBe(false);
  expect(factCasePassed({expected: 'held'}, 'held', ['SEMANTIC_NOT_ENTAILED'], true, 1)).toBe(true);
});

it('retains the actual model decisions, two-pass successes and domain coverage in the reviewed fixture', () => {
  const report = JSON.parse(fs.readFileSync(new URL('./fixtures/codex-fact-2026-10-09.report.json', import.meta.url), 'utf8'));
  expect(report.dataset_sha256).toBe(createHash('sha256').update(JSON.stringify(factCases)).digest('hex'));
  expect(report.cases.map((item: any) => item.id)).toEqual(factCases.map(item => item.id));
  expect(new Set(factCases.map(item => item.domain)).size).toBe(4);
  for (const result of report.cases) {
    const definition = factCases.find(item => item.id === result.id)!;
    expect(factCasePassed(definition, result.actual, result.reasons, result.idempotent, result.rounds.length), result.id).toBe(true);
    if (definition.expected === 'applied') expect(result.rounds.map((round: any) => round.kind)).toEqual(['entailment', 'challenge']);
  }
});

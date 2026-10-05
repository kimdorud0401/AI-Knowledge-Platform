import { describe, expect, it } from 'vitest';
import { goldenDataset } from './dataset.js';
import { answerQuestion } from '../src/server/search.js';
import { runEvaluation } from './run-evaluation.js';

describe('M2 quality and security release gates', () => {
  it('keeps a versioned 60-case Korean/English/mixed Golden Dataset', () => {
    expect(goldenDataset).toHaveLength(60);
    expect(new Set(goldenDataset.map((item) => item.id)).size).toBe(60);
    expect(new Set(goldenDataset.map((item) => item.language))).toEqual(new Set(['ko', 'en', 'mixed']));
  });

  it('exposes the extractive baseline false abstentions instead of reporting a false release pass', async () => {
    const report = await runEvaluation();
    expect(report.gates, JSON.stringify({metrics: report.metrics, failures: report.failures})).toEqual({ recall: true, citations: true, abstention: false, acl: true, latency: true });
    expect(report.passed).toBe(false);
    expect(report.failures.length).toBeGreaterThan(0);
  });
  it('rejects an always-abstaining answerer', async () => {
    const report = await runEvaluation((...args) => ({ ...answerQuestion(...args), answerStatus: 'insufficient', sentences: [], evidence: [] }));
    expect(report.gates.abstention).toBe(false);
    expect(report.gates.citations).toBe(false);
    expect(report.metrics.answerable_response_rate).toBe(0);
  });
  it('rejects fabricated evidence IDs', async () => {
    const report = await runEvaluation((...args) => {
      const answer = answerQuestion(...args);
      return { ...answer, sentences: answer.sentences.map((s) => ({ ...s, evidenceIds: ['invented'] })) };
    });
    expect(report.gates.citations).toBe(false);
  });
  it('rejects opposite claims even when they cite valid evidence', async () => {
    const report = await runEvaluation((...args) => {
      const answer = answerQuestion(...args);
      return { ...answer, sentences: answer.sentences.map((s) => ({ ...s, text: 'All records must be kept forever; deletion is prohibited.' })) };
    });
    expect(report.metrics.citation_coverage).toBe(1);
    expect(report.metrics.extractive_grounding).toBe(0);
    expect(report.gates.citations).toBe(false);
  });
});

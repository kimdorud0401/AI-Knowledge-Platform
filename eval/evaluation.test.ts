import { describe, expect, it } from 'vitest';
import { goldenDataset } from './dataset.js';
import { runEvaluation } from './run-evaluation.js';

describe('M2 quality and security release gates', () => {
  it('keeps a versioned 60-case Korean/English/mixed Golden Dataset', () => {
    expect(goldenDataset).toHaveLength(60);
    expect(new Set(goldenDataset.map((item) => item.id)).size).toBe(60);
    expect(new Set(goldenDataset.map((item) => item.language))).toEqual(new Set(['ko', 'en', 'mixed']));
  });

  it('passes recall, citation, abstention, leak and latency gates', async () => {
    const report = await runEvaluation();
    expect(report.gates, JSON.stringify(report.failures)).toEqual({ recall: true, citations: true, abstention: true, acl: true, latency: true });
    expect(report.passed).toBe(true);
  });
});

import {AsyncLocalStorage} from 'node:async_hooks';

export type SearchEvaluationMode = 'A' | 'B' | 'C';
const evaluation = new AsyncLocalStorage<SearchEvaluationMode>();

/** Internal ablation context. Never accepted by REST/MCP or persisted as a user setting. */
export function withSearchEvaluationMode<T>(mode: SearchEvaluationMode, run: () => T): T {
  if (process.env.NODE_ENV !== 'test') throw new Error('SEARCH_EVALUATION_TEST_ONLY');
  if (!['A', 'B', 'C'].includes(mode)) throw new Error('SEARCH_EVALUATION_MODE_INVALID');
  return evaluation.run(mode, run);
}

export function searchEvaluationMode(): SearchEvaluationMode {
  return evaluation.getStore() || 'C';
}

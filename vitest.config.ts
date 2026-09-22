import { defineConfig } from 'vitest/config';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// One fresh database per invocation, shared by the sequential test workers.
// Deliberately ignore the application PAIKP_DATA_DIR to protect local user data.
const testDataDir = process.env.PAIKP_TEST_DATA_DIR
  ? path.resolve(process.env.PAIKP_TEST_DATA_DIR)
  : mkdtempSync(path.join(tmpdir(), 'paikp-tests-'));

export default defineConfig({
  test: {
    env: { PAIKP_DATA_DIR: testDataDir, PAIKP_AUTH_MODE: 'demo', PAIKP_SEED_DEMO: 'true' },
    environment: 'node',
    include: ['src/**/*.test.ts', 'eval/**/*.test.ts'],
    testTimeout: 15000,
    // Server suites intentionally share one SQLite database. Keep files
    // sequential and recycle a sole fork between files so native connections
    // are closed without allowing async connector cycles to overlap.
    fileParallelism: false,
    pool: 'forks',
    poolOptions: { forks: { minForks: 1, maxForks: 1 } },
    coverage: {
      provider: 'v8',
      include: [
        'src/server/analyzers.ts', 'src/server/authz.ts', 'src/server/backup.ts',
        'src/server/context-pack.ts', 'src/server/graph.ts', 'src/server/knowledge.ts', 'src/server/search.ts',
      ],
      thresholds: { statements: 80, lines: 80, functions: 80 },
    },
  },
});

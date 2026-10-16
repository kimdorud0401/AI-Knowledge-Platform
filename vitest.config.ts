import { defineConfig } from 'vitest/config';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// Seed once per invocation; each test file copies this immutable fixture.
// Deliberately ignore the application PAIKP_DATA_DIR to protect local user data.
const testDataDir = process.env.PAIKP_TEST_DATA_DIR
  ? path.resolve(process.env.PAIKP_TEST_DATA_DIR)
  : mkdtempSync(path.join(tmpdir(), 'paikp-tests-'));

export default defineConfig({
  test: {
    env: { PAIKP_DATA_DIR: testDataDir, PAIKP_TEST_SEED_DIR: testDataDir, PAIKP_AUTH_MODE: 'demo', PAIKP_SEED_DEMO: 'true',
      PAIKP_MODEL_ADAPTER: 'builtin', PAIKP_CODEX_ENABLED: 'false', PAIKP_OFFLINE: 'true' },
    environment: 'node',
    globalSetup: ['scripts/test-global-setup.ts'],
    setupFiles: ['src/server/test-cleanup.ts'],
    include: ['src/**/*.test.ts', 'eval/**/*.test.ts'],
    testTimeout: 15000,
    // Keep resource use bounded; file fixtures no longer inherit earlier writes.
    fileParallelism: false,
    // Isolate native SQLite connections in separate processes.
    pool: 'forks',
    maxWorkers: 1,
    // shortcut: Avoid Windows Maglev native crashes; remove after verifying a fixed Node release.
    execArgv: process.platform === 'win32' ? ['--no-maglev'] : [],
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

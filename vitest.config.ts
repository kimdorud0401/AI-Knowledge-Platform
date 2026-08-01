import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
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

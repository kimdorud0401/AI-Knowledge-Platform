import { execFileSync } from 'node:child_process';
import type { TestProject } from 'vitest/node';

// Tests may insert custom knowledge before a suite asks for the demo corpus.
// Seed the isolated test database once, before any file can change that state.
export default function setup(project: TestProject): void {
  const env = { ...process.env, ...project.config.env, NODE_ENV: 'test' };
  if (!env.PAIKP_DATA_DIR) throw new Error('An isolated test data directory is required.');
  execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e',
    "const { seedIfEmpty } = await import('./src/server/seed.ts'); const { closeDb } = await import('./src/server/db.ts'); try { await seedIfEmpty(); } finally { closeDb(); }"],
  { cwd: project.config.root, env, stdio: 'pipe' });
}

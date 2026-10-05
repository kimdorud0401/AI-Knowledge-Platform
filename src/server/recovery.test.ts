import { expect, it } from 'vitest';
import { getDb } from './db.js';
import { recoverInterruptedWork } from './recovery.js';
import { nowIso } from './id.js';

it('marks interrupted queued work failed and preserves persisted approval pauses', () => {
  const db = getDb(); const at = nowIso(); const prefix = `recovery_${crypto.randomUUID()}`;
  db.prepare("INSERT INTO tasks (id, tenant_id, tool, args_json, status, created_at, updated_at) VALUES (?, ?, 'knowledge.search', '{}', 'running', ?, ?)").run(prefix, prefix, at, at);
  const insert = db.prepare(`INSERT INTO workflow_runs (id, tenant_id, workflow_id, workflow_version, status, step_state_json, created_at, updated_at)
    VALUES (?, ?, 'wf_recovery', '1.0.0', 'running', ?, ?, ?)`);
  insert.run(`${prefix}_active`, prefix, '[{"step_id":"test","status":"running"}]', at, at);
  insert.run(`${prefix}_approval`, prefix, '[{"step_id":"test","status":"approval_required"}]', at, at);
  recoverInterruptedWork();
  expect(db.prepare('SELECT status, result_json FROM tasks WHERE id = ?').get(prefix)).toMatchObject({ status: 'failed', result_json: expect.stringContaining('PROCESS_INTERRUPTED') });
  expect(db.prepare('SELECT status, error FROM workflow_runs WHERE id = ?').get(`${prefix}_active`)).toMatchObject({ status: 'failed', error: 'PROCESS_INTERRUPTED' });
  expect(db.prepare('SELECT status FROM workflow_runs WHERE id = ?').get(`${prefix}_approval`)?.status).toBe('running');
});

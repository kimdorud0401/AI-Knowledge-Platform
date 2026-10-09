import { transaction } from './db.js';
import { nowIso } from './id.js';

/** Call once at process startup, before accepting requests. Never infer success. */
export function recoverInterruptedWork(): void {
  const at = nowIso();
  transaction((db) => {
    db.prepare(`UPDATE tasks SET status = 'failed', result_json = ?, updated_at = ? WHERE status IN ('queued', 'running') AND principal_snapshot_json IS NULL`)
      .run(JSON.stringify({ status: 'failed', code: 'PROCESS_INTERRUPTED', message: 'Execution was interrupted; inspect side effects before resubmission.' }), at);
    db.prepare("UPDATE jobs SET status = 'failed', stage = 'dead_letter', error = 'PROCESS_INTERRUPTED', updated_at = ? WHERE status IN ('queued', 'running')").run(at);
    // A persisted file-approval pause is resumable. In-flight side effects are not.
    db.prepare(`UPDATE workflow_runs SET status = 'failed', error = 'PROCESS_INTERRUPTED', updated_at = ?
      WHERE status IN ('planned', 'running') AND COALESCE(json_extract(execution_snapshot_json,'$.managed_remote'),0)!=1 AND NOT EXISTS (
        SELECT 1 FROM json_each(workflow_runs.step_state_json) WHERE json_extract(value, '$.status') = 'approval_required')`).run(at);
  });
}

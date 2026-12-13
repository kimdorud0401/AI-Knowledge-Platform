import { assertAgentActive, assertAgentConnectionActive } from './agent-auth.js';
import { appendAudit } from './audit.js';
import { AuthorizationService } from './authz.js';
import { config } from './config.js';
import { getDb, transaction } from './db.js';
import { documentVisible, entityReadableForReview, entityVisible, evidenceVisible } from './knowledge-visibility.js';
import { inferenceStillCurrent } from './mcp/inference.js';
import { currentBindingIssue, structuredSnapshotReadable } from './structured-knowledge.js';
import { getActiveLocalAccount } from './local-auth.js';
import { id, nowIso, sha256 } from './id.js';
import { assertTaskActive, TaskRuntimeError, withTaskExecution } from './task-control.js';
import { workflowStaticReferences } from './workflow-bindings.js';
import type { EffectiveScope, Principal } from '../shared/types.js';

type Row = Record<string, any>;
type Driver = (tool: string, args: Row, principal: Principal, scope: EffectiveScope) => Promise<Row>;
export type TaskReplayPolicy = 'read' | 'verified' | 'manual';
let driver: Driver | undefined;
let active = 0, scheduled = false;
const running = new Map<string, Promise<void>>();
let refreshDelegations: (tenantId: string, taskId?: string) => void = () => {};
export function bindDelegationRefresh(refresh: typeof refreshDelegations): void { refreshDelegations = refresh; }
const problem = (code: string, detail: string, status = 500) => ({ type: `https://errors.paikp.local/${code.toLowerCase().replaceAll('_','-')}`, title: 'Task execution failed', status, code, detail });
export function bindTaskDriver(value: Driver): void { driver = value; }
let workflowGuard: ((row: Row) => void) | undefined;
export function bindWorkflowTaskGuard(guard: (row: Row) => void): void { workflowGuard = guard; }
function assertTaskContext(row: Row): void {
  if (!getDb().prepare('SELECT 1 FROM workflow_tool_tasks WHERE tenant_id=? AND task_id=?').get(row.tenant_id, row.id)) return;
  if (!workflowGuard) throw new TaskRuntimeError('WORKFLOW_RUNTIME_UNAVAILABLE', 'Workflow 실행 검증기가 준비되지 않았습니다.', 503);
  workflowGuard(row);
}
/** Preserve the source lineage even if a tool's text result no longer carries source IDs. */
function taskContextVisible(scope: EffectiveScope, row: Row): boolean {
  const link = getDb().prepare('SELECT run_id FROM workflow_tool_tasks WHERE tenant_id=? AND task_id=?').get(row.tenant_id, row.id);
  if (!link) return true;
  const run = getDb().prepare('SELECT * FROM workflow_runs WHERE tenant_id=? AND id=?').get(row.tenant_id, link.run_id) as Row | undefined;
  if (!run) return false;
  const snapshot = JSON.parse(run.execution_snapshot_json || '{}');
  if (!referencedResourcesVisible(scope, { ...snapshot, definition: workflowStaticReferences(snapshot.definition) })) return false;
  return ['inputs_json','outputs_json','step_state_json','evidence_refs_json','recovery_json']
    .every(field => referencedResourcesVisible(scope, JSON.parse(run[field] || '{}')));
}
function audit(row: Row, action: string, details: Row = {}) {
  appendAudit({ tenantId: row.tenant_id, principalId: row.principal_id, action, resourceType: 'task', resourceId: row.id, correlationId: row.id,
    details: { tool: row.tool, attempt: row.attempts, run_id: row.run_id, ...details } });
}
function snapshot(principal: Principal, scope: EffectiveScope) { return JSON.stringify({ principal, acl_fingerprint: scope.aclFingerprint, auth_mode: config.authMode }); }
function identity(row: Row): { principal: Principal; scope: EffectiveScope } {
  const saved = JSON.parse(row.principal_snapshot_json);
  if (!saved.principal || saved.auth_mode !== config.authMode) throw new TaskRuntimeError('TASK_AUTH_CHANGED', '인증 구성이 변경되었습니다. 작업을 다시 제출하세요.', 403);
  let principal = saved.principal as Principal;
  if (principal.agent) {
    if (getDb().prepare('SELECT 1 FROM workflow_tool_tasks WHERE tenant_id=? AND task_id=?').get(row.tenant_id, row.id)) {
      assertTaskContext(row); assertAgentConnectionActive(principal);
    } else assertAgentActive(principal);
  }
  else if (config.authMode === 'local') {
    const current = getActiveLocalAccount(row.tenant_id, row.principal_id);
    if (!current) throw new TaskRuntimeError('TASK_AUTH_CHANGED', '작업 계정을 사용할 수 없습니다.', 403);
    principal = current;
  }
  const scope = AuthorizationService.resolveScope(principal);
  if (scope.aclFingerprint !== saved.acl_fingerprint) throw new TaskRuntimeError('TASK_AUTH_CHANGED', '자료 접근 권한이 변경되었습니다. 작업을 다시 제출하세요.', 403);
  return { principal, scope };
}
function taskInputsVisible(scope: EffectiveScope, row: Row): boolean {
  // Owners must be able to cancel or retry verification before its endpoints are published.
  const canReadEntity = row.tool === 'knowledge.propose_change' ? entityReadableForReview : entityVisible;
  return referencedResourcesVisible(scope, JSON.parse(row.args_json), 0, canReadEntity);
}
export function referencedResourcesVisible(scope: EffectiveScope, value: unknown, depth = 0, canReadEntity = entityVisible): boolean {
  if (depth > 40) return false;
  if (Array.isArray(value)) return value.every((child) => referencedResourcesVisible(scope, child, depth + 1, canReadEntity));
  if (!value || typeof value !== 'object') return true;
  const row = value as Row;
  // The homonym behind a stored hold is absent from the named entity references.
  const ambiguity = 'STRUCTURED_ENTITY_AMBIGUOUS';
  if ((Array.isArray(row.hold_reasons) && row.hold_reasons.includes(ambiguity))
    || (Array.isArray(row.grounding?.reasons) && row.grounding.reasons.includes(ambiguity))) {
    const bindings = row.grounding?.bindings;
    if (!Array.isArray(bindings) || !bindings.every(binding => typeof binding?.id === 'string')
      || currentBindingIssue(scope, bindings.map(binding => binding.id)) !== ambiguity) return false;
  }
  if (row.inference?.read_only === true && !inferenceStillCurrent(scope, row.inference)) return false;
  for (const key of ['document_ids','documentIds']) {
    if (row[key] !== undefined && (!Array.isArray(row[key]) || row[key].some((value: unknown) => typeof value !== 'string' || !documentVisible(scope, value)))) return false;
  }
  if (row.delegation_access) {
    const access = row.delegation_access;
    const labels = ['public','internal','confidential','restricted'];
    if (!Array.isArray(access.collection_ids) || !Array.isArray(access.project_ids)
      || access.collection_ids.some((value: string) => !scope.pushdown.collectionIds.includes(value))
      || access.project_ids.some((value: string) => !scope.pushdown.projectIds.includes('*') && !scope.pushdown.projectIds.includes(value))
      || !labels.includes(access.clearance) || labels.indexOf(access.clearance) > labels.indexOf(scope.pushdown.securityLabelMax)) return false;
  }
  if (typeof row.id === 'string') {
    const document = getDb().prepare('SELECT id FROM documents WHERE tenant_id=? AND id=?').get(scope.tenantId, row.id);
    if (document && !documentVisible(scope, row.id)) return false;
    const entity = getDb().prepare('SELECT * FROM entities WHERE tenant_id=? AND id=?').get(scope.tenantId, row.id);
    if (entity && !canReadEntity(scope, entity)) return false;
    for (const type of ['statement','relation'] as const) {
      const fact = getDb().prepare(`SELECT * FROM ${type === 'statement' ? 'statements' : 'relations'} WHERE tenant_id=? AND id=?`).get(scope.tenantId, row.id) as Row | undefined;
      if (fact && !structuredSnapshotReadable(scope, fact, type, true)) return false;
    }
    const page = getDb().prepare('SELECT * FROM materialized_pages WHERE tenant_id=? AND id=?').get(scope.tenantId, row.id) as Row | undefined;
    if (page && (page.status === 'deleted' || !AuthorizationService.canRead(scope, { tenantId: scope.tenantId, securityLabel: page.security_label })
      || !(JSON.parse(page.evidence_ids_json) as string[]).every((evidence) => evidenceVisible(scope, evidence)))) return false;
  }
  for (const [key, child] of Object.entries(value)) {
    if (key === 'verification_json' && typeof child === 'string') {
      try {if (!referencedResourcesVisible(scope, JSON.parse(child), depth + 1, canReadEntity)) return false;} catch {return false;}
    }
    if (['subject_id','source_id','target_id','entity_id'].includes(key) && typeof child === 'string') {
      const entity = getDb().prepare('SELECT * FROM entities WHERE tenant_id=? AND id=?').get(scope.tenantId, child);
      if (entity && !canReadEntity(scope, entity)) return false;
    }
    if (['document_id','documentId'].includes(key) && typeof child === 'string' && !documentVisible(scope, child)) return false;
    if (['evidence_id','evidenceId'].includes(key) && typeof child === 'string' && !evidenceVisible(scope, child)) return false;
    if (['evidence_ids','evidenceIds'].includes(key) && Array.isArray(child) && !child.every((entry) => typeof entry === 'string' && evidenceVisible(scope, entry))) return false;
    if (key === 'evidence_ids_json' && typeof child === 'string') {
      try { if (!(JSON.parse(child) as string[]).every((entry) => evidenceVisible(scope, entry))) return false; } catch { return false; }
    }
    if (key === 'resource_uri' && typeof child === 'string') {
      const documentId = child.match(/^pkp:\/\/document\/([^/]+)/u)?.[1];
      if (documentId && !documentVisible(scope, documentId)) return false;
    }
    if (!referencedResourcesVisible(scope, child, depth + 1, canReadEntity)) return false;
  }
  return true;
}
function ownerCanRead(principal: Principal, row: Row): boolean {
  if (row.principal_id === principal.principalId) return true;
  if (principal.agent || !row.principal_snapshot_json) return false;
  try { return JSON.parse(row.principal_snapshot_json).principal.agent?.ownerId === principal.principalId; } catch { return false; }
}
export function getTaskRecord(principal: Principal, scope: EffectiveScope, taskId: string, sessionId?: string | null): Row {
  refreshDelegations(scope.tenantId, taskId);
  const row = getDb().prepare('SELECT * FROM tasks WHERE tenant_id=? AND id=?').get(scope.tenantId, taskId) as Row | undefined;
  if (!row || !ownerCanRead(principal, row)) throw new TaskRuntimeError('RESOURCE_NOT_FOUND', '작업을 찾을 수 없습니다.', 404);
  if (row.principal_id === principal.principalId && row.session_id && sessionId !== undefined && sessionId !== row.session_id) throw new TaskRuntimeError('TASK_SESSION_MISMATCH', '작업과 요청 Session이 일치하지 않습니다.', 409);
  if (!taskContextVisible(scope, row) || !taskInputsVisible(scope, row)) throw new TaskRuntimeError('RESOURCE_NOT_FOUND', '작업 근거에 접근할 수 없습니다.', 404);
  return row;
}
export function taskView(row: Row): Row {
  const args = JSON.parse(row.args_json || '{}');
  const workflow = getDb().prepare('SELECT run_id,step_id FROM workflow_tool_tasks WHERE tenant_id=? AND task_id=?').get(row.tenant_id, row.id);
  return { task_id: row.id, tool: row.tool, status: row.status, progress: row.progress, run_id: row.run_id, session_id: row.session_id,
    label: String(args.question || args.query || args.title || args.objective || row.tool).slice(0, 180),
    attempts: row.attempts, stage: row.stage, replay_policy: row.replay_policy, retry_of: row.retry_of,
    created_at: row.created_at, updated_at: row.updated_at,
    can_cancel: row.status === 'queued' || row.status === 'running' && (row.replay_policy !== 'manual' || row.tool === 'agent.delegate'),
    can_retry: !workflow && ['failed','cancelled'].includes(row.status) && row.replay_policy !== 'manual',
    ...(workflow ? { workflow_run_id: workflow.run_id, workflow_step_id: workflow.step_id } : {}) };
}
export function taskResult(principal: Principal, scope: EffectiveScope, taskId: string, sessionId?: string | null): Row {
  const row = getTaskRecord(principal, scope, taskId, sessionId);
  if (['queued','running'].includes(row.status)) throw new TaskRuntimeError('TASK_NOT_FINISHED', '작업이 아직 완료되지 않았습니다.', 409);
  const output = row.result_json ? JSON.parse(row.result_json) : null;
  if (!referencedResourcesVisible(scope, output)) throw new TaskRuntimeError('TASK_RESULT_SCOPE_CHANGED', '결과의 근거에 더 이상 접근할 수 없습니다. 현재 범위로 다시 실행하세요.', 403);
  return { ...taskView(row), result: output };
}
export function listTasks(principal: Principal, scope: EffectiveScope, options: { cursor?: string; limit?: number; status?: string } = {}): Row {
  refreshDelegations(scope.tenantId);
  const limit = options.limit ?? 20;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || options.status && !['queued','running','succeeded','failed','cancelled'].includes(options.status)) throw new TaskRuntimeError('INVALID_ARGUMENT', '작업 조회 조건을 확인하세요.');
  const fingerprint = sha256(JSON.stringify([scope.aclFingerprint, options.status || '']));
  const clauses = ['tenant_id=?', `(principal_id=?${principal.agent ? '' : " OR json_extract(principal_snapshot_json,'$.principal.agent.ownerId')=?"})`];
  const params: any[] = [scope.tenantId, scope.principalId, ...(principal.agent ? [] : [scope.principalId])];
  if (options.status) { clauses.push('status=?'); params.push(options.status); }
  if (options.cursor) {
    try {
      if (options.cursor.length > 1024) throw new Error();
      const value = JSON.parse(Buffer.from(options.cursor, 'base64url').toString());
      if (value.fingerprint !== fingerprint || typeof value.at !== 'string' || typeof value.id !== 'string') throw new Error();
      clauses.push('(created_at<? OR (created_at=? AND id<?))'); params.push(value.at, value.at, value.id);
    } catch { throw new TaskRuntimeError('CURSOR_INVALID', '작업 조회 범위가 바뀌었습니다. 처음부터 조회하세요.'); }
  }
  const rows = getDb().prepare(`SELECT * FROM tasks WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC,id DESC LIMIT ?`).all(...params, limit + 1) as Row[];
  const page = rows.slice(0, limit), last = page.at(-1);
  return { tasks: page.filter((row) => taskContextVisible(scope, row) && taskInputsVisible(scope, row)).map(taskView),
    cursor: rows.length > limit && last ? Buffer.from(JSON.stringify({ fingerprint, at: last.created_at, id: last.id })).toString('base64url') : null, limit };
}
export function createTask(principal: Principal, scope: EffectiveScope, input: { tool: string; args: Row; sessionId: string | null; runId?: string; requestKey?: string; replayPolicy: TaskReplayPolicy; retryOf?: string }): Row {
  const key = input.requestKey || id('request');
  if (!/^[\w.:-]{8,128}$/u.test(key) || JSON.stringify(input.args).length > 1_000_000) throw new TaskRuntimeError('INVALID_ARGUMENT', '작업 요청 키와 입력 크기를 확인하세요.');
  const hash = sha256(JSON.stringify([input.tool, input.args, input.sessionId, input.runId || null, input.retryOf || null]));
  const row = transaction((db) => {
    const existing = db.prepare('SELECT * FROM tasks WHERE tenant_id=? AND principal_id=? AND request_key=?').get(scope.tenantId, scope.principalId, key) as Row | undefined;
    if (existing) {
      if (existing.request_hash !== hash) throw new TaskRuntimeError('IDEMPOTENCY_CONFLICT', '같은 요청 키로 다른 작업을 제출할 수 없습니다.', 409);
      getTaskRecord(principal, scope, existing.id, input.sessionId);
      return existing;
    }
    const count = db.prepare("SELECT count(*) AS n FROM tasks WHERE tenant_id=? AND principal_id=? AND status IN ('queued','running')").get(scope.tenantId, scope.principalId) as { n: number };
    if (count.n >= 50) throw new TaskRuntimeError('TASK_QUEUE_LIMIT', '완료되지 않은 작업은 연결당 50개까지 제출할 수 있습니다.', 429);
    const taskId = id('tsk'), now = nowIso();
    db.prepare(`INSERT INTO tasks (id,tenant_id,principal_id,session_id,run_id,tool,args_json,status,progress,created_at,updated_at,
      principal_snapshot_json,replay_policy,request_key,request_hash,retry_of,stage) VALUES (?,?,?,?,?,?,?,'queued',0,?,?,?,?,?,?,?,'queued')`)
      .run(taskId, scope.tenantId, scope.principalId, input.sessionId, input.runId || null, input.tool, JSON.stringify(input.args), now, now,
        snapshot(principal, scope), input.replayPolicy, key, hash, input.retryOf || null);
    const stored = db.prepare('SELECT * FROM tasks WHERE id=?').get(taskId) as Row;
    audit(stored, 'task.submit', { request_key: key, retry_of: input.retryOf || null });
    return stored;
  });
  wakeTaskQueue(); return taskView(row);
}
export function cancelTask(principal: Principal, scope: EffectiveScope, taskId: string, sessionId?: string | null): Row {
  return transaction((db) => {
    const row = getTaskRecord(principal, scope, taskId, sessionId);
    if (!['queued','running'].includes(row.status)) throw new TaskRuntimeError('TASK_STATE_INVALID', '대기 또는 실행 중인 작업만 취소할 수 있습니다.', 409);
    if (row.status === 'running' && row.replay_policy === 'manual' && row.tool !== 'agent.delegate') throw new TaskRuntimeError('TASK_COMMIT_IN_PROGRESS', '이미 변경 작업이 시작되었습니다. 실행 결과를 먼저 확인하세요.', 409);
    if (row.replay_policy === 'verified') {
      const key = JSON.parse(row.args_json).request_key;
      const applied = db.prepare("SELECT 1 FROM knowledge_changes WHERE tenant_id=? AND requested_by=? AND request_key=? AND status='applied'").get(scope.tenantId, row.principal_id, key);
      if (applied) throw new TaskRuntimeError('TASK_ALREADY_COMMITTED', '지식 변경이 이미 반영되었습니다. 변경 이력에서 복구하세요.', 409);
    }
    db.prepare("UPDATE tasks SET status='cancelled',stage='cancelled',result_json=?,updated_at=? WHERE id=?")
      .run(JSON.stringify(problem('TASK_CANCELLED', row.tool === 'agent.delegate' && row.status === 'running'
        ? '위임을 취소했습니다. Agent의 후속 결과는 받지 않습니다. 이미 실행한 외부 변경은 실행기에서 확인하세요.' : '작업이 취소되었습니다.', 409)), nowIso(), taskId);
    audit(row, 'task.cancel'); return taskView(db.prepare('SELECT * FROM tasks WHERE id=?').get(taskId) as Row);
  });
}
export function retryTask(principal: Principal, scope: EffectiveScope, taskId: string, requestKey?: string, sessionId?: string | null): Row {
  const row = getTaskRecord(principal, scope, taskId, sessionId);
  if (getDb().prepare('SELECT 1 FROM workflow_tool_tasks WHERE tenant_id=? AND task_id=?').get(scope.tenantId, row.id)) {
    throw new TaskRuntimeError('TASK_WORKFLOW_MANAGED', '이 작업은 Workflow에서 관리합니다. 실행 결과를 확인한 뒤 새 Workflow 실행으로 제출하세요.', 409);
  }
  if (!['failed','cancelled'].includes(row.status)) throw new TaskRuntimeError('TASK_STATE_INVALID', '실패하거나 취소한 작업만 재시도할 수 있습니다.', 409);
  if (row.replay_policy === 'manual') throw new TaskRuntimeError('TASK_MANUAL_REVIEW_REQUIRED', '변경 결과를 확인한 뒤 새 작업으로 제출하세요.', 409);
  const input = JSON.parse(row.args_json);
  // A previously held proposal is immutable; a deliberate new attempt gets a new proposal key.
  if (row.replay_policy === 'verified') {
    const change = getDb().prepare('SELECT status FROM knowledge_changes WHERE tenant_id=? AND requested_by=? AND request_key=?').get(scope.tenantId, row.principal_id, input.request_key);
    if (change?.status === 'held') input.request_key = `task-retry:${sha256(`${row.id}:${requestKey || 'retry'}`).slice(0, 48)}`;
    if (change?.status === 'applied' && row.principal_id !== principal.principalId) throw new TaskRuntimeError('TASK_ALREADY_COMMITTED', '지식 변경은 이미 반영되었습니다. 변경 이력을 확인하세요.', 409);
  }
  return transaction(db => {
    const review = db.prepare('SELECT change_id FROM knowledge_change_rechecks WHERE tenant_id=? AND task_id=?').get(scope.tenantId, row.id);
    if (review) {
      const repeated = db.prepare('SELECT id FROM tasks WHERE tenant_id=? AND principal_id=? AND request_key=?')
        .get(scope.tenantId, scope.principalId, requestKey || `retry:${row.id}`);
      const latest = db.prepare('SELECT task_id FROM knowledge_change_rechecks WHERE tenant_id=? AND change_id=? ORDER BY sequence DESC LIMIT 1')
        .get(scope.tenantId, review.change_id);
      if (!repeated && latest?.task_id !== row.id) throw new TaskRuntimeError('TASK_REVIEW_CHANGED', '새 재검증이 있습니다. 검토함에서 최신 결과를 확인하세요.', 409);
    }
    const task = createTask(principal, scope, { tool: row.tool, args: input, sessionId: row.principal_id === principal.principalId ? row.session_id : null,
      runId: row.principal_id === principal.principalId ? row.run_id || undefined : undefined,
      requestKey: requestKey || `retry:${row.id}`, replayPolicy: row.replay_policy, retryOf: row.id });
    if (review) db.prepare('INSERT OR IGNORE INTO knowledge_change_rechecks (tenant_id,change_id,task_id,principal_id,created_at) VALUES (?,?,?,?,?)')
      .run(scope.tenantId, review.change_id, task.task_id, scope.principalId, nowIso());
    return task;
  });
}
async function execute(row: Row): Promise<void> {
  const token = id('lease');
  const claimed = getDb().prepare("UPDATE tasks SET status='running',stage='starting',progress=5,execution_token=?,attempts=attempts+1,updated_at=? WHERE id=? AND status='queued'")
    .run(token, nowIso(), row.id);
  if (!claimed.changes) return;
  row.attempts++;
  try {
    await new Promise<void>((resolve) => setTimeout(resolve, 100));
    await withTaskExecution({ taskId: row.id, tenantId: row.tenant_id, token, assertContext: () => assertTaskContext(row) }, async () => {
      assertTaskActive(); const { principal, scope } = identity(row);
      getDb().prepare("UPDATE tasks SET stage='executing',progress=10,updated_at=? WHERE id=?").run(nowIso(), row.id);
      const args = { ...JSON.parse(row.args_json), ...(row.session_id ? { session_id: row.session_id } : {}), ...(row.run_id ? { metadata: { run_id: row.run_id } } : {}) };
      const output = await driver!(row.tool, args, principal, scope);
      assertTaskActive(); identity(row);
      const serialized = JSON.stringify(output);
      if (serialized.length > 4_000_000) throw new TaskRuntimeError('TASK_RESULT_TOO_LARGE', '작업 결과가 저장 한도를 초과했습니다. 범위를 좁혀 다시 실행하세요.', 413);
      const state = output.status === 'failed' ? 'failed' : 'succeeded';
      getDb().prepare('UPDATE tasks SET status=?,stage=?,progress=100,result_json=?,updated_at=? WHERE id=? AND execution_token=? AND status=\'running\'')
        .run(state, output.status === 'approval_required' ? 'awaiting_approval' : 'completed', serialized, nowIso(), row.id, token);
      audit(row, 'task.complete', { status: state, output_status: output.status });
    });
  } catch (error) {
    const failure = error as { code?: string; status?: number; message?: string };
    const changed = getDb().prepare("UPDATE tasks SET status='failed',stage='failed',progress=100,result_json=?,updated_at=? WHERE id=? AND status='running' AND execution_token=?")
      .run(JSON.stringify(problem(failure.code || 'TASK_EXECUTION_FAILED', failure.message || '작업 실행에 실패했습니다.', failure.status || 500)), nowIso(), row.id, token);
    if (changed.changes) audit(row, 'task.complete', { status: 'failed', code: failure.code || 'TASK_EXECUTION_FAILED' });
  }
}
export function wakeTaskQueue(): void {
  if (scheduled || !driver) return;
  scheduled = true;
  setImmediate(() => {
    scheduled = false;
    while (active < 4) {
      const row = getDb().prepare("SELECT * FROM tasks WHERE status='queued' AND tool!='agent.delegate' AND principal_snapshot_json IS NOT NULL ORDER BY created_at,id LIMIT 1").get() as Row | undefined;
      if (!row) break;
      active++;
      const promise = execute(row).finally(() => { active--; running.delete(row.id); wakeTaskQueue(); });
      running.set(row.id, promise);
      void promise.catch(() => undefined);
    }
  });
}
/** Startup only. Preserve every attempt and never replay an uncertain external mutation. */
export function recoverTaskQueue(): void {
  transaction((db) => {
    const rows = db.prepare("SELECT * FROM tasks WHERE status IN ('queued','running') AND tool!='agent.delegate' AND principal_snapshot_json IS NOT NULL").all() as Row[];
    for (const row of rows) {
      try {
        if (config.authMode === 'oidc' || row.attempts >= 3 || row.status === 'running' && row.replay_policy === 'manual') throw new TaskRuntimeError('PROCESS_INTERRUPTED', '실행 결과와 현재 인증을 확인한 뒤 재시도하세요.');
        identity(row);
        db.prepare("UPDATE tasks SET status='queued',stage='resuming',execution_token=NULL,updated_at=? WHERE id=?").run(nowIso(), row.id);
        audit(row, 'task.recover', { previous_status: row.status });
      } catch (error) {
        const failure = error as { code?: string; message?: string };
        db.prepare("UPDATE tasks SET status='failed',stage='failed',result_json=?,updated_at=? WHERE id=?")
          .run(JSON.stringify(problem(failure.code || 'TASK_AUTH_CHANGED', failure.message || '작업 권한을 다시 확인하세요.', 409)), nowIso(), row.id);
      }
    }
  });
  wakeTaskQueue();
}

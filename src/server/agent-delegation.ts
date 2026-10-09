import type { EffectiveScope, Principal } from '../shared/types.js';
import { agentConnectionPrincipal, assertAgentActive, assertAgentConnectionActive } from './agent-auth.js';
import { appendAudit } from './audit.js';
import { AuthorizationService } from './authz.js';
import { config } from './config.js';
import { getContextPack } from './context-pack.js';
import { getDb, transaction } from './db.js';
import { id, nowIso, sha256 } from './id.js';
import { getActiveLocalAccount } from './local-auth.js';
import { sanitizeToolCallResult } from './secrets.js';
import { TaskRuntimeError } from './task-control.js';
import { bindDelegationRefresh, createTask, getTaskRecord, referencedResourcesVisible, taskView } from './task-runtime.js';

type Row = Record<string, any>;
const modes = ['analysis', 'external_action'];
const leaseSeconds = 60;
const labels = ['public', 'internal', 'confidential', 'restricted'];
const ownerId = (principal: Principal) => principal.agent?.ownerId || principal.principalId;
const fail = (code: string, message: string, status = 409): never => { throw new TaskRuntimeError(code, message, status); };
const canonical = (value: any): string => Array.isArray(value) ? `[${value.map(canonical).join(',')}]`
  : value && typeof value === 'object' ? `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}` : JSON.stringify(value);

function record(value: unknown, keys?: string[]): Row {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || keys && Object.keys(value).some((key) => !keys.includes(key))) fail('INVALID_ARGUMENT', '지원하는 입력 항목을 확인하세요.', 400);
  return value as Row;
}
function text(value: unknown, name: string, max = 200): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max) fail('INVALID_ARGUMENT', `${name} 값을 확인하세요.`, 400);
  return (value as string).trim();
}
function curator(principal: Principal, authority: 'request' | 'connection' = 'request'): void {
  if (config.authMode !== 'local') fail('LOCAL_ACCOUNT_REQUIRED', '원격 실행기는 로컬 계정의 Agent 연결을 사용합니다.', 403);
  const live = getActiveLocalAccount(principal.tenantId, ownerId(principal));
  if (!live?.roles.some((role) => ['knowledge-curator','knowledge-admin','admin','platform-admin'].includes(role))) {
    fail('EXECUTOR_PERMISSION_DENIED', '현재 계정의 지식 관리 권한이 필요합니다.', 403);
  }
  if (principal.agent) {
    if (!principal.agent.scopes.includes('tasks:execute')) fail('AGENT_SCOPE_DENIED', '연결에 작업 실행 권한이 필요합니다.', 403);
    if (authority === 'connection') assertAgentConnectionActive(principal);
    else assertAgentActive(principal);
  }
}
function audit(principal: Principal, action: string, resourceId: string, details: Row = {}) {
  appendAudit({ tenantId: principal.tenantId, principalId: principal.principalId, action,
    resourceType: action.startsWith('agent.executor') ? 'agent_executor' : 'task', resourceId, correlationId: resourceId, details });
}
function executor(principal: Principal, executorId: string): Row {
  const row = getDb().prepare('SELECT * FROM agent_executors WHERE tenant_id=? AND owner_id=? AND id=?')
    .get(principal.tenantId, ownerId(principal), executorId) as Row | undefined;
  if (!row) fail('RESOURCE_NOT_FOUND', '실행기를 찾을 수 없습니다.', 404);
  return row!;
}
function workerIdentity(row: Row): { principal: Principal; scope: EffectiveScope } {
  if (!row.enabled) fail('EXECUTOR_DISABLED', '실행기가 비활성화되었습니다.');
  const principal = agentConnectionPrincipal(row.tenant_id, row.connection_id);
  if (principal.agent?.ownerId !== row.owner_id || !principal.agent?.scopes.includes('tasks:execute')) {
    fail('EXECUTOR_PERMISSION_DENIED', '실행기 연결에 작업 실행 권한이 필요합니다.', 403);
  }
  return { principal, scope: AuthorizationService.resolveScope(principal) };
}
function contained(worker: EffectiveScope, requester: EffectiveScope): boolean {
  return worker.tenantId === requester.tenantId
    && worker.pushdown.collectionIds.every((value) => requester.pushdown.collectionIds.includes(value))
    && worker.pushdown.projectIds.every((value) => requester.pushdown.projectIds.includes('*') || requester.pushdown.projectIds.includes(value))
    && labels.indexOf(worker.pushdown.securityLabelMax) <= labels.indexOf(requester.pushdown.securityLabelMax);
}
function publicExecutor(row: Row): Row {
  let state = 'disabled';
  if (row.enabled) {
    try { workerIdentity(row); state = row.last_seen_at && Date.parse(row.last_seen_at) > Date.now() - 90_000 ? 'ready' : 'offline'; }
    catch { state = 'unavailable'; }
  }
  const connection = getDb().prepare('SELECT name FROM agent_connections WHERE id=? AND tenant_id=?').get(row.connection_id, row.tenant_id);
  return { id: row.id, connection_id: row.connection_id, name: connection?.name || row.profile, profile: row.profile,
    modes: JSON.parse(row.modes_json), enabled: Boolean(row.enabled), revision: row.revision, state, last_seen_at: row.last_seen_at,
    lease_seconds: leaseSeconds, created_at: row.created_at, updated_at: row.updated_at };
}
export function listExecutors(principal: Principal): Row {
  if (config.authMode !== 'local') return { supported: false, executors: [] };
  if (principal.agent && !principal.agent.scopes.includes('tasks:execute')) return { supported: true, executors: [] };
  refreshDelegations(principal.tenantId);
  return { supported: true, executors: (getDb().prepare('SELECT * FROM agent_executors WHERE tenant_id=? AND owner_id=? ORDER BY created_at,id')
    .all(principal.tenantId, ownerId(principal)) as Row[]).map(publicExecutor) };
}
export function saveExecutor(principal: Principal, value: unknown, executorId?: string): Row {
  curator(principal);
  if (principal.agent) fail('HUMAN_SESSION_REQUIRED', '실행기 등록과 권한 변경은 웹 계정에서 진행하세요.', 403);
  const input = record(value, executorId ? ['enabled','revision'] : ['connection_id','profile','modes']);
  return transaction((db) => {
    if (executorId) {
      const row = executor(principal, executorId);
      if (typeof input.enabled !== 'boolean') fail('INVALID_ARGUMENT', '실행기의 활성 상태를 지정하세요.', 400);
      if (input.revision !== row.revision) fail('EXECUTOR_REVISION_CONFLICT', '실행기 설정이 변경되었습니다. 새로고침하세요.');
      if (input.enabled) workerIdentity({ ...row, enabled: 1 });
      db.prepare('UPDATE agent_executors SET enabled=?,revision=?,updated_at=? WHERE id=?')
        .run(input.enabled ? 1 : 0, id('rev'), nowIso(), row.id);
      refreshDelegations(principal.tenantId);
      audit(principal, 'agent.executor.update', row.id, { enabled: input.enabled });
      return publicExecutor(executor(principal, row.id));
    }
    const connectionId = text(input.connection_id, 'connection_id');
    const profile = text(input.profile, 'profile', 80);
    if (!/^[a-z][a-z0-9_-]*$/u.test(profile)) fail('INVALID_ARGUMENT', '프로필은 영문 소문자·숫자·밑줄·하이픈으로 지정하세요.', 400);
    const allowed = input.modes ?? ['analysis'];
    if (!Array.isArray(allowed) || !allowed.length || allowed.length > 2 || allowed.some((mode) => !modes.includes(mode))) fail('INVALID_ARGUMENT', '실행 모드를 확인하세요.', 400);
    const row = { id: id('exec'), tenant_id: principal.tenantId, owner_id: principal.principalId, connection_id: connectionId,
      profile, modes_json: JSON.stringify([...new Set(allowed)].sort()), enabled: 1, revision: id('rev'), last_seen_at: null, created_at: nowIso(), updated_at: nowIso() };
    workerIdentity(row);
    if (db.prepare('SELECT 1 FROM agent_executors WHERE connection_id=?').get(connectionId)) fail('EXECUTOR_EXISTS', '이 연결에 등록된 실행기가 이미 있습니다.');
    db.prepare(`INSERT INTO agent_executors (id,tenant_id,owner_id,connection_id,profile,modes_json,enabled,revision,created_at,updated_at)
      VALUES (?,?,?,?,?,?,1,?,?,?)`).run(row.id,row.tenant_id,row.owner_id,connectionId,profile,row.modes_json,row.revision,row.created_at,row.updated_at);
    audit(principal, 'agent.executor.create', row.id, { connection_id: connectionId, profile, modes: allowed });
    return publicExecutor(row);
  });
}

export function prepareDelegation(principal: Principal, scope: EffectiveScope, args: Row, authority: 'request' | 'connection' = 'request'): { executor: Row; worker: EffectiveScope; args: Row } {
  curator(principal, authority);
  const profile = text(args.target_profile, 'target_profile', 80);
  const candidates = getDb().prepare('SELECT * FROM agent_executors WHERE tenant_id=? AND owner_id=? AND profile=? AND enabled=1')
    .all(scope.tenantId, ownerId(principal), profile) as Row[];
  const selected = args.executor_id ? candidates.find((row) => row.id === args.executor_id) : candidates.length === 1 ? candidates[0] : null;
  if (!selected) fail(candidates.length > 1 && !args.executor_id ? 'EXECUTOR_AMBIGUOUS' : 'AGENT_RUNTIME_UNAVAILABLE',
    candidates.length > 1 && !args.executor_id ? '여러 실행기가 등록돼 있습니다. executor_id를 지정하세요.' : '요청한 프로필에 사용 가능한 실행기가 없습니다.', 409);
  const worker = workerIdentity(selected!).scope;
  if (!contained(worker, scope)) fail('DELEGATION_SCOPE_MISMATCH', '요청자의 자료 범위 안에 있는 실행기 연결을 선택하세요.', 403);
  const mode = args.mode || 'external_action';
  if (args.executor_revision && args.executor_revision !== selected!.revision) fail('EXECUTOR_REVISION_CONFLICT', '실행기 설정이 변경되었습니다. 현재 revision을 확인하세요.');
  if (mode === 'external_action' && (!args.executor_id || !args.executor_revision)) fail('EXECUTOR_BINDING_REQUIRED', '외부 변경은 executor_id와 executor_revision을 지정해야 합니다.', 400);
  if (!modes.includes(mode) || !JSON.parse(selected!.modes_json).includes(mode)) fail('EXECUTOR_MODE_DENIED', '실행기에 허용되지 않은 작업 모드입니다.', 403);
  const seconds = args.timeout_seconds ?? 3600;
  if (!Number.isInteger(seconds) || seconds < 60 || seconds > 86400) fail('INVALID_ARGUMENT', '작업 수명은 60~86400초여야 합니다.', 400);
  text(args.objective, 'objective', 16000);
  if (args.workspace_id || args.project_scope?.length) fail('DELEGATION_SCOPE_UNSUPPORTED', 'workspace_id와 project_scope 대신 연결의 자료 범위와 inputs를 사용하세요.', 400);
  let pack: Row | null = null;
  if (args.context_pack_id) {
    pack = getContextPack(scope, String(args.context_pack_id));
    if (!pack) fail('CONTEXT_PACK_UNAVAILABLE', '근거 묶음이 만료되었거나 현재 권한으로 읽을 수 없습니다.', 403);
  }
  const normalized = JSON.parse(canonical({ ...args, executor_id: selected!.id, executor_revision: selected!.revision,
    mode, timeout_seconds: seconds, ...(pack ? { context_pack: pack } : {}),
    delegation_access: { collection_ids: worker.pushdown.collectionIds, project_ids: worker.pushdown.projectIds, clearance: worker.pushdown.securityLabelMax } }));
  if (!referencedResourcesVisible(scope, normalized) || !referencedResourcesVisible(worker, normalized)) fail('DELEGATION_SCOPE_MISMATCH', '전달할 자료를 요청자와 실행기가 모두 읽을 수 있어야 합니다.', 403);
  return { executor: selected!, worker, args: normalized };
}
export function submitDelegation(principal: Principal, scope: EffectiveScope, args: Row, sessionId: string | null, runId?: string, authority: 'request' | 'connection' = 'request', retryOf?: string): Row {
  return transaction((db) => {
    const prepared = prepareDelegation(principal, scope, args, authority);
    const task = createTask(principal, scope, { tool: 'agent.delegate', args: prepared.args, sessionId, runId,
      requestKey: args.request_key, replayPolicy: 'manual', retryOf });
    if (!db.prepare('SELECT 1 FROM agent_delegations WHERE task_id=?').get(task.task_id)) {
      db.prepare(`INSERT INTO agent_delegations (task_id,executor_id,executor_revision,mode,worker_acl,deadline_at) VALUES (?,?,?,?,?,?)`)
        .run(task.task_id, prepared.executor.id, prepared.executor.revision, prepared.args.mode, prepared.worker.aclFingerprint,
          new Date(Date.now() + prepared.args.timeout_seconds * 1000).toISOString());
      db.prepare("UPDATE tasks SET stage='waiting_for_agent' WHERE id=?").run(task.task_id);
      audit(principal, 'agent.delegation.submit', task.task_id, { executor_id: prepared.executor.id, mode: prepared.args.mode, run_id: runId || null });
    }
    return { ...task, executor_id: prepared.executor.id, mode: prepared.args.mode, stage: task.status === 'queued' ? 'waiting_for_agent' : task.stage };
  });
}
/** A retry only reads the existing receipt, including when its execution approval was already consumed. */
export function existingDelegation(principal: Principal, scope: EffectiveScope, args: Row, sessionId: string | null, runId?: string): Row | null {
  const row = getDb().prepare('SELECT * FROM tasks WHERE tenant_id=? AND principal_id=? AND request_key=?')
    .get(scope.tenantId, principal.principalId, args.request_key) as Row | undefined;
  if (!row) return null;
  const prepared = prepareDelegation(principal, scope, args);
  if (row.tool !== 'agent.delegate' || row.args_json !== JSON.stringify(prepared.args) || row.session_id !== sessionId || row.run_id !== (runId || null)) {
    fail('IDEMPOTENCY_CONFLICT', '같은 요청 키로 다른 작업을 제출할 수 없습니다.');
  }
  const current = getTaskRecord(principal, scope, row.id, sessionId);
  audit(principal, 'agent.delegation.receipt', row.id);
  return { ...taskView(current), executor_id: prepared.executor.id, mode: prepared.args.mode };
}
function liveDelegation(row: Row): { requester: EffectiveScope; worker: EffectiveScope } {
  const saved = JSON.parse(row.principal_snapshot_json);
  if (config.authMode !== 'local' || saved.auth_mode !== config.authMode) fail('TASK_AUTH_CHANGED', '작업의 인증 구성이 변경되었습니다.', 403);
  const old = saved.principal as Principal;
  const principal = old.agent ? agentConnectionPrincipal(row.tenant_id, old.agent.connectionId) : getActiveLocalAccount(row.tenant_id, row.principal_id);
  if (!principal) fail('TASK_AUTH_CHANGED', '작업 요청자의 계정을 사용할 수 없습니다.', 403);
  const requester = AuthorizationService.resolveScope(principal!);
  if (requester.aclFingerprint !== saved.acl_fingerprint) fail('TASK_AUTH_CHANGED', '작업 요청자의 자료 접근 권한이 변경되었습니다.', 403);
  const target = executor(principal!, row.executor_id);
  if (target.revision !== row.executor_revision) fail('EXECUTOR_CONFIG_CHANGED', '작업 제출 후 실행기 설정이 변경되었습니다.');
  const worker = workerIdentity(target).scope;
  if (worker.aclFingerprint !== row.worker_acl || !contained(worker, requester)) fail('TASK_AUTH_CHANGED', '실행기의 자료 접근 권한이 변경되었습니다.', 403);
  const args = JSON.parse(row.args_json);
  if (args.context_pack_id && !getContextPack(requester, args.context_pack_id)
    || !referencedResourcesVisible(requester, args) || !referencedResourcesVisible(worker, args)) fail('TASK_SCOPE_CHANGED', '작업의 자료가 삭제되었거나 접근할 수 없습니다.', 403);
  return { requester, worker };
}
const delegatedSelect = 'SELECT t.*,d.executor_id,d.executor_revision,d.mode,d.worker_acl,d.deadline_at,d.claim_hash,d.lease_expires_at,d.completion_hash FROM tasks t JOIN agent_delegations d ON d.task_id=t.id';
export function refreshDelegations(tenantId: string, taskId?: string): void {
  const rows = getDb().prepare(`${delegatedSelect} WHERE t.tenant_id=? AND t.status IN ('queued','running')${taskId ? ' AND t.id=?' : ''}`)
    .all(tenantId, ...(taskId ? [taskId] : [])) as Row[];
  for (const row of rows) {
    try {
      if (row.deadline_at <= nowIso()) fail('DELEGATION_EXPIRED', '작업 수명이 끝났습니다. 실행 이력을 확인한 뒤 새 작업으로 제출하세요.');
      if (row.status === 'running' && row.lease_expires_at <= nowIso()) fail('DELEGATION_LEASE_EXPIRED', 'Agent 응답이 끊겼습니다. 외부 실행 결과를 확인하기 전에는 재실행하지 않습니다.');
      liveDelegation(row);
    } catch (error) {
      const failure = error as { code?: string; message?: string };
      transaction((db) => {
        const changed = db.prepare("UPDATE tasks SET status='failed',stage='failed',progress=100,result_json=?,updated_at=? WHERE id=? AND status IN ('queued','running')")
          .run(JSON.stringify({ status: 'failed', code: failure.code || 'DELEGATION_UNAVAILABLE', detail: failure.message,
            external_state: row.status === 'running' && row.mode === 'external_action' ? 'unknown' : 'not_confirmed' }), nowIso(), row.id);
        if (changed.changes) appendAudit({ tenantId, principalId: row.principal_id, action: 'agent.delegation.failed', resourceType: 'task', resourceId: row.id,
          correlationId: row.id, decision: 'error', details: { code: failure.code, was_running: row.status === 'running' } });
      });
    }
  }
}
bindDelegationRefresh(refreshDelegations);
export function recoverDelegations(): void {
  for (const row of getDb().prepare("SELECT DISTINCT tenant_id FROM tasks WHERE tool='agent.delegate' AND status IN ('queued','running')").all()) {
    refreshDelegations(String(row.tenant_id));
  }
}

function authenticatedWorker(principal: Principal, executorId: string): Row {
  if (!principal.agent?.scopes.includes('tasks:execute')) fail('WORKER_CREDENTIAL_REQUIRED', '실행기에 등록한 Agent 접근 토큰이 필요합니다.', 403);
  assertAgentActive(principal);
  const row = executor(principal, executorId);
  if (row.connection_id !== principal.agent!.connectionId) fail('RESOURCE_NOT_FOUND', '실행기를 찾을 수 없습니다.', 404);
  return row;
}
function claimHash(input: Row): string {
  if (typeof input.claim_key !== 'string' || !/^[A-Za-z0-9_-]{32,128}$/u.test(input.claim_key)) fail('INVALID_ARGUMENT', 'claim_key에는 매 시도마다 새로 생성한 32~128자 난수를 사용하세요.', 400);
  return sha256(input.claim_key);
}
function claimView(row: Row): Row {
  if (row.status !== 'running') return { task_id: row.id, status: row.status, accepted_result: Boolean(row.completion_hash) };
  const args = JSON.parse(row.args_json);
  return { task_id: row.id, status: row.status, executor_id: row.executor_id, mode: row.mode, objective: args.objective,
    inputs: args.inputs || {}, constraints: args.constraints || {}, expected_outputs: args.expected_outputs || [], context_pack: args.context_pack || null,
    deadline_at: row.deadline_at, lease_expires_at: row.lease_expires_at, heartbeat_seconds: 15,
    knowledge_policy: 'Submit knowledge.propose_change through the evidence verification gate; returning a task result never publishes knowledge.',
    ...(row.mode === 'analysis' ? { execution_policy: 'Read and prepare artifacts only. Do not change external files or services.' } : {}) };
}
export function claimDelegation(principal: Principal, executorId: string, value: unknown): Row {
  const input = record(value, ['claim_key']); const hash = claimHash(input);
  const target = authenticatedWorker(principal, executorId);
  refreshDelegations(principal.tenantId);
  return transaction((db) => {
    workerIdentity(target);
    db.prepare('UPDATE agent_executors SET last_seen_at=? WHERE id=?').run(nowIso(), target.id);
    const previous = db.prepare(`${delegatedSelect} WHERE t.tenant_id=? AND d.executor_id=? AND d.claim_hash=?`).get(principal.tenantId, executorId, hash) as Row | undefined;
    if (previous) return { task: claimView(previous) };
    if (db.prepare(`${delegatedSelect} WHERE d.executor_id=? AND t.status='running'`).get(executorId)) fail('EXECUTOR_BUSY', '실행기에서 진행 중인 작업이 있습니다.');
    const row = db.prepare(`${delegatedSelect} WHERE t.tenant_id=? AND d.executor_id=? AND t.status='queued' ORDER BY t.created_at,t.id LIMIT 1`)
      .get(principal.tenantId, executorId) as Row | undefined;
    if (!row) return { task: null, retry_after_seconds: 5 };
    liveDelegation(row);
    const expires = new Date(Math.min(Date.now() + leaseSeconds * 1000, Date.parse(row.deadline_at))).toISOString();
    db.prepare('UPDATE agent_delegations SET claim_hash=?,lease_expires_at=? WHERE task_id=?').run(hash, expires, row.id);
    db.prepare("UPDATE tasks SET status='running',stage='remote_agent',attempts=attempts+1,execution_token=?,progress=5,updated_at=? WHERE id=?")
      .run(hash, nowIso(), row.id);
    audit(principal, 'agent.delegation.claim', row.id, { executor_id: executorId });
    return { task: claimView({ ...row, status: 'running', claim_hash: hash, lease_expires_at: expires }) };
  });
}
function claimed(principal: Principal, executorId: string, input: Row): Row {
  authenticatedWorker(principal, executorId);
  refreshDelegations(principal.tenantId, text(input.task_id, 'task_id'));
  const row = getDb().prepare(`${delegatedSelect} WHERE t.tenant_id=? AND t.id=? AND d.executor_id=? AND d.claim_hash=?`)
    .get(principal.tenantId, input.task_id, executorId, claimHash(input)) as Row | undefined;
  if (!row) fail('DELEGATION_CLAIM_INVALID', '현재 Agent에 배정된 작업과 claim_key를 확인하세요.', 403);
  return row!;
}
export function heartbeatDelegation(principal: Principal, executorId: string, value: unknown): Row {
  const input = record(value, ['task_id','claim_key','progress']);
  if (input.progress !== undefined && (!Number.isInteger(input.progress) || input.progress < 5 || input.progress > 99)) fail('INVALID_ARGUMENT', '진행률은 5~99 사이의 정수여야 합니다.', 400);
  const row = claimed(principal, executorId, input);
  if (row.status !== 'running') fail('DELEGATION_STOPPED', '작업이 종료되었거나 취소되었습니다. 실행을 멈추세요.');
  return transaction((db) => {
    const expires = new Date(Math.min(Date.now() + leaseSeconds * 1000, Date.parse(row.deadline_at))).toISOString();
    db.prepare('UPDATE agent_delegations SET lease_expires_at=? WHERE task_id=?').run(expires, row.id);
    db.prepare('UPDATE tasks SET progress=MAX(progress,?),updated_at=? WHERE id=?').run(input.progress ?? row.progress, nowIso(), row.id);
    db.prepare('UPDATE agent_executors SET last_seen_at=? WHERE id=?').run(nowIso(), executorId);
    return { task_id: row.id, status: 'running', lease_expires_at: expires };
  });
}
function normalizedResult(value: unknown): Row {
  const input = record(value, ['outcome','summary','artifacts','evidence_ids','receipts']);
  if (!['succeeded','failed'].includes(input.outcome)) fail('INVALID_ARGUMENT', 'Agent 실행 결과를 succeeded 또는 failed로 지정하세요.', 400);
  const summary = text(input.summary, 'summary', 16000);
  const artifacts = input.artifacts ?? [], evidenceIds = input.evidence_ids ?? [], receipts = input.receipts ?? [];
  if (!Array.isArray(artifacts) || artifacts.length > 20 || !Array.isArray(evidenceIds) || evidenceIds.length > 200
    || !Array.isArray(receipts) || receipts.length > 20) fail('INVALID_ARGUMENT', '결과물·근거·실행 영수증 개수를 확인하세요.', 400);
  const result = { outcome: input.outcome, summary, artifacts: artifacts.map((raw: unknown) => {
    const artifact = record(raw, ['name','media_type','content']);
    if (!['text/plain','text/markdown','application/json'].includes(artifact.media_type)) fail('INVALID_ARGUMENT', '텍스트·Markdown·JSON 결과물만 지원합니다.', 400);
    text(artifact.content, 'content', 500000);
    const content = artifact.content as string;
    if (artifact.media_type === 'application/json') { try { JSON.parse(content); } catch { fail('INVALID_ARGUMENT', 'JSON 결과물이 올바르지 않습니다.', 400); } }
    return { name: text(artifact.name, 'name', 200), media_type: artifact.media_type, content };
  }), evidence_ids: [...new Set(evidenceIds.map((value: unknown) => text(value, 'evidence_id')))],
  receipts: receipts.map((raw: unknown) => { const row = record(raw, ['system','operation','reference']);
    return { system: text(row.system, 'system'), operation: text(row.operation, 'operation', 500), reference: text(row.reference, 'reference', 2000) }; }) };
  if (JSON.stringify(result).length > 1_000_000) fail('TASK_RESULT_TOO_LARGE', '결과 크기는 1MB 이하여야 합니다.', 413);
  return result;
}
export function completeDelegation(principal: Principal, executorId: string, value: unknown): Row {
  const input = record(value, ['task_id','claim_key','result']);
  const output = normalizedResult(input.result), hash = sha256(canonical(output));
  const row = claimed(principal, executorId, input);
  if (row.completion_hash) {
    if (row.completion_hash !== hash) fail('IDEMPOTENCY_CONFLICT', '이미 제출한 작업 결과와 내용이 다릅니다.');
    return { task_id: row.id, status: row.status, accepted_result: true };
  }
  if (row.status !== 'running') fail('DELEGATION_STOPPED', '작업이 종료되었거나 취소되어 결과를 받을 수 없습니다.');
  return transaction((db) => {
    const live = liveDelegation(row);
    if (!referencedResourcesVisible(live.requester, output) || !referencedResourcesVisible(live.worker, output)) fail('TASK_RESULT_SCOPE_CHANGED', '결과의 근거를 현재 권한으로 읽을 수 없습니다.', 403);
    const args = JSON.parse(row.args_json);
    const evidence = output.evidence_ids.map((evidenceId: string) => db.prepare(`SELECT e.id AS evidence_id,e.document_id,f.content AS quote,
      'pkp://document/' || e.document_id AS resource_uri FROM evidence e JOIN fragments f ON f.id=e.fragment_id AND f.tenant_id=e.tenant_id WHERE e.tenant_id=? AND e.id=?`).get(principal.tenantId, evidenceId));
    const stored = sanitizeToolCallResult(principal.tenantId, { status: output.outcome, summary: output.summary, data: {
      kind: 'remote_agent_result', verification: 'agent_reported', executor_id: executorId, artifacts: output.artifacts, receipts: output.receipts,
      evidence_ids: output.evidence_ids }, evidence, delegation_access: args.delegation_access,
      source_inputs: args.inputs || {}, source_context: args.context_pack || null,
      ...(args.workflow_provenance ? { source_workflow: args.workflow_provenance } : {}),
      warnings: ['원격 Agent가 보고한 결과입니다. 지식 반영은 별도의 근거 검증을 통과해야 합니다.'] });
    if (JSON.stringify(stored).length > 4_000_000) fail('TASK_RESULT_TOO_LARGE', '근거와 결과물의 저장 크기가 한도를 초과했습니다. 범위를 줄여 제출하세요.', 413);
    db.prepare('UPDATE tasks SET status=?,stage=?,progress=100,result_json=?,updated_at=? WHERE id=?')
      .run(output.outcome, output.outcome === 'succeeded' ? 'completed' : 'failed', JSON.stringify(stored), nowIso(), row.id);
    db.prepare('UPDATE agent_delegations SET completion_hash=?,completed_at=? WHERE task_id=?').run(hash, nowIso(), row.id);
    audit(principal, 'agent.delegation.complete', row.id, { executor_id: executorId, outcome: output.outcome, result_hash: hash, verification: 'agent_reported' });
    return { task_id: row.id, status: output.outcome, accepted_result: true };
  });
}

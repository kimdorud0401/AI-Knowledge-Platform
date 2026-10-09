import type { EffectiveScope, Principal } from '../shared/types.js';
import { AgentAuthError, agentConnectionPrincipal, assertAgentActive } from './agent-auth.js';
import { prepareDelegation, submitDelegation } from './agent-delegation.js';
import { createApproval, getApproval, markApprovalExecuted } from './approvals.js';
import { appendAudit } from './audit.js';
import { AuthorizationService } from './authz.js';
import { config } from './config.js';
import { getDb, transaction } from './db.js';
import { nowIso, sha256 } from './id.js';
import { getActiveLocalAccount } from './local-auth.js';
import { quotaService } from './quota.js';
import { referencedResourcesVisible, taskResult, getTaskRecord } from './task-runtime.js';
import { workflowStaticReferences } from './workflow-bindings.js';
import { TaskRuntimeError } from './task-control.js';
import { canExecuteWorkflow, workflowOwnerId } from './workflow-access.js';
import { workflowItemBinding, workflowTemplateSteps } from './workflow-map.js';
import { WORKFLOW_RETRY_ERRORS, WorkflowRemoteStepFailure, workflowRetryPolicy } from './workflow-retry.js';
import type { JsonRecord, WorkflowContext } from './workflows.js';
import { isCoreWorkflowStep, pinWorkflowTools } from './workflow-runtime.js';
import { assertWorkflowRoles, resolveWorkflowRoles, workflowRoleApprovalBinding, assertWorkflowRoleApproval } from './workflow-roles.js';

type Row = Record<string, any>;
const canonical = (value: any): string => Array.isArray(value) ? `[${value.map(canonical).join(',')}]`
  : value && typeof value === 'object' ? `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}` : JSON.stringify(value);
const fail = (code: string, message: string, status = 409): never => { throw new TaskRuntimeError(code, message, status); };
export const isRemoteWorkflowStep = (step: JsonRecord): boolean => step.type === 'agent' && step.runtime === 'remote'
  || step.type === 'tool' && step.tool === 'agent.delegate';
export const isDurableWorkflow = (definition: JsonRecord): boolean => definition.runtime === 'durable'
  || (definition.steps as JsonRecord[]).some(step => step.type === 'map' || isRemoteWorkflowStep(step) || isCoreWorkflowStep(step));
export const workflowSnapshot = (row: Row): Row => JSON.parse(row.execution_snapshot_json || '{}');

function localIdentity(tenantId: string, ownerId: string, connectionId?: string): { principal: Principal; scope: EffectiveScope } {
  if (config.authMode !== 'local') fail('WORKFLOW_LOCAL_ACCOUNT_REQUIRED', '원격 Workflow는 로컬 계정 또는 해당 계정의 Agent 연결로 시작하세요.', 403);
  let principal: Principal | null;
  try { principal = connectionId ? agentConnectionPrincipal(tenantId, connectionId) : getActiveLocalAccount(tenantId, ownerId); }
  catch (error) {
    if (error instanceof AgentAuthError) fail('WORKFLOW_AUTH_CHANGED', '실행을 시작한 Agent 연결이 회수되었거나 만료되었습니다.', 403);
    throw error;
  }
  if (!principal) fail('WORKFLOW_AUTH_CHANGED', 'Workflow 실행 계정을 사용할 수 없습니다.', 403);
  if (workflowOwnerId(principal!) !== ownerId || !canExecuteWorkflow(principal!)) {
    fail('WORKFLOW_PERMISSION_DENIED', '현재 계정의 지식 관리 권한과 Agent 연결의 업무 흐름 실행 권한을 확인하세요.', 403);
  }
  return { principal: principal!, scope: AuthorizationService.resolveScope(principal!) };
}

/** Public Agent orchestration never acquires the server's local file/credential/adapter authority. */
export function assertAgentWorkflowDefinition(definition: JsonRecord): void {
  if (!isDurableWorkflow(definition) || workflowTemplateSteps(definition.steps as Row[]).some(step =>
    !(isRemoteWorkflowStep(step) || isCoreWorkflowStep(step) || ['manual','approval','wait','condition','map'].includes(String(step.type)))
    || step.compensation != null && step.compensation !== 'manual')) {
    fail('WORKFLOW_AGENT_RUNTIME_UNSUPPORTED', 'Agent 실행은 원격 실행기·내장 도구·반복·조건·대기·사용자 입력 단계로 구성하세요. 로컬 실행기와 자동 보상 단계는 지원하지 않습니다.', 400);
  }
}

export function createWorkflowSnapshot(context: WorkflowContext, definition: JsonRecord): Row {
  const managed = isDurableWorkflow(definition);
  const agent = context.principal?.agent, ownerId = agent?.ownerId || context.principalId;
  if (agent || context.remoteOnly) assertAgentWorkflowDefinition(definition);
  if (agent) {
    assertAgentActive(context.principal!);
    if (workflowTemplateSteps(definition.steps as Row[]).some(isRemoteWorkflowStep) && !agent.scopes.includes('tasks:execute')) {
      fail('AGENT_SCOPE_DENIED', '원격 실행기 단계에는 연결의 작업 실행 권한도 필요합니다.', 403);
    }
  }
  const identity = managed ? localIdentity(context.tenantId, ownerId, agent?.connectionId) : null;
  return { definition, principal_id: ownerId, requester_id: context.principalId, connection_id: agent?.connectionId || null,
    auth_mode: config.authMode, managed_remote: managed,
    ...(identity ? { acl_fingerprint: identity.scope.aclFingerprint, resolved_roles:resolveWorkflowRoles(context.tenantId,ownerId,definition),
      core_tools: pinWorkflowTools(identity.principal, workflowTemplateSteps(definition.steps as Row[])) } : {}) };
}

/** The requester and every concrete input/result reference are checked on each read. */
export function assertWorkflowReadable(context: WorkflowContext, row: Row): void {
  const snapshot = workflowSnapshot(row);
  if (!snapshot.principal_id) return; // Legacy records have no reliable owner snapshot.
  const principal = context.principal || (config.authMode === 'local' ? getActiveLocalAccount(context.tenantId, context.principalId) : null);
  const ownerId = principal?.agent?.ownerId || context.principalId;
  if (ownerId !== snapshot.principal_id || principal?.agent && !principal.agent.scopes.some(scope => ['tasks:execute','workflows:execute'].includes(scope))) {
    fail('RESOURCE_NOT_FOUND', 'Workflow 실행을 찾을 수 없습니다.', 404);
  }
  if (snapshot.managed_remote) {
    if (!principal || config.authMode !== snapshot.auth_mode) fail('RESOURCE_NOT_FOUND', 'Workflow 실행을 읽을 수 없습니다.', 404);
    const scope = AuthorizationService.resolveScope(principal!);
    if (!referencedResourcesVisible(scope, workflowStaticReferences(snapshot.definition))) fail('RESOURCE_NOT_FOUND', 'Workflow 정의의 자료에 접근할 수 없습니다.', 404);
    for (const field of ['inputs_json', 'outputs_json', 'step_state_json', 'evidence_refs_json', 'recovery_json']) {
      if (!referencedResourcesVisible(scope, JSON.parse(row[field] || '{}'))) fail('RESOURCE_NOT_FOUND', 'Workflow 실행 근거에 접근할 수 없습니다.', 404);
    }
  }
}

/** A human owner can stop their Agent's run. A connection can manage only the run it initiated. */
export function assertWorkflowManageable(context: WorkflowContext, row: Row): void {
  assertWorkflowReadable(context, row);
  if (context.principal?.agent && (!context.principal.agent.scopes.includes('workflows:execute')
    || workflowSnapshot(row).connection_id !== context.principal.agent.connectionId)) {
    fail('WORKFLOW_PERMISSION_DENIED', '이 연결에서 시작한 업무 흐름만 재개하거나 취소할 수 있습니다.', 403);
  }
}

export function remoteWorkflowIdentity(context: WorkflowContext, row: Row): { principal: Principal; scope: EffectiveScope } {
  assertWorkflowReadable(context, row);
  const snapshot = workflowSnapshot(row), identity = localIdentity(context.tenantId, snapshot.principal_id, snapshot.connection_id);
  if (snapshot.auth_mode !== config.authMode
    || snapshot.acl_fingerprint !== identity.scope.aclFingerprint) fail('WORKFLOW_AUTH_CHANGED', '자료 접근 권한이 변경되어 Workflow를 중단했습니다.', 403);
  assertWorkflowRoles(context.tenantId,snapshot);
  assertWorkflowReadable({ ...context, principalId: identity.principal.principalId, principal: identity.principal }, row);
  return identity;
}

export function remoteWorkflowDefinitionErrors(steps: JsonRecord[]): string[] {
  const errors: string[] = [];
  for (const step of steps) {
    if (!isRemoteWorkflowStep(step)) continue;
    if (step.type === 'agent' && !(typeof (step.profile || step.agent) === 'string' && (step.profile || step.agent))) {
      errors.push(`/steps/${String(step.id)}/profile is required for a remote agent step`);
    }
    const args = step.type === 'tool' ? step.inputs as Row : step;
    if (typeof args.objective !== 'string' || !args.objective.trim()) errors.push(`/steps/${String(step.id)}/objective is required`);
    if (!['analysis', 'external_action'].includes(String(args.mode))) errors.push(`/steps/${String(step.id)}/mode must explicitly select analysis or external_action`);
    if (args.mode === 'external_action' && (!args.executor_id || !args.executor_revision)) errors.push(`/steps/${String(step.id)} external actions require executor_id and executor_revision`);
    if (step.file || step.artifact || step.credential_refs || step.credentials) errors.push(`/steps/${String(step.id)} remote steps cannot also execute local mutations or redeem credentials`);
  }
  return errors;
}

function remoteRequestKey(runId: string, stepId: string, attempt = 1): string {
  return `workflow:${sha256(`${runId}:${stepId}${attempt > 1 ? `:${attempt}` : ''}`)}`;
}

function delegationArguments(step: Row, runId: string): Row {
  const source = step.type === 'tool' ? step.inputs : step;
  for (const key of ['inputs', 'constraints']) {
    if (source[key] !== undefined && (!source[key] || typeof source[key] !== 'object' || Array.isArray(source[key]))) {
      fail('WORKFLOW_INPUT_INVALID', `${key}는 JSON 객체여야 합니다.`, 400);
    }
  }
  if (source.expected_outputs !== undefined && (!Array.isArray(source.expected_outputs) || source.expected_outputs.length > 20
    || source.expected_outputs.some((value: unknown) => typeof value !== 'string' || value.length > 1000))) {
    fail('WORKFLOW_INPUT_INVALID', 'expected_outputs는 20개 이하의 결과 설명이어야 합니다.', 400);
  }
  const args: Row = { target_profile: step.type === 'tool' ? source.target_profile : source.profile || source.agent,
    objective: source.objective, mode: source.mode, request_key: remoteRequestKey(runId, String(step.id)) };
  for (const key of ['executor_id', 'executor_revision', 'inputs', 'constraints', 'expected_outputs', 'context_pack_id', 'timeout_seconds']) {
    if (source[key] !== undefined) args[key] = source[key];
  }
  return args;
}

function boundRemoteTask(principal: Principal, scope: EffectiveScope, row: Row, state: Row): Row {
  const task = getTaskRecord(principal, scope, String(state.task_id), null), attempt = Number(state.attempt ?? 1);
  if (!Number.isInteger(attempt) || attempt < 1 || attempt > 10 || task.run_id !== row.id || task.tool !== 'agent.delegate'
    || task.request_key !== remoteRequestKey(row.id, String(state.step_id), attempt)
    || JSON.parse(task.args_json).mode !== state.mode) fail('WORKFLOW_TASK_BINDING_INVALID', 'Workflow 단계와 원격 작업이 일치하지 않습니다.');
  return task;
}

function remoteFailureCode(task: Row, result: Row | null): string {
  if (task.status === 'cancelled') return 'TASK_CANCELLED';
  if (task.status === 'failed' && result?.status === 'failed' && result.data?.kind === 'remote_agent_result') return 'AGENT_REPORTED_FAILURE';
  return typeof result?.code === 'string' ? result.code : 'TASK_FAILED';
}

/** Even an expired task must not hide a simultaneous ACL, source, or executor change. */
function currentAnalysisArguments(principal: Principal, scope: EffectiveScope, task: Row): Row {
  const args = JSON.parse(task.args_json), binding = getDb().prepare('SELECT * FROM agent_delegations WHERE task_id=?').get(task.id) as Row | undefined;
  if (args.mode !== 'analysis' || !binding || binding.mode !== 'analysis') fail('WORKFLOW_RETRY_UNSAFE', '자동 재시도는 조사·분석 작업에만 적용됩니다.');
  const prepared = prepareDelegation(principal, scope, args, 'connection');
  if (prepared.executor.id !== binding!.executor_id || prepared.executor.revision !== binding!.executor_revision
    || prepared.worker.aclFingerprint !== binding!.worker_acl || canonical(prepared.args) !== canonical(args)) {
    fail('WORKFLOW_RETRY_BINDING_CHANGED', '원래 실행기의 권한 또는 작업 입력이 변경되어 재시도할 수 없습니다.', 403);
  }
  return prepared.args;
}

/** Read-only preflight; enqueue rechecks it inside its transaction before charging quota. */
export function prepareRemoteWorkflowRetry(context: WorkflowContext, row: Row, step: Row, state: Row): { args: Row; taskId: string } {
  const { principal, scope } = remoteWorkflowIdentity(context, row), task = boundRemoteTask(principal, scope, row, state);
  const result = taskResult(principal, scope, task.id, null).result, policy = workflowRetryPolicy(step);
  const attempt = Number(state.attempt ?? 1), next = Number(state.next_attempt), code = remoteFailureCode(task, result);
  if (task.status !== 'failed' || next !== attempt + 1 || next > policy.max_attempts || next > 10
    || !WORKFLOW_RETRY_ERRORS.includes(code as typeof WORKFLOW_RETRY_ERRORS[number]) || !policy.retryable_errors.includes(code)
    || step.approval_policy != null) fail('WORKFLOW_RETRY_STATE_INVALID', '재시도 정책과 저장된 실패 이력이 일치하지 않습니다.');
  const args = currentAnalysisArguments(principal, scope, task);
  return { args: { ...args, request_key: remoteRequestKey(row.id, String(step.id), next) }, taskId: task.id };
}

/** Preserve access provenance even when an expression selects only plain text from a prior result. */
function workflowProvenance(row: Row): Row[] {
  const references = new Map<string, Row>();
  const keys = new Set(['id', 'document_id', 'documentId', 'document_ids', 'documentIds', 'evidence_id', 'evidenceId',
    'evidence_ids', 'evidenceIds', 'evidence_ids_json', 'subject_id', 'source_id', 'target_id', 'entity_id',
    'resource_uri', 'verification_json', 'delegation_access']);
  let count = 0;
  const visit = (value: unknown, depth = 0): void => {
    if (depth > 40 || ++count > 100_000) fail('WORKFLOW_PROVENANCE_TOO_COMPLEX', 'Workflow의 입력·결과 범위를 줄여 다시 제출하세요.', 400);
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value)) { value.forEach((child) => visit(child, depth + 1)); return; }
    const reference = Object.fromEntries(Object.entries(value).filter(([key]) => keys.has(key)));
    if (Object.keys(reference).length) references.set(canonical(reference), reference);
    Object.values(value).forEach((child) => visit(child, depth + 1));
  };
  visit(JSON.parse(row.inputs_json)); visit(JSON.parse(row.outputs_json)); visit(JSON.parse(row.evidence_refs_json));
  return [...references.values()];
}

function persistRemoteWaiting(context: WorkflowContext, runId: string, step: Row, state: Row, states: JsonRecord[], outputs: JsonRecord): void {
  const waiting = states.map((candidate) => candidate.step_id === step.id ? state : candidate);
  const nextOutputs = workflowItemBinding(step) ? outputs : { ...outputs, [String(step.id)]: state.output };
  getDb().prepare(`UPDATE workflow_runs SET step_state_json=?,outputs_json=?,current_step_id=?,updated_at=? WHERE tenant_id=? AND id=? AND status='running'`)
    .run(JSON.stringify(waiting), JSON.stringify(nextOutputs), step.id, nowIso(), context.tenantId, runId);
  appendAudit({ tenantId: context.tenantId, principalId: context.principalId, correlationId: context.correlationId,
    action: 'workflow.remote.wait', resourceType: 'workflow_run', resourceId: runId,
    details: { step_id: step.id, status: state.status, task_id: state.task_id || null, approval_id: state.approval_id || null, attempt: state.attempt } });
}

/** Queue creation/approval consumption and the waiting cursor commit together. No network or adapter runs here. */
export function startRemoteWorkflowStep(context: WorkflowContext, row: Row, step: Row, states: JsonRecord[], outputs: JsonRecord,
  approved?: { args: Row; approvalId: string }): void {
  transaction(() => {
    row = getDb().prepare('SELECT * FROM workflow_runs WHERE tenant_id=? AND id=?').get(context.tenantId, row.id) as Row;
    const savedState = (JSON.parse(row.step_state_json) as Row[]).find((state) => state.step_id === step.id);
    if (row.status !== 'running' || savedState?.status !== (approved ? 'approval_required' : 'running')
      || approved && savedState?.approval_id !== approved.approvalId) fail('WORKFLOW_RUN_STATE_INVALID', 'Workflow 단계 상태가 변경되었습니다.');
    const { principal, scope } = remoteWorkflowIdentity(context, row);
    const maxConcurrency = Number(workflowSnapshot(row).definition.max_concurrency ?? 1);
    if (approved && (JSON.parse(row.step_state_json) as Row[]).filter((state) => ['waiting_agent','waiting_tool'].includes(state.status)).length >= maxConcurrency) return;
    const retry = savedState?.next_attempt ? prepareRemoteWorkflowRetry(context, row, step, savedState) : null;
    const attempt = Number(savedState?.next_attempt ?? savedState?.attempt ?? 1);
    const prepared = prepareDelegation(principal, scope, approved?.args || retry?.args || {
      ...delegationArguments(step, row.id), workflow_provenance: workflowProvenance(row),
    }, 'connection');
    const args = prepared.args;
    const started = states.find((state) => state.step_id === step.id)?.started_at || nowIso();
    const argsHash = sha256(canonical(args));
    if (approved) {
      const approval = getApproval(context.tenantId, approved.approvalId, context.correlationId);
      if (!approval || approval.status !== 'approved' || approval.request_type !== 'manual' || approval.requested_by !== principal.principalId
        || approval.action.kind !== 'workflow_agent_delegation' || approval.action.run_id !== row.id || approval.action.step_id !== step.id
        || approval.action.arguments_hash !== argsHash) fail('WORKFLOW_APPROVAL_INVALID', '이 단계의 입력과 실행기에 승인된 요청이 필요합니다.');
      if (approval!.action.workflow_role) {
        const decider = getActiveLocalAccount(context.tenantId,String(approval!.decided_by));
        if (!decider) fail('WORKFLOW_APPROVER_REQUIRED','승인 담당자 계정을 사용할 수 없습니다.',403);
        assertWorkflowRoleApproval(approval!,decider!);
      }
    } else if (args.mode === 'external_action' || step.approval_policy != null) {
      const approval = createApproval({ tenantId: context.tenantId, requestedBy: principal, requestType: 'manual', riskLevel: 'R3',
        summary: `원격 Agent 실행: ${args.objective}`, correlationId: context.correlationId,
        action: { kind: 'workflow_agent_delegation', run_id: row.id, step_id: step.id, arguments_hash: argsHash,
          executor_id: args.executor_id, executor_revision: args.executor_revision, workflow_role:workflowRoleApprovalBinding(row,step) },
        preview: args, diff: { mode: args.mode, objective: args.objective, inputs: args.inputs || {} } });
      persistRemoteWaiting(context, row.id, step, { step_id: step.id, status: 'approval_required', started_at: started, attempt,
        approval_id: approval.id, pending_remote: args, output: { status: 'approval_required', approval_id: approval.id, mode: args.mode } }, states, outputs);
      return;
    }
    if (!getDb().prepare('SELECT 1 FROM tasks WHERE tenant_id=? AND principal_id=? AND request_key=?')
      .get(context.tenantId, principal.principalId, args.request_key)) {
      quotaService.checkAndIncrement({ tenantId: context.tenantId, principalId: principal.principalId, tool: 'agent.delegate' });
    }
    const task = submitDelegation(principal, scope, args, null, row.id, 'connection', retry?.taskId);
    if (approved) markApprovalExecuted(context.tenantId, approved.approvalId, principal.principalId, context.correlationId);
    persistRemoteWaiting(context, row.id, step, { step_id: step.id, status: 'waiting_agent', started_at: started,
      attempt, attempt_started_at: nowIso(), attempt_history: savedState?.attempt_history || [],
      task_id: task.task_id, mode: args.mode, ...(approved ? { approval_id: approved.approvalId } : {}),
      output: { status: 'waiting_agent', task_id: task.task_id, mode: args.mode } }, states, outputs);
  });
}

export function remoteWorkflowStepResult(context: WorkflowContext, row: Row, state: Row): JsonRecord | null {
  const { principal, scope } = remoteWorkflowIdentity(context, row);
  const task = boundRemoteTask(principal, scope, row, state);
  if (['queued', 'running'].includes(task.status)) return null;
  const result = taskResult(principal, scope, task.id, null).result;
  if (task.status !== 'succeeded') {
    const code = remoteFailureCode(task, result);
    if (state.mode === 'analysis' && WORKFLOW_RETRY_ERRORS.includes(code as typeof WORKFLOW_RETRY_ERRORS[number])) currentAnalysisArguments(principal, scope, task);
    throw new WorkflowRemoteStepFailure(task.id, code, result || {});
  }
  if (!result || result.status !== 'succeeded' || result.data?.kind !== 'remote_agent_result') fail('WORKFLOW_RESULT_INVALID', '검증 가능한 원격 실행 결과가 없습니다.');
  return { ...result, task_id: task.id, status: 'completed' };
}

/** Internal stop uses the saved run/owner binding, even after that owner's grants have been revoked. */
export function stopRemoteWorkflowTasks(row: Row, reason: string, stepIds?: Set<string>): void {
  const snapshot = workflowSnapshot(row);
  const tasks = getDb().prepare("SELECT id FROM tasks WHERE tenant_id=? AND principal_id=? AND run_id=? AND tool='agent.delegate' AND status IN ('queued','running')")
    .all(row.tenant_id, snapshot.requester_id || snapshot.principal_id, row.id) as { id: string }[];
  for (const task of tasks) {
    if (stepIds && !(JSON.parse(row.step_state_json) as Row[]).some(state => state.task_id === task.id && stepIds.has(state.step_id))) continue;
    getDb().prepare("UPDATE tasks SET status='cancelled',stage='cancelled',result_json=?,updated_at=? WHERE id=?")
      .run(JSON.stringify({ code: 'WORKFLOW_STOPPED', detail: reason }), nowIso(), task.id);
    appendAudit({ tenantId: row.tenant_id, principalId: snapshot.requester_id || snapshot.principal_id, action: 'task.cancel', resourceType: 'task', resourceId: task.id,
      correlationId: row.id, details: { workflow_run_id: row.id, reason } });
  }
}

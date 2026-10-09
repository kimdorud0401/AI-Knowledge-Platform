import { appendAudit } from './audit.js';
import { transaction } from './db.js';
import { id, nowIso, sha256 } from './id.js';
import { getActiveLocalAccount } from './local-auth.js';
import { sanitizeExecutionOutput } from './secrets.js';
import { TaskRuntimeError } from './task-control.js';
import { assertWorkflowDeadline } from './workflow-controls.js';
import { workflowExecutionSteps, workflowItemBinding } from './workflow-map.js';
import { assertWorkflowManageable, isDurableWorkflow, isRemoteWorkflowStep, remoteWorkflowIdentity, remoteWorkflowStepResult, workflowSnapshot } from './workflow-remote.js';
import { WorkflowRemoteStepFailure } from './workflow-retry.js';
import { cancelWorkflowRun, type JsonRecord, type WorkflowContext } from './workflows.js';

type Row = Record<string, any>;
const record = (value: unknown): value is Row => !!value && typeof value === 'object' && !Array.isArray(value);
const fail = (code: string, detail: string, status = 409): never => { throw new TaskRuntimeError(code, detail, status); };
export const workflowFailurePolicy = (definition: JsonRecord, step: JsonRecord): string => String(step.on_failure ?? definition.on_failure ?? 'fail');
const analysisStep = (step: JsonRecord): boolean => isRemoteWorkflowStep(step)
  && (step.type === 'tool' ? (record(step.inputs) ? step.inputs : record(step.arguments) ? step.arguments : {}).mode : step.mode) === 'analysis';

/** A policy never authorizes swallowing a permission failure or an uncertain effect. */
export function workflowFailureDefinitionErrors(definition: JsonRecord, steps: JsonRecord[]): string[] {
  const errors: string[] = [];
  if (definition.on_failure !== undefined && !['fail','escalate'].includes(String(definition.on_failure))) errors.push('/on_failure must be fail or escalate');
  if ((definition.on_failure !== undefined || steps.some(step => step.on_failure !== undefined)) && !isDurableWorkflow({ ...definition, steps })) errors.push('/on_failure requires the durable runtime');
  for (const step of steps) {
    if (step.on_failure === undefined) continue;
    if (!['fail','continue','escalate'].includes(String(step.on_failure))) errors.push(`/steps/${step.id}/on_failure must be fail, continue or escalate`);
    else if (step.on_failure !== 'fail' && !analysisStep(step)) errors.push(`/steps/${step.id}/on_failure ${step.on_failure} requires an analysis-only remote step`);
  }
  return errors;
}

/** Re-read the terminal task and its current executor/ACL binding before accepting its failure. */
export function assertWorkflowFailureCurrent(context: WorkflowContext, row: Row, state: Row): void {
  try { remoteWorkflowStepResult(context, row, state); }
  catch (error) {
    if (error instanceof WorkflowRemoteStepFailure && error.safeAnalysisFailure && state.mode === 'analysis'
      && error.taskId === state.task_id && error.failureCode === state.failure_code) return;
    throw error;
  }
  fail('WORKFLOW_FAILURE_CHANGED', '실패한 작업의 상태가 바뀌었습니다. 실행 기록을 새로 확인하세요.');
}

export function recordWorkflowFailure(context: WorkflowContext, row: JsonRecord, step: JsonRecord, states: JsonRecord[], outputs: JsonRecord, error: unknown): boolean {
  const state = states.find(candidate => candidate.step_id === step.id);
  if (!(error instanceof WorkflowRemoteStepFailure) || !error.safeAnalysisFailure || !analysisStep(step)
    || state?.status !== 'waiting_agent' || state.mode !== 'analysis' || state.task_id !== error.taskId) return false;
  const policy = workflowFailurePolicy(workflowSnapshot(row).definition, step);
  if (policy === 'fail') return false;
  const at = nowIso(), failureId = id('wff'), message = sanitizeExecutionOutput(context.tenantId, error.message);
  // Include the actual terminal report so source revocation also protects run reads and exports.
  const output = sanitizeExecutionOutput(context.tenantId, { status: 'failed', task_id: error.taskId, code: error.failureCode,
    error: message, attempt: Number(state.attempt ?? 1), report: error.result });
  const next = { ...state, status: policy === 'continue' ? 'failed' : 'waiting_resolution', failure_id: failureId,
    failure_handling: policy, failure_tolerated: policy === 'continue', failure_code: error.failureCode, error: message,
    failed_at: at, ...(policy === 'continue' ? { completed_at: at } : {}), output };
  const nextOutputs = !workflowItemBinding(step) ? { ...outputs, [String(step.id)]: output } : outputs;
  transaction(db => {
    db.prepare('UPDATE workflow_runs SET step_state_json=?,outputs_json=?,updated_at=? WHERE tenant_id=? AND id=?')
      .run(JSON.stringify(states.map(saved => saved.step_id === step.id ? next : saved)), JSON.stringify(nextOutputs), at, context.tenantId, String(row.id));
    appendAudit({ ...context, action: policy === 'continue' ? 'workflow.failure.continue' : 'workflow.failure.escalate', resourceType: 'workflow_run', resourceId: String(row.id),
      details: { step_id: step.id, task_id: state.task_id, failure_id: failureId, failure_code: error.failureCode, attempt: state.attempt ?? 1 } });
  });
  Object.assign(state, next); Object.assign(outputs, nextOutputs);
  return true;
}

/** A web owner may continue without the failed analysis result, or stop the whole run. */
export function submitWorkflowFailureDecision(context: WorkflowContext, runId: string, stepId: string, input: unknown): Row {
  if (!record(input) || Object.keys(input).some(key => !['request_key','failure_id','action','reason'].includes(key))
    || typeof input.request_key !== 'string' || !/^[\w.:-]{8,128}$/u.test(input.request_key)
    || typeof input.failure_id !== 'string' || input.failure_id.length > 128 || !['continue','stop'].includes(input.action)
    || typeof input.reason !== 'string' || !input.reason.trim() || input.reason.length > 2000) {
    fail('INVALID_ARGUMENT', '실패 식별자, 요청 키, 계속 진행·중단 선택과 2,000자 이하의 판단 사유가 필요합니다.', 400);
  }
  const body = input as Row;
  return transaction(db => {
    if (context.principal?.agent || context.principalId.startsWith('agent:')) fail('HUMAN_SESSION_REQUIRED', '실패 후 진행 판단은 실행 소유자의 웹 계정에서 제출하세요.', 403);
    const principal = getActiveLocalAccount(context.tenantId, context.principalId);
    if (!principal) fail('HUMAN_SESSION_REQUIRED', '활성 상태의 웹 계정으로 로그인하세요.', 403);
    const current = { ...context, principal: principal! };
    const row = db.prepare('SELECT * FROM workflow_runs WHERE tenant_id=? AND id=?').get(context.tenantId, runId) as Row | undefined;
    if (!row || !workflowSnapshot(row).managed_remote) fail('RESOURCE_NOT_FOUND', 'Workflow 실행을 찾을 수 없습니다.', 404);
    assertWorkflowManageable(current, row!);
    const states: Row[] = JSON.parse(row!.step_state_json), state = states.find(item => item.step_id === stepId);
    const step = workflowExecutionSteps(workflowSnapshot(row!).definition, states).find(item => item.id === stepId);
    if (!state || !step || !analysisStep(step)) fail('RESOURCE_NOT_FOUND', '실패한 분석 단계를 찾을 수 없습니다.', 404);
    const reason = sanitizeExecutionOutput(context.tenantId, body.reason.trim());
    const hash = sha256(JSON.stringify([body.failure_id, body.action, reason, principal!.principalId]));
    const existing = db.prepare('SELECT * FROM workflow_failure_decisions WHERE tenant_id=? AND run_id=? AND step_id=? AND request_key=?')
      .get(context.tenantId, runId, stepId, body.request_key) as Row | undefined;
    if (existing) {
      if (existing.request_hash !== hash) fail('IDEMPOTENCY_CONFLICT', '같은 요청 키로 다른 판단을 제출할 수 없습니다.');
      return JSON.parse(existing.receipt_json);
    }
    assertWorkflowDeadline(row!);
    remoteWorkflowIdentity(current, row!);
    if (row!.status !== 'running' || state!.status !== 'waiting_resolution' || state!.failure_id !== body.failure_id) fail('WORKFLOW_FAILURE_NOT_PENDING', '이 실패는 현재 판단을 기다리고 있지 않습니다. 최신 실행 상태를 확인하세요.');
    assertWorkflowFailureCurrent(current, row!, state!);
    const at = nowIso(), receipt = { decision_id: id('wfd'), run_id: runId, step_id: stepId, failure_id: body.failure_id,
      action: body.action, reason, decided_by: principal!.principalId, decided_at: at };
    Object.assign(state!, { failure_decision: receipt, status: body.action === 'continue' ? 'failed' : 'waiting_resolution',
      failure_tolerated: body.action === 'continue', ...(body.action === 'continue' ? { completed_at: at } : {}) });
    db.prepare('UPDATE workflow_runs SET step_state_json=?,updated_at=? WHERE tenant_id=? AND id=?').run(JSON.stringify(states), at, context.tenantId, runId);
    db.prepare(`INSERT INTO workflow_failure_decisions (id,tenant_id,run_id,step_id,failure_id,request_key,request_hash,receipt_json,created_at) VALUES (?,?,?,?,?,?,?,?,?)`)
      .run(receipt.decision_id, context.tenantId, runId, stepId, body.failure_id, body.request_key, hash, JSON.stringify(receipt), at);
    appendAudit({ ...current, action: 'workflow.failure.decide', resourceType: 'workflow_run', resourceId: runId, details: receipt });
    if (body.action === 'stop') cancelWorkflowRun(current, runId);
    return receipt;
  });
}

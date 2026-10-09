import { getApproval } from './approvals.js';
import { appendAudit } from './audit.js';
import { getDb, transaction } from './db.js';
import { nowIso, sha256 } from './id.js';
import { TaskRuntimeError } from './task-control.js';
import { bindWorkflowTaskGuard, createTask, getTaskRecord, taskResult } from './task-runtime.js';
import { assertWorkflowDeadline } from './workflow-controls.js';
import { workflowExecutionSteps, workflowItemBinding } from './workflow-map.js';
import { remoteWorkflowIdentity, workflowSnapshot } from './workflow-remote.js';
import { isCoreWorkflowStep, requireWorkflowTool } from './workflow-runtime.js';
import type { WorkflowContext } from './workflows.js';

type Row = Record<string, any>;
const fail = (code: string, message: string, status = 409): never => { throw new TaskRuntimeError(code, message, status); };
const readRun = (tenant: string, run: string): Row => {
  const row = getDb().prepare('SELECT * FROM workflow_runs WHERE tenant_id=? AND id=?').get(tenant, run) as Row | undefined;
  if (!row) fail('WORKFLOW_RUN_NOT_FOUND', 'Workflow 실행을 찾을 수 없습니다.', 404);
  return row!;
};
const contextFor = (row: Row): WorkflowContext => ({ tenantId: row.tenant_id, principalId: workflowSnapshot(row).principal_id, correlationId: row.id });
function checkDeadline(row: Row, step: Row, state: Row): void {
  assertWorkflowDeadline(row);
  const seconds = step.timeout_seconds ?? workflowSnapshot(row).definition?.timeouts?.default_step_seconds;
  if (seconds && state.started_at && Date.now() >= Date.parse(state.started_at) + seconds * 1000) {
    fail('WORKFLOW_STEP_TIMEOUT', `도구 단계 ${step.id}의 실행 기한이 지났습니다.`);
  }
}
function binding(row: Row, step: Row) {
  const identity = remoteWorkflowIdentity(contextFor(row), row);
  const hash = workflowSnapshot(row).core_tools?.[step.tool];
  if (!isCoreWorkflowStep(step) || typeof hash !== 'string') fail('WORKFLOW_TOOL_UNPINNED', '시작할 때 고정된 내장 도구만 실행할 수 있습니다.');
  return { ...identity, hash, tool: requireWorkflowTool(identity.principal, step.tool, hash) };
}

/** Runs before the call, after awaits, and inside cooperative knowledge commits. */
function assertCoreTask(task: Row): void {
  const link = getDb().prepare('SELECT * FROM workflow_tool_tasks WHERE tenant_id=? AND task_id=?').get(task.tenant_id, task.id) as Row;
  const row = readRun(task.tenant_id, link.run_id), states: Row[] = JSON.parse(row.step_state_json);
  const state = states.find(state => state.step_id === link.step_id);
  const step = workflowExecutionSteps(workflowSnapshot(row).definition, states).find(step => step.id === link.step_id);
  if (row.status !== 'running' || !step || state?.status !== 'waiting_tool' || state.task_id !== task.id) {
    fail('WORKFLOW_STOPPED', 'Workflow 또는 도구 단계가 중단되었습니다.');
  }
  const pinned = binding(row, step!);
  if (pinned.principal.principalId !== task.principal_id || task.session_id || task.run_id
    || pinned.hash !== link.binding_hash || state!.tool_binding_hash !== link.binding_hash
    || task.tool !== step!.tool || sha256(task.args_json) !== link.arguments_hash
    || state!.tool_arguments_hash !== link.arguments_hash) fail('WORKFLOW_TOOL_BINDING_INVALID', 'Workflow 작업 연결이 일치하지 않습니다.');
  checkDeadline(row, step!, state!);
}
bindWorkflowTaskGuard(assertCoreTask);

/** Task, immutable arguments and step cursor commit together. No Agent Run ID is reused. */
export function startCoreWorkflowStep(context: WorkflowContext, previous: Row, step: Row, approved = false): void {
  transaction(db => {
    const row = readRun(context.tenantId, previous.id), states: Row[] = JSON.parse(row.step_state_json);
    const state = states.find(state => state.step_id === step.id);
    if (row.status !== 'running' || !state || state.status !== (approved ? 'approval_required' : 'running')) fail('WORKFLOW_STEP_STATE_INVALID', '도구 단계의 상태가 바뀌었습니다.');
    const pinned = binding(row, step);
    checkDeadline(row, step, state!);
    let args: Row;
    if (approved) {
      const approval = getApproval(context.tenantId, state!.approval_id, context.correlationId);
      if (!state!.pending_core || approval?.status !== 'approved' || approval.requested_by !== pinned.principal.principalId) {
        fail('WORKFLOW_APPROVAL_INVALID', '이 도구 실행 요청에 대한 유효한 승인이 필요합니다.');
      }
      args = { ...state!.pending_core, approval_id: state!.approval_id };
    } else {
      if (!step.inputs || typeof step.inputs !== 'object' || Array.isArray(step.inputs)) fail('WORKFLOW_INPUT_INVALID', '도구 입력은 JSON 객체여야 합니다.', 400);
      if (['session_id','run_id','metadata','_meta','approval_id'].some(key => Object.hasOwn(step.inputs, key))) fail('WORKFLOW_INPUT_INVALID', '도구 입력에 Session·Run·승인·전송 메타데이터를 지정할 수 없습니다.', 400);
      args = { ...step.inputs };
      if ((pinned.tool.core_tool || pinned.tool.name) === 'knowledge.propose_change') args.request_key = `workflow-change:${sha256(`${row.id}:${step.id}`)}`;
    }
    if (states.filter(item => ['waiting_agent','waiting_tool'].includes(item.status)).length >= Number(workflowSnapshot(row).definition.max_concurrency ?? 1)) return;
    const task = createTask(pinned.principal, pinned.scope, { tool: pinned.tool.name, args, sessionId: null,
      requestKey: `workflow-tool:${sha256(`${row.id}:${step.id}:${approved ? state!.approval_id : 'initial'}`)}`, replayPolicy: pinned.tool.replay_policy });
    const hash = sha256(JSON.stringify(args));
    db.prepare('INSERT OR IGNORE INTO workflow_tool_tasks (task_id,tenant_id,run_id,step_id,binding_hash,arguments_hash,created_at) VALUES (?,?,?,?,?,?,?)')
      .run(task.task_id, context.tenantId, row.id, step.id, pinned.hash, hash, nowIso());
    const previousTaskId = state!.task_id;
    Object.assign(state!, { status: 'waiting_tool', task_id: task.task_id, core_tool: pinned.tool.core_tool || pinned.tool.name,
      tool_binding_hash: pinned.hash, tool_arguments_hash: hash, tool_arguments: args,
      ...(approved ? { approval_task_id: previousTaskId, pending_core: undefined } : {}) });
    // Keep both task receipts when an approval starts a second, separately durable call.
    const outputs: Row = JSON.parse(row.outputs_json), output = { status: 'waiting_tool', task_id: task.task_id };
    if (!workflowItemBinding(step)) outputs[String(step.id)] = output;
    state!.output = output;
    db.prepare('UPDATE workflow_runs SET step_state_json=?,outputs_json=?,updated_at=? WHERE tenant_id=? AND id=?')
      .run(JSON.stringify(states), JSON.stringify(outputs), nowIso(), context.tenantId, row.id);
    appendAudit({ ...context, action: 'workflow.tool.submit', resourceType: 'workflow_run', resourceId: row.id,
      details: { step_id: step.id, task_id: task.task_id, tool: pinned.tool.name, binding_hash: pinned.hash, approval_id: approved ? state!.approval_id : null } });
  });
}

export function coreWorkflowStepResult(context: WorkflowContext, previous: Row, step: Row, state: Row): Row | null {
  const row = readRun(context.tenantId, previous.id), pinned = binding(row, step);
  checkDeadline(row, step, state);
  const task = getTaskRecord(pinned.principal, pinned.scope, state.task_id, null);
  // A completed Task still needs its original binding before its result can advance the graph.
  assertCoreTask(task);
  if (['queued','running'].includes(task.status)) return null;
  const output = taskResult(pinned.principal, pinned.scope, task.id, null).result;
  if (task.status !== 'succeeded' || !output || output.status === 'failed') {
    fail('WORKFLOW_TOOL_FAILED', `${step.tool}: ${output?.detail || output?.message || output?.error || '도구 작업이 실패하거나 취소되었습니다.'}`);
  }
  if (output.status === 'approval_required') {
    const approvalId = output.policy?.approval_id || output.data?.approval_id;
    const approval = approvalId && getApproval(context.tenantId, approvalId, context.correlationId);
    if (!approval || approval.requested_by !== pinned.principal.principalId || state.approval_id) fail('WORKFLOW_APPROVAL_INVALID', '도구의 승인 요청을 확인할 수 없습니다.');
    transaction(db => {
      const latest = readRun(context.tenantId, row.id), states: Row[] = JSON.parse(latest.step_state_json);
      const current = states.find(item => item.step_id === step.id)!;
      if (latest.status !== 'running' || current.task_id !== task.id || current.status !== 'waiting_tool') fail('WORKFLOW_STEP_STATE_INVALID', '도구 단계의 상태가 바뀌었습니다.');
      Object.assign(current, { status: 'approval_required', approval_id: approvalId, pending_core: JSON.parse(task.args_json), output });
      const outputs: Row = JSON.parse(latest.outputs_json);
      if (!workflowItemBinding(step)) outputs[String(step.id)] = output;
      db.prepare('UPDATE workflow_runs SET step_state_json=?,outputs_json=?,updated_at=? WHERE tenant_id=? AND id=?')
        .run(JSON.stringify(states), JSON.stringify(outputs), nowIso(), context.tenantId, row.id);
    });
    return null;
  }
  return { ...output, task_id: task.id };
}

export function assertCoreWorkflowCancellable(row: Row): void {
  if (getDb().prepare(`SELECT 1 FROM workflow_tool_tasks l JOIN tasks t ON t.id=l.task_id
    WHERE l.tenant_id=? AND l.run_id=? AND t.status='running' AND t.replay_policy='manual'`).get(row.tenant_id, row.id)) {
    fail('TASK_COMMIT_IN_PROGRESS', '도구 변경 작업이 진행 중입니다. 실행 결과를 확인한 뒤 취소하세요.');
  }
}
export function stopCoreWorkflowTasks(row: Row, reason: string, stepIds?: Set<string>): void {
  const tasks = getDb().prepare(`SELECT t.*,l.step_id FROM workflow_tool_tasks l JOIN tasks t ON t.id=l.task_id
    WHERE l.tenant_id=? AND l.run_id=? AND t.status IN ('queued','running')`).all(row.tenant_id, row.id) as Row[];
  for (const task of tasks) {
    if (stepIds && !stepIds.has(task.step_id)) continue;
    const uncertain = task.status === 'running' && task.replay_policy === 'manual';
    getDb().prepare("UPDATE tasks SET status='cancelled',stage='cancelled',result_json=?,updated_at=? WHERE id=?")
      .run(JSON.stringify({ code: 'WORKFLOW_STOPPED', detail: reason, effects_may_have_completed: uncertain }), nowIso(), task.id);
    appendAudit({ tenantId: row.tenant_id, principalId: task.principal_id, correlationId: row.id,
      action: 'workflow.tool.stop', resourceType: 'task', resourceId: task.id, details: { reason, effects_may_have_completed: uncertain } });
  }
}

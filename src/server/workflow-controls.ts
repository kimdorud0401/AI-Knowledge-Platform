import { Ajv2020 } from 'ajv/dist/2020.js';
import { agentConnectionPrincipal } from './agent-auth.js';
import { appendAudit } from './audit.js';
import { createApproval, getApproval, markApprovalExecuted } from './approvals.js';
import { AuthorizationService } from './authz.js';
import { getDb, transaction } from './db.js';
import { id, nowIso, sha256 } from './id.js';
import { getActiveLocalAccount } from './local-auth.js';
import { sanitizeExecutionOutput } from './secrets.js';
import { TaskRuntimeError } from './task-control.js';
import { referencedResourcesVisible } from './task-runtime.js';
import { resolveWorkflowValue, type WorkflowItemBinding } from './workflow-bindings.js';
import { workflowExecutionSteps, workflowItemBinding } from './workflow-map.js';
import { assertWorkflowReadable, remoteWorkflowIdentity, workflowSnapshot } from './workflow-remote.js';
import { compileWorkflowSchema } from './workflow-schema.js';
import type { JsonRecord, WorkflowContext } from './workflows.js';
import { workflowRoleValues, workflowRoleApprovalBinding, assertWorkflowRoles } from './workflow-roles.js';

type Row = Record<string, any>;
const ajv = new Ajv2020({ strict: false, validateFormats: false, allErrors: true });
const operators = ['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'in', 'exists'];
const record = (value: unknown): value is Row => value !== null && typeof value === 'object' && !Array.isArray(value);
const canonical = (value: any): string => Array.isArray(value) ? `[${value.map(canonical).join(',')}]`
  : record(value) ? `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}` : JSON.stringify(value);
const fail = (code: string, detail: string, status = 409): never => { throw new TaskRuntimeError(code, detail, status); };
export const isWorkflowControl = (step: JsonRecord): boolean => ['condition', 'wait', 'manual','approval'].includes(String(step.type));
const terminal = (state: Row) => ['completed', 'skipped'].includes(state.status);
const validSeconds = (value: unknown, minimum = 1) => Number.isSafeInteger(value) && Number(value) >= minimum && Number(value) <= 31_536_000;

export function workflowControlErrors(workflow: JsonRecord, steps: JsonRecord[]): string[] {
  const errors: string[] = [];
  const inspectChecks = (checks: unknown, location: string): void => {
    if (!Array.isArray(checks) || checks.length > 100 || checks.some((check) => !record(check)
      || Object.keys(check).some((key) => !['left', 'op', 'right'].includes(key)) || !Object.hasOwn(check, 'left')
      || !operators.includes(check.op) || check.op !== 'exists' && !Object.hasOwn(check, 'right'))) errors.push(`${location} requires structured comparison checks`);
  };
  const validateSchema = (schema: unknown, location: string): void => {
    try { if (!record(schema)) throw Error(); compileWorkflowSchema(schema); }
    catch { errors.push(`${location} must be a synchronous JSON Schema`); }
  };
  if (workflow.max_concurrency !== undefined && (!Number.isInteger(workflow.max_concurrency) || Number(workflow.max_concurrency) < 1 || Number(workflow.max_concurrency) > 16)) errors.push('/max_concurrency must be 1..16');
  if (workflow.timeouts !== undefined) {
    if (!record(workflow.timeouts) || Object.entries(workflow.timeouts).some(([key, value]) => !['instance_seconds','default_step_seconds'].includes(key) || !validSeconds(value))) errors.push('/timeouts requires supported durations from 1 second to 1 year');
  }
  for (const step of steps) {
    const at = `/steps/${String(step.id)}`;
    inspectChecks(step.conditions, `${at}/when`);
    if (step.join !== undefined && !['all', 'any'].includes(String(step.join))) errors.push(`${at}/join must be all or any`);
    if (step.on_failure === 'continue') errors.push(`${at}/on_failure continue is not supported`);
    if (step.type === 'condition') {
      inspectChecks(step.checks, `${at}/checks`);
      if (!Array.isArray(step.checks) || !step.checks.length) errors.push(`${at}/checks cannot be empty`);
      const yes = step.then, no = step.else ?? [];
      if (!Array.isArray(yes) || !yes.length || !Array.isArray(no)) { errors.push(`${at}/then and else must be step id arrays`); continue; }
      const targets = [...yes, ...no];
      if (new Set(targets).size !== targets.length) errors.push(`${at} branch targets must not overlap or repeat`);
      for (const targetId of targets) {
        const target = steps.find((candidate) => candidate.id === targetId);
        // A gate is an explicit control dependency. Descendants inherit a skip through join=all.
        if (!target || !(target.depends_on as string[]).includes(String(step.id))) errors.push(`${at} branch target ${String(targetId)} must directly depend on this condition`);
      }
    }
    if (isWorkflowControl(step) && step.timeout_seconds !== undefined && !validSeconds(step.timeout_seconds)) errors.push(`${at}/timeout_seconds must be 1 second to 1 year`);
    if (isWorkflowControl(step) && ['file', 'artifact', 'credential_refs', 'credentials'].some((key) => step[key] !== undefined)) errors.push(`${at} control steps cannot also execute local mutations or redeem credentials`);
    if (step.type === 'wait') {
      const until = step.until;
      if (!record(until) || (Object.hasOwn(until, 'duration_seconds')
        ? !validSeconds(until.duration_seconds, 0) || Object.keys(until).some((key) => key !== 'duration_seconds')
        : typeof until.event_type !== 'string' || !until.event_type.trim() || until.event_type.length > 256
          || typeof until.correlation !== 'string' || !until.correlation || until.correlation.length > 1024
          || until.source_connection_id !== undefined && (typeof until.source_connection_id !== 'string' || !until.source_connection_id.trim())
          || Object.keys(until).some((key) => !['event_type','correlation','source_connection_id'].includes(key)))) errors.push(`${at}/until must declare either a duration or an event and correlation`);
      if (step.event_schema !== undefined) validateSchema(step.event_schema, `${at}/event_schema`);
    }
    if (step.type === 'manual') {
      if (typeof step.assignee_role !== 'string' || !step.assignee_role.trim()) errors.push(`${at}/assignee_role is required`);
      if (step.assignee_principal_id !== undefined && typeof step.assignee_principal_id !== 'string') errors.push(`${at}/assignee_principal_id must be a string`);
      if (step.form_schema !== undefined) validateSchema(step.form_schema, `${at}/form_schema`);
    }
  }
  return errors;
}

export function evaluateWorkflowChecks(checks: JsonRecord[], inputs: JsonRecord, outputs: JsonRecord, runId: string, binding?: WorkflowItemBinding, roles:Record<string,string> = {}): { passed: boolean; checks: JsonRecord[] } {
  const results = checks.map((check) => {
    const left = resolveWorkflowValue(check.left, inputs, outputs, runId, true, binding,roles);
    const right = check.op === 'exists' ? undefined : resolveWorkflowValue(check.right, inputs, outputs, runId, true, binding,roles);
    let passed = check.op === 'exists' && left !== undefined;
    if (left !== undefined && right !== undefined) {
      if (check.op === 'eq') passed = canonical(left) === canonical(right);
      else if (check.op === 'ne') passed = canonical(left) !== canonical(right);
      else if (check.op === 'in') passed = Array.isArray(right) && right.some((item) => canonical(item) === canonical(left));
      else if (typeof left === 'number' && typeof right === 'number' && Number.isFinite(left) && Number.isFinite(right)) {
        if (check.op === 'gt') passed = left > right;
        else if (check.op === 'gte') passed = left >= right;
        else if (check.op === 'lt') passed = left < right;
        else if (check.op === 'lte') passed = left <= right;
      }
    }
    return { op: check.op, passed };
  });
  return { passed: results.every((result) => result.passed), checks: results };
}

export function workflowStepGate(step: Row, steps: Row[], states: Row[], inputs: Row, outputs: Row, runId: string, roles:Record<string,string> = {}): 'ready' | 'waiting' | string {
  const dependencies = step.depends_on.map((dependency: string) => states.find((state) => state.step_id === dependency));
  if (dependencies.some((state: Row | undefined) => !state || !terminal(state))) return 'waiting';
  for (const gate of steps.filter((candidate) => candidate.type === 'condition' && [...candidate.then, ...(candidate.else || [])].includes(step.id))) {
    const result = outputs[gate.id];
    if (!result || result.status === 'skipped' || !result.selected_steps?.includes(step.id)) return 'branch_not_selected';
  }
  if (dependencies.length && (step.join === 'any' ? dependencies.every((state: Row) => state.status === 'skipped')
    : dependencies.some((state: Row) => state.status === 'skipped'))) return 'dependency_skipped';
  if (!evaluateWorkflowChecks(step.conditions || [], inputs, outputs, runId, workflowItemBinding(step),roles).passed) return 'condition_not_met';
  return 'ready';
}

export function assertWorkflowDeadline(row: Row): void {
  const seconds = workflowSnapshot(row).definition?.timeouts?.instance_seconds;
  if (seconds && Date.now() >= Date.parse(row.started_at || row.created_at) + seconds * 1000) fail('WORKFLOW_TIMEOUT', 'Workflow 전체 실행 기한이 지났습니다.');
}

function actorScope(saved: Row) {
  const principal = saved.agent ? agentConnectionPrincipal(saved.tenantId, saved.agent.connectionId)
    : getActiveLocalAccount(saved.tenantId, saved.principalId);
  if (!principal) fail('WORKFLOW_SIGNAL_AUTH_CHANGED', '입력 제공자의 계정을 사용할 수 없습니다.', 403);
  return { principal: principal!, scope: AuthorizationService.resolveScope(principal!) };
}
function ensurePayload(schema: unknown, payload: unknown): void {
  const validate = compileWorkflowSchema(record(schema) ? schema : { type: 'object' });
  if (!validate(payload)) fail('WORKFLOW_INPUT_INVALID', `입력 형식이 맞지 않습니다: ${ajv.errorsText(validate.errors)}`, 400);
}
function signalActorCanRead(scope: ReturnType<typeof actorScope>['scope'], row: Row): boolean {
  return ['execution_snapshot_json', 'inputs_json', 'outputs_json', 'step_state_json', 'evidence_refs_json', 'recovery_json']
    .every((field) => referencedResourcesVisible(scope, JSON.parse(row[field] || '{}')));
}
function eventExpectation(step: Row, inputs: Row, outputs: Row, runId: string, roles:Record<string,string> = {}): Row {
  const until = resolveWorkflowValue(step.until, inputs, outputs, runId, false, workflowItemBinding(step),roles) as Row;
  if (typeof until.event_type !== 'string' || !until.event_type.trim() || until.event_type.length > 256
    || typeof until.correlation !== 'string' || !until.correlation.trim() || until.correlation.length > 1024
    || until.source_connection_id !== undefined && (typeof until.source_connection_id !== 'string' || !until.source_connection_id.trim())) {
    fail('WORKFLOW_EVENT_INVALID', '이벤트 종류, 연결 값, 제공자 연결을 확인하세요.', 400);
  }
  return until;
}
function takeSignal(context: WorkflowContext, row: Row, step: Row, state: Row): Row | null {
  const signal = getDb().prepare(`SELECT * FROM workflow_signals WHERE tenant_id=? AND run_id=? AND step_id=? AND kind=?
    AND event_type=? AND correlation_key=? AND consumed_at IS NULL ORDER BY received_at,id LIMIT 1`)
    .get(context.tenantId, row.id, step.id, step.type === 'manual' ? 'input' : 'event', state.event_type || '', state.correlation || '') as Row | undefined;
  if (!signal) return null;
  if (state.deadline_at && Date.parse(signal.received_at) >= Date.parse(state.deadline_at)) return null;
  const actor = actorScope(JSON.parse(signal.actor_json)), owner = remoteWorkflowIdentity(context, row), payload = JSON.parse(signal.payload_json);
  if (actor.scope.aclFingerprint !== signal.actor_acl || !signalActorCanRead(actor.scope, row)
    || !referencedResourcesVisible(actor.scope, payload) || !referencedResourcesVisible(owner.scope, payload)) {
    fail('WORKFLOW_SIGNAL_AUTH_CHANGED', '입력 제공자의 권한 또는 입력 자료의 접근 범위가 변경되었습니다.', 403);
  }
  ensurePayload(step.type === 'manual' ? step.form_schema : step.event_schema, payload);
  getDb().prepare('UPDATE workflow_signals SET consumed_at=? WHERE id=? AND consumed_at IS NULL').run(nowIso(), signal.id);
  appendAudit({ ...context, action: 'workflow.signal.consume', resourceType: 'workflow_run', resourceId: row.id,
    details: { step_id: step.id, signal_id: signal.id, source_principal_id: actor.principal.principalId } });
  return { status: 'completed', data: payload, signal_id: signal.id, submitted_by: actor.principal.principalId,
    received_at: signal.received_at, ...(step.type === 'wait' ? { event_type: signal.event_type, correlation: signal.correlation_key } : {}) };
}

export function executeWorkflowControl(context: WorkflowContext, row: Row, step: Row, previous: Row, inputs: Row, outputs: Row): { output?: Row; waiting?: Row } {
  const snapshot = workflowSnapshot(row), roles = workflowRoleValues(snapshot);
  const resolve = (value: unknown) => resolveWorkflowValue(value, inputs, outputs, row.id, false, workflowItemBinding(step),roles);
  if (step.type === 'condition') {
    const result = evaluateWorkflowChecks(step.checks, inputs, outputs, row.id,workflowItemBinding(step),roles);
    return { output: { status: 'completed', matched: result.passed, checks: result.checks, selected_steps: result.passed ? step.then : step.else || [] } };
  }
  const startedAt = String(previous.started_at || nowIso()), definition = workflowSnapshot(row).definition;
  const seconds = step.timeout_seconds ?? definition.timeouts?.default_step_seconds;
  const deadlineAt = previous.deadline_at || (seconds ? new Date(Date.parse(startedAt) + seconds * 1000).toISOString() : null);
  const state: Row = { ...previous, step_id: step.id, started_at: startedAt, deadline_at: deadlineAt };
  const assertStepDeadline = () => {
    if (deadlineAt && Date.now() >= Date.parse(deadlineAt)) fail('WORKFLOW_STEP_TIMEOUT', `단계 ${step.id}의 대기 기한이 지났습니다.`);
  };
  if (step.type === 'approval') {
    assertStepDeadline();
    const binding = workflowRoleApprovalBinding(row,step);
    if (!binding) fail('WORKFLOW_ROLE_POLICY_UNAVAILABLE','승인 역할 정책을 확인하세요.');
    state.pending_role = true; state.status = 'approval_required'; state.assignee_id = binding!.principal_id; state.assignee_role = binding!.role;
    if (!state.approval_id) {
      const preview = resolve(step.inputs || {}), summary = resolve(step.summary_template || step.title || '업무 흐름 단계 승인');
      if (typeof summary !== 'string' || !summary.trim() || summary.length > 4000) fail('WORKFLOW_APPROVAL_INVALID','승인 요약을 확인하세요.',400);
      const approval = createApproval({tenantId:context.tenantId,requestedBy:context.principal!,requestType:'manual',riskLevel:String(step.risk || definition.risk || 'R3'),
        summary:String(summary),action:{kind:'workflow_role_step',run_id:row.id,step_id:step.id,workflow_role:binding},preview,
        expiresInSeconds:deadlineAt ? Math.max(1,Math.ceil((Date.parse(deadlineAt)-Date.now())/1000)) : 86400,correlationId:context.correlationId});
      state.approval_id = approval.id;
    }
    const approval = getApproval(context.tenantId,state.approval_id,context.correlationId);
    if (approval?.status === 'pending') return {waiting:state};
    if (approval?.status !== 'approved' || approval.action.kind !== 'workflow_role_step' || approval.action.run_id !== row.id
      || approval.action.step_id !== step.id || (approval.action.workflow_role as Row)?.principal_id !== binding!.principal_id
      || approval.decided_by !== binding!.principal_id) fail('WORKFLOW_APPROVAL_STOPPED','승인이 거절되었거나 만료되어 실행을 중단했습니다.');
    assertWorkflowRoles(context.tenantId,snapshot);
    const reviewer = getActiveLocalAccount(context.tenantId,binding!.principal_id);
    if (!reviewer || !signalActorCanRead(AuthorizationService.resolveScope(reviewer),row)) fail('WORKFLOW_APPROVER_REQUIRED','승인자의 현재 자료 접근 범위를 확인하세요.',403);
    markApprovalExecuted(context.tenantId,approval!.id,approval!.requested_by,context.correlationId);
    return {output:{status:'completed',decision:'approved',approval_id:approval!.id,decided_by:approval!.decided_by,decided_at:approval!.decided_at,role:binding!.role}};
  }
  if (step.type === 'manual') {
    state.status = 'waiting_input';
    state.assignee_id = previous.assignee_id || (step.assignee_principal_id ? resolve(step.assignee_principal_id) : roles[step.assignee_role] || snapshot.principal_id);
    state.assignee_role = step.assignee_role;
    state.form_schema = step.form_schema || { type: 'object' };
    state.input_context = previous.input_context || resolve(step.inputs || {});
    if (typeof state.assignee_id !== 'string' || !state.assignee_id) fail('WORKFLOW_ASSIGNEE_INVALID', '입력을 받을 계정을 확인하세요.');
    const assignee = getActiveLocalAccount(context.tenantId, state.assignee_id);
    if (!assignee || step.assignee_role !== 'requester' && !roles[step.assignee_role] && !assignee.roles.includes(step.assignee_role)) fail('WORKFLOW_ASSIGNEE_INVALID', '배정된 계정의 현재 역할로 이 입력을 제출할 수 없습니다.');
    if (step.assignee_role === 'requester' && state.assignee_id !== workflowSnapshot(row).principal_id) fail('WORKFLOW_ASSIGNEE_INVALID', 'requester 역할은 실행 요청자에게만 배정할 수 있습니다.');
  } else {
    state.status = 'waiting_event';
    const until = resolve(step.until) as Row;
    if (until.duration_seconds !== undefined) {
      state.wait_kind = 'timer';
      state.due_at = previous.due_at || new Date(Date.parse(startedAt) + until.duration_seconds * 1000).toISOString();
      if (Date.now() >= Date.parse(state.due_at) && (!deadlineAt || Date.parse(state.due_at) <= Date.parse(deadlineAt))) return { output: { status: 'completed', due_at: state.due_at, resumed_at: nowIso() } };
      assertStepDeadline();
      return { waiting: state };
    }
    const event = eventExpectation(step, inputs, outputs, row.id,roles);
    state.wait_kind = 'event'; state.event_type = event.event_type; state.correlation = event.correlation;
  }
  const output = takeSignal(context, row, step, state);
  if (output) return { output };
  assertStepDeadline();
  return { waiting: state };
}

function signalContext(context: WorkflowContext, runId: string, stepId: string, kind: 'input' | 'event') {
  const row = getDb().prepare('SELECT * FROM workflow_runs WHERE tenant_id=? AND id=?').get(context.tenantId, runId) as Row | undefined;
  if (!row || !workflowSnapshot(row).managed_remote) fail('RESOURCE_NOT_FOUND', 'Workflow 실행을 찾을 수 없습니다.', 404);
  const snapshot = workflowSnapshot(row!), step = workflowExecutionSteps(snapshot.definition, JSON.parse(row!.step_state_json)).find(item => item.id === stepId) as Row;
  if (!step || step.type !== (kind === 'input' ? 'manual' : 'wait') || kind === 'event' && step.until.duration_seconds !== undefined) fail('RESOURCE_NOT_FOUND', '입력할 단계를 찾을 수 없습니다.', 404);
  const ownerContext = { tenantId: context.tenantId, principalId: snapshot.principal_id, correlationId: context.correlationId };
  const owner = remoteWorkflowIdentity(ownerContext, row!), actor = actorScope(context.principal || { tenantId: context.tenantId, principalId: context.principalId });
  const state = (JSON.parse(row!.step_state_json) as Row[]).find((item) => item.step_id === stepId)!;
  const inputs = JSON.parse(row!.inputs_json), outputs = JSON.parse(row!.outputs_json);
  if (kind === 'input') {
    if (actor.principal.agent) fail('HUMAN_SESSION_REQUIRED', '사용자 입력 단계는 배정된 웹 계정에서 제출하세요.', 403);
    const roles = workflowRoleValues(snapshot);
    const assignee = state.assignee_id || (step.assignee_principal_id ? resolveWorkflowValue(step.assignee_principal_id,inputs,outputs,runId,false,workflowItemBinding(step),roles) : roles[step.assignee_role] || snapshot.principal_id);
    if (actor.principal.principalId !== assignee || step.assignee_role !== 'requester' && !roles[step.assignee_role] && !actor.principal.roles.includes(step.assignee_role)) fail('RESOURCE_NOT_FOUND', '입력할 단계를 찾을 수 없습니다.', 404);
  } else {
    assertWorkflowReadable({ ...context, principal: actor.principal }, row!);
    const expected = eventExpectation(step, inputs, outputs, runId,workflowRoleValues(snapshot));
    if (expected.source_connection_id && actor.principal.agent?.connectionId !== expected.source_connection_id) fail('WORKFLOW_EVENT_SOURCE_DENIED', '이 이벤트를 제출할 수 있는 연결이 아닙니다.', 403);
  }
  if (!signalActorCanRead(actor.scope, row!)) fail('RESOURCE_NOT_FOUND', '입력 단계의 자료에 접근할 수 없습니다.', 404);
  return { row: row!, step, state, owner, actor, inputs, outputs };
}
export function getWorkflowInput(context: WorkflowContext, runId: string, stepId: string): Row {
  const { row, step, state } = signalContext(context, runId, stepId, 'input');
  if (!state.assignee_id) fail('WORKFLOW_INPUT_NOT_PENDING', '아직 사용자 입력을 기다리는 단계가 아닙니다.');
  return { run_id: runId, step_id: stepId, status: state.status, workflow_title: workflowSnapshot(row).definition.title,
    ...(workflowItemBinding(step) ? { parent_id: workflowItemBinding(step)!.parent_id, item_index: workflowItemBinding(step)!.item_index } : {}),
    assignee_id: state.assignee_id, assignee_role: step.assignee_role, form_schema: state.form_schema, context: state.input_context, deadline_at: state.deadline_at };
}

export function submitWorkflowSignal(context: WorkflowContext, runId: string, stepId: string, kind: 'input' | 'event', input: unknown): Row {
  if (!record(input) || Object.keys(input).some((key) => !(kind === 'input' ? ['request_key', 'data'] : ['request_key','data','event_type','correlation']).includes(key))
    || typeof input.request_key !== 'string' || !/^[\w.:-]{8,128}$/u.test(input.request_key) || !record(input.data) || JSON.stringify(input).length > 256_000) {
    fail('INVALID_ARGUMENT', '요청 키와 256,000자 이하의 JSON 객체 입력을 확인하세요.', 400);
  }
  const body = input as Row;
  return transaction((db) => {
    const { row, step, state, owner, actor, inputs, outputs } = signalContext(context, runId, stepId, kind);
    const payload = sanitizeExecutionOutput(context.tenantId, body.data);
    ensurePayload(kind === 'input' ? step.form_schema : step.event_schema, payload);
    if (!referencedResourcesVisible(owner.scope, payload) || !referencedResourcesVisible(actor.scope, payload)) fail('WORKFLOW_INPUT_SCOPE_DENIED', '입력 자료를 제공자와 실행 요청자가 모두 읽을 수 있어야 합니다.', 403);
    const hash = sha256(canonical({ kind, data: payload, event_type: body.event_type || '', correlation: body.correlation || '', actor: actor.principal.principalId }));
    const existing = db.prepare('SELECT * FROM workflow_signals WHERE tenant_id=? AND run_id=? AND step_id=? AND request_key=?')
      .get(context.tenantId, runId, stepId, body.request_key) as Row | undefined;
    const receipt = (signal: Row) => ({ signal_id: signal.id, run_id: runId, step_id: stepId, status: signal.consumed_at ? 'consumed' : 'received', received_at: signal.received_at, consumed_at: signal.consumed_at });
    if (existing) {
      if (existing.request_hash !== hash) fail('IDEMPOTENCY_CONFLICT', '같은 요청 키로 다른 입력을 제출할 수 없습니다.');
      return receipt(existing);
    }
    assertWorkflowDeadline(row);
    if (row.status !== 'running' || !['waiting_input', 'waiting_event', 'pending'].includes(state.status)
      || kind === 'input' && state.status !== 'waiting_input') fail('WORKFLOW_INPUT_NOT_PENDING', '이 단계는 현재 입력을 받을 수 없습니다.');
    if (state.deadline_at && Date.now() >= Date.parse(state.deadline_at)) fail('WORKFLOW_STEP_TIMEOUT', '단계의 대기 기한이 지났습니다.');
    if (db.prepare('SELECT 1 FROM workflow_signals WHERE tenant_id=? AND run_id=? AND step_id=?').get(context.tenantId, runId, stepId)) fail('WORKFLOW_INPUT_ALREADY_RECEIVED', '이 단계에는 이미 입력이 도착했습니다. 같은 요청 키로 수신 확인을 조회하세요.');
    if (kind === 'event') {
      const until = eventExpectation(step, inputs, outputs, runId,workflowRoleValues(workflowSnapshot(row)));
      if (typeof body.event_type !== 'string' || typeof body.correlation !== 'string' || !body.correlation
        || body.event_type !== until.event_type || body.correlation !== until.correlation) fail('WORKFLOW_EVENT_MISMATCH', '이벤트 종류와 연결 값이 대기 조건과 일치하지 않습니다.');
    }
    const signal = { id: id('wsg'), received_at: nowIso(), consumed_at: null };
    db.prepare(`INSERT INTO workflow_signals (id,tenant_id,run_id,step_id,kind,event_type,correlation_key,payload_json,actor_json,actor_acl,request_key,request_hash,received_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(signal.id,context.tenantId,runId,stepId,kind,body.event_type || '',body.correlation || '',JSON.stringify(payload),
        JSON.stringify(actor.principal),actor.scope.aclFingerprint,body.request_key,hash,signal.received_at);
    appendAudit({ ...context, action: 'workflow.signal.submit', resourceType: 'workflow_run', resourceId: runId, details: { step_id: stepId, kind, signal_id: signal.id } });
    return receipt(signal);
  });
}

import type { Principal } from '../shared/types.js';
import { agentConnectionPrincipal } from './agent-auth.js';
import { appendAudit } from './audit.js';
import { AuthorizationService } from './authz.js';
import { config } from './config.js';
import { getDb, transaction } from './db.js';
import { id, nowIso } from './id.js';
import { getActiveLocalAccount } from './local-auth.js';
import { TaskRuntimeError } from './task-control.js';
import { referencedResourcesVisible } from './task-runtime.js';
import { workflowTemplateSteps } from './workflow-map.js';

type Row = Record<string, any>;
const accountRoles = ['employee','knowledge-curator','knowledge-admin','admin'];
const namePattern = /^[a-z][a-z0-9_]{0,63}$/u;
const record = (value: unknown): value is Row => !!value && typeof value === 'object' && !Array.isArray(value);
const fail = (code: string, detail: string, status = 409): never => { throw new TaskRuntimeError(code, detail, status); };
export const canManageWorkflowRolePolicies = (principal: Principal): boolean => !principal.agent && config.authMode === 'local'
  && !!getActiveLocalAccount(principal.tenantId, principal.principalId)?.roles.some(role => ['admin','knowledge-admin','platform-admin'].includes(role));
function policy(tenant: string, name: string): Row | undefined {
  return getDb().prepare('SELECT * FROM workflow_role_policies WHERE tenant_id=? AND id=?').get(tenant, name) as Row | undefined;
}
function view(row: Row): Row {
  return { id:row.id,title:row.title,selection:row.selection,principal_id:row.principal_id,required_role:row.required_role,
    exclude_requester:!!row.exclude_requester,enabled:!!row.enabled,revision:row.revision,updated_at:row.updated_at };
}
export function listWorkflowRolePolicies(principal: Principal): Row {
  const canManage = canManageWorkflowRolePolicies(principal);
  return { can_manage:canManage,policies:(getDb().prepare('SELECT * FROM workflow_role_policies WHERE tenant_id=? ORDER BY title,id').all(principal.tenantId) as Row[]).map(view),
    ...(canManage ? {accounts:(getDb().prepare("SELECT id,display_name,roles_json FROM local_users WHERE tenant_id=? AND status='active' AND must_change_password=0 ORDER BY display_name,id").all(principal.tenantId) as Row[])
      .map(user=>({id:user.id,display_name:user.display_name,roles:JSON.parse(user.roles_json)}))} : {}) };
}
export function saveWorkflowRolePolicy(principal: Principal, name: string, input: Row, correlationId = id('trc')): Row {
  if (!canManageWorkflowRolePolicies(principal)) fail('WORKFLOW_ROLE_POLICY_DENIED','역할 정책은 로그인한 관리자가 설정할 수 있습니다.',403);
  if (!namePattern.test(name) || name === 'requester' || !record(input)
    || Object.keys(input).some(key=>!['revision','title','selection','principal_id','required_role','exclude_requester','enabled','reason'].includes(key))
    || !Number.isSafeInteger(input.revision) || input.revision < 0 || typeof input.title !== 'string' || !input.title.trim() || input.title.length > 200
    || !['fixed','unique_role'].includes(input.selection) || !accountRoles.includes(input.required_role)
    || typeof input.exclude_requester !== 'boolean' || typeof input.enabled !== 'boolean'
    || typeof input.reason !== 'string' || !input.reason.trim() || input.reason.length > 2000
    || input.selection === 'fixed' && (typeof input.principal_id !== 'string' || !input.principal_id || input.principal_id.length > 128)
    || input.selection === 'unique_role' && input.principal_id != null && input.principal_id !== '') fail('WORKFLOW_ROLE_POLICY_INVALID','정책 이름·담당자 선택·계정 역할·수정 사유를 확인하세요.',400);
  return transaction(db=>{
    const current = policy(principal.tenantId,name);
    if (Number(current?.revision || 0) !== input.revision) fail('WORKFLOW_ROLE_POLICY_CHANGED','역할 정책이 변경되었습니다. 새로고침 후 저장하세요.');
    const assignee = input.selection === 'fixed' ? getActiveLocalAccount(principal.tenantId,input.principal_id) : null;
    if (input.enabled && input.selection === 'fixed' && (!assignee || !assignee.roles.includes(input.required_role))) fail('WORKFLOW_ROLE_ACCOUNT_INVALID','담당자가 활성 계정이며 지정한 계정 역할을 갖는지 확인하세요.',400);
    const revision = input.revision + 1, at = nowIso();
    db.prepare(`INSERT INTO workflow_role_policies (tenant_id,id,title,selection,principal_id,required_role,exclude_requester,enabled,revision,updated_by,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(tenant_id,id) DO UPDATE SET title=excluded.title,selection=excluded.selection,
      principal_id=excluded.principal_id,required_role=excluded.required_role,exclude_requester=excluded.exclude_requester,enabled=excluded.enabled,
      revision=excluded.revision,updated_by=excluded.updated_by,updated_at=excluded.updated_at`).run(principal.tenantId,name,input.title.trim(),input.selection,
        input.selection === 'fixed' ? input.principal_id : null,input.required_role,Number(input.exclude_requester),Number(input.enabled),revision,principal.principalId,at);
    const saved = view(policy(principal.tenantId,name)!);
    appendAudit({tenantId:principal.tenantId,principalId:principal.principalId,action:'workflow.role_policy.save',resourceType:'workflow_role_policy',resourceId:name,correlationId,
      details:{before:current ? view(current) : null,after:saved,reason:input.reason.trim()}});
    return saved;
  });
}

export function workflowApprovalRole(definition: Row, step: Row): string | undefined {
  const ref = step.type === 'approval' ? step.policy ?? step.approval_policy : step.approval_policy;
  if (ref == null) return undefined;
  if (typeof ref !== 'string') return undefined; // Legacy generic approval declarations have no named policy.
  if (step.approver_role !== undefined) return typeof step.approver_role === 'string' && definition.roles?.[step.approver_role]?.policy === ref ? step.approver_role : undefined;
  const matches = Object.entries(definition.roles || {}).filter(([,value])=>record(value) && value.policy === ref).map(([name])=>name);
  return matches.length === 1 ? matches[0] : undefined;
}
export function workflowRoleDefinitionErrors(definition: Row, steps: Row[]): string[] {
  const errors:string[] = [], roles = definition.roles ?? {};
  if (!record(roles) || Object.keys(roles).length > 32) return ['/roles must contain at most 32 named role declarations'];
  const known = new Set(['requester',...Object.keys(roles)]);
  for (const [name,value] of Object.entries(roles)) {
    if (!namePattern.test(name) || ['constructor','prototype','__proto__'].includes(name) || !record(value)
      || Object.keys(value).some(key=>!['policy','description','distinct_from'].includes(key))
      || value.description !== undefined && (typeof value.description !== 'string' || value.description.length > 2000)
      || name === 'requester' && (value.policy !== undefined || value.distinct_from !== undefined)
      || name !== 'requester' && (typeof value.policy !== 'string' || !namePattern.test(value.policy))
      || value.distinct_from !== undefined && (!Array.isArray(value.distinct_from) || value.distinct_from.length > 32
        || value.distinct_from.some((other:unknown)=>typeof other !== 'string' || !known.has(other) || other === name))) errors.push(`/roles/${name} requires a valid policy and role separation`);
  }
  for (const step of steps) {
    if (step.approver_role !== undefined && step.type !== 'approval' && step.approval_policy == null) errors.push(`/steps/${step.id}/approver_role requires an approval policy`);
    if (step.type === 'manual') {
      if (!known.has(step.assignee_role) && !accountRoles.includes(step.assignee_role)) errors.push(`/steps/${step.id}/assignee_role is not declared`);
      if (step.assignee_role !== 'requester' && Object.hasOwn(roles,step.assignee_role) && step.assignee_principal_id !== undefined) errors.push(`/steps/${step.id} named roles cannot override their assignee`);
    }
    if (step.type === 'approval' || typeof step.approval_policy === 'string') {
      if (!workflowApprovalRole(definition,step)) errors.push(`/steps/${step.id} approval policy must identify exactly one declared role`);
      if (step.type === 'approval' && step.policy !== undefined && step.approval_policy != null && step.policy !== step.approval_policy) errors.push(`/steps/${step.id} conflicting approval policy declarations`);
    }
  }
  return errors;
}
export function resolveWorkflowRoles(tenant: string, requester: string, definition: Row): Row {
  const resolved:Row = { requester:{principal_id:requester} };
  for (const [name,value] of Object.entries(definition.roles || {}) as [string,Row][]) {
    if (name === 'requester') continue;
    const rule = policy(tenant,value.policy);
    if (!rule?.enabled) fail('WORKFLOW_ROLE_POLICY_UNAVAILABLE',`역할 정책을 사용할 수 없습니다: ${value.policy}`);
    let assignee = rule!.principal_id;
    if (rule!.selection === 'unique_role') {
      const candidates = getDb().prepare(`SELECT id FROM local_users WHERE tenant_id=? AND status='active' AND must_change_password=0
        AND EXISTS (SELECT 1 FROM json_each(roles_json) WHERE value=?) AND (?=0 OR id!=?) ORDER BY id LIMIT 2`)
        .all(tenant,rule!.required_role,rule!.exclude_requester,requester);
      if (candidates.length !== 1) fail('WORKFLOW_ROLE_AMBIGUOUS',`역할 ${name}의 담당자를 한 명으로 결정할 수 없습니다. 정책에서 계정을 지정하세요.`);
      assignee = candidates[0].id;
    }
    resolved[name] = { principal_id:assignee,policy_id:rule!.id,policy_revision:rule!.revision,required_role:rule!.required_role,exclude_requester:!!rule!.exclude_requester };
  }
  assertWorkflowRoles(tenant,{principal_id:requester,definition,resolved_roles:resolved});
  for (const step of workflowTemplateSteps(definition.steps || [])) {
    const role = workflowApprovalRole(definition,step);
    if (role && resolved[role].principal_id === requester) fail('WORKFLOW_SELF_APPROVAL','승인 정책의 담당자는 실행 요청자와 달라야 합니다.');
  }
  return resolved;
}
export function assertWorkflowRoles(tenant: string, snapshot: Row): void {
  for (const [name,binding] of Object.entries(snapshot.resolved_roles || {}) as [string,Row][]) {
    if (name === 'requester') continue;
    const rule = policy(tenant,binding.policy_id), account = getActiveLocalAccount(tenant,binding.principal_id);
    if (!rule?.enabled || rule.revision !== binding.policy_revision || !account || !account.roles.includes(binding.required_role)
      || binding.exclude_requester && account.principalId === snapshot.principal_id) fail('WORKFLOW_ROLE_CHANGED',`역할 ${name}의 정책 또는 계정 권한이 변경되어 실행을 중단했습니다.`,403);
    for (const other of snapshot.definition?.roles?.[name]?.distinct_from || []) {
      if (snapshot.resolved_roles[other]?.principal_id === binding.principal_id) fail('WORKFLOW_ROLE_SEPARATION_REQUIRED',`역할 ${name}과 ${other}는 서로 다른 계정에 배정해야 합니다.`);
    }
  }
}
export const workflowRoleValues = (snapshot: Row): Record<string,string> => Object.fromEntries(Object.entries(snapshot.resolved_roles || {}).map(([name,value])=>[name,(value as Row).principal_id]));
export function workflowRoleApprovalBinding(row: Row, step: Row): Row | undefined {
  const snapshot = JSON.parse(row.execution_snapshot_json), role = workflowApprovalRole(snapshot.definition,step);
  if (!role) return undefined;
  assertWorkflowRoles(row.tenant_id,snapshot);
  const binding = snapshot.resolved_roles?.[role];
  if (!binding || binding.principal_id === snapshot.principal_id) fail('WORKFLOW_SELF_APPROVAL','실행 요청자와 다른 승인 담당자가 필요합니다.');
  return {run_id:row.id,step_id:step.id,role,...binding};
}
function approvalContext(approval: Row, principal: Principal): {row:Row;binding:Row} | null {
  const binding = approval.action?.workflow_role;
  if (!binding) return null;
  const row = getDb().prepare('SELECT * FROM workflow_runs WHERE tenant_id=? AND id=?').get(principal.tenantId,binding.run_id) as Row | undefined;
  if (!row || principal.agent || principal.tenantId !== approval.tenant_id) fail('RESOURCE_NOT_FOUND','승인 요청을 찾을 수 없습니다.',404);
  const snapshot = JSON.parse(row!.execution_snapshot_json), pinned = snapshot.resolved_roles?.[binding.role];
  const current = getActiveLocalAccount(principal.tenantId,principal.principalId);
  if (!current || config.authMode !== 'local') fail('RESOURCE_NOT_FOUND','승인 계정을 확인하세요.',404);
  const scope = AuthorizationService.resolveScope(current!);
  if (!pinned || pinned.principal_id !== binding.principal_id || pinned.policy_revision !== binding.policy_revision
    || ![snapshot.principal_id,pinned.principal_id].includes(principal.principalId)
    || !['execution_snapshot_json','inputs_json','outputs_json','step_state_json','evidence_refs_json','recovery_json']
      .every(field=>referencedResourcesVisible(scope,JSON.parse(row![field] || '{}')))) fail('RESOURCE_NOT_FOUND','승인 요청의 자료에 접근할 수 없습니다.',404);
  return {row:row!,binding};
}
export function workflowRoleApprovalVisible(approval: Row, principal: Principal): boolean {
  try { approvalContext(approval,principal); return true; } catch { return false; }
}
export function assertWorkflowRoleApproval(approval: Row, principal: Principal): void {
  const context = approvalContext(approval,principal);
  if (!context) return;
  const {row,binding} = context, snapshot = JSON.parse(row.execution_snapshot_json);
  assertWorkflowRoles(row.tenant_id,snapshot);
  const state = JSON.parse(row.step_state_json).find((state:Row)=>state.step_id === binding.step_id);
  const seconds = snapshot.definition?.timeouts?.instance_seconds;
  if (state?.deadline_at && Date.now() >= Date.parse(state.deadline_at)
    || seconds && Date.now() >= Date.parse(row.started_at || row.created_at) + seconds * 1000) fail('WORKFLOW_APPROVAL_DEADLINE','업무 흐름 또는 승인 단계의 기한이 지났습니다.',403);
  let owner:Principal | null = null;
  try { owner = snapshot.connection_id ? agentConnectionPrincipal(row.tenant_id,snapshot.connection_id) : getActiveLocalAccount(row.tenant_id,snapshot.principal_id); }
  catch { fail('WORKFLOW_AUTH_CHANGED','실행을 시작한 연결 또는 계정을 사용할 수 없습니다.',403); }
  if (!owner || AuthorizationService.resolveScope(owner).aclFingerprint !== snapshot.acl_fingerprint) fail('WORKFLOW_AUTH_CHANGED','실행 요청자의 현재 권한이 변경되었습니다.',403);
  const current = getActiveLocalAccount(row.tenant_id,principal.principalId);
  if (row.status !== 'running' || state?.status !== 'approval_required' || state.approval_id !== approval.id
    || !current || current.principalId !== binding.principal_id || !current.roles.includes(binding.required_role)) fail('WORKFLOW_APPROVER_REQUIRED','현재 배정된 승인자만 진행 중인 단계의 승인을 결정할 수 있습니다.',403);
}
export function canDecideWorkflowRoleApproval(approval: Row, principal: Principal): boolean {
  try { assertWorkflowRoleApproval(approval,principal); return true; } catch { return false; }
}
export function stopWorkflowRoleApprovals(row: Row, reason: string, stepIds?: Set<string>): void {
  const approvals = getDb().prepare(`SELECT id,action_json FROM approvals WHERE tenant_id=? AND status IN ('pending','approved')
    AND json_extract(action_json,'$.workflow_role.run_id')=?`).all(row.tenant_id,row.id) as Row[];
  for (const approval of approvals) {
    const binding = JSON.parse(approval.action_json).workflow_role;
    if (stepIds && !stepIds.has(binding.step_id)) continue;
    const at = nowIso();
    getDb().prepare("UPDATE approvals SET status='expired',expires_at=?,updated_at=? WHERE id=?").run(at,at,approval.id);
    appendAudit({tenantId:row.tenant_id,principalId:JSON.parse(row.execution_snapshot_json).principal_id,action:'workflow.approval.stop',resourceType:'approval',resourceId:approval.id,
      correlationId:row.id,details:{reason,run_id:row.id,step_id:binding.step_id}});
  }
}

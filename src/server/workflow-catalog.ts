import { getDb } from './db.js';
import { config } from './config.js';
import { listExecutors } from './agent-delegation.js';
import { getWorkflowInput } from './workflow-controls.js';
import { canAuthorWorkflow, canExecuteWorkflow, workflowDefinitionVisible, workflowPrincipal } from './workflow-access.js';
import { assertAgentWorkflowDefinition, assertWorkflowReadable, isDurableWorkflow, isRemoteWorkflowStep, workflowSnapshot } from './workflow-remote.js';
import { assertCoreRetryPolicy, hasStepExecutor, isCoreWorkflowStep, listWorkflowTools, requireWorkflowTool, workflowToolHash } from './workflow-runtime.js';
import { workflowInspectionSteps } from './workflow-map.js';
import { getWorkflowDefinition, WorkflowError, type WorkflowContext } from './workflows.js';
import { resolveWorkflowRoles } from './workflow-roles.js';

type Row = Record<string, any>;
type Query = { limit?: unknown; cursor?: unknown; q?: unknown; workflow_id?: unknown; status?: unknown };
export function workflowToolCatalog(context: WorkflowContext) {
  return { tools: listWorkflowTools(workflowPrincipal(context)).map(tool => {
    const schema = structuredClone(tool.inputSchema) as Row;
    const hidden = ['session_id','run_id','metadata','_meta','approval_id', ...((tool.core_tool || tool.name) === 'knowledge.propose_change' ? ['request_key'] : [])];
    for (const key of hidden) if (schema.properties) delete schema.properties[key];
    if (Array.isArray(schema.required)) schema.required = schema.required.filter((key: string) => !hidden.includes(key));
    return { name: tool.name, description: tool.description, core_tool: tool.core_tool || tool.name, risk_level: tool.risk_level,
      input_schema: schema, replay_policy: tool.replay_policy, binding_hash: workflowToolHash(tool),
      approval_required: !['R0','R1','R2'].includes(tool.risk_level) && (tool.core_tool || tool.name) !== 'knowledge.propose_change' };
  }) };
}
// Keyset pagination scans ACL-filtered rows before forming a page. Hidden rows
// never contribute titles, counts, or cursors in the response.
function page(query: Query, fetch: (date:string,id:string) => Row[], visible: (row:Row)=>boolean, present:(row:Row)=>Row) {
  const limit = Number(query.limit ?? 20);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new WorkflowError(400,'INVALID_ARGUMENT','limit는 1~100이어야 합니다.');
  let position = ['9999','~'];
  if (query.cursor) {
    try {
      const parsed = JSON.parse(Buffer.from(String(query.cursor),'base64url').toString());
      if (!Array.isArray(parsed) || parsed.length !== 2 || parsed.some(part => typeof part !== 'string' || part.length > 200)) throw new Error();
      position = parsed;
    } catch { throw new WorkflowError(400,'INVALID_CURSOR','목록을 처음부터 다시 조회하세요.'); }
  }
  const found: Row[] = [];
  while (found.length <= limit) {
    const rows = fetch(position[0],position[1]);
    if (!rows.length) break;
    for (const row of rows) {
      position = [row.created_at,row.id];
      if (visible(row)) found.push(row);
      if (found.length > limit) break;
    }
  }
  const more = found.length > limit, rows = found.slice(0,limit), last = rows.at(-1);
  return { items: rows.map(present), next_cursor: more && last ? Buffer.from(JSON.stringify([last.created_at,last.id])).toString('base64url') : null };
}

export function listWorkflows(context: WorkflowContext, query: Query) {
  const principal = workflowPrincipal(context), owner = principal.agent?.ownerId || principal.principalId;
  const q = String(query.q || '').slice(0,200).toLocaleLowerCase();
  return { ...page(query, (date,id) => getDb().prepare(`SELECT * FROM workflows WHERE tenant_id=? AND (created_by=? OR created_by IS NULL)
      AND (created_at<? OR (created_at=? AND id<?)) AND instr(lower(title || ' ' || description),?)>0 ORDER BY created_at DESC,id DESC LIMIT 200`)
      .all(context.tenantId,owner,date,date,id,q) as Row[], row => workflowDefinitionVisible(context,row), row => ({
        id: row.id,title:row.title,description:row.description,version:row.version,revision:row.revision,
        created_by:row.created_by,updated_at:row.updated_at || row.created_at,step_count:JSON.parse(row.definition_json).steps.length,
        editable:canAuthorWorkflow(principal) && row.created_by === owner,
      })), capabilities: { author:canAuthorWorkflow(principal), execute:config.authMode === 'local' && canExecuteWorkflow(principal) } };
}

export function workflowVersions(context: WorkflowContext, id: string, version?: string) {
  const current = getWorkflowDefinition(context.tenantId,id,context);
  if (!current) throw new WorkflowError(404,'WORKFLOW_NOT_FOUND','Workflow를 찾을 수 없습니다.');
  const rows = getDb().prepare('SELECT * FROM workflow_versions WHERE tenant_id=? AND workflow_id=? ORDER BY created_at DESC,version DESC')
    .all(context.tenantId,id) as Row[];
  const visible = rows.filter(row => workflowDefinitionVisible(context,row));
  if (version) {
    if (version === current.version) return current;
    const row = visible.find(item => item.version === version);
    if (!row) throw new WorkflowError(404,'WORKFLOW_NOT_FOUND','버전을 찾을 수 없습니다.');
    return { ...JSON.parse(row.definition_json),id,revision:row.revision,created_by:row.created_by,updated_at:row.created_at };
  }
  if (!visible.some(row => row.version === current.version)) visible.unshift({ ...current,created_at:current.updated_at });
  return { versions: visible.map(row => ({ version:row.version,revision:row.revision,created_at:row.created_at,actor_id:row.actor_id || row.created_by })) };
}

export function workflowReadiness(context: WorkflowContext, id: string) {
  const definition = getWorkflowDefinition(context.tenantId,id,context);
  if (!definition) throw new WorkflowError(404,'WORKFLOW_NOT_FOUND','Workflow를 찾을 수 없습니다.');
  const principal = workflowPrincipal(context), executors = listExecutors(principal).executors as Row[];
  let runtimeReason: string | null = null;
  if (principal.agent) {
    try { assertAgentWorkflowDefinition(definition); }
    catch (error) { runtimeReason = error instanceof Error ? error.message : '연결에서 지원하지 않는 단계입니다.'; }
  }
  let resolvedRoles:Row = {};
  if (isDurableWorkflow(definition)) {
    try { resolvedRoles = resolveWorkflowRoles(context.tenantId,principal.agent?.ownerId || principal.principalId,definition); }
    catch(error) { runtimeReason = error instanceof Error ? error.message : '역할 담당자를 확인하세요.'; }
  }
  const steps = workflowInspectionSteps(definition.steps as Row[]).map((step: Row) => {
    if (isCoreWorkflowStep(step)) {
      try { assertCoreRetryPolicy(step, requireWorkflowTool(principal, step.tool)); return { step_id: step.id, ready: true, reason: '현재 권한으로 내장 도구 사용 가능' }; }
      catch (error) { return { step_id: step.id, ready: false, reason: error instanceof Error ? error.message : '내장 도구를 사용할 수 없습니다.' }; }
    }
    if (isRemoteWorkflowStep(step)) {
      const args = step.type === 'tool' ? step.inputs : step;
      const matches = executors.filter(executor => executor.enabled && executor.profile === (args.profile || args.agent || args.target_profile)
        && (!args.executor_id || args.executor_id === executor.id));
      const ready = (!principal.agent || principal.agent.scopes.includes('tasks:execute')) && matches.length === 1 && matches[0].state === 'ready' && matches[0].modes.includes(args.mode)
        && (!args.executor_revision || args.executor_revision === matches[0].revision);
      return { step_id:step.id,ready,reason:ready ? '실행기 연결됨' : '실행기가 연결되지 않았거나 설정이 변경되었습니다.' };
    }
    const supported = isDurableWorkflow(definition) && ['manual','approval','wait','condition','map'].includes(step.type) || hasStepExecutor(step);
    return { step_id:step.id,ready:supported,reason:supported ? '사용 가능' : '이 단계의 실행기가 설치되지 않았습니다.' };
  });
  return { ready:config.authMode === 'local' && canExecuteWorkflow(principal) && !runtimeReason && steps.every(step => step.ready), steps, resolved_roles:resolvedRoles, ...(runtimeReason ? { reason:runtimeReason } : {}) };
}

export function listWorkflowRuns(context: WorkflowContext, query: Query) {
  const principal = workflowPrincipal(context), owner = principal.agent?.ownerId || principal.principalId;
  return page(query, (date,id) => getDb().prepare(`SELECT * FROM workflow_runs WHERE tenant_id=? AND json_extract(execution_snapshot_json,'$.principal_id')=?
    AND (?='' OR workflow_id=?) AND (?='' OR status=?) AND (created_at<? OR (created_at=? AND id<?)) ORDER BY created_at DESC,id DESC LIMIT 200`)
    .all(context.tenantId,owner,String(query.workflow_id||''),String(query.workflow_id||''),String(query.status||''),String(query.status||''),date,date,id) as Row[],
    row => { try { assertWorkflowReadable(context,row); return true; } catch { return false; } }, row => ({
      id:row.id,workflow_id:row.workflow_id,workflow_title:workflowSnapshot(row).definition?.title || row.workflow_id,
      workflow_version:row.workflow_version,status:row.status,created_at:row.created_at,updated_at:row.updated_at,
      pending_failure_count:(JSON.parse(row.step_state_json) as Row[]).filter(state => state.status === 'waiting_resolution').length,
    }));
}

export function listWorkflowInputs(context: WorkflowContext, query: Query) {
  const principal = workflowPrincipal(context);
  if (principal.agent || config.authMode !== 'local') return { items:[],next_cursor:null };
  return page(query, (date,id) => getDb().prepare(`SELECT r.created_at,r.id || ':' || json_extract(s.value,'$.step_id') AS id,r.id AS run_id,
    json_extract(s.value,'$.step_id') AS step_id FROM workflow_runs r,json_each(r.step_state_json) s
    WHERE r.tenant_id=? AND r.status='running' AND json_extract(s.value,'$.status')='waiting_input'
    AND json_extract(s.value,'$.assignee_id')=? AND (r.created_at<? OR (r.created_at=? AND r.id || ':' || json_extract(s.value,'$.step_id')<?))
    ORDER BY r.created_at DESC,id DESC LIMIT 200`).all(context.tenantId,principal.principalId,date,date,id) as Row[],
    row => { try { row.input = getWorkflowInput(context,row.run_id,row.step_id); return true; } catch { return false; } }, row => ({ ...row.input,
      received:!!getDb().prepare("SELECT 1 FROM workflow_signals WHERE tenant_id=? AND run_id=? AND step_id=? AND kind='input'").get(context.tenantId,row.run_id,row.step_id) }));
}

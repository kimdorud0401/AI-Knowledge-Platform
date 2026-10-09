import type { EffectiveScope, Principal } from '../shared/types.js';
import { result } from './mcp/result.js';
import { listWorkflows, listWorkflowRuns, workflowReadiness, workflowVersions, workflowToolCatalog } from './workflow-catalog.js';
import { submitWorkflowSignal } from './workflow-controls.js';
import { listWorkflowRolePolicies } from './workflow-roles.js';
import { assertAgentWorkflowDefinition } from './workflow-remote.js';
import { cancelWorkflowRun, createWorkflowDefinition, getWorkflowDefinition, getWorkflowRun, resumeWorkflowRun,
  startWorkflowRun, updateWorkflowDefinition, validateWorkflowDefinition, WorkflowError, type JsonRecord } from './workflows.js';

const identifier = { type: 'string', minLength: 1, maxLength: 200 };
const requestKey = { type: 'string', pattern: '^[\\w.:-]{8,128}$' };
const page = { limit: { type: 'integer', minimum: 1, maximum: 100 }, cursor: { type: 'string', maxLength: 1024 } };
export const workflowMutatingTools = new Set(['workflow.create','workflow.update','workflow.start','workflow.resume','workflow.cancel','workflow.send_event']);
function tool(name: string, description: string, properties: JsonRecord, required: string[] = []) {
  const mutating = workflowMutatingTools.has(name);
  return { name, description, version: '1.1.0', category: 'Workflow', phase: 'MVP', risk_level: mutating ? 'R2' : 'R1',
    required_scopes: [name === 'workflow.create' || name === 'workflow.update' ? 'workflow.write' : mutating ? 'workflow.execute' : 'workflow.read'],
    approval_mode: 'none', // Each external-action step owns its approval and exact argument/executor binding.
    inputSchema: { $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object', additionalProperties: false,
      properties: { ...properties, session_id: identifier }, required },
    outputSchema: { type: 'object', required: ['status','summary','data','invocation_id'], properties: {
      status: { type: 'string' }, summary: { type: 'string' }, data: {}, invocation_id: { type: 'string' },
    }, additionalProperties: true } };
}
export const workflowMcpTools = [
  tool('workflow.list', '현재 자료 권한으로 읽을 수 있는 내 업무 흐름과 공통 템플릿을 페이지별로 조회합니다.', { ...page, q: { type: 'string', maxLength: 200 } }),
  tool('workflow.list_tools', 'Workflow의 core 단계로 실행할 수 있는 내장 도구·입력 형식·승인 및 재개 정책을 현재 권한으로 조회합니다.', {}),
  tool('workflow.list_role_policies', 'Workflow에 배정할 수 있는 역할 정책과 현재 revision을 조회합니다. Agent는 역할 정책을 변경하거나 사람 승인을 대신할 수 없습니다.', {}),
  tool('workflow.get', '업무 흐름의 현재 정의·revision 또는 지정한 불변 버전을 조회합니다.', { workflow_id: identifier, version: identifier }, ['workflow_id']),
  tool('workflow.list_versions', '업무 흐름의 변경 버전·revision·작성자를 조회합니다.', { workflow_id: identifier }, ['workflow_id']),
  tool('workflow.readiness', '업무 흐름의 단계와 등록된 원격 실행기의 준비 상태를 조회합니다.', { workflow_id: identifier }, ['workflow_id']),
  tool('workflow.validate', '저장하기 전에 업무 흐름 정의의 형식·의존성·입력 스키마를 검사합니다.', { definition: { type: 'object' } }, ['definition']),
  tool('workflow.create', '소유자의 개인 업무 흐름을 만듭니다. Agent 연결에는 workflows:write와 중복 방지 키가 필요합니다.',
    { definition: { type: 'object' }, request_key: requestKey }, ['definition','request_key']),
  tool('workflow.update', '기준 revision이 일치할 때 더 높은 버전을 저장합니다. 기존 정의와 실행은 보존합니다.',
    { workflow_id: identifier, definition: { type: 'object' }, revision: identifier, request_key: requestKey }, ['workflow_id','definition','revision','request_key']),
  tool('workflow.start', '원격 실행기·내장 도구·조건·대기·사용자 입력으로 구성한 영속 업무 흐름을 시작합니다. 승인 대상 도구는 사람 승인을, 지식 변경은 사실 검증을 거칩니다. 로컬 실행기와 배포는 별도 경로를 사용합니다.',
    { workflow_id: identifier, inputs: { type: 'object' }, definition_revision: identifier, plan_id: identifier,
      evidence_references: { type: 'array' }, request_key: requestKey }, ['workflow_id','request_key']),
  tool('workflow.get_status', '업무 흐름의 저장된 진행 상태·고정 정의·실제 결과를 현재 자료 범위에서 조회합니다.', { workflow_instance_id: identifier }, ['workflow_instance_id']),
  tool('workflow.list_runs', '소유자의 업무 흐름 실행 기록을 현재 자료 범위에서 페이지별로 조회합니다.', { ...page, workflow_id: identifier, status: { enum: ['planned','running','verifying','completed','failed','compensated','cancelled'] } }),
  tool('workflow.resume', '저장된 영속 업무 흐름을 현재 연결 권한으로 재개합니다. Agent는 자신이 시작한 실행만 재개할 수 있습니다.',
    { workflow_instance_id: identifier, approval_id: identifier }, ['workflow_instance_id']),
  tool('workflow.cancel', '자신이 시작한 영속 업무 흐름과 대기·실행 중인 하위 작업을 취소합니다. 이미 수행한 외부 변경을 되돌리지는 않습니다.',
    { workflow_instance_id: identifier }, ['workflow_instance_id']),
  tool('workflow.send_event', '대기 단계에 종류·연결 값·스키마가 일치하는 이벤트를 제출합니다. 사용자 입력이나 승인을 대신하지 않습니다.',
    { workflow_instance_id: identifier, step_id: identifier, event_type: { type: 'string', minLength: 1, maxLength: 256 },
      correlation: { type: 'string', minLength: 1, maxLength: 1024 }, data: { type: 'object' }, request_key: requestKey },
    ['workflow_instance_id','step_id','event_type','correlation','data','request_key']),
];

export function executeWorkflowMcpTool(name: string, args: JsonRecord, principal: Principal, scope: EffectiveScope, invocationId: string): JsonRecord | null {
  const context = { tenantId: scope.tenantId, principalId: scope.principalId, principal, correlationId: invocationId, remoteOnly: true };
  const workflowId = String(args.workflow_id || ''), runId = String(args.workflow_instance_id || '');
  let data: unknown;
  switch (name) {
    case 'workflow.list': data = listWorkflows(context,args); break;
    case 'workflow.get':
      data = args.version ? workflowVersions(context,workflowId,String(args.version)) : getWorkflowDefinition(scope.tenantId,workflowId,context);
      if (!data) throw new WorkflowError(404,'WORKFLOW_NOT_FOUND','Workflow를 찾을 수 없습니다.');
      break;
    case 'workflow.list_tools': data = workflowToolCatalog(context); break;
    case 'workflow.list_role_policies': data = listWorkflowRolePolicies(principal); break;
    case 'workflow.list_versions': data = workflowVersions(context,workflowId); break;
    case 'workflow.readiness': data = workflowReadiness(context,workflowId); break;
    case 'workflow.validate': data = validateWorkflowDefinition(args.definition as JsonRecord); break;
    case 'workflow.create': data = createWorkflowDefinition(context,args.definition as JsonRecord,String(args.request_key)); break;
    case 'workflow.update': data = updateWorkflowDefinition(context,workflowId,args.definition as JsonRecord,String(args.revision),String(args.request_key)); break;
    case 'workflow.start': data = startWorkflowRun(context,workflowId,args); break;
    case 'workflow.get_status':
      data = getWorkflowRun(scope.tenantId,runId,context);
      if (!data) throw new WorkflowError(404,'WORKFLOW_RUN_NOT_FOUND','Workflow 실행을 찾을 수 없습니다.');
      break;
    case 'workflow.list_runs': data = listWorkflowRuns(context,args); break;
    case 'workflow.resume': {
      const run = getWorkflowRun(scope.tenantId,runId,context);
      if (!run?.definition) throw new WorkflowError(404,'WORKFLOW_RUN_NOT_FOUND','Workflow 실행을 찾을 수 없습니다.');
      assertAgentWorkflowDefinition(run.definition as JsonRecord);
      data = resumeWorkflowRun(context,runId,args); break;
    }
    case 'workflow.cancel': data = cancelWorkflowRun(context,runId); break;
    case 'workflow.send_event':
      data = submitWorkflowSignal(context,runId,String(args.step_id),'event',{
        event_type: args.event_type, correlation: args.correlation, data: args.data, request_key: args.request_key,
      }); break;
    default: return null;
  }
  return result('업무 흐름 요청을 처리했습니다. 실행 상태와 검증 결과는 data를 확인하세요.',data,invocationId);
}

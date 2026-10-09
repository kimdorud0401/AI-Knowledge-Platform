import type { EffectiveScope, Principal } from '../shared/types.js';
import { AuthorizationService } from './authz.js';
import { config } from './config.js';
import { getActiveLocalAccount } from './local-auth.js';
import { referencedResourcesVisible } from './task-runtime.js';
import { TaskRuntimeError } from './task-control.js';
import type { WorkflowContext } from './workflows.js';

type Row = Record<string, any>;
export function workflowPrincipal(context: WorkflowContext): Principal {
  const principal = context.principal || (config.authMode === 'local' ? getActiveLocalAccount(context.tenantId, context.principalId) : null);
  if (!principal) throw new TaskRuntimeError('WORKFLOW_ACCOUNT_REQUIRED', '현재 로그인 계정을 확인하세요.', 403);
  return principal;
}
export function canAuthorWorkflow(principal: Principal): boolean {
  return !principal.agent && principal.roles.some((role) => ['knowledge-curator','knowledge-admin','admin','platform-admin'].includes(role));
}
export function workflowDefinitionVisible(context: WorkflowContext, row: Row): boolean {
  return workflowDefinitionVisibleToScope(AuthorizationService.resolveScope(workflowPrincipal(context)), row);
}
export function workflowDefinitionVisibleToScope(scope: EffectiveScope, row: Row): boolean {
  if (row.created_by && row.created_by !== (scope.aclPrincipalId || scope.principalId)) return false;
  return referencedResourcesVisible(scope, JSON.parse(row.definition_json));
}
export function assertWorkflowDefinitionReadable(context: WorkflowContext, row: Row): void {
  if (!workflowDefinitionVisible(context, row)) throw new TaskRuntimeError('RESOURCE_NOT_FOUND', 'Workflow 정의를 찾을 수 없습니다.', 404);
}
export function assertWorkflowAuthor(context: WorkflowContext, row?: Row): Principal {
  const principal = workflowPrincipal(context);
  if (!canAuthorWorkflow(principal)) throw new TaskRuntimeError('WORKFLOW_PERMISSION_DENIED', 'Workflow를 저장하려면 지식 관리 권한이 필요합니다.', 403);
  if (row) {
    assertWorkflowDefinitionReadable(context, row);
    if (!row.created_by || row.created_by !== principal.principalId) throw new TaskRuntimeError('WORKFLOW_TEMPLATE_READ_ONLY', '공통 템플릿은 복사해서 저장하세요.', 403);
  }
  return principal;
}

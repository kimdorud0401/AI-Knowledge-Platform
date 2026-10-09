import type { JsonRecord, WorkflowContext } from './workflows.js';
import type { Principal } from '../shared/types.js';
import { sha256 } from './id.js';
import { TaskRuntimeError } from './task-control.js';

export type StepExecutor = (context: WorkflowContext, step: JsonRecord, inputs: JsonRecord) => unknown;
const executors = new Map<string, StepExecutor>();
export const hasStepExecutor = (step: JsonRecord): boolean => executors.has(stepRuntimeKey(step));

export function stepRuntimeKey(step: JsonRecord): string {
  return `${step.type}:${String(step.tool || step.connector || step.agent || '')}`;
}

/** Trusted server-side registration only. Request payloads cannot install executors. */
export function registerStepExecutor(key: string, execute: StepExecutor): () => void {
  if (executors.has(key)) throw new Error(`Step executor already registered: ${key}`);
  executors.set(key, execute);
  return () => { if (executors.get(key) === execute) executors.delete(key); };
}

export function executeRegisteredStep(context: WorkflowContext, step: JsonRecord, inputs: JsonRecord): unknown {
  const executor = executors.get(stepRuntimeKey(step));
  if (!executor) throw new Error(`WORKFLOW_RUNTIME_UNAVAILABLE: ${stepRuntimeKey(step)}`);
  const output = executor(context, step, inputs);
  if (output instanceof Promise) throw new Error('WORKFLOW_ASYNC_RUNTIME_UNSUPPORTED');
  if (output === undefined) throw new Error('WORKFLOW_RUNTIME_RESULT_MISSING');
  return output;
}

export type WorkflowTool = JsonRecord & { name: string; core_tool?: string; inputSchema: object;
  risk_level: string; required_scopes: string[]; replay_policy: 'read' | 'verified' | 'manual' };
let coreTools: (principal: Principal) => WorkflowTool[] = () => [];
/** Installed by the governed MCP gateway. Definitions cannot register code. */
export function bindWorkflowTools(provider: typeof coreTools): void { coreTools = provider; }
export const isCoreWorkflowStep = (step: JsonRecord): boolean => step.type === 'tool' && step.runtime === 'core';
const canonical = (value: any): string => Array.isArray(value) ? `[${value.map(canonical).join(',')}]`
  : value && typeof value === 'object' ? `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}` : JSON.stringify(value);
export function workflowToolHash(tool: WorkflowTool): string {
  return sha256(canonical({ name: tool.name, core: tool.core_tool || tool.name, version: tool.version || null,
    input: tool.inputSchema, output: tool.outputSchema, risk: tool.risk_level, scopes: tool.required_scopes,
    replay: tool.replay_policy, preset: tool.preset_arguments || {}, alias: tool.alias_binding_hash || null }));
}
export const listWorkflowTools = (principal: Principal): WorkflowTool[] => coreTools(principal);
export function requireWorkflowTool(principal: Principal, name: string, pinnedHash?: string): WorkflowTool {
  const tool = coreTools(principal).find(tool => tool.name === name);
  if (!tool) throw new TaskRuntimeError('WORKFLOW_TOOL_UNAVAILABLE', `현재 권한으로 실행할 수 없는 Workflow 도구입니다: ${name}`, 403);
  if (pinnedHash && workflowToolHash(tool) !== pinnedHash) throw new TaskRuntimeError('WORKFLOW_TOOL_CHANGED', '도구 정의나 별칭 설정이 변경되었습니다. 새 실행으로 제출하세요.', 409);
  return tool;
}
export function pinWorkflowTools(principal: Principal, steps: JsonRecord[]): Record<string, string> {
  return Object.fromEntries(steps.filter(isCoreWorkflowStep).map(step => {
    const tool = requireWorkflowTool(principal, String(step.tool));
    assertCoreRetryPolicy(step, tool);
    return [String(step.tool), workflowToolHash(tool)];
  }));
}
export function assertCoreRetryPolicy(step: JsonRecord, tool: WorkflowTool): void {
  if (step.retry !== undefined && tool.replay_policy !== 'read') throw new TaskRuntimeError('WORKFLOW_RETRY_UNSAFE', '자동 재시도는 읽기 전용 내장 도구에만 설정할 수 있습니다.', 400);
}
export function coreWorkflowDefinitionErrors(steps: JsonRecord[]): string[] {
  const errors: string[] = [];
  for (const step of steps) {
    if (!isCoreWorkflowStep(step)) continue;
    const at = `/steps/${String(step.id)}`;
    if (step.timeout_seconds !== undefined && (!Number.isInteger(step.timeout_seconds) || Number(step.timeout_seconds) < 1 || Number(step.timeout_seconds) > 31_536_000)) errors.push(`${at}/timeout_seconds must be 1 second to 1 year`);
    if (typeof step.tool !== 'string' || !/^[a-zA-Z][\w.-]{0,127}$/u.test(step.tool)) errors.push(`${at}/tool must be a fixed catalog name`);
    if (['file','artifact','credential_refs','credentials','arguments','approval_policy'].some(key => step[key] != null)
      || step.compensation != null && step.compensation !== 'manual') errors.push(`${at} core tools use gateway authorization and cannot execute local effects or automatic compensation`);
    if (step.inputs && typeof step.inputs === 'object' && ['session_id','run_id','metadata','_meta','approval_id'].some(key => key in (step.inputs as object))) {
      errors.push(`${at}/inputs cannot supply session, run, approval or transport metadata`);
    }
  }
  return errors;
}

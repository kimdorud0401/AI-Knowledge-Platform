import { TaskRuntimeError } from './task-control.js';
import { isCoreWorkflowStep } from './workflow-runtime.js';
import type { JsonRecord } from './workflows.js';

export const WORKFLOW_RETRY_ERRORS = ['DELEGATION_LEASE_EXPIRED', 'DELEGATION_EXPIRED', 'AGENT_REPORTED_FAILURE'] as const;
export const WORKFLOW_CORE_RETRY_ERRORS = ['MODEL_TIMEOUT', 'MODEL_CONNECTION_FAILED'] as const;
const transientErrors = WORKFLOW_RETRY_ERRORS.slice(0, 2);
const record = (value: unknown): value is JsonRecord => value !== null && typeof value === 'object' && !Array.isArray(value);

export function workflowRetryPolicy(step: JsonRecord) {
  const value = record(step.retry) ? step.retry : {};
  return { max_attempts: Number(value.max_attempts ?? 1), backoff_seconds: Number(value.backoff_seconds ?? 30),
    retryable_errors: (value.retryable_errors ?? (isCoreWorkflowStep(step) ? WORKFLOW_CORE_RETRY_ERRORS : transientErrors)) as string[] };
}

/** Retry settings never grant permission to replay an external or local effect. */
export function workflowRetryDefinitionErrors(steps: JsonRecord[]): string[] {
  const errors: string[] = [];
  for (const step of steps) {
    if (step.retry === undefined) continue;
    const at = `/steps/${String(step.id)}/retry`, value = step.retry;
    const args = step.type === 'tool' ? (record(step.inputs) ? step.inputs : record(step.arguments) ? step.arguments : {}) : step;
    const core = isCoreWorkflowStep(step), allowed = core ? WORKFLOW_CORE_RETRY_ERRORS : WORKFLOW_RETRY_ERRORS;
    if ((!core && (!(step.type === 'agent' && step.runtime === 'remote' || step.type === 'tool' && step.tool === 'agent.delegate')
      || args.mode !== 'analysis')) || step.approval_policy != null) {
      errors.push(`${at} requires a read-only core tool or analysis-only remote step without an approval policy`);
    }
    if (!record(value)) { errors.push(`${at} must be an object`); continue; }
    if (Object.keys(value).some(key => !['max_attempts', 'backoff_seconds', 'retryable_errors'].includes(key))) errors.push(`${at} contains unsupported settings`);
    if (value.max_attempts !== undefined && (!Number.isInteger(value.max_attempts) || Number(value.max_attempts) < 1 || Number(value.max_attempts) > 10)) errors.push(`${at}/max_attempts must be 1..10, including the first attempt`);
    if (value.backoff_seconds !== undefined && (!Number.isInteger(value.backoff_seconds) || Number(value.backoff_seconds) < 0 || Number(value.backoff_seconds) > 86400)) errors.push(`${at}/backoff_seconds must be 0..86400`);
    if (value.retryable_errors !== undefined && (!Array.isArray(value.retryable_errors)
      || value.retryable_errors.length > allowed.length || new Set(value.retryable_errors).size !== value.retryable_errors.length
      || value.retryable_errors.some(code => !(allowed as readonly unknown[]).includes(code)))) errors.push(`${at}/retryable_errors must contain supported, unique failure codes for this step`);
  }
  return errors;
}

/** Created only after reading a terminal, bound core Task; read safety comes from the pinned gateway catalog. */
export class WorkflowCoreStepFailure extends TaskRuntimeError {
  constructor(public readonly taskId: string, public readonly failureCode: string, public readonly retrySafe: boolean, detail: string) {
    super('WORKFLOW_TOOL_FAILED', detail, 409);
  }
}

/** Created only from a bound, terminal task record; an Agent cannot select this code in its report. */
export class WorkflowRemoteStepFailure extends TaskRuntimeError {
  constructor(public readonly taskId: string, public readonly failureCode: string, public readonly result: JsonRecord = {}) {
    super('WORKFLOW_REMOTE_STEP_FAILED', `원격 작업이 실패했습니다 (${failureCode}).`, 409);
  }
  get safeAnalysisFailure(): boolean { return (WORKFLOW_RETRY_ERRORS as readonly string[]).includes(this.failureCode); }
}

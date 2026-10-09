import type { JsonRecord, WorkflowContext } from './workflows.js';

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

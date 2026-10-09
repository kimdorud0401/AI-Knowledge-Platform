import { AsyncLocalStorage } from 'node:async_hooks';
import { getDb } from './db.js';

export class TaskRuntimeError extends Error {
  constructor(public readonly code: string, message: string, public readonly status = 400) { super(message); }
}
type Execution = { taskId: string; tenantId: string; token: string; assertContext?: () => void };
const execution = new AsyncLocalStorage<Execution>();
export const currentTaskId = () => execution.getStore()?.taskId;
export function withTaskExecution<T>(context: Execution, run: () => Promise<T>): Promise<T> { return execution.run(context, run); }
/** Called again inside a transaction before a cooperative task commits changes. */
export function assertTaskActive(): void {
  const current = execution.getStore();
  if (!current) return;
  const row = getDb().prepare('SELECT status,execution_token FROM tasks WHERE tenant_id=? AND id=?').get(current.tenantId, current.taskId);
  if (!row || row.status !== 'running' || row.execution_token !== current.token) throw new TaskRuntimeError('TASK_CANCELLED', '작업이 취소되었거나 실행 권한이 종료되었습니다.', 409);
  current.assertContext?.();
}

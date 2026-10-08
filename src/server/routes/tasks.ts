import type { Express } from 'express';
import { context } from '../http/context.js';
import { callTool, getToolCatalog } from '../mcp.js';
import { getTaskRecord, listTasks, taskResult, taskView } from '../task-runtime.js';
import { TaskRuntimeError } from '../task-control.js';
import { sanitizeToolCallResult } from '../secrets.js';
import { buildTaskReport, taskReportMarkdown } from '../../shared/task-report.js';

export function registerTaskRoutes(app: Express): void {
  app.get('/api/v1/tasks', (req, res, next) => {
    try {
      if (Object.keys(req.query).some((key) => !['limit','cursor','status'].includes(key)) || Object.values(req.query).some((value) => typeof value !== 'string')) throw new TaskRuntimeError('INVALID_ARGUMENT', '작업 조회 조건을 확인하세요.');
      const { principal, scope } = context(res);
      res.json({ ...listTasks(principal, scope, { limit: req.query.limit === undefined ? undefined : Number(req.query.limit), cursor: req.query.cursor as string | undefined, status: req.query.status as string | undefined }),
        can_submit: getToolCatalog(principal).some((tool) => tool.name === 'task.submit') });
    } catch (error) { next(error); }
  });
  app.post('/api/v1/tasks', async (req, res, next) => {
    try {
      if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) throw new TaskRuntimeError('INVALID_ARGUMENT', '작업 입력이 필요합니다.');
      const { principal, scope } = context(res);
      const result = await callTool('task.submit', { ...req.body, request_key: req.body.request_key || req.header('idempotency-key') }, principal, scope);
      res.status(202).json(result.data);
    } catch (error) { next(error); }
  });
  app.get('/api/v1/tasks/:id', (req, res, next) => {
    try { const { principal, scope } = context(res); res.json(taskView(getTaskRecord(principal, scope, String(req.params.id)))); }
    catch (error) { next(error); }
  });
  const resultWithReport = (res: Parameters<typeof context>[0], taskId: string) => {
    const { principal, scope } = context(res);
    const result = sanitizeToolCallResult(scope.tenantId, taskResult(principal, scope, taskId)) as Record<string, any>;
    return { ...result, report: buildTaskReport(result) };
  };
  app.get('/api/v1/tasks/:id/result', (req, res, next) => {
    try { res.json(resultWithReport(res, String(req.params.id))); } catch (error) { next(error); }
  });
  app.get('/api/v1/tasks/:id/export', (req, res, next) => {
    try {
      if (Object.keys(req.query).some((key) => key !== 'format') || req.query.format !== undefined && typeof req.query.format !== 'string') throw new TaskRuntimeError('INVALID_ARGUMENT', '내보내기 형식을 확인하세요.');
      const format = req.query.format || 'markdown';
      if (!['markdown','json'].includes(String(format))) throw new TaskRuntimeError('INVALID_ARGUMENT', '지원하는 내보내기 형식은 markdown과 json입니다.');
      const result = resultWithReport(res, String(req.params.id));
      res.setHeader('Cache-Control', 'no-store');
      res.attachment(`task-result.${format === 'markdown' ? 'md' : 'json'}`);
      if (format === 'markdown') res.type('text/markdown').send(taskReportMarkdown(result.report));
      else res.type('application/json').send(JSON.stringify(result, null, 2));
    } catch (error) { next(error); }
  });
  for (const action of ['cancel','retry']) app.post(`/api/v1/tasks/:id/${action}`, async (req, res, next) => {
    try {
      if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body) || Object.keys(req.body).some((key) => !['session_id','request_key'].includes(key))) throw new TaskRuntimeError('INVALID_ARGUMENT', '작업 요청 형식을 확인하세요.');
      const { principal, scope } = context(res);
      const task = getTaskRecord(principal, scope, String(req.params.id));
      const args = { task_id: task.id, ...(task.principal_id === principal.principalId && task.session_id ? { session_id: task.session_id } : {}),
        ...(action === 'retry' ? { request_key: req.body.request_key || req.header('idempotency-key') } : {}) };
      const result = await callTool(`task.${action}`, args, principal, scope);
      res.status(action === 'retry' ? 202 : 200).json(result.data);
    } catch (error) { next(error); }
  });
  app.post('/api/v1/runs', async (req, res, next) => {
    try {
      if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) throw new TaskRuntimeError('INVALID_ARGUMENT', '실행 입력이 필요합니다.');
      const { principal, scope } = context(res); const result = await callTool('run.start', req.body, principal, scope); res.status(201).json(result.data);
    }
    catch (error) { next(error); }
  });
  app.get('/api/v1/runs/:id', async (req, res, next) => {
    try { const { principal, scope } = context(res); const result = await callTool('run.status', { run_id: String(req.params.id), ...(req.query.session_id ? { session_id: String(req.query.session_id) } : {}) }, principal, scope); res.json(result.data); }
    catch (error) { next(error); }
  });
  app.post('/api/v1/runs/:id/complete', async (req, res, next) => {
    try {
      if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) throw new TaskRuntimeError('INVALID_ARGUMENT', '실행 완료 입력이 필요합니다.');
      const { principal, scope } = context(res); const result = await callTool('run.complete', { ...req.body, run_id: String(req.params.id) }, principal, scope); res.json(result.data);
    }
    catch (error) { next(error); }
  });
}

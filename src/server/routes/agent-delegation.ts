import type { Express, Request, Response } from 'express';
import { claimDelegation, completeDelegation, heartbeatDelegation, listExecutors, saveExecutor } from '../agent-delegation.js';
import { config } from '../config.js';
import { context } from '../http/context.js';
import { callTool } from '../mcp.js';
import { TaskRuntimeError } from '../task-control.js';

function sameOrigin(req: Request, res: Response): void {
  if (context(res).principal.agent) return;
  const origin = new URL(config.publicOrigin || config.oidcRedirectUri || `${req.protocol}://${req.get('host')}`).origin;
  if (req.header('origin') !== origin) throw new TaskRuntimeError('ORIGIN_DENIED', '로그인한 사이트에서 요청하세요.', 403);
}
export function registerAgentDelegationRoutes(app: Express): void {
  app.get('/api/v1/agent-executors', (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    try { res.json(listExecutors(context(res).principal)); } catch (error) { next(error); }
  });
  app.post('/api/v1/agent-executors', (req, res, next) => {
    try { sameOrigin(req, res); res.status(201).json(saveExecutor(context(res).principal, req.body)); } catch (error) { next(error); }
  });
  app.patch('/api/v1/agent-executors/:id', (req, res, next) => {
    try { sameOrigin(req, res); res.json(saveExecutor(context(res).principal, req.body, String(req.params.id))); } catch (error) { next(error); }
  });
  app.post('/api/v1/agent-delegations', async (req, res, next) => {
    try {
      sameOrigin(req, res);
      if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) throw new TaskRuntimeError('INVALID_ARGUMENT', '작업 입력이 필요합니다.');
      const { principal, scope } = context(res);
      const output = await callTool('agent.delegate', { ...req.body, request_key: req.body.request_key || req.header('idempotency-key') }, principal, scope);
      res.status(output.status === 'approval_required' ? 200 : 202).json(output);
    } catch (error) { next(error); }
  });
  for (const [action, handler] of Object.entries({ claim: claimDelegation, heartbeat: heartbeatDelegation, complete: completeDelegation })) {
    app.post(`/api/v1/agent-executors/:id/${action}`, (req, res, next) => {
      res.setHeader('Cache-Control', 'no-store');
      try { res.json(handler(context(res).principal, String(req.params.id), req.body)); } catch (error) { next(error); }
    });
  }
}

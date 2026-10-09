import type { Express, Request, Response } from 'express';
import { config } from '../config.js';
import { context } from '../http/context.js';
import { TaskRuntimeError } from '../task-control.js';
import { getWorkflowInput, submitWorkflowSignal } from '../workflow-controls.js';
import { submitWorkflowFailureDecision } from '../workflow-failures.js';

function actor(res: Response) {
  const { principal, scope, correlationId } = context(res);
  return { principal, tenantId: scope.tenantId, principalId: scope.principalId, correlationId };
}
function sameOrigin(req: Request, res: Response) {
  if (context(res).principal.agent) return;
  const origin = new URL(config.publicOrigin || config.oidcRedirectUri || `${req.protocol}://${req.get('host')}`).origin;
  if (req.header('origin') !== origin) throw new TaskRuntimeError('ORIGIN_DENIED', '로그인한 사이트에서 요청하세요.', 403);
}
export function registerWorkflowControlRoutes(app: Express): void {
  app.post('/api/v1/workflow-runs/:id/steps/:stepId/failure-decision', (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      sameOrigin(req, res);
      res.json(submitWorkflowFailureDecision(actor(res), String(req.params.id), String(req.params.stepId), req.body));
    } catch (error) { next(error); }
  });
  app.get('/api/v1/workflow-runs/:id/steps/:stepId/input', (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    try { res.json(getWorkflowInput(actor(res), String(req.params.id), String(req.params.stepId))); } catch (error) { next(error); }
  });
  app.post('/api/v1/workflow-runs/:id/steps/:stepId/input', (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      sameOrigin(req, res);
      res.status(202).json(submitWorkflowSignal(actor(res), String(req.params.id), String(req.params.stepId), 'input', req.body));
    } catch (error) { next(error); }
  });
  app.post('/api/v1/workflow-runs/:id/steps/:stepId/events', (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      sameOrigin(req, res);
      res.status(202).json(submitWorkflowSignal(actor(res), String(req.params.id), String(req.params.stepId), 'event', req.body));
    } catch (error) { next(error); }
  });
}

import type { Express } from 'express';
import { context } from '../http/context.js';
import { getModelSettings, listLocalModels, saveModelSettings, testModelConnection } from '../model-settings.js';
import { assertWorkflowOrigin } from './workflow-catalog.js';

export function registerModelSettingsRoutes(app: Express) {
  app.post('/api/v1/model-settings/local-models', async (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      assertWorkflowOrigin(req, res);
      const {principal, scope} = context(res);
      res.json(await listLocalModels(principal, scope, req.body));
    } catch (error) { next(error); }
  });
  app.post('/api/v1/model-settings/:kind/test', async (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      assertWorkflowOrigin(req, res);
      const {principal, scope, correlationId} = context(res);
      res.json(await testModelConnection(principal, scope, String(req.params.kind), req.body, correlationId));
    } catch (error) {next(error);}
  });
  app.get('/api/v1/model-settings', (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    try { const {principal, scope} = context(res); res.json(getModelSettings(principal, scope)); } catch (error) { next(error); }
  });
  app.patch('/api/v1/model-settings/:kind', (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      assertWorkflowOrigin(req, res);
      const {principal, scope, correlationId} = context(res);
      res.json(saveModelSettings(principal, scope, String(req.params.kind), req.body, correlationId));
    } catch (error) { next(error); }
  });
}

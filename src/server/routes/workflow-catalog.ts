import type { Express, Request, Response } from 'express';
import { config } from '../config.js';
import { context } from '../http/context.js';
import { TaskRuntimeError } from '../task-control.js';
import { listWorkflows, listWorkflowInputs, listWorkflowRuns, workflowReadiness, workflowVersions, workflowToolCatalog } from '../workflow-catalog.js';
import { cancelWorkflowRun, updateWorkflowDefinition, validateWorkflowDefinition } from '../workflows.js';
import { listWorkflowRolePolicies, saveWorkflowRolePolicy } from '../workflow-roles.js';

const actor = (res: Response) => {
  const { principal, scope, correlationId } = context(res);
  return { principal,tenantId:scope.tenantId,principalId:scope.principalId,correlationId };
};
export function assertWorkflowOrigin(req: Request, res: Response): void {
  if (config.authMode !== 'local' || context(res).principal.agent) return;
  const origin = new URL(config.publicOrigin || `${req.protocol}://${req.get('host')}`).origin;
  if (req.header('origin') !== origin) throw new TaskRuntimeError('ORIGIN_DENIED','로그인한 사이트에서 요청하세요.',403);
}
export function registerWorkflowCatalogRoutes(app: Express) {
  const get = (path:string, handler:(req:Request,res:Response)=>unknown) => app.get(path,(req,res,next)=>{
    res.setHeader('Cache-Control','no-store');
    try { res.json(handler(req,res)); } catch (error) { next(error); }
  });
  get('/api/v1/workflows',(req,res)=>listWorkflows(actor(res),req.query));
  get('/api/v1/workflow-tools',(_req,res)=>workflowToolCatalog(actor(res)));
  get('/api/v1/workflow-role-policies',(_req,res)=>listWorkflowRolePolicies(context(res).principal));
  app.put('/api/v1/workflow-role-policies/:id',(req,res,next)=>{
    try { assertWorkflowOrigin(req,res); res.json(saveWorkflowRolePolicy(context(res).principal,String(req.params.id),req.body,context(res).correlationId)); }
    catch(error) { next(error); }
  });
  get('/api/v1/workflow-runs',(req,res)=>listWorkflowRuns(actor(res),req.query));
  get('/api/v1/workflow-inputs',(req,res)=>listWorkflowInputs(actor(res),req.query));
  get('/api/v1/workflows/:id/versions',(req,res)=>workflowVersions(actor(res),String(req.params.id)));
  get('/api/v1/workflows/:id/versions/:version',(req,res)=>workflowVersions(actor(res),String(req.params.id),String(req.params.version)));
  get('/api/v1/workflows/:id/readiness',(req,res)=>workflowReadiness(actor(res),String(req.params.id)));
  app.post('/api/v1/workflows/validate',(req,res,next)=>{
    try { res.json(validateWorkflowDefinition(req.body?.definition || req.body)); } catch(error) { next(error); }
  });
  app.put('/api/v1/workflows/:id',(req,res,next)=>{
    res.setHeader('Cache-Control','no-store');
    try {
      assertWorkflowOrigin(req,res);
      res.json(updateWorkflowDefinition(actor(res),String(req.params.id),req.body?.definition || {},String(req.body?.revision || ''),req.header('idempotency-key')));
    } catch(error) { next(error); }
  });
  app.post('/api/v1/workflow-runs/:id/cancel',(req,res,next)=>{
    res.setHeader('Cache-Control','no-store');
    try { assertWorkflowOrigin(req,res); res.json(cancelWorkflowRun(actor(res),String(req.params.id))); } catch(error) { next(error); }
  });
}

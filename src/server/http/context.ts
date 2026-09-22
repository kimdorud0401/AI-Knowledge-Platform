import type { Request, Response } from 'express';
import type { Principal, EffectiveScope } from '../../shared/types.js';
import type { FlagScope } from '../flags.js';

type JsonRecord = Record<string, unknown>;

export interface RequestContext {
  principal: Principal;
  scope: EffectiveScope;
  correlationId: string;
}

export function context(res: Response): RequestContext {
  return res.locals.context as RequestContext;
}

export function problem(status: number, code: string, title: string, detail: string, correlationId?: string): JsonRecord {
  return { type: `https://errors.paikp.local/${code.toLocaleLowerCase().replaceAll('_', '-')}`, title, status, code, detail, correlation_id: correlationId };
}

export function featureFlagScope(req: Request, res: Response): FlagScope {
  const { scope } = context(res);
  return {
    tenantId: scope.tenantId,
    environment: req.header('x-environment') || process.env.PAIKP_ENVIRONMENT || process.env.NODE_ENV || 'development',
    profile: req.header('x-feature-profile') || 'default',
    principalId: scope.principalId,
  };
}

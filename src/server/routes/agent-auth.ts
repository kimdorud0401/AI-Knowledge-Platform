import type { Express, Request } from 'express';
import { AGENT_SCOPES, AgentAuthError, agentGrantOptions, rotateAgentConnection, createAgentConnection, listAgentConnections, refreshAgentCredential, revokeAgentConnection } from '../agent-auth.js';
import { config } from '../config.js';
import { context } from '../http/context.js';
import { getDb } from '../db.js';

function origin(req: Request): string {
  return new URL(config.publicOrigin || config.oidcRedirectUri || `${req.protocol}://${req.get('host')}`).origin;
}
function sameOrigin(req: Request): void {
  if (req.header('origin') !== origin(req)) throw new AgentAuthError('ORIGIN_DENIED', '연결 관리는 로그인한 사이트에서 요청하세요.', 403);
}
export function registerAgentPublicRoutes(app: Express): void {
  const attempts = new Map<string, { count: number; reset: number }>();
  app.post('/auth/agent/token', (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Pragma', 'no-cache');
    const now = Date.now();
    for (const [key, entry] of attempts) if (entry.reset < now) attempts.delete(key);
    const key = req.ip || 'unknown';
    const entry = attempts.get(key) || { count: 0, reset: now + 60000 };
    if (entry.count >= 30 || (attempts.size >= 10000 && !attempts.has(key))) {
      res.setHeader('Retry-After', '60'); res.status(429).json({ code: 'RATE_LIMITED', detail: '잠시 후 갱신을 다시 요청하세요.' }); return;
    }
    entry.count++; attempts.set(key, entry);
    try {
      if (req.body?.grant_type !== 'refresh_token') throw new AgentAuthError('UNSUPPORTED_GRANT_TYPE', 'refresh_token 방식으로 갱신하세요.', 400);
      res.json(refreshAgentCredential(req.body.refresh_token));
    } catch (error) { next(error); }
  });
  app.get(['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp'], (req, res) => {
    if (config.authMode !== 'oidc' || !config.oidcIssuer) { res.status(404).json({ code: 'OAUTH_NOT_CONFIGURED' }); return; }
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.json({ resource: `${origin(req)}/mcp`, authorization_servers: [config.oidcIssuer], bearer_methods_supported: ['header'] });
  });
}
export function registerAgentConnectionRoutes(app: Express): void {
  app.get('/api/v1/agent-connections', (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const { principal, scope } = context(res);
      if (config.authMode !== 'local') { res.json({ supported: false, mode: config.authMode, endpoint: `${origin(_req)}/mcp`, connections: [] }); return; }
      const connections = listAgentConnections(principal);
      const collections = (getDb().prepare('SELECT id, name FROM collections WHERE tenant_id = ? ORDER BY name').all(scope.tenantId) as { id: string; name: string }[])
        .filter((row) => scope.pushdown.collectionIds.includes(row.id));
      const canWrite = principal.roles.some((role) => ['knowledge-curator', 'knowledge-admin', 'admin', 'platform-admin'].includes(role));
      res.json({ supported: true, mode: config.authMode, connections, collections, ...agentGrantOptions(principal), scopes: canWrite ? AGENT_SCOPES : ['knowledge:read'],
        access_lifetime_seconds: 3600, endpoint: `${origin(_req)}/mcp`, refresh_endpoint: `${origin(_req)}/auth/agent/token` });
    } catch (error) { next(error); }
  });
  app.post('/api/v1/agent-connections', (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      sameOrigin(req);
      if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) throw new AgentAuthError('INVALID_ARGUMENT', '연결 설정이 필요합니다.', 400);
      res.status(201).json(createAgentConnection(context(res).principal, req.body));
    } catch (error) { next(error); }
  });
  app.post('/api/v1/agent-connections/:id/rotate', (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      sameOrigin(req);
      res.json(rotateAgentConnection(context(res).principal, String(req.params.id), req.body?.revision));
    } catch (error) { next(error); }
  });
  app.delete('/api/v1/agent-connections/:id', (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    try { sameOrigin(req); revokeAgentConnection(context(res).principal, String(req.params.id)); res.status(204).end(); }
    catch (error) { next(error); }
  });
}

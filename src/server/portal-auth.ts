import { randomBytes, createHash } from 'node:crypto';
import type { Express, Request, Response } from 'express';
import { config } from './config.js';
import { authenticate, AuthenticationError } from './authn.js';

type Login = { state: string; verifier: string; expires: number };
type Session = { access: string; refresh?: string; expires: number; deadline: number; refreshing?: Promise<void> };
const random = () => randomBytes(32).toString('base64url');
function cookie(req: Request, name: string): string { return req.headers.cookie?.split(';').map((s) => s.trim()).find((s) => s.startsWith(`${name}=`))?.slice(name.length + 1) || ''; }
function secure(): boolean { return config.oidcRedirectUri.startsWith('https:'); }
function setCookie(res: Response, name: string, value: string, maxAge: number) {
  res.cookie(name, value, { httpOnly: true, secure: secure(), sameSite: 'lax', path: '/', maxAge });
}
function sameOrigin(req: Request): boolean {
  try { return req.get('origin') === new URL(config.oidcRedirectUri).origin; } catch { return false; }
}
function configured(): boolean {
  try {
    const urls = [config.oidcRedirectUri, config.oidcAuthorizationEndpoint, config.oidcTokenEndpoint, config.oidcIssuer, config.oidcJwksUri].map((url) => new URL(url));
    return Boolean(config.oidcClientId) && urls.every((url) => url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)));
  } catch { return false; }
}
async function tokens(params: Record<string, string>): Promise<{ access: string; refresh?: string; expires: number }> {
  const body = new URLSearchParams({ ...params, client_id: config.oidcClientId, ...(config.oidcClientSecret ? { client_secret: config.oidcClientSecret } : {}) });
  const response = await fetch(config.oidcTokenEndpoint, { method: 'POST', body, redirect: 'error', signal: AbortSignal.timeout(15000) });
  if (!response.ok) throw new AuthenticationError('LOGIN_FAILED', '로그인 정보를 교환하지 못했습니다. 다시 로그인하세요.');
  const result = await response.json() as Record<string, unknown>;
  if (typeof result.access_token !== 'string' || String(result.token_type).toLowerCase() !== 'bearer' || !Number.isFinite(Number(result.expires_in)) || Number(result.expires_in) <= 0) {
    throw new AuthenticationError('LOGIN_FAILED', '인증 서버의 토큰 응답이 올바르지 않습니다.');
  }
  // Verify signature, issuer, audience, and tenant claims before accepting a session.
  await authenticate({ header: (name: string) => name === 'authorization' ? `Bearer ${result.access_token}` : undefined } as Request);
  return { access: result.access_token, refresh: typeof result.refresh_token === 'string' ? result.refresh_token : undefined,
    expires: Date.now() + Number(result.expires_in) * 1000 };
}
export function registerPortalAuth(app: Express): void {
  // Tokens remain server-side. Sessions are bounded and expire on restart.
  const logins = new Map<string, Login>();
  const sessions = new Map<string, Session>();
  app.use((req, res, next) => {
    if (req.path.startsWith('/auth/')) res.setHeader('Cache-Control', 'no-store');
    const now = Date.now();
    for (const [key, item] of logins) if (item.expires <= now) logins.delete(key);
    for (const [key, item] of sessions) if (item.deadline <= now) sessions.delete(key);
    next();
  });
  app.get('/auth/config', (_req, res) => res.json({ mode: config.authMode, configured: configured(), offline: config.offline }));
  app.get('/auth/login', (_req, res) => {
    if (config.authMode !== 'oidc' || !configured()) { res.status(503).json({ detail: '관리자가 OIDC 로그인 설정을 완료해야 합니다.' }); return; }
    if (logins.size >= 10000) { res.status(429).json({ detail: '로그인 요청이 많습니다. 잠시 후 다시 시도하세요.' }); return; }
    const handle = random(); const state = random(); const verifier = random();
    logins.set(handle, { state, verifier, expires: Date.now() + 300000 });
    setCookie(res, 'paikp_login', handle, 300000);
    const url = new URL(config.oidcAuthorizationEndpoint);
    Object.entries({ response_type: 'code', client_id: config.oidcClientId, redirect_uri: config.oidcRedirectUri,
      scope: 'openid profile offline_access', state, code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url') })
      .forEach(([key, value]) => url.searchParams.set(key, value));
    res.redirect(url.toString());
  });
  app.get('/auth/callback', async (req, res) => {
    const handle = cookie(req, 'paikp_login'); const login = logins.get(handle);
    logins.delete(handle); setCookie(res, 'paikp_login', '', 0);
    if (config.authMode !== 'oidc' || !login || login.expires <= Date.now() || req.query.state !== login.state || typeof req.query.code !== 'string') {
      res.status(400).type('html').send('<p>로그인 요청이 만료되었거나 일치하지 않습니다.</p><a href="/auth/login">다시 로그인</a>'); return;
    }
    try {
      if (sessions.size >= 10000) throw new Error('Session capacity');
      const result = await tokens({ grant_type: 'authorization_code', code: req.query.code, code_verifier: login.verifier, redirect_uri: config.oidcRedirectUri });
      sessions.delete(cookie(req, 'paikp_session'));
      const sid = random(); const duration = 8 * 3600000;
      sessions.set(sid, { ...result, deadline: Date.now() + duration });
      setCookie(res, 'paikp_session', sid, duration);
      res.redirect('/');
    } catch {
      res.status(401).type('html').send('<p>로그인에 실패했습니다. 인증 서버 설정을 확인하세요.</p><a href="/auth/login">다시 로그인</a>');
    }
  });
  app.post('/auth/logout', (req, res) => {
    if (!sameOrigin(req)) { res.status(403).json({ detail: '동일한 사이트에서 로그아웃하세요.' }); return; }
    sessions.delete(cookie(req, 'paikp_session')); setCookie(res, 'paikp_session', '', 0); res.status(204).end();
  });
  app.use(async (req, res, next) => {
    if (config.authMode !== 'oidc' || req.header('authorization') || !(req.path.startsWith('/api/') || req.path === '/mcp')) { next(); return; }
    const sid = cookie(req, 'paikp_session'); const session = sessions.get(sid);
    if (!session) { next(); return; }
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && !sameOrigin(req)) { res.status(403).json({ detail: '동일한 사이트에서 요청하세요.' }); return; }
    try {
      if (session.expires <= Date.now() + 30000) {
        if (!session.refresh) throw new Error('No refresh token');
        session.refreshing ||= tokens({ grant_type: 'refresh_token', refresh_token: session.refresh }).then((result) => {
          Object.assign(session, result, { refresh: result.refresh || session.refresh });
        }).finally(() => { session.refreshing = undefined; });
        await session.refreshing;
      }
      req.headers.authorization = `Bearer ${session.access}`;
      next();
    } catch {
      sessions.delete(sid); setCookie(res, 'paikp_session', '', 0);
      next(new AuthenticationError('SESSION_EXPIRED', '로그인이 만료되었습니다. 다시 로그인하세요.'));
    }
  });
}

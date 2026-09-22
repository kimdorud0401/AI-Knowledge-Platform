import { afterEach, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import request from 'supertest';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { createApp } from './app.js';
import { config } from './config.js';

let server: Server | undefined;
const original = { ...config };
afterEach(async () => { Object.assign(config, original); if (server) await new Promise<void>((resolve) => server!.close(() => resolve())); server = undefined; });

it('uses PKCE, validates signed tokens, refreshes once, separates user roles and logs out', async () => {
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const jwk = { ...await exportJWK(publicKey), kid: 'test', alg: 'RS256', use: 'sig' };
  let refreshes = 0; let user = 'reader'; let base = ''; let verifier = '';
  server = createServer(async (req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/jwks') { res.end(JSON.stringify({ keys: [jwk] })); return; }
    let body = ''; for await (const chunk of req) body += chunk;
    const params = new URLSearchParams(body);
    if (params.get('grant_type') === 'refresh_token') refreshes++; else verifier = params.get('code_verifier') || '';
    const access = await new SignJWT({ tenant_id: 'acme', roles: user === 'reader' ? ['employee'] : ['knowledge-curator'], collection_ids: ['col_product'], clearance: 'internal' })
      .setProtectedHeader({ alg: 'RS256', kid: 'test' }).setIssuer(base).setAudience('paikp').setSubject(user).setExpirationTime('1h').sign(privateKey);
    res.end(JSON.stringify({ access_token: access, token_type: 'Bearer', refresh_token: 'rotated', expires_in: refreshes ? 3600 : 1 }));
  });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  Object.assign(config, { authMode: 'oidc', oidcIssuer: base, oidcJwksUri: `${base}/jwks`, oidcAudience: 'paikp', oidcClientId: 'portal', oidcClientSecret: '', oidcRedirectUri: 'http://localhost:4310/auth/callback', oidcAuthorizationEndpoint: `${base}/authorize`, oidcTokenEndpoint: `${base}/token` });
  const app = createApp(), reader = request.agent(app);
  await reader.get('/auth/config').expect(200).expect((r) => expect(r.body.configured).toBe(true));
  await reader.get('/api/v1/me').expect(401);
  const login = await reader.get('/auth/login').expect(302);
  const authorization = new URL(login.headers.location);
  expect(authorization.searchParams.get('code_challenge_method')).toBe('S256');
  expect(login.headers['set-cookie'][0]).toContain('HttpOnly');
  const callback = `/auth/callback?code=code&state=${authorization.searchParams.get('state')}`;
  await reader.get(callback).expect(302);
  expect(verifier.length).toBeGreaterThan(40);
  const me = await reader.get('/api/v1/me').set('x-roles', 'knowledge-admin').expect(200);
  expect(me.body.principal.roles).toEqual(['employee']); expect(refreshes).toBe(1);
  await reader.get('/api/v1/page-management').expect(403);
  await reader.get(callback).expect(400);
  await reader.post('/auth/logout').set('Origin', 'https://attacker.example').expect(403);
  await reader.post('/auth/logout').set('Origin', 'http://localhost:4310').expect(204);
  await reader.get('/api/v1/me').expect(401);
  user = 'curator';
  const curator = request.agent(app);
  const second = await curator.get('/auth/login').expect(302);
  await curator.get(`/auth/callback?code=code2&state=${new URL(second.headers.location).searchParams.get('state')}`).expect(302);
  await curator.get('/api/v1/page-management').expect(200);
  await curator.post('/api/v1/page-management').set('Origin', 'https://attacker.example').send({}).expect(403);
});

it('rejects mismatched state and does not reveal tokens or grant a session', async () => {
  Object.assign(config, { authMode: 'oidc', oidcIssuer: 'https://identity.example', oidcJwksUri: 'https://identity.example/keys', oidcClientId: 'portal', oidcRedirectUri: 'https://portal.example/auth/callback', oidcAuthorizationEndpoint: 'https://identity.example/authorize', oidcTokenEndpoint: 'https://identity.example/token' });
  const app = createApp();
  const login = await request(app).get('/auth/login').expect(302);
  expect(login.headers['set-cookie'][0]).toContain('Secure');
  await request(app).get('/auth/callback?code=wrong&state=wrong').set('Cookie', login.headers['set-cookie']).expect(400);
  await request(app).get('/api/v1/me').expect(401);
});

import { afterEach, beforeEach, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from './app.js';
import { config } from './config.js';
import { getDb } from './db.js';
import { validateNewPassword } from './local-auth.js';

const original = { ...config };
const origin = 'https://portal.example';
let app: ReturnType<typeof createApp>;
let adminCookie = '';
let userCookie = '';

beforeEach(async () => {
  Object.assign(config, { ...original, authMode: 'local', publicOrigin: origin, localSignupEnabled: true });
  getDb().prepare('DELETE FROM local_users WHERE tenant_id = ?').run(config.defaultTenant);
  getDb().prepare(`INSERT OR IGNORE INTO collections (id, tenant_id, name, updated_at) VALUES
    ('local_auth_test_collection', ?, 'Local Auth Test Collection', datetime('now'))`).run(config.defaultTenant);
  app = createApp(); adminCookie = ''; userCookie = '';
});
afterEach(() => { Object.assign(config, original); });

async function login(identifier: string, password: string): Promise<string> {
  const response = await request(app).post('/auth/local/login').set('Origin', origin).send({ identifier, password }).expect(200);
  expect(response.headers['set-cookie'][0]).toContain('HttpOnly');
  expect(response.headers['set-cookie'][0]).toContain('Secure');
  return response.headers['set-cookie'][0].split(';')[0];
}

it('bootstraps an admin, enforces the first password change, and manages approved email accounts', async () => {
  const { createBootstrapAdmin } = await import('./local-auth.js');
  await createBootstrapAdmin('admin@example.com', 'temporary bootstrap password');
  const firstLogin = await login('admin', 'temporary bootstrap password');
  const firstMe = await request(app).get('/api/v1/me').set('Cookie', firstLogin).expect(200);
  expect(firstMe.body.account).toMatchObject({ email: 'admin@example.com', username: 'admin', must_change_password: true });
  expect(firstMe.body.scope.pushdown.collectionIds).toContain('local_auth_test_collection');
  await request(app).get('/api/v1/health').set('Cookie', firstLogin).expect(403).expect((r) => expect(r.body.code).toBe('PASSWORD_CHANGE_REQUIRED'));

  const changed = await request(app).post('/auth/change-password').set('Origin', origin).set('Cookie', firstLogin)
    .send({ current_password: 'temporary bootstrap password', new_password: 'a longer and unique admin password' }).expect(200);
  adminCookie = changed.headers['set-cookie'][0].split(';')[0];
  const me = await request(app).get('/api/v1/me').set('Cookie', adminCookie).expect(200);
  expect(me.body.account.must_change_password).toBe(false);
  await request(app).post('/auth/change-password').set('Origin', origin).set('Cookie', adminCookie)
    .send({ current_password: 'a longer and unique admin password', new_password: 'short' }).expect(400);

  await request(app).post('/auth/local/register').set('Origin', origin)
    .send({ display_name: '이민지', email: 'MINJI@example.com', password: 'Signup123!' }).expect(202);
  const pending = getDb().prepare('SELECT id, password_hash FROM local_users WHERE tenant_id = ? AND email = ?')
    .get(config.defaultTenant, 'minji@example.com') as { id: string; password_hash: string };
  expect(pending.password_hash).not.toContain('Signup123!');
  await request(app).post('/auth/local/login').set('Origin', origin).send({ identifier: 'minji@example.com', password: 'Signup123!' }).expect(401);
  const userId = pending.id;
  await request(app).patch(`/api/v1/admin/users/${userId}`).set('Origin', origin).set('Cookie', adminCookie)
    .send({ status: 'active', roles: ['employee'], collection_ids: ['local_auth_test_collection'] }).expect(200);
  const userLogin = await login('minji@example.com', 'Signup123!');
  userCookie = userLogin;
  const users = await request(app).get('/api/v1/admin/users').set('Cookie', adminCookie).expect(200);
  expect(users.body.users[0]).not.toHaveProperty('password_hash');
  await request(app).get('/api/v1/admin/users').set('Cookie', userCookie).expect(403);
  await request(app).patch(`/api/v1/admin/users/${userId}`).set('Origin', origin).set('Cookie', adminCookie)
    .send({ status: 'disabled' }).expect(200);
  await request(app).get('/api/v1/me').set('Cookie', userCookie).expect(401);
});

it('blocks cross-origin local login and keeps signup state private and configurable', async () => {
  await request(app).post('/auth/local/login').set('Origin', 'https://attacker.example').send({ identifier: 'admin', password: 'guess' }).expect(403);
  const duplicateSafe = await request(app).post('/auth/local/register').set('Origin', origin)
    .send({ display_name: '가입자', email: 'another@example.com', password: 'Signup123!' }).expect(202);
  expect(duplicateSafe.body.detail).toContain('관리자가 승인');
  Object.assign(config, { localSignupEnabled: false });
  await request(app).post('/auth/local/register').set('Origin', origin)
    .send({ display_name: '가입자', email: 'closed@example.com', password: 'Signup123!' }).expect(403);
});

it.each([
  ['a'.repeat(9), '비밀번호는 10자 이상으로 설정하세요.'],
  ['a'.repeat(10), null],
  ['가'.repeat(10), null],
  ['a'.repeat(128), null],
  ['a'.repeat(129), '비밀번호는 128자 이하여야 합니다.'],
])('validates the password length boundary for %s', (password, error) => {
  expect(validateNewPassword(password)).toBe(error);
});

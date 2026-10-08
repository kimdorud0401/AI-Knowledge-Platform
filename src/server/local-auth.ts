import { assertTenantActive } from './tenant-access.js';
import { promisify } from 'node:util';
import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import type { ScryptOptions } from 'node:crypto';
import type { Principal } from '../shared/types.js';
import { appendAudit } from './audit.js';
import { config } from './config.js';
import { getDb, transaction } from './db.js';
import { id, nowIso, sha256 } from './id.js';

const SCRYPT_N = 1 << 17;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const HASH_BYTES = 64;
const MAX_PASSWORD_BYTES = 512;
const MAXMEM = 256 * 1024 * 1024;
const scryptAsync = promisify(scrypt) as (
  password: string | Buffer,
  salt: string | Buffer,
  keyLength: number,
  options: ScryptOptions,
) => Promise<Buffer>;

type LocalUser = {
  id: string;
  tenant_id: string;
  username: string;
  email: string;
  display_name: string;
  password_hash: string;
  roles_json: string;
  collection_ids_json: string;
  project_ids_json: string;
  clearance: string;
  status: 'pending' | 'active' | 'disabled';
  must_change_password: number;
  failed_login_count: number;
  locked_until: string | null;
  last_login_at: string | null;
  created_at: string;
  updated_at: string;
};

const DUMMY_HASH = `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${Buffer.alloc(16).toString('base64url')}$${Buffer.alloc(HASH_BYTES).toString('base64url')}`;
const allowedRoles = new Set(['employee', 'knowledge-curator', 'knowledge-admin', 'admin']);

function safeJsonArray(value: string): string[] {
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch { return []; }
}

function accountPrincipal(row: LocalUser): Principal {
  const roles = safeJsonArray(row.roles_json);
  const collectionIds = safeJsonArray(row.collection_ids_json);
  if (roles.includes('admin')) collectionIds.push('*');
  const clearance = ['public', 'internal', 'confidential', 'restricted'].includes(row.clearance)
    ? row.clearance as Principal['clearance'] : 'internal';
  return {
    tenantId: row.tenant_id,
    principalId: row.id,
    displayName: row.display_name,
    roles,
    collectionIds: [...new Set(collectionIds)],
    projectIds: roles.includes('admin') ? ['*'] : safeJsonArray(row.project_ids_json),
    clearance,
    locale: 'ko-KR',
  };
}

function serializeUser(row: LocalUser) {
  return {
    id: row.id,
    username: row.username,
    email: row.email,
    display_name: row.display_name,
    roles: safeJsonArray(row.roles_json),
    collection_ids: safeJsonArray(row.collection_ids_json),
    project_ids: safeJsonArray(row.project_ids_json),
    clearance: row.clearance,
    status: row.status,
    must_change_password: Boolean(row.must_change_password),
    last_login_at: row.last_login_at,
    created_at: row.created_at,
  };
}

function normalizedEmail(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const email = value.trim().toLocaleLowerCase();
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(email)) return null;
  return email;
}

function passwordWithinHashLimit(value: unknown): value is string {
  return typeof value === 'string' && Buffer.byteLength(value, 'utf8') > 0
    && Buffer.byteLength(value, 'utf8') <= MAX_PASSWORD_BYTES;
}

export function validateNewPassword(value: unknown): string | null {
  if (!passwordWithinHashLimit(value)) return '비밀번호는 512바이트 이하여야 합니다.';
  const length = [...value].length;
  if (length < 15) return '비밀번호는 15자 이상으로 설정하세요.';
  if (length > 128) return '비밀번호는 128자 이하여야 합니다.';
  return null;
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const derived = await scryptAsync(password, salt, HASH_BYTES, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, maxmem: MAXMEM });
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('base64url')}$${derived.toString('base64url')}`;
}

async function verifyPassword(password: string, encoded: string): Promise<boolean> {
  const [algorithm, n, r, p, saltText, hashText] = encoded.split('$');
  const validParameters = algorithm === 'scrypt' && Number(n) === SCRYPT_N && Number(r) === SCRYPT_R && Number(p) === SCRYPT_P;
  const salt = validParameters ? Buffer.from(saltText, 'base64url') : Buffer.alloc(16);
  const expected = validParameters ? Buffer.from(hashText, 'base64url') : Buffer.alloc(HASH_BYTES);
  const derived = await scryptAsync(password, salt, HASH_BYTES, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, maxmem: MAXMEM });
  return validParameters && expected.length === derived.length && timingSafeEqual(expected, derived);
}

export async function createBootstrapAdmin(emailValue: string, password: string): Promise<void> {
  const email = normalizedEmail(emailValue);
  if (!email) throw new Error('관리자 이메일 형식이 올바르지 않습니다.');
  if (!passwordWithinHashLimit(password)) throw new Error('관리자 비밀번호를 확인하세요.');
  const db = getDb();
  const existing = db.prepare("SELECT id FROM local_users WHERE tenant_id = ? AND username = 'admin'")
    .get(config.defaultTenant);
  if (existing) throw new Error('관리자 계정이 이미 생성되어 있습니다.');
  const createdAt = nowIso();
  const userId = id('usr');
  const passwordHash = await hashPassword(password);
  db.prepare(`INSERT INTO local_users
    (id, tenant_id, username, email, display_name, password_hash, roles_json, collection_ids_json,
     clearance, status, must_change_password, created_at, updated_at)
    VALUES (?, ?, 'admin', ?, '관리자', ?, ?, '[]', 'restricted', 'active', 1, ?, ?)`)
    .run(userId, config.defaultTenant, email, passwordHash,
      JSON.stringify(['employee', 'knowledge-curator', 'knowledge-admin', 'admin']), createdAt, createdAt);
  appendAudit({ tenantId: config.defaultTenant, principalId: 'system:bootstrap', action: 'local.auth.admin_bootstrap',
    resourceType: 'local_user', resourceId: userId, correlationId: id('trc'), details: { must_change_password: true } });
}

export async function registerLocalUser(input: { email: unknown; displayName: unknown; password: unknown }): Promise<'created' | 'exists'> {
  const email = normalizedEmail(input.email);
  const displayName = typeof input.displayName === 'string' ? input.displayName.trim() : '';
  if (!email) throw new Error('올바른 이메일 주소를 입력하세요.');
  if (displayName.length < 1 || displayName.length > 100) throw new Error('이름은 1자에서 100자 사이로 입력하세요.');
  const passwordError = validateNewPassword(input.password);
  if (passwordError) throw new Error(passwordError);
  const passwordHash = await hashPassword(input.password as string);
  const userId = id('usr');
  const createdAt = nowIso();
  const result = getDb().prepare(`INSERT OR IGNORE INTO local_users
    (id, tenant_id, username, email, display_name, password_hash, roles_json, collection_ids_json,
     clearance, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, '["employee"]', '[]', 'internal', 'pending', ?, ?)`)
    .run(userId, config.defaultTenant, `user_${userId.slice(-10)}`, email, displayName, passwordHash, createdAt, createdAt);
  if (Number(result.changes) === 0) return 'exists';
  appendAudit({ tenantId: config.defaultTenant, principalId: 'anonymous', action: 'local.auth.signup',
    resourceType: 'local_user', resourceId: userId, correlationId: id('trc'), details: { status: 'pending' } });
  return 'created';
}

export async function verifyLocalLogin(identifierValue: unknown, passwordValue: unknown): Promise<LocalUser | null> {
  const rawIdentifier = typeof identifierValue === 'string' ? identifierValue.trim() : '';
  const identifier = rawIdentifier.length <= 254 ? rawIdentifier.toLocaleLowerCase() : '';
  const password = passwordWithinHashLimit(passwordValue) ? passwordValue : '';
  const row = identifier ? getDb().prepare(`SELECT * FROM local_users WHERE tenant_id = ? AND (email = ? OR username = ?)`)
    .get(config.defaultTenant, identifier, identifier) as LocalUser | undefined : undefined;
  const valid = await verifyPassword(password, row?.password_hash || DUMMY_HASH);
  const locked = Boolean(row?.locked_until && Date.parse(row.locked_until) > Date.now());
  if (!row || !valid || row.status !== 'active' || locked || !password) {
    if (row) {
      const attempts = Number(row.failed_login_count) + 1;
      const lockedUntil = attempts >= 8 ? new Date(Date.now() + 15 * 60_000).toISOString() : row.locked_until;
      getDb().prepare('UPDATE local_users SET failed_login_count = ?, locked_until = ?, updated_at = ? WHERE id = ?')
        .run(attempts, lockedUntil, nowIso(), row.id);
    }
    return null;
  }
  try { assertTenantActive(row.tenant_id); } catch { return null; }
  getDb().prepare('UPDATE local_users SET failed_login_count = 0, locked_until = NULL, last_login_at = ?, updated_at = ? WHERE id = ?')
    .run(nowIso(), nowIso(), row.id);
  return row;
}

export function createLocalSession(userId: string): { token: string; expiresAt: string } {
  const user = getDb().prepare('SELECT tenant_id FROM local_users WHERE id = ?').get(userId) as { tenant_id: string } | undefined;
  if (!user) throw new Error('User not found');
  assertTenantActive(user.tenant_id);
  const token = randomBytes(32).toString('base64url');
  const now = nowIso();
  const expiresAt = new Date(Date.now() + 12 * 60 * 60_000).toISOString();
  getDb().prepare('DELETE FROM local_auth_sessions WHERE user_id = ? AND expires_at <= ?').run(userId, now);
  getDb().prepare(`INSERT INTO local_auth_sessions (token_hash, user_id, expires_at, created_at, last_seen_at)
    VALUES (?, ?, ?, ?, ?)`).run(sha256(token), userId, expiresAt, now, now);
  const count = (getDb().prepare('SELECT count(*) AS count FROM local_auth_sessions WHERE user_id = ?').get(userId) as { count: number }).count;
  if (count > 10) getDb().prepare(`DELETE FROM local_auth_sessions WHERE token_hash IN (
    SELECT token_hash FROM local_auth_sessions WHERE user_id = ? ORDER BY created_at ASC LIMIT ?
  )`).run(userId, count - 10);
  return { token, expiresAt };
}

export function deleteLocalSession(token: string): void {
  if (token) getDb().prepare('DELETE FROM local_auth_sessions WHERE token_hash = ?').run(sha256(token));
}

export function getLocalPrincipal(token: string): Principal | null {
  if (!token || token.length > 100) return null;
  const db = getDb();
  const row = db.prepare(`SELECT u.*, s.expires_at, s.last_seen_at FROM local_auth_sessions s
    JOIN local_users u ON u.id = s.user_id WHERE s.token_hash = ?`)
    .get(sha256(token)) as (LocalUser & { expires_at: string; last_seen_at: string }) | undefined;
  if (!row) return null;
  try { assertTenantActive(row.tenant_id); } catch { deleteLocalSession(token); return null; }
  if (Date.parse(row.expires_at) <= Date.now() || row.status !== 'active') {
    db.prepare('DELETE FROM local_auth_sessions WHERE token_hash = ?').run(sha256(token));
    return null;
  }
  if (Date.now() - Date.parse(row.last_seen_at) > 5 * 60_000) {
    db.prepare('UPDATE local_auth_sessions SET last_seen_at = ? WHERE token_hash = ?').run(nowIso(), sha256(token));
  }
  return accountPrincipal(row);
}

export function deleteAllLocalSessions(userId: string): void {
  getDb().prepare('DELETE FROM local_auth_sessions WHERE user_id = ?').run(userId);
}

/** Resolve current account grants for a delegated Agent on every request. */
export function getActiveLocalAccount(tenantId: string, userId: string): Principal | null {
  const row = getDb().prepare("SELECT * FROM local_users WHERE tenant_id = ? AND id = ? AND status = 'active' AND must_change_password = 0")
    .get(tenantId, userId) as LocalUser | undefined;
  return row ? accountPrincipal(row) : null;
}

export function getLocalUserIdentity(principalId: string): { email: string; username: string; must_change_password: boolean } | null {
  const row = getDb().prepare('SELECT email, username, must_change_password FROM local_users WHERE id = ? AND tenant_id = ?')
    .get(principalId, config.defaultTenant) as { email: string; username: string; must_change_password: number } | undefined;
  return row ? { email: row.email, username: row.username, must_change_password: Boolean(row.must_change_password) } : null;
}

export function revokeLocalSessionForRequest(token: string): void { deleteLocalSession(token); }

export async function changeOwnLocalPassword(principalId: string, currentPassword: unknown, nextPassword: unknown): Promise<string> {
  const row = getDb().prepare('SELECT * FROM local_users WHERE id = ? AND tenant_id = ? AND status = \'active\'')
    .get(principalId, config.defaultTenant) as LocalUser | undefined;
  if (!row || !passwordWithinHashLimit(currentPassword) || !await verifyPassword(currentPassword, row.password_hash)) {
    throw new Error('현재 비밀번호가 올바르지 않습니다.');
  }
  const passwordError = validateNewPassword(nextPassword);
  if (passwordError) throw new Error(passwordError);
  if (currentPassword === nextPassword) throw new Error('새 비밀번호는 현재 비밀번호와 달라야 합니다.');
  const passwordHash = await hashPassword(nextPassword as string);
  const updatedAt = nowIso();
  transaction((db) => {
    db.prepare('UPDATE local_users SET password_hash = ?, must_change_password = 0, failed_login_count = 0, locked_until = NULL, updated_at = ? WHERE id = ?')
      .run(passwordHash, updatedAt, principalId);
    db.prepare('DELETE FROM local_auth_sessions WHERE user_id = ?').run(principalId);
    db.prepare('UPDATE agent_connections SET revoked_at = COALESCE(revoked_at, ?) WHERE owner_id = ?').run(updatedAt, principalId);
  });
  const session = createLocalSession(principalId);
  appendAudit({ tenantId: config.defaultTenant, principalId, action: 'local.auth.password_change', resourceType: 'local_user', resourceId: principalId, correlationId: id('trc') });
  return session.token;
}

export function listLocalUsers(tenantId: string) {
  return (getDb().prepare('SELECT * FROM local_users WHERE tenant_id = ? ORDER BY CASE status WHEN \'pending\' THEN 0 WHEN \'active\' THEN 1 ELSE 2 END, created_at DESC')
    .all(tenantId) as unknown as LocalUser[]).map(serializeUser);
}

function normalizeRoles(value: unknown): string[] {
  if (!Array.isArray(value) || value.some((role) => typeof role !== 'string' || !allowedRoles.has(role))) {
    throw new Error('지원하지 않는 역할이 포함되어 있습니다.');
  }
  const roles = [...new Set(value as string[])];
  if (!roles.includes('employee')) roles.push('employee');
  if (roles.includes('admin')) {
    for (const role of ['knowledge-admin', 'knowledge-curator']) if (!roles.includes(role)) roles.push(role);
  }
  return roles;
}

function normalizeCollectionIds(value: unknown, tenantId: string): string[] {
  if (!Array.isArray(value) || value.length > 100 || value.some((item) => typeof item !== 'string' || !/^[A-Za-z0-9_.-]{1,100}$/u.test(item))) {
    throw new Error('Collection 접근 목록이 올바르지 않습니다.');
  }
  const ids = [...new Set(value as string[])];
  if (ids.length) {
    const found = getDb().prepare(`SELECT id FROM collections WHERE tenant_id = ? AND id IN (${ids.map(() => '?').join(',')})`)
      .all(tenantId, ...ids) as Array<{ id: string }>;
    if (found.length !== ids.length) throw new Error('현재 Tenant에 없는 Collection이 포함되어 있습니다.');
  }
  return ids;
}

export function updateLocalUser(input: { tenantId: string; actorId: string; userId: string; patch: Record<string, unknown> }) {
  const db = getDb();
  const current = db.prepare('SELECT * FROM local_users WHERE id = ? AND tenant_id = ?').get(input.userId, input.tenantId) as LocalUser | undefined;
  if (!current) throw new Error('사용자를 찾을 수 없습니다.');
  const status = input.patch.status === undefined ? current.status : input.patch.status;
  if (status !== 'pending' && status !== 'active' && status !== 'disabled') throw new Error('지원하지 않는 계정 상태입니다.');
  const displayName = input.patch.display_name === undefined ? current.display_name
    : typeof input.patch.display_name === 'string' ? input.patch.display_name.trim() : '';
  if (!displayName || displayName.length > 100) throw new Error('이름은 1자에서 100자 사이로 입력하세요.');
  const clearanceValue = input.patch.clearance === undefined ? current.clearance : input.patch.clearance;
  if (typeof clearanceValue !== 'string' || !['public', 'internal', 'confidential', 'restricted'].includes(clearanceValue)) {
    throw new Error('지원하지 않는 보안 등급입니다.');
  }
  const clearance = clearanceValue;
  const roles = input.patch.roles === undefined ? safeJsonArray(current.roles_json) : normalizeRoles(input.patch.roles);
  const collectionIds = input.patch.collection_ids === undefined ? safeJsonArray(current.collection_ids_json) : normalizeCollectionIds(input.patch.collection_ids, input.tenantId);
  const projectIds = input.patch.project_ids === undefined ? safeJsonArray(current.project_ids_json) : input.patch.project_ids;
  if (!Array.isArray(projectIds) || projectIds.length > 100 || projectIds.some((value) => typeof value !== 'string' || !/^[A-Za-z0-9_.-]{1,100}$/.test(value))) {
    throw new Error('프로젝트 ID는 유효한 ID의 배열이어야 합니다.');
  }
  const removingSelfAdmin = current.id === input.actorId && (status !== 'active' || !roles.includes('admin'));
  if (removingSelfAdmin) throw new Error('현재 관리자 계정은 비활성화하거나 관리자 역할을 해제할 수 없습니다.');
  const removesAdmin = current.status === 'active' && safeJsonArray(current.roles_json).includes('admin')
    && (status !== 'active' || !roles.includes('admin'));
  transaction((tx) => {
    if (removesAdmin) {
      const otherAdmins = (tx.prepare(`SELECT count(*) AS count FROM local_users WHERE tenant_id = ? AND status = 'active'
        AND id != ? AND EXISTS (SELECT 1 FROM json_each(local_users.roles_json) WHERE json_each.value = 'admin')`)
        .get(input.tenantId, current.id) as { count: number }).count;
      if (otherAdmins === 0) throw new Error('활성 관리자 계정은 최소 한 개가 필요합니다.');
    }
    tx.prepare(`UPDATE local_users SET display_name = ?, status = ?, roles_json = ?, collection_ids_json = ?, project_ids_json = ?, clearance = ?, updated_at = ? WHERE id = ?`)
      .run(displayName, status, JSON.stringify(roles), JSON.stringify(collectionIds), JSON.stringify([...new Set(projectIds)]), clearance, nowIso(), current.id);
    if (status !== 'active') {
      tx.prepare('DELETE FROM local_auth_sessions WHERE user_id = ?').run(current.id);
      tx.prepare('UPDATE agent_connections SET revoked_at = COALESCE(revoked_at, ?) WHERE owner_id = ?').run(nowIso(), current.id);
    }
  });
  appendAudit({ tenantId: input.tenantId, principalId: input.actorId, action: 'local.auth.user_update', resourceType: 'local_user', resourceId: current.id,
    correlationId: id('trc'), details: { display_name: displayName, status, roles, collection_ids: collectionIds, project_ids: projectIds, clearance } });
  const updated = db.prepare('SELECT * FROM local_users WHERE id = ?').get(current.id) as LocalUser;
  return serializeUser(updated);
}

export async function resetLocalUserPassword(input: { tenantId: string; actorId: string; userId: string; password: unknown }): Promise<void> {
  const passwordError = validateNewPassword(input.password);
  if (passwordError) throw new Error(passwordError);
  const row = getDb().prepare('SELECT id FROM local_users WHERE id = ? AND tenant_id = ? AND status != \'disabled\'')
    .get(input.userId, input.tenantId);
  if (!row) throw new Error('활성 또는 승인 대기 사용자를 찾을 수 없습니다.');
  const passwordHash = await hashPassword(input.password as string);
  const updatedAt = nowIso();
  transaction((db) => {
    db.prepare('UPDATE local_users SET password_hash = ?, must_change_password = 1, failed_login_count = 0, locked_until = NULL, updated_at = ? WHERE id = ?')
      .run(passwordHash, updatedAt, input.userId);
    db.prepare('DELETE FROM local_auth_sessions WHERE user_id = ?').run(input.userId);
    db.prepare('UPDATE agent_connections SET revoked_at = COALESCE(revoked_at, ?) WHERE owner_id = ?').run(updatedAt, input.userId);
  });
  appendAudit({ tenantId: input.tenantId, principalId: input.actorId, action: 'local.auth.password_reset', resourceType: 'local_user', resourceId: input.userId, correlationId: id('trc') });
}

export function validateBootstrapEmail(value: unknown): string | null { return normalizedEmail(value); }

import { randomBytes } from 'node:crypto';
import type { Principal, SecurityLabel } from '../shared/types.js';
import { appendAudit } from './audit.js';
import { AuthorizationService } from './authz.js';
import { config } from './config.js';
import { getDb, transaction } from './db.js';
import { id, nowIso, sha256 } from './id.js';
import { getActiveLocalAccount } from './local-auth.js';
import { assertTenantActive } from './tenant-access.js';
import { assertTaskActive, currentTaskId } from './task-control.js';

export const AGENT_SCOPES = ['knowledge:read', 'documents:write', 'knowledge:propose', 'tasks:execute', 'workflows:write', 'workflows:execute'] as const;
const labels: SecurityLabel[] = ['public', 'internal', 'confidential', 'restricted'];
// Older installations have NOT NULL timestamp columns. Keep the sentinel private to storage.
const noExpiry = 'never';
const expired = (value: string) => value !== noExpiry && !(Date.parse(value) > Date.now());
const expiration = (value: string) => value === noExpiry ? null : value;
const maxDays = 3650;
export function agentGrantOptions(owner: Principal) {
  const scope = AuthorizationService.resolveScope(owner);
  const clearances = labels.slice(0, labels.indexOf(owner.clearance) + 1);
  if (!scope.pushdown.projectIds.includes('*')) return { project_ids: scope.pushdown.projectIds, clearances };
  // A project wildcard does not grant access to every collection or security level.
  const visible = AuthorizationService.documentPushdown(scope, 'd');
  const projects = getDb().prepare(`SELECT DISTINCT d.project_id AS id FROM documents d
    WHERE ${visible.clause} AND d.project_id IS NOT NULL AND d.project_id NOT IN ('', '*') ORDER BY d.project_id`)
    .all(...visible.params as string[]) as { id: string }[];
  return { project_ids: projects.map(row => row.id), clearances };
}
type Row = Record<string, any>;
export class AgentAuthError extends Error {
  constructor(public readonly code: string, message: string, public readonly status = 401) { super(message); }
}
const deny = () => new AgentAuthError('AGENT_CREDENTIAL_INVALID', 'Agent 연결이 만료되었거나 회수되었습니다.');
function strings(value: unknown, name: string): string[] {
  if (!Array.isArray(value) || value.length > 500 || value.some((item) => typeof item !== 'string' || !item || item.length > 200)) {
    throw new AgentAuthError('INVALID_ARGUMENT', `${name} 값을 확인하세요.`, 400);
  }
  return [...new Set(value as string[])];
}
function audit(owner: Principal, action: string, connectionId: string, details: Row = {}): void {
  appendAudit({ tenantId: owner.tenantId, principalId: owner.principalId, action, resourceType: 'agent_connection',
    resourceId: connectionId, correlationId: id('trc'), details });
}
function activeOwner(row: Row): Principal {
  if (config.authMode !== 'local' || row.revoked_at || expired(row.expires_at)) throw deny();
  try { assertTenantActive(row.tenant_id); } catch { throw deny(); }
  const owner = getActiveLocalAccount(row.tenant_id, row.owner_id);
  if (!owner) throw deny();
  return owner;
}
function delegatedPrincipal(row: Row, credentialId: string): Principal {
  const owner = activeOwner(row);
  const ownerScope = AuthorizationService.resolveScope(owner);
  const scopes = JSON.parse(row.scopes_json) as string[];
  const canCurate = owner.roles.some((role) => ['knowledge-curator', 'knowledge-admin', 'admin', 'platform-admin'].includes(role));
  const currentScopes = scopes.filter((scope) => scope === 'knowledge:read' || canCurate);
  return { tenantId: row.tenant_id, principalId: `agent:${row.id}`, displayName: row.name, locale: owner.locale,
    roles: ['employee', ...(canCurate ? ['knowledge-curator'] : [])],
    collectionIds: (JSON.parse(row.collection_ids_json) as string[]).filter((value) => ownerScope.pushdown.collectionIds.includes(value)),
    projectIds: (JSON.parse(row.project_ids_json) as string[]).filter((value) => ownerScope.pushdown.projectIds.includes('*') || ownerScope.pushdown.projectIds.includes(value)),
    clearance: labels[Math.min(labels.indexOf(row.clearance), labels.indexOf(owner.clearance))],
    agent: { connectionId: row.id, ownerId: row.owner_id, scopes: currentScopes, credentialId } };
}
function mint(row: Row) {
  const accessToken = `paikp_at_${randomBytes(32).toString('base64url')}`;
  const refreshToken = `paikp_rt_${randomBytes(32).toString('base64url')}`;
  const createdAt = nowIso();
  const deadline = row.expires_at === noExpiry ? Infinity : Date.parse(row.expires_at);
  const lifetime = row.access_lifetime_seconds === 0 ? Infinity : row.access_lifetime_seconds * 1000;
  const end = Math.min(deadline, Date.now() + lifetime);
  const expiresAt = end === Infinity ? noExpiry : new Date(end).toISOString();
  getDb().prepare(`INSERT INTO agent_credentials
    (id, connection_id, access_hash, refresh_hash, access_expires_at, refresh_expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(id('acred'), row.id, sha256(accessToken), sha256(refreshToken), expiresAt, row.expires_at, createdAt);
  return { connection_id: row.id, access_token: accessToken, refresh_token: refreshToken, token_type: 'Bearer',
    expires_in: expiresAt === noExpiry ? null : Math.max(0, Math.floor((end - Date.now()) / 1000)), access_expires_at: expiration(expiresAt),
    refresh_expires_at: expiration(row.expires_at), scope: JSON.parse(row.scopes_json).join(' ') };
}
function humanOwner(principal: Principal): void {
  if (principal.agent) throw new AgentAuthError('HUMAN_SESSION_REQUIRED', '연결 관리는 웹 계정에서 진행하세요.', 403);
  if (config.authMode !== 'local' || !getActiveLocalAccount(principal.tenantId, principal.principalId)) {
    throw new AgentAuthError('LOCAL_ACCOUNT_REQUIRED', '활성 로컬 계정으로 로그인하세요.', 403);
  }
}
export function createAgentConnection(owner: Principal, input: Row) {
  humanOwner(owner);
  const allowedKeys = ['name', 'scopes', 'collection_ids', 'project_ids', 'clearance', 'expires_in_days', 'access_lifetime_seconds'];
  if (Object.keys(input).some((key) => !allowedKeys.includes(key))) throw new AgentAuthError('INVALID_ARGUMENT', '지원하지 않는 연결 설정입니다.', 400);
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (!name || name.length > 100) throw new AgentAuthError('INVALID_ARGUMENT', 'Agent 이름은 1~100자여야 합니다.', 400);
  const scopes = strings(input.scopes ?? ['knowledge:read'], 'scopes');
  if (!scopes.includes('knowledge:read') || scopes.some((scope) => !(AGENT_SCOPES as readonly string[]).includes(scope))) {
    throw new AgentAuthError('INVALID_ARGUMENT', '지원하는 Agent 권한을 선택하세요.', 400);
  }
  if (scopes.some((scope) => scope !== 'knowledge:read') && !owner.roles.some((role) => ['knowledge-curator', 'knowledge-admin', 'admin', 'platform-admin'].includes(role))) {
    throw new AgentAuthError('SCOPE_NOT_ALLOWED', '변경 권한을 위임하려면 지식 관리 권한이 필요합니다.', 403);
  }
  const scope = AuthorizationService.resolveScope(owner);
  const collectionIds = strings(input.collection_ids ?? scope.pushdown.collectionIds, 'collection_ids');
  const projectIds = strings(input.project_ids ?? agentGrantOptions(owner).project_ids, 'project_ids');
  const clearance = (input.clearance ?? owner.clearance) as SecurityLabel;
  if (collectionIds.some((value) => !scope.pushdown.collectionIds.includes(value)) || projectIds.some((value) => value === '*'
    || (!scope.pushdown.projectIds.includes('*') && !scope.pushdown.projectIds.includes(value)))
    || !labels.includes(clearance) || labels.indexOf(clearance) > labels.indexOf(owner.clearance)) {
    throw new AgentAuthError('SCOPE_NOT_ALLOWED', '현재 계정이 사용할 수 있는 자료 범위만 위임할 수 있습니다.', 403);
  }
  const days = input.expires_in_days === undefined ? 30 : input.expires_in_days;
  const lifetime = input.access_lifetime_seconds === undefined ? 3600 : input.access_lifetime_seconds;
  if (days !== 'never' && (!Number.isInteger(days) || days < 1 || days > maxDays)) {
    throw new AgentAuthError('INVALID_ARGUMENT', '연결 기간은 1~3650일 또는 무기한을 선택하세요.', 400);
  }
  if (lifetime === 'never' ? days !== 'never' : !Number.isInteger(lifetime) || lifetime < 60 || lifetime > maxDays * 86400) {
    throw new AgentAuthError('INVALID_ARGUMENT', '접근 토큰은 1분~3650일로 지정하세요. 무기한 토큰은 무기한 연결에서만 발급됩니다.', 400);
  }
  return transaction((db) => {
    const count = db.prepare('SELECT count(*) AS count FROM agent_connections WHERE tenant_id = ? AND owner_id = ? AND revoked_at IS NULL AND (expires_at = ? OR expires_at > ?)')
      .get(owner.tenantId, owner.principalId, noExpiry, nowIso()) as { count: number };
    if (count.count >= 30) throw new AgentAuthError('CONNECTION_LIMIT', '활성 연결은 계정당 최대 30개입니다.', 409);
    const row = { id: id('acon'), tenant_id: owner.tenantId, owner_id: owner.principalId, name, scopes_json: JSON.stringify(scopes),
      collection_ids_json: JSON.stringify(collectionIds), project_ids_json: JSON.stringify(projectIds), clearance,
      access_lifetime_seconds: lifetime === 'never' ? 0 : lifetime,
      expires_at: days === 'never' ? noExpiry : new Date(Date.now() + days * 86400000).toISOString(), created_at: nowIso() };
    db.prepare(`INSERT INTO agent_connections (id, tenant_id, owner_id, name, scopes_json, collection_ids_json, project_ids_json, clearance, expires_at, created_at, access_lifetime_seconds)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(row.id, row.tenant_id, row.owner_id, name, row.scopes_json, row.collection_ids_json, row.project_ids_json, clearance, row.expires_at, row.created_at, row.access_lifetime_seconds);
    audit(owner, 'agent.connection.create', row.id, { scopes, collection_ids: collectionIds, expires_at: expiration(row.expires_at), access_lifetime_seconds: lifetime });
    return { connection: publicConnection(row), ...mint(row) };
  });
}
function publicConnection(row: Row) {
  return { id: row.id, name: row.name, owner_id: row.owner_id, scopes: JSON.parse(row.scopes_json),
    collection_ids: JSON.parse(row.collection_ids_json), project_ids: JSON.parse(row.project_ids_json), clearance: row.clearance,
    expires_at: expiration(row.expires_at), access_lifetime_seconds: row.access_lifetime_seconds === 0 ? 'never' : row.access_lifetime_seconds,
    ...(row.revision ? { revision: row.revision, access_expires_at: expiration(row.access_expires_at) } : {}),
    revoked_at: row.revoked_at || null, last_used_at: row.last_used_at || null, created_at: row.created_at };
}
export function listAgentConnections(owner: Principal) {
  humanOwner(owner);
  return (getDb().prepare(`SELECT c.*, k.id AS revision, k.access_expires_at FROM agent_connections c
    LEFT JOIN agent_credentials k ON k.connection_id = c.id AND k.rotated_at IS NULL
    WHERE c.tenant_id = ? AND c.owner_id = ? ORDER BY c.created_at DESC LIMIT 200`)
    .all(owner.tenantId, owner.principalId) as Row[]).map(publicConnection);
}
export function rotateAgentConnection(owner: Principal, connectionId: string, revision: unknown) {
  humanOwner(owner);
  return transaction(db => {
    const row = db.prepare('SELECT * FROM agent_connections WHERE id = ? AND tenant_id = ? AND owner_id = ?')
      .get(connectionId, owner.tenantId, owner.principalId) as Row | undefined;
    if (!row) throw new AgentAuthError('RESOURCE_NOT_FOUND', '연결을 찾을 수 없습니다.', 404);
    if (row.revoked_at || expired(row.expires_at)) throw new AgentAuthError('INACTIVE_CONNECTION', '만료되거나 회수된 연결입니다.', 409);
    activeOwner(row);
    // A stale tab or a concurrent client refresh must not invalidate a newer credential.
    if (typeof revision !== 'string' || !db.prepare('UPDATE agent_credentials SET rotated_at = ? WHERE id = ? AND connection_id = ? AND rotated_at IS NULL')
      .run(nowIso(), revision, connectionId).changes) {
      throw new AgentAuthError('STALE_CREDENTIAL', '토큰이 변경되었습니다. 연결 목록을 새로 고침하세요.', 409);
    }
    audit(owner, 'agent.credential.replace', connectionId);
    return { connection: publicConnection(row), ...mint(row) };
  });
}
export function revokeAgentConnection(owner: Principal, connectionId: string): void {
  humanOwner(owner);
  transaction((db) => {
    const row = db.prepare('SELECT * FROM agent_connections WHERE id = ? AND tenant_id = ? AND owner_id = ?').get(connectionId, owner.tenantId, owner.principalId) as Row | undefined;
    if (!row) throw new AgentAuthError('RESOURCE_NOT_FOUND', '연결을 찾을 수 없습니다.', 404);
    db.prepare('UPDATE agent_connections SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?').run(nowIso(), connectionId);
    db.prepare("UPDATE sessions SET status = 'cancelled' WHERE tenant_id = ? AND principal_id = ? AND status = 'active'")
      .run(owner.tenantId, `agent:${connectionId}`);
    audit(owner, 'agent.connection.revoke', connectionId);
  });
}
export function refreshAgentCredential(token: unknown) {
  if (typeof token !== 'string' || !/^paikp_rt_[A-Za-z0-9_-]{43}$/u.test(token)) throw deny();
  let reused = false;
  const result = transaction((db) => {
    const credential = db.prepare('SELECT * FROM agent_credentials WHERE refresh_hash = ?').get(sha256(token)) as Row | undefined;
    if (!credential || expired(credential.refresh_expires_at)) throw deny();
    const row = db.prepare('SELECT * FROM agent_connections WHERE id = ?').get(credential.connection_id) as Row;
    const owner = activeOwner(row);
    if (credential.rotated_at) {
      db.prepare('UPDATE agent_connections SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?').run(nowIso(), row.id);
      audit(owner, 'agent.credential.reuse_denied', row.id); reused = true; return null;
    }
    db.prepare('UPDATE agent_credentials SET rotated_at = ? WHERE id = ?').run(nowIso(), credential.id);
    audit(owner, 'agent.credential.refresh', row.id);
    return mint(row);
  });
  if (reused || !result) throw deny();
  return result;
}
export function authenticateAgentToken(token: string): Principal {
  if (!/^paikp_at_[A-Za-z0-9_-]{43}$/u.test(token)) throw deny();
  const db = getDb();
  const credential = db.prepare('SELECT * FROM agent_credentials WHERE access_hash = ?').get(sha256(token)) as Row | undefined;
  if (!credential || credential.rotated_at || expired(credential.access_expires_at)) throw deny();
  const row = db.prepare('SELECT * FROM agent_connections WHERE id = ?').get(credential.connection_id) as Row;
  const principal = delegatedPrincipal(row, credential.id);
  if (!row.last_used_at || Date.now() - Date.parse(row.last_used_at) > 60000) db.prepare('UPDATE agent_connections SET last_used_at = ? WHERE id = ?').run(nowIso(), row.id);
  return principal;
}
/** Recheck queued or model-backed operations; revoked or narrowed grants cannot survive as an old snapshot. */
export function assertAgentActive(principal: Principal): void {
  if (!principal.agent) return;
  // Only an executing, server-linked Workflow Task may use its durable connection
  // grant. Ordinary requests and standalone Tasks still require their credential.
  const taskId = currentTaskId();
  if (taskId && getDb().prepare(`SELECT 1 FROM workflow_tool_tasks l JOIN tasks t ON t.id=l.task_id
    WHERE t.id=? AND t.tenant_id=? AND t.principal_id=? AND l.tenant_id=t.tenant_id`).get(taskId, principal.tenantId, principal.principalId)) {
    assertTaskActive();
    assertAgentConnectionActive(principal);
    return;
  }
  const credential = getDb().prepare('SELECT * FROM agent_credentials WHERE id = ? AND connection_id = ?')
    .get(principal.agent.credentialId, principal.agent.connectionId) as Row | undefined;
  if (!credential || credential.rotated_at || expired(credential.access_expires_at)) throw deny();
  const row = getDb().prepare('SELECT * FROM agent_connections WHERE id = ?').get(principal.agent.connectionId) as Row;
  const live = delegatedPrincipal(row, credential.id);
  if (AuthorizationService.resolveScope(live).aclFingerprint !== AuthorizationService.resolveScope(principal).aclFingerprint) {
    throw new AgentAuthError('AGENT_SCOPE_CHANGED', 'Agent 권한이 변경되었습니다. 현재 권한으로 다시 요청하세요.', 403);
  }
}
/** Resolve configured worker grants without minting or extending a credential. */
export function agentConnectionPrincipal(tenantId: string, connectionId: string): Principal {
  const row = getDb().prepare('SELECT * FROM agent_connections WHERE tenant_id = ? AND id = ?').get(tenantId, connectionId) as Row | undefined;
  if (!row) throw deny();
  return delegatedPrincipal(row, '');
}
/** Accepted durable work follows the connection's current grants, independently of access-token rotation. */
export function assertAgentConnectionActive(principal: Principal): void {
  if (!principal.agent) return;
  const live = agentConnectionPrincipal(principal.tenantId, principal.agent.connectionId);
  if (AuthorizationService.resolveScope(live).aclFingerprint !== AuthorizationService.resolveScope(principal).aclFingerprint) {
    throw new AgentAuthError('AGENT_SCOPE_CHANGED', 'Agent 권한이 변경되었습니다. 현재 권한으로 다시 요청하세요.', 403);
  }
}
const readToolScopes = new Set(['knowledge.read', 'document.read', 'evidence.read', 'graph.read', 'ontology.read', 'wiki.read',
  'faq.read', 'person.read', 'project.read', 'process.read', 'context.build', 'agent.read', 'workflow.read']);
export function agentToolAllowed(principal: Principal, tool: { name: string; required_scopes: string[] }): boolean {
  if (!principal.agent) return true;
  const scopes = principal.agent.scopes;
  if (['workflow.create','workflow.update'].includes(tool.name)) return scopes.includes('workflows:write');
  if (['workflow.start','workflow.resume','workflow.cancel'].includes(tool.name)) return scopes.includes('workflows:execute');
  if (['workflow.get_status','workflow.list_runs','workflow.send_event'].includes(tool.name)) return scopes.includes('workflows:execute') || scopes.includes('tasks:execute');
  if (['workflow.plan','workflow.simulate'].includes(tool.name)) return scopes.includes('knowledge:read');
  if (['agent.delegate','agent.list_executors'].includes(tool.name)) return scopes.includes('tasks:execute');
  if (['knowledge.propose_change', 'knowledge.get_change', 'knowledge.get_change_target', 'knowledge.preview_bundled_update'].includes(tool.name)) return scopes.includes('knowledge:propose');
  if (['task.submit', 'task.status', 'task.cancel', 'task.result', 'task.retry', 'run.start', 'run.status', 'run.complete'].includes(tool.name)) return scopes.includes('tasks:execute');
  return scopes.includes('knowledge:read') && tool.required_scopes.length > 0 && tool.required_scopes.every((scope) => readToolScopes.has(scope));
}
export function assertAgentHttpAccess(principal: Principal, method: string, path: string): void {
  if (!principal.agent || path === '/mcp') return;
  const scopes = principal.agent.scopes;
  if (method === 'GET' && path === '/api/v1/model-settings' && scopes.includes('knowledge:read')) return;
  if (method === 'GET' && ['/api/v1/workflow-tools','/api/v1/workflow-role-policies'].includes(path) && scopes.some(scope => ['knowledge:read','workflows:write','workflows:execute'].includes(scope))) return;
  if (scopes.includes('knowledge:read') && (method === 'GET' && /^\/api\/v1\/workflows(?:\/[^/]+(?:\/(?:versions(?:\/[^/]+)?|readiness))?)?$/u.test(path)
    || method === 'POST' && (path === '/api/v1/workflows/validate' || /^\/api\/v1\/workflows\/[^/]+\/(?:plan|simulate)$/u.test(path)))) return;
  if (scopes.includes('workflows:write') && (method === 'POST' && path === '/api/v1/workflows'
    || method === 'PUT' && /^\/api\/v1\/workflows\/[^/]+$/u.test(path))) return;
  if (scopes.includes('workflows:execute') && method === 'POST' && (/^\/api\/v1\/workflows\/[^/]+\/execute$/u.test(path)
    || /^\/api\/v1\/workflow-runs\/[^/]+\/(?:resume|execute|cancel)$/u.test(path))) return;
  if ((scopes.includes('tasks:execute') || scopes.includes('workflows:execute')) && (method === 'GET' && /^\/api\/v1\/workflow-runs(?:\/[^/]+)?$/u.test(path)
    || method === 'POST' && /^\/api\/v1\/workflow-runs\/[^/]+\/steps\/[^/]+\/events$/u.test(path))) return;
  if (scopes.includes('tasks:execute') && ((method === 'GET' && path === '/api/v1/agent-executors')
    || (method === 'POST' && /^\/api\/v1\/agent-executors\/[^/]+\/(?:claim|heartbeat|complete)$/u.test(path))
    || (method === 'POST' && path === '/api/v1/agent-delegations'))) return;
  if (method === 'GET' && /^\/api\/v1\/knowledge-change-targets\/(?:wiki|faq|source|statement|relation|entity)\/[^/]+$/u.test(path) && scopes.includes('knowledge:propose')) return;
  if (method === 'POST' && /^\/api\/v1\/bundled-packs\/[^/]+\/entries\/[^/]+\/wiki-merge\/preview$/u.test(path) && scopes.includes('knowledge:propose')) return;
  if (method === 'GET' && path === '/api/v1/knowledge-grounding-rules' && scopes.includes('knowledge:read')) return;
  if (method === 'GET' && /^\/api\/v1\/impact\/[^/]+$/u.test(path) && scopes.includes('knowledge:read')) return;
  if (method === 'GET' && /^\/api\/v1\/documents\/[^/]+\/source-provenance$/u.test(path) && scopes.includes('knowledge:read')) return;
  const read = /^\/api\/v1\/(?:me|collections|search(?:\/[^/]+)?|documents(?:\/[^/]+(?:\/(?:versions(?:\/[^/]+)?|fragments))?)?|entities(?:\/[^/]+(?:\/[^/]+)?)?|graph(?:\/[^/]+)?|wiki(?:\/[^/]+)?|faq(?:\/[^/]+)?|context-packs\/[^/]+|tools|agents|ontology(?:\/[^/]+)?)$/u;
  const query = /^\/api\/v1\/(?:ask|documents\/compare|sessions|context-packs(?:\/[^/]+\/compact)?)$/u;
  const upload = /^\/api\/v1\/documents(?:\/[^/]+\/versions)?$/u;
  const changes = /^\/api\/v1\/knowledge-changes(?:\/[^/]+)?$/u;
  const tasks = /^\/api\/v1\/(?:tasks|runs)(?:\/[^/]+(?:\/(?:cancel|result|retry|complete|export))?)?$/u;
  if ((scopes.includes('knowledge:read') && ((method === 'GET' && read.test(path)) || (method === 'POST' && query.test(path))))
    || (scopes.includes('documents:write') && method === 'POST' && upload.test(path))
    || (scopes.includes('knowledge:propose') && ['GET', 'POST'].includes(method) && changes.test(path))
    || (scopes.includes('tasks:execute') && ['GET', 'POST'].includes(method) && tasks.test(path))) return;
  throw new AgentAuthError('AGENT_SCOPE_DENIED', '이 연결에 허용되지 않은 작업입니다.', 403);
}

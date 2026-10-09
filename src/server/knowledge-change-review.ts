import type { EffectiveScope, Principal } from '../shared/types.js';
import { getDb } from './db.js';
import { sha256 } from './id.js';
import { getKnowledgeChange, KnowledgeChangeError, knowledgeRevision } from './knowledge-changes.js';
import { materializedPageVisible,entityVisible } from './knowledge-visibility.js';
import {identitySnapshot} from './entity-identities.js';

type Row = Record<string, any>;

function appliedAndCurrent(scope: EffectiveScope, change: Row): boolean {
  if (change.status !== 'applied') return false;
  if (change.target_type === 'source') return change.source_review?.is_current === true && !change.source_review.stale;
  if(change.target_type==='entity') {
    const entity=identitySnapshot(scope.tenantId,change.target_id);
    return !!entity&&knowledgeRevision(entity)===change.applied_revision&&entityVisible(scope,entity);
  }
  if (['statement','relation'].includes(change.target_type)) return change.structured_review?.is_current === true && !change.structured_review.stale;
  const page = getDb().prepare('SELECT * FROM materialized_pages WHERE tenant_id=? AND id=?').get(scope.tenantId, change.target_id);
  return Boolean(page && knowledgeRevision(page) === change.applied_revision && materializedPageVisible(scope, page));
}

/** Re-read live changes instead of returning cached task output, which may contain revoked evidence. */
export function knowledgeChangeReviewContext(principal: Principal, scope: EffectiveScope, row: Row) {
  const change = getKnowledgeChange(principal, scope, row.id);
  const link = getDb().prepare('SELECT * FROM knowledge_change_rechecks WHERE tenant_id=? AND change_id=? ORDER BY sequence DESC LIMIT 1')
    .get(scope.tenantId, row.id) as Row | undefined;
  if (!link) return { change, recheck: null, active: false, applied: false, revision: sha256(JSON.stringify(row)) };
  const task = getDb().prepare('SELECT id,principal_id,status,created_at,updated_at FROM tasks WHERE tenant_id=? AND id=?')
    .get(scope.tenantId, link.task_id) as Row | undefined;
  const child = getDb().prepare(`SELECT c.id,c.status,c.updated_at FROM knowledge_changes c JOIN tasks t
    ON t.tenant_id=c.tenant_id AND t.principal_id=c.requested_by AND json_extract(t.args_json,'$.request_key')=c.request_key
    WHERE c.tenant_id=? AND t.id=? LIMIT 1`)
    .get(scope.tenantId, link.task_id) as Row | undefined;
  let result: Row | null = null, unavailable = false;
  if (child) {
    try { result = getKnowledgeChange(principal, scope, child.id); }
    catch (error) { if (!(error instanceof KnowledgeChangeError && error.status === 404)) throw error; unavailable = true; }
  }
  const active = Boolean(task && ['queued','running'].includes(task.status));
  const applied = !active && Boolean(result && appliedAndCurrent(scope, result));
  const recheck = {
    task_id: task?.principal_id === scope.principalId ? task.id : null,
    status: task?.status || 'unavailable', created_at: link.created_at,
    can_cancel: active && task?.principal_id === scope.principalId && child?.status !== 'applied',
    result, result_unavailable: unavailable, applied_and_current: applied,
  };
  // Progress updates do not invalidate an editor. A new attempt, terminal outcome,
  // changed visibility, rollback or invalidated result does invalidate it.
  return { change, recheck, active, applied,
    revision: sha256(JSON.stringify([row, link.sequence, task?.status || null, child || null, unavailable, applied])) };
}

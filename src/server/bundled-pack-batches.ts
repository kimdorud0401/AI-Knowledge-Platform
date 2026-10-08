import type { Principal } from '../shared/types.js';
import { getDb, transaction } from './db.js';
import { id, nowIso, sha256 } from './id.js';
import { appendAudit } from './audit.js';
import { getBundledEntryContext, BundledPackReviewError } from './bundled-pack-review.js';
import { operateBundledEntry, resolveBundledManager } from './bundled-pack-operations.js';

type Action = 'install_missing' | 'update_available' | 'delete_sources' | 'restore_deleted';
type EntryAction = 'install_source' | 'update_source' | 'delete_source' | 'restore_source';
interface Options { action: Action; include_customized: boolean }
interface Item { entry_key: string; title: string; revision: string; action: EntryAction | null; skip_reason: string | null;
  status: 'pending' | 'applied' | 'failed' | 'skipped'; result?: Record<string, unknown>; error?: {code: string; message: string} }
interface Plan extends Options { revision: string; items: Item[] }
type Batch = { id: string; tenant_id: string; principal_id: string; pack_key: string; request_key: string; request_hash: string;
  plan_json: string; reason: string; created_at: string; updated_at: string };
const active = new Map<string, Promise<ReturnType<typeof readBundledBatch>>>();
function fail(code: string, message: string, status = 409): never { throw new BundledPackReviewError(code, message, status); }

function parseOptions(value: unknown, extra: string[] = []): Options {
  const input = value as Record<string, unknown>;
  if (!input || Array.isArray(input) || Object.keys(input).some(key => !['action', 'include_customized', ...extra].includes(key))
    || typeof input.action !== 'string' || !['install_missing', 'update_available', 'delete_sources', 'restore_deleted'].includes(input.action)
    || input.include_customized !== undefined && typeof input.include_customized !== 'boolean'
    || input.include_customized && input.action !== 'delete_sources') fail('INVALID_ARGUMENT', '팩 처리 방법과 사용자 수정 포함 여부를 확인하세요.', 400);
  return { action: input.action as Action, include_customized: input.include_customized === true };
}

/** A preview contains only readable entries and binds every displayed item to its current revision. */
export function previewBundledBatch(original: Principal, packKey: string, value: unknown): Plan {
  const options = parseOptions(value), { principal, scope } = resolveBundledManager(original);
  const keys = getDb().prepare('SELECT entry_key FROM bundled_seed_entries WHERE tenant_id=? AND pack_key=? ORDER BY entry_key').all(scope.tenantId, packKey);
  const items: Item[] = [];
  for (const key of keys) {
    let current;
    try { current = getBundledEntryContext(principal, scope, packKey, String(key.entry_key)); }
    catch (error) { if (error instanceof BundledPackReviewError && error.status === 404) continue; throw error; }
    const { view, document } = current;
    let action: EntryAction | null = null, skip = '변경 대상이 아닙니다.';
    if (options.action === 'delete_sources' && document && document.status !== 'deleted') {
      if (view.state === 'customized' && !options.include_customized) skip = '사용자 수정 보존';
      else action = 'delete_source';
    } else if (options.action === 'restore_deleted' && document?.status === 'deleted') action = 'restore_source';
    else if (view.state === 'deleted') skip = '삭제 상태 보존';
    else if (view.state === 'customized') skip = '사용자 수정 보존';
    else if (view.update_deferred) skip = '이번 배포 보류 유지';
    else if (options.action === 'install_missing' && !document) action = 'install_source';
    else if (options.action === 'update_available' && document && view.update_available) action = 'update_source';
    items.push({ entry_key: view.entry_key, title: view.title, revision: view.revision, action, skip_reason: action ? null : skip, status: action ? 'pending' : 'skipped' });
    if (items.length > 1000) fail('BATCH_LIMIT_EXCEEDED', '팩 일괄 처리는 접근 가능한 항목 1,000개까지 지원합니다.', 400);
  }
  if (!items.length) fail('RESOURCE_NOT_FOUND', '접근 가능한 기본 자료 팩을 찾을 수 없습니다.', 404);
  return { ...options, revision: sha256(JSON.stringify([scope.aclFingerprint, packKey, options, items])), items };
}

function accessibleBatch(original: Principal, packKey: string, batchId: string): { row: Batch; plan: Plan } {
  const { principal, scope } = resolveBundledManager(original);
  const row = getDb().prepare('SELECT * FROM bundled_pack_batches WHERE id=? AND tenant_id=? AND principal_id=? AND pack_key=?')
    .get(batchId, scope.tenantId, scope.principalId, packKey) as Batch | undefined;
  if (!row) fail('RESOURCE_NOT_FOUND', '일괄 처리 기록을 찾을 수 없습니다.', 404);
  const plan = JSON.parse(row.plan_json) as Plan;
  // Recheck current ACL before exposing stored titles, errors or completed results.
  for (const item of plan.items) getBundledEntryContext(principal, scope, packKey, item.entry_key);
  return { row, plan };
}
export function readBundledBatch(original: Principal, packKey: string, batchId: string) {
  const { row, plan } = accessibleBatch(original, packKey, batchId);
  const counts = { pending: 0, applied: 0, failed: 0, skipped: 0 };
  for (const item of plan.items) counts[item.status]++;
  return { id: row.id, pack_key: row.pack_key, action: plan.action, include_customized: plan.include_customized,
    reason: row.reason, created_at: row.created_at, updated_at: row.updated_at, counts,
    status: counts.pending ? 'pending' : counts.failed ? 'needs_review' : 'completed', items: plan.items };
}
export function listBundledBatches(original: Principal, packKey: string) {
  const { scope } = resolveBundledManager(original);
  const rows = getDb().prepare('SELECT id FROM bundled_pack_batches WHERE tenant_id=? AND principal_id=? AND pack_key=? ORDER BY created_at DESC,id DESC LIMIT 20')
    .all(scope.tenantId, scope.principalId, packKey);
  return { batches: rows.flatMap(row => {
    try { const { items: _items, ...summary } = readBundledBatch(original, packKey, String(row.id)); return [summary]; }
    catch (error) { if (error instanceof BundledPackReviewError && error.status === 404) return []; throw error; }
  }) };
}

export function createBundledBatch(original: Principal, packKey: string, value: unknown) {
  const options = parseOptions(value, ['revision', 'reason', 'request_key']);
  const input = value as Record<string, unknown>, { scope } = resolveBundledManager(original);
  if (typeof input.revision !== 'string' || !/^[a-f0-9]{64}$/u.test(input.revision)
    || typeof input.reason !== 'string' || input.reason.trim().length < 5 || input.reason.length > 2000
    || typeof input.request_key !== 'string' || !/^[\w.:-]{8,128}$/u.test(input.request_key)) fail('INVALID_ARGUMENT', '미리보기 버전·요청 키·판단 근거가 필요합니다.', 400);
  const reason = input.reason.trim(), requestKey = input.request_key;
  const hash = sha256(JSON.stringify([packKey, options, input.revision, reason]));
  const previous = getDb().prepare('SELECT id,request_hash FROM bundled_pack_batches WHERE tenant_id=? AND principal_id=? AND request_key=?')
    .get(scope.tenantId, scope.principalId, requestKey);
  if (previous) {
    if (previous.request_hash !== hash) fail('REQUEST_KEY_CONFLICT', '같은 요청 키에 다른 일괄 처리를 보낼 수 없습니다.');
    return readBundledBatch(original, packKey, String(previous.id));
  }
  const plan = previewBundledBatch(original, packKey, options);
  if (plan.revision !== input.revision) fail('BUNDLED_REVISION_CONFLICT', '미리보기 이후 자료 또는 권한이 변경되었습니다. 다시 확인하세요.');
  if (!plan.items.some(item => item.action)) fail('BATCH_EMPTY', '현재 조건으로 처리할 항목이 없습니다.', 400);
  const batchId = id('bpb'), at = nowIso();
  transaction(db => {
    db.prepare('INSERT INTO bundled_pack_batches VALUES (?,?,?,?,?,?,?,?,?,?)')
      .run(batchId, scope.tenantId, scope.principalId, packKey, requestKey, hash, JSON.stringify(plan), reason, at, at);
    appendAudit({ tenantId: scope.tenantId, principalId: scope.principalId, action: 'bundled.batch_planned', resourceType: 'bundled_pack',
      resourceId: packKey, correlationId: batchId, details: { action: options.action, revision: plan.revision, reason, selected: plan.items.filter(item => item.action).length } });
  });
  return readBundledBatch(original, packKey, batchId);
}

/** One bounded chunk; persisted entry idempotency makes resume safe after a lost response or process restart. */
export async function runBundledBatch(original: Principal, packKey: string, batchId: string, value: unknown = {}) {
  const input = value as Record<string, unknown>;
  if (!input || Array.isArray(input) || Object.keys(input).some(key => key !== 'limit')
    || input.limit !== undefined && (!Number.isInteger(input.limit) || Number(input.limit) < 1 || Number(input.limit) > 10)) fail('INVALID_ARGUMENT', '한 번에 처리할 항목 수는 1~10개입니다.', 400);
  accessibleBatch(original, packKey, batchId);
  if (active.has(batchId)) { await active.get(batchId); return readBundledBatch(original, packKey, batchId); }
  const run = async () => {
    const { row, plan } = accessibleBatch(original, packKey, batchId);
    for (const item of plan.items.filter(item => item.status === 'pending').slice(0, Number(input.limit ?? 8))) {
      // Recheck even for a reused request, including local account revocation.
      accessibleBatch(original, packKey, batchId);
      try {
        item.result = await operateBundledEntry(original, packKey, item.entry_key, { action: item.action, revision: item.revision,
          reason: row.reason, request_key: `batch:${batchId}:${sha256(item.entry_key)}` });
        item.status = 'applied';
      } catch (error) {
        if (error instanceof BundledPackReviewError && [403, 404].includes(error.status)) throw error;
        item.status = 'failed';
        item.error = error instanceof BundledPackReviewError ? { code: error.code, message: error.message }
          : { code: 'BATCH_ENTRY_FAILED', message: '이 항목을 처리하지 못했습니다. 최신 비교 내용을 확인한 뒤 새 작업으로 다시 시도하세요.' };
      }
      getDb().prepare('UPDATE bundled_pack_batches SET plan_json=?,updated_at=? WHERE id=? AND tenant_id=? AND principal_id=?')
        .run(JSON.stringify(plan), nowIso(), batchId, row.tenant_id, row.principal_id);
    }
    return readBundledBatch(original, packKey, batchId);
  };
  const promise = run(); active.set(batchId, promise);
  try { return await promise; } finally { active.delete(batchId); }
}

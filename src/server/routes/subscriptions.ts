import type { Express } from 'express';
import { context, problem } from '../http/context.js';
import { getDb, transaction } from '../db.js';
import { appendAudit } from '../audit.js';
import { id, nowIso, sha256 } from '../id.js';
import { normalizeSubscriptionKeyword } from '../subscriptions.js';
import { documentVisible, entityVisible } from '../knowledge-visibility.js';
import type { EffectiveScope } from '../../shared/types.js';

type Row = Record<string, any>;
function target(scope: EffectiveScope, type: string, targetId: string): Row | undefined {
  if (!['document', 'entity'].includes(type)) return;
  const row = getDb().prepare(`SELECT * FROM ${type === 'document' ? 'documents' : 'entities'} WHERE tenant_id=? AND id=?`).get(scope.tenantId, targetId) as Row | undefined;
  return row && (type === 'document' ? documentVisible(scope, targetId) : entityVisible(scope, row)) ? row : undefined;
}

export function registerSubscriptionRoutes(app: Express): void {
  app.post('/api/v1/subscriptions', (req, res) => {
    const { scope, correlationId } = context(res);
    const fail = (status: number, code: string, detail: string) => res.status(status).type('application/problem+json').json(problem(status, code, 'Subscription request failed', detail, correlationId));
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body) || Object.keys(req.body).some((key) => !['target_type','target_id','keyword','topic_keyword'].includes(key))) { fail(400, 'INVALID_ARGUMENT', '구독할 자료 또는 키워드를 확인하세요.'); return; }
    const type = String(req.body.target_type || '').trim().toLowerCase();
    if (!['document','entity','topic'].includes(type)) { fail(400, 'SUBSCRIPTION_TARGET_TYPE_INVALID', '문서, 연결 지식, 키워드만 구독할 수 있습니다.'); return; }
    const targetId = type === 'topic' ? null : String(req.body.target_id || '').trim();
    const keyword = type === 'topic' ? String(req.body.keyword || req.body.topic_keyword || req.body.target_id || '').trim() : null;
    const normalized = keyword ? normalizeSubscriptionKeyword(keyword) : null;
    if (type === 'topic' && (!normalized || keyword!.length > 200)) { fail(400, 'SUBSCRIPTION_KEYWORD_INVALID', '구독 키워드는 1~200자여야 합니다.'); return; }
    if (type !== 'topic' && (!targetId || !target(scope, type, targetId))) { fail(404, 'RESOURCE_NOT_FOUND', '구독할 자료를 찾을 수 없습니다.'); return; }
    const db = getDb();
    const existing = db.prepare(`SELECT * FROM subscriptions WHERE tenant_id=? AND principal_id=? AND target_type=? AND COALESCE(target_id,'')=? AND COALESCE(normalized_keyword,'')=?`)
      .get(scope.tenantId, scope.principalId, type, targetId || '', normalized || '');
    if (existing) { res.json(existing); return; }
    if (Number(db.prepare('SELECT count(*) AS n FROM subscriptions WHERE tenant_id=? AND principal_id=?').get(scope.tenantId, scope.principalId)?.n) >= 200) { fail(429, 'SUBSCRIPTION_LIMIT', '구독은 계정당 200개까지 등록할 수 있습니다.'); return; }
    const subscriptionId = id('sub');
    transaction((tx) => {
      tx.prepare('INSERT INTO subscriptions (id,tenant_id,principal_id,target_type,target_id,keyword,normalized_keyword,created_at) VALUES (?,?,?,?,?,?,?,?)')
        .run(subscriptionId, scope.tenantId, scope.principalId, type, targetId, keyword, normalized, nowIso());
      appendAudit({ tenantId: scope.tenantId, principalId: scope.principalId, action: 'subscription.create', resourceType: 'subscription', resourceId: subscriptionId, correlationId,
        details: { target_type: type, target_id: targetId, keyword } });
    });
    res.status(201).json(db.prepare('SELECT * FROM subscriptions WHERE id=?').get(subscriptionId));
  });
  app.get('/api/v1/subscriptions', (req, res) => {
    const { scope, correlationId } = context(res);
    if (Object.keys(req.query).some((key) => !['target_type','target_id','keyword'].includes(key)) || Object.values(req.query).some((value) => typeof value !== 'string')) {
      res.status(400).json(problem(400, 'INVALID_ARGUMENT', 'Invalid subscription query', '구독 조회 조건을 확인하세요.', correlationId)); return;
    }
    const items = (getDb().prepare('SELECT * FROM subscriptions WHERE tenant_id=? AND principal_id=? ORDER BY created_at DESC,id DESC').all(scope.tenantId, scope.principalId) as Row[])
      .filter((row) => (!req.query.target_type || row.target_type === req.query.target_type) && (!req.query.target_id || row.target_id === req.query.target_id)
        && (!req.query.keyword || row.normalized_keyword === normalizeSubscriptionKeyword(String(req.query.keyword))))
      .map((row) => {
        const resource = target(scope, row.target_type, row.target_id);
        const available = row.target_type === 'topic' || Boolean(resource);
        // Keep the owner able to unsubscribe after access is removed, without revealing the old title.
        return { id: row.id, target_type: row.target_type, target_id: available ? row.target_id : null,
          keyword: row.keyword, title: row.target_type === 'topic' ? row.keyword : resource?.title || resource?.name || '더 이상 접근할 수 없는 자료', available, created_at: row.created_at };
      });
    res.json({ subscriptions: items, total: items.length });
  });
  app.delete('/api/v1/subscriptions/:id', (req, res) => {
    const { scope, correlationId } = context(res);
    transaction((db) => {
      const row = db.prepare('SELECT id FROM subscriptions WHERE tenant_id=? AND principal_id=? AND id=?').get(scope.tenantId, scope.principalId, String(req.params.id));
      if (row) {
        db.prepare('DELETE FROM subscriptions WHERE tenant_id=? AND principal_id=? AND id=?').run(scope.tenantId, scope.principalId, String(req.params.id));
        appendAudit({ tenantId: scope.tenantId, principalId: scope.principalId, action: 'subscription.delete', resourceType: 'subscription', resourceId: String(row.id), correlationId });
      }
    });
    res.status(204).end();
  });
  app.get('/api/v1/notifications', (req, res) => {
    const { scope, correlationId } = context(res);
    const limit = req.query.limit === undefined ? 50 : Number(req.query.limit);
    const fingerprint = sha256(scope.aclFingerprint);
    let after: { at: string; id: string } | undefined;
    try {
      if (!Number.isInteger(limit) || limit < 1 || limit > 200 || Object.keys(req.query).some((key) => !['limit','cursor'].includes(key)) || Object.values(req.query).some((value) => typeof value !== 'string')) throw new Error();
      if (req.query.cursor) {
        if (String(req.query.cursor).length > 1024) throw new Error();
        const value = JSON.parse(Buffer.from(String(req.query.cursor), 'base64url').toString());
        if (value.fingerprint !== fingerprint || typeof value.at !== 'string' || typeof value.id !== 'string') throw new Error();
        after = value;
      }
    } catch { res.status(400).json(problem(400, 'CURSOR_INVALID', 'Invalid notification query', '알림 조회 범위와 커서를 확인하세요.', correlationId)); return; }
    const rows = getDb().prepare('SELECT * FROM notifications WHERE tenant_id=? AND principal_id=? ORDER BY created_at DESC,id DESC').all(scope.tenantId, scope.principalId) as Row[];
    const visible: Row[] = rows.flatMap((row) => {
      const resource = target(scope, row.target_type, row.target_id);
      return resource ? [{ ...row, target_title: resource.title || resource.name, payload: JSON.parse(row.payload_json), payload_json: undefined }] : [];
    });
    const page = visible.filter((row) => !after || row.created_at < after.at || row.created_at === after.at && row.id < after.id).slice(0, limit + 1);
    const selected = page.slice(0, limit), last = selected.at(-1);
    res.json({ total: visible.length, unread: visible.filter((row) => !row.read_at).length, notifications: selected,
      cursor: page.length > limit && last ? Buffer.from(JSON.stringify({ at: last.created_at, id: last.id, fingerprint })).toString('base64url') : null });
  });
  app.patch('/api/v1/notifications/:id/read', (req, res) => {
    const { scope, correlationId } = context(res);
    const row = getDb().prepare('SELECT * FROM notifications WHERE tenant_id=? AND principal_id=? AND id=?').get(scope.tenantId, scope.principalId, String(req.params.id)) as Row | undefined;
    if (!row || !target(scope, row.target_type, row.target_id)) { res.status(404).json(problem(404, 'RESOURCE_NOT_FOUND', 'Not found', '알림을 찾을 수 없습니다.', correlationId)); return; }
    getDb().prepare('UPDATE notifications SET read_at=COALESCE(read_at,?) WHERE tenant_id=? AND principal_id=? AND id=?').run(nowIso(), scope.tenantId, scope.principalId, row.id);
    res.json({ id: row.id, read_at: getDb().prepare('SELECT read_at FROM notifications WHERE id=?').get(row.id)!.read_at });
  });
}

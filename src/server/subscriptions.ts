import type { DatabaseSync } from 'node:sqlite';
import { id, nowIso } from './id.js';

export interface SubscriptionChange {
  tenantId: string;
  changeType: string;
  targetType: 'document' | 'entity';
  targetId: string;
  referenceType: string;
  referenceId: string;
  referenceLink: string;
  topicText: string;
  details?: Record<string, unknown>;
}

interface SubscriptionRow {
  id: string;
  principal_id: string;
  target_type: 'document' | 'entity' | 'topic';
  target_id: string | null;
  keyword: string | null;
  normalized_keyword: string | null;
}

export function normalizeSubscriptionKeyword(value: string): string {
  return value.normalize('NFKC').toLocaleLowerCase().replace(/\s+/g, ' ').trim();
}

/** Writes user-facing notifications and their delivery events in the caller's transaction. */
export function emitSubscriptionNotifications(db: DatabaseSync, change: SubscriptionChange): number {
  const topicText = normalizeSubscriptionKeyword(change.topicText);
  const subscriptions = db.prepare(`SELECT id, principal_id, target_type, target_id, keyword, normalized_keyword
    FROM subscriptions
    WHERE tenant_id = ? AND (target_type = ? OR target_type = 'topic')
    ORDER BY created_at, id`)
    .all(change.tenantId, change.targetType) as unknown as SubscriptionRow[];
  let emitted = 0;

  for (const subscription of subscriptions) {
    const directMatch = subscription.target_type === change.targetType && subscription.target_id === change.targetId;
    const keyword = subscription.normalized_keyword || normalizeSubscriptionKeyword(subscription.keyword || '');
    const topicMatch = subscription.target_type === 'topic' && Boolean(keyword) && topicText.includes(keyword);
    if (!directMatch && !topicMatch) continue;

    const notificationId = id('ntf');
    const createdAt = nowIso();
    const payload = {
      change_type: change.changeType,
      target_type: change.targetType,
      target_id: change.targetId,
      reference_type: change.referenceType,
      reference_id: change.referenceId,
      reference_link: change.referenceLink,
      ...(change.details && Object.keys(change.details).length ? { details: change.details } : {}),
    };
    const inserted = db.prepare(`INSERT OR IGNORE INTO notifications
      (id, tenant_id, principal_id, subscription_id, change_type, target_type, target_id,
       reference_type, reference_id, reference_link, payload_json, read_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`) 
      .run(notificationId, change.tenantId, subscription.principal_id, subscription.id, change.changeType,
        change.targetType, change.targetId, change.referenceType, change.referenceId, change.referenceLink,
        JSON.stringify(payload), createdAt);
    if (Number(inserted.changes) === 0) continue;

    db.prepare(`INSERT INTO outbox (id, tenant_id, event_type, aggregate_id, payload_json, created_at)
      VALUES (?, ?, 'subscription.notify', ?, ?, ?)`) 
      .run(id('evt'), change.tenantId, notificationId, JSON.stringify({
        notification_id: notificationId,
        subscription_id: subscription.id,
        principal_id: subscription.principal_id,
        ...payload,
      }), createdAt);
    emitted += 1;
  }

  return emitted;
}

import { createHmac } from 'node:crypto';
import { getDb, transaction } from './db.js';
import { decryptTenantSecret } from './enterprise.js';
import { nowIso } from './id.js';

export const WEBHOOK_SIGNATURE_HEADER = 'x-paikp-signature';

type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

interface WebhookRow {
  id: string;
  tenant_id: string;
  endpoint_url: string;
  secret_ref: string;
  event_types_json: string;
  enabled: number;
  created_by: string;
  created_at: string;
  updated_at: string;
}

interface OutboxRow {
  id: string;
  tenant_id: string;
  event_type: string;
  aggregate_id: string;
  payload_json: string;
  published_at: string | null;
  attempt_count: number;
  last_attempt_at: string | null;
  last_error: string | null;
  created_at: string;
}

interface WebhookDeliveryRow {
  webhook_id: string;
  outbox_id: string;
  attempt_count: number;
  last_attempt_at: string | null;
  delivered_at: string | null;
  last_error: string | null;
  response_status: number | null;
}

export interface WebhookRecord {
  id: string;
  tenant_id: string;
  endpoint_url: string;
  secret_ref: string;
  event_types: string[];
  enabled: boolean;
  created_by: string;
  created_at: string;
  updated_at: string;
}

export interface OutboxEvent {
  id: string;
  tenant_id: string;
  event_type: string;
  aggregate_id: string;
  payload: JsonValue;
  created_at: string;
}

export interface WebhookHttpResponse {
  ok: boolean;
  status: number;
}

export type WebhookFetch = (
  input: string,
  init: { method: 'POST'; headers: Record<string, string>; body: string },
) => Promise<WebhookHttpResponse>;

export type WebhookSecret = string | Buffer;

export type WebhookSecretResolver = (
  secretRef: string,
  webhook: WebhookRecord,
) => WebhookSecret | Promise<WebhookSecret>;

export interface DeliverOutboxEventsOptions {
  /** Restrict delivery to one tenant. Omitting it processes tenants in outbox order. */
  tenantId?: string;
  /** Maximum number of unpublished outbox rows to inspect. */
  limit?: number;
  /** Maximum attempts for each webhook/outbox pair. */
  maxAttempts?: number;
  /** Injectable HTTP implementation for deterministic tests. */
  fetchImpl?: WebhookFetch;
  /** Resolves the stored secret reference without persisting secret material. */
  resolveSecret?: WebhookSecretResolver;
}

export interface WebhookDeliveryAttempt {
  webhook_id: string;
  outbox_id: string;
  event_type: string;
  attempt_count: number;
  delivered: boolean;
  response_status: number | null;
  error: string | null;
}

export interface DeliverOutboxEventsResult {
  scanned_events: number;
  matched_events: number;
  attempted_deliveries: number;
  delivered_deliveries: number;
  failed_deliveries: number;
  exhausted_deliveries: number;
  published_events: number;
  deliveries: WebhookDeliveryAttempt[];
}

function parseJson(value: string): JsonValue {
  try {
    return JSON.parse(value) as JsonValue;
  } catch {
    return value;
  }
}

function canonicalJson(value: JsonValue): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function eventTypes(row: WebhookRow): string[] {
  try {
    const parsed = JSON.parse(row.event_types_json) as unknown;
    if (Array.isArray(parsed)) {
      return parsed
        .filter((value): value is string => typeof value === 'string')
        .map((value) => value.trim())
        .filter(Boolean);
    }
    if (typeof parsed === 'string') {
      return parsed.split(',').map((value) => value.trim()).filter(Boolean);
    }
  } catch {
    // Treat a malformed or empty filter as matching all events. This preserves
    // delivery while an administrator repairs the registration.
  }
  return [];
}

function serializeWebhook(row: WebhookRow): WebhookRecord {
  return {
    id: row.id,
    tenant_id: row.tenant_id,
    endpoint_url: row.endpoint_url,
    secret_ref: decryptTenantSecret(row.tenant_id, row.secret_ref) || '',
    event_types: eventTypes(row),
    enabled: row.enabled === 1,
    created_by: row.created_by,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function matchesEvent(webhook: WebhookRecord, eventType: string): boolean {
  return webhook.event_types.length === 0
    || webhook.event_types.includes('*')
    || webhook.event_types.includes(eventType);
}

function serializeEvent(row: OutboxRow): OutboxEvent {
  return {
    id: row.id,
    tenant_id: row.tenant_id,
    event_type: row.event_type,
    aggregate_id: row.aggregate_id,
    payload: parseJson(row.payload_json),
    created_at: row.created_at,
  };
}

function defaultSecretResolver(secretRef: string): WebhookSecret {
  const environmentName = secretRef.startsWith('env:') ? secretRef.slice(4) : secretRef;
  const secret = process.env[environmentName];
  if (secret === undefined) {
    throw new Error(`Webhook secret reference could not be resolved: ${secretRef}`);
  }
  return secret;
}

function normalizedInteger(value: number | undefined, fallback: number, minimum: number, maximum: number): number {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value)) return fallback;
  return Math.min(maximum, Math.max(minimum, Math.floor(value)));
}

function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.slice(0, 2_000);
}

function recordAttempt(
  event: OutboxRow,
  webhook: WebhookRecord,
  attemptedAt: string,
  deliveredAt: string | null,
  responseStatus: number | null,
  deliveryError: string | null,
): number {
  return transaction((db) => {
    db.prepare(`INSERT INTO webhook_deliveries
      (webhook_id, outbox_id, attempt_count, last_attempt_at, delivered_at, last_error, response_status)
      VALUES (?, ?, 1, ?, ?, ?, ?)
      ON CONFLICT(webhook_id, outbox_id) DO UPDATE SET
        attempt_count = webhook_deliveries.attempt_count + 1,
        last_attempt_at = excluded.last_attempt_at,
        delivered_at = excluded.delivered_at,
        last_error = excluded.last_error,
        response_status = excluded.response_status`)
      .run(webhook.id, event.id, attemptedAt, deliveredAt, deliveryError, responseStatus);
    db.prepare(`UPDATE outbox
      SET attempt_count = attempt_count + 1, last_attempt_at = ?, last_error = ?
      WHERE id = ? AND tenant_id = ? AND published_at IS NULL`)
      .run(attemptedAt, deliveryError, event.id, event.tenant_id);
    const delivery = db.prepare(`SELECT attempt_count FROM webhook_deliveries
      WHERE webhook_id = ? AND outbox_id = ?`)
      .get(webhook.id, event.id) as { attempt_count: number };
    return delivery.attempt_count;
  });
}

function deliveryFor(webhookId: string, outboxId: string): WebhookDeliveryRow | undefined {
  return getDb().prepare(`SELECT * FROM webhook_deliveries WHERE webhook_id = ? AND outbox_id = ?`)
    .get(webhookId, outboxId) as unknown as WebhookDeliveryRow | undefined;
}

function currentFailure(matchedWebhooks: WebhookRecord[], outboxId: string): string | null {
  for (const webhook of matchedWebhooks) {
    const delivery = deliveryFor(webhook.id, outboxId);
    if (!delivery?.delivered_at) return delivery?.last_error || 'Webhook delivery is pending.';
  }
  return null;
}

function markPublishedIfComplete(event: OutboxRow, matchedWebhooks: WebhookRecord[]): boolean {
  if (matchedWebhooks.length === 0) return false;
  const allDelivered = matchedWebhooks.every((webhook) => Boolean(deliveryFor(webhook.id, event.id)?.delivered_at));
  if (!allDelivered) {
    getDb().prepare(`UPDATE outbox SET last_error = ? WHERE id = ? AND tenant_id = ? AND published_at IS NULL`)
      .run(currentFailure(matchedWebhooks, event.id), event.id, event.tenant_id);
    return false;
  }
  const publishedAt = nowIso();
  const changed = getDb().prepare(`UPDATE outbox
    SET published_at = ?, last_error = NULL WHERE id = ? AND tenant_id = ? AND published_at IS NULL`)
    .run(publishedAt, event.id, event.tenant_id);
  return Number(changed.changes) > 0;
}

/**
 * Delivers currently unpublished outbox events to matching tenant webhooks.
 * Each webhook/outbox pair has an independent retry budget, so a successful
 * endpoint is not called again while another endpoint is being retried.
 */
export async function deliverOutboxEvents(
  options: DeliverOutboxEventsOptions = {},
): Promise<DeliverOutboxEventsResult> {
  const limit = normalizedInteger(options.limit, 100, 0, 10_000);
  const maxAttempts = normalizedInteger(options.maxAttempts, 3, 1, 1_000);
  const fetchImpl = options.fetchImpl || (globalThis.fetch as WebhookFetch);
  const resolveSecret = options.resolveSecret || defaultSecretResolver;
  const rows = (options.tenantId
    ? getDb().prepare(`SELECT * FROM outbox
        WHERE tenant_id = ? AND published_at IS NULL ORDER BY created_at ASC, id ASC LIMIT ?`)
      .all(options.tenantId, limit)
    : getDb().prepare(`SELECT * FROM outbox
        WHERE published_at IS NULL ORDER BY created_at ASC, id ASC LIMIT ?`)
      .all(limit)) as unknown as OutboxRow[];

  const result: DeliverOutboxEventsResult = {
    scanned_events: rows.length,
    matched_events: 0,
    attempted_deliveries: 0,
    delivered_deliveries: 0,
    failed_deliveries: 0,
    exhausted_deliveries: 0,
    published_events: 0,
    deliveries: [],
  };
  const webhooksByTenant = new Map<string, WebhookRecord[]>();

  for (const row of rows) {
    let tenantWebhooks = webhooksByTenant.get(row.tenant_id);
    if (!tenantWebhooks) {
      tenantWebhooks = (getDb().prepare(`SELECT * FROM webhooks
        WHERE tenant_id = ? AND enabled = 1 ORDER BY created_at ASC, id ASC`)
        .all(row.tenant_id) as unknown as WebhookRow[]).map(serializeWebhook);
      webhooksByTenant.set(row.tenant_id, tenantWebhooks);
    }
    const matchedWebhooks = tenantWebhooks.filter((webhook) => matchesEvent(webhook, row.event_type));
    if (matchedWebhooks.length === 0) continue;
    result.matched_events += 1;

    const event = serializeEvent(row);
    const body = canonicalJson(event as unknown as JsonValue);
    for (const webhook of matchedWebhooks) {
      const existing = deliveryFor(webhook.id, row.id);
      if (existing?.delivered_at) continue;
      if ((existing?.attempt_count || 0) >= maxAttempts) {
        result.exhausted_deliveries += 1;
        continue;
      }

      result.attempted_deliveries += 1;
      const attemptedAt = nowIso();
      let deliveredAt: string | null = null;
      let responseStatus: number | null = null;
      let deliveryError: string | null = null;
      try {
        const secret = await resolveSecret(webhook.secret_ref, webhook);
        if ((typeof secret === 'string' && secret.length === 0) || (Buffer.isBuffer(secret) && secret.length === 0)) {
          throw new Error(`Webhook secret reference resolved to an empty value: ${webhook.secret_ref}`);
        }
        const signature = `sha256=${createHmac('sha256', secret).update(body, 'utf8').digest('hex')}`;
        const response = await fetchImpl(webhook.endpoint_url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            [WEBHOOK_SIGNATURE_HEADER]: signature,
            'x-webhook-signature': signature,
          },
          body,
        });
        responseStatus = response.status;
        if (!response.ok) throw new Error(`Webhook endpoint returned HTTP ${response.status}.`);
        deliveredAt = nowIso();
      } catch (error) {
        deliveryError = errorMessage(error);
      }

      const attemptCount = recordAttempt(
        row, webhook, attemptedAt, deliveredAt, responseStatus, deliveryError,
      );
      const delivered = deliveredAt !== null;
      if (delivered) result.delivered_deliveries += 1;
      else result.failed_deliveries += 1;
      result.deliveries.push({
        webhook_id: webhook.id,
        outbox_id: row.id,
        event_type: row.event_type,
        attempt_count: attemptCount,
        delivered,
        response_status: responseStatus,
        error: deliveryError,
      });
    }

    if (markPublishedIfComplete(row, matchedWebhooks)) result.published_events += 1;
  }

  return result;
}

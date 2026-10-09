import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { getDb, transaction } from './db.js';
import { id, nowIso } from './id.js';
import { modelSelection } from './model-selection.js';

export type QuotaDimension = 'principal' | 'tenant' | 'tool' | 'model' | 'connector' | 'storage';
export type QuotaMetric = 'calls' | 'bytes';
export type UsageOperation = 'model' | 'embedding' | 'rerank' | 'connector';
export type BudgetMetric = 'tokens' | 'calls';
export type UsageGroup = 'operation' | 'model' | 'connector' | 'tool' | 'principal';

type QuotaErrorCode = 'RATE_LIMITED' | 'QUOTA_EXCEEDED';
type SqlValue = string | number | bigint | null;
type JsonRecord = Record<string, unknown>;

interface QuotaLimitRow {
  id: string;
  tenant_id: string;
  dimension: QuotaDimension;
  dimension_id: string;
  metric: QuotaMetric;
  limit_value: number;
  window_seconds: number | null;
  created_at: string;
  updated_at: string;
}

interface BudgetRow {
  id: string;
  tenant_id: string;
  model_id: string | null;
  metric: BudgetMetric;
  limit_value: number;
  period_seconds: number;
  window_start: string;
  notified_window_start: string | null;
  created_at: string;
  updated_at: string;
}

export interface CallQuotaInput {
  tenantId: string;
  principalId: string;
  tool?: string;
  modelId?: string;
  modelIds?: string[];
  connectorId?: string;
  calls?: number;
}

export interface SetQuotaInput {
  tenantId: string;
  dimension: QuotaDimension;
  dimensionId?: string;
  metric?: QuotaMetric | 'storage';
  limit?: number;
  limitValue?: number;
  windowSeconds?: number | null;
}

export interface RecordUsageInput {
  tenantId: string;
  principalId: string;
  tool?: string;
  operationType?: UsageOperation | 'llm';
  operation?: UsageOperation | 'llm';
  modelId?: string;
  connectorId?: string;
  text?: string;
  characters?: number;
  characterCount?: number;
  tokens?: number;
  calls?: number;
  bytes?: number;
  createdAt?: string;
}

export interface AggregateUsageOptions {
  period?: string;
  periodSeconds?: number;
  from?: string;
  to?: string;
  groupBy?: UsageGroup | UsageGroup[];
}

export interface SetBudgetInput {
  tenantId: string;
  modelId?: string | null;
  metric: BudgetMetric;
  limit?: number;
  limitValue?: number;
  periodSeconds?: number;
  windowStart?: string;
}

export class QuotaError extends Error {
  public readonly status = 429;

  constructor(
    public readonly code: QuotaErrorCode,
    message: string,
    public readonly title = code === 'RATE_LIMITED' ? 'Rate limit exceeded' : 'Quota exceeded',
    public readonly details: JsonRecord = {},
  ) {
    super(message);
    this.name = 'QuotaError';
  }
}

function asNonNegativeInteger(value: unknown, field: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) throw new TypeError(`${field} must be a non-negative integer.`);
  return parsed;
}

function asPositiveInteger(value: unknown, field: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) throw new TypeError(`${field} must be a positive integer.`);
  return parsed;
}

function alignedWindowStart(atMs: number, seconds: number): string {
  const windowMs = seconds * 1000;
  return new Date(Math.floor(atMs / windowMs) * windowMs).toISOString();
}

function defaultCallLimit(dimension: Exclude<QuotaDimension, 'storage'>): number {
  const defaults: Record<Exclude<QuotaDimension, 'storage'>, number> = {
    principal: config.principalCallLimit,
    tenant: config.tenantCallLimit,
    tool: config.toolCallLimit,
    model: config.modelCallLimit,
    connector: config.connectorCallLimit,
  };
  return defaults[dimension];
}

function quotaIdentity(dimension: QuotaDimension, tenantId: string, dimensionId: string): string {
  return dimension === 'tenant' || dimension === 'storage' ? tenantId : dimensionId;
}

function normalizeOperation(value: RecordUsageInput['operationType'] | RecordUsageInput['operation']): UsageOperation {
  if (value === 'llm') return 'model';
  if (value && ['model', 'embedding', 'rerank', 'connector'].includes(value)) return value as UsageOperation;
  throw new TypeError('operationType must be model, embedding, rerank, or connector.');
}

let activeBatchJobs = 0;
const batchWaiters: Array<(release: () => void) => void> = [];

function releaseBatchJob(): void {
  const next = batchWaiters.shift();
  if (next) {
    next(releaseBatchJob);
    return;
  }
  activeBatchJobs = Math.max(0, activeBatchJobs - 1);
}

export function acquireJobLane(lane: 'interactive' | 'batch'): Promise<() => void> {
  if (lane === 'interactive') return Promise.resolve(() => undefined);
  if (activeBatchJobs < config.batchJobConcurrency) {
    activeBatchJobs += 1;
    return Promise.resolve(releaseBatchJob);
  }
  return new Promise((resolve) => batchWaiters.push(resolve));
}

function parseInstant(value: string | undefined, fallback: Date): Date {
  if (!value) return fallback;
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime())) throw new TypeError('Usage period contains an invalid date-time.');
  return parsed;
}

export function usagePeriodBounds(period = '24h', from?: string, to?: string): { from: string; to: string } {
  const end = parseInstant(to, new Date());
  if (from) {
    const start = parseInstant(from, end);
    if (start.getTime() > end.getTime()) throw new TypeError('Usage period start must not be after its end.');
    return { from: start.toISOString(), to: end.toISOString() };
  }
  const normalized = period.trim().toLocaleLowerCase();
  if (normalized === 'all') return { from: new Date(0).toISOString(), to: end.toISOString() };
  const aliases: Record<string, number> = {
    hour: 60 * 60, day: 24 * 60 * 60, week: 7 * 24 * 60 * 60, month: 30 * 24 * 60 * 60,
  };
  let seconds = aliases[normalized];
  if (!seconds) {
    const match = normalized.match(/^(\d+)(s|m|h|d|w)$/);
    if (!match) throw new TypeError('period must be all, hour, day, week, month, or a value such as 15m, 24h, 7d, or 4w.');
    const unitSeconds = match[2] === 's' ? 1 : match[2] === 'm' ? 60 : match[2] === 'h' ? 60 * 60 : match[2] === 'd' ? 24 * 60 * 60 : 7 * 24 * 60 * 60;
    seconds = asPositiveInteger(match[1], 'period') * unitSeconds;
  }
  return { from: new Date(end.getTime() - seconds * 1000).toISOString(), to: end.toISOString() };
}

export function resolveActiveModelId(tenantId: string, kind: 'llm' | 'embedding' | 'reranker'): string {
  if (kind !== 'reranker') {
    const selection = modelSelection(tenantId, kind);
    // An unavailable explicit choice must not silently send data to another provider.
    if (selection.mode === 'model') return selection.model_id!;
    if (selection.mode === 'builtin') return kind === 'llm' ? 'mdl_answer_local' : 'mdl_embedding_local';
  }
  const codex = kind === 'llm' && config.adapterNames.model === 'codex';
  const row = getDb().prepare(`SELECT id FROM model_registry
    WHERE tenant_id = ? AND kind = ? AND status = 'active' AND (? = 0 OR endpoint = 'codex://local')
    ORDER BY CASE health WHEN 'healthy' THEN 0 ELSE 1 END, updated_at DESC, id LIMIT 1`)
    .get(tenantId, kind, codex ? 1 : 0) as { id: string } | undefined;
  if (row) return row.id;
  return { llm: 'mdl_answer_local', embedding: 'mdl_embedding_local', reranker: 'mdl_reranker_local' }[kind];
}

export class QuotaService {
  private quotaLimit(tenantId: string, dimension: QuotaDimension, dimensionId: string, metric: QuotaMetric): {
    limit: number;
    windowSeconds: number | null;
    source: 'default' | 'override';
  } {
    const normalizedId = quotaIdentity(dimension, tenantId, dimensionId);
    const row = getDb().prepare(`SELECT * FROM quota_limits
      WHERE tenant_id = ? AND dimension = ? AND metric = ? AND dimension_id IN (?, '*')
      ORDER BY CASE WHEN dimension_id = ? THEN 0 ELSE 1 END LIMIT 1`)
      .get(tenantId, dimension, metric, normalizedId, normalizedId) as QuotaLimitRow | undefined;
    if (row) return { limit: Number(row.limit_value), windowSeconds: row.window_seconds == null ? null : Number(row.window_seconds), source: 'override' };
    if (dimension === 'storage') return { limit: config.storageQuotaBytes, windowSeconds: null, source: 'default' };
    return { limit: defaultCallLimit(dimension), windowSeconds: config.quotaWindowSeconds, source: 'default' };
  }

  checkAndIncrement(input: CallQuotaInput): void {
    const calls = asPositiveInteger(input.calls ?? 1, 'calls');
    const dimensions: Array<{ dimension: Exclude<QuotaDimension, 'storage'>; dimensionId: string }> = [
      { dimension: 'principal', dimensionId: input.principalId },
      { dimension: 'tenant', dimensionId: input.tenantId },
    ];
    if (input.tool) dimensions.push({ dimension: 'tool', dimensionId: input.tool });
    for (const modelId of new Set([...(input.modelIds || []), ...(input.modelId ? [input.modelId] : [])].filter(Boolean))) {
      dimensions.push({ dimension: 'model', dimensionId: modelId });
    }
    if (input.connectorId) dimensions.push({ dimension: 'connector', dimensionId: input.connectorId });

    const unique = [...new Map(dimensions.map((item) => [`${item.dimension}:${item.dimensionId}`, item])).values()];
    const db = getDb();
    const timestamp = nowIso();
    const nowMs = Date.parse(timestamp);
    transaction(() => {
      const planned = unique.map((item) => {
        const limit = this.quotaLimit(input.tenantId, item.dimension, item.dimensionId, 'calls');
        const windowSeconds = limit.windowSeconds || config.quotaWindowSeconds;
        const windowStart = alignedWindowStart(nowMs, windowSeconds);
        const row = db.prepare(`SELECT call_count FROM usage_counters
          WHERE tenant_id = ? AND dimension = ? AND dimension_id = ? AND window_start = ? AND window_seconds = ?`)
          .get(input.tenantId, item.dimension, quotaIdentity(item.dimension, input.tenantId, item.dimensionId), windowStart, windowSeconds) as { call_count: number } | undefined;
        const current = Number(row?.call_count || 0);
        if (current + calls > limit.limit) {
          const retryAfterSeconds = Math.max(1, Math.ceil((Date.parse(windowStart) + windowSeconds * 1000 - nowMs) / 1000));
          throw new QuotaError(
            'RATE_LIMITED',
            `${item.dimension} call window allows ${limit.limit} call(s) every ${windowSeconds} seconds.`,
            'Rate limit exceeded',
            { dimension: item.dimension, dimension_id: item.dimensionId, limit: limit.limit, window_seconds: windowSeconds, retry_after_seconds: retryAfterSeconds },
          );
        }
        return { ...item, dimensionId: quotaIdentity(item.dimension, input.tenantId, item.dimensionId), windowStart, windowSeconds };
      });
      const statement = db.prepare(`INSERT INTO usage_counters
        (id, tenant_id, dimension, dimension_id, window_start, window_seconds, call_count, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(tenant_id, dimension, dimension_id, window_start, window_seconds)
        DO UPDATE SET call_count = call_count + excluded.call_count, updated_at = excluded.updated_at`);
      for (const item of planned) {
        statement.run(id('usc'), input.tenantId, item.dimension, item.dimensionId, item.windowStart, item.windowSeconds, calls, timestamp);
      }
    });
  }

  setQuota(input: SetQuotaInput): QuotaLimitRow {
    const metric = input.metric === 'storage' ? 'bytes' : input.metric || (input.dimension === 'storage' ? 'bytes' : 'calls');
    const dimension: QuotaDimension = input.dimension === 'tenant' && metric === 'bytes' ? 'storage' : input.dimension;
    if ((dimension === 'storage') !== (metric === 'bytes')) {
      throw new TypeError('Storage quotas use bytes; all call-window dimensions use calls.');
    }
    const limitValue = asNonNegativeInteger(input.limitValue ?? input.limit, 'limit');
    const dimensionId = quotaIdentity(dimension, input.tenantId, String(input.dimensionId || '*'));
    const windowSeconds = metric === 'calls'
      ? asPositiveInteger(input.windowSeconds ?? config.quotaWindowSeconds, 'windowSeconds')
      : null;
    const db = getDb();
    const existing = db.prepare(`SELECT id, created_at FROM quota_limits
      WHERE tenant_id = ? AND dimension = ? AND dimension_id = ? AND metric = ?`)
      .get(input.tenantId, dimension, dimensionId, metric) as { id: string; created_at: string } | undefined;
    const quotaId = existing?.id || id('qta');
    const timestamp = nowIso();
    if (existing) {
      db.prepare(`UPDATE quota_limits SET limit_value = ?, window_seconds = ?, updated_at = ? WHERE id = ?`)
        .run(limitValue, windowSeconds, timestamp, quotaId);
    } else {
      db.prepare(`INSERT INTO quota_limits
        (id, tenant_id, dimension, dimension_id, metric, limit_value, window_seconds, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(quotaId, input.tenantId, dimension, dimensionId, metric, limitValue, windowSeconds, timestamp, timestamp);
    }
    return db.prepare('SELECT * FROM quota_limits WHERE id = ?').get(quotaId) as unknown as QuotaLimitRow;
  }

  listQuotas(tenantId: string): JsonRecord {
    const dimensions: Array<Exclude<QuotaDimension, 'storage'>> = ['principal', 'tenant', 'tool', 'model', 'connector'];
    const defaults: JsonRecord[] = dimensions.map((dimension) => ({
      dimension,
      dimension_id: dimension === 'tenant' ? tenantId : '*',
      metric: 'calls',
      limit_value: defaultCallLimit(dimension),
      window_seconds: config.quotaWindowSeconds,
      source: 'default',
    }));
    defaults.push({
      dimension: 'storage',
      dimension_id: tenantId,
      metric: 'bytes',
      limit_value: config.storageQuotaBytes,
      window_seconds: null,
      source: 'default',
    });
    const overrides = getDb().prepare('SELECT * FROM quota_limits WHERE tenant_id = ? ORDER BY dimension, dimension_id, metric')
      .all(tenantId) as unknown as QuotaLimitRow[];
    const counters = getDb().prepare(`SELECT * FROM usage_counters WHERE tenant_id = ?
      ORDER BY window_start DESC, dimension, dimension_id LIMIT 500`).all(tenantId) as unknown[];
    const storage = this.storageUsage(tenantId);
    return { defaults, overrides, counters, storage };
  }

  storageUsage(tenantId: string): { usedBytes: number; reservedBytes: number; limitBytes: number; remainingBytes: number } {
    const rows = getDb().prepare(`SELECT object_path FROM document_versions WHERE tenant_id = ?
      UNION SELECT json_extract(checkpoint_json, '$.objectPath') AS object_path FROM jobs
        WHERE tenant_id = ? AND json_valid(checkpoint_json) = 1
          AND json_extract(checkpoint_json, '$.objectPath') IS NOT NULL`).all(tenantId, tenantId) as Array<{ object_path: string }>;
    const objectRoot = path.resolve(config.objectStorePath);
    let usedBytes = 0;
    for (const row of rows) {
      const objectPath = path.resolve(objectRoot, String(row.object_path));
      if (!objectPath.startsWith(`${objectRoot}${path.sep}`)) continue;
      try {
        const stat = fs.statSync(objectPath);
        if (stat.isFile()) usedBytes += stat.size;
      } catch { /* Missing objects are surfaced by ingest/retry health paths, not charged as stored bytes. */ }
    }
    // Packs persist uploaded JSON and generated drafts outside the object store.
    const packs = getDb().prepare(`SELECT COALESCE(sum(length(CAST(manifest_json AS BLOB)) + length(CAST(items_json AS BLOB))), 0) AS bytes
      FROM document_packs WHERE tenant_id = ?`).get(tenantId) as { bytes: number };
    const drafts = getDb().prepare(`SELECT COALESCE(sum(length(CAST(body_json AS BLOB))), 0) AS bytes
      FROM materialized_pages WHERE tenant_id = ? AND generator_version LIKE 'document-pack-%'`).get(tenantId) as { bytes: number };
    usedBytes += Number(packs.bytes) + Number(drafts.bytes);
    const reservation = getDb().prepare(`SELECT COALESCE(sum(bytes), 0) AS bytes FROM storage_reservations
      WHERE tenant_id = ? AND expires_at > ?`).get(tenantId, nowIso()) as { bytes: number };
    const reservedBytes = Number(reservation.bytes || 0);
    const limitBytes = this.quotaLimit(tenantId, 'storage', tenantId, 'bytes').limit;
    return { usedBytes, reservedBytes, limitBytes, remainingBytes: Math.max(0, limitBytes - usedBytes - reservedBytes) };
  }

  enforceStorage(tenantId: string, additionalBytes = 0): ReturnType<QuotaService['storageUsage']> {
    const additional = asNonNegativeInteger(additionalBytes, 'additionalBytes');
    const usage = this.storageUsage(tenantId);
    if (usage.usedBytes + usage.reservedBytes + additional > usage.limitBytes) {
      throw new QuotaError(
        'QUOTA_EXCEEDED',
        `Tenant storage quota of ${usage.limitBytes} bytes is exhausted.`,
        'Quota exceeded',
        { dimension: 'storage', limit_bytes: usage.limitBytes, used_bytes: usage.usedBytes, reserved_bytes: usage.reservedBytes, requested_bytes: additional },
      );
    }
    return { ...usage, remainingBytes: Math.max(0, usage.limitBytes - usage.usedBytes - usage.reservedBytes - additional) };
  }

  enforceStorageQuota(tenantId: string, additionalBytes = 0): ReturnType<QuotaService['enforceStorage']> {
    return this.enforceStorage(tenantId, additionalBytes);
  }

  reserveStorage(tenantId: string, bytes: number): string {
    const requestedBytes = asNonNegativeInteger(bytes, 'bytes');
    const db = getDb();
    const timestamp = nowIso();
    const reservationId = id('qsr');
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('DELETE FROM storage_reservations WHERE expires_at <= ?').run(timestamp);
      this.enforceStorage(tenantId, requestedBytes);
      db.prepare(`INSERT INTO storage_reservations (id, tenant_id, bytes, expires_at, created_at)
        VALUES (?, ?, ?, ?, ?)`)
        .run(reservationId, tenantId, requestedBytes, new Date(Date.parse(timestamp) + 60 * 60 * 1000).toISOString(), timestamp);
      db.exec('COMMIT');
      return reservationId;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  releaseStorageReservation(tenantId: string, reservationId: string): void {
    getDb().prepare('DELETE FROM storage_reservations WHERE tenant_id = ? AND id = ?').run(tenantId, reservationId);
  }

  recordUsage(input: RecordUsageInput): JsonRecord {
    const operationType = normalizeOperation(input.operationType ?? input.operation);
    const text = input.text;
    const characters = text == null
      ? asNonNegativeInteger(input.characters ?? input.characterCount ?? Math.max(0, Number(input.tokens || 0) * 4), 'characters')
      : text.length;
    const tokens = text == null && input.tokens != null
      ? asNonNegativeInteger(input.tokens, 'tokens')
      : Math.ceil(characters / 4);
    const calls = asNonNegativeInteger(input.calls ?? 1, 'calls');
    const bytes = text == null
      ? asNonNegativeInteger(input.bytes ?? 0, 'bytes')
      : Buffer.byteLength(text, 'utf8');
    const usageId = id('use');
    const createdAt = input.createdAt ? parseInstant(input.createdAt, new Date()).toISOString() : nowIso();
    getDb().prepare(`INSERT INTO usage_events
      (id, tenant_id, principal_id, tool_name, operation_type, model_id, connector_id, characters, tokens, calls, bytes, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(usageId, input.tenantId, input.principalId, input.tool || null, operationType,
        input.modelId || null, input.connectorId || null, characters, tokens, calls, bytes, createdAt);
    if (operationType !== 'connector') this.evaluateBudgets(input.tenantId, input.modelId || null);
    return getDb().prepare('SELECT * FROM usage_events WHERE id = ?').get(usageId) as JsonRecord;
  }

  aggregateUsage(tenantId: string, options: AggregateUsageOptions = {}): JsonRecord {
    const periodValue = options.periodSeconds == null
      ? options.period || '24h'
      : `${asPositiveInteger(options.periodSeconds, 'periodSeconds')}s`;
    const period = usagePeriodBounds(periodValue, options.from, options.to);
    const requestedGroups = (Array.isArray(options.groupBy) ? options.groupBy : [options.groupBy || 'operation']);
    const expressions: Record<UsageGroup, string> = {
      operation: 'operation_type',
      model: "COALESCE(model_id, 'unassigned')",
      connector: "COALESCE(connector_id, 'unassigned')",
      tool: "COALESCE(tool_name, 'unassigned')",
      principal: 'principal_id',
    };
    for (const group of requestedGroups) {
      if (!expressions[group]) throw new TypeError('groupBy must be operation, model, connector, tool, or principal.');
    }
    const totals = getDb().prepare(`SELECT COALESCE(sum(tokens), 0) AS tokens, COALESCE(sum(calls), 0) AS calls,
        COALESCE(sum(bytes), 0) AS bytes, count(*) AS events
      FROM usage_events WHERE tenant_id = ? AND created_at >= ? AND created_at <= ?`)
      .get(tenantId, period.from, period.to) as JsonRecord;
    const groupings: Record<string, unknown[]> = {};
    for (const group of requestedGroups) {
      const expression = expressions[group];
      groupings[group] = getDb().prepare(`SELECT ${expression} AS dimension, COALESCE(sum(tokens), 0) AS tokens,
          COALESCE(sum(calls), 0) AS calls, COALESCE(sum(bytes), 0) AS bytes, count(*) AS events
        FROM usage_events WHERE tenant_id = ? AND created_at >= ? AND created_at <= ?
        GROUP BY ${expression} ORDER BY calls DESC, dimension`)
        .all(tenantId, period.from, period.to) as unknown[];
    }
    const groups = groupings[requestedGroups[0]];
    return { period, group_by: requestedGroups.length === 1 ? requestedGroups[0] : requestedGroups, totals, by_dimension: groups, groups, groupings };
  }

  setBudget(input: SetBudgetInput): BudgetRow {
    if (!['tokens', 'calls'].includes(input.metric)) throw new TypeError('metric must be tokens or calls.');
    const limitValue = asNonNegativeInteger(input.limitValue ?? input.limit, 'limit');
    const periodSeconds = asPositiveInteger(input.periodSeconds ?? config.budgetPeriodSeconds, 'periodSeconds');
    const modelId = input.modelId || null;
    const db = getDb();
    const existing = db.prepare(`SELECT id, created_at FROM budgets
      WHERE tenant_id = ? AND COALESCE(model_id, '') = COALESCE(?, '') AND metric = ?`)
      .get(input.tenantId, modelId, input.metric) as { id: string; created_at: string } | undefined;
    const budgetId = existing?.id || id('bdg');
    const timestamp = nowIso();
    const windowStart = input.windowStart
      ? parseInstant(input.windowStart, new Date(timestamp)).toISOString()
      : alignedWindowStart(Date.parse(timestamp), periodSeconds);
    if (existing) {
      db.prepare(`UPDATE budgets SET limit_value = ?, period_seconds = ?, window_start = ?,
        notified_window_start = NULL, updated_at = ? WHERE id = ?`)
        .run(limitValue, periodSeconds, windowStart, timestamp, budgetId);
    } else {
      db.prepare(`INSERT INTO budgets
        (id, tenant_id, model_id, metric, limit_value, period_seconds, window_start, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(budgetId, input.tenantId, modelId, input.metric, limitValue, periodSeconds, windowStart, timestamp, timestamp);
    }
    this.evaluateBudgets(input.tenantId, modelId);
    return db.prepare('SELECT * FROM budgets WHERE id = ?').get(budgetId) as unknown as BudgetRow;
  }

  enforceBudgets(input: { tenantId: string; modelId?: string | null }): void {
    for (const budget of this.activeBudgets(input.tenantId, input.modelId || null)) {
      const used = this.budgetUsage(budget);
      if (used >= Number(budget.limit_value)) {
        this.notifyBudgetExceeded(budget, used);
        throw new QuotaError(
          'QUOTA_EXCEEDED',
          `${budget.model_id ? `Model ${budget.model_id}` : 'Tenant'} ${budget.metric} budget of ${budget.limit_value} is exhausted.`,
          'Quota exceeded',
          { budget_id: budget.id, model_id: budget.model_id, metric: budget.metric, limit: Number(budget.limit_value), used, window_start: budget.window_start },
        );
      }
    }
  }

  private activeBudgets(tenantId: string, modelId: string | null): BudgetRow[] {
    const rows = getDb().prepare(`SELECT * FROM budgets WHERE tenant_id = ?
      AND (model_id IS NULL OR model_id = ?) ORDER BY CASE WHEN model_id IS NULL THEN 0 ELSE 1 END, metric`)
      .all(tenantId, modelId) as unknown as BudgetRow[];
    const now = Date.now();
    for (const row of rows) {
      const start = Date.parse(row.window_start);
      if (now >= start + Number(row.period_seconds) * 1000) {
        row.window_start = alignedWindowStart(now, Number(row.period_seconds));
        row.notified_window_start = null;
        getDb().prepare(`UPDATE budgets SET window_start = ?, notified_window_start = NULL, updated_at = ? WHERE id = ?`)
          .run(row.window_start, nowIso(), row.id);
      }
    }
    return rows;
  }

  private budgetUsage(budget: BudgetRow): number {
    const column = budget.metric === 'tokens' ? 'tokens' : 'calls';
    const modelClause = budget.model_id ? 'AND model_id = ?' : '';
    const params: SqlValue[] = [budget.tenant_id, budget.window_start];
    if (budget.model_id) params.push(budget.model_id);
    const row = getDb().prepare(`SELECT COALESCE(sum(${column}), 0) AS used FROM usage_events
      WHERE tenant_id = ? AND created_at >= ? AND operation_type != 'connector' ${modelClause}`)
      .get(...params) as { used: number };
    return Number(row.used || 0);
  }

  private evaluateBudgets(tenantId: string, modelId: string | null): void {
    for (const budget of this.activeBudgets(tenantId, modelId)) {
      const used = this.budgetUsage(budget);
      if (used >= Number(budget.limit_value)) this.notifyBudgetExceeded(budget, used);
    }
  }

  private notifyBudgetExceeded(budget: BudgetRow, used: number): void {
    const db = getDb();
    db.exec('BEGIN IMMEDIATE');
    try {
      const current = db.prepare('SELECT notified_window_start FROM budgets WHERE id = ?')
        .get(budget.id) as { notified_window_start: string | null } | undefined;
      if (current?.notified_window_start === budget.window_start) {
        db.exec('COMMIT');
        return;
      }
      const payload = {
        budget_id: budget.id,
        tenant_id: budget.tenant_id,
        model_id: budget.model_id,
        metric: budget.metric,
        limit: Number(budget.limit_value),
        used,
        window_start: budget.window_start,
      };
      const timestamp = nowIso();
      db.prepare(`INSERT INTO outbox (id, tenant_id, event_type, aggregate_id, payload_json, created_at)
        VALUES (?, ?, 'budget.exceeded', ?, ?, ?)`)
        .run(id('evt'), budget.tenant_id, budget.id, JSON.stringify(payload), timestamp);
      db.prepare('UPDATE budgets SET notified_window_start = ?, updated_at = ? WHERE id = ?')
        .run(budget.window_start, timestamp, budget.id);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
}

export const quotaService = new QuotaService();

export function laneForJob(jobType: string, options: { bulk?: boolean } = {}): 'interactive' | 'batch' {
  const normalized = jobType.trim().toLocaleLowerCase().replaceAll('-', '_');
  if ((normalized === 'ingest' && options.bulk)
    || /(^|_)(bulk_ingest|llm|graph_rebuild)(_|$)/.test(normalized)
    || normalized.startsWith('llm')
    || normalized.startsWith('graph_rebuild')) return 'batch';
  return 'interactive';
}

export function claimNextJob(tenantId?: string): JsonRecord | null {
  const db = getDb();
  const timestamp = nowIso();
  db.exec('BEGIN IMMEDIATE');
  try {
    const tenantClause = tenantId ? 'AND queued.tenant_id = ?' : '';
    const row = db.prepare(`SELECT queued.* FROM jobs queued
      WHERE queued.status = 'queued' ${tenantClause}
        AND (queued.lane = 'interactive' OR (queued.lane = 'batch' AND
          (SELECT count(*) FROM jobs running WHERE running.status = 'running' AND running.lane = 'batch') < ?))
      ORDER BY CASE queued.lane WHEN 'interactive' THEN 0 ELSE 1 END, queued.created_at, queued.id LIMIT 1`)
      .get(...(tenantId ? [tenantId, config.batchJobConcurrency] : [config.batchJobConcurrency])) as JsonRecord | undefined;
    if (!row) {
      db.exec('COMMIT');
      return null;
    }
    const updated = db.prepare(`UPDATE jobs SET status = 'running', updated_at = ?
      WHERE id = ? AND status = 'queued'`).run(timestamp, String(row.id));
    if (Number(updated.changes) !== 1) {
      db.exec('ROLLBACK');
      return null;
    }
    db.exec('COMMIT');
    return db.prepare('SELECT * FROM jobs WHERE id = ?').get(String(row.id)) as JsonRecord;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export const scheduleNextJob = claimNextJob;

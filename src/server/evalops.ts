import { appendAudit } from './audit.js';
import { config } from './config.js';
import { getDb, transaction } from './db.js';
import { id, nowIso, sha256 } from './id.js';
import type { AnswerResponse, SecurityLabel, StageTiming } from '../shared/types.js';

type JsonRecord = Record<string, unknown>;
type SampleVerdict = 'agree' | 'disagree';
type ExperimentArm = 'A' | 'B';

const JUDGE_GATE_THRESHOLD = 0.8;
const clearanceRank: Record<SecurityLabel, number> = {
  public: 0,
  internal: 1,
  confidential: 2,
  restricted: 3,
};

export class EvalOpsError extends Error {
  readonly title = 'Evaluation operation failed';

  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'EvalOpsError';
  }
}

export interface EvaluationSample {
  id: string;
  tenant_id: string;
  correlation_id: string;
  principal_hash: string;
  question: string;
  answer: unknown;
  evidence_ids: string[];
  query_language: string;
  query_type: string;
  stratum: string;
  answer_status: string;
  restricted_evidence: boolean;
  status: 'pending' | 'reviewed';
  verdict: SampleVerdict | null;
  review_notes: string | null;
  reviewer_hash: string | null;
  reviewed_at: string | null;
  created_at: string;
}

export interface RecordOnlineEvalSampleInput {
  tenantId: string;
  principalId: string;
  question: string;
  answer: AnswerResponse;
  /** Accepts either a fraction (0..1) or a percentage (0..100). */
  sampleRate?: number;
}

export interface ListEvaluationSamplesInput {
  tenantId: string;
  clearance: SecurityLabel;
  /** Backwards-compatible alias for non-REST callers. */
  reviewerClearance?: SecurityLabel;
  status?: 'pending' | 'reviewed' | 'all';
  limit?: number;
}

export interface SubmitEvaluationVerdictInput {
  tenantId: string;
  sampleId: string;
  reviewerId: string;
  reviewerClearance: SecurityLabel;
  verdict: 'agree' | 'disagree' | 'pass' | 'fail';
  notes?: string;
  correlationId?: string;
}

export interface WeeklyEvaluationReportInput {
  tenantId: string;
  from?: string;
  to?: string;
  offlineGoldenAgreement?: number;
}

export interface WeeklyEvaluationReport {
  period: { from: string; to: string };
  sampled: number;
  reviewed: number;
  pending: number;
  online_agreement: number | null;
  offline_golden_agreement: number | null;
  drift: number | null;
  absolute_drift: number | null;
  strata: Array<{
    stratum: string;
    sampled: number;
    reviewed: number;
    agreement: number | null;
  }>;
}

export interface Experiment {
  id: string;
  tenant_id: string;
  name: string;
  config_parameter: string;
  arm_a_value: unknown;
  arm_b_value: unknown;
  traffic_percentage: number;
  arm_b_percentage: number;
  guardrail_latency_ms: number;
  status: 'draft' | 'running' | 'stopped';
  stopped_reason: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
  started_at: string | null;
  stopped_at: string | null;
}

export interface CreateExperimentInput {
  tenantId: string;
  name: string;
  parameter: string;
  armA: unknown;
  armB: unknown;
  trafficPercentage?: number;
  armBPercentage?: number;
  guardrailLatencyMs?: number;
  createdBy: string;
  correlationId?: string;
}

export interface ExperimentMutationInput {
  tenantId: string;
  experimentId: string;
  principalId: string;
  correlationId?: string;
}

export interface StopExperimentInput extends ExperimentMutationInput {
  reason: string;
}

export interface AssignExperimentArmInput {
  tenantId: string;
  experimentId: string;
  principalId: string;
}

export interface ExperimentAssignment {
  experiment_id: string;
  arm: ExperimentArm;
  config_parameter: string;
  parameter_value: unknown;
  principal_hash: string;
}

export interface RecordExperimentExposuresInput {
  tenantId: string;
  principalId: string;
  correlationId: string;
  query: string;
  experimentId?: string;
  outcomeMetric?: number;
  answerStatus?: string;
  resultCount?: number;
  aclLeakIndicator?: number | boolean;
  stageLatencyMs?: number;
  stages?: Array<Pick<StageTiming, 'elapsedMs'>>;
}

export interface ExperimentExposure {
  id: string;
  tenant_id: string;
  experiment_id: string;
  correlation_id: string;
  principal_hash: string;
  query_hash: string;
  arm: ExperimentArm;
  parameter_value: unknown;
  outcome_metric: number;
  acl_leak_indicator: number;
  stage_latency_ms: number;
  created_at: string;
}

export interface CheckExperimentGuardrailsInput {
  tenantId: string;
  experimentId: string;
  principalId: string;
  correlationId?: string;
  exposureId?: string;
  aclLeakIndicator?: number | boolean;
  stageLatencyMs?: number;
}

export interface GuardrailCheckResult {
  breached: boolean;
  stopped: boolean;
  reasons: string[];
}

export interface GetExperimentResultsInput {
  tenantId: string;
  experimentId: string;
}

export interface ExperimentResults {
  experiment: Experiment;
  arms: Record<ExperimentArm, { exposures: number; average_metric: number | null }>;
  comparison: { metric_delta_b_minus_a: number | null };
  guardrails: {
    breach_count: number;
    acl_leak_breaches: number;
    stage_latency_breaches: number;
    breaches: Array<Record<string, unknown>>;
  };
}

export interface Judge {
  id: string;
  tenant_id: string;
  name: string;
  rubric_version: string;
  model_version: string;
  excluded_from_gates: boolean;
  created_at: string;
  updated_at: string;
}

export interface RegisterJudgeInput {
  tenantId: string;
  name: string;
  rubricVersion: string;
  modelVersion: string;
  principalId: string;
  correlationId?: string;
  judgeId?: string;
}

export interface CalibrateJudgeInput {
  tenantId: string;
  judgeId: string;
  humanLabels: unknown[];
  judgeLabels: unknown[];
  calibratedBy: string;
  correlationId?: string;
}

export interface JudgeCalibrationResult {
  calibration_id: string;
  judge_id: string;
  rubric_version: string;
  model_version: string;
  sample_count: number;
  agreement_count: number;
  agreement_rate: number;
  threshold: number;
  excluded_from_gates: boolean;
  created_at: string;
}

export interface JudgeAssessment {
  judgeId: string;
  passed: boolean;
}

export interface EvaluateJudgeGateInput {
  tenantId: string;
  assessments: JudgeAssessment[];
}

export interface JudgeGateResult {
  passed: boolean;
  considered_judge_ids: string[];
  skipped_judge_ids: string[];
  eligible_assessment_count: number;
}

function parsedJson(value: unknown, fallback: unknown): unknown {
  try { return JSON.parse(String(value)) as unknown; } catch { return fallback; }
}

function jsonValue(value: unknown, field: string): string {
  try {
    const serialized = JSON.stringify(value);
    if (serialized === undefined) throw new TypeError(`${field} is not JSON serializable.`);
    return serialized;
  } catch {
    throw new EvalOpsError(400, 'EVAL_VALUE_INVALID', `${field} must be JSON serializable.`);
  }
}

function requiredText(value: unknown, field: string): string {
  const normalized = String(value ?? '').trim();
  if (!normalized) throw new EvalOpsError(400, 'EVAL_FIELD_REQUIRED', `${field} is required.`);
  return normalized;
}

function boundedNumber(value: unknown, field: string, minimum: number, maximum: number): number {
  const normalized = Number(value);
  if (!Number.isFinite(normalized) || normalized < minimum || normalized > maximum) {
    throw new EvalOpsError(400, 'EVAL_VALUE_INVALID', `${field} must be between ${minimum} and ${maximum}.`);
  }
  return normalized;
}

function correlationId(value?: string): string {
  return value?.trim() || id('trc');
}

function principalHash(tenantId: string, principalId: string): string {
  return sha256(`${tenantId}:${principalId}`);
}

function sampleFromRow(row: JsonRecord): EvaluationSample {
  return {
    id: String(row.id),
    tenant_id: String(row.tenant_id),
    correlation_id: String(row.correlation_id),
    principal_hash: String(row.principal_hash),
    question: String(row.question),
    answer: parsedJson(row.answer_json, {}),
    evidence_ids: parsedJson(row.evidence_ids_json, []) as string[],
    query_language: String(row.query_language),
    query_type: String(row.query_type),
    stratum: String(row.stratum),
    answer_status: String(row.answer_status),
    restricted_evidence: Boolean(row.restricted_evidence),
    status: String(row.status) as EvaluationSample['status'],
    verdict: row.verdict == null ? null : String(row.verdict) as SampleVerdict,
    review_notes: row.review_notes == null ? null : String(row.review_notes),
    reviewer_hash: row.reviewer_hash == null ? null : String(row.reviewer_hash),
    reviewed_at: row.reviewed_at == null ? null : String(row.reviewed_at),
    created_at: String(row.created_at),
  };
}

function experimentFromRow(row: JsonRecord): Experiment {
  return {
    id: String(row.id),
    tenant_id: String(row.tenant_id),
    name: String(row.name),
    config_parameter: String(row.config_parameter),
    arm_a_value: parsedJson(row.arm_a_value_json, null),
    arm_b_value: parsedJson(row.arm_b_value_json, null),
    traffic_percentage: Number(row.traffic_percentage),
    arm_b_percentage: Number(row.arm_b_percentage),
    guardrail_latency_ms: Number(row.guardrail_latency_ms),
    status: String(row.status) as Experiment['status'],
    stopped_reason: row.stopped_reason == null ? null : String(row.stopped_reason),
    created_by: String(row.created_by),
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
    started_at: row.started_at == null ? null : String(row.started_at),
    stopped_at: row.stopped_at == null ? null : String(row.stopped_at),
  };
}

function exposureFromRow(row: JsonRecord): ExperimentExposure {
  return {
    id: String(row.id),
    tenant_id: String(row.tenant_id),
    experiment_id: String(row.experiment_id),
    correlation_id: String(row.correlation_id),
    principal_hash: String(row.principal_hash),
    query_hash: String(row.query_hash),
    arm: String(row.arm) as ExperimentArm,
    parameter_value: parsedJson(row.parameter_value_json, null),
    outcome_metric: Number(row.outcome_metric),
    acl_leak_indicator: Number(row.acl_leak_indicator),
    stage_latency_ms: Number(row.stage_latency_ms),
    created_at: String(row.created_at),
  };
}

function judgeFromRow(row: JsonRecord): Judge {
  return {
    id: String(row.id),
    tenant_id: String(row.tenant_id),
    name: String(row.name),
    rubric_version: String(row.rubric_version),
    model_version: String(row.model_version),
    excluded_from_gates: Boolean(row.excluded_from_gates),
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}

function detectLanguage(question: string, locale: string): string {
  const hasKorean = /[\u3131-\u318e\uac00-\ud7a3]/u.test(question);
  const hasLatin = /[a-z]/iu.test(question);
  if (hasKorean && hasLatin) return 'mixed';
  if (hasKorean) return 'ko';
  if (hasLatin) return 'en';
  const normalized = locale.toLocaleLowerCase();
  if (normalized.startsWith('ko')) return 'ko';
  if (normalized.startsWith('en')) return 'en';
  return normalized.split(/[-_]/)[0] || 'unknown';
}

function normalizedRate(input?: number): number {
  const configured = (config as typeof config & { evalSampleRate?: number }).evalSampleRate;
  const value = input ?? configured ?? (process.env.NODE_ENV === 'test' ? 1 : 0.1);
  if (!Number.isFinite(value) || value < 0 || value > 100) {
    throw new EvalOpsError(500, 'EVAL_SAMPLE_RATE_INVALID', 'Evaluation sample rate must be between 0 and 1, or 0 and 100 percent.');
  }
  return value > 1 ? value / 100 : value;
}

function hashBucket(value: string, size: number): number {
  return Number.parseInt(sha256(value).slice(0, 12), 16) % size;
}

function isSampled(tenantId: string, correlation: string, stratum: string, rate: number): boolean {
  if (rate <= 0) return false;
  if (rate >= 1) return true;
  return hashBucket(`${tenantId}:${correlation}:${stratum}:sample`, 10_000) < Math.floor(rate * 10_000);
}

export function recordOnlineEvalSample(
  input: RecordOnlineEvalSampleInput,
  rateOverride?: number,
): EvaluationSample | undefined {
  const tenantId = requiredText(input.tenantId, 'tenantId');
  const principalId = requiredText(input.principalId, 'principalId');
  const question = requiredText(input.question, 'question');
  const queryLanguage = detectLanguage(question, input.answer.plan.locale);
  const queryType = input.answer.plan.intent || 'unknown';
  const stratum = `${queryLanguage}:${queryType}`;
  const sampleCorrelationId = input.answer.correlationId;
  if (!isSampled(tenantId, sampleCorrelationId, stratum, normalizedRate(rateOverride ?? input.sampleRate))) return undefined;

  const existing = getDb().prepare('SELECT * FROM eval_samples WHERE tenant_id = ? AND correlation_id = ?')
    .get(tenantId, sampleCorrelationId) as JsonRecord | undefined;
  if (existing) return sampleFromRow(existing);

  const sampleId = id('evs');
  const createdAt = nowIso();
  const restrictedEvidence = input.answer.evidence.some((evidence) => evidence.securityLabel === 'restricted');
  const evidenceIds = input.answer.evidence.map((evidence) => evidence.evidenceId);
  return transaction((db) => {
    db.prepare(`INSERT INTO eval_samples
      (id, tenant_id, correlation_id, principal_hash, question, answer_json, evidence_ids_json,
       query_language, query_type, stratum, answer_status, restricted_evidence, status, verdict,
       review_notes, reviewer_hash, reviewed_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, NULL, NULL, ?)`).run(
      sampleId,
      tenantId,
      sampleCorrelationId,
      principalHash(tenantId, principalId),
      question,
      jsonValue(input.answer, 'answer'),
      JSON.stringify(evidenceIds),
      queryLanguage,
      queryType,
      stratum,
      input.answer.answerStatus,
      restrictedEvidence ? 1 : 0,
      createdAt,
    );
    appendAudit({
      tenantId,
      principalId,
      action: 'eval.sample.create',
      resourceType: 'eval_sample',
      resourceId: sampleId,
      correlationId: sampleCorrelationId,
      details: { queryHash: sha256(question), stratum, restrictedEvidence },
    });
    const row = db.prepare('SELECT * FROM eval_samples WHERE tenant_id = ? AND id = ?')
      .get(tenantId, sampleId) as JsonRecord;
    return sampleFromRow(row);
  });
}

export function listEvaluationSamples(input: ListEvaluationSamplesInput): EvaluationSample[] {
  const tenantId = requiredText(input.tenantId, 'tenantId');
  const reviewerClearance = input.clearance ?? input.reviewerClearance;
  if (!reviewerClearance || !(reviewerClearance in clearanceRank)) {
    throw new EvalOpsError(400, 'REVIEWER_CLEARANCE_INVALID', 'A valid reviewer clearance is required.');
  }
  const status = input.status || 'pending';
  const limit = Math.min(Math.max(Math.trunc(Number(input.limit ?? 100)), 1), 500);
  const clauses = ['tenant_id = ?'];
  const params: Array<string | number> = [tenantId];
  if (status !== 'all') {
    clauses.push('status = ?');
    params.push(status);
  }
  if (clearanceRank[reviewerClearance] < clearanceRank.restricted) {
    clauses.push('restricted_evidence = 0');
  }
  const rows = getDb().prepare(`SELECT * FROM eval_samples WHERE ${clauses.join(' AND ')}
    ORDER BY created_at ASC, id ASC LIMIT ?`).all(...params, limit) as JsonRecord[];
  return rows.map(sampleFromRow);
}

function normalizeVerdict(verdict: SubmitEvaluationVerdictInput['verdict']): SampleVerdict {
  if (verdict === 'agree' || verdict === 'pass') return 'agree';
  if (verdict === 'disagree' || verdict === 'fail') return 'disagree';
  throw new EvalOpsError(400, 'EVAL_VERDICT_INVALID', 'verdict must be agree, disagree, pass, or fail.');
}

export function submitEvaluationVerdict(input: SubmitEvaluationVerdictInput): EvaluationSample {
  const tenantId = requiredText(input.tenantId, 'tenantId');
  const sampleId = requiredText(input.sampleId, 'sampleId');
  const reviewerId = requiredText(input.reviewerId, 'reviewerId');
  const verdict = normalizeVerdict(input.verdict);
  const traceId = correlationId(input.correlationId);
  return transaction((db) => {
    const row = db.prepare('SELECT * FROM eval_samples WHERE tenant_id = ? AND id = ?')
      .get(tenantId, sampleId) as JsonRecord | undefined;
    if (!row) throw new EvalOpsError(404, 'EVAL_SAMPLE_NOT_FOUND', 'Evaluation sample was not found.');
    if (Boolean(row.restricted_evidence) && input.reviewerClearance !== 'restricted') {
      throw new EvalOpsError(403, 'EVAL_SAMPLE_CLEARANCE_REQUIRED', 'Restricted evaluation evidence requires restricted reviewer clearance.');
    }
    if (row.status !== 'pending') {
      throw new EvalOpsError(409, 'EVAL_SAMPLE_ALREADY_REVIEWED', 'Evaluation sample already has a verdict.');
    }
    const reviewedAt = nowIso();
    db.prepare(`UPDATE eval_samples SET status = 'reviewed', verdict = ?, review_notes = ?,
      reviewer_hash = ?, reviewed_at = ? WHERE tenant_id = ? AND id = ? AND status = 'pending'`).run(
      verdict,
      input.notes?.trim() || null,
      principalHash(tenantId, reviewerId),
      reviewedAt,
      tenantId,
      sampleId,
    );
    appendAudit({
      tenantId,
      principalId: reviewerId,
      action: 'eval.sample.verdict',
      resourceType: 'eval_sample',
      resourceId: sampleId,
      correlationId: traceId,
      details: { verdict, reviewedAt },
    });
    return sampleFromRow(db.prepare('SELECT * FROM eval_samples WHERE tenant_id = ? AND id = ?')
      .get(tenantId, sampleId) as JsonRecord);
  });
}

function validInstant(value: string | undefined, fallback: Date, field: string): string {
  if (!value) return fallback.toISOString();
  const parsed = new Date(value);
  if (Number.isNaN(parsed.valueOf())) throw new EvalOpsError(400, 'EVAL_PERIOD_INVALID', `${field} must be an ISO date-time.`);
  return parsed.toISOString();
}

export function weeklyEvaluationReport(input: WeeklyEvaluationReportInput): WeeklyEvaluationReport {
  const tenantId = requiredText(input.tenantId, 'tenantId');
  const toDate = input.to ? new Date(input.to) : new Date();
  if (Number.isNaN(toDate.valueOf())) throw new EvalOpsError(400, 'EVAL_PERIOD_INVALID', 'to must be an ISO date-time.');
  const to = toDate.toISOString();
  const from = validInstant(input.from, new Date(toDate.valueOf() - 7 * 24 * 60 * 60 * 1_000), 'from');
  if (new Date(from) > toDate) throw new EvalOpsError(400, 'EVAL_PERIOD_INVALID', 'from must be before to.');

  const totals = getDb().prepare(`SELECT count(*) AS sampled,
      sum(CASE WHEN status = 'reviewed' THEN 1 ELSE 0 END) AS reviewed,
      sum(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending,
      sum(CASE WHEN verdict = 'agree' THEN 1 ELSE 0 END) AS agreements
    FROM eval_samples WHERE tenant_id = ? AND created_at >= ? AND created_at <= ?`)
    .get(tenantId, from, to) as { sampled: number; reviewed: number; pending: number; agreements: number };
  const reviewed = Number(totals.reviewed || 0);
  const onlineAgreement = reviewed ? Number(totals.agreements || 0) / reviewed : null;

  let offlineAgreement = input.offlineGoldenAgreement;
  if (offlineAgreement != null) offlineAgreement = boundedNumber(offlineAgreement, 'offlineGoldenAgreement', 0, 1);
  if (offlineAgreement == null) {
    const metric = getDb().prepare(`SELECT metric_value FROM metrics
      WHERE tenant_id = ? AND metric_name IN (
        'evaluation.offline_golden_agreement', 'eval.offline_golden_agreement', 'offline_golden_agreement'
      ) AND recorded_at <= ? ORDER BY recorded_at DESC, id DESC LIMIT 1`).get(tenantId, to) as { metric_value: number } | undefined;
    offlineAgreement = metric ? Number(metric.metric_value) : undefined;
  }
  const drift = onlineAgreement == null || offlineAgreement == null ? null : onlineAgreement - offlineAgreement;
  const strataRows = getDb().prepare(`SELECT stratum, count(*) AS sampled,
      sum(CASE WHEN status = 'reviewed' THEN 1 ELSE 0 END) AS reviewed,
      sum(CASE WHEN verdict = 'agree' THEN 1 ELSE 0 END) AS agreements
    FROM eval_samples WHERE tenant_id = ? AND created_at >= ? AND created_at <= ?
    GROUP BY stratum ORDER BY stratum`).all(tenantId, from, to) as Array<{
      stratum: string; sampled: number; reviewed: number; agreements: number;
    }>;
  return {
    period: { from, to },
    sampled: Number(totals.sampled || 0),
    reviewed,
    pending: Number(totals.pending || 0),
    online_agreement: onlineAgreement,
    offline_golden_agreement: offlineAgreement ?? null,
    drift,
    absolute_drift: drift == null ? null : Math.abs(drift),
    strata: strataRows.map((row) => ({
      stratum: String(row.stratum),
      sampled: Number(row.sampled),
      reviewed: Number(row.reviewed || 0),
      agreement: Number(row.reviewed || 0) ? Number(row.agreements || 0) / Number(row.reviewed) : null,
    })),
  };
}

export const buildWeeklyEvaluationReport = weeklyEvaluationReport;

function experimentRow(tenantId: string, experimentId: string): JsonRecord {
  const row = getDb().prepare('SELECT * FROM experiments WHERE tenant_id = ? AND id = ?')
    .get(tenantId, experimentId) as JsonRecord | undefined;
  if (!row) throw new EvalOpsError(404, 'EXPERIMENT_NOT_FOUND', 'Experiment was not found.');
  return row;
}

function assertExperimentParameter(parameter: string): void {
  if (/(acl|leak|latency)/iu.test(parameter)) {
    throw new EvalOpsError(
      400,
      'EXPERIMENT_GUARDRAIL_VARIABLE_FORBIDDEN',
      'ACL leak indicators and latency are guardrails and cannot be experiment variables.',
    );
  }
}

export function createExperiment(input: CreateExperimentInput): Experiment {
  const tenantId = requiredText(input.tenantId, 'tenantId');
  const name = requiredText(input.name, 'name');
  const parameter = requiredText(input.parameter, 'parameter');
  const createdBy = requiredText(input.createdBy, 'createdBy');
  assertExperimentParameter(parameter);
  const trafficPercentage = boundedNumber(input.trafficPercentage ?? 100, 'trafficPercentage', 0, 100);
  const armBPercentage = boundedNumber(input.armBPercentage ?? 50, 'armBPercentage', 0, 100);
  const guardrailLatencyMs = boundedNumber(input.guardrailLatencyMs ?? 2_000, 'guardrailLatencyMs', 1, Number.MAX_SAFE_INTEGER);
  const experimentId = id('exp');
  const createdAt = nowIso();
  const traceId = correlationId(input.correlationId);
  return transaction((db) => {
    db.prepare(`INSERT INTO experiments
      (id, tenant_id, name, config_parameter, arm_a_value_json, arm_b_value_json,
       traffic_percentage, arm_b_percentage, guardrail_latency_ms, status, stopped_reason,
       created_by, created_at, updated_at, started_at, stopped_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', NULL, ?, ?, ?, NULL, NULL)`).run(
      experimentId,
      tenantId,
      name,
      parameter,
      jsonValue(input.armA, 'armA'),
      jsonValue(input.armB, 'armB'),
      trafficPercentage,
      armBPercentage,
      guardrailLatencyMs,
      createdBy,
      createdAt,
      createdAt,
    );
    appendAudit({
      tenantId,
      principalId: createdBy,
      action: 'experiment.create',
      resourceType: 'experiment',
      resourceId: experimentId,
      correlationId: traceId,
      details: { parameter, trafficPercentage, armBPercentage, guardrailLatencyMs },
    });
    return experimentFromRow(db.prepare('SELECT * FROM experiments WHERE tenant_id = ? AND id = ?')
      .get(tenantId, experimentId) as JsonRecord);
  });
}

export function startExperiment(input: ExperimentMutationInput): Experiment {
  const tenantId = requiredText(input.tenantId, 'tenantId');
  const experimentId = requiredText(input.experimentId, 'experimentId');
  const principalId = requiredText(input.principalId, 'principalId');
  const traceId = correlationId(input.correlationId);
  return transaction((db) => {
    const current = db.prepare('SELECT * FROM experiments WHERE tenant_id = ? AND id = ?')
      .get(tenantId, experimentId) as JsonRecord | undefined;
    if (!current) throw new EvalOpsError(404, 'EXPERIMENT_NOT_FOUND', 'Experiment was not found.');
    if (current.status === 'running') return experimentFromRow(current);
    if (current.status !== 'draft') {
      throw new EvalOpsError(409, 'EXPERIMENT_NOT_STARTABLE', 'Only a draft experiment can be started.');
    }
    const startedAt = nowIso();
    db.prepare(`UPDATE experiments SET status = 'running', started_at = ?, updated_at = ?,
      stopped_reason = NULL, stopped_at = NULL WHERE tenant_id = ? AND id = ? AND status = 'draft'`)
      .run(startedAt, startedAt, tenantId, experimentId);
    appendAudit({
      tenantId,
      principalId,
      action: 'experiment.start',
      resourceType: 'experiment',
      resourceId: experimentId,
      correlationId: traceId,
      details: { startedAt },
    });
    return experimentFromRow(db.prepare('SELECT * FROM experiments WHERE tenant_id = ? AND id = ?')
      .get(tenantId, experimentId) as JsonRecord);
  });
}

export function stopExperiment(input: StopExperimentInput): Experiment {
  const tenantId = requiredText(input.tenantId, 'tenantId');
  const experimentId = requiredText(input.experimentId, 'experimentId');
  const principalId = requiredText(input.principalId, 'principalId');
  const reason = requiredText(input.reason, 'reason');
  const traceId = correlationId(input.correlationId);
  return transaction((db) => {
    const current = db.prepare('SELECT * FROM experiments WHERE tenant_id = ? AND id = ?')
      .get(tenantId, experimentId) as JsonRecord | undefined;
    if (!current) throw new EvalOpsError(404, 'EXPERIMENT_NOT_FOUND', 'Experiment was not found.');
    if (current.status === 'stopped') return experimentFromRow(current);
    if (current.status !== 'running') {
      throw new EvalOpsError(409, 'EXPERIMENT_NOT_STOPPABLE', 'Only a running experiment can be stopped.');
    }
    const stoppedAt = nowIso();
    db.prepare(`UPDATE experiments SET status = 'stopped', stopped_reason = ?, stopped_at = ?, updated_at = ?
      WHERE tenant_id = ? AND id = ? AND status = 'running'`).run(reason, stoppedAt, stoppedAt, tenantId, experimentId);
    appendAudit({
      tenantId,
      principalId,
      action: 'experiment.stop',
      resourceType: 'experiment',
      resourceId: experimentId,
      correlationId: traceId,
      details: { reason, stoppedAt, guardrail: false },
    });
    return experimentFromRow(db.prepare('SELECT * FROM experiments WHERE tenant_id = ? AND id = ?')
      .get(tenantId, experimentId) as JsonRecord);
  });
}

function assignmentForExperiment(experiment: Experiment, principalId: string): ExperimentAssignment | undefined {
  if (experiment.status !== 'running') return undefined;
  const key = `${experiment.tenant_id}:${experiment.id}:${principalId}`;
  if (hashBucket(`${key}:traffic`, 10_000) >= Math.floor(experiment.traffic_percentage * 100)) return undefined;
  const arm: ExperimentArm = hashBucket(`${key}:arm`, 10_000) < Math.floor(experiment.arm_b_percentage * 100) ? 'B' : 'A';
  return {
    experiment_id: experiment.id,
    arm,
    config_parameter: experiment.config_parameter,
    parameter_value: arm === 'A' ? experiment.arm_a_value : experiment.arm_b_value,
    principal_hash: principalHash(experiment.tenant_id, principalId),
  };
}

export function assignExperimentArm(input: AssignExperimentArmInput): ExperimentAssignment | undefined {
  const tenantId = requiredText(input.tenantId, 'tenantId');
  const experimentId = requiredText(input.experimentId, 'experimentId');
  const principalId = requiredText(input.principalId, 'principalId');
  return assignmentForExperiment(experimentFromRow(experimentRow(tenantId, experimentId)), principalId);
}

function resolvedOutcomeMetric(input: RecordExperimentExposuresInput): number {
  if (input.outcomeMetric != null) {
    if (!Number.isFinite(input.outcomeMetric)) throw new EvalOpsError(400, 'EXPERIMENT_METRIC_INVALID', 'outcomeMetric must be finite.');
    return input.outcomeMetric;
  }
  if (input.answerStatus != null) return ['supported', 'partial'].includes(input.answerStatus) ? 1 : 0;
  if (input.resultCount != null) return input.resultCount > 0 ? 1 : 0;
  return 0;
}

function resolvedStageLatency(input: RecordExperimentExposuresInput): number {
  const value = input.stageLatencyMs ?? input.stages?.reduce((sum, stage) => sum + Number(stage.elapsedMs || 0), 0) ?? 0;
  if (!Number.isFinite(value) || value < 0) throw new EvalOpsError(400, 'EXPERIMENT_LATENCY_INVALID', 'stage latency must be non-negative.');
  return value;
}

export function recordExperimentExposures(input: RecordExperimentExposuresInput): ExperimentExposure[] {
  const tenantId = requiredText(input.tenantId, 'tenantId');
  const principalId = requiredText(input.principalId, 'principalId');
  const query = requiredText(input.query, 'query');
  const traceId = requiredText(input.correlationId, 'correlationId');
  const outcomeMetric = resolvedOutcomeMetric(input);
  const stageLatencyMs = resolvedStageLatency(input);
  const aclLeakIndicator = Number(input.aclLeakIndicator || 0);
  if (!Number.isFinite(aclLeakIndicator) || aclLeakIndicator < 0) {
    throw new EvalOpsError(400, 'EXPERIMENT_ACL_INDICATOR_INVALID', 'aclLeakIndicator must be non-negative.');
  }
  const rows = input.experimentId
    ? [experimentRow(tenantId, requiredText(input.experimentId, 'experimentId'))]
    : getDb().prepare("SELECT * FROM experiments WHERE tenant_id = ? AND status = 'running' ORDER BY created_at, id")
      .all(tenantId) as JsonRecord[];
  const exposures: ExperimentExposure[] = [];
  for (const row of rows) {
    const experiment = experimentFromRow(row);
    const assignment = assignmentForExperiment(experiment, principalId);
    if (!assignment) continue;
    const exposureId = id('exx');
    const createdAt = nowIso();
    const inserted = transaction((db) => {
      const result = db.prepare(`INSERT OR IGNORE INTO experiment_exposures
        (id, tenant_id, experiment_id, correlation_id, principal_hash, query_hash, arm,
         parameter_value_json, outcome_metric, acl_leak_indicator, stage_latency_ms, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        exposureId,
        tenantId,
        experiment.id,
        traceId,
        assignment.principal_hash,
        sha256(query),
        assignment.arm,
        jsonValue(assignment.parameter_value, 'parameterValue'),
        outcomeMetric,
        aclLeakIndicator,
        stageLatencyMs,
        createdAt,
      );
      if (Number(result.changes) === 0) return false;
      appendAudit({
        tenantId,
        principalId,
        action: 'experiment.exposure',
        resourceType: 'experiment',
        resourceId: experiment.id,
        correlationId: traceId,
        details: {
          exposureId,
          arm: assignment.arm,
          queryHash: sha256(query),
          configParameter: experiment.config_parameter,
        },
      });
      return true;
    });
    const exposureRow = getDb().prepare(`SELECT * FROM experiment_exposures
      WHERE tenant_id = ? AND experiment_id = ? AND correlation_id = ?`)
      .get(tenantId, experiment.id, traceId) as JsonRecord;
    exposures.push(exposureFromRow(exposureRow));
    if (inserted) {
      checkExperimentGuardrails({
        tenantId,
        experimentId: experiment.id,
        principalId,
        correlationId: traceId,
        exposureId,
        aclLeakIndicator,
        stageLatencyMs,
      });
    }
  }
  return exposures;
}

export function checkExperimentGuardrails(input: CheckExperimentGuardrailsInput): GuardrailCheckResult {
  const tenantId = requiredText(input.tenantId, 'tenantId');
  const experimentId = requiredText(input.experimentId, 'experimentId');
  const principalId = requiredText(input.principalId, 'principalId');
  const traceId = correlationId(input.correlationId);
  const experiment = experimentFromRow(experimentRow(tenantId, experimentId));
  const aclLeakIndicator = Number(input.aclLeakIndicator || 0);
  const stageLatencyMs = Number(input.stageLatencyMs || 0);
  if (!Number.isFinite(aclLeakIndicator) || aclLeakIndicator < 0 || !Number.isFinite(stageLatencyMs) || stageLatencyMs < 0) {
    throw new EvalOpsError(400, 'EXPERIMENT_GUARDRAIL_INPUT_INVALID', 'Guardrail observations must be non-negative numbers.');
  }
  const breaches: Array<{ guardrail: 'acl_leak' | 'stage_latency'; observed: number; threshold: number | null; reason: string }> = [];
  if (aclLeakIndicator > 0) {
    breaches.push({
      guardrail: 'acl_leak',
      observed: aclLeakIndicator,
      threshold: 0,
      reason: `ACL leak indicator breached with value ${aclLeakIndicator}.`,
    });
  }
  if (stageLatencyMs > experiment.guardrail_latency_ms) {
    breaches.push({
      guardrail: 'stage_latency',
      observed: stageLatencyMs,
      threshold: experiment.guardrail_latency_ms,
      reason: `Stage latency ${stageLatencyMs}ms exceeded ${experiment.guardrail_latency_ms}ms.`,
    });
  }
  if (!breaches.length) return { breached: false, stopped: false, reasons: [] };

  return transaction((db) => {
    const createdAt = nowIso();
    for (const breach of breaches) {
      const breachId = id('grb');
      db.prepare(`INSERT INTO experiment_guardrail_breaches
        (id, tenant_id, experiment_id, exposure_id, guardrail, observed_value, threshold_value, reason, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        breachId,
        tenantId,
        experimentId,
        input.exposureId || null,
        breach.guardrail,
        breach.observed,
        breach.threshold,
        breach.reason,
        createdAt,
      );
      appendAudit({
        tenantId,
        principalId,
        action: 'experiment.guardrail_breach',
        resourceType: 'experiment',
        resourceId: experimentId,
        decision: 'error',
        correlationId: traceId,
        details: {
          breachId,
          exposureId: input.exposureId || null,
          guardrail: breach.guardrail,
          observedValue: breach.observed,
          thresholdValue: breach.threshold,
        },
      });
    }
    const reason = breaches.map((breach) => breach.reason).join(' ');
    const update = db.prepare(`UPDATE experiments SET status = 'stopped', stopped_reason = ?, stopped_at = ?, updated_at = ?
      WHERE tenant_id = ? AND id = ? AND status = 'running'`).run(reason, createdAt, createdAt, tenantId, experimentId);
    const stopped = Number(update.changes) > 0;
    if (stopped) {
      appendAudit({
        tenantId,
        principalId,
        action: 'experiment.stop',
        resourceType: 'experiment',
        resourceId: experimentId,
        decision: 'error',
        correlationId: traceId,
        details: { reason, stoppedAt: createdAt, guardrail: true },
      });
    }
    return { breached: true, stopped, reasons: breaches.map((breach) => breach.reason) };
  });
}

export function getExperimentResults(input: GetExperimentResultsInput): ExperimentResults {
  const tenantId = requiredText(input.tenantId, 'tenantId');
  const experimentId = requiredText(input.experimentId, 'experimentId');
  const experiment = experimentFromRow(experimentRow(tenantId, experimentId));
  const metricRows = getDb().prepare(`SELECT arm, count(*) AS exposures, avg(outcome_metric) AS average_metric
    FROM experiment_exposures WHERE tenant_id = ? AND experiment_id = ? GROUP BY arm`)
    .all(tenantId, experimentId) as Array<{ arm: ExperimentArm; exposures: number; average_metric: number | null }>;
  const arms: ExperimentResults['arms'] = {
    A: { exposures: 0, average_metric: null },
    B: { exposures: 0, average_metric: null },
  };
  for (const row of metricRows) {
    if (row.arm !== 'A' && row.arm !== 'B') continue;
    arms[row.arm] = {
      exposures: Number(row.exposures),
      average_metric: row.average_metric == null ? null : Number(row.average_metric),
    };
  }
  const breaches = getDb().prepare(`SELECT id, exposure_id, guardrail, observed_value, threshold_value, reason, created_at
    FROM experiment_guardrail_breaches WHERE tenant_id = ? AND experiment_id = ? ORDER BY created_at, id`)
    .all(tenantId, experimentId) as Array<Record<string, unknown>>;
  return {
    experiment,
    arms,
    comparison: {
      metric_delta_b_minus_a: arms.A.average_metric == null || arms.B.average_metric == null
        ? null
        : arms.B.average_metric - arms.A.average_metric,
    },
    guardrails: {
      breach_count: breaches.length,
      acl_leak_breaches: breaches.filter((breach) => breach.guardrail === 'acl_leak').length,
      stage_latency_breaches: breaches.filter((breach) => breach.guardrail === 'stage_latency').length,
      breaches,
    },
  };
}

export function registerJudge(input: RegisterJudgeInput): Judge {
  const tenantId = requiredText(input.tenantId, 'tenantId');
  const name = requiredText(input.name, 'name');
  const rubricVersion = requiredText(input.rubricVersion, 'rubricVersion');
  const modelVersion = requiredText(input.modelVersion, 'modelVersion');
  const principalId = requiredText(input.principalId, 'principalId');
  const judgeId = input.judgeId?.trim() || id('jdg');
  const traceId = correlationId(input.correlationId);
  const createdAt = nowIso();
  return transaction((db) => {
    const duplicate = db.prepare(`SELECT id FROM judges WHERE tenant_id = ? AND name = ?
      AND rubric_version = ? AND model_version = ?`).get(tenantId, name, rubricVersion, modelVersion);
    if (duplicate) throw new EvalOpsError(409, 'JUDGE_ALREADY_EXISTS', 'Judge version already exists.');
    db.prepare(`INSERT INTO judges
      (id, tenant_id, name, rubric_version, model_version, excluded_from_gates, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 0, ?, ?)`).run(
      judgeId,
      tenantId,
      name,
      rubricVersion,
      modelVersion,
      createdAt,
      createdAt,
    );
    appendAudit({
      tenantId,
      principalId,
      action: 'judge.register',
      resourceType: 'judge',
      resourceId: judgeId,
      correlationId: traceId,
      details: { name, rubricVersion, modelVersion },
    });
    return judgeFromRow(db.prepare('SELECT * FROM judges WHERE tenant_id = ? AND id = ?')
      .get(tenantId, judgeId) as JsonRecord);
  });
}

function canonicalLabel(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? String(value);
  if (Array.isArray(value)) return `[${value.map(canonicalLabel).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalLabel(record[key])}`).join(',')}}`;
}

export function calibrateJudge(input: CalibrateJudgeInput): JudgeCalibrationResult {
  const tenantId = requiredText(input.tenantId, 'tenantId');
  const judgeId = requiredText(input.judgeId, 'judgeId');
  const calibratedBy = requiredText(input.calibratedBy, 'calibratedBy');
  if (!Array.isArray(input.humanLabels) || !Array.isArray(input.judgeLabels)
      || input.humanLabels.length === 0 || input.humanLabels.length !== input.judgeLabels.length) {
    throw new EvalOpsError(
      400,
      'JUDGE_CALIBRATION_LABELS_INVALID',
      'humanLabels and judgeLabels must be non-empty arrays of equal length.',
    );
  }
  jsonValue(input.humanLabels, 'humanLabels');
  jsonValue(input.judgeLabels, 'judgeLabels');
  const traceId = correlationId(input.correlationId);
  return transaction((db) => {
    const judgeRow = db.prepare('SELECT * FROM judges WHERE tenant_id = ? AND id = ?')
      .get(tenantId, judgeId) as JsonRecord | undefined;
    if (!judgeRow) throw new EvalOpsError(404, 'JUDGE_NOT_FOUND', 'Judge was not found.');
    const judge = judgeFromRow(judgeRow);
    let agreementCount = 0;
    input.humanLabels.forEach((label, index) => {
      if (canonicalLabel(label) === canonicalLabel(input.judgeLabels[index])) agreementCount += 1;
    });
    const agreementRate = agreementCount / input.humanLabels.length;
    const excluded = agreementRate < JUDGE_GATE_THRESHOLD;
    const calibrationId = id('cal');
    const createdAt = nowIso();
    db.prepare(`INSERT INTO judge_calibration_runs
      (id, tenant_id, judge_id, rubric_version, model_version, sample_count, agreement_count,
       agreement_rate, threshold, human_labels_json, judge_labels_json, calibrated_by, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      calibrationId,
      tenantId,
      judgeId,
      judge.rubric_version,
      judge.model_version,
      input.humanLabels.length,
      agreementCount,
      agreementRate,
      JUDGE_GATE_THRESHOLD,
      JSON.stringify(input.humanLabels),
      JSON.stringify(input.judgeLabels),
      calibratedBy,
      createdAt,
    );
    db.prepare('UPDATE judges SET excluded_from_gates = ?, updated_at = ? WHERE tenant_id = ? AND id = ?')
      .run(excluded ? 1 : 0, createdAt, tenantId, judgeId);
    appendAudit({
      tenantId,
      principalId: calibratedBy,
      action: 'judge.calibrate',
      resourceType: 'judge',
      resourceId: judgeId,
      correlationId: traceId,
      details: {
        calibrationId,
        rubricVersion: judge.rubric_version,
        modelVersion: judge.model_version,
        sampleCount: input.humanLabels.length,
        agreementCount,
        agreementRate,
        threshold: JUDGE_GATE_THRESHOLD,
        excludedFromGates: excluded,
      },
    });
    return {
      calibration_id: calibrationId,
      judge_id: judgeId,
      rubric_version: judge.rubric_version,
      model_version: judge.model_version,
      sample_count: input.humanLabels.length,
      agreement_count: agreementCount,
      agreement_rate: agreementRate,
      threshold: JUDGE_GATE_THRESHOLD,
      excluded_from_gates: excluded,
      created_at: createdAt,
    };
  });
}

export function isJudgeGateEligible(tenantId: string, judgeId: string): boolean {
  const row = getDb().prepare(`SELECT excluded_from_gates FROM judges
    WHERE tenant_id = ? AND id = ?`).get(tenantId, judgeId) as { excluded_from_gates: number } | undefined;
  return row !== undefined && !Boolean(row.excluded_from_gates);
}

export function evaluateJudgeGate(input: EvaluateJudgeGateInput): JudgeGateResult {
  const tenantId = requiredText(input.tenantId, 'tenantId');
  if (!Array.isArray(input.assessments)) {
    throw new EvalOpsError(400, 'JUDGE_ASSESSMENTS_INVALID', 'assessments must be an array.');
  }
  const considered = input.assessments.filter((assessment) => isJudgeGateEligible(tenantId, assessment.judgeId));
  const consideredIds = considered.map((assessment) => assessment.judgeId);
  const consideredSet = new Set(consideredIds);
  return {
    passed: considered.length > 0 && considered.every((assessment) => Boolean(assessment.passed)),
    considered_judge_ids: consideredIds,
    skipped_judge_ids: input.assessments
      .map((assessment) => assessment.judgeId)
      .filter((judgeId) => !consideredSet.has(judgeId)),
    eligible_assessment_count: considered.length,
  };
}

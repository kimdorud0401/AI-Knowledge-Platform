import { appendAudit } from './audit.js';
import { createApproval, decideApproval, type ApprovalRecord } from './approvals.js';
import { getDb, transaction } from './db.js';
import { id, nowIso, sha256 } from './id.js';
import type { Principal } from '../shared/types.js';

type JsonRecord = Record<string, unknown>;
type Actor = Principal | string;

export type PromptStatus = 'draft' | 'approved' | 'retired';
export type DatasetStatus = 'draft' | 'active' | 'retired';
export type DatasetType = 'golden' | 'red-team';

interface PromptRow {
  id: string;
  tenant_id: string;
  name: string;
  version: number;
  body: string;
  variables_json: string;
  status: PromptStatus;
  evaluation_json: string;
  author_id: string;
  approval_id: string | null;
  approved_by: string | null;
  created_at: string;
  updated_at: string;
  approved_at: string | null;
}

interface DatasetRow {
  id: string;
  tenant_id: string;
  name: string;
  version: number;
  dataset_type: DatasetType;
  owner: string;
  status: DatasetStatus;
  approval_id: string | null;
  approval_history_ref: string | null;
  requirement_ids_json: string;
  test_ids_json: string;
  content_json: string;
  diff_summary_json: string;
  privacy_review: string;
  created_by: string;
  approved_by: string | null;
  created_at: string;
  updated_at: string;
  activated_at: string | null;
}

interface DatasetCandidateRow {
  id: string;
  tenant_id: string;
  dataset_name: string;
  dataset_id: string;
  feedback_id: string;
  attached_by: string;
  created_at: string;
}

export interface PromptRecord {
  id: string;
  tenant_id: string;
  name: string;
  version: number;
  body: string;
  variables: string[];
  status: PromptStatus;
  evaluation: unknown;
  author_id: string;
  approval_id: string | null;
  approved_by: string | null;
  created_at: string;
  updated_at: string;
  approved_at: string | null;
}

export interface DatasetRecord {
  id: string;
  tenant_id: string;
  name: string;
  version: number;
  dataset_type: DatasetType;
  owner: string;
  status: DatasetStatus;
  approval_id: string | null;
  approval_history_ref: string | null;
  requirement_ids: string[];
  test_ids: string[];
  content: unknown;
  diff_summary: JsonRecord;
  privacy_review: string;
  created_by: string;
  approved_by: string | null;
  created_at: string;
  updated_at: string;
  activated_at: string | null;
}

export interface DatasetCandidateRecord {
  id: string;
  tenant_id: string;
  dataset_name: string;
  dataset_id: string;
  feedback_id: string;
  attached_by: string;
  created_at: string;
}

export interface CreatePromptVersionInput {
  tenantId: string;
  principal: Actor;
  correlationId?: string;
  name: string;
  body: string;
  variables?: unknown;
  evaluation?: unknown;
}

export interface ApprovePromptVersionInput {
  tenantId: string;
  principal: Actor;
  correlationId?: string;
  name: string;
  version: number;
  reason: string;
}

export interface RegisterDatasetVersionInput {
  tenantId: string;
  principal: Actor;
  correlationId?: string;
  name: string;
  datasetType: string;
  owner: string;
  requirementIds?: unknown;
  testIds?: unknown;
  content: unknown;
  privacyReview?: string;
  approvalHistoryRef?: string;
}

export interface ApproveDatasetVersionInput {
  tenantId: string;
  principal: Actor;
  correlationId?: string;
  name: string;
  version: number;
  reason: string;
}

export interface AttachDatasetCandidatesInput {
  tenantId: string;
  datasetName: string;
  feedbackIds: unknown;
  principalId: string;
  correlationId?: string;
}

export type AdministrationApprovalResult =
  | { kind: 'prompt'; prompt: PromptRecord }
  | { kind: 'dataset'; dataset: DatasetRecord }
  | null;

export class AdminError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'AdminError';
  }
}

function parseJson<T>(value: string, fallback: T): T {
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as JsonRecord;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

function nonEmpty(value: unknown, code: string, field: string): string {
  const normalized = typeof value === 'string' ? value.trim() : '';
  if (!normalized) throw new AdminError(400, code, `${field} is required.`);
  return normalized;
}

function actorId(actor: Actor, tenantId: string): string {
  if (typeof actor === 'string') return nonEmpty(actor, 'PRINCIPAL_REQUIRED', 'principal');
  if (actor.tenantId !== tenantId) {
    throw new AdminError(403, 'TENANT_SCOPE_MISMATCH', 'The principal does not belong to the requested tenant.');
  }
  return nonEmpty(actor.principalId, 'PRINCIPAL_REQUIRED', 'principal');
}

function stringList(value: unknown, field: string): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new AdminError(400, `${field.toLocaleUpperCase()}_INVALID`, `${field} must be an array of strings.`);
  const values = value.map((item) => typeof item === 'string' ? item.trim() : '');
  if (values.some((item) => !item)) {
    throw new AdminError(400, `${field.toLocaleUpperCase()}_INVALID`, `${field} must contain only non-empty strings.`);
  }
  return [...new Set(values)];
}

function jsonValue(value: unknown, field: string): unknown {
  if (value === undefined) throw new AdminError(400, `${field.toLocaleUpperCase()}_REQUIRED`, `${field} is required.`);
  try {
    return JSON.parse(JSON.stringify(value)) as unknown;
  } catch {
    throw new AdminError(400, `${field.toLocaleUpperCase()}_INVALID`, `${field} must be JSON serializable.`);
  }
}

function normalizeDatasetType(value: string): DatasetType {
  const normalized = value.trim().toLocaleLowerCase().replaceAll('_', '-');
  if (normalized !== 'golden' && normalized !== 'red-team') {
    throw new AdminError(400, 'DATASET_TYPE_INVALID', 'dataset_type must be golden or red-team.');
  }
  return normalized;
}

function serializePrompt(row: PromptRow): PromptRecord {
  return {
    id: row.id,
    tenant_id: row.tenant_id,
    name: row.name,
    version: Number(row.version),
    body: row.body,
    variables: parseJson<string[]>(row.variables_json, []),
    status: row.status,
    evaluation: parseJson<unknown>(row.evaluation_json, {}),
    author_id: row.author_id,
    approval_id: row.approval_id,
    approved_by: row.approved_by,
    created_at: row.created_at,
    updated_at: row.updated_at,
    approved_at: row.approved_at,
  };
}

function serializeDataset(row: DatasetRow): DatasetRecord {
  return {
    id: row.id,
    tenant_id: row.tenant_id,
    name: row.name,
    version: Number(row.version),
    dataset_type: row.dataset_type,
    owner: row.owner,
    status: row.status,
    approval_id: row.approval_id,
    approval_history_ref: row.approval_history_ref,
    requirement_ids: parseJson<string[]>(row.requirement_ids_json, []),
    test_ids: parseJson<string[]>(row.test_ids_json, []),
    content: parseJson<unknown>(row.content_json, null),
    diff_summary: parseJson<JsonRecord>(row.diff_summary_json, {}),
    privacy_review: row.privacy_review,
    created_by: row.created_by,
    approved_by: row.approved_by,
    created_at: row.created_at,
    updated_at: row.updated_at,
    activated_at: row.activated_at,
  };
}

function promptApprovalPayload(row: PromptRow): JsonRecord {
  return {
    name: row.name,
    version: Number(row.version),
    body: row.body,
    variables: parseJson<unknown>(row.variables_json, []),
    evaluation: parseJson<unknown>(row.evaluation_json, {}),
  };
}

function datasetApprovalPayload(row: DatasetRow): JsonRecord {
  return {
    name: row.name,
    version: Number(row.version),
    dataset_type: row.dataset_type,
    owner: row.owner,
    requirement_ids: parseJson<unknown>(row.requirement_ids_json, []),
    test_ids: parseJson<unknown>(row.test_ids_json, []),
    content: parseJson<unknown>(row.content_json, null),
    privacy_review: row.privacy_review,
  };
}

function approvalHash(payload: JsonRecord): string {
  return sha256(canonicalJson(payload));
}

function actionHash(approval: ApprovalRecord): string {
  return String(approval.action.argumentsHash ?? approval.action.arguments_hash ?? '');
}

function collectionSize(value: unknown): number {
  if (Array.isArray(value)) return value.length;
  if (value && typeof value === 'object') return Object.keys(value as JsonRecord).length;
  return value === null || value === undefined ? 0 : 1;
}

function contentItems(value: unknown): Set<string> {
  if (Array.isArray(value)) return new Set(value.map(canonicalJson));
  if (value && typeof value === 'object') {
    return new Set(Object.entries(value as JsonRecord).map(([key, item]) => canonicalJson({ key, value: item })));
  }
  return new Set([canonicalJson(value)]);
}

function datasetDiff(previous: DatasetRow | undefined, content: unknown): JsonRecord {
  const currentHash = sha256(canonicalJson(content));
  if (!previous) {
    return {
      previous_version: null,
      previous_hash: null,
      content_hash: currentHash,
      changed: true,
      previous_item_count: 0,
      item_count: collectionSize(content),
      added_count: collectionSize(content),
      removed_count: 0,
    };
  }
  const previousContent = parseJson<unknown>(previous.content_json, null);
  const previousHash = sha256(canonicalJson(previousContent));
  const before = contentItems(previousContent);
  const after = contentItems(content);
  return {
    previous_version: Number(previous.version),
    previous_hash: previousHash,
    content_hash: currentHash,
    changed: previousHash !== currentHash,
    previous_item_count: collectionSize(previousContent),
    item_count: collectionSize(content),
    added_count: [...after].filter((item) => !before.has(item)).length,
    removed_count: [...before].filter((item) => !after.has(item)).length,
  };
}

export function createPromptVersion(input: CreatePromptVersionInput): PromptRecord {
  const tenantId = nonEmpty(input.tenantId, 'TENANT_REQUIRED', 'tenant_id');
  const authorId = actorId(input.principal, tenantId);
  const name = nonEmpty(input.name, 'PROMPT_NAME_REQUIRED', 'name');
  const body = nonEmpty(input.body, 'PROMPT_BODY_REQUIRED', 'body');
  const variables = stringList(input.variables, 'variables');
  const evaluation = input.evaluation === undefined ? {} : jsonValue(input.evaluation, 'evaluation');
  const correlationId = input.correlationId || id('trc');
  const createdAt = nowIso();
  const promptId = id('prm');

  const row = transaction((db) => {
    const latest = db.prepare('SELECT max(version) AS version FROM prompts WHERE tenant_id = ? AND name = ?')
      .get(tenantId, name) as { version: number | null };
    const version = Number(latest.version || 0) + 1;
    db.prepare(`INSERT INTO prompts
      (id, tenant_id, name, version, body, variables_json, status, evaluation_json, author_id,
       approval_id, approved_by, created_at, updated_at, approved_at)
      VALUES (?, ?, ?, ?, ?, ?, 'draft', ?, ?, NULL, NULL, ?, ?, NULL)`)
      .run(promptId, tenantId, name, version, body, JSON.stringify(variables), JSON.stringify(evaluation), authorId, createdAt, createdAt);
    return db.prepare('SELECT * FROM prompts WHERE tenant_id = ? AND id = ?').get(tenantId, promptId) as unknown as PromptRow;
  });

  try {
    const payload = promptApprovalPayload(row);
    const approval = createApproval({
      tenantId,
      requestedBy: input.principal,
      requestType: 'manual',
      riskLevel: 'R3',
      summary: `Approve prompt ${name} version ${row.version}.`,
      action: {
        kind: 'prompt_approval',
        prompt_id: promptId,
        prompt_name: name,
        version: Number(row.version),
        toolName: 'administration.prompt.approve',
        toolVersion: '1.0.0',
        argumentsHash: approvalHash(payload),
        target: promptId,
        sessionId: null,
      },
      diff: { name, version: Number(row.version), status: { from: null, to: 'approved' } },
      preview: payload,
      correlationId,
    });
    getDb().prepare('UPDATE prompts SET approval_id = ?, updated_at = ? WHERE tenant_id = ? AND id = ? AND status = ?')
      .run(approval.id, nowIso(), tenantId, promptId, 'draft');
    appendAudit({
      tenantId,
      principalId: authorId,
      action: 'prompt.version.create',
      resourceType: 'prompt',
      resourceId: promptId,
      correlationId,
      details: { name, version: Number(row.version), approval_id: approval.id, status: 'draft' },
    });
    return getPromptVersion(tenantId, name, Number(row.version))!;
  } catch (error) {
    getDb().prepare("DELETE FROM prompts WHERE tenant_id = ? AND id = ? AND status = 'draft'").run(tenantId, promptId);
    throw error;
  }
}

export function listPromptVersions(tenantId: string, name?: string): PromptRecord[] {
  const rows = name
    ? getDb().prepare('SELECT * FROM prompts WHERE tenant_id = ? AND name = ? ORDER BY version DESC').all(tenantId, name.trim())
    : getDb().prepare('SELECT * FROM prompts WHERE tenant_id = ? ORDER BY name, version DESC').all(tenantId);
  return (rows as unknown as PromptRow[]).map(serializePrompt);
}

export function getPromptVersion(tenantId: string, name: string, version: number): PromptRecord | null {
  if (!Number.isSafeInteger(version) || version < 1) {
    throw new AdminError(400, 'PROMPT_VERSION_INVALID', 'version must be a positive integer.');
  }
  const row = getDb().prepare('SELECT * FROM prompts WHERE tenant_id = ? AND name = ? AND version = ?')
    .get(tenantId, name.trim(), version) as PromptRow | undefined;
  return row ? serializePrompt(row) : null;
}

export function getActivePrompt(tenantId: string, name: string): PromptRecord | null {
  const normalizedName = nonEmpty(name, 'PROMPT_NAME_REQUIRED', 'name');
  const row = getDb().prepare("SELECT * FROM prompts WHERE tenant_id = ? AND name = ? AND status = 'approved' ORDER BY version DESC LIMIT 1")
    .get(tenantId, normalizedName) as PromptRow | undefined;
  return row ? serializePrompt(row) : null;
}

export function approvePromptVersion(input: ApprovePromptVersionInput): PromptRecord {
  const tenantId = nonEmpty(input.tenantId, 'TENANT_REQUIRED', 'tenant_id');
  const principalId = actorId(input.principal, tenantId);
  const name = nonEmpty(input.name, 'PROMPT_NAME_REQUIRED', 'name');
  if (!Number.isSafeInteger(input.version) || input.version < 1) {
    throw new AdminError(400, 'PROMPT_VERSION_INVALID', 'version must be a positive integer.');
  }
  const reason = nonEmpty(input.reason, 'APPROVAL_REASON_REQUIRED', 'reason');
  const correlationId = input.correlationId || id('trc');
  const row = getDb().prepare('SELECT * FROM prompts WHERE tenant_id = ? AND name = ? AND version = ?')
    .get(tenantId, name, input.version) as PromptRow | undefined;
  if (!row) throw new AdminError(404, 'PROMPT_NOT_FOUND', 'The prompt version was not found.');
  if (!row.approval_id) throw new AdminError(409, 'PROMPT_APPROVAL_MISSING', 'The prompt version has no approval request.');
  if (row.status !== 'draft') throw new AdminError(409, 'PROMPT_NOT_DRAFT', 'Only a draft prompt version can be approved.');
  const principal = typeof input.principal === 'string'
    ? {
      tenantId,
      principalId,
      displayName: principalId,
      roles: [],
      collectionIds: [],
      projectIds: [],
      clearance: 'internal' as const,
      locale: 'en',
    }
    : input.principal;
  const approval = decideApproval(tenantId, row.approval_id, principal, 'approved', reason, correlationId);
  const result = finalizeAdministrationApproval(tenantId, approval, principalId, correlationId);
  if (!result || result.kind !== 'prompt') {
    throw new AdminError(409, 'PROMPT_APPROVAL_BINDING_MISMATCH', 'The approval is not bound to this prompt version.');
  }
  return result.prompt;
}

export function registerDatasetVersion(input: RegisterDatasetVersionInput): DatasetRecord {
  const tenantId = nonEmpty(input.tenantId, 'TENANT_REQUIRED', 'tenant_id');
  const createdBy = actorId(input.principal, tenantId);
  const name = nonEmpty(input.name, 'DATASET_NAME_REQUIRED', 'name');
  const datasetType = normalizeDatasetType(input.datasetType);
  const owner = nonEmpty(input.owner, 'DATASET_OWNER_REQUIRED', 'owner');
  const requirementIds = stringList(input.requirementIds, 'requirement_ids');
  const testIds = stringList(input.testIds, 'test_ids');
  const content = jsonValue(input.content, 'content');
  const privacyReview = typeof input.privacyReview === 'string' && input.privacyReview.trim()
    ? input.privacyReview.trim()
    : 'pending';
  const requestedHistoryRef = typeof input.approvalHistoryRef === 'string' && input.approvalHistoryRef.trim()
    ? input.approvalHistoryRef.trim()
    : null;
  const correlationId = input.correlationId || id('trc');
  const datasetId = id('dset');
  const createdAt = nowIso();

  const row = transaction((db) => {
    const previous = db.prepare('SELECT * FROM datasets WHERE tenant_id = ? AND name = ? ORDER BY version DESC LIMIT 1')
      .get(tenantId, name) as DatasetRow | undefined;
    const version = Number(previous?.version || 0) + 1;
    const diff = datasetDiff(previous, content);
    db.prepare(`INSERT INTO datasets
      (id, tenant_id, name, version, dataset_type, owner, status, approval_id, approval_history_ref,
       requirement_ids_json, test_ids_json, content_json, diff_summary_json, privacy_review, created_by,
       approved_by, created_at, updated_at, activated_at)
      VALUES (?, ?, ?, ?, ?, ?, 'draft', NULL, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, NULL)`)
      .run(
        datasetId, tenantId, name, version, datasetType, owner, requestedHistoryRef,
        JSON.stringify(requirementIds), JSON.stringify(testIds), JSON.stringify(content), JSON.stringify(diff),
        privacyReview, createdBy, createdAt, createdAt,
      );
    return db.prepare('SELECT * FROM datasets WHERE tenant_id = ? AND id = ?').get(tenantId, datasetId) as unknown as DatasetRow;
  });

  try {
    const payload = datasetApprovalPayload(row);
    const approval = createApproval({
      tenantId,
      requestedBy: input.principal,
      requestType: 'manual',
      riskLevel: 'R3',
      summary: `Promote ${datasetType} dataset ${name} version ${row.version}.`,
      action: {
        kind: 'dataset_promotion',
        dataset_id: datasetId,
        dataset_name: name,
        version: Number(row.version),
        toolName: 'administration.dataset.promote',
        toolVersion: '1.0.0',
        argumentsHash: approvalHash(payload),
        target: datasetId,
        sessionId: null,
      },
      diff: parseJson<JsonRecord>(row.diff_summary_json, {}),
      preview: {
        name,
        version: Number(row.version),
        dataset_type: datasetType,
        owner,
        requirement_ids: requirementIds,
        test_ids: testIds,
        privacy_review: privacyReview,
      },
      correlationId,
    });
    getDb().prepare(`UPDATE datasets SET approval_id = ?, approval_history_ref = COALESCE(approval_history_ref, ?), updated_at = ?
      WHERE tenant_id = ? AND id = ? AND status = 'draft'`)
      .run(approval.id, approval.id, nowIso(), tenantId, datasetId);
    appendAudit({
      tenantId,
      principalId: createdBy,
      action: 'dataset.version.register',
      resourceType: 'dataset',
      resourceId: datasetId,
      correlationId,
      details: {
        name,
        version: Number(row.version),
        dataset_type: datasetType,
        approval_id: approval.id,
        privacy_review: privacyReview,
        diff_summary: parseJson<JsonRecord>(row.diff_summary_json, {}),
      },
    });
    return getDatasetVersion(tenantId, name, Number(row.version))!;
  } catch (error) {
    getDb().prepare("DELETE FROM datasets WHERE tenant_id = ? AND id = ? AND status = 'draft'").run(tenantId, datasetId);
    throw error;
  }
}

export function listDatasetVersions(tenantId: string, name?: string): DatasetRecord[] {
  const rows = name
    ? getDb().prepare('SELECT * FROM datasets WHERE tenant_id = ? AND name = ? ORDER BY version DESC').all(tenantId, name.trim())
    : getDb().prepare('SELECT * FROM datasets WHERE tenant_id = ? ORDER BY name, version DESC').all(tenantId);
  return (rows as unknown as DatasetRow[]).map(serializeDataset);
}

export function getDatasetVersion(tenantId: string, name: string, version: number): DatasetRecord | null {
  if (!Number.isSafeInteger(version) || version < 1) {
    throw new AdminError(400, 'DATASET_VERSION_INVALID', 'version must be a positive integer.');
  }
  const row = getDb().prepare('SELECT * FROM datasets WHERE tenant_id = ? AND name = ? AND version = ?')
    .get(tenantId, name.trim(), version) as DatasetRow | undefined;
  return row ? serializeDataset(row) : null;
}

export function getActiveDataset(tenantId: string, name: string): DatasetRecord | null {
  const normalizedName = nonEmpty(name, 'DATASET_NAME_REQUIRED', 'name');
  const row = getDb().prepare("SELECT * FROM datasets WHERE tenant_id = ? AND name = ? AND status = 'active' ORDER BY version DESC LIMIT 1")
    .get(tenantId, normalizedName) as DatasetRow | undefined;
  return row ? serializeDataset(row) : null;
}

export function approveDatasetVersion(input: ApproveDatasetVersionInput): DatasetRecord {
  const tenantId = nonEmpty(input.tenantId, 'TENANT_REQUIRED', 'tenant_id');
  const principalId = actorId(input.principal, tenantId);
  const name = nonEmpty(input.name, 'DATASET_NAME_REQUIRED', 'name');
  if (!Number.isSafeInteger(input.version) || input.version < 1) {
    throw new AdminError(400, 'DATASET_VERSION_INVALID', 'version must be a positive integer.');
  }
  const reason = nonEmpty(input.reason, 'APPROVAL_REASON_REQUIRED', 'reason');
  const correlationId = input.correlationId || id('trc');
  const row = getDb().prepare('SELECT * FROM datasets WHERE tenant_id = ? AND name = ? AND version = ?')
    .get(tenantId, name, input.version) as DatasetRow | undefined;
  if (!row) throw new AdminError(404, 'DATASET_NOT_FOUND', 'The dataset version was not found.');
  if (!row.approval_id) throw new AdminError(409, 'DATASET_APPROVAL_MISSING', 'The dataset version has no approval request.');
  if (row.status !== 'draft') throw new AdminError(409, 'DATASET_NOT_DRAFT', 'Only a draft dataset version can be promoted.');
  const principal = typeof input.principal === 'string'
    ? {
      tenantId,
      principalId,
      displayName: principalId,
      roles: [],
      collectionIds: [],
      projectIds: [],
      clearance: 'internal' as const,
      locale: 'en',
    }
    : input.principal;
  const approval = decideApproval(tenantId, row.approval_id, principal, 'approved', reason, correlationId);
  const result = finalizeAdministrationApproval(tenantId, approval, principalId, correlationId);
  if (!result || result.kind !== 'dataset') {
    throw new AdminError(409, 'DATASET_APPROVAL_BINDING_MISMATCH', 'The approval is not bound to this dataset version.');
  }
  return result.dataset;
}

export function attachDatasetCandidates(input: AttachDatasetCandidatesInput): DatasetCandidateRecord[] {
  const tenantId = nonEmpty(input.tenantId, 'TENANT_REQUIRED', 'tenant_id');
  const datasetName = nonEmpty(input.datasetName, 'DATASET_NAME_REQUIRED', 'name');
  const principalId = nonEmpty(input.principalId, 'PRINCIPAL_REQUIRED', 'principal');
  const feedbackIds = stringList(input.feedbackIds, 'feedback_ids');
  if (feedbackIds.length === 0) {
    throw new AdminError(400, 'FEEDBACK_IDS_REQUIRED', 'At least one feedback_id is required.');
  }
  const correlationId = input.correlationId || id('trc');
  const dataset = getDb().prepare(`SELECT * FROM datasets WHERE tenant_id = ? AND name = ?
    ORDER BY CASE status WHEN 'draft' THEN 0 WHEN 'active' THEN 1 ELSE 2 END, version DESC LIMIT 1`)
    .get(tenantId, datasetName) as DatasetRow | undefined;
  if (!dataset) throw new AdminError(404, 'DATASET_NOT_FOUND', 'The dataset was not found.');

  const candidates = transaction((db) => {
    const attached: DatasetCandidateRow[] = [];
    for (const feedbackId of feedbackIds) {
      const feedback = db.prepare('SELECT id FROM feedback WHERE tenant_id = ? AND id = ?')
        .get(tenantId, feedbackId) as { id: string } | undefined;
      if (!feedback) {
        throw new AdminError(404, 'FEEDBACK_NOT_FOUND', `Feedback ${feedbackId} was not found.`);
      }
      const existing = db.prepare(`SELECT * FROM dataset_candidates
        WHERE tenant_id = ? AND dataset_name = ? AND feedback_id = ?`)
        .get(tenantId, datasetName, feedbackId) as unknown as DatasetCandidateRow | undefined;
      if (existing) {
        attached.push(existing);
        continue;
      }
      const candidateId = id('dsc');
      const createdAt = nowIso();
      db.prepare(`INSERT INTO dataset_candidates
        (id, tenant_id, dataset_name, dataset_id, feedback_id, attached_by, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .run(candidateId, tenantId, datasetName, dataset.id, feedbackId, principalId, createdAt);
      attached.push(db.prepare('SELECT * FROM dataset_candidates WHERE tenant_id = ? AND id = ?')
        .get(tenantId, candidateId) as unknown as DatasetCandidateRow);
    }
    return attached;
  });

  appendAudit({
    tenantId,
    principalId,
    action: 'dataset.candidates.attach',
    resourceType: 'dataset',
    resourceId: dataset.id,
    correlationId,
    details: {
      dataset_name: datasetName,
      dataset_version: Number(dataset.version),
      feedback_ids: feedbackIds,
      privacy_review: dataset.privacy_review,
    },
  });
  return candidates.map((candidate) => ({ ...candidate }));
}

export function listDatasetCandidates(tenantId: string, datasetName: string): DatasetCandidateRecord[] {
  return (getDb().prepare(`SELECT * FROM dataset_candidates WHERE tenant_id = ? AND dataset_name = ?
    ORDER BY created_at DESC, id DESC`).all(tenantId, datasetName.trim()) as unknown as DatasetCandidateRow[])
    .map((candidate) => ({ ...candidate }));
}

export function finalizeAdministrationApproval(
  tenantId: string,
  approval: ApprovalRecord,
  principalId: string,
  correlationId: string,
): AdministrationApprovalResult {
  if (approval.tenant_id !== tenantId) {
    throw new AdminError(403, 'TENANT_SCOPE_MISMATCH', 'The approval does not belong to the requested tenant.');
  }
  const kind = String(approval.action.kind || '');
  if (kind !== 'prompt_approval' && kind !== 'dataset_promotion') return null;

  if (kind === 'prompt_approval') {
    const promptId = String(approval.action.prompt_id || '');
    const row = getDb().prepare('SELECT * FROM prompts WHERE tenant_id = ? AND id = ? AND approval_id = ?')
      .get(tenantId, promptId, approval.id) as PromptRow | undefined;
    if (!row) throw new AdminError(404, 'PROMPT_NOT_FOUND', 'The prompt bound to the approval was not found.');
    if (actionHash(approval) !== approvalHash(promptApprovalPayload(row))
      || String(approval.action.prompt_name || '') !== row.name
      || Number(approval.action.version) !== Number(row.version)) {
      throw new AdminError(409, 'PROMPT_APPROVAL_BINDING_MISMATCH', 'The prompt no longer matches the reviewed approval binding.');
    }
    if (approval.status === 'rejected' || approval.status === 'expired') {
      appendAudit({
        tenantId,
        principalId,
        action: 'prompt.approval.reject',
        resourceType: 'prompt',
        resourceId: row.id,
        correlationId,
        details: { approval_id: approval.id, approval_status: approval.status, version: Number(row.version) },
      });
      return { kind: 'prompt', prompt: serializePrompt(row) };
    }
    if (!['approved', 'executed'].includes(approval.status)) {
      throw new AdminError(409, 'PROMPT_APPROVAL_NOT_APPROVED', 'The prompt is blocked until its approval is approved.');
    }
    if (row.status !== 'approved') {
      const approvedAt = nowIso();
      transaction((db) => {
        db.prepare("UPDATE prompts SET status = 'retired', updated_at = ? WHERE tenant_id = ? AND name = ? AND status = 'approved' AND id <> ?")
          .run(approvedAt, tenantId, row.name, row.id);
        const changed = db.prepare(`UPDATE prompts SET status = 'approved', approved_by = ?, approved_at = ?, updated_at = ?
          WHERE tenant_id = ? AND id = ? AND approval_id = ? AND status = 'draft'`)
          .run(principalId, approvedAt, approvedAt, tenantId, row.id, approval.id);
        if (Number(changed.changes) !== 1) {
          throw new AdminError(409, 'PROMPT_APPROVAL_STATE_INVALID', 'The prompt version cannot be approved from its current state.');
        }
      });
      appendAudit({
        tenantId,
        principalId,
        action: 'prompt.approve',
        resourceType: 'prompt',
        resourceId: row.id,
        correlationId,
        details: { approval_id: approval.id, name: row.name, version: Number(row.version), status: 'approved' },
      });
    }
    const updated = getDb().prepare('SELECT * FROM prompts WHERE tenant_id = ? AND id = ?')
      .get(tenantId, row.id) as unknown as PromptRow;
    return { kind: 'prompt', prompt: serializePrompt(updated) };
  }

  const datasetId = String(approval.action.dataset_id || '');
  const row = getDb().prepare('SELECT * FROM datasets WHERE tenant_id = ? AND id = ? AND approval_id = ?')
    .get(tenantId, datasetId, approval.id) as DatasetRow | undefined;
  if (!row) throw new AdminError(404, 'DATASET_NOT_FOUND', 'The dataset bound to the approval was not found.');
  if (actionHash(approval) !== approvalHash(datasetApprovalPayload(row))
    || String(approval.action.dataset_name || '') !== row.name
    || Number(approval.action.version) !== Number(row.version)) {
    throw new AdminError(409, 'DATASET_APPROVAL_BINDING_MISMATCH', 'The dataset no longer matches the reviewed approval binding.');
  }
  if (approval.status === 'rejected' || approval.status === 'expired') {
    appendAudit({
      tenantId,
      principalId,
      action: 'dataset.approval.reject',
      resourceType: 'dataset',
      resourceId: row.id,
      correlationId,
      details: { approval_id: approval.id, approval_status: approval.status, version: Number(row.version) },
    });
    return { kind: 'dataset', dataset: serializeDataset(row) };
  }
  if (!['approved', 'executed'].includes(approval.status)) {
    throw new AdminError(409, 'DATASET_APPROVAL_NOT_APPROVED', 'The dataset is blocked until its approval is approved.');
  }
  if (row.status !== 'active') {
    const activatedAt = nowIso();
    transaction((db) => {
      db.prepare("UPDATE datasets SET status = 'retired', updated_at = ? WHERE tenant_id = ? AND name = ? AND status = 'active' AND id <> ?")
        .run(activatedAt, tenantId, row.name, row.id);
      const changed = db.prepare(`UPDATE datasets SET status = 'active', approved_by = ?, activated_at = ?, updated_at = ?,
          approval_history_ref = COALESCE(approval_history_ref, ?)
        WHERE tenant_id = ? AND id = ? AND approval_id = ? AND status = 'draft'`)
        .run(principalId, activatedAt, activatedAt, approval.id, tenantId, row.id, approval.id);
      if (Number(changed.changes) !== 1) {
        throw new AdminError(409, 'DATASET_APPROVAL_STATE_INVALID', 'The dataset version cannot be promoted from its current state.');
      }
    });
    appendAudit({
      tenantId,
      principalId,
      action: 'dataset.promote',
      resourceType: 'dataset',
      resourceId: row.id,
      correlationId,
      details: {
        approval_id: approval.id,
        name: row.name,
        version: Number(row.version),
        dataset_type: row.dataset_type,
        status: 'active',
        privacy_review: row.privacy_review,
      },
    });
  }
  const updated = getDb().prepare('SELECT * FROM datasets WHERE tenant_id = ? AND id = ?')
    .get(tenantId, row.id) as unknown as DatasetRow;
  return { kind: 'dataset', dataset: serializeDataset(updated) };
}

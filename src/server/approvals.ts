import { appendAudit } from './audit.js';
import { getDb, transaction } from './db.js';
import { id, nowIso, sha256 } from './id.js';
import { materializedPageEvidenceAvailable } from './knowledge-visibility.js';
import type { Principal } from '../shared/types.js';
import { assertWorkflowRoleApproval } from './workflow-roles.js';

type JsonRecord = Record<string, unknown>;

export type ApprovalRequestType = 'tool_call' | 'manual' | 'page_publish';
export type ApprovalStatus = 'pending' | 'approved' | 'rejected' | 'expired' | 'executed';
export type ApprovalDecision = 'approved' | 'rejected';
export type ApprovalRequesterType = 'user' | 'agent';

interface ApprovalRow {
  id: string;
  tenant_id: string;
  request_type: ApprovalRequestType;
  status: ApprovalStatus;
  risk_level: string;
  summary: string;
  action_json: string;
  diff_json: string;
  preview_json: string;
  requested_by: string;
  requester_type: ApprovalRequesterType;
  decided_by: string | null;
  decision_reason: string | null;
  created_at: string;
  updated_at: string;
  expires_at: string;
  decided_at: string | null;
  executed_at: string | null;
  binding_hash: string;
  renotify_count: number;
  last_notified_at: string | null;
}

export interface ApprovalRecord {
  id: string;
  approval_id: string;
  tenant_id: string;
  request_type: ApprovalRequestType;
  status: ApprovalStatus;
  dual_control: boolean;
  risk_level: string;
  summary: string;
  action: JsonRecord;
  diff: unknown;
  preview: unknown;
  requested_by: string;
  requester_type: ApprovalRequesterType;
  decided_by: string | null;
  decision_reason: string | null;
  created_at: string;
  updated_at: string;
  expires_at: string;
  decided_at: string | null;
  executed_at: string | null;
  binding_hash: string;
  renotify_count: number;
  last_notified_at: string | null;
}

export interface CreateApprovalInput {
  tenantId: string;
  requestedBy: Principal | string;
  requesterType?: ApprovalRequesterType;
  requestType: ApprovalRequestType;
  riskLevel: string;
  summary: string;
  action: JsonRecord;
  diff?: unknown;
  preview?: unknown;
  expiresInSeconds?: number;
  correlationId?: string;
  dualControl?: boolean;
}

export interface AuthorizeToolExecutionInput {
  tenantId: string;
  approvalId: string;
  principalId: string;
  toolName: string;
  toolVersion: string;
  argumentsHash: string;
  target: unknown;
  sessionId: string | null;
  correlationId?: string;
}

export interface ApprovalBindingInput {
  toolName: string;
  toolVersion: string;
  argumentsHash: string;
  target: unknown;
  principalId: string;
  sessionId: string | null;
}

export class ApprovalError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'ApprovalError';
  }
}

function parseJson(value: string, fallback: unknown): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return fallback;
  }
}

const DUAL_CONTROL_ACTION_KINDS = new Set([
  'bulk_document_delete',
  'tenant_delete',
  'knowledge_package_import',
  'ontology_extension_removal',
  'ontology_rollback',
  'core_ontology_extension_removal',
]);

const DUAL_CONTROL_ADMIN_ROLES = new Set(['knowledge-admin', 'admin', 'platform-admin']);

function jsonRecord(value: unknown): JsonRecord | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as JsonRecord : null;
}

function actionKind(action: JsonRecord | null): string {
  // MCP approvals identify the operation by tool name, including the core tool behind an alias.
  if ((action?.coreToolName ?? action?.toolName) === 'ontology.rollback') return 'ontology_rollback';
  return String(action?.kind || '').trim().toLocaleLowerCase();
}

export function isDualControlAction(value: unknown): boolean {
  const action = jsonRecord(value);
  // Recheck the policy for pending requests created before dual control was required.
  return action?.dual_control === true || DUAL_CONTROL_ACTION_KINDS.has(actionKind(action));
}

function requiresDualControl(input: CreateApprovalInput): boolean {
  if (input.dualControl === true || isDualControlAction(input.action)) return true;
  if (actionKind(input.action) !== 'ontology_extension') return false;

  const diff = jsonRecord(input.diff);
  const proposed = jsonRecord(diff?.proposed);
  const preview = jsonRecord(input.preview);
  const changeKind = String(input.action.change_kind ?? diff?.change_kind ?? proposed?.change_kind ?? '')
    .trim().toLocaleLowerCase();
  const riskClassification = String(input.action.risk_classification ?? preview?.risk_classification ?? '')
    .trim().toLocaleLowerCase();
  return ['removal', 'remove', 'delete'].includes(changeKind) || riskClassification === 'destructive';
}

function normalizedApprovalAction(input: CreateApprovalInput): JsonRecord {
  return requiresDualControl(input) ? { ...input.action, dual_control: true } : { ...input.action };
}

function isDualControlAdmin(principal: Principal): boolean {
  return principal.roles.some((role) => DUAL_CONTROL_ADMIN_ROLES.has(role.toLocaleLowerCase()));
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as JsonRecord;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

export function computeApprovalBindingHash(input: ApprovalBindingInput): string {
  return sha256(canonicalJson({
    arguments_hash: input.argumentsHash,
    principal: input.principalId,
    session: input.sessionId,
    target: input.target,
    tool_name: input.toolName,
    tool_version: input.toolVersion,
  }));
}

function actionValue(action: JsonRecord, camelCase: string, snakeCase: string): unknown {
  return action[camelCase] ?? action[snakeCase];
}

function bindingHashForAction(action: JsonRecord, principalId: string): string {
  return computeApprovalBindingHash({
    toolName: String(actionValue(action, 'toolName', 'tool_name') ?? ''),
    toolVersion: String(actionValue(action, 'toolVersion', 'tool_version') ?? ''),
    argumentsHash: String(actionValue(action, 'argumentsHash', 'arguments_hash') ?? ''),
    target: actionValue(action, 'target', 'target_id') ?? actionValue(action, 'pageId', 'page_id') ?? null,
    principalId,
    sessionId: actionValue(action, 'sessionId', 'session_id') == null
      ? null
      : String(actionValue(action, 'sessionId', 'session_id')),
  });
}

function serializeApproval(row: ApprovalRow): ApprovalRecord {
  const parsedAction = parseJson(row.action_json, {});
  const action = parsedAction && typeof parsedAction === 'object' && !Array.isArray(parsedAction)
    ? parsedAction as JsonRecord
    : {};
  return {
    id: row.id,
    approval_id: row.id,
    tenant_id: row.tenant_id,
    request_type: row.request_type,
    status: row.status,
    dual_control: isDualControlAction(action),
    risk_level: row.risk_level,
    summary: row.summary,
    action,
    diff: parseJson(row.diff_json, null),
    preview: parseJson(row.preview_json, null),
    requested_by: row.requested_by,
    requester_type: row.requester_type,
    decided_by: row.decided_by,
    decision_reason: row.decision_reason,
    created_at: row.created_at,
    updated_at: row.updated_at,
    expires_at: row.expires_at,
    decided_at: row.decided_at,
    executed_at: row.executed_at,
    binding_hash: row.binding_hash,
    renotify_count: row.renotify_count,
    last_notified_at: row.last_notified_at,
  };
}

function principalIdentity(principal: Principal | string): { principalId: string; tenantId?: string; roles: string[] } {
  if (typeof principal === 'string') return { principalId: principal, roles: [] };
  return { principalId: principal.principalId, tenantId: principal.tenantId, roles: principal.roles };
}

export function isAgentPrincipal(principal: Principal | string, tenantId?: string): boolean {
  if (typeof principal !== 'string' && principal.agent) return true;
  const identity = principalIdentity(principal);
  const normalizedRoles = identity.roles.map((role) => role.toLocaleLowerCase());
  if (normalizedRoles.some((role) => role === 'agent' || role.startsWith('agent-') || role.endsWith('-agent'))) return true;
  if (identity.principalId.startsWith('agt_') || identity.principalId.startsWith('agent_') || identity.principalId.startsWith('agent:')) return true;
  const effectiveTenantId = tenantId || identity.tenantId;
  if (!effectiveTenantId) return false;
  return Boolean(getDb().prepare('SELECT 1 FROM agent_registry WHERE tenant_id = ? AND id = ?')
    .get(effectiveTenantId, identity.principalId));
}

function pageBinding(action: JsonRecord): { pageId: string; pageType?: string } | null {
  const pageId = action.pageId ?? action.page_id;
  const pageType = action.pageType ?? action.page_type;
  if (!pageId) return null;
  return { pageId: String(pageId), pageType: pageType ? String(pageType).toLocaleLowerCase() : undefined };
}

function preparePageForApproval(tenantId: string, action: JsonRecord, updatedAt: string): void {
  const binding = pageBinding(action);
  if (!binding) throw new ApprovalError(400, 'PAGE_BINDING_REQUIRED', 'Page publish approvals require a pageId binding.');
  const page = getDb().prepare('SELECT * FROM materialized_pages WHERE tenant_id = ? AND id = ?')
    .get(tenantId, binding.pageId) as JsonRecord | undefined;
  if (!page) throw new ApprovalError(404, 'PAGE_NOT_FOUND', 'The materialized page was not found.');
  const pageType = String(page.page_type).toLocaleLowerCase();
  if (!['wiki', 'faq'].includes(pageType) || (binding.pageType && binding.pageType !== pageType)) {
    throw new ApprovalError(409, 'PAGE_BINDING_MISMATCH', 'The approval is not bound to the requested Wiki or FAQ page.');
  }
  if (!['draft', 'rework'].includes(String(page.status))) {
    throw new ApprovalError(409, 'PAGE_NOT_DRAFT', 'Only a draft or rework page can be submitted for approval.');
  }
  if (!materializedPageEvidenceAvailable(tenantId, page)) {
    throw new ApprovalError(409, 'PAGE_EVIDENCE_UNAVAILABLE', 'The page evidence is missing, stale, or no longer published.');
  }
  getDb().prepare("UPDATE materialized_pages SET status = 'pending_approval', updated_at = ? WHERE tenant_id = ? AND id = ?")
    .run(updatedAt, tenantId, binding.pageId);
}

function applyPageOutcome(row: ApprovalRow, outcome: 'approved' | 'rejected' | 'expired', updatedAt: string): void {
  if (row.request_type !== 'page_publish') return;
  const parsed = parseJson(row.action_json, {});
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
  const binding = pageBinding(parsed as JsonRecord);
  if (!binding) return;
  const page = getDb().prepare('SELECT * FROM materialized_pages WHERE tenant_id = ? AND id = ?')
    .get(row.tenant_id, binding.pageId) as JsonRecord | undefined;
  if (outcome === 'approved' && (!page || !materializedPageEvidenceAvailable(row.tenant_id, page))) {
    throw new ApprovalError(409, 'PAGE_EVIDENCE_UNAVAILABLE', 'The page evidence changed or became unavailable during review.');
  }
  const pageStatus = outcome === 'approved' ? 'published' : 'rework';
  getDb().prepare("UPDATE materialized_pages SET status = ?, updated_at = ? WHERE tenant_id = ? AND id = ? AND status = 'pending_approval'")
    .run(pageStatus, updatedAt, row.tenant_id, binding.pageId);
}

function auditDeniedDecision(
  tenantId: string,
  approvalId: string,
  principalId: string,
  decision: unknown,
  code: string,
  correlationId: string,
): void {
  appendAudit({
    tenantId,
    principalId,
    action: 'approval.decision.denied',
    resourceType: 'approval',
    resourceId: approvalId,
    decision: 'deny',
    correlationId,
    details: { requested_decision: decision, code },
  });
}

function expirePendingApprovals(tenantId: string, correlationId: string, approvalId?: string): void {
  const expiredAt = nowIso();
  const rows = (approvalId
    ? getDb().prepare("SELECT * FROM approvals WHERE tenant_id = ? AND status = 'pending' AND expires_at <= ? AND id = ?")
      .all(tenantId, expiredAt, approvalId)
    : getDb().prepare("SELECT * FROM approvals WHERE tenant_id = ? AND status = 'pending' AND expires_at <= ?")
      .all(tenantId, expiredAt)) as unknown as ApprovalRow[];
  if (rows.length === 0) return;
  transaction((db) => {
    for (const row of rows) {
      const changed = db.prepare("UPDATE approvals SET status = 'expired', updated_at = ? WHERE tenant_id = ? AND id = ? AND status = 'pending'")
        .run(expiredAt, tenantId, row.id);
      if (Number(changed.changes) === 0) continue;
      applyPageOutcome(row, 'expired', expiredAt);
      appendAudit({
        tenantId,
        principalId: 'system',
        action: 'approval.expiry',
        resourceType: 'approval',
        resourceId: row.id,
        correlationId,
        details: { previous_status: 'pending', status: 'expired', requested_by: row.requested_by, expires_at: row.expires_at },
      });
    }
  });
}

export function createApproval(input: CreateApprovalInput): ApprovalRecord {
  const identity = principalIdentity(input.requestedBy);
  if (!identity.principalId) throw new ApprovalError(400, 'REQUESTER_REQUIRED', 'An approval requester is required.');
  if (!input.summary.trim()) throw new ApprovalError(400, 'APPROVAL_SUMMARY_REQUIRED', 'An approval summary is required.');
  if (!input.action || typeof input.action !== 'object' || Array.isArray(input.action)) {
    throw new ApprovalError(400, 'APPROVAL_ACTION_REQUIRED', 'An approval action binding is required.');
  }
  const expiresInSeconds = input.expiresInSeconds ?? 24 * 60 * 60;
  if (!Number.isFinite(expiresInSeconds)) throw new ApprovalError(400, 'APPROVAL_EXPIRY_INVALID', 'Approval expiry must be finite.');

  const approvalId = id('apr');
  const createdAt = nowIso();
  const expiresAt = new Date(Date.parse(createdAt) + expiresInSeconds * 1000).toISOString();
  const correlationId = input.correlationId || id('trc');
  const requesterType = input.requesterType
    || (isAgentPrincipal(input.requestedBy, input.tenantId) ? 'agent' : 'user');
  const action = normalizedApprovalAction(input);
  const bindingHash = bindingHashForAction(action, identity.principalId);

  return transaction((db) => {
    if (input.requestType === 'page_publish') preparePageForApproval(input.tenantId, input.action, createdAt);
    db.prepare(`INSERT INTO approvals
      (id, tenant_id, request_type, status, risk_level, summary, action_json, diff_json, preview_json,
       requested_by, requester_type, binding_hash, created_at, updated_at, expires_at)
      VALUES (?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        approvalId,
        input.tenantId,
        input.requestType,
        input.riskLevel,
        input.summary.trim(),
        JSON.stringify(action),
        JSON.stringify(input.diff ?? null),
        JSON.stringify(input.preview ?? null),
        identity.principalId,
        requesterType,
        bindingHash,
        createdAt,
        createdAt,
        expiresAt,
      );
    appendAudit({
      tenantId: input.tenantId,
      principalId: identity.principalId,
      action: 'approval.request',
      resourceType: 'approval',
      resourceId: approvalId,
      correlationId,
      details: {
        request_type: input.requestType,
        risk_level: input.riskLevel,
        requester_type: requesterType,
        status: 'pending',
        expires_at: expiresAt,
        binding_hash: bindingHash,
        dual_control: isDualControlAction(action),
      },
    });
    const row = db.prepare('SELECT * FROM approvals WHERE tenant_id = ? AND id = ?')
      .get(input.tenantId, approvalId) as unknown as ApprovalRow;
    return serializeApproval(row);
  });
}

export function createDualControlApproval(input: Omit<CreateApprovalInput, 'dualControl'>): ApprovalRecord {
  return createApproval({ ...input, dualControl: true });
}

export function getApproval(tenantId: string, approvalId: string, correlationId?: string): ApprovalRecord | null {
  expirePendingApprovals(tenantId, correlationId || id('trc'), approvalId);
  const row = getDb().prepare('SELECT * FROM approvals WHERE tenant_id = ? AND id = ?')
    .get(tenantId, approvalId) as unknown as ApprovalRow | undefined;
  return row ? serializeApproval(row) : null;
}

export function listApprovals(
  tenantId: string,
  status?: ApprovalStatus | string,
  correlationId?: string,
  expiringWithinMinutes?: number,
): ApprovalRecord[] {
  expirePendingApprovals(tenantId, correlationId || id('trc'));
  if (status && !['pending', 'approved', 'rejected', 'expired', 'executed'].includes(status)) {
    throw new ApprovalError(400, 'APPROVAL_STATUS_INVALID', 'The requested approval status is invalid.');
  }
  if (expiringWithinMinutes !== undefined && (!Number.isFinite(expiringWithinMinutes) || expiringWithinMinutes < 0)) {
    throw new ApprovalError(400, 'APPROVAL_EXPIRY_FILTER_INVALID', 'The approval expiry filter must be a non-negative number.');
  }
  const now = nowIso();
  const expiresBefore = expiringWithinMinutes === undefined
    ? undefined
    : new Date(Date.parse(now) + expiringWithinMinutes * 60_000).toISOString();
  let rows: unknown[];
  if (status && expiresBefore) {
    rows = getDb().prepare(`SELECT * FROM approvals
      WHERE tenant_id = ? AND status = ? AND expires_at > ? AND expires_at <= ? ORDER BY created_at DESC`)
      .all(tenantId, status, now, expiresBefore);
  } else if (expiresBefore) {
    rows = getDb().prepare(`SELECT * FROM approvals
      WHERE tenant_id = ? AND expires_at > ? AND expires_at <= ? ORDER BY created_at DESC`)
      .all(tenantId, now, expiresBefore);
  } else if (status) {
    rows = getDb().prepare('SELECT * FROM approvals WHERE tenant_id = ? AND status = ? ORDER BY created_at DESC').all(tenantId, status);
  } else {
    rows = getDb().prepare('SELECT * FROM approvals WHERE tenant_id = ? ORDER BY created_at DESC').all(tenantId);
  }
  return (rows as unknown as ApprovalRow[]).map(serializeApproval);
}

export function renotifyExpiringApprovals(
  tenantId: string, correlationId?: string, visible?: (approval: ApprovalRecord) => boolean,
): ApprovalRecord[] {
  const effectiveCorrelationId = correlationId || id('trc');
  expirePendingApprovals(tenantId, effectiveCorrelationId);
  const notifiedAt = nowIso();
  const expiresBefore = new Date(Date.parse(notifiedAt) + 60 * 60_000).toISOString();
  return transaction((db) => {
    const candidates = db.prepare(`SELECT * FROM approvals
      WHERE tenant_id = ? AND status = 'pending' AND expires_at > ? AND expires_at <= ?
      ORDER BY expires_at ASC`).all(tenantId, notifiedAt, expiresBefore) as unknown as ApprovalRow[];
    const updated: ApprovalRecord[] = [];
    for (const candidate of candidates) {
      if (visible && !visible(serializeApproval(candidate))) continue;
      const changed = db.prepare(`UPDATE approvals
        SET renotify_count = renotify_count + 1, last_notified_at = ?, updated_at = ?
        WHERE tenant_id = ? AND id = ? AND status = 'pending' AND expires_at > ? AND expires_at <= ?`)
        .run(notifiedAt, notifiedAt, tenantId, candidate.id, notifiedAt, expiresBefore);
      if (Number(changed.changes) === 0) continue;
      const renotifyCount = candidate.renotify_count + 1;
      db.prepare(`INSERT INTO outbox (id, tenant_id, event_type, aggregate_id, payload_json, created_at)
        VALUES (?, ?, 'approval.renotified', ?, ?, ?)`)
        .run(id('evt'), tenantId, candidate.id, JSON.stringify({
          approval_id: candidate.id,
          expires_at: candidate.expires_at,
          renotify_count: renotifyCount,
          notified_at: notifiedAt,
        }), notifiedAt);
      appendAudit({
        tenantId,
        principalId: 'system',
        action: 'approval.renotify',
        resourceType: 'approval',
        resourceId: candidate.id,
        correlationId: effectiveCorrelationId,
        details: { expires_at: candidate.expires_at, renotify_count: renotifyCount, notified_at: notifiedAt },
      });
      const row = db.prepare('SELECT * FROM approvals WHERE tenant_id = ? AND id = ?')
        .get(tenantId, candidate.id) as unknown as ApprovalRow;
      updated.push(serializeApproval(row));
    }
    return updated;
  });
}

export function decideApproval(
  tenantId: string,
  approvalId: string,
  principal: Principal,
  decision: ApprovalDecision,
  reason: string,
  correlationId?: string,
  finalizer?: (approval: ApprovalRecord) => void,
): ApprovalRecord {
  const effectiveCorrelationId = correlationId || id('trc');
  expirePendingApprovals(tenantId, effectiveCorrelationId, approvalId);
  const row = getDb().prepare('SELECT * FROM approvals WHERE tenant_id = ? AND id = ?')
    .get(tenantId, approvalId) as unknown as ApprovalRow | undefined;
  if (!row) throw new ApprovalError(404, 'APPROVAL_NOT_FOUND', 'The approval request was not found.');
  if (!['approved', 'rejected'].includes(decision)) {
    auditDeniedDecision(tenantId, approvalId, principal.principalId, decision, 'APPROVAL_DECISION_INVALID', effectiveCorrelationId);
    throw new ApprovalError(400, 'APPROVAL_DECISION_INVALID', 'Decision must be approved or rejected.');
  }
  if (isAgentPrincipal(principal, tenantId)) {
    auditDeniedDecision(tenantId, approvalId, principal.principalId, decision, 'AGENT_APPROVAL_FORBIDDEN', effectiveCorrelationId);
    throw new ApprovalError(403, 'AGENT_APPROVAL_FORBIDDEN', 'Agents cannot decide approval requests.');
  }
  if (principal.principalId === row.requested_by) {
    auditDeniedDecision(tenantId, approvalId, principal.principalId, decision, 'SELF_APPROVAL_FORBIDDEN', effectiveCorrelationId);
    throw new ApprovalError(409, 'SELF_APPROVAL_FORBIDDEN', 'The requesting principal cannot approve or reject its own request.');
  }
  if (isDualControlAction(parseJson(row.action_json, {})) && !isDualControlAdmin(principal)) {
    auditDeniedDecision(tenantId, approvalId, principal.principalId, decision, 'DUAL_CONTROL_ADMIN_REQUIRED', effectiveCorrelationId);
    throw new ApprovalError(403, 'DUAL_CONTROL_ADMIN_REQUIRED', 'Dual-control approval requests require a distinct administrator.');
  }
  if (row.status !== 'pending') {
    const code = row.status === 'expired' ? 'APPROVAL_EXPIRED' : 'APPROVAL_NOT_PENDING';
    auditDeniedDecision(tenantId, approvalId, principal.principalId, decision, code, effectiveCorrelationId);
    throw new ApprovalError(409, code, row.status === 'expired'
      ? 'Expired approval requests cannot be decided.'
      : 'Only pending approval requests can be decided.');
  }

  assertWorkflowRoleApproval(serializeApproval(row),principal);

  const decidedAt = nowIso();
  return transaction((db) => {
    const changed = db.prepare(`UPDATE approvals
      SET status = ?, decided_by = ?, decision_reason = ?, decided_at = ?, updated_at = ?
      WHERE tenant_id = ? AND id = ? AND status = 'pending'`)
      .run(decision, principal.principalId, reason || '', decidedAt, decidedAt, tenantId, approvalId);
    if (Number(changed.changes) === 0) throw new ApprovalError(409, 'APPROVAL_NOT_PENDING', 'Only pending approval requests can be decided.');
    applyPageOutcome(row, decision, decidedAt);
    appendAudit({
      tenantId,
      principalId: principal.principalId,
      action: 'approval.decision',
      resourceType: 'approval',
      resourceId: approvalId,
      correlationId: effectiveCorrelationId,
      details: { decision, reason: reason || '', requested_by: row.requested_by },
    });
    const updated = db.prepare('SELECT * FROM approvals WHERE tenant_id = ? AND id = ?')
      .get(tenantId, approvalId) as unknown as ApprovalRow;
    const approval = serializeApproval(updated);
    finalizer?.(approval);
    return approval;
  });
}

function auditDeniedExecution(input: AuthorizeToolExecutionInput, code: string): void {
  appendAudit({
    tenantId: input.tenantId,
    principalId: input.principalId,
    action: 'approval.execution.denied',
    resourceType: 'approval',
    resourceId: input.approvalId,
    decision: 'deny',
    correlationId: input.correlationId || id('trc'),
    details: {
      code,
      tool_name: input.toolName,
      tool_version: input.toolVersion,
      arguments_hash: input.argumentsHash,
      target: input.target,
      session_id: input.sessionId,
    },
  });
}

export function authorizeToolExecution(input: AuthorizeToolExecutionInput): ApprovalRecord {
  const approval = getApproval(input.tenantId, input.approvalId, input.correlationId);
  if (!approval) throw new ApprovalError(404, 'APPROVAL_NOT_FOUND', 'The approval request was not found.');
  let code: string | undefined;
  if (!['tool_call', 'page_publish'].includes(approval.request_type)) code = 'APPROVAL_TYPE_MISMATCH';
  else if (approval.status === 'expired') code = 'APPROVAL_EXPIRED';
  else if (approval.status === 'executed') code = 'APPROVAL_ALREADY_EXECUTED';
  else if (approval.status !== 'approved') code = 'APPROVAL_NOT_APPROVED';
  const bindingHash = computeApprovalBindingHash({
    toolName: input.toolName,
    toolVersion: input.toolVersion,
    argumentsHash: input.argumentsHash,
    target: input.target,
    principalId: input.principalId,
    sessionId: input.sessionId,
  });
  if (!code && approval.binding_hash !== bindingHash) code = 'APPROVAL_BINDING_MISMATCH';
  if (code) {
    auditDeniedExecution(input, code);
    throw new ApprovalError(409, code, 'The approval is not valid for this tool execution.');
  }
  return approval;
}

export function markApprovalExecuted(
  tenantId: string,
  approvalId: string,
  principalId: string,
  correlationId?: string,
): ApprovalRecord {
  const effectiveCorrelationId = correlationId || id('trc');
  const approval = getApproval(tenantId, approvalId, effectiveCorrelationId);
  if (!approval) throw new ApprovalError(404, 'APPROVAL_NOT_FOUND', 'The approval request was not found.');
  if (!['tool_call', 'manual', 'page_publish'].includes(approval.request_type) || approval.requested_by !== principalId || approval.status !== 'approved') {
    const input = {
      tenantId,
      approvalId,
      principalId,
      toolName: String(approval.action.toolName ?? approval.action.tool_name ?? ''),
      toolVersion: String(approval.action.toolVersion ?? approval.action.tool_version ?? ''),
      argumentsHash: '',
      target: approval.action.target ?? approval.action.target_id ?? approval.action.pageId ?? approval.action.page_id ?? null,
      sessionId: null,
      correlationId,
    };
    const code = approval.status === 'executed' ? 'APPROVAL_ALREADY_EXECUTED' : 'APPROVAL_EXECUTION_STATE_INVALID';
    auditDeniedExecution(input, code);
    throw new ApprovalError(409, code, 'The approval cannot be marked as executed.');
  }
  const executedAt = nowIso();
  return transaction((db) => {
    const changed = db.prepare(`UPDATE approvals SET status = 'executed', executed_at = ?, updated_at = ?
      WHERE tenant_id = ? AND id = ? AND requested_by = ? AND status = 'approved'`)
      .run(executedAt, executedAt, tenantId, approvalId, principalId);
    if (Number(changed.changes) === 0) throw new ApprovalError(409, 'APPROVAL_EXECUTION_STATE_INVALID', 'The approval cannot be marked as executed.');
    appendAudit({
      tenantId,
      principalId,
      action: 'approval.execute',
      resourceType: 'approval',
      resourceId: approvalId,
      correlationId: effectiveCorrelationId,
      details: { previous_status: 'approved', status: 'executed' },
    });
    const row = db.prepare('SELECT * FROM approvals WHERE tenant_id = ? AND id = ?')
      .get(tenantId, approvalId) as unknown as ApprovalRow;
    return serializeApproval(row);
  });
}

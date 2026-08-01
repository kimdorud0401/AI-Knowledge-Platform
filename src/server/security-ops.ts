import { appendAudit, verifyAuditChain } from './audit.js';
import { getDb, transaction } from './db.js';
import { id, nowIso, sha256 } from './id.js';

type JsonRecord = Record<string, unknown>;
type CredentialResourceType = 'model' | 'connector';
type RiskLevel = 'R0' | 'R1' | 'R2' | 'R3' | 'R4' | 'R5';
type SimulationClassification = 'denied' | 'newly_approval_gated' | 'unchanged';

const riskRank: Record<RiskLevel, number> = {
  R0: 0,
  R1: 1,
  R2: 2,
  R3: 3,
  R4: 4,
  R5: 5,
};

function isRecord(value: unknown): value is JsonRecord {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function requiredString(value: unknown, field: string): string {
  const normalized = typeof value === 'string' ? value.trim() : '';
  if (!normalized) throw new SecurityOpsError('SECURITY_INPUT_INVALID', `${field} is required.`, 400);
  return normalized;
}

function optionalReason(value: unknown): string {
  const normalized = typeof value === 'string' ? value.trim() : '';
  return normalized || 'Security incident response';
}

function isRiskLevel(value: unknown): value is RiskLevel {
  return typeof value === 'string' && value in riskRank;
}

export class SecurityOpsError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status = 409,
    public readonly title = 'Security operation failed',
  ) {
    super(message);
    this.name = 'SecurityOpsError';
  }
}

export interface SecurityActionContext {
  tenantId: string;
  principalId: string;
  correlationId: string;
  reason?: string;
}

export interface RevokeCredentialInput extends SecurityActionContext {
  credentialRef?: string;
  credential_ref?: string;
  resourceType?: CredentialResourceType;
  resource_type?: CredentialResourceType;
  resourceId?: string;
  resource_id?: string;
}

export interface CredentialRevocation {
  credential_ref: string;
  status: 'revoked';
  resource_type: CredentialResourceType;
  resource_id: string;
  reason: string;
  revoked_by: string;
  revoked_at: string;
  already_revoked: boolean;
}

interface CredentialTarget {
  credential_ref: string | null;
  resource_type: CredentialResourceType;
  resource_id: string;
}

function credentialTargetByResource(
  tenantId: string,
  resourceType: CredentialResourceType,
  resourceId: string,
): CredentialTarget {
  const table = resourceType === 'model' ? 'model_registry' : 'connectors';
  const row = getDb().prepare(`SELECT id, credential_ref FROM ${table} WHERE tenant_id = ? AND id = ?`)
    .get(tenantId, resourceId) as { id: string; credential_ref: string | null } | undefined;
  if (!row) {
    throw new SecurityOpsError(
      'CREDENTIAL_TARGET_NOT_FOUND',
      `${resourceType === 'model' ? 'Model' : 'Connector'} credential target was not found.`,
      404,
    );
  }
  return { credential_ref: row.credential_ref, resource_type: resourceType, resource_id: row.id };
}

function credentialTargetByReference(tenantId: string, credentialRef: string): CredentialTarget | undefined {
  const model = getDb().prepare(`SELECT id, credential_ref FROM model_registry
    WHERE tenant_id = ? AND credential_ref = ? ORDER BY id LIMIT 1`)
    .get(tenantId, credentialRef) as { id: string; credential_ref: string } | undefined;
  if (model) return { credential_ref: model.credential_ref, resource_type: 'model', resource_id: model.id };
  const connector = getDb().prepare(`SELECT id, credential_ref FROM connectors
    WHERE tenant_id = ? AND credential_ref = ? ORDER BY id LIMIT 1`)
    .get(tenantId, credentialRef) as { id: string; credential_ref: string } | undefined;
  return connector
    ? { credential_ref: connector.credential_ref, resource_type: 'connector', resource_id: connector.id }
    : undefined;
}

/** Revokes a reference, never credential material, for every runtime use in the tenant. */
export function revokeCredential(input: RevokeCredentialInput): CredentialRevocation {
  const tenantId = requiredString(input.tenantId, 'tenantId');
  const principalId = requiredString(input.principalId, 'principalId');
  const correlationId = requiredString(input.correlationId, 'correlationId');
  const requestedRefValue = input.credentialRef ?? input.credential_ref;
  const requestedRef = typeof requestedRefValue === 'string' ? requestedRefValue.trim() : '';
  const resourceType = input.resourceType ?? input.resource_type;
  const resourceId = input.resourceId ?? input.resource_id;
  let target: CredentialTarget | undefined;
  if (resourceType || resourceId) {
    if (resourceType !== 'model' && resourceType !== 'connector') {
      throw new SecurityOpsError('CREDENTIAL_RESOURCE_TYPE_INVALID', 'resourceType must be model or connector.', 400);
    }
    target = credentialTargetByResource(tenantId, resourceType, requiredString(resourceId, 'resourceId'));
    if (requestedRef && target.credential_ref !== requestedRef) {
      throw new SecurityOpsError('CREDENTIAL_REFERENCE_MISMATCH', 'credentialRef does not match the target resource.', 409);
    }
  } else if (requestedRef) {
    target = credentialTargetByReference(tenantId, requestedRef);
    if (!target) {
      throw new SecurityOpsError('CREDENTIAL_TARGET_NOT_FOUND', 'Credential reference was not found for this tenant.', 404);
    }
  } else {
    throw new SecurityOpsError(
      'CREDENTIAL_TARGET_REQUIRED',
      'Provide resourceType and resourceId, or a credentialRef.',
      400,
    );
  }
  const credentialRef = target.credential_ref?.trim();
  if (!credentialRef) {
    throw new SecurityOpsError('CREDENTIAL_REFERENCE_MISSING', 'The target resource has no credential reference.', 409);
  }
  const reason = optionalReason(input.reason);
  const revokedAt = nowIso();
  let alreadyRevoked = false;
  transaction((db) => {
    const existing = db.prepare(`SELECT credential_ref FROM revoked_credentials
      WHERE tenant_id = ? AND credential_ref = ?`).get(tenantId, credentialRef);
    alreadyRevoked = Boolean(existing);
    if (!existing) {
      db.prepare(`INSERT INTO revoked_credentials
        (tenant_id, credential_ref, resource_type, resource_id, reason, revoked_by, revoked_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .run(tenantId, credentialRef, target.resource_type, target.resource_id, reason, principalId, revokedAt);
    }
    appendAudit({
      tenantId,
      principalId,
      action: 'security.credential.revoke',
      resourceType: 'credential',
      resourceId: sha256(credentialRef),
      correlationId,
      details: {
        resourceType: target.resource_type,
        resourceId: target.resource_id,
        credentialRefHash: sha256(credentialRef),
        reason,
        alreadyRevoked,
      },
      policyId: 'incident-response',
      policyVersion: '1.0.0',
    });
  });
  if (alreadyRevoked) {
    const existing = getDb().prepare(`SELECT resource_type, resource_id, reason, revoked_by, revoked_at
      FROM revoked_credentials WHERE tenant_id = ? AND credential_ref = ?`)
      .get(tenantId, credentialRef) as Omit<CredentialRevocation, 'credential_ref' | 'status' | 'already_revoked'>;
    return { credential_ref: credentialRef, status: 'revoked', ...existing, already_revoked: true };
  }
  return {
    credential_ref: credentialRef,
    status: 'revoked',
    resource_type: target.resource_type,
    resource_id: target.resource_id,
    reason,
    revoked_by: principalId,
    revoked_at: revokedAt,
    already_revoked: false,
  };
}

export function assertModelCredentialsUsable(tenantId: string, modelIds: string[]): void {
  const uniqueIds = [...new Set(modelIds.map(String).filter(Boolean))];
  if (!uniqueIds.length) return;
  const placeholders = uniqueIds.map(() => '?').join(', ');
  const revoked = getDb().prepare(`SELECT mr.id, mr.credential_ref
    FROM model_registry mr JOIN revoked_credentials rc
      ON rc.tenant_id = mr.tenant_id AND rc.credential_ref = mr.credential_ref
    WHERE mr.tenant_id = ? AND mr.id IN (${placeholders})
    ORDER BY mr.id LIMIT 1`).get(tenantId, ...uniqueIds) as { id: string; credential_ref: string } | undefined;
  if (revoked) {
    throw new SecurityOpsError(
      'CREDENTIAL_REVOKED',
      `The credential reference for model ${revoked.id} has been revoked.`,
      403,
      'Credential revoked',
    );
  }
}

export function assertConnectorRuntimeAllowed(tenantId: string, connectorId: string): void {
  const connector = getDb().prepare(`SELECT id, credential_ref, quarantined
    FROM connectors WHERE tenant_id = ? AND id = ?`).get(tenantId, connectorId) as {
      id: string;
      credential_ref: string | null;
      quarantined: number;
    } | undefined;
  if (!connector) throw new SecurityOpsError('CONNECTOR_NOT_FOUND', 'Connector instance not found.', 404);
  if (connector.quarantined === 1) {
    throw new SecurityOpsError(
      'CONNECTOR_QUARANTINED',
      'Connector instance is quarantined and cannot perform runtime operations.',
      409,
      'Connector quarantined',
    );
  }
  if (!connector.credential_ref) return;
  const revoked = getDb().prepare(`SELECT 1 FROM revoked_credentials
    WHERE tenant_id = ? AND credential_ref = ?`).get(tenantId, connector.credential_ref);
  if (revoked) {
    throw new SecurityOpsError(
      'CREDENTIAL_REVOKED',
      `The credential reference for connector ${connector.id} has been revoked.`,
      403,
      'Credential revoked',
    );
  }
}

export interface DisableAgentInput extends SecurityActionContext {
  agentId?: string;
  agent_id?: string;
}

export function disableAgent(input: DisableAgentInput): JsonRecord {
  const tenantId = requiredString(input.tenantId, 'tenantId');
  const agentId = requiredString(input.agentId ?? input.agent_id, 'agentId');
  const reason = optionalReason(input.reason);
  const disabledAt = nowIso();
  let alreadyDisabled = false;
  transaction((db) => {
    const agent = db.prepare(`SELECT enabled, status FROM agent_registry
      WHERE tenant_id = ? AND id = ?`).get(tenantId, agentId) as { enabled: number; status: string } | undefined;
    if (!agent) throw new SecurityOpsError('AGENT_NOT_FOUND', 'Agent was not found.', 404);
    alreadyDisabled = agent.enabled === 0 || agent.status === 'disabled';
    db.prepare(`UPDATE agent_registry SET enabled = 0, status = 'disabled', updated_at = ?
      WHERE tenant_id = ? AND id = ?`).run(disabledAt, tenantId, agentId);
    appendAudit({
      tenantId,
      principalId: requiredString(input.principalId, 'principalId'),
      action: 'security.agent.disable',
      resourceType: 'agent',
      resourceId: agentId,
      correlationId: requiredString(input.correlationId, 'correlationId'),
      details: { reason, alreadyDisabled },
      policyId: 'incident-response',
      policyVersion: '1.0.0',
    });
  });
  return { agent_id: agentId, enabled: false, status: 'disabled', reason, disabled_at: disabledAt, already_disabled: alreadyDisabled };
}

/** Unregistered human principals remain valid MCP clients. */
export function assertAgentMcpEnabled(tenantId: string, agentId: string): void {
  const agent = getDb().prepare(`SELECT enabled, status FROM agent_registry
    WHERE tenant_id = ? AND id = ?`).get(tenantId, agentId) as { enabled: number; status: string } | undefined;
  if (agent && (agent.enabled === 0 || agent.status === 'disabled')) {
    throw new SecurityOpsError('AGENT_DISABLED', 'This agent has been disabled.', 403, 'Agent disabled');
  }
}

export interface CancelSessionInput extends SecurityActionContext {
  sessionId?: string;
  session_id?: string;
}

export function cancelSession(input: CancelSessionInput): JsonRecord {
  const tenantId = requiredString(input.tenantId, 'tenantId');
  const sessionId = requiredString(input.sessionId ?? input.session_id, 'sessionId');
  const cancelledAt = nowIso();
  const reason = optionalReason(input.reason);
  let alreadyCancelled = false;
  let cancelledTasks = 0;
  let cancelledCalls = 0;
  transaction((db) => {
    const session = db.prepare(`SELECT status FROM sessions WHERE tenant_id = ? AND id = ?`)
      .get(tenantId, sessionId) as { status: string } | undefined;
    if (!session) throw new SecurityOpsError('SESSION_NOT_FOUND', 'Session was not found.', 404);
    alreadyCancelled = session.status === 'cancelled';
    db.prepare(`UPDATE sessions SET status = 'cancelled', cancelled_at = ?, cancelled_by = ?
      WHERE tenant_id = ? AND id = ?`)
      .run(cancelledAt, input.principalId, tenantId, sessionId);
    cancelledTasks = Number(db.prepare(`UPDATE tasks SET status = 'cancelled', updated_at = ?
      WHERE tenant_id = ? AND session_id = ? AND status IN ('queued', 'running')`)
      .run(cancelledAt, tenantId, sessionId).changes);
    cancelledCalls = Number(db.prepare(`UPDATE tool_calls SET status = 'cancelled', updated_at = ?
      WHERE tenant_id = ? AND session_id = ? AND status = 'running'`)
      .run(cancelledAt, tenantId, sessionId).changes);
    appendAudit({
      tenantId,
      principalId: requiredString(input.principalId, 'principalId'),
      action: 'security.session.cancel',
      resourceType: 'session',
      resourceId: sessionId,
      correlationId: requiredString(input.correlationId, 'correlationId'),
      details: { reason, alreadyCancelled, cancelledTasks, cancelledCalls },
      policyId: 'incident-response',
      policyVersion: '1.0.0',
    });
  });
  return {
    session_id: sessionId,
    status: 'cancelled',
    reason,
    cancelled_at: cancelledAt,
    already_cancelled: alreadyCancelled,
    cancelled_tasks: cancelledTasks,
    cancelled_tool_calls: cancelledCalls,
  };
}

export interface QuarantineConnectorInput extends SecurityActionContext {
  connectorId?: string;
  connector_id?: string;
}

export function quarantineConnector(input: QuarantineConnectorInput): JsonRecord {
  const tenantId = requiredString(input.tenantId, 'tenantId');
  const connectorId = requiredString(input.connectorId ?? input.connector_id, 'connectorId');
  const reason = optionalReason(input.reason);
  const quarantinedAt = nowIso();
  let alreadyQuarantined = false;
  transaction((db) => {
    const connector = db.prepare(`SELECT quarantined FROM connectors WHERE tenant_id = ? AND id = ?`)
      .get(tenantId, connectorId) as { quarantined: number } | undefined;
    if (!connector) throw new SecurityOpsError('CONNECTOR_NOT_FOUND', 'Connector instance was not found.', 404);
    alreadyQuarantined = connector.quarantined === 1;
    db.prepare(`UPDATE connectors SET quarantined = 1, quarantine_reason = ?, quarantined_at = ?, updated_at = ?
      WHERE tenant_id = ? AND id = ?`)
      .run(reason, quarantinedAt, quarantinedAt, tenantId, connectorId);
    appendAudit({
      tenantId,
      principalId: requiredString(input.principalId, 'principalId'),
      action: 'security.connector.quarantine',
      resourceType: 'connector',
      resourceId: connectorId,
      correlationId: requiredString(input.correlationId, 'correlationId'),
      details: { reason, alreadyQuarantined },
      policyId: 'incident-response',
      policyVersion: '1.0.0',
    });
  });
  return {
    connector_id: connectorId,
    status: 'quarantined',
    quarantined: true,
    reason,
    quarantined_at: quarantinedAt,
    already_quarantined: alreadyQuarantined,
  };
}

interface PreservedAuditEntry {
  seq: number;
  id: string;
  tenant_id: string;
  principal_id: string;
  action: string;
  resource_type: string | null;
  resource_id: string | null;
  decision: string;
  policy_id: string;
  policy_version: string;
  correlation_id: string;
  details_json: string;
  previous_hash: string;
  entry_hash: string;
  created_at: string;
}

export interface PreserveIncidentEvidenceInput extends SecurityActionContext {
  incidentId?: string;
  incident_id?: string;
  auditIds?: string[];
  audit_ids?: string[];
}

export interface IncidentEvidenceBundle {
  id: string;
  bundle_id: string;
  incident_id: string;
  reason: string;
  audit_ids: string[];
  previous_hash: string;
  bundle_hash: string;
  created_by: string;
  created_at: string;
}

interface IncidentBundleRow {
  bundle_seq?: number;
  id: string;
  tenant_id: string;
  incident_id: string;
  reason: string;
  audit_ids_json: string;
  audit_entries_json: string;
  previous_hash: string;
  bundle_hash: string;
  created_by: string;
  created_at: string;
}

function canonicalAuditEntryHash(entry: PreservedAuditEntry): string {
  return sha256(JSON.stringify({
    auditId: entry.id,
    tenantId: entry.tenant_id,
    principalId: entry.principal_id,
    action: entry.action,
    resourceType: entry.resource_type,
    resourceId: entry.resource_id,
    decision: entry.decision,
    correlationId: entry.correlation_id,
    details: entry.details_json,
    previousHash: entry.previous_hash,
    createdAt: entry.created_at,
  }));
}

function canonicalBundleHash(row: Omit<IncidentBundleRow, 'bundle_hash' | 'bundle_seq'>): string {
  return sha256(JSON.stringify({
    bundleId: row.id,
    tenantId: row.tenant_id,
    incidentId: row.incident_id,
    reason: row.reason,
    auditIds: row.audit_ids_json,
    auditEntries: row.audit_entries_json,
    previousHash: row.previous_hash,
    createdBy: row.created_by,
    createdAt: row.created_at,
  }));
}

function preservedAuditEntries(tenantId: string, auditIds: string[]): PreservedAuditEntry[] {
  const uniqueIds = [...new Set(auditIds.map(String).map((value) => value.trim()).filter(Boolean))];
  if (!uniqueIds.length) {
    throw new SecurityOpsError('AUDIT_EVIDENCE_REQUIRED', 'At least one audit ID is required.', 400);
  }
  const placeholders = uniqueIds.map(() => '?').join(', ');
  const rows = getDb().prepare(`SELECT seq, id, tenant_id, principal_id, action, resource_type, resource_id,
      decision, policy_id, policy_version, correlation_id, details_json, previous_hash, entry_hash, created_at
    FROM audit_log WHERE tenant_id = ? AND id IN (${placeholders}) ORDER BY seq`)
    .all(tenantId, ...uniqueIds) as unknown as PreservedAuditEntry[];
  if (rows.length !== uniqueIds.length) {
    const found = new Set(rows.map((row) => row.id));
    const missing = uniqueIds.filter((auditId) => !found.has(auditId));
    throw new SecurityOpsError('AUDIT_EVIDENCE_NOT_FOUND', `Audit evidence was not found: ${missing.join(', ')}`, 404);
  }
  return rows;
}

export function preserveIncidentEvidence(input: PreserveIncidentEvidenceInput): IncidentEvidenceBundle {
  const tenantId = requiredString(input.tenantId, 'tenantId');
  const incidentId = requiredString(input.incidentId ?? input.incident_id, 'incidentId');
  const principalId = requiredString(input.principalId, 'principalId');
  const correlationId = requiredString(input.correlationId, 'correlationId');
  const chain = verifyAuditChain(tenantId);
  if (!chain.valid) {
    throw new SecurityOpsError('AUDIT_CHAIN_INVALID', 'Audit evidence cannot be preserved because its chain is invalid.', 409);
  }
  const entries = preservedAuditEntries(tenantId, input.auditIds ?? input.audit_ids ?? []);
  const auditIds = entries.map((entry) => entry.id);
  const auditIdsJson = JSON.stringify(auditIds);
  const auditEntriesJson = JSON.stringify(entries);
  const bundleId = id('irb');
  const createdAt = nowIso();
  const reason = optionalReason(input.reason);
  let previousHash = 'GENESIS';
  let bundleHash = '';
  transaction((db) => {
    const previous = db.prepare(`SELECT bundle_hash FROM incident_evidence_bundles
      WHERE tenant_id = ? ORDER BY rowid DESC LIMIT 1`).get(tenantId) as { bundle_hash: string } | undefined;
    previousHash = previous?.bundle_hash || 'GENESIS';
    const hashInput: Omit<IncidentBundleRow, 'bundle_hash' | 'bundle_seq'> = {
      id: bundleId,
      tenant_id: tenantId,
      incident_id: incidentId,
      reason,
      audit_ids_json: auditIdsJson,
      audit_entries_json: auditEntriesJson,
      previous_hash: previousHash,
      created_by: principalId,
      created_at: createdAt,
    };
    bundleHash = canonicalBundleHash(hashInput);
    db.prepare(`INSERT INTO incident_evidence_bundles
      (id, tenant_id, incident_id, reason, audit_ids_json, audit_entries_json, previous_hash, bundle_hash, created_by, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(bundleId, tenantId, incidentId, reason, auditIdsJson, auditEntriesJson, previousHash, bundleHash, principalId, createdAt);
    appendAudit({
      tenantId,
      principalId,
      action: 'security.evidence.preserve',
      resourceType: 'incident_bundle',
      resourceId: bundleId,
      correlationId,
      details: { incidentId, auditIds, auditEntryHashes: entries.map((entry) => entry.entry_hash), bundleHash, reason },
      policyId: 'incident-response',
      policyVersion: '1.0.0',
    });
  });
  return {
    id: bundleId,
    bundle_id: bundleId,
    incident_id: incidentId,
    reason,
    audit_ids: auditIds,
    previous_hash: previousHash,
    bundle_hash: bundleHash,
    created_by: principalId,
    created_at: createdAt,
  };
}

export interface IncidentEvidenceChainResult {
  valid: boolean;
  checked: number;
  audit_entries_checked: number;
  broken_at?: string;
}

export function verifyIncidentEvidenceChain(tenantId: string): IncidentEvidenceChainResult {
  const rows = getDb().prepare(`SELECT rowid AS bundle_seq, * FROM incident_evidence_bundles
    WHERE tenant_id = ? ORDER BY rowid`).all(tenantId) as unknown as IncidentBundleRow[];
  let previousHash = 'GENESIS';
  let auditEntriesChecked = 0;
  for (const [index, row] of rows.entries()) {
    if (row.previous_hash !== previousHash) {
      return { valid: false, checked: index, audit_entries_checked: auditEntriesChecked, broken_at: row.id };
    }
    let entries: PreservedAuditEntry[];
    let auditIds: string[];
    try {
      entries = JSON.parse(row.audit_entries_json) as PreservedAuditEntry[];
      auditIds = JSON.parse(row.audit_ids_json) as string[];
    } catch {
      return { valid: false, checked: index, audit_entries_checked: auditEntriesChecked, broken_at: row.id };
    }
    if (!Array.isArray(entries) || !Array.isArray(auditIds)
      || !entries.every((entry) => isRecord(entry) && typeof entry.id === 'string')
      || JSON.stringify(entries.map((entry) => entry.id)) !== JSON.stringify(auditIds)) {
      return { valid: false, checked: index, audit_entries_checked: auditEntriesChecked, broken_at: row.id };
    }
    for (const entry of entries) {
      if (!entry || entry.tenant_id !== tenantId || canonicalAuditEntryHash(entry) !== entry.entry_hash) {
        return { valid: false, checked: index, audit_entries_checked: auditEntriesChecked, broken_at: row.id };
      }
      auditEntriesChecked += 1;
    }
    const expected = canonicalBundleHash({
      id: row.id,
      tenant_id: row.tenant_id,
      incident_id: row.incident_id,
      reason: row.reason,
      audit_ids_json: row.audit_ids_json,
      audit_entries_json: row.audit_entries_json,
      previous_hash: row.previous_hash,
      created_by: row.created_by,
      created_at: row.created_at,
    });
    if (expected !== row.bundle_hash) {
      return { valid: false, checked: index, audit_entries_checked: auditEntriesChecked, broken_at: row.id };
    }
    previousHash = row.bundle_hash;
  }
  return { valid: true, checked: rows.length, audit_entries_checked: auditEntriesChecked };
}

interface VisibilityChange {
  profile: string;
  tool_name: string;
  visible: boolean;
}

function normalizeRiskOverrides(value: unknown): Map<string, RiskLevel> {
  const normalized = new Map<string, RiskLevel>();
  if (Array.isArray(value)) {
    for (const candidate of value) {
      if (!isRecord(candidate)) continue;
      const toolName = String(candidate.tool_name ?? candidate.tool ?? '').trim();
      const risk = candidate.risk_level ?? candidate.risk;
      if (toolName && isRiskLevel(risk)) normalized.set(toolName, risk);
    }
    return normalized;
  }
  if (!isRecord(value)) return normalized;
  for (const [toolName, risk] of Object.entries(value)) {
    if (toolName && isRiskLevel(risk)) normalized.set(toolName, risk);
  }
  return normalized;
}

function visibilityChange(value: unknown): VisibilityChange | undefined {
  if (!isRecord(value)) return undefined;
  const profile = String(value.profile ?? value.agent_profile ?? '').trim();
  const toolName = String(value.tool_name ?? value.tool ?? '').trim();
  if (!profile || !toolName || typeof value.visible !== 'boolean') return undefined;
  return { profile, tool_name: toolName, visible: value.visible };
}

function normalizeVisibilityChanges(value: unknown): Map<string, boolean> {
  const normalized = new Map<string, boolean>();
  const add = (change: VisibilityChange) => normalized.set(`${change.profile}\u0000${change.tool_name}`, change.visible);
  if (Array.isArray(value)) {
    for (const candidate of value) {
      const change = visibilityChange(candidate);
      if (change) add(change);
    }
    return normalized;
  }
  const direct = visibilityChange(value);
  if (direct) {
    add(direct);
    return normalized;
  }
  if (!isRecord(value)) return normalized;
  for (const [outerKey, nested] of Object.entries(value)) {
    if (typeof nested === 'boolean') {
      const separator = outerKey.indexOf(':');
      if (separator > 0 && separator < outerKey.length - 1) {
        add({ profile: outerKey.slice(0, separator), tool_name: outerKey.slice(separator + 1), visible: nested });
      }
      continue;
    }
    if (!isRecord(nested)) continue;
    const nestedDirect = visibilityChange(nested);
    if (nestedDirect) {
      add(nestedDirect);
      continue;
    }
    for (const [innerKey, visible] of Object.entries(nested)) {
      if (typeof visible !== 'boolean') continue;
      // Tool names contain a dot in the catalog; profiles generally do not.
      const outerIsTool = outerKey.includes('.') && !innerKey.includes('.');
      add(outerIsTool
        ? { profile: innerKey, tool_name: outerKey, visible }
        : { profile: outerKey, tool_name: innerKey, visible });
    }
  }
  return normalized;
}

function simulationProposal(input: SimulateToolPolicyInput): JsonRecord {
  let candidate: unknown = input.proposal ?? input.proposedPolicy ?? input.proposed_policy;
  if (candidate === undefined) candidate = input;
  if (!isRecord(candidate)) {
    throw new SecurityOpsError('POLICY_SIMULATION_INVALID', 'The proposed policy must be an object.', 400);
  }
  if (isRecord(candidate.proposed_policy)) candidate = candidate.proposed_policy;
  if (!isRecord(candidate)) {
    throw new SecurityOpsError('POLICY_SIMULATION_INVALID', 'The proposed policy must be an object.', 400);
  }
  return candidate;
}

function profileRiskLimit(profile: string): number {
  if (profile === 'platform-admin') return 5;
  if (profile === 'workflow-operator') return 4;
  if (['knowledge-orchestrator', 'knowledge-curator', 'codex-developer'].includes(profile)) return 3;
  return 2;
}

interface ToolCallHistoryRow {
  id: string;
  tool_name: string;
  principal_id: string;
  session_id: string | null;
  policy_decision: string;
  profile: string | null;
  risk_level: string | null;
  created_at: string;
}

export interface SimulateToolPolicyInput {
  tenantId: string;
  principalId: string;
  correlationId: string;
  proposal?: unknown;
  proposedPolicy?: unknown;
  proposed_policy?: unknown;
  risk_level_overrides?: unknown;
  risk_overrides?: unknown;
  profile_visibility_changes?: unknown;
  limit?: number;
}

export interface ToolPolicySimulationItem {
  call_id: string;
  tool_name: string;
  profile: string;
  prior_risk_level: RiskLevel;
  simulated_risk_level: RiskLevel;
  previous_decision: string;
  simulated_decision: 'allow' | 'approval_required' | 'deny';
  classification: SimulationClassification;
  created_at: string;
}

export interface ToolPolicySimulationResult {
  total: number;
  denied: ToolPolicySimulationItem[];
  newly_approval_gated: ToolPolicySimulationItem[];
  unchanged: ToolPolicySimulationItem[];
  counts: Record<SimulationClassification, number>;
  proposal_hash: string;
  applied: false;
}

/** Replays proposed visibility/risk changes without persisting the proposal. */
export function simulateToolPolicy(input: SimulateToolPolicyInput): ToolPolicySimulationResult {
  const tenantId = requiredString(input.tenantId, 'tenantId');
  const principalId = requiredString(input.principalId, 'principalId');
  const correlationId = requiredString(input.correlationId, 'correlationId');
  const proposal = simulationProposal(input);
  const riskOverrides = normalizeRiskOverrides(proposal.risk_level_overrides ?? proposal.risk_overrides);
  const visibilityChanges = normalizeVisibilityChanges(proposal.profile_visibility_changes);
  if (!riskOverrides.size && !visibilityChanges.size) {
    throw new SecurityOpsError(
      'POLICY_SIMULATION_INVALID',
      'Provide risk_level_overrides, risk_overrides, or profile_visibility_changes.',
      400,
    );
  }
  const requestedLimit = Number(input.limit ?? proposal.limit ?? 1_000);
  const limit = Number.isSafeInteger(requestedLimit) && requestedLimit > 0 ? Math.min(requestedLimit, 10_000) : 1_000;
  const rows = getDb().prepare(`SELECT tc.id, tc.tool_name, tc.principal_id, tc.session_id, tc.policy_decision,
      COALESCE(NULLIF(tc.profile, ''), NULLIF(s.profile, ''), NULLIF(ar.profile, ''), 'knowledge-reader') AS profile,
      tc.risk_level, tc.created_at
    FROM tool_calls tc
    LEFT JOIN sessions s ON s.tenant_id = tc.tenant_id AND s.id = tc.session_id
    LEFT JOIN agent_registry ar ON ar.tenant_id = tc.tenant_id AND ar.id = tc.principal_id
    WHERE tc.tenant_id = ? ORDER BY tc.created_at, tc.id LIMIT ?`)
    .all(tenantId, limit) as unknown as ToolCallHistoryRow[];
  const result: ToolPolicySimulationResult = {
    total: rows.length,
    denied: [],
    newly_approval_gated: [],
    unchanged: [],
    counts: { denied: 0, newly_approval_gated: 0, unchanged: 0 },
    proposal_hash: '',
    applied: false,
  };
  for (const row of rows) {
    const profile = row.profile || 'knowledge-reader';
    const priorRisk: RiskLevel = isRiskLevel(row.risk_level)
      ? row.risk_level
      : row.policy_decision === 'approval_required' ? 'R3' : 'R0';
    const override = riskOverrides.get(row.tool_name);
    const simulatedRisk = override || priorRisk;
    const explicitVisibility = visibilityChanges.get(`${profile}\u0000${row.tool_name}`);
    const denied = explicitVisibility === false
      || (explicitVisibility !== true && override !== undefined && riskRank[simulatedRisk] > profileRiskLimit(profile));
    const newlyApprovalGated = !denied
      && riskRank[simulatedRisk] >= riskRank.R3
      && row.policy_decision !== 'approval_required';
    const classification: SimulationClassification = denied
      ? 'denied'
      : newlyApprovalGated ? 'newly_approval_gated' : 'unchanged';
    const item: ToolPolicySimulationItem = {
      call_id: row.id,
      tool_name: row.tool_name,
      profile,
      prior_risk_level: priorRisk,
      simulated_risk_level: simulatedRisk,
      previous_decision: row.policy_decision,
      simulated_decision: denied ? 'deny' : riskRank[simulatedRisk] >= riskRank.R3 ? 'approval_required' : 'allow',
      classification,
      created_at: row.created_at,
    };
    result[classification].push(item);
    result.counts[classification] += 1;
  }
  const normalizedProposal = {
    risk_level_overrides: Object.fromEntries([...riskOverrides.entries()].sort(([left], [right]) => left.localeCompare(right))),
    profile_visibility_changes: [...visibilityChanges.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, visible]) => {
        const [profile, toolName] = key.split('\u0000');
        return { profile, tool_name: toolName, visible };
      }),
  };
  result.proposal_hash = sha256(JSON.stringify(normalizedProposal));
  appendAudit({
    tenantId,
    principalId,
    action: 'policy.simulate',
    resourceType: 'policy',
    resourceId: result.proposal_hash,
    correlationId,
    details: { proposalHash: result.proposal_hash, total: result.total, counts: result.counts },
    policyId: 'tool-policy-simulation',
    policyVersion: '1.0.0',
  });
  return result;
}

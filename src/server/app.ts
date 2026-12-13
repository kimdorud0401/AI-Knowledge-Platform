import { indexProviderFragments } from './providers.js';
import {entityIdentityKind} from '../shared/entity-identity.js';
import { ModelSettingsError, getModelSettings } from './model-settings.js';
import { registerModelSettingsRoutes } from './routes/model-settings.js';
import { ProviderError } from './providers.js';
import { registerKnowledgeManagement } from './routes/knowledge-management.js';
import { registerDocumentPackRoutes } from './document-packs.js';
import { registerPortalAuth } from './portal-auth.js';
import { context, featureFlagScope, problem, type RequestContext } from './http/context.js';
import { registerMcpRoutes } from './routes/mcp.js';
import { registerAgentConnectionRoutes, registerAgentPublicRoutes } from './routes/agent-auth.js';
import { registerAgentDelegationRoutes } from './routes/agent-delegation.js';
import { registerWorkflowControlRoutes } from './routes/workflow-controls.js';
import { ontologyImportApprovalVisible } from './ontology-import-access.js';
import { registerKnowledgeChangeRoutes } from './routes/knowledge-changes.js';
import { registerTaskRoutes } from './routes/tasks.js';
import { registerReviewQueueRoutes } from './routes/review-queue.js';
import { registerResearchRoutes } from './routes/research.js';
import { ResearchError } from './research.js';
import { registerBundledPackRoutes } from './routes/bundled-packs.js';
import { BundledPackReviewError } from './bundled-pack-review.js';
import { ReviewQueueError } from './review-queue.js';
import { TaskRuntimeError } from './task-control.js';
import { assertWorkflowOrigin, registerWorkflowCatalogRoutes } from './routes/workflow-catalog.js';
import { workflowRoleApprovalVisible, canDecideWorkflowRoleApproval } from './workflow-roles.js';
import { SourceProvenanceError } from './source-provenance.js';
import { KnowledgeChangeError } from './knowledge-changes.js';
import { FactVerificationError } from './fact-verifier.js';
import {FactVerifierSettingsError} from './fact-verifier-settings.js';
import { StructuredKnowledgeError } from './structured-knowledge.js';
import { AgentAuthError, assertAgentHttpAccess, assertAgentActive } from './agent-auth.js';
import fs from 'node:fs';
import path from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import multer from 'multer';
import {createUpload, UploadError} from './uploads.js';
import JSZip from 'jszip';
import { config } from './config.js';
import { TenantCryptoError } from './crypto.js';
import { getDb, databaseSizeBytes } from './db.js';
import { principalFromRequest, AuthorizationService, indistinguishableNotFound } from './authz.js';
import { authenticate, AuthenticationError } from './authn.js';
import { getLocalUserIdentity } from './local-auth.js';
import { appendAudit, verifyAuditChain, writeAuditExport } from './audit.js';
import {
  deleteDocumentCascade, ingestDocument, reprocessDocuments, retryIngestJob, IngestError, type ReprocessScope,
} from './ingest.js';
import { listStatements } from './knowledge.js';
import { ONTOLOGY_AUTO_RELATION_EXTRACTOR_VERSION } from './ontology-relations.js';
import { getEntityTimeline } from './timeline.js';
import {
  activeOntologyPackForCollection, assertOntologyRelation, createOntologyPack, finalizeOntologyApproval,
  getOntologyPack, listOntologyExtensions, listOntologyPacks, OntologyError, proposeOntologyExtension,
  proposeOntologyRollback, updateOntologyPack,
} from './ontology.js';
import { ContextPackError, buildContextPackAsync, compactContextPack, getContextPack, validateContextPack } from './context-pack.js';
import { compareDocumentVersions, DocumentComparisonError, readDocumentVersion } from './document-comparison.js';
import { verifiedSourceVersionReadable } from './source-lineage.js';
import { KnowledgeSelectionError } from './knowledge-selection.js';
import { listDocumentPage } from './document-list.js';
import { createBackup, listBackups, verifyStoredArtifacts } from './backup.js';
import { canUseAgentProfile, getToolCatalog, readResource, ToolError } from './mcp.js';
import { adapterRegistry, resolveTenantAdapter } from './adapters.js';
import { getOcrReadiness } from './ocr-provider.js';
import {getMalwareReadiness} from './malware-scan.js';
import {
  exportKnowledgePackage, finalizePackageImportApproval, importKnowledgePackage, previewKnowledgePackageImport, assertPackageReadAccess,
  listKnowledgePackages, PackageError, readKnowledgePackage,
} from './packages.js';
import { listPackageAccess, packageIdentityOptions, remapPackageAccess } from './package-access.js';
import {
  ApprovalError, createDualControlApproval, decideApproval, getApproval, listApprovals, markApprovalExecuted,
  renotifyExpiringApprovals, type ApprovalRecord,
} from './approvals.js';
import { QuotaError, quotaService, resolveActiveModelId } from './quota.js';
import {
  WorkflowError, createWorkflowDefinition, createWorkflowHandoff, createWorkflowPlan, executeDeployment, getWorkflowDefinition,
  getWorkflowHandoff, getWorkflowRun, resumeDeployment, resumeWorkflowRun, simulateWorkflow, startWorkflowRun,
  verifyWorkflowRun,
} from './workflows.js';
import { SecretBrokerError, sanitizeToolCallResult } from './secrets.js';
import {
  ConnectorError, listConnectorInstances, registerConnectorInstance, syncConnectorInstance, testConnectorInstance,
} from './connectors.js';
import {
  createFeedback, feedbackVisible, FeedbackError, listFeedback, updateFeedbackStatus, type FeedbackRecord, type FeedbackTargetMetadata,
  type FeedbackTargetType,
} from './feedback.js';
import { registerSubscriptionRoutes } from './routes/subscriptions.js';
import { id, nowIso, sha256 } from './id.js';
import {
  AdminError, approveDatasetVersion, approvePromptVersion, attachDatasetCandidates, createPromptVersion,
  finalizeAdministrationApproval, getActiveDataset, getActivePrompt, listDatasetCandidates,
  listDatasetVersions, listPromptVersions, registerDatasetVersion,
} from './admin.js';
import {
  isEnabled, MCP_SYSTEM_HEALTH_FLAG, SEARCH_DIAGNOSTICS_FLAG,
} from './flags.js';
import {
  createTenant, decryptTenantSecret, encryptedSecretMetadata, encryptTenantSecret, EnterpriseError,
  getActiveLegalHold, getTenant, listTenants, putLegalHold,
  recordLegalHoldBlock,
  rotateTenantKey, softDeleteTenant, updateTenant,
} from './enterprise.js';
import {
  calibrateJudge, checkExperimentGuardrails, createExperiment, EvalOpsError, getExperimentResults,
  listEvaluationSamples, recordExperimentExposures, recordOnlineEvalSample, registerJudge,
  startExperiment, stopExperiment, submitEvaluationVerdict,
} from './evalops.js';
import {
  assertModelCredentialsUsable, cancelSession, disableAgent, preserveIncidentEvidence,
  quarantineConnector, revokeCredential, SecurityOpsError, simulateToolPolicy,
} from './security-ops.js';
import {
  ensureSbomAttestation, generateSbom, registerToolSchemaAttestations, toolDefinitionContentSha256,
  verifySupplyChain,
} from './supplychain.js';
import type { AnswerResponse, EffectiveScope, Principal, SecurityLabel } from '../shared/types.js';
import { entityReadableForReview, entityVisible, evidenceVisible, materializedPageVisible, statementVisible } from './knowledge-visibility.js';

type JsonRecord = Record<string, unknown>;

function resourceVisible(scope: EffectiveScope, row: JsonRecord): boolean {
  if (row.aliases_json !== undefined) return entityVisible(scope, row);
  const documentId = row.document_id
    ? String(row.document_id)
    : row.source_type !== undefined && row.id
      ? String(row.id)
      : String(row.type || '').toLocaleLowerCase() === 'document' && row.external_id
        ? String(row.external_id)
        : undefined;
  return AuthorizationService.canRead(scope, {
    tenantId: String(row.tenant_id), collectionId: row.collection_id ? String(row.collection_id) : null,
    projectId: row.project_id ? String(row.project_id) : null, securityLabel: String(row.security_label || 'internal'),
    status: row.status ? String(row.status) : undefined,
    resourceId: documentId, resourceType: documentId ? 'document' : undefined,
  });
}

function visibleJobs(scope: EffectiveScope, principal?: Principal): JsonRecord[] {
  if (principal && hasAdminRole(principal)) return getDb().prepare('SELECT * FROM jobs WHERE tenant_id = ? ORDER BY created_at DESC LIMIT 100').all(scope.tenantId) as JsonRecord[];
  // Check the target before pagination; failed checkpoints may contain private input.
  return (getDb().prepare(`SELECT j.* FROM jobs j JOIN documents d ON d.id = j.resource_id AND d.tenant_id = j.tenant_id
    WHERE j.tenant_id = ? ORDER BY j.created_at DESC`).all(scope.tenantId) as JsonRecord[])
    .filter((job) => {
      const doc = getDb().prepare('SELECT * FROM documents WHERE id = ? AND tenant_id = ?').get(String(job.resource_id), scope.tenantId) as JsonRecord;
      return resourceVisible(scope, doc);
    }).slice(0, 100).map(({ checkpoint_json, error, ...job }) => job);
}

function ontologyPackCollectionVisible(scope: EffectiveScope, pack: JsonRecord | undefined): boolean {
  return Boolean(pack && (!pack.collection_id || AuthorizationService.canRead(scope, {
    tenantId: scope.tenantId, collectionId: String(pack.collection_id), securityLabel: scope.pushdown.securityLabelMax,
  })));
}

function hasCuratorRole(principal: Principal): boolean {
  return principal.roles.some((role) => ['knowledge-curator', 'knowledge-admin', 'admin', 'platform-admin'].includes(role));
}

function hasAdminRole(principal: Principal): boolean {
  return principal.roles.some((role) => ['knowledge-admin', 'admin', 'platform-admin'].includes(role));
}

async function syncOntologyRelations(
  tenantId: string,
  packageId?: string,
): Promise<JsonRecord> {
  const pack = packageId ? getOntologyPack(tenantId, packageId) : undefined;
  return syncOntologyRelationsForCollection(tenantId,
    typeof pack?.collection_id === 'string' ? pack.collection_id : undefined);
}

async function syncOntologyRelationsForCollection(
  tenantId: string,
  collectionId?: string,
): Promise<JsonRecord> {
  const result = await reprocessDocuments({
    tenantId,
    scope: 'ontology',
    version: ONTOLOGY_AUTO_RELATION_EXTRACTOR_VERSION,
    collectionId,
  });
  const { resourceIds: _resourceIds, ...summary } = result;
  return { status: 'completed', ...summary };
}

function resolveFeedbackTarget(
  scope: EffectiveScope,
  targetType: FeedbackTargetType,
  targetId: string,
): FeedbackTargetMetadata | undefined {
  const db = getDb();
  if (targetType === 'answer') {
    const answer = db.prepare(`SELECT correlation_id FROM audit_log
      WHERE tenant_id = ? AND principal_id = ? AND action = 'ask' AND correlation_id = ? LIMIT 1`)
      .get(scope.tenantId, scope.principalId, targetId);
    return answer ? { securityLabel: scope.pushdown.securityLabelMax } : undefined;
  }
  if (targetType === 'evidence') {
    const row = db.prepare(`SELECT e.*, d.collection_id, d.project_id, d.status,
        d.id AS document_id
      FROM evidence e JOIN documents d ON d.id = e.document_id
      WHERE e.tenant_id = ? AND e.id = ?`)
      .get(scope.tenantId, targetId) as JsonRecord | undefined;
    return row && evidenceVisible(scope, targetId)
      ? { securityLabel: String(row.security_label) as SecurityLabel }
      : undefined;
  }
  if (targetType === 'entity') {
    const row = db.prepare('SELECT * FROM entities WHERE tenant_id = ? AND id = ?')
      .get(scope.tenantId, targetId) as JsonRecord | undefined;
    return row && resourceVisible(scope, row)
      ? { securityLabel: String(row.security_label) as SecurityLabel, subjectId: targetId }
      : undefined;
  }
  const relation = db.prepare('SELECT * FROM relations WHERE tenant_id = ? AND id = ?')
    .get(scope.tenantId, targetId) as JsonRecord | undefined;
  if (!relation || !AuthorizationService.canRead(scope, {
    tenantId: String(relation.tenant_id),
    securityLabel: String(relation.security_label),
  })) return undefined;
  const entityIds = [String(relation.source_id), String(relation.target_id)];
  const entities = db.prepare(`SELECT * FROM entities WHERE tenant_id = ? AND id IN (?, ?)`)
    .all(scope.tenantId, ...entityIds) as JsonRecord[];
  if (entities.length !== entityIds.length || entities.some((entity) => !resourceVisible(scope, entity))) return undefined;
  return {
    securityLabel: String(relation.security_label) as SecurityLabel,
    subjectId: String(relation.source_id),
  };
}

function storedJson(value: unknown, fallback: unknown): unknown {
  try { return JSON.parse(String(value)) as unknown; } catch { return fallback; }
}

function stringList(value: unknown): string[] {
  if (Array.isArray(value)) return [...new Set(value.map((item) => String(item).trim()).filter(Boolean))];
  if (typeof value === 'string') return [...new Set(value.split(',').map((item) => item.trim()).filter(Boolean))];
  return [];
}

function usageUnits(...values: unknown[]): { characters: number; tokens: number; bytes: number } {
  const text = values.map((value) => typeof value === 'string' ? value : JSON.stringify(value ?? '')).join('');
  return { characters: text.length, tokens: Math.ceil(text.length / 4), bytes: Buffer.byteLength(text, 'utf8') };
}

function normalizedDocumentIds(value: unknown): string[] {
  if (!Array.isArray(value)) {
    throw new EnterpriseError(400, 'DOCUMENT_IDS_REQUIRED', 'document_ids must be a non-empty array of document ids.');
  }
  const values = value.map((item) => typeof item === 'string' ? item.trim() : '');
  if (values.some((item) => !item)) {
    throw new EnterpriseError(400, 'DOCUMENT_IDS_INVALID', 'document_ids must contain only non-empty strings.');
  }
  const unique = [...new Set(values)].sort();
  if (unique.length === 0) throw new EnterpriseError(400, 'DOCUMENT_IDS_REQUIRED', 'At least one document id is required.');
  if (unique.length > 1_000) throw new EnterpriseError(400, 'DOCUMENT_IDS_LIMIT_EXCEEDED', 'At most 1000 documents may be deleted at once.');
  return unique;
}

function bulkDeleteArgumentsHash(documentIds: string[]): string {
  return sha256(JSON.stringify({ document_ids: [...documentIds].sort() }));
}

function requireActiveDocuments(tenantId: string, documentIds: string[]): JsonRecord[] {
  const placeholders = documentIds.map(() => '?').join(',');
  const rows = getDb().prepare(`SELECT * FROM documents WHERE tenant_id = ? AND status <> 'deleted'
    AND id IN (${placeholders})`).all(tenantId, ...documentIds) as JsonRecord[];
  if (rows.length !== documentIds.length) {
    throw new EnterpriseError(404, 'DOCUMENT_NOT_FOUND', 'One or more documents are unavailable or already deleted.');
  }
  return rows;
}

function storedCredentialReference(tenantId: string, requested: unknown): string | undefined {
  const normalized = typeof requested === 'string' ? requested.trim() : '';
  if (!normalized) return undefined;
  for (const table of ['model_registry', 'connectors'] as const) {
    const rows = getDb().prepare(`SELECT credential_ref FROM ${table}
      WHERE tenant_id = ? AND credential_ref IS NOT NULL`).all(tenantId) as Array<{ credential_ref: string }>;
    const match = rows.find((row) => decryptTenantSecret(tenantId, row.credential_ref) === normalized);
    if (match) return match.credential_ref;
  }
  return normalized;
}

function finalizeEnterpriseApproval(
  tenantId: string,
  approval: ApprovalRecord,
  approverId: string,
  correlationId: string,
): JsonRecord | null {
  const kind = String(approval.action.kind || '');
  if (!['bulk_document_delete', 'tenant_delete'].includes(kind)) return null;
  if (approval.tenant_id !== tenantId || approval.action.dual_control !== true) {
    throw new EnterpriseError(409, 'DUAL_CONTROL_BINDING_MISMATCH', 'The approval is not bound to this destructive operation.');
  }
  if (approval.status === 'rejected' || approval.status === 'expired') {
    return { kind, status: approval.status, approval_id: approval.id };
  }
  if (approval.status !== 'approved') {
    throw new EnterpriseError(409, 'APPROVAL_NOT_APPROVED', 'The destructive operation is blocked until approval is granted.');
  }

  let result: JsonRecord;
  if (kind === 'bulk_document_delete') {
    const documentIds = normalizedDocumentIds(approval.action.document_ids);
    if (String(approval.action.argumentsHash || approval.action.arguments_hash || '') !== bulkDeleteArgumentsHash(documentIds)
      || Number(approval.action.threshold) !== config.bulkDeleteDualControlThreshold
      || documentIds.length <= config.bulkDeleteDualControlThreshold) {
      throw new EnterpriseError(409, 'BULK_DELETE_APPROVAL_BINDING_MISMATCH', 'The document set no longer matches the approved operation.');
    }
    requireActiveDocuments(tenantId, documentIds);
    for (const documentId of documentIds) {
      const hold = getActiveLegalHold(tenantId, 'document', documentId);
      if (!hold) continue;
      recordLegalHoldBlock({
        tenantId,
        targetType: 'document',
        targetId: documentId,
        holdId: hold.id,
        principalId: approverId,
        correlationId,
        operation: 'bulk_document_delete',
      });
      throw new EnterpriseError(409, 'LEGAL_HOLD_ACTIVE', 'A document in the approved set has an active legal hold.', 'Legal hold active');
    }
    const deleted = documentIds.map((documentId) => deleteDocumentCascade({
      tenantId,
      documentId,
      principalId: approverId,
      correlationId,
      reason: 'manual',
    }));
    appendAudit({
      tenantId,
      principalId: approverId,
      action: 'document.bulk_delete',
      resourceType: 'document_set',
      resourceId: approval.id,
      correlationId,
      details: {
        approval_id: approval.id,
        initiated_by: approval.requested_by,
        approved_by: approverId,
        dual_control: true,
        threshold: config.bulkDeleteDualControlThreshold,
        document_ids: documentIds,
      },
    });
    result = { kind, status: 'deleted', total: deleted.length, document_ids: documentIds, results: deleted };
  } else {
    const targetTenantId = String(approval.action.target_tenant_id || approval.action.target || '');
    if (targetTenantId !== tenantId
      || String(approval.action.argumentsHash || approval.action.arguments_hash || '') !== sha256(JSON.stringify({ tenant_id: targetTenantId }))) {
      throw new EnterpriseError(409, 'TENANT_DELETE_APPROVAL_BINDING_MISMATCH', 'The tenant no longer matches the approved delete operation.');
    }
    result = { kind, status: 'deleted', tenant: softDeleteTenant({
      tenantId,
      principalId: approverId,
      correlationId,
      approvalId: approval.id,
    }) };
  }
  const executed = markApprovalExecuted(tenantId, approval.id, approval.requested_by, correlationId);
  return { ...result, approval_id: approval.id, approval_status: executed.status };
}

interface AskPipelineInput {
  scope: EffectiveScope;
  principal: Principal;
  question: string;
  resolvedQuestion: string;
  locale?: string;
  collectionId?: string;
  ontologyPackageId?: string;
  sessionId?: string;
  auditDetails?: JsonRecord;
}

/** Shared ask execution keeps exports on the same quota, ACL, evidence, and audit path as interactive answers. */
async function executeAskPipeline(input: AskPipelineInput, beforeAnswer?: () => void): Promise<AnswerResponse> {
  const llmModelId = resolveActiveModelId(input.scope.tenantId, 'llm');
  const embeddingModelId = resolveActiveModelId(input.scope.tenantId, 'embedding');
  const rerankerModelId = resolveActiveModelId(input.scope.tenantId, 'reranker');
  const modelIds = [llmModelId, embeddingModelId, rerankerModelId]
    .filter((modelId): modelId is string => Boolean(modelId));
  assertModelCredentialsUsable(input.scope.tenantId, modelIds);
  for (const modelId of modelIds) quotaService.enforceBudgets({ tenantId: input.scope.tenantId, modelId });
  quotaService.checkAndIncrement({
    tenantId: input.scope.tenantId,
    principalId: input.scope.principalId,
    tool: 'knowledge.ask',
    modelIds,
  });
  beforeAnswer?.();
  const answer = await resolveTenantAdapter('model', input.scope).answer(input.resolvedQuestion, input.scope, {
    locale: input.locale || input.principal.locale,
    collectionId: input.collectionId,
    ontologyPackageId: input.ontologyPackageId,
  });
  appendAudit({
    tenantId: input.scope.tenantId,
    principalId: input.scope.principalId,
    action: 'ask',
    resourceType: 'query',
    correlationId: answer.correlationId,
    details: {
      queryHash: sha256(input.question),
      answerStatus: answer.answerStatus,
      evidenceCount: answer.evidence.length,
      stages: answer.stages,
      sessionId: input.sessionId || null,
      ...(input.auditDetails || {}),
    },
  });
  const usage = usageUnits(input.resolvedQuestion, answer);
  if (llmModelId) quotaService.recordUsage({ tenantId: input.scope.tenantId, principalId: input.scope.principalId, tool: 'knowledge.ask', operationType: 'model', modelId: llmModelId, calls: 1, characters: usage.characters, tokens: usage.tokens, bytes: usage.bytes });
  if (embeddingModelId) quotaService.recordUsage({ tenantId: input.scope.tenantId, principalId: input.scope.principalId, tool: 'knowledge.ask', operationType: 'embedding', modelId: embeddingModelId, calls: 1, characters: usage.characters, tokens: usage.tokens, bytes: usage.bytes });
  if (rerankerModelId) quotaService.recordUsage({ tenantId: input.scope.tenantId, principalId: input.scope.principalId, tool: 'knowledge.ask', operationType: 'rerank', modelId: rerankerModelId, calls: 1, characters: usage.characters, tokens: usage.tokens, bytes: usage.bytes });
  return answer;
}

function answerCitationNumbers(answer: AnswerResponse): Map<string, number> {
  return new Map(answer.evidence.map((evidence, index) => [evidence.evidenceId, index + 1]));
}

function answerAsMarkdown(question: string, answer: AnswerResponse): string {
  const citationNumbers = answerCitationNumbers(answer);
  const lines = ['# Answer', '', `**Question:** ${question}`, '', answer.summary, ''];
  for (const sentence of answer.sentences) {
    const citations = sentence.evidenceIds
      .map((evidenceId) => citationNumbers.get(evidenceId))
      .filter((value): value is number => value !== undefined)
      .map((value) => `[${value}]`)
      .join('');
    lines.push(`- ${sentence.text}${citations ? ` ${citations}` : ''}`);
  }
  if (answer.evidence.length) {
    lines.push('', '## Citations', '');
    answer.evidence.forEach((evidence, index) => {
      lines.push(`${index + 1}. **${evidence.documentTitle}** — ${evidence.location} (${evidence.resourceUri})`);
      lines.push(`   > ${evidence.quote.replace(/\s+/g, ' ').trim()}`);
    });
  }
  return `${lines.join('\n').trim()}\n`;
}

function escapeXml(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

async function answerAsDocx(question: string, answer: AnswerResponse): Promise<Buffer> {
  const citationNumbers = answerCitationNumbers(answer);
  const paragraphs = [
    'Answer',
    `Question: ${question}`,
    answer.summary,
    ...answer.sentences.map((sentence) => {
      const citations = sentence.evidenceIds
        .map((evidenceId) => citationNumbers.get(evidenceId))
        .filter((value): value is number => value !== undefined)
        .map((value) => `[${value}]`)
        .join('');
      return `${sentence.text}${citations ? ` ${citations}` : ''}`;
    }),
    ...(answer.evidence.length ? [
      'Citations',
      ...answer.evidence.map((evidence, index) => `${index + 1}. ${evidence.documentTitle} — ${evidence.location} — ${evidence.resourceUri}`),
    ] : []),
  ];
  const body = paragraphs
    .map((paragraph) => `<w:p><w:r><w:t xml:space="preserve">${escapeXml(paragraph)}</w:t></w:r></w:p>`)
    .join('');
  const zip = new JSZip();
  zip.file('[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`);
  zip.folder('_rels')?.file('.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`);
  zip.folder('word')?.file('document.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}<w:sectPr/></w:body></w:document>`);
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

export function createApp() {
  const app = express();
  const inFlightWrites = new Set<string>();
  const upload = createUpload();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use((req, res, next) => {
    if (!config.httpsRedirect || req.secure) { next(); return; }
    const host = req.get('host') || '';
    if (!/^[A-Za-z0-9.:[\]-]+$/u.test(host)) {
      res.status(400).type('application/problem+json').json(problem(
        400, 'HOST_HEADER_INVALID', 'Invalid host header', 'The request host cannot be used for HTTPS redirection.',
      ));
      return;
    }
    res.redirect(308, `https://${host}${req.originalUrl}`);
  });
  app.use(express.json({ limit: config.maxUploadBytes }));
  app.get('/healthz', (_req, res) => res.json({ status: 'healthy', version: '1.1.0', checked_at: nowIso() }));
  registerPortalAuth(app);
  registerAgentPublicRoutes(app);
  const publicWebDist = path.join(config.rootDir, 'dist', 'web');
  if (fs.existsSync(publicWebDist)) {
    app.use(express.static(publicWebDist));
    app.get('/', (_req, res) => res.sendFile(path.join(publicWebDist, 'index.html')));
  }
  app.use(async (req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    try {
      const principal = await authenticate(req);
      assertAgentHttpAccess(principal, req.method, req.path);
      if (config.authMode === 'local' && (req.path.startsWith('/api/') || req.path === '/mcp')
        && !['/api/v1/me'].includes(req.path)) {
        const identity = getLocalUserIdentity(principal.principalId);
        if (identity?.must_change_password) {
          res.status(403).json({ code: 'PASSWORD_CHANGE_REQUIRED', detail: '계속 사용하려면 먼저 비밀번호를 변경하세요.' });
          return;
        }
      }
      res.locals.context = { principal, scope: AuthorizationService.resolveScope(principal), correlationId: req.header('x-correlation-id') || id('trc') } satisfies RequestContext;
      res.setHeader('x-correlation-id', context(res).correlationId);
      next();
    } catch (error) { next(error); }
  });
  app.use((req, res, next) => {
    const { scope } = context(res);
    if (req.body && (req.path === '/mcp'
      || /^\/api\/v1\/workflows\/[^/]+\/(?:execute|resume)$/u.test(req.path)
      || req.path === '/api/v1/deployments'
      || /^\/api\/v1\/deployments\/[^/]+\/resume$/u.test(req.path))) {
      req.body = sanitizeToolCallResult(scope.tenantId, req.body);
    }
    const json = res.json.bind(res);
    res.json = ((body: unknown) => json(sanitizeToolCallResult(scope.tenantId, body))) as Response['json'];
    next();
  });
  registerAgentConnectionRoutes(app);
  registerAgentDelegationRoutes(app);
  registerWorkflowControlRoutes(app);
  registerWorkflowCatalogRoutes(app);
  registerKnowledgeChangeRoutes(app, syncOntologyRelations);
  registerTaskRoutes(app);
  registerReviewQueueRoutes(app);
  registerResearchRoutes(app);
  registerBundledPackRoutes(app);
  registerSubscriptionRoutes(app);
  registerModelSettingsRoutes(app);
  // Check the current pack access even when the retry replays a cached response.
  app.post('/api/v1/ontology/extensions', (req, res, next) => {
    if (typeof req.body?.approval_id === 'string' && Object.keys(req.body).length === 1) {
      const { scope, principal, correlationId } = context(res);
      const approval = getApproval(scope.tenantId, req.body.approval_id, correlationId);
      if (approval && !ontologyImportApprovalVisible(approval, scope, principal))
        throw new ApprovalError(404, 'APPROVAL_NOT_FOUND', '승인 요청을 찾을 수 없습니다.');
    }
    next();
  });
  app.use((req, res, next) => {
    const protectedPaths = new Set([
      'POST /api/v1/sessions',
      'POST /api/v1/context-packs',
      'POST /api/v1/backups',
      'POST /api/v1/packages/export',
      'POST /api/v1/packages/import',
      'POST /api/v1/integrity/verify',
      'POST /api/v1/collections',
      'POST /api/v1/models',
      'POST /api/v1/agents',
      'POST /api/v1/connectors',
      'POST /api/v1/entities/merge',
      'POST /api/v1/ontology/extensions',
      'POST /api/v1/ontology/rollback',
      'POST /api/v1/wiki-categories',
      'PUT /api/v1/quotas',
      'PUT /api/v1/budgets',
    ]);
    const routeKey = `${req.method} ${req.path}`;
    if (!protectedPaths.has(routeKey)
      // Multipart document imports are intrinsically retry-safe: indexed evidence identifies an existing draft.
      && !(['POST', 'PATCH'].includes(req.method) && /^\/api\/v1\/(?:page-management|relation-management)(?:\/|$)/u.test(req.path)
        && !['/api/v1/page-management/import-markdown', '/api/v1/page-management/import-documents'].includes(req.path))
      && !(['PATCH', 'DELETE'].includes(req.method) && /^\/api\/v1\/wiki-categories\/[^/]+$/u.test(req.path))
      && !/^PATCH \/api\/v1\/models\/[^/]+$/.test(routeKey)
      && !/^POST \/api\/v1\/jobs\/[^/]+\/retry$/.test(routeKey)
      && !/^POST \/api\/v1\/connectors\/[^/]+\/sync$/.test(routeKey)
      && !/^PATCH \/api\/v1\/packages\/access\/[^/]+$/.test(routeKey)) { next(); return; }
    const key = req.header('idempotency-key');
    const { scope, correlationId } = context(res);
    if (!key || key.length < 8 || key.length > 160) {
      res.status(400).json(problem(400, 'IDEMPOTENCY_KEY_REQUIRED', 'Idempotency key required', '상태 변경 요청에는 8~160자의 Idempotency-Key가 필요합니다.', correlationId));
      return;
    }
    const requestHash = sha256(`${req.method}:${req.path}:${JSON.stringify(req.body || {})}`);
    const existing = getDb().prepare('SELECT request_hash, response_json FROM idempotency_keys WHERE tenant_id = ? AND principal_id = ? AND key = ?')
      .get(scope.tenantId, scope.principalId, key) as { request_hash: string; response_json: string } | undefined;
    if (existing) {
      if (existing.request_hash !== requestHash) {
        res.status(409).json(problem(409, 'IDEMPOTENCY_KEY_CONFLICT', 'Idempotency key conflict', '같은 Idempotency-Key를 다른 요청에 재사용할 수 없습니다.', correlationId));
        return;
      }
      const replay = JSON.parse(existing.response_json) as { status: number; body: unknown };
      if (routeKey === 'POST /api/v1/ontology/extensions' && replay.status < 300) {
        if (!hasCuratorRole(context(res).principal)) throw new OntologyError(403, 'CURATOR_REQUIRED', 'Curator role required.');
        const packageId = (replay.body as { extension?: { package_id?: string } }).extension?.package_id;
        if (packageId && !ontologyPackCollectionVisible(scope, getOntologyPack(scope.tenantId, packageId))) {
          throw new OntologyError(404, 'ONTOLOGY_PACK_NOT_FOUND', 'The ontology pack was not found.');
        }
      }
      if (routeKey === 'POST /api/v1/packages/export' && replay.status < 300) {
        try {
          const {principal} = context(res);
          if (!hasAdminRole(principal)) throw new PackageError(403, 'ADMIN_REQUIRED', 'Package export requires an administrator.');
          assertPackageReadAccess(scope, ((replay.body as JsonRecord).package as {sections: Record<string, unknown>}).sections);
        } catch (error) {next(error); return;}
      }
      res.setHeader('idempotency-replayed', 'true');
      res.status(replay.status).json(replay.body);
      return;
    }
    const pendingKey = JSON.stringify([scope.tenantId, scope.principalId, key]);
    if (inFlightWrites.has(pendingKey)) {
      res.status(409).json(problem(409, 'REQUEST_IN_PROGRESS', 'Request in progress', '같은 요청이 처리 중입니다. 완료 후 같은 키로 다시 확인하세요.', correlationId)); return;
    }
    inFlightWrites.add(pendingKey);
    res.once('finish', () => inFlightWrites.delete(pendingKey));
    const originalJson = res.json.bind(res);
    res.json = ((body: unknown) => {
      if (res.statusCode < 500) {
        getDb().prepare(`INSERT OR IGNORE INTO idempotency_keys
          (tenant_id, principal_id, key, request_hash, response_json, created_at) VALUES (?, ?, ?, ?, ?, ?)`)
          .run(scope.tenantId, scope.principalId, key, requestHash, JSON.stringify({ status: res.statusCode, body }), nowIso());
      }
      inFlightWrites.delete(pendingKey);
      return originalJson(body);
    }) as Response['json'];
    next();
  });

  app.get('/api/v1/health', async (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const { scope, principal } = context(res);
    if (!hasAdminRole(principal)) {
      res.json({ status: 'healthy', version: '1.1.0', protocol: 'MCP 2025-11-25', mode: config.offline ? 'offline' : 'connected', checked_at: nowIso() });
      return;
    }
    const db = getDb();
    const counts = db.prepare(`SELECT
      (SELECT count(*) FROM documents WHERE tenant_id = ?) documents,
      (SELECT count(*) FROM fragments WHERE tenant_id = ?) fragments,
      (SELECT count(*) FROM entities WHERE tenant_id = ?) entities,
      (SELECT count(*) FROM jobs WHERE tenant_id = ? AND status = 'failed') failed_jobs`).get(scope.tenantId, scope.tenantId, scope.tenantId, scope.tenantId);
    const auditChain = verifyAuditChain(scope.tenantId), models = getModelSettings(principal, scope).components;
    const malware = await getMalwareReadiness();
    const status = !auditChain.valid || (process.env.NODE_ENV === 'production' || config.malware.adapter !== 'disabled') && !malware.available || models.some(model => model.readiness === 'unavailable' || model.index?.pending || model.index?.truncated) ? 'degraded'
      : models.some(model => model.readiness === 'configured') ? 'unknown' : 'healthy';
    res.json({ status, version: '1.1.0', protocol: 'MCP 2025-11-25', mode: config.offline ? 'offline' : 'connected', database_bytes: databaseSizeBytes(), counts,
      audit_chain: auditChain, models, malware, ocr: await getOcrReadiness(), checked_at: nowIso(),
      upload_limits: {file_bytes: config.maxUploadBytes, batch_bytes: config.maxUploadBatchBytes, concurrent_requests: config.maxConcurrentUploads},
      recovery: {status: 'not_verified', message: '복구 목표는 이 노드의 백업 주기와 별도 복원 시험 결과로 확인하세요.'} });
  });

  app.get('/api/v1/me', (_req, res) => {
    const { principal, scope } = context(res);
    const account = config.authMode === 'local' ? getLocalUserIdentity(principal.principalId) : null;
    res.json({ principal, scope, mode: config.authMode, ...(account ? { account } : {}) });
  });

  app.post('/api/v1/tenants', (req, res, next) => {
    try {
      const { principal, scope, correlationId } = context(res);
      if (!hasAdminRole(principal)) {
        res.status(403).type('application/problem+json').json(problem(
          403, 'ADMIN_REQUIRED', 'Administrator role required', 'Tenant creation requires an administrator.', correlationId,
        ));
        return;
      }
      const tenant = createTenant({
        tenantId: req.body.id ?? req.body.tenant_id,
        name: req.body.name,
        settings: req.body.settings,
        encryptionKeyReference: req.body.encryption_key_reference ?? req.body.encryption_key_ref,
        retention: req.body.retention_defaults ?? req.body.retention,
        quotaProfile: req.body.quota_profile,
        featureFlags: req.body.feature_flags,
        principalId: scope.principalId,
        correlationId,
      });
      res.status(201).json(tenant);
    } catch (error) { next(error); }
  });

  app.get('/api/v1/tenants', (_req, res) => {
    const { principal, correlationId } = context(res);
    if (!hasAdminRole(principal)) {
      res.status(403).type('application/problem+json').json(problem(
        403, 'ADMIN_REQUIRED', 'Administrator role required', 'Tenant inspection requires an administrator.', correlationId,
      ));
      return;
    }
    const tenants = listTenants();
    res.json({ total: tenants.length, tenants });
  });

  app.get('/api/v1/tenants/:id', (req, res) => {
    const { principal, correlationId } = context(res);
    if (!hasAdminRole(principal)) {
      res.status(403).type('application/problem+json').json(problem(
        403, 'ADMIN_REQUIRED', 'Administrator role required', 'Tenant inspection requires an administrator.', correlationId,
      ));
      return;
    }
    const tenant = getTenant(req.params.id);
    if (!tenant) {
      res.status(404).type('application/problem+json').json(problem(
        404, 'TENANT_NOT_FOUND', 'Tenant not found', 'The tenant was not found.', correlationId,
      ));
      return;
    }
    res.json(tenant);
  });

  app.patch('/api/v1/tenants/:id', (req, res, next) => {
    try {
      const { principal, scope, correlationId } = context(res);
      if (!hasAdminRole(principal)) {
        res.status(403).type('application/problem+json').json(problem(
          403, 'ADMIN_REQUIRED', 'Administrator role required', 'Tenant changes require an administrator.', correlationId,
        ));
        return;
      }
      res.json(updateTenant({ tenantId: req.params.id, patch: req.body as JsonRecord,
        principalId: scope.principalId, correlationId }));
    } catch (error) { next(error); }
  });

  app.post('/api/v1/tenants/:id/rotate-key', (req, res, next) => {
    try {
      const { principal, scope, correlationId } = context(res);
      if (!hasAdminRole(principal)) {
        res.status(403).type('application/problem+json').json(problem(
          403, 'ADMIN_REQUIRED', 'Administrator role required', 'Tenant key rotation requires an administrator.', correlationId,
        ));
        return;
      }
      res.json(rotateTenantKey({
        tenantId: req.params.id,
        newKeyReference: req.body.new_key_reference ?? req.body.encryption_key_reference,
        newKeyVersion: req.body.new_key_version ?? req.body.key_version,
        principalId: scope.principalId,
        correlationId,
      }));
    } catch (error) { next(error); }
  });

  app.delete('/api/v1/tenants/:id', (req, res, next) => {
    try {
      const { principal, scope, correlationId } = context(res);
      if (!hasAdminRole(principal)) {
        res.status(403).type('application/problem+json').json(problem(
          403, 'ADMIN_REQUIRED', 'Administrator role required', 'Tenant deletion requires an administrator.', correlationId,
        ));
        return;
      }
      const tenant = getTenant(req.params.id);
      if (!tenant) throw new EnterpriseError(404, 'TENANT_NOT_FOUND', 'The tenant was not found.');
      if (String(tenant.status) === 'deleted') throw new EnterpriseError(409, 'TENANT_DELETED', 'The tenant is already deleted.');
      const argumentsHash = sha256(JSON.stringify({ tenant_id: req.params.id }));
      const approval = createDualControlApproval({
        tenantId: req.params.id,
        requestedBy: principal,
        requestType: 'manual',
        riskLevel: 'R3',
        summary: `Delete tenant ${req.params.id}.`,
        action: {
          kind: 'tenant_delete', target_tenant_id: req.params.id, toolName: 'tenants.delete',
          toolVersion: '1.0.0', argumentsHash, target: req.params.id, sessionId: null,
        },
        diff: { tenant_id: req.params.id, status: { from: 'active', to: 'deleted' } },
        preview: { tenant_id: req.params.id, deletion: 'soft', dual_control: true },
        correlationId,
      });
      appendAudit({ tenantId: req.params.id, principalId: scope.principalId, action: 'tenant.delete.request',
        resourceType: 'tenant', resourceId: req.params.id, correlationId,
        details: { approval_id: approval.id, dual_control: true } });
      res.status(202).json({ status: 'approval_required', approval_id: approval.id, approval });
    } catch (error) { next(error); }
  });

  app.put('/api/v1/legal-holds', (req, res, next) => {
    try {
      const { principal, scope, correlationId } = context(res);
      if (!hasAdminRole(principal)) {
        res.status(403).type('application/problem+json').json(problem(
          403, 'ADMIN_REQUIRED', 'Administrator role required', 'Legal hold changes require an administrator.', correlationId,
        ));
        return;
      }
      const hold = putLegalHold({ tenantId: scope.tenantId, body: req.body as JsonRecord,
        principalId: scope.principalId, correlationId });
      res.status(hold.active && hold.created_at === hold.updated_at ? 201 : 200).json(hold);
    } catch (error) { next(error); }
  });

  app.post('/api/v1/packages/export', (req, res, next) => {
    try {
      const { principal, scope, correlationId } = context(res);
      if (!hasAdminRole(principal)) {
        res.status(403).type('application/problem+json').json(problem(
          403, 'ADMIN_REQUIRED', 'Administrator role required', 'Knowledge package export requires an administrator.', correlationId,
        ));
        return;
      }
      const scopeValue = req.body.scope;
      const scopeRecord = scopeValue && typeof scopeValue === 'object' && !Array.isArray(scopeValue)
        ? scopeValue as JsonRecord : {};
      const scopeType = String(req.body.scope_type ?? (typeof scopeValue === 'string' ? scopeValue : scopeRecord.type) ?? 'tenant');
      const collectionId = req.body.collection_id ?? scopeRecord.collection_id ?? scopeRecord.id;
      const exported = exportKnowledgePackage({
        tenantId: scope.tenantId,
        principalId: scope.principalId,
        accessScope: scope,
        correlationId,
        scopeType: scopeType as 'tenant' | 'collection',
        collectionId: collectionId == null ? undefined : String(collectionId),
      });
      res.status(201).json(exported);
    } catch (error) { next(error); }
  });

  app.get('/api/v1/packages', (_req, res) => {
    const { principal, scope, correlationId } = context(res);
    if (!hasAdminRole(principal)) {
      res.status(403).type('application/problem+json').json(problem(
        403, 'ADMIN_REQUIRED', 'Administrator role required', 'Knowledge package inspection requires an administrator.', correlationId,
      ));
      return;
    }
    const packages = listKnowledgePackages(scope.tenantId);
    res.json({ total: packages.length, packages });
  });

  app.post('/api/v1/packages/import', (req, res, next) => {
    try {
      const { principal, scope, correlationId } = context(res);
      if (!hasAdminRole(principal)) {
        res.status(403).type('application/problem+json').json(problem(
          403, 'ADMIN_REQUIRED', 'Administrator role required', 'Knowledge package import requires an administrator.', correlationId,
        ));
        return;
      }
      const storedPackageId = req.body.package_id ?? req.body.packageId;
      const packagePayload = req.body.package ?? req.body.bundle
        ?? (req.body.manifest && req.body.sections ? { manifest: req.body.manifest, sections: req.body.sections } : undefined)
        ?? (storedPackageId ? readKnowledgePackage(scope.tenantId, String(storedPackageId)) : undefined);
      const imported = importKnowledgePackage({
        tenantId: scope.tenantId,
        principal,
        correlationId,
        package: packagePayload,
        mergeStrategy: req.body.merge_strategy ?? req.body.mergeStrategy,
        identityMappings: req.body.identity_mappings,
      });
      res.status(imported.status === 'approval_required' ? 202 : 201).json(imported);
    } catch (error) { next(error); }
  });

  app.post('/api/v1/packages/import/preview', (req, res, next) => {
    try {
      const {principal, scope} = context(res);
      res.json(previewKnowledgePackageImport({tenantId: scope.tenantId, principal, package: req.body.package,
        mergeStrategy: req.body.merge_strategy, identityMappings: req.body.identity_mappings}));
    } catch (error) {next(error);}
  });
  app.get('/api/v1/packages/access', (_req, res, next) => {
    try {const {principal} = context(res); res.json({documents: listPackageAccess(principal), ...packageIdentityOptions(principal.tenantId)});} catch (error) {next(error);}
  });
  app.patch('/api/v1/packages/access/:documentId', (req, res, next) => {
    try {
      const {principal, correlationId} = context(res);
      res.json(remapPackageAccess(principal, String(req.params.documentId), req.body, correlationId));
    } catch (error) {next(error);}
  });

  app.get('/api/v1/openapi.json', (_req, res) => {
    res.type('application/json').send(fs.readFileSync(config.openApiPath, 'utf8'));
  });

  app.get('/api/v1/overview', (_req, res) => {
    const { scope } = context(res);
    const db = getDb();
    const documents = (db.prepare('SELECT * FROM documents WHERE tenant_id = ? ORDER BY updated_at DESC').all(scope.tenantId) as JsonRecord[]).filter((row) => resourceVisible(scope, row));
    const entities = (db.prepare('SELECT * FROM entities WHERE tenant_id = ?').all(scope.tenantId) as JsonRecord[]).filter((row) => resourceVisible(scope, row));
    const fragments = (db.prepare('SELECT * FROM fragments WHERE tenant_id = ?').all(scope.tenantId) as JsonRecord[]).filter((row) => resourceVisible(scope, row));
    const collections = (db.prepare('SELECT * FROM collections WHERE tenant_id = ? ORDER BY name').all(scope.tenantId) as JsonRecord[])
      .filter((collection) => scope.pushdown.collectionIds.includes(String(collection.id)))
      .map((collection) => ({ ...collection, document_count: documents.filter((document) => document.collection_id === collection.id).length }));
    const jobs = visibleJobs(scope).slice(0, 8);
    const queryCount = (db.prepare("SELECT count(*) AS count FROM audit_log WHERE tenant_id = ? AND principal_id = ? AND action IN ('search','ask','tool.call')").get(scope.tenantId, scope.principalId) as { count: number }).count;
    res.json({
      counts: { documents: documents.length, fragments: fragments.length, entities: entities.length, collections: collections.length, searches: queryCount },
      collections,
      recent_documents: documents.slice(0, 5),
      recent_jobs: jobs,
      stage_budget: [
        ['인증·Scope', 40], ['Query 이해', 60], ['병렬 검색', 700], ['Fusion', 120], ['ACL 후검증', 120], ['Evidence Pack', 180], ['답변', 480], ['직렬화', 300],
      ].map(([stage, budget]) => ({ stage, budget_ms: budget })),
    });
  });

  app.get('/api/v1/collections', (_req, res) => {
    const { scope } = context(res);
    const rows = getDb().prepare(`SELECT c.*, p.domain, p.project_id, p.source_json, p.processing_policy_json
      FROM collections c LEFT JOIN collection_policies p ON p.tenant_id = c.tenant_id AND p.collection_id = c.id
      WHERE c.tenant_id = ? ORDER BY c.name`).all(scope.tenantId) as JsonRecord[];
    const collections = rows.filter((row) => scope.pushdown.collectionIds.includes(String(row.id))).map((row) => ({
      ...row,
      source: JSON.parse(String(row.source_json || '{}')),
      processing_policy: JSON.parse(String(row.processing_policy_json || '{}')),
      source_json: undefined,
      processing_policy_json: undefined,
    }));
    res.json({ total: collections.length, collections });
  });

  app.post('/api/v1/collections', (req, res) => {
    const { scope, principal, correlationId } = context(res);
    if (!principal.roles.includes('knowledge-admin')) { res.status(403).json(problem(403, 'ADMIN_REQUIRED', 'Administrator role required', 'Collection 변경에는 knowledge-admin 역할이 필요합니다.', correlationId)); return; }
    const collectionId = String(req.body.id || id('col'));
    const name = String(req.body.name || '').trim();
    if (!name) { res.status(400).json(problem(400, 'NAME_REQUIRED', 'Name required', 'Collection 이름이 필요합니다.', correlationId)); return; }
    const updatedAt = nowIso();
    getDb().exec('BEGIN');
    try {
      getDb().prepare(`INSERT INTO collections (id, tenant_id, name, description, color, updated_at) VALUES (?, ?, ?, ?, ?, ?)`)
        .run(collectionId, scope.tenantId, name, String(req.body.description || ''), String(req.body.color || '#3558F0'), updatedAt);
      getDb().prepare(`INSERT INTO collection_policies
        (tenant_id, collection_id, domain, project_id, source_json, processing_policy_json, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .run(scope.tenantId, collectionId, String(req.body.domain || ''), req.body.project_id ? String(req.body.project_id) : null,
          JSON.stringify(req.body.source || {}), JSON.stringify(req.body.processing_policy || {}), updatedAt);
      getDb().exec('COMMIT');
    } catch (error) { getDb().exec('ROLLBACK'); throw error; }
    appendAudit({ tenantId: scope.tenantId, principalId: scope.principalId, action: 'collection.create', resourceType: 'collection', resourceId: collectionId, correlationId, details: { name } });
    res.status(201).json({ id: collectionId, name, updated_at: updatedAt });
  });

  app.get('/api/v1/models', (_req, res) => {
    const { scope } = context(res);
    const models = (getDb().prepare('SELECT * FROM model_registry WHERE tenant_id = ? ORDER BY kind, name').all(scope.tenantId) as JsonRecord[]).map((row) => ({
      ...row, credential_ref: undefined, credential_key_version: undefined,
      credential_configured: row.credential_ref != null,
      capabilities: JSON.parse(String(row.capabilities_json)), cost: JSON.parse(String(row.cost_json)),
      capabilities_json: undefined, cost_json: undefined,
    }));
    res.json({ total: models.length, models });
  });

  app.post('/api/v1/models', (req, res) => {
    const { scope, principal, correlationId } = context(res);
    if (!principal.roles.includes('knowledge-admin')) { res.status(403).json(problem(403, 'ADMIN_REQUIRED', 'Administrator role required', 'Model 변경에는 knowledge-admin 역할이 필요합니다.', correlationId)); return; }
    const modelId = String(req.body.id || id('mdl'));
    const name = String(req.body.name || '').trim();
    const kind = String(req.body.kind || '').trim();
    const endpoint = String(req.body.endpoint || '').trim();
    const dataPolicy = String(req.body.data_policy || 'local-only').trim();
    const health = String(req.body.health || 'unknown').trim();
    const status = String(req.body.status || 'active').trim();
    if (!name || !endpoint) { res.status(400).json(problem(400, 'MODEL_FIELDS_REQUIRED', 'Model fields required', 'name과 endpoint가 필요합니다.', correlationId)); return; }
    if (!['llm', 'embedding', 'reranker'].includes(kind)) { res.status(400).json(problem(400, 'MODEL_KIND_INVALID', 'Invalid model kind', 'kind는 llm, embedding, reranker 중 하나여야 합니다.', correlationId)); return; }
    if (!['healthy', 'degraded', 'unhealthy', 'unknown'].includes(health)) { res.status(400).json(problem(400, 'MODEL_HEALTH_INVALID', 'Invalid model health', '지원하지 않는 health 값입니다.', correlationId)); return; }
    if (!['active', 'disabled'].includes(status)) { res.status(400).json(problem(400, 'MODEL_STATUS_INVALID', 'Invalid model status', 'status는 active 또는 disabled여야 합니다.', correlationId)); return; }
    const updatedAt = nowIso();
    const protectedCredential = req.body.credential_ref
      ? encryptTenantSecret(scope.tenantId, String(req.body.credential_ref))
      : null;
    getDb().prepare(`INSERT INTO model_registry
      (id, tenant_id, name, kind, endpoint, credential_ref, credential_key_version,
       capabilities_json, cost_json, data_policy, health, status, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(modelId, scope.tenantId, name, kind, endpoint,
        protectedCredential?.ciphertext || null, protectedCredential?.keyVersion || null, JSON.stringify(req.body.capabilities || []),
        JSON.stringify(req.body.cost || {}), dataPolicy, health, status, updatedAt);
    const registered = getDb().prepare('SELECT content_sha256 FROM model_registry WHERE tenant_id = ? AND id = ?')
      .get(scope.tenantId, modelId) as { content_sha256: string };
    appendAudit({ tenantId: scope.tenantId, principalId: scope.principalId, action: 'model.register', resourceType: 'model', resourceId: modelId, correlationId, details: { kind, dataPolicy } });
    res.status(201).json({ id: modelId, health, status, credential_configured: Boolean(protectedCredential), content_sha256: registered.content_sha256, updated_at: updatedAt });
  });

  app.get('/api/v1/ontology/packs', (req, res) => {
    const { principal, scope } = context(res);
    const curator = hasCuratorRole(principal);
    const result = listOntologyPacks(scope.tenantId, {
      activeOnly: !curator || String(req.query.available || '').toLocaleLowerCase() === 'true',
      visibleCollectionIds: scope.pushdown.collectionIds,
    });
    res.json(curator ? result : {
      total: result.total,
      packs: result.packs.map(({ id: packId, name, description, collection_id, version, status }) =>
        ({ id: packId, name, description, collection_id, version, status })),
    });
  });

  app.post('/api/v1/ontology/packs', async (req, res, next) => {
    try {
      const { principal, scope, correlationId } = context(res);
      if (!hasCuratorRole(principal)) {
        res.status(403).type('application/problem+json').json(problem(403, 'CURATOR_REQUIRED', 'Curator role required',
          'Ontology pack management requires a curator or administrator.', correlationId));
        return;
      }
      if (req.body.collection_id && !ontologyPackCollectionVisible(scope, { collection_id: String(req.body.collection_id) })) {
        res.status(404).type('application/problem+json').json(problem(404, 'ONTOLOGY_PACK_COLLECTION_NOT_FOUND', 'Collection unavailable',
          'The selected collection is not available in the current access scope.', correlationId));
        return;
      }
      const pack = createOntologyPack(scope.tenantId, principal, req.body, correlationId);
      const relationSync = pack.status === 'active'
        ? await syncOntologyRelations(scope.tenantId, String(pack.id))
        : undefined;
      res.status(201).json({ ...pack, ...(relationSync ? { relation_sync: relationSync } : {}) });
    } catch (error) { next(error); }
  });

  app.patch('/api/v1/ontology/packs/:id', async (req, res, next) => {
    try {
      const { principal, scope, correlationId } = context(res);
      if (!hasCuratorRole(principal)) {
        res.status(403).type('application/problem+json').json(problem(403, 'CURATOR_REQUIRED', 'Curator role required',
          'Ontology pack management requires a curator or administrator.', correlationId));
        return;
      }
      const currentPack = getOntologyPack(scope.tenantId, req.params.id);
      if (!ontologyPackCollectionVisible(scope, currentPack)) {
        res.status(404).type('application/problem+json').json(problem(404, 'ONTOLOGY_PACK_NOT_FOUND', 'Ontology pack unavailable',
          'The ontology pack is not available in the current access scope.', correlationId));
        return;
      }
      const updatedCollectionId = req.body.collection_id === undefined ? currentPack?.collection_id : req.body.collection_id;
      if (updatedCollectionId && !ontologyPackCollectionVisible(scope, { collection_id: String(updatedCollectionId) })) {
        res.status(404).type('application/problem+json').json(problem(404, 'ONTOLOGY_PACK_COLLECTION_NOT_FOUND', 'Collection unavailable',
          'The selected collection is not available in the current access scope.', correlationId));
        return;
      }
      const pack = updateOntologyPack(scope.tenantId, req.params.id, req.body, scope.principalId, correlationId);
      const previousCollectionId = typeof currentPack?.collection_id === 'string' ? currentPack.collection_id : undefined;
      const nextCollectionId = typeof pack.collection_id === 'string' ? pack.collection_id : undefined;
      const previousStatus = String(currentPack?.status || '');
      const nextStatus = String(pack.status || '');
      let relationSync: JsonRecord[] | undefined;
      if (previousStatus !== nextStatus || previousCollectionId !== nextCollectionId) {
        relationSync = [];
        for (const collectionId of new Set([previousCollectionId, nextCollectionId])) {
          relationSync.push(await syncOntologyRelationsForCollection(scope.tenantId, collectionId));
        }
      }
      res.json({ ...pack, ...(relationSync ? { relation_sync: relationSync } : {}) });
    } catch (error) { next(error); }
  });
  app.get('/api/v1/me', (_req, res) => res.json({ principal: context(res).principal, mode: config.authMode }));

  app.patch('/api/v1/models/:id', (req, res) => {
    const { scope, principal, correlationId } = context(res);
    if (!principal.roles.includes('knowledge-admin')) { res.status(403).json(problem(403, 'ADMIN_REQUIRED', 'Administrator role required', 'Model 상태 변경에는 knowledge-admin 역할이 필요합니다.', correlationId)); return; }
    const current = getDb().prepare('SELECT * FROM model_registry WHERE tenant_id = ? AND id = ?')
      .get(scope.tenantId, req.params.id) as JsonRecord | undefined;
    if (!current) { const notFound = indistinguishableNotFound(); res.status(notFound.status).json(notFound.body); return; }
    const health = req.body.health == null ? String(current.health) : String(req.body.health).trim();
    const status = req.body.status == null ? String(current.status) : String(req.body.status).trim();
    if (!['healthy', 'degraded', 'unhealthy', 'unknown'].includes(health)) { res.status(400).json(problem(400, 'MODEL_HEALTH_INVALID', 'Invalid model health', '지원하지 않는 health 값입니다.', correlationId)); return; }
    if (!['active', 'disabled'].includes(status)) { res.status(400).json(problem(400, 'MODEL_STATUS_INVALID', 'Invalid model status', 'status는 active 또는 disabled여야 합니다.', correlationId)); return; }
    if (req.body.health == null && req.body.status == null) { res.status(400).json(problem(400, 'MODEL_UPDATE_REQUIRED', 'Model update required', 'health 또는 status가 필요합니다.', correlationId)); return; }
    const updatedAt = nowIso();
    getDb().prepare('UPDATE model_registry SET health = ?, status = ?, updated_at = ? WHERE tenant_id = ? AND id = ?')
      .run(health, status, updatedAt, scope.tenantId, req.params.id);
    appendAudit({ tenantId: scope.tenantId, principalId: scope.principalId, action: 'model.status.update',
      resourceType: 'model', resourceId: req.params.id, correlationId,
      details: { previous_health: current.health, health, previous_status: current.status, status } });
    res.json({ id: req.params.id, health, status, updated_at: updatedAt });
  });

  app.get('/api/v1/prompts', (req, res) => {
    const { scope } = context(res);
    const name = req.query.name ? String(req.query.name) : undefined;
    const prompts = listPromptVersions(scope.tenantId, name);
    res.json({ total: prompts.length, prompts });
  });

  app.post('/api/v1/prompts', (req, res, next) => {
    try {
      const { scope, principal, correlationId } = context(res);
      if (!principal.roles.includes('knowledge-admin')) {
        res.status(403).type('application/problem+json').json(problem(
          403, 'ADMIN_REQUIRED', 'Administrator role required',
          'Prompt management requires the knowledge-admin role.', correlationId,
        ));
        return;
      }
      const prompt = createPromptVersion({
        tenantId: scope.tenantId,
        principal,
        correlationId,
        name: String(req.body.name || ''),
        body: String(req.body.body || ''),
        variables: req.body.variables,
        evaluation: req.body.evaluation ?? req.body.evaluation_results ?? req.body.evaluation_json ?? {},
      });
      const registered = getDb().prepare('SELECT content_sha256 FROM prompts WHERE tenant_id = ? AND id = ?')
        .get(scope.tenantId, prompt.id) as { content_sha256: string };
      res.status(201).json({ ...prompt, content_sha256: registered.content_sha256 });
    } catch (error) { next(error); }
  });

  app.post('/api/v1/prompts/:name/:version/approve', (req, res, next) => {
    try {
      const { scope, principal, correlationId } = context(res);
      const prompt = approvePromptVersion({
        tenantId: scope.tenantId,
        principal,
        correlationId,
        name: req.params.name,
        version: Number(req.params.version),
        reason: String(req.body.reason || 'Prompt version reviewed and approved.'),
      });
      res.json(prompt);
    } catch (error) { next(error); }
  });

  app.get('/api/v1/prompts/:name/active', (req, res) => {
    const { scope, correlationId } = context(res);
    const prompt = getActivePrompt(scope.tenantId, req.params.name);
    if (!prompt) {
      res.status(404).type('application/problem+json').json(problem(
        404, 'PROMPT_NOT_FOUND', 'Prompt not found', 'No approved prompt version was found.', correlationId,
      ));
      return;
    }
    res.json(prompt);
  });

  app.get('/api/v1/prompts/:name', (req, res) => {
    const { scope, correlationId } = context(res);
    const prompt = getActivePrompt(scope.tenantId, req.params.name);
    if (!prompt) {
      res.status(404).type('application/problem+json').json(problem(
        404, 'PROMPT_NOT_FOUND', 'Prompt not found', 'No approved prompt version was found.', correlationId,
      ));
      return;
    }
    res.json(prompt);
  });

  app.get('/api/v1/flags', (req, res) => {
    const { scope, principal, correlationId } = context(res);
    if (!principal.roles.includes('knowledge-admin')) {
      res.status(403).type('application/problem+json').json(problem(
        403, 'ADMIN_REQUIRED', 'Administrator role required',
        'Feature flag inspection requires the knowledge-admin role.', correlationId,
      ));
      return;
    }
    const clauses = ['tenant_id = ?'];
    const params: Array<string> = [scope.tenantId];
    if (req.query.environment !== undefined) { clauses.push('environment = ?'); params.push(String(req.query.environment)); }
    if (req.query.profile !== undefined) { clauses.push('profile = ?'); params.push(String(req.query.profile)); }
    if (req.query.name !== undefined) { clauses.push('name = ?'); params.push(String(req.query.name)); }
    const rows = getDb().prepare(`SELECT * FROM feature_flags WHERE ${clauses.join(' AND ')}
      ORDER BY name, environment, profile`).all(...params) as JsonRecord[];
    const flags = rows.map((row) => ({
      ...row,
      enabled: Boolean(row.enabled),
      percentage: row.percentage == null ? null : Number(row.percentage),
    }));
    res.json({ total: flags.length, flags });
  });

  app.put('/api/v1/flags', (req, res) => {
    const { scope, principal, correlationId } = context(res);
    if (!principal.roles.includes('knowledge-admin')) {
      res.status(403).type('application/problem+json').json(problem(
        403, 'ADMIN_REQUIRED', 'Administrator role required',
        'Feature flag changes require the knowledge-admin role.', correlationId,
      ));
      return;
    }
    const candidates = Array.isArray(req.body.flags) ? req.body.flags : [req.body];
    if (candidates.length === 0 || candidates.some((candidate: unknown) => !candidate || typeof candidate !== 'object' || Array.isArray(candidate))) {
      res.status(400).type('application/problem+json').json(problem(
        400, 'FEATURE_FLAG_INVALID', 'Invalid feature flag', 'Supply a feature flag object or a non-empty flags array.', correlationId,
      ));
      return;
    }
    const requestScope = featureFlagScope(req, res);
    const normalized = (candidates as JsonRecord[]).map((candidate) => {
      const name = String(candidate.name ?? candidate.flag ?? '').trim();
      const environment = String(candidate.environment ?? requestScope.environment ?? '*').trim() || '*';
      const profile = String(candidate.profile ?? requestScope.profile ?? '*').trim() || '*';
      const enabledValue = candidate.enabled;
      const percentageValue = candidate.percentage ?? candidate.percentage_stage
        ?? (typeof candidate.stage === 'number' ? candidate.stage : undefined);
      const percentage = percentageValue == null || percentageValue === '' ? null : Number(percentageValue);
      const stage = typeof candidate.stage === 'string' && candidate.stage.trim() ? candidate.stage.trim() : null;
      return { name, environment, profile, enabledValue, percentage, stage };
    });
    if (normalized.some((flag) => !flag.name)) {
      res.status(400).type('application/problem+json').json(problem(
        400, 'FEATURE_FLAG_NAME_REQUIRED', 'Feature flag name required', 'name or flag is required.', correlationId,
      ));
      return;
    }
    if (normalized.some((flag) => typeof flag.enabledValue !== 'boolean')) {
      res.status(400).type('application/problem+json').json(problem(
        400, 'FEATURE_FLAG_ENABLED_INVALID', 'Invalid feature flag state', 'enabled must be a boolean.', correlationId,
      ));
      return;
    }
    if (normalized.some((flag) => flag.percentage !== null
      && (!Number.isInteger(flag.percentage) || flag.percentage < 0 || flag.percentage > 100))) {
      res.status(400).type('application/problem+json').json(problem(
        400, 'FEATURE_FLAG_PERCENTAGE_INVALID', 'Invalid rollout percentage', 'percentage must be an integer from 0 to 100.', correlationId,
      ));
      return;
    }

    const updated = normalized.map((flag) => {
      const existing = getDb().prepare(`SELECT id, created_at FROM feature_flags
        WHERE tenant_id = ? AND environment = ? AND profile = ? AND name = ?`)
        .get(scope.tenantId, flag.environment, flag.profile, flag.name) as { id: string; created_at: string } | undefined;
      const flagId = existing?.id || id('flg');
      const changedAt = nowIso();
      getDb().prepare(`INSERT INTO feature_flags
        (id, tenant_id, environment, profile, name, enabled, percentage, stage, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(tenant_id, environment, profile, name) DO UPDATE SET
          enabled = excluded.enabled, percentage = excluded.percentage, stage = excluded.stage, updated_at = excluded.updated_at`)
        .run(flagId, scope.tenantId, flag.environment, flag.profile, flag.name, flag.enabledValue ? 1 : 0,
          flag.percentage, flag.stage, existing?.created_at || changedAt, changedAt);
      appendAudit({
        tenantId: scope.tenantId,
        principalId: scope.principalId,
        action: 'feature_flag.update',
        resourceType: 'feature_flag',
        resourceId: flagId,
        correlationId,
        details: {
          name: flag.name, environment: flag.environment, profile: flag.profile,
          enabled: flag.enabledValue, percentage: flag.percentage, stage: flag.stage,
        },
      });
      return {
        id: flagId, tenant_id: scope.tenantId, name: flag.name, environment: flag.environment,
        profile: flag.profile, enabled: flag.enabledValue, percentage: flag.percentage, stage: flag.stage,
        created_at: existing?.created_at || changedAt, updated_at: changedAt,
      };
    });
    res.json({ total: updated.length, flags: updated, flag: updated.length === 1 ? updated[0] : undefined });
  });

  app.get('/api/v1/agents', (_req, res) => {
    const { scope } = context(res);
    const agents = (getDb().prepare('SELECT * FROM agent_registry WHERE tenant_id = ? ORDER BY name').all(scope.tenantId) as JsonRecord[]).map((row) => ({
      ...row, credential_ref: decryptTenantSecret(scope.tenantId, String(row.credential_ref || '')),
      default_scope: JSON.parse(String(row.default_scope_json)), callback_metadata: JSON.parse(String(row.callback_metadata_json)),
      default_scope_json: undefined, callback_metadata_json: undefined,
    }));
    res.json({ total: agents.length, agents });
  });

  app.post('/api/v1/agents', (req, res) => {
    const { scope, principal, correlationId } = context(res);
    if (!principal.roles.includes('knowledge-admin')) { res.status(403).json(problem(403, 'ADMIN_REQUIRED', 'Administrator role required', 'Agent 등록에는 knowledge-admin 역할이 필요합니다.', correlationId)); return; }
    const agentId = String(req.body.id || id('agt'));
    const createdAt = nowIso();
    const protectedCredential = encryptTenantSecret(scope.tenantId, String(req.body.credential_ref || ''));
    getDb().prepare(`INSERT INTO agent_registry
      (id, tenant_id, name, agent_type, profile, credential_ref, credential_key_version, status,
       enabled, default_scope_json, callback_metadata_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(agentId, scope.tenantId, String(req.body.name), String(req.body.agent_type), String(req.body.profile || 'knowledge-reader'),
        protectedCredential.ciphertext, protectedCredential.keyVersion, String(req.body.status || 'active'), req.body.enabled === false ? 0 : 1,
        JSON.stringify(req.body.default_scope || {}), JSON.stringify(req.body.callback_metadata || {}), createdAt, createdAt);
    appendAudit({ tenantId: scope.tenantId, principalId: scope.principalId, action: 'agent.register', resourceType: 'agent', resourceId: agentId, correlationId, details: { profile: req.body.profile || 'knowledge-reader' } });
    res.status(201).json({ id: agentId, status: req.body.status || 'active', created_at: createdAt });
  });

  app.post('/api/v1/connectors', (req, res, next) => {
    try {
      const { scope, principal, correlationId } = context(res);
      if (!principal.roles.includes('knowledge-admin')) {
        res.status(403).type('application/problem+json').json(problem(403, 'ADMIN_REQUIRED', 'Administrator role required',
          'Connector registration requires the knowledge-admin role.', correlationId));
        return;
      }
      const body = (req.body || {}) as JsonRecord;
      const connectorType = String(body.connector_type || body.type || '').trim();
      if (!connectorType) {
        res.status(400).type('application/problem+json').json(problem(400, 'CONNECTOR_TYPE_REQUIRED', 'Connector type required',
          'connector_type is required.', correlationId));
        return;
      }
      if (!body.config || typeof body.config !== 'object' || Array.isArray(body.config)) {
        res.status(400).type('application/problem+json').json(problem(400, 'CONNECTOR_CONFIG_INVALID', 'Invalid connector config',
          'config must be an object.', correlationId));
        return;
      }
      const rawCredentialField = Object.keys(body).find((key) => {
        const normalized = key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLocaleLowerCase().replace(/[^a-z0-9]+/g, '_');
        if (['credential_ref', 'credential_ref_name', 'credential_reference', 'credential_reference_name'].includes(normalized)) return false;
        return /(^|_)(credential|credentials|password|secret|token|api_key|authorization|authentication|private_key|cookie)($|_)/.test(normalized);
      });
      if (rawCredentialField) {
        res.status(400).type('application/problem+json').json(problem(400, 'CONNECTOR_RAW_CREDENTIAL_REJECTED', 'Raw credentials rejected',
          `Use credential_ref instead of ${rawCredentialField}.`, correlationId));
        return;
      }
      const connector = registerConnectorInstance({
        tenantId: scope.tenantId,
        principalId: scope.principalId,
        correlationId,
        connectorType,
        config: body.config as Record<string, unknown>,
        credentialRef: body.credential_ref ?? body.credential_ref_name ?? body.credential_reference ?? body.credential_reference_name,
        scheduleExpression: body.schedule_expression == null && body.schedule == null
          ? null
          : String(body.schedule_expression ?? body.schedule),
        enabled: body.enabled === undefined ? true : Boolean(body.enabled),
      });
      res.status(201).json(connector);
    } catch (error) { next(error); }
  });

  app.get('/api/v1/connectors', (_req, res) => {
    const { scope, principal, correlationId } = context(res);
    if (!principal.roles.includes('knowledge-admin')) {
      res.status(403).type('application/problem+json').json(problem(403, 'ADMIN_REQUIRED', 'Administrator role required',
        'Connector inspection requires the knowledge-admin role.', correlationId));
      return;
    }
    const connectors = listConnectorInstances(scope.tenantId);
    res.json({ total: connectors.length, connectors });
  });

  app.post('/api/v1/connectors/:id/test', async (req, res, next) => {
    try {
      const { scope, principal, correlationId } = context(res);
      if (!principal.roles.includes('knowledge-admin')) {
        res.status(403).type('application/problem+json').json(problem(403, 'ADMIN_REQUIRED', 'Administrator role required',
          'Connector testing requires the knowledge-admin role.', correlationId));
        return;
      }
      const result = await testConnectorInstance({ tenantId: scope.tenantId, principalId: scope.principalId,
        connectorId: req.params.id, correlationId });
      res.json(result);
    } catch (error) { next(error); }
  });

  app.post('/api/v1/connectors/:id/sync', async (req, res, next) => {
    try {
      const { scope, principal, correlationId } = context(res);
      if (!principal.roles.includes('knowledge-admin')) {
        res.status(403).type('application/problem+json').json(problem(403, 'ADMIN_REQUIRED', 'Administrator role required',
          'Connector synchronization requires the knowledge-admin role.', correlationId));
        return;
      }
      const result = await syncConnectorInstance({ tenantId: scope.tenantId, principalId: scope.principalId,
        connectorId: req.params.id, correlationId });
      res.status(202).json(result);
    } catch (error) { next(error); }
  });

  app.get('/api/v1/quotas', (_req, res) => {
    const { scope, principal, correlationId } = context(res);
    if (!principal.roles.includes('knowledge-admin')) {
      res.status(403).type('application/problem+json').json(problem(403, 'ADMIN_REQUIRED', 'Administrator role required', 'Quota inspection requires the knowledge-admin role.', correlationId));
      return;
    }
    const overview = quotaService.listQuotas(scope.tenantId);
    const defaults = Array.isArray(overview.defaults) ? overview.defaults : [];
    const overrides = Array.isArray(overview.overrides) ? overview.overrides : [];
    res.json({ total: overrides.length, quotas: overrides, limits: overrides, defaults, counters: overview.counters, storage: overview.storage });
  });

  app.put('/api/v1/quotas', (req, res) => {
    const { scope, principal, correlationId } = context(res);
    if (!principal.roles.includes('knowledge-admin')) {
      res.status(403).type('application/problem+json').json(problem(403, 'ADMIN_REQUIRED', 'Administrator role required', 'Quota changes require the knowledge-admin role.', correlationId));
      return;
    }
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body as JsonRecord : {};
    const candidates = body.quotas === undefined ? [body] : Array.isArray(body.quotas) ? body.quotas : [];
    if (candidates.length === 0 || candidates.some((candidate) => !candidate || typeof candidate !== 'object' || Array.isArray(candidate))) {
      res.status(400).type('application/problem+json').json(problem(400, 'QUOTA_INVALID', 'Invalid quota', 'Supply a quota object or a non-empty quotas array.', correlationId));
      return;
    }
    const quotas = [];
    for (const candidate of candidates as JsonRecord[]) {
      const dimension = String(candidate.dimension || candidate.dimension_type || candidate.scope_type || '').toLocaleLowerCase();
      if (!['principal', 'tenant', 'tool', 'model', 'connector', 'storage'].includes(dimension)) {
        res.status(400).type('application/problem+json').json(problem(400, 'QUOTA_DIMENSION_INVALID', 'Invalid quota dimension', 'dimension must be principal, tenant, tool, model, connector, or storage.', correlationId));
        return;
      }
      const dimensionIdValue = candidate.dimension_id ?? candidate.scope_id
        ?? (dimension === 'principal' ? candidate.principal_id : undefined)
        ?? (dimension === 'tool' ? candidate.tool_name ?? candidate.tool : undefined)
        ?? (dimension === 'model' ? candidate.model_id : undefined)
        ?? (dimension === 'connector' ? candidate.connector_id : undefined);
      const dimensionId = dimensionIdValue == null || dimensionIdValue === '' ? undefined : String(dimensionIdValue);
      if (!['tenant', 'storage'].includes(dimension) && !dimensionId) {
        res.status(400).type('application/problem+json').json(problem(400, 'QUOTA_DIMENSION_ID_REQUIRED', 'Quota dimension identifier required', `${dimension} quotas require dimension_id.`, correlationId));
        return;
      }
      const metricValue = candidate.metric ?? candidate.quota_type ?? (dimension === 'storage' ? 'storage' : 'calls');
      const metric = String(metricValue).toLocaleLowerCase();
      if (!['calls', 'bytes', 'storage'].includes(metric)) {
        res.status(400).type('application/problem+json').json(problem(400, 'QUOTA_METRIC_INVALID', 'Invalid quota metric', 'metric must be calls, bytes, or storage.', correlationId));
        return;
      }
      const canonicalMetric = metric === 'storage' ? 'bytes' : metric as 'calls' | 'bytes';
      if ((dimension === 'storage') !== (canonicalMetric === 'bytes')) {
        res.status(400).type('application/problem+json').json(problem(400, 'QUOTA_METRIC_INVALID', 'Invalid quota metric', 'Storage quotas use bytes; principal, tenant, tool, model, and connector windows use calls.', correlationId));
        return;
      }
      const rawLimit = candidate.limit ?? candidate.limit_value ?? candidate.max_calls ?? candidate.max_bytes;
      const limit = Number(rawLimit);
      if (rawLimit === undefined || !Number.isSafeInteger(limit) || limit < 0) {
        res.status(400).type('application/problem+json').json(problem(400, 'QUOTA_LIMIT_INVALID', 'Invalid quota limit', 'limit must be a non-negative integer.', correlationId));
        return;
      }
      const rawWindow = candidate.window_seconds ?? candidate.window;
      const windowSeconds = rawWindow == null ? undefined : Number(rawWindow);
      if (windowSeconds !== undefined && (!Number.isSafeInteger(windowSeconds) || windowSeconds <= 0)) {
        res.status(400).type('application/problem+json').json(problem(400, 'QUOTA_WINDOW_INVALID', 'Invalid quota window', 'window_seconds must be a positive integer.', correlationId));
        return;
      }
      const quota = quotaService.setQuota({
        tenantId: scope.tenantId,
        dimension: dimension as 'principal' | 'tenant' | 'tool' | 'model' | 'connector' | 'storage',
        dimensionId: dimensionId || scope.tenantId,
        metric: canonicalMetric,
        limit,
        windowSeconds,
      });
      quotas.push(quota);
      const record = quota as unknown as JsonRecord;
      appendAudit({ tenantId: scope.tenantId, principalId: scope.principalId, action: 'quota.update', resourceType: 'quota', resourceId: String(record.id || `${dimension}:${dimensionId || scope.tenantId}`), correlationId,
        details: { dimension, dimensionId: dimensionId || scope.tenantId, metric: canonicalMetric, limit, windowSeconds: windowSeconds ?? null } });
    }
    res.json({ total: quotas.length, quotas, limits: quotas });
  });

  app.get('/api/v1/usage', (req, res) => {
    const { scope, correlationId } = context(res);
    const from = req.query.from === undefined ? undefined : String(req.query.from);
    const to = req.query.to === undefined ? undefined : String(req.query.to);
    if ((from && Number.isNaN(Date.parse(from))) || (to && Number.isNaN(Date.parse(to)))) {
      res.status(400).type('application/problem+json').json(problem(400, 'USAGE_PERIOD_INVALID', 'Invalid usage period', 'from and to must be valid date-time values.', correlationId));
      return;
    }
    const period = req.query.period === undefined ? undefined : String(req.query.period);
    const normalizedPeriod = period?.trim().toLocaleLowerCase();
    if (normalizedPeriod && !['all', 'hour', 'day', 'week', 'month'].includes(normalizedPeriod)
      && !/^[1-9]\d*(?:s|m|h|d|w)$/.test(normalizedPeriod)) {
      res.status(400).type('application/problem+json').json(problem(400, 'USAGE_PERIOD_INVALID', 'Invalid usage period', 'period must be all, hour, day, week, month, or a positive duration such as 15m, 24h, 7d, or 4w.', correlationId));
      return;
    }
    const rawPeriodSeconds = req.query.period_seconds;
    const periodSeconds = rawPeriodSeconds === undefined ? undefined : Number(rawPeriodSeconds);
    if (periodSeconds !== undefined && (!Number.isSafeInteger(periodSeconds) || periodSeconds <= 0)) {
      res.status(400).type('application/problem+json').json(problem(400, 'USAGE_PERIOD_INVALID', 'Invalid usage period', 'period_seconds must be a positive integer.', correlationId));
      return;
    }
    if (from && to && Date.parse(from) > Date.parse(to)) {
      res.status(400).type('application/problem+json').json(problem(400, 'USAGE_PERIOD_INVALID', 'Invalid usage period', 'from must not be later than to.', correlationId));
      return;
    }
    const rawGroups = req.query.group_by ?? req.query.group;
    const requestedGroups = (Array.isArray(rawGroups) ? rawGroups.map(String) : rawGroups === undefined ? [] : String(rawGroups).split(','))
      .map((value) => value.trim().toLocaleLowerCase()).filter(Boolean);
    const groupAliases: Record<string, 'operation' | 'principal' | 'tool' | 'model' | 'connector'> = {
      operation: 'operation', operation_type: 'operation', principal: 'principal', principal_id: 'principal', tool: 'tool', tool_name: 'tool',
      model: 'model', model_id: 'model', connector: 'connector', connector_id: 'connector',
    };
    if (requestedGroups.some((value) => !groupAliases[value])) {
      res.status(400).type('application/problem+json').json(problem(400, 'USAGE_GROUP_INVALID', 'Invalid usage grouping', 'group_by supports operation, principal, tool, model, and connector.', correlationId));
      return;
    }
    const groupBy = [...new Set(requestedGroups.map((value) => groupAliases[value]))];
    try {
      const usage = quotaService.aggregateUsage(scope.tenantId, { from, to, period, periodSeconds, groupBy: groupBy.length ? groupBy : undefined });
      res.json(usage);
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
      res.status(400).type('application/problem+json').json(problem(400, 'USAGE_PERIOD_INVALID', 'Invalid usage period', error.message, correlationId));
    }
  });

  app.put('/api/v1/budgets', (req, res) => {
    const { scope, principal, correlationId } = context(res);
    if (!principal.roles.includes('knowledge-admin')) {
      res.status(403).type('application/problem+json').json(problem(403, 'ADMIN_REQUIRED', 'Administrator role required', 'Budget changes require the knowledge-admin role.', correlationId));
      return;
    }
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body as JsonRecord : {};
    const candidates = body.budgets === undefined ? [body] : Array.isArray(body.budgets) ? body.budgets : [];
    if (candidates.length === 0 || candidates.some((candidate) => !candidate || typeof candidate !== 'object' || Array.isArray(candidate))) {
      res.status(400).type('application/problem+json').json(problem(400, 'BUDGET_INVALID', 'Invalid budget', 'Supply a budget object or a non-empty budgets array.', correlationId));
      return;
    }
    const budgets = [];
    for (const candidate of candidates as JsonRecord[]) {
      const dimension = String(candidate.dimension || candidate.scope_type || (candidate.model_id ? 'model' : 'tenant')).toLocaleLowerCase();
      const modelValue = candidate.model_id ?? (dimension === 'model' ? candidate.scope_id : undefined);
      const modelId = modelValue == null || modelValue === '' ? undefined : String(modelValue);
      if (!['tenant', 'model'].includes(dimension) || (dimension === 'model' && !modelId)) {
        res.status(400).type('application/problem+json').json(problem(400, 'BUDGET_DIMENSION_INVALID', 'Invalid budget dimension', 'dimension must be tenant or model, and model budgets require model_id.', correlationId));
        return;
      }
      const metricValue = String(candidate.metric || candidate.budget_type || '').toLocaleLowerCase();
      const metric = metricValue === 'token' ? 'tokens' : metricValue === 'call' ? 'calls' : metricValue;
      if (!['tokens', 'calls'].includes(metric)) {
        res.status(400).type('application/problem+json').json(problem(400, 'BUDGET_METRIC_INVALID', 'Invalid budget metric', 'metric must be tokens or calls.', correlationId));
        return;
      }
      const rawLimit = candidate.limit ?? candidate.limit_value;
      const limit = Number(rawLimit);
      if (rawLimit === undefined || !Number.isSafeInteger(limit) || limit < 0) {
        res.status(400).type('application/problem+json').json(problem(400, 'BUDGET_LIMIT_INVALID', 'Invalid budget limit', 'limit must be a non-negative integer.', correlationId));
        return;
      }
      const rawPeriodSeconds = candidate.period_seconds ?? candidate.window_seconds;
      const periodSeconds = rawPeriodSeconds === undefined ? undefined : Number(rawPeriodSeconds);
      if (periodSeconds !== undefined && (!Number.isSafeInteger(periodSeconds) || periodSeconds <= 0)) {
        res.status(400).type('application/problem+json').json(problem(400, 'BUDGET_PERIOD_INVALID', 'Invalid budget period', 'period_seconds must be a positive integer.', correlationId));
        return;
      }
      const windowStart = candidate.window_start === undefined ? undefined : String(candidate.window_start);
      if (windowStart && Number.isNaN(Date.parse(windowStart))) {
        res.status(400).type('application/problem+json').json(problem(400, 'BUDGET_PERIOD_INVALID', 'Invalid budget period', 'window_start must be a valid date-time.', correlationId));
        return;
      }
      const budget = quotaService.setBudget({ tenantId: scope.tenantId, modelId: dimension === 'model' ? modelId : undefined,
        metric: metric as 'tokens' | 'calls', limit, periodSeconds, windowStart });
      budgets.push(budget);
      const record = budget as unknown as JsonRecord;
      appendAudit({ tenantId: scope.tenantId, principalId: scope.principalId, action: 'budget.update', resourceType: 'budget', resourceId: String(record.id || `${dimension}:${modelId || scope.tenantId}:${metric}`), correlationId,
        details: { dimension, modelId: modelId || null, metric, limit, periodSeconds: periodSeconds ?? null, windowStart: windowStart || null } });
    }
    res.json({ total: budgets.length, budgets });
  });

  app.get('/api/v1/search', async (req, res) => {
    const { scope, principal, correlationId } = context(res);
    const query = String(req.query.q || '').trim();
    if (!query) { res.status(400).json(problem(400, 'QUERY_REQUIRED', 'Query required', '검색어를 입력하세요.', correlationId)); return; }
    const diagnostics = String(req.query.diagnostics || '').toLocaleLowerCase() === 'true';
    if (diagnostics && !isEnabled(SEARCH_DIAGNOSTICS_FLAG, featureFlagScope(req, res))) {
      appendAudit({
        tenantId: scope.tenantId,
        principalId: scope.principalId,
        action: 'feature_flag.enforce',
        resourceType: 'feature_flag',
        resourceId: SEARCH_DIAGNOSTICS_FLAG,
        decision: 'deny',
        correlationId,
        details: { flag: SEARCH_DIAGNOSTICS_FLAG, operation: 'search.diagnostics', queryHash: sha256(query) },
      });
      res.status(403).type('application/problem+json').json(problem(
        403,
        'FEATURE_DISABLED',
        'Feature disabled',
        'Search diagnostics are disabled for this environment and profile.',
        correlationId,
      ));
      return;
    }
    if (diagnostics && !principal.roles.some((role) => ['knowledge-curator', 'knowledge-admin', 'admin'].includes(role))) {
      appendAudit({
        tenantId: scope.tenantId,
        principalId: scope.principalId,
        action: 'search.diagnostics',
        resourceType: 'query',
        decision: 'deny',
        correlationId,
        details: { queryHash: sha256(query), code: 'DIAGNOSTICS_FORBIDDEN' },
      });
      res.status(403).type('application/problem+json').json(problem(
        403,
        'DIAGNOSTICS_FORBIDDEN',
        'Search diagnostics forbidden',
        'Search diagnostics require the knowledge-curator or admin role.',
        correlationId,
      ));
      return;
    }
    const embeddingModelId = resolveActiveModelId(scope.tenantId, 'embedding');
    const rerankerModelId = resolveActiveModelId(scope.tenantId, 'reranker');
    assertModelCredentialsUsable(scope.tenantId, [embeddingModelId, rerankerModelId].filter((value): value is string => Boolean(value)));
    quotaService.enforceBudgets({ tenantId: scope.tenantId, modelId: embeddingModelId });
    quotaService.enforceBudgets({ tenantId: scope.tenantId, modelId: rerankerModelId });
    const requestedPackageId = req.query.ontology_package_id ? String(req.query.ontology_package_id) : undefined;
    const selectedPack = requestedPackageId ? getOntologyPack(scope.tenantId, requestedPackageId) : undefined;
    if (requestedPackageId && (!selectedPack || selectedPack.status !== 'active'
      || (selectedPack.collection_id && !AuthorizationService.canRead(scope, { tenantId: scope.tenantId, collectionId: String(selectedPack.collection_id), securityLabel: scope.pushdown.securityLabelMax })))) {
      res.status(404).type('application/problem+json').json(problem(404, 'ONTOLOGY_PACK_UNAVAILABLE', 'Ontology pack unavailable',
        'The selected ontology pack is not available in the current access scope.', correlationId));
      return;
    }
    const requestedCollectionId = req.query.collection ? String(req.query.collection) : undefined;
    const requestedWikiCategoryId = req.query.wiki_category_id ? String(req.query.wiki_category_id) : undefined;
    const requestedType = req.query.type ? String(req.query.type) : undefined;
    if (requestedWikiCategoryId && requestedType && requestedType !== 'wiki') {
      res.status(400).type('application/problem+json').json(problem(400, 'WIKI_CATEGORY_TYPE_MISMATCH', 'Wiki category requires Wiki results',
        'wiki_category_id can only be combined with type=wiki.', correlationId));
      return;
    }
    if (selectedPack?.collection_id && requestedCollectionId && selectedPack.collection_id !== requestedCollectionId) {
      res.status(400).type('application/problem+json').json(problem(400, 'ONTOLOGY_PACK_COLLECTION_MISMATCH', 'Pack collection mismatch',
        'The selected ontology pack is linked to a different collection.', correlationId));
      return;
    }
    const response = await resolveTenantAdapter('vectorIndex', scope).search(query, scope, {
      limit: Number(req.query.limit || 20), cursor: req.query.cursor as string | undefined, type: requestedWikiCategoryId ? 'wiki' : requestedType,
      collectionId: requestedCollectionId || (selectedPack?.collection_id ? String(selectedPack.collection_id) : undefined),
      ontologyPackageId: requestedPackageId || (requestedCollectionId ? activeOntologyPackForCollection(scope.tenantId, requestedCollectionId) : undefined),
      wikiCategoryId: requestedWikiCategoryId,
      projectId: req.query.project ? String(req.query.project) : undefined,
      securityLabel: req.query.security ? String(req.query.security) : undefined,
      language: req.query.language ? String(req.query.language) : undefined,
      entityClass: req.query.entity_class ? String(req.query.entity_class) : undefined,
      locale: req.query.locale ? String(req.query.locale) : principal.locale,
      diagnostics,
    });
    assertAgentActive(principal);
    appendAudit({ tenantId: scope.tenantId, principalId: scope.principalId, action: 'search', resourceType: 'query', correlationId: response.correlationId, details: { queryHash: sha256(query), resultCount: response.total, aclFingerprint: scope.aclFingerprint, diagnostics } });
    recordExperimentExposures({
      tenantId: scope.tenantId,
      principalId: scope.principalId,
      correlationId: response.correlationId,
      query,
      resultCount: response.total,
      stages: response.stages,
      aclLeakIndicator: 0,
    });
    const usage = usageUnits(query, response);
    if (embeddingModelId) quotaService.recordUsage({ tenantId: scope.tenantId, principalId: scope.principalId, tool: 'knowledge.search', operationType: 'embedding', modelId: embeddingModelId, calls: 1, characters: usage.characters, tokens: usage.tokens, bytes: usage.bytes });
    if (rerankerModelId) quotaService.recordUsage({ tenantId: scope.tenantId, principalId: scope.principalId, tool: 'knowledge.search', operationType: 'rerank', modelId: rerankerModelId, calls: 1, characters: usage.characters, tokens: usage.tokens, bytes: usage.bytes });
    res.json(response);
  });

  app.post('/api/v1/ask', async (req, res) => {
    const { scope, principal } = context(res);
    const question = String(req.body.question || '').trim();
    if (!question) { res.status(400).json(problem(400, 'QUESTION_REQUIRED', 'Question required', '질문을 입력하세요.')); return; }
    const sessionId = req.body.session_id ? String(req.body.session_id) : undefined;
    let resolvedQuestion = question;
    if (sessionId) {
      const session = getDb().prepare(`SELECT * FROM sessions WHERE id = ? AND tenant_id = ? AND principal_id = ?
        AND status = 'active' AND expires_at > ?`).get(sessionId, scope.tenantId, scope.principalId, nowIso()) as JsonRecord | undefined;
      if (!session) { res.status(409).json(problem(409, 'SESSION_UNAVAILABLE', 'Session unavailable', 'Session이 만료되었거나 현재 principal이 사용할 수 없습니다.')); return; }
      const previous = getDb().prepare("SELECT content FROM session_messages WHERE tenant_id = ? AND session_id = ? AND principal_id = ? AND role = 'user' ORDER BY created_at DESC LIMIT 1")
        .get(scope.tenantId, sessionId, scope.principalId) as { content: string } | undefined;
      if (previous && (/^(그|이|저|해당|그러면|그중|비교|범위|프로젝트|기간)/u.test(question) || question.split(/\s+/).length <= 4)) {
        resolvedQuestion = `${previous.content}\n후속 질문: ${question}`;
      }
    }
    const requestedPackageId = req.body.ontology_package_id ? String(req.body.ontology_package_id) : undefined;
    const selectedPack = requestedPackageId ? getOntologyPack(scope.tenantId, requestedPackageId) : undefined;
    if (requestedPackageId && (!selectedPack || selectedPack.status !== 'active'
      || (selectedPack.collection_id && !AuthorizationService.canRead(scope, { tenantId: scope.tenantId, collectionId: String(selectedPack.collection_id), securityLabel: scope.pushdown.securityLabelMax })))) {
      res.status(404).type('application/problem+json').json(problem(404, 'ONTOLOGY_PACK_UNAVAILABLE', 'Ontology pack unavailable',
        'The selected ontology pack is not available in the current access scope.'));
      return;
    }
    const requestedCollectionId = req.body.collection_id ? String(req.body.collection_id) : undefined;
    if (selectedPack?.collection_id && requestedCollectionId && selectedPack.collection_id !== requestedCollectionId) {
      res.status(400).type('application/problem+json').json(problem(400, 'ONTOLOGY_PACK_COLLECTION_MISMATCH', 'Pack collection mismatch',
        'The selected ontology pack is linked to a different collection.'));
      return;
    }
    const answer = await executeAskPipeline({
      scope,
      principal,
      question,
      resolvedQuestion,
      locale: String(req.body.locale || principal.locale),
      collectionId: requestedCollectionId || (selectedPack?.collection_id ? String(selectedPack.collection_id) : undefined),
      ontologyPackageId: requestedPackageId || (requestedCollectionId ? activeOntologyPackForCollection(scope.tenantId, requestedCollectionId) : undefined),
      sessionId,
    }, sessionId ? () => {
      getDb().prepare(`INSERT INTO session_messages (id, tenant_id, session_id, principal_id, role, content, created_at)
        VALUES (?, ?, ?, ?, 'user', ?, ?)`).run(id('msg'), scope.tenantId, sessionId, scope.principalId, question, nowIso());
    } : undefined);
    if (sessionId) getDb().prepare(`INSERT INTO session_messages
      (id, tenant_id, session_id, principal_id, role, content, evidence_ids_json, created_at) VALUES (?, ?, ?, ?, 'assistant', ?, ?, ?)`)
      .run(id('msg'), scope.tenantId, sessionId, scope.principalId, answer.summary, JSON.stringify(answer.evidence.map((item) => item.evidenceId)), nowIso());
    recordOnlineEvalSample({ tenantId: scope.tenantId, principalId: scope.principalId, question, answer });
    recordExperimentExposures({
      tenantId: scope.tenantId,
      principalId: scope.principalId,
      correlationId: answer.correlationId,
      query: question,
      answerStatus: answer.answerStatus,
      stages: answer.stages,
      aclLeakIndicator: 0,
    });
    res.json({ ...answer, session_id: sessionId, resolved_query: resolvedQuestion });
  });

  app.get('/api/v1/answers/export', async (req, res, next) => {
    try {
      const { scope, principal, correlationId } = context(res);
      const question = String(req.query.question || '').trim();
      if (!question) {
        res.status(400).type('application/problem+json').json(problem(
          400, 'QUESTION_REQUIRED', 'Question required', 'question is required.', correlationId,
        ));
        return;
      }
      const format = String(req.query.format || 'json').toLocaleLowerCase();
      if (!['json', 'md', 'docx'].includes(format)) {
        res.status(400).type('application/problem+json').json(problem(
          400, 'EXPORT_FORMAT_INVALID', 'Invalid export format', 'format must be json, md, or docx.', correlationId,
        ));
        return;
      }
      const answer = await executeAskPipeline({
        scope,
        principal,
        question,
        resolvedQuestion: question,
        locale: req.query.locale ? String(req.query.locale) : principal.locale,
        collectionId: req.query.collection_id ? String(req.query.collection_id)
          : req.query.collection ? String(req.query.collection) : undefined,
        auditDetails: { exportFormat: format },
      });
      if (format === 'json') {
        res.json({ question, ...answer, citations: answer.evidence });
        return;
      }
      if (format === 'md') {
        res.setHeader('Content-Disposition', 'attachment; filename="answer.md"');
        res.status(200).type('text/markdown; charset=utf-8').send(answerAsMarkdown(question, answer));
        return;
      }
      const document = await answerAsDocx(question, answer);
      res.setHeader('Content-Disposition', 'attachment; filename="answer.docx"');
      res.status(200)
        .type('application/vnd.openxmlformats-officedocument.wordprocessingml.document')
        .send(document);
    } catch (error) { next(error); }
  });

  app.post('/api/v1/feedback', (req, res, next) => {
    try {
      const { scope, correlationId } = context(res);
      const feedback = createFeedback({
        tenantId: scope.tenantId,
        principalId: scope.principalId,
        correlationId,
        targetType: String(req.body.target_type || ''),
        targetId: String(req.body.target_id || ''),
        category: String(req.body.category || ''),
        comment: String(req.body.comment || ''),
        resolveTarget: (targetType, targetId) => resolveFeedbackTarget(scope, targetType, targetId),
      });
      res.status(201).json(feedback);
    } catch (error) { next(error); }
  });

  app.get('/api/v1/feedback', (req, res, next) => {
    try {
      const { scope, principal, correlationId } = context(res);
      if (!hasCuratorRole(principal)) {
        res.status(403).type('application/problem+json').json(problem(
          403, 'CURATOR_REQUIRED', 'Curator role required',
          'Feedback triage requires the knowledge-curator or admin role.', correlationId,
        ));
        return;
      }
      const items = listFeedback(scope.tenantId, req.query.status ? String(req.query.status) : undefined).filter((row) => feedbackVisible(scope, row));
      res.json({ total: items.length, feedback: items });
    } catch (error) { next(error); }
  });

  app.patch('/api/v1/feedback/:id', (req, res, next) => {
    try {
      const { scope, principal, correlationId } = context(res);
      if (!hasCuratorRole(principal)) {
        res.status(403).type('application/problem+json').json(problem(
          403, 'CURATOR_REQUIRED', 'Curator role required',
          'Feedback triage requires the knowledge-curator or admin role.', correlationId,
        ));
        return;
      }
      const report = getDb().prepare('SELECT * FROM feedback WHERE tenant_id=? AND id=?').get(scope.tenantId, String(req.params.id)) as FeedbackRecord | undefined;
      if (!report || !feedbackVisible(scope, report)) throw new FeedbackError(404, 'FEEDBACK_NOT_FOUND', '신고를 찾을 수 없습니다.');
      res.json(updateFeedbackStatus({
        tenantId: scope.tenantId,
        feedbackId: req.params.id,
        principalId: scope.principalId,
        correlationId,
        status: String(req.body.status || ''),
      }));
    } catch (error) { next(error); }
  });

  app.get('/api/v1/eval/samples', (req, res, next) => {
    try {
      const { scope, principal, correlationId } = context(res);
      if (!hasCuratorRole(principal)) {
        res.status(403).type('application/problem+json').json(problem(
          403, 'CURATOR_REQUIRED', 'Curator role required',
          'Evaluation samples require the knowledge-curator or admin role.', correlationId,
        ));
        return;
      }
      const requestedStatus = req.query.status == null ? undefined : String(req.query.status);
      if (requestedStatus && !['pending', 'reviewed', 'all'].includes(requestedStatus)) {
        res.status(400).type('application/problem+json').json(problem(
          400, 'EVAL_SAMPLE_STATUS_INVALID', 'Invalid sample status',
          'status must be pending, reviewed, or all.', correlationId,
        ));
        return;
      }
      const samples = listEvaluationSamples({
        tenantId: scope.tenantId,
        clearance: principal.clearance,
        status: requestedStatus as 'pending' | 'reviewed' | 'all' | undefined,
        limit: Number(req.query.limit || 100),
      });
      res.json({ total: samples.length, samples });
    } catch (error) { next(error); }
  });

  app.post('/api/v1/eval/samples/:id/verdict', (req, res, next) => {
    try {
      const { scope, principal, correlationId } = context(res);
      if (!hasCuratorRole(principal)) {
        res.status(403).type('application/problem+json').json(problem(
          403, 'CURATOR_REQUIRED', 'Curator role required',
          'Evaluation verdicts require the knowledge-curator or admin role.', correlationId,
        ));
        return;
      }
      const sample = submitEvaluationVerdict({
        tenantId: scope.tenantId,
        sampleId: req.params.id,
        reviewerId: scope.principalId,
        reviewerClearance: principal.clearance,
        verdict: String(req.body.verdict || '') as 'agree' | 'disagree' | 'pass' | 'fail',
        notes: req.body.notes == null ? undefined : String(req.body.notes),
        correlationId,
      });
      res.json({ sample });
    } catch (error) { next(error); }
  });

  app.post(['/api/v1/eval/experiments', '/api/v1/experiments'], (req, res, next) => {
    try {
      const { scope, principal, correlationId } = context(res);
      if (!hasAdminRole(principal)) {
        res.status(403).type('application/problem+json').json(problem(
          403, 'ADMIN_REQUIRED', 'Administrator role required',
          'Experiment creation requires an admin role.', correlationId,
        ));
        return;
      }
      const experiment = createExperiment({
        tenantId: scope.tenantId,
        name: String(req.body.name || ''),
        parameter: String(req.body.config_parameter ?? req.body.parameter ?? ''),
        armA: req.body.arm_a_value ?? req.body.arm_a ?? req.body.control,
        armB: req.body.arm_b_value ?? req.body.arm_b ?? req.body.treatment,
        trafficPercentage: req.body.traffic_percentage == null ? undefined : Number(req.body.traffic_percentage),
        armBPercentage: req.body.arm_b_percentage == null ? undefined : Number(req.body.arm_b_percentage),
        guardrailLatencyMs: req.body.guardrail_latency_ms == null ? undefined : Number(req.body.guardrail_latency_ms),
        createdBy: scope.principalId,
        correlationId,
      });
      res.status(201).json({ experiment });
    } catch (error) { next(error); }
  });

  const startEvaluationExperiment = (req: Request, res: Response, next: NextFunction) => {
    try {
      const { scope, principal, correlationId } = context(res);
      if (!hasAdminRole(principal)) {
        res.status(403).type('application/problem+json').json(problem(
          403, 'ADMIN_REQUIRED', 'Administrator role required',
          'Experiment start requires an admin role.', correlationId,
        ));
        return;
      }
      res.json({ experiment: startExperiment({ tenantId: scope.tenantId, experimentId: String(req.params.id),
        principalId: scope.principalId, correlationId }) });
    } catch (error) { next(error); }
  };
  app.post(['/api/v1/eval/experiments/:id/start', '/api/v1/experiments/:id/start'], startEvaluationExperiment);

  const stopEvaluationExperiment = (req: Request, res: Response, next: NextFunction) => {
    try {
      const { scope, principal, correlationId } = context(res);
      if (!hasAdminRole(principal)) {
        res.status(403).type('application/problem+json').json(problem(
          403, 'ADMIN_REQUIRED', 'Administrator role required',
          'Experiment stop requires an admin role.', correlationId,
        ));
        return;
      }
      res.json({ experiment: stopExperiment({
        tenantId: scope.tenantId,
        experimentId: String(req.params.id),
        principalId: scope.principalId,
        reason: String(req.body.reason || 'Stopped by administrator'),
        correlationId,
      }) });
    } catch (error) { next(error); }
  };
  app.post(['/api/v1/eval/experiments/:id/stop', '/api/v1/experiments/:id/stop'], stopEvaluationExperiment);

  const evaluationExperimentResults = (req: Request, res: Response, next: NextFunction) => {
    try {
      const { scope, principal, correlationId } = context(res);
      if (!hasCuratorRole(principal)) {
        res.status(403).type('application/problem+json').json(problem(
          403, 'CURATOR_REQUIRED', 'Curator role required',
          'Experiment results require the knowledge-curator or admin role.', correlationId,
        ));
        return;
      }
      res.json({ results: getExperimentResults({ tenantId: scope.tenantId, experimentId: String(req.params.id) }) });
    } catch (error) { next(error); }
  };
  app.get(['/api/v1/eval/experiments/:id/results', '/api/v1/experiments/:id/results'], evaluationExperimentResults);

  app.post('/api/v1/judges', (req, res, next) => {
    try {
      const { scope, principal, correlationId } = context(res);
      if (!hasAdminRole(principal)) {
        res.status(403).type('application/problem+json').json(problem(
          403, 'ADMIN_REQUIRED', 'Administrator role required', 'Judge registration requires an admin role.', correlationId,
        ));
        return;
      }
      const judge = registerJudge({
        tenantId: scope.tenantId,
        name: String(req.body.name || ''),
        rubricVersion: String(req.body.rubric_version || req.body.rubricVersion || ''),
        modelVersion: String(req.body.model_version || req.body.modelVersion || ''),
        principalId: scope.principalId,
        correlationId,
        judgeId: req.body.id == null ? undefined : String(req.body.id),
      });
      res.status(201).json({ judge });
    } catch (error) { next(error); }
  });

  app.post('/api/v1/judges/:id/calibrate', (req, res, next) => {
    try {
      const { scope, principal, correlationId } = context(res);
      if (!hasCuratorRole(principal)) {
        res.status(403).type('application/problem+json').json(problem(
          403, 'CURATOR_REQUIRED', 'Curator role required',
          'Judge calibration requires the knowledge-curator or admin role.', correlationId,
        ));
        return;
      }
      const calibration = calibrateJudge({
        tenantId: scope.tenantId,
        judgeId: req.params.id,
        humanLabels: req.body.human_labels ?? req.body.humanLabels,
        judgeLabels: req.body.judge_labels ?? req.body.judgeLabels,
        calibratedBy: scope.principalId,
        correlationId,
      });
      res.json({ calibration });
    } catch (error) { next(error); }
  });

  app.get('/api/v1/datasets', (req, res) => {
    const { scope } = context(res);
    const name = req.query.name ? String(req.query.name) : undefined;
    const datasets = listDatasetVersions(scope.tenantId, name);
    res.json({ total: datasets.length, datasets });
  });

  app.post('/api/v1/datasets', (req, res, next) => {
    try {
      const { scope, principal, correlationId } = context(res);
      if (!principal.roles.includes('knowledge-admin')) {
        res.status(403).type('application/problem+json').json(problem(
          403, 'ADMIN_REQUIRED', 'Administrator role required',
          'Dataset registration requires the knowledge-admin role.', correlationId,
        ));
        return;
      }
      const dataset = registerDatasetVersion({
        tenantId: scope.tenantId,
        principal,
        correlationId,
        name: String(req.body.name || ''),
        datasetType: String(req.body.dataset_type ?? req.body.type ?? ''),
        owner: String(req.body.owner || ''),
        requirementIds: req.body.requirement_ids ?? req.body.requirements ?? req.body.linked_requirement_ids,
        testIds: req.body.test_ids ?? req.body.tests ?? req.body.linked_test_ids,
        content: req.body.content ?? req.body.items ?? req.body.dataset ?? [],
        privacyReview: req.body.privacy_review === undefined ? undefined : String(req.body.privacy_review),
        approvalHistoryRef: req.body.approval_history_ref === undefined
          ? undefined
          : String(req.body.approval_history_ref),
      });
      res.status(201).json(dataset);
    } catch (error) { next(error); }
  });

  app.post('/api/v1/datasets/:name/:version/approve', (req, res, next) => {
    try {
      const { scope, principal, correlationId } = context(res);
      const dataset = approveDatasetVersion({
        tenantId: scope.tenantId,
        principal,
        correlationId,
        name: req.params.name,
        version: Number(req.params.version),
        reason: String(req.body.reason || 'Dataset version reviewed and approved.'),
      });
      res.json(dataset);
    } catch (error) { next(error); }
  });

  app.post('/api/v1/datasets/:name/candidates', (req, res, next) => {
    try {
      const { scope, principal, correlationId } = context(res);
      if (!hasCuratorRole(principal)) {
        res.status(403).type('application/problem+json').json(problem(
          403, 'CURATOR_REQUIRED', 'Curator role required',
          'Dataset promotion candidates require the knowledge-curator or admin role.', correlationId,
        ));
        return;
      }
      const candidates = attachDatasetCandidates({
        tenantId: scope.tenantId,
        datasetName: req.params.name,
        feedbackIds: req.body.feedback_ids ?? req.body.feedbackIds,
        principalId: scope.principalId,
        correlationId,
      });
      res.status(201).json({ total: candidates.length, candidates });
    } catch (error) { next(error); }
  });

  app.get('/api/v1/datasets/:name/candidates', (req, res) => {
    const { scope } = context(res);
    const candidates = listDatasetCandidates(scope.tenantId, req.params.name);
    res.json({ total: candidates.length, candidates });
  });

  app.get('/api/v1/datasets/:name/active', (req, res) => {
    const { scope, correlationId } = context(res);
    const dataset = getActiveDataset(scope.tenantId, req.params.name);
    if (!dataset) {
      res.status(404).type('application/problem+json').json(problem(
        404, 'DATASET_NOT_FOUND', 'Dataset not found', 'No active dataset version was found.', correlationId,
      ));
      return;
    }
    res.json(dataset);
  });

  app.get('/api/v1/datasets/:name', (req, res) => {
    const { scope, correlationId } = context(res);
    const dataset = getActiveDataset(scope.tenantId, req.params.name);
    if (!dataset) {
      res.status(404).type('application/problem+json').json(problem(
        404, 'DATASET_NOT_FOUND', 'Dataset not found', 'No active dataset version was found.', correlationId,
      ));
      return;
    }
    res.json(dataset);
  });

  app.get('/api/v1/webhooks', (_req, res) => {
    const { scope, principal, correlationId } = context(res);
    if (!principal.roles.includes('knowledge-admin')) {
      res.status(403).type('application/problem+json').json(problem(
        403, 'ADMIN_REQUIRED', 'Administrator role required',
        'Webhook inspection requires the knowledge-admin role.', correlationId,
      ));
      return;
    }
    const rows = getDb().prepare('SELECT * FROM webhooks WHERE tenant_id = ? ORDER BY created_at DESC')
      .all(scope.tenantId) as JsonRecord[];
    const webhooks = rows.map((row) => ({
      ...row,
      secret_ref: decryptTenantSecret(scope.tenantId, String(row.secret_ref || '')),
      enabled: Boolean(row.enabled),
      event_types: stringList(storedJson(row.event_types_json, [])),
      event_type_filter: stringList(storedJson(row.event_types_json, [])),
      event_types_json: undefined,
    }));
    res.json({ total: webhooks.length, webhooks });
  });

  app.post('/api/v1/webhooks', (req, res) => {
    const { scope, principal, correlationId } = context(res);
    if (!principal.roles.includes('knowledge-admin')) {
      res.status(403).type('application/problem+json').json(problem(
        403, 'ADMIN_REQUIRED', 'Administrator role required',
        'Webhook registration requires the knowledge-admin role.', correlationId,
      ));
      return;
    }
    const endpointUrl = String(req.body.endpoint_url ?? req.body.url ?? '').trim();
    const secretRef = String(req.body.secret_ref ?? req.body.secret_reference ?? '').trim();
    let validUrl = false;
    try { validUrl = ['http:', 'https:'].includes(new URL(endpointUrl).protocol); } catch { validUrl = false; }
    if (!validUrl) {
      res.status(400).type('application/problem+json').json(problem(
        400, 'WEBHOOK_URL_INVALID', 'Invalid webhook URL', 'endpoint_url must be an absolute HTTP or HTTPS URL.', correlationId,
      ));
      return;
    }
    if (!secretRef) {
      res.status(400).type('application/problem+json').json(problem(
        400, 'WEBHOOK_SECRET_REF_REQUIRED', 'Webhook secret reference required', 'secret_ref is required.', correlationId,
      ));
      return;
    }
    const rawFilter = req.body.event_types ?? req.body.event_type_filter ?? req.body.events ?? [];
    const eventTypes = stringList(rawFilter);
    if (rawFilter != null && rawFilter !== '' && !Array.isArray(rawFilter) && typeof rawFilter !== 'string') {
      res.status(400).type('application/problem+json').json(problem(
        400, 'WEBHOOK_EVENT_FILTER_INVALID', 'Invalid webhook event filter', 'event_types must be an array of event names.', correlationId,
      ));
      return;
    }
    const webhookId = id('whk');
    const createdAt = nowIso();
    const protectedSecret = encryptTenantSecret(scope.tenantId, secretRef);
    const enabled = req.body.enabled === undefined ? true : req.body.enabled;
    if (typeof enabled !== 'boolean') {
      res.status(400).type('application/problem+json').json(problem(
        400, 'WEBHOOK_ENABLED_INVALID', 'Invalid webhook state', 'enabled must be a boolean.', correlationId,
      ));
      return;
    }
    getDb().prepare(`INSERT INTO webhooks
      (id, tenant_id, endpoint_url, secret_ref, secret_key_version, event_types_json, enabled,
       created_by, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(webhookId, scope.tenantId, endpointUrl, protectedSecret.ciphertext, protectedSecret.keyVersion,
        JSON.stringify(eventTypes), enabled ? 1 : 0,
        scope.principalId, createdAt, createdAt);
    appendAudit({
      tenantId: scope.tenantId,
      principalId: scope.principalId,
      action: 'webhook.register',
      resourceType: 'webhook',
      resourceId: webhookId,
      correlationId,
      details: { endpoint_url: endpointUrl, secret_ref_encrypted: true,
        key_version: protectedSecret.keyVersion, event_types: eventTypes, enabled },
    });
    res.status(201).json({
      id: webhookId, tenant_id: scope.tenantId, endpoint_url: endpointUrl, secret_ref: secretRef,
      event_types: eventTypes, event_type_filter: eventTypes, enabled, created_by: scope.principalId,
      created_at: createdAt, updated_at: createdAt,
    });
  });

  app.get('/api/v1/events', (req, res) => {
    const { scope, correlationId } = context(res);
    const limitValue = Number(req.query.limit ?? 100);
    if (!Number.isSafeInteger(limitValue) || limitValue < 1 || limitValue > 1_000) {
      res.status(400).type('application/problem+json').json(problem(
        400, 'EVENT_LIMIT_INVALID', 'Invalid event limit', 'limit must be an integer from 1 to 1000.', correlationId,
      ));
      return;
    }
    const clauses = ['tenant_id = ?', 'published_at IS NULL'];
    const params: Array<string | number> = [scope.tenantId];
    if (req.query.event_type !== undefined) { clauses.push('event_type = ?'); params.push(String(req.query.event_type)); }
    if (req.query.since !== undefined) {
      const since = String(req.query.since);
      if (Number.isNaN(Date.parse(since))) {
        res.status(400).type('application/problem+json').json(problem(
          400, 'EVENT_SINCE_INVALID', 'Invalid event cursor', 'since must be a valid date-time.', correlationId,
        ));
        return;
      }
      clauses.push('created_at > ?');
      params.push(since);
    }
    params.push(limitValue);
    const rows = getDb().prepare(`SELECT * FROM outbox WHERE ${clauses.join(' AND ')}
      ORDER BY created_at DESC, id DESC LIMIT ?`).all(...params) as JsonRecord[];
    const events = rows.map((row) => ({
      id: row.id,
      tenant_id: row.tenant_id,
      event_type: row.event_type,
      aggregate_id: row.aggregate_id,
      payload: storedJson(row.payload_json, {}),
      attempt_count: Number(row.attempt_count || 0),
      created_at: row.created_at,
    }));
    if (String(req.header('accept') || '').toLocaleLowerCase().includes('text/event-stream')) {
      res.status(200);
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache');
      for (const event of events) {
        res.write(`id: ${String(event.id)}\n`);
        res.write(`event: ${String(event.event_type)}\n`);
        res.write(`data: ${JSON.stringify(event)}\n\n`);
      }
      res.end();
      return;
    }
    res.json({ total: events.length, events });
  });

  app.post('/api/v1/documents/bulk-delete', (req, res, next) => {
    try {
      const { scope, principal, correlationId } = context(res);
      if (!hasAdminRole(principal)) {
        res.status(403).type('application/problem+json').json(problem(
          403, 'ADMIN_REQUIRED', 'Administrator role required', 'Bulk document deletion requires an administrator.', correlationId,
        ));
        return;
      }
      const documentIds = normalizedDocumentIds(req.body.document_ids ?? req.body.ids);
      requireActiveDocuments(scope.tenantId, documentIds);
      for (const documentId of documentIds) {
        const hold = getActiveLegalHold(scope.tenantId, 'document', documentId);
        if (!hold) continue;
        recordLegalHoldBlock({
          tenantId: scope.tenantId,
          targetType: 'document',
          targetId: documentId,
          holdId: hold.id,
          principalId: scope.principalId,
          correlationId,
          operation: 'bulk_document_delete',
        });
        throw new EnterpriseError(409, 'LEGAL_HOLD_ACTIVE', 'A requested document has an active legal hold.', 'Legal hold active');
      }
      if (documentIds.length > config.bulkDeleteDualControlThreshold) {
        const approval = createDualControlApproval({
          tenantId: scope.tenantId,
          requestedBy: principal,
          requestType: 'manual',
          riskLevel: 'R3',
          summary: `Delete ${documentIds.length} documents.`,
          action: {
            kind: 'bulk_document_delete', document_ids: documentIds,
            threshold: config.bulkDeleteDualControlThreshold,
            toolName: 'documents.bulk_delete', toolVersion: '1.0.0',
            argumentsHash: bulkDeleteArgumentsHash(documentIds), target: documentIds, sessionId: null,
          },
          diff: { operation: 'delete', document_ids: documentIds },
          preview: { total: documentIds.length, threshold: config.bulkDeleteDualControlThreshold, dual_control: true },
          correlationId,
        });
        appendAudit({
          tenantId: scope.tenantId,
          principalId: scope.principalId,
          action: 'document.bulk_delete.request',
          resourceType: 'document_set',
          resourceId: approval.id,
          correlationId,
          details: { approval_id: approval.id, document_ids: documentIds,
            threshold: config.bulkDeleteDualControlThreshold, dual_control: true },
        });
        res.status(202).json({
          status: 'approval_required',
          approval_id: approval.id,
          total: documentIds.length,
          threshold: config.bulkDeleteDualControlThreshold,
          approval,
        });
        return;
      }
      const results = documentIds.map((documentId) => deleteDocumentCascade({
        tenantId: scope.tenantId,
        documentId,
        principalId: scope.principalId,
        correlationId,
        reason: 'manual',
      }));
      appendAudit({
        tenantId: scope.tenantId,
        principalId: scope.principalId,
        action: 'document.bulk_delete',
        resourceType: 'document_set',
        correlationId,
        details: { document_ids: documentIds, total: results.length, dual_control: false,
          threshold: config.bulkDeleteDualControlThreshold },
      });
      res.json({ status: 'deleted', total: results.length, document_ids: documentIds, results });
    } catch (error) { next(error); }
  });

  app.get('/api/v1/documents', (req, res, next) => {
    const { scope } = context(res);
    try { res.json(listDocumentPage(scope, { collectionId: req.query.collection ? String(req.query.collection) : undefined,
      query: req.query.q ? String(req.query.q) : undefined, status: req.query.status ? String(req.query.status) : undefined,
      limit: req.query.limit === undefined ? undefined : Number(req.query.limit), cursor: req.query.cursor ? String(req.query.cursor) : undefined })); }
    catch (error) { next(error); }
  });

  app.get('/api/v1/documents/:id', (req, res) => {
    const { scope, correlationId } = context(res);
    const row = getDb().prepare('SELECT * FROM documents WHERE id = ? AND tenant_id = ?').get(req.params.id, scope.tenantId) as JsonRecord | undefined;
    if (!row || !resourceVisible(scope, row)) { const notFound = indistinguishableNotFound(); res.status(notFound.status).json(notFound.body); return; }
    const versionRows = getDb().prepare(`SELECT id, version, content_hash, parser_id, parser_version,
      ocr_confidence, ocr_regions, created_at FROM document_versions WHERE document_id = ? ORDER BY version DESC`)
      .all(String(row.id)) as JsonRecord[];
    const versions = versionRows.filter(version => verifiedSourceVersionReadable(scope, String(version.id), 0, true)).map((version) => ({
      ...version,
      ocr_regions: JSON.parse(String(version.ocr_regions || '[]')),
    }));
    const fragments = getDb().prepare(`SELECT id, ordinal, heading, content, location, token_count,
      analyzer_id, analyzer_version, embedding_version FROM fragments WHERE tenant_id=? AND document_id=? AND version_id IN
        (SELECT id FROM document_versions WHERE tenant_id=? AND document_id=? AND version=?) ORDER BY ordinal`)
      .all(scope.tenantId, String(row.id), scope.tenantId, String(row.id), Number(row.current_version));
    const sensitivityFindings = getDb().prepare(`SELECT s.id, s.fragment_id, s.category, s.pattern_name, s.masked_sample, s.created_at, f.version_id
      FROM sensitivity_findings s JOIN fragments f ON f.tenant_id=s.tenant_id AND f.id=s.fragment_id
      WHERE s.tenant_id = ? AND s.document_id = ? ORDER BY s.created_at, s.id`)
      .all(scope.tenantId, String(row.id)).filter(item => verifiedSourceVersionReadable(scope, String(item.version_id), 0, true))
      .map(({version_id: _version, ...item}) => item);
    appendAudit({ tenantId: scope.tenantId, principalId: scope.principalId, action: 'document.read', resourceType: 'document', resourceId: String(row.id), correlationId, details: { versionCount: (versions as unknown[]).length } });
    const affectedPages = getDb().prepare(`SELECT DISTINCT p.id,p.title,p.status,p.stale,p.security_label,p.evidence_ids_json FROM materialized_pages p
      JOIN json_each(p.evidence_ids_json) refs JOIN evidence e ON e.id=refs.value AND e.tenant_id=p.tenant_id
      WHERE p.tenant_id=? AND e.document_id=?`).all(scope.tenantId, String(row.id)) as JsonRecord[];
    res.json({ ...row, can_delete: hasCuratorRole(context(res).principal), can_update: hasCuratorRole(context(res).principal),
      versions, fragments, affected_pages: affectedPages.filter((page) =>
        AuthorizationService.canRead(scope, { tenantId: scope.tenantId, securityLabel: String(page.security_label) })
        && (JSON.parse(String(page.evidence_ids_json)) as string[]).every((evidenceId) => evidenceVisible(scope, evidenceId)))
        .map(({ evidence_ids_json: _evidence, security_label: _security, ...page }) => page),
      sensitivity_findings: sensitivityFindings, resource_uri: `pkp://document/${row.id}` });
  });

  app.get('/api/v1/documents/:id/versions/:version', (req, res, next) => {
    try { res.json(readDocumentVersion(context(res).scope, { document_id: String(req.params.id), version: Number(req.params.version) })); }
    catch (error) { next(error); }
  });

  app.post('/api/v1/documents/:id/versions', upload.single('file'), async (req, res, next) => {
    try {
      const { scope, principal, correlationId } = context(res);
      if (!hasCuratorRole(principal)) { res.status(403).json(problem(403, 'CURATOR_REQUIRED', 'Curator required', '문서 갱신에는 지식 관리자 권한이 필요합니다.', correlationId)); return; }
      const document = getDb().prepare('SELECT * FROM documents WHERE tenant_id=? AND id=?').get(scope.tenantId, String(req.params.id)) as JsonRecord | undefined;
      if (!document || !resourceVisible(scope, document)) { res.status(404).json(problem(404, 'RESOURCE_NOT_FOUND', 'Not found', '문서를 찾을 수 없습니다.', correlationId)); return; }
      if (!req.file) { res.status(400).json(problem(400, 'FILE_REQUIRED', 'File required', '새 버전 파일을 선택하세요.', correlationId)); return; }
      const reservation = quotaService.reserveStorage(scope.tenantId, req.file.size);
      try {
        const result = await ingestDocument({ tenantId: scope.tenantId, principalId: scope.principalId, documentId: String(document.id),
          expectedVersion: Number(req.body.base_version), accessScope: scope, actingPrincipal: principal, allowRestore: false, title: String(document.title),
          collectionId: String(document.collection_id), projectId: document.project_id ? String(document.project_id) : undefined,
          securityLabel: document.security_label as SecurityLabel, author: String(document.author), language: String(document.language),
          filename: req.file.originalname, mimeType: req.file.mimetype, buffer: req.file.buffer });
        const version = getDb().prepare('SELECT version FROM document_versions WHERE tenant_id=? AND id=?').get(scope.tenantId, result.versionId);
        appendAudit({ tenantId: scope.tenantId, principalId: scope.principalId, action: 'document.update', resourceType: 'document', resourceId: result.documentId,
          correlationId, details: { baseVersion: Number(req.body.base_version), version: version?.version, contentHash: result.contentHash, status: result.status } });
        res.status(result.status === 'duplicate' ? 200 : 201).json({ ...result, version: version?.version });
      } finally { quotaService.releaseStorageReservation(scope.tenantId, reservation); }
    } catch (error) { next(error); }
  });

  app.delete('/api/v1/documents/:id', (req, res, next) => {
    try {
      const { scope, principal, correlationId } = context(res);
      const row = getDb().prepare('SELECT * FROM documents WHERE id = ? AND tenant_id = ?')
        .get(req.params.id, scope.tenantId) as JsonRecord | undefined;
      if (!row || !resourceVisible(scope, row)) {
        const notFound = indistinguishableNotFound();
        res.status(notFound.status).json(notFound.body);
        return;
      }
      if (!hasCuratorRole(principal)) {
        res.status(403).json(problem(403, 'CURATOR_REQUIRED', 'Curator role required', '문서 삭제는 지식 관리자만 할 수 있습니다.', correlationId));
        return;
      }
      const result = deleteDocumentCascade({
        tenantId: scope.tenantId,
        documentId: req.params.id,
        principalId: scope.principalId,
        correlationId,
        reason: 'manual',
      });
      res.json(result);
    } catch (error) { next(error); }
  });

  app.post('/api/v1/reprocess', async (req, res, next) => {
    try {
      const { scope, principal, correlationId } = context(res);
      if (!principal.roles.some((role) => ['knowledge-curator', 'knowledge-admin'].includes(role))) {
        res.status(403).type('application/problem+json').json(problem(403, 'CURATOR_REQUIRED', 'Curator role required',
          'Incremental reprocessing requires a knowledge curator.', correlationId));
        return;
      }
      const reprocessScope = String(req.body.scope || '').trim();
      const version = String(req.body.version || '').trim();
      const collectionId = req.body.collection_id == null ? undefined : String(req.body.collection_id).trim();
      if (!['parser', 'embedding', 'ontology'].includes(reprocessScope)) {
        res.status(400).type('application/problem+json').json(problem(400, 'REPROCESS_SCOPE_INVALID', 'Invalid reprocess scope',
          'scope must be parser, embedding, or ontology.', correlationId));
        return;
      }
      if (!version || version.length > 120) {
        res.status(400).type('application/problem+json').json(problem(400, 'REPROCESS_VERSION_INVALID', 'Invalid processing version',
          'version must be a non-empty string of at most 120 characters.', correlationId));
        return;
      }
      if (collectionId && reprocessScope !== 'ontology') {
        res.status(400).type('application/problem+json').json(problem(400, 'REPROCESS_COLLECTION_SCOPE_INVALID', 'Invalid collection scope',
          'collection_id can be used with ontology reprocessing only.', correlationId));
        return;
      }
      if (collectionId && !ontologyPackCollectionVisible(scope, { collection_id: collectionId })) {
        res.status(404).type('application/problem+json').json(problem(404, 'COLLECTION_NOT_FOUND', 'Collection unavailable',
          'The selected collection is not available in the current access scope.', correlationId));
        return;
      }
      const result = await reprocessDocuments({
        tenantId: scope.tenantId, scope: reprocessScope as ReprocessScope, version, collectionId,
      });
      appendAudit({
        tenantId: scope.tenantId,
        principalId: scope.principalId,
        action: 'document.reprocess',
        resourceType: 'processing-stage',
        resourceId: reprocessScope,
        correlationId,
        details: { ...result },
      });
      res.json(result);
    } catch (error) { next(error); }
  });

  app.post('/api/v1/documents', upload.single('file'), async (req, res, next) => {
    try {
      const { scope, principal, correlationId } = context(res);
      if (!req.file) { res.status(400).json(problem(400, 'FILE_REQUIRED', 'File required', '수집할 파일을 선택하세요.', correlationId)); return; }
      const reservationId = quotaService.reserveStorage(scope.tenantId, req.file.size);
      try {
        const result = await ingestDocument({
          tenantId: scope.tenantId, principalId: scope.principalId, accessScope: scope, actingPrincipal: principal, allowRestore: hasCuratorRole(principal), title: String(req.body.title || req.file.originalname),
          filename: req.file.originalname, mimeType: req.file.mimetype, buffer: req.file.buffer,
          collectionId: String(req.body.collection_id || principal.collectionIds[0] || 'col_uploads'),
          projectId: req.body.project_id ? String(req.body.project_id) : undefined,
          securityLabel: req.body.security_label || 'internal', author: String(req.body.author || principal.displayName),
          bulk: req.body.bulk === 'true',
        });
        appendAudit({ tenantId: scope.tenantId, principalId: scope.principalId, action: 'document.ingest', resourceType: 'document', resourceId: result.documentId, correlationId, details: { status: result.status, contentHash: result.contentHash, fragmentCount: result.fragmentCount } });
        res.status(result.status === 'duplicate' ? 200 : 201).json(result);
      } finally {
        quotaService.releaseStorageReservation(scope.tenantId, reservationId);
      }
    } catch (error) { next(error); }
  });

  app.post('/api/v1/documents/bulk', upload.array('files', 100), async (req, res, next) => {
    try {
      const { scope, principal, correlationId } = context(res);
      const files = (req.files || []) as Express.Multer.File[];
      const reservationId = quotaService.reserveStorage(scope.tenantId, files.reduce((total, file) => total + file.size, 0));
      try {
        const results: JsonRecord[] = [];
        for (const [index, file] of files.entries()) {
          try {
            const value = await ingestDocument({ tenantId: scope.tenantId, principalId: scope.principalId, accessScope: scope, allowRestore: hasCuratorRole(principal), title: file.originalname, filename: file.originalname, mimeType: file.mimetype, buffer: file.buffer, collectionId: String(req.body.collection_id || principal.collectionIds[0]), securityLabel: req.body.security_label || 'internal', bulk: true });
            results.push({ filename: file.originalname, ...value });
          } catch (error) { results.push({ filename: file.originalname, status: 'failed', error: error instanceof Error ? error.message : String(error) }); }
          if ((index + 1) % 10 === 0) await new Promise<void>((resolve) => setImmediate(resolve));
        }
        appendAudit({ tenantId: scope.tenantId, principalId: scope.principalId, action: 'document.bulk_ingest', resourceType: 'job', correlationId, details: { total: files.length, failed: results.filter((value) => value.status === 'failed').length } });
        res.status(202).json({ total: files.length, completed: results.filter((value) => value.status !== 'failed').length, failed: results.filter((value) => value.status === 'failed').length, results });
      } finally {
        quotaService.releaseStorageReservation(scope.tenantId, reservationId);
      }
    } catch (error) { next(error); }
  });

  app.get('/api/v1/ontology/extensions', (req, res) => {
    const { scope, principal } = context(res);
    if (!hasCuratorRole(principal)) {
      res.status(403).json(problem(403, 'CURATOR_REQUIRED', 'Curator role required',
        'Ontology change history requires a curator or administrator.'));
      return;
    }
    const scopeType = req.query.scope_type ? String(req.query.scope_type) : undefined;
    if ((scopeType && !['tenant', 'package'].includes(scopeType)) || (scopeType === 'tenant' && req.query.package_id)) {
      res.status(400).json(problem(400, 'ONTOLOGY_EXTENSION_SCOPE_INVALID', 'Invalid scope',
        'Use tenant or package scope; package_id cannot be combined with tenant scope.'));
      return;
    }
    const packageId = req.query.package_id ? String(req.query.package_id) : undefined;
    const pack = packageId ? getOntologyPack(scope.tenantId, packageId) : undefined;
    if (packageId && !ontologyPackCollectionVisible(scope, pack)) {
      res.status(404).json(problem(404, 'ONTOLOGY_PACK_NOT_FOUND', 'Ontology pack unavailable',
        'The ontology pack is not available in the current access scope.'));
      return;
    }
    res.json(listOntologyExtensions(scope.tenantId, {
      scopeType,
      packageId,
      visibleCollectionIds: scope.pushdown.collectionIds,
    }));
  });

  app.post('/api/v1/ontology/extensions', async (req, res, next) => {
    try {
      const { scope, principal, correlationId } = context(res);
      if (!hasCuratorRole(principal)) {
        res.status(403).type('application/problem+json').json(problem(
          403, 'CURATOR_REQUIRED', 'Curator role required',
          'Ontology extensions, including domain tool aliases, require a curator or administrator.', correlationId,
        ));
        return;
      }
      const retry = req.body && typeof req.body === 'object' && typeof req.body.approval_id === 'string'
        && Object.keys(req.body).every((key) => key === 'approval_id');
      const result = proposeOntologyExtension(scope.tenantId, principal, req.body, correlationId);
      const extension = result.extension as JsonRecord | undefined;
      const relationSync = extension?.status === 'applied'
        ? await syncOntologyRelations(scope.tenantId, String(extension.package_id || result.package_id || '') || undefined)
        : undefined;
      res.status(extension?.status === 'pending_review' ? 202 : retry ? 200 : 201).json({
        ...result, ...(relationSync ? { relation_sync: relationSync } : {}),
      });
    } catch (error) { next(error); }
  });

  app.post('/api/v1/ontology/rollback', async (req, res, next) => {
    try {
      const { scope, principal, correlationId } = context(res);
      if (!hasCuratorRole(principal)) {
        res.status(403).type('application/problem+json').json(problem(
          403, 'CURATOR_REQUIRED', 'Curator role required',
          'Ontology rollback requires a curator or administrator.', correlationId,
        ));
        return;
      }
      const approvalId = String(req.body.approval_id || '').trim();
      if (approvalId) {
        const result = finalizeOntologyApproval(scope.tenantId, approvalId, principal.principalId, correlationId, scope);
        if (!result) throw new OntologyError(404, 'ONTOLOGY_APPROVAL_NOT_FOUND', 'The approval is not bound to an ontology change.');
        const extension = result.extension as JsonRecord | undefined;
        const relationSync = extension?.status === 'applied'
          ? await syncOntologyRelations(scope.tenantId,
            extension.scope_type === 'package' ? String(extension.package_id || '') || undefined : undefined)
          : undefined;
        res.json({ ...result, ...(relationSync ? { relation_sync: relationSync } : {}) });
        return;
      }
      const targetVersion = String(req.body.target_version || req.body.version || '').trim();
      res.status(202).json(proposeOntologyRollback(scope.tenantId, targetVersion, principal, correlationId));
    } catch (error) { next(error); }
  });

  app.get('/api/v1/entities', (req, res) => {
    const { scope } = context(res);
    const rows = getDb().prepare('SELECT * FROM entities WHERE tenant_id = ? ORDER BY type, name').all(scope.tenantId) as JsonRecord[];
    const entities = rows.filter((row) => resourceVisible(scope, row))
      .filter((row) => !req.query.type || row.type === req.query.type)
      .map((row) => ({ ...row, identity_kind:entityIdentityKind(row),aliases: JSON.parse(String(row.aliases_json)), properties: JSON.parse(String(row.properties_json || '{}')) }));
    res.json({ total: entities.length, entities });
  });

  app.get('/api/v1/entities/resolve', (req, res) => {
    const { scope } = context(res);
    const query = String(req.query.q || '').normalize('NFKC').toLocaleLowerCase().replace(/\s+/g, '').trim();
    if (!query) { res.status(400).json(problem(400, 'QUERY_REQUIRED', 'Query required', '해소할 Entity 이름이나 별칭이 필요합니다.')); return; }
    const rows = getDb().prepare('SELECT * FROM entities WHERE tenant_id = ?').all(scope.tenantId) as JsonRecord[];
    const candidates = rows.filter((row) => resourceVisible(scope, row)).map((row) => {
      const names = [String(row.name), ...(JSON.parse(String(row.aliases_json)) as string[])];
      const normalized = names.map((name) => name.normalize('NFKC').toLocaleLowerCase().replace(/\s+/g, ''));
      const exact = normalized.includes(query);
      const containment = normalized.some((name) => name.includes(query) || query.includes(name));
      const queryChars = new Set(query);
      const overlap = Math.max(...normalized.map((name) => [...new Set(name)].filter((character) => queryChars.has(character)).length / Math.max(queryChars.size, new Set(name).size)), 0);
      const score = exact ? 1 : containment ? 0.9 : overlap * 0.75;
      return { id: row.id, name: row.name, type: row.type, aliases: names.slice(1), score: Number(score.toFixed(4)), decision: score >= .97 ? 'auto-link' : score >= .6 ? 'review' : 'separate' };
    }).filter((candidate) => candidate.score >= .25).sort((left, right) => right.score - left.score).slice(0, 20);
    res.json({ query: req.query.q, candidates, merge_policy: { auto_link_at: .97, manual_review_at: .6, preserve_separate_below: .6 } });
  });

  app.post('/api/v1/entities/merge', (req, res) => {
    const { scope, principal, correlationId } = context(res);
    if (!principal.roles.some((role) => ['knowledge-curator', 'knowledge-admin'].includes(role))) { res.status(403).json(problem(403, 'CURATOR_REQUIRED', 'Curator role required', 'Entity 병합에는 knowledge-curator 역할이 필요합니다.', correlationId)); return; }
    const canonicalId = String(req.body.canonical_id || '');
    const duplicateId = String(req.body.duplicate_id || '');
    if (!canonicalId || !duplicateId || canonicalId === duplicateId) { res.status(400).json(problem(400, 'MERGE_TARGET_INVALID', 'Invalid merge target', '서로 다른 canonical_id와 duplicate_id가 필요합니다.', correlationId)); return; }
    const canonical = getDb().prepare('SELECT * FROM entities WHERE tenant_id = ? AND id = ?').get(scope.tenantId, canonicalId) as JsonRecord | undefined;
    const duplicate = getDb().prepare('SELECT * FROM entities WHERE tenant_id = ? AND id = ?').get(scope.tenantId, duplicateId) as JsonRecord | undefined;
    if (!canonical || !duplicate || !entityReadableForReview(scope, canonical) || !entityReadableForReview(scope, duplicate)) {
      const notFound = indistinguishableNotFound(); res.status(notFound.status).json(notFound.body); return;
    }
    const kind = entityIdentityKind(canonical);
    if (kind !== entityIdentityKind(duplicate) || kind === 'unresolved' || kind === 'instance') {
      res.status(422).json(problem(422, 'MERGE_IDENTITY_INVALID', 'Incompatible entity identities',
        '식별 종류가 다른 개체는 병합할 수 없습니다. 미확정 이름과 등록된 실제 개체는 원천 ID 등록 절차를 이용하세요.', correlationId));
      return;
    }
    if (!entityVisible(scope, canonical) || !entityVisible(scope, duplicate)) {
      const notFound = indistinguishableNotFound(); res.status(notFound.status).json(notFound.body); return;
    }
    const aliases = [...new Set([...(JSON.parse(String(canonical.aliases_json)) as string[]), String(duplicate.name), ...(JSON.parse(String(duplicate.aliases_json)) as string[])])];
    getDb().exec('BEGIN');
    try {
      getDb().prepare('UPDATE entities SET aliases_json = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(aliases), nowIso(), canonicalId);
      for (const alias of aliases) getDb().prepare('INSERT OR IGNORE INTO entity_aliases (tenant_id, entity_id, alias, normalized_alias) VALUES (?, ?, ?, ?)')
        .run(scope.tenantId, canonicalId, alias, alias.normalize('NFKC').toLocaleLowerCase().replace(/\s+/g, ''));
      getDb().prepare('UPDATE relations SET source_id = ? WHERE tenant_id = ? AND source_id = ?').run(canonicalId, scope.tenantId, duplicateId);
      getDb().prepare('UPDATE relations SET target_id = ? WHERE tenant_id = ? AND target_id = ?').run(canonicalId, scope.tenantId, duplicateId);
      const affectedRelations = getDb().prepare('SELECT * FROM relations WHERE tenant_id = ? AND (source_id = ? OR target_id = ?)')
        .all(scope.tenantId, canonicalId, canonicalId) as JsonRecord[];
      for (const relation of affectedRelations) assertOntologyRelation(scope.tenantId, relation);
      getDb().prepare('UPDATE statements SET subject_id = ? WHERE tenant_id = ? AND subject_id = ?').run(canonicalId, scope.tenantId, duplicateId);
      getDb().prepare("UPDATE entities SET status = 'superseded', updated_at = ? WHERE id = ?").run(nowIso(), duplicateId);
      getDb().exec('COMMIT');
    } catch (error) { getDb().exec('ROLLBACK'); throw error; }
    appendAudit({ tenantId: scope.tenantId, principalId: scope.principalId, action: 'entity.merge', resourceType: 'entity', resourceId: canonicalId, correlationId, details: { duplicateId } });
    res.json({ canonical_id: canonicalId, duplicate_id: duplicateId, status: 'merged', aliases });
  });

  app.get('/api/v1/entities/:id/timeline', (req, res) => {
    const { scope } = context(res);
    const row = getDb().prepare('SELECT * FROM entities WHERE id = ? AND tenant_id = ?').get(req.params.id, scope.tenantId) as JsonRecord | undefined;
    if (!row || !resourceVisible(scope, row)) {
      const notFound = indistinguishableNotFound();
      res.status(notFound.status).json(notFound.body);
      return;
    }
    const events = getEntityTimeline(scope, req.params.id);
    res.json({ entity_id: req.params.id, total: events.length, events });
  });

  app.get('/api/v1/entities/:id', (req, res) => {
    const { scope } = context(res);
    const row = getDb().prepare('SELECT * FROM entities WHERE id = ? AND tenant_id = ?').get(req.params.id, scope.tenantId) as JsonRecord | undefined;
    if (!row || !resourceVisible(scope, row)) { const notFound = indistinguishableNotFound(); res.status(notFound.status).json(notFound.body); return; }
    const asOf = req.query.as_of ? String(req.query.as_of) : undefined;
    if (asOf && !Number.isFinite(Date.parse(asOf))) {
      res.status(400).type('application/problem+json').json(problem(400, 'AS_OF_INVALID', 'Invalid as_of', 'as_of must be a valid date-time.', context(res).correlationId));
      return;
    }
    const graph = adapterRegistry.resolve('graphStore').getGraph(scope, { rootId: req.params.id, depth: 1, maxNodes: 30, asOf });
    const statements = listStatements(scope, { subjectId: req.params.id, asOf });
    res.json({ ...row, identity_kind:entityIdentityKind(row),aliases: JSON.parse(String(row.aliases_json)), properties:JSON.parse(String(row.properties_json||'{}')),graph, statements, as_of: asOf || null });
  });

  app.get('/api/v1/statements', (req, res) => {
    const { scope, correlationId } = context(res);
    const asOf = req.query.as_of ? String(req.query.as_of) : undefined;
    if (asOf && !Number.isFinite(Date.parse(asOf))) {
      res.status(400).type('application/problem+json').json(problem(400, 'AS_OF_INVALID', 'Invalid as_of', 'as_of must be a valid date-time.', correlationId));
      return;
    }
    const statements = listStatements(scope, {
      subjectId: req.query.subject_id ? String(req.query.subject_id) : undefined,
      predicate: req.query.predicate ? String(req.query.predicate) : undefined,
      asOf,
    });
    res.json({ total: statements.length, as_of: asOf || null, statements });
  });

  app.patch('/api/v1/statements/:id/status', (req, res) => {
    const { scope, principal, correlationId } = context(res);
    if (!principal.roles.some((role) => ['knowledge-curator', 'knowledge-admin'].includes(role))) {
      res.status(403).json(problem(403, 'CURATOR_REQUIRED', 'Curator role required', 'Statement status changes require a knowledge curator.', correlationId));
      return;
    }
    const nextStatus = String(req.body.status || '');
    const statuses = new Set(['candidate', 'validated', 'approved', 'published', 'deprecated', 'rejected']);
    if (!statuses.has(nextStatus)) {
      res.status(400).json(problem(400, 'KNOWLEDGE_STATUS_INVALID', 'Invalid knowledge status', 'The requested knowledge status is not supported.', correlationId));
      return;
    }
    const row = getDb().prepare('SELECT * FROM statements WHERE tenant_id = ? AND id = ?')
      .get(scope.tenantId, req.params.id) as JsonRecord | undefined;
    if (!row || !statementVisible(scope, row)) {
      const notFound = indistinguishableNotFound();
      res.status(notFound.status).json(notFound.body);
      return;
    }
    const currentStatus = String(row.knowledge_status);
    const forward: Record<string, string> = { candidate: 'validated', validated: 'approved', approved: 'published' };
    const legal = nextStatus !== currentStatus
      && (nextStatus === 'deprecated' || nextStatus === 'rejected' || forward[currentStatus] === nextStatus);
    if (!legal) {
      res.status(409).json(problem(409, 'KNOWLEDGE_STATUS_TRANSITION_INVALID', 'Invalid knowledge status transition',
        `Cannot transition a statement from ${currentStatus} to ${nextStatus}.`, correlationId));
      return;
    }
    getDb().prepare('UPDATE statements SET knowledge_status = ? WHERE tenant_id = ? AND id = ?')
      .run(nextStatus, scope.tenantId, req.params.id);
    appendAudit({
      tenantId: scope.tenantId,
      principalId: scope.principalId,
      action: 'statement.status.transition',
      resourceType: 'statement',
      resourceId: req.params.id,
      correlationId,
      details: { previous_status: currentStatus, status: nextStatus },
    });
    res.json({ id: req.params.id, knowledge_status: nextStatus, previous_status: currentStatus });
  });

  app.get('/api/v1/graph', (req, res) => {
    const { scope, correlationId } = context(res);
    const direction = String(req.query.direction || 'both');
    const asOf = req.query.as_of ? String(req.query.as_of) : undefined;
    if (asOf && !Number.isFinite(Date.parse(asOf))) {
      res.status(400).type('application/problem+json').json(problem(400, 'AS_OF_INVALID', 'Invalid as_of', 'as_of must be a valid date-time.', correlationId));
      return;
    }
    res.json(adapterRegistry.resolve('graphStore').getGraph(scope, {
      rootId: req.query.root ? String(req.query.root) : undefined, depth: Number(req.query.depth || 2), maxNodes: Number(req.query.max_nodes || 60),
      nodeTypes: req.query.types ? String(req.query.types).split(',') : undefined,
      relationTypes: req.query.relation_types ? String(req.query.relation_types).split(',') : undefined,
      direction: ['in', 'out', 'both'].includes(direction) ? direction as 'in' | 'out' | 'both' : 'both',
      asOf,
    }));
  });

  app.get('/api/v1/impact/:id', (req, res) => {
    if(Object.keys(req.query).some(key=>!['depth','mode','max_nodes','as_of'].includes(key))||Object.values(req.query).some(value=>typeof value!=='string')) {
      res.status(400).json(problem(400,'INVALID_ARGUMENT','Invalid impact options','조회 조건을 확인하세요.',context(res).correlationId));return;
    }
    try {
      const impact = adapterRegistry.resolve('graphStore').analyzeImpact(context(res).scope, req.params.id, Number(req.query.depth ?? 4),{
        mode:req.query.mode as 'related'|'dependency'|undefined,asOf:req.query.as_of as string|undefined,maxNodes:req.query.max_nodes===undefined?undefined:Number(req.query.max_nodes)});
      if (!impact) { const notFound = indistinguishableNotFound(); res.status(notFound.status).json(notFound.body); return; }
      res.json(impact);
    }catch(error){if(!(error instanceof RangeError))throw error;res.status(400).json(problem(400,'INVALID_ARGUMENT','Invalid impact options',error.message,context(res).correlationId));}
  });

  app.get('/api/v1/evidence/:id', (req, res) => {
    const { scope } = context(res);
    const row = getDb().prepare(`SELECT e.*, d.title AS document_title FROM evidence e
      JOIN documents d ON d.id = e.document_id AND d.tenant_id = e.tenant_id
      WHERE e.tenant_id = ? AND e.id = ?`).get(scope.tenantId, req.params.id) as JsonRecord | undefined;
    if (!row || !evidenceVisible(scope, String(row.id))) {
      const notFound = indistinguishableNotFound(); res.status(notFound.status).json(notFound.body); return;
    }
    res.json(row);
  });

  registerKnowledgeManagement(app, upload.array('files', 100));
  registerDocumentPackRoutes(app);

  app.get('/api/v1/pages', (req, res) => {
    const { scope } = context(res);
    const rows = getDb().prepare("SELECT * FROM materialized_pages WHERE tenant_id = ? AND status IN ('published','approved') ORDER BY updated_at DESC").all(scope.tenantId) as JsonRecord[];
    const categoryId = req.query.category_id ? String(req.query.category_id) : undefined;
    const pages = rows.filter((row) => materializedPageVisible(scope, row))
      .filter((row) => !req.query.type || row.page_type === req.query.type)
      .filter((row) => !categoryId || (categoryId === 'uncategorized' ? !row.category_id : row.category_id === categoryId))
      .map((row) => ({ ...row, body: JSON.parse(String(row.body_json)), evidence_ids: JSON.parse(String(row.evidence_ids_json)) }));
    res.json({ total: pages.length, pages });
  });

  app.get('/api/v1/approvals', (req, res) => {
    const { scope, principal, correlationId } = context(res);
    const status = req.query.status ? String(req.query.status) : undefined;
    const expiryFilter = req.query.expiring_within_minutes === undefined
      ? undefined
      : Number(req.query.expiring_within_minutes);
    const allowedStatuses = new Set(['pending', 'approved', 'rejected', 'expired', 'executed']);
    if (status && !allowedStatuses.has(status)) {
      res.status(400).json(problem(400, 'APPROVAL_STATUS_INVALID', 'Invalid approval status', '지원하지 않는 승인 상태입니다.', correlationId));
      return;
    }
    if (expiryFilter !== undefined && (!Number.isFinite(expiryFilter) || expiryFilter < 0)) {
      res.status(400).json(problem(400, 'APPROVAL_EXPIRY_FILTER_INVALID', 'Invalid approval expiry filter',
        'expiring_within_minutes must be a non-negative number.', correlationId));
      return;
    }
    const approvals = listApprovals(scope.tenantId, status, correlationId, expiryFilter)
      .filter(approval => workflowRoleApprovalVisible(approval, principal) && ontologyImportApprovalVisible(approval, scope, principal))
      .map(approval=>({...approval,...(approval.action.workflow_role ? {can_decide:canDecideWorkflowRoleApproval(approval, principal)} : {})}));
    res.json({ total: approvals.length, approvals });
  });

  app.post('/api/v1/approvals/renotify', (req, res, next) => {
    try {
      const { scope, principal, correlationId } = context(res);
      const approvals = renotifyExpiringApprovals(scope.tenantId, correlationId,
        approval => ontologyImportApprovalVisible(approval, scope, principal))
        .filter(approval => workflowRoleApprovalVisible(approval, principal));
      res.json({ total: approvals.length, approvals });
    } catch (error) { next(error); }
  });

  app.post('/api/v1/approvals/:id/decision', async (req, res, next) => {
    try {
      const { scope, principal, correlationId } = context(res);
      const decision = String(req.body.decision || '');
      const reason = String(req.body.reason || '').trim();
      if (!['approved', 'rejected'].includes(decision)) {
        res.status(400).json(problem(400, 'APPROVAL_DECISION_INVALID', 'Invalid approval decision', 'decision은 approved 또는 rejected여야 합니다.', correlationId));
        return;
      }
      if (!reason) {
        res.status(400).json(problem(400, 'APPROVAL_REASON_REQUIRED', 'Approval reason required', '승인 또는 반려 사유를 입력하세요.', correlationId));
        return;
      }
      const pending = getApproval(scope.tenantId, req.params.id, correlationId);
      if (pending && !ontologyImportApprovalVisible(pending, scope, principal))
        throw new ApprovalError(404, 'APPROVAL_NOT_FOUND', '승인 요청을 찾을 수 없습니다.');
      const packageDecision = pending?.action.kind === 'knowledge_package_import'
        && String(pending.action.toolName || pending.action.tool_name || '') === 'packages.import';
      const importDecision = pending?.action.kind === 'ontology_extension' && !!pending.action.import_target;
      // Rechecking pack dependencies and recording the decision must succeed together.
      const ontologyDecision = pending?.action.kind === 'ontology_extension' || pending?.action.kind === 'ontology_rollback';
      const outcome: { ontology?: JsonRecord | null; package?: JsonRecord } = {};
      const approval = decideApproval(
        scope.tenantId, req.params.id, principal, decision as 'approved' | 'rejected', reason, correlationId,
        packageDecision ? (decided) => {
          const imported = finalizePackageImportApproval({
            tenantId: scope.tenantId, approval: decided, principalId: principal.principalId, correlationId,
          });
          if (!imported) return;
          if (decided.status === 'approved') {
            const executed = markApprovalExecuted(scope.tenantId, decided.id, decided.requested_by, correlationId);
            outcome.package = { kind: 'knowledge_package_import', ...imported,
              approval_id: decided.id, approval_status: executed.status };
          } else {
            outcome.package = { kind: 'knowledge_package_import', ...imported, approval_id: decided.id };
          }
        } : ontologyDecision ? (decided) => {
          outcome.ontology = finalizeOntologyApproval(scope.tenantId, decided.id, principal.principalId, correlationId, scope);
        } : undefined,
      );
      const { ontology } = outcome;
      const administration = packageDecision ? null : finalizeAdministrationApproval(
        scope.tenantId, approval, principal.principalId, correlationId,
      );
      const enterprise = packageDecision ? outcome.package : finalizeEnterpriseApproval(
        scope.tenantId, approval, principal.principalId, correlationId,
      );
      const effectiveApproval = packageDecision || importDecision
        ? getApproval(scope.tenantId, approval.id, correlationId) || approval
        : approval;
      const ontologyExtension = ontology?.extension as JsonRecord | undefined;
      const relationSync = ontologyExtension?.status === 'applied'
        ? await syncOntologyRelations(scope.tenantId,
          ontologyExtension.scope_type === 'package' ? String(ontologyExtension.package_id || '') || undefined : undefined)
        : undefined;
      res.json(ontology || administration || enterprise
        ? { ...effectiveApproval, ontology: ontology || undefined, administration: administration || undefined,
          enterprise: enterprise || undefined,
          ...(relationSync ? { relation_sync: relationSync } : {}),
          ...(enterprise?.approval_status ? { status: enterprise.approval_status } : {}) }
        : effectiveApproval);
    } catch (error) { next(error); }
  });

  app.get('/api/v1/jobs', (_req, res) => {
    const { scope, principal } = context(res);
    res.json({ jobs: visibleJobs(scope, principal) });
  });

  app.post('/api/v1/jobs/:id/retry', async (req, res, next) => {
    try {
      const { scope, principal, correlationId } = context(res);
      if (!principal.roles.some((role) => ['knowledge-curator', 'knowledge-admin'].includes(role))) { res.status(403).json(problem(403, 'CURATOR_REQUIRED', 'Curator role required', '실패 Job 재시도에는 knowledge-curator 역할이 필요합니다.', correlationId)); return; }
      const result = await retryIngestJob(req.params.id, scope.tenantId, scope.principalId, scope);
      appendAudit({ tenantId: scope.tenantId, principalId: scope.principalId, action: 'job.retry', resourceType: 'job', resourceId: req.params.id, correlationId, details: { retryJobId: result.jobId, documentId: result.documentId } });
      res.status(202).json(result);
    } catch (error) { next(error); }
  });

  app.get('/api/v1/gaps', (_req, res) => {
    const { scope } = context(res);
    res.json({ gaps: getDb().prepare('SELECT * FROM knowledge_gaps WHERE tenant_id = ? AND principal_id = ? ORDER BY created_at DESC LIMIT 100').all(scope.tenantId, scope.principalId) });
  });

  app.get('/api/v1/conflicts', (_req, res) => {
    const { scope } = context(res);
    const conflicts = (getDb().prepare('SELECT * FROM conflicts WHERE tenant_id = ? ORDER BY created_at DESC').all(scope.tenantId) as JsonRecord[]).map((row) => {
      const statementIds = JSON.parse(String(row.statement_ids_json)) as string[];
      const statements = statementIds.length ? getDb().prepare(`SELECT * FROM statements WHERE tenant_id = ? AND id IN (${statementIds.map(() => '?').join(',')})`)
        .all(scope.tenantId, ...statementIds) as JsonRecord[] : [];
      const readable = statementIds.length > 1 && statements.length === statementIds.length && statements.every(statement => statementVisible(scope, statement));
      return readable ? { ...row, statement_ids: statementIds, statements, statement_ids_json: undefined } : null;
    }).filter(Boolean);
    res.json({ total: conflicts.length, conflicts });
  });

  const requireSecurityAdmin = (principal: Principal, correlationId: string, res: Response): boolean => {
    if (hasAdminRole(principal)) return true;
    res.status(403).type('application/problem+json').json(problem(
      403, 'ADMIN_REQUIRED', 'Administrator role required',
      'Security incident operations require an admin role.', correlationId,
    ));
    return false;
  };

  const revokeSecurityCredential = (req: Request, res: Response, next: NextFunction) => {
    try {
      const { scope, principal, correlationId } = context(res);
      if (!requireSecurityAdmin(principal, correlationId, res)) return;
      const resourceType = req.body.resource_type ?? req.body.resourceType;
      const resourceId = req.body.resource_id ?? req.body.resourceId;
      const requestedCredential = req.params.credentialRef || req.body.credential_ref || req.body.credentialRef;
      const revocation = revokeCredential({
        tenantId: scope.tenantId,
        principalId: scope.principalId,
        correlationId,
        reason: req.body.reason == null ? undefined : String(req.body.reason),
        credentialRef: resourceType || resourceId ? undefined : storedCredentialReference(scope.tenantId, requestedCredential),
        resourceType,
        resourceId,
      });
      const revocationMetadata = encryptedSecretMetadata(String(revocation.credential_ref));
      if (revocationMetadata) {
        getDb().prepare(`UPDATE revoked_credentials SET credential_key_version = ?
          WHERE tenant_id = ? AND credential_ref = ?`)
          .run(revocationMetadata.keyVersion, scope.tenantId, revocation.credential_ref);
      }
      res.json({ revocation: { ...revocation,
        credential_ref: decryptTenantSecret(scope.tenantId, String(revocation.credential_ref)) } });
    } catch (error) { next(error); }
  };
  app.post([
    '/api/v1/security/credentials/revoke',
    '/api/v1/security/credential/revoke',
    '/api/v1/security/credentials/:credentialRef/revoke',
  ], revokeSecurityCredential);

  app.post('/api/v1/security/agents/:id/disable', (req, res, next) => {
    try {
      const { scope, principal, correlationId } = context(res);
      if (!requireSecurityAdmin(principal, correlationId, res)) return;
      res.json(disableAgent({ tenantId: scope.tenantId, principalId: scope.principalId,
        correlationId, agentId: req.params.id, reason: req.body.reason }));
    } catch (error) { next(error); }
  });

  app.post('/api/v1/security/sessions/:id/cancel', (req, res, next) => {
    try {
      const { scope, principal, correlationId } = context(res);
      if (!requireSecurityAdmin(principal, correlationId, res)) return;
      res.json(cancelSession({ tenantId: scope.tenantId, principalId: scope.principalId,
        correlationId, sessionId: req.params.id, reason: req.body.reason }));
    } catch (error) { next(error); }
  });

  app.post('/api/v1/security/connectors/:id/quarantine', (req, res, next) => {
    try {
      const { scope, principal, correlationId } = context(res);
      if (!requireSecurityAdmin(principal, correlationId, res)) return;
      res.json(quarantineConnector({ tenantId: scope.tenantId, principalId: scope.principalId,
        correlationId, connectorId: req.params.id, reason: req.body.reason }));
    } catch (error) { next(error); }
  });

  app.post('/api/v1/security/evidence/preserve', (req, res, next) => {
    try {
      const { scope, principal, correlationId } = context(res);
      if (!requireSecurityAdmin(principal, correlationId, res)) return;
      const auditIds = Array.isArray(req.body.audit_ids ?? req.body.auditIds)
        ? (req.body.audit_ids ?? req.body.auditIds).map(String)
        : [];
      const bundle = preserveIncidentEvidence({
        tenantId: scope.tenantId,
        principalId: scope.principalId,
        correlationId,
        incidentId: String(req.body.incident_id ?? req.body.incidentId ?? ''),
        auditIds,
        reason: req.body.reason == null ? undefined : String(req.body.reason),
      });
      res.status(201).json({ bundle });
    } catch (error) { next(error); }
  });

  app.post('/api/v1/policy/simulate', (req, res, next) => {
    try {
      const { scope, principal, correlationId } = context(res);
      if (!requireSecurityAdmin(principal, correlationId, res)) return;
      const simulation = simulateToolPolicy({
        tenantId: scope.tenantId,
        principalId: scope.principalId,
        correlationId,
        proposal: req.body,
        limit: req.body.limit == null ? undefined : Number(req.body.limit),
      });
      res.json(simulation);
    } catch (error) { next(error); }
  });

  app.use(['/api/v1/audit', '/api/v1/backups'], (_req, res, next) => {
    const { principal, correlationId } = context(res);
    if (!hasAdminRole(principal)) {
      res.status(403).json(problem(403, 'ADMIN_REQUIRED', 'Administrator role required',
        '감사 로그와 백업은 관리자 권한이 필요합니다.', correlationId));
      return;
    }
    next();
  });
  app.get('/api/v1/audit', (req, res) => {
    const { scope } = context(res);
    const limit = Number(req.query.limit ?? 100);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) {
      res.status(400).json({ detail: '조회 개수는 1~500 사이의 정수로 입력하세요.' }); return;
    }
    res.json({ entries: getDb().prepare('SELECT * FROM audit_log WHERE tenant_id = ? ORDER BY seq DESC LIMIT ?').all(scope.tenantId, limit), chain: verifyAuditChain(scope.tenantId) });
  });

  app.get('/api/v1/audit/export', (req, res) => {
    const { scope, correlationId } = context(res);
    const parseBoundary = (value: unknown): string | undefined | null => {
      if (value === undefined) return undefined;
      if (typeof value !== 'string' || !value.trim()) return null;
      const timestamp = Date.parse(value);
      return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : null;
    };
    const from = parseBoundary(req.query.from);
    const to = parseBoundary(req.query.to);
    if (from === null || to === null || (from && to && from > to)) {
      res.status(400).type('application/problem+json').json(problem(
        400, 'AUDIT_EXPORT_RANGE_INVALID', 'Invalid audit export range',
        'from and to must be valid date-time values, and from must not be later than to.', correlationId,
      ));
      return;
    }
    const exportFile = writeAuditExport(scope.tenantId, { from, to });
    res.setHeader('Content-Disposition', `attachment; filename="${exportFile.filename}"`);
    res.setHeader('X-Audit-Export-Id', exportFile.id);
    res.status(200).type('application/json').send(exportFile.content);
  });

  app.get('/api/v1/sbom', (_req, res, next) => {
    try {
      const { scope } = context(res);
      const sbom = generateSbom();
      const attestation = ensureSbomAttestation(scope.tenantId);
      registerToolSchemaAttestations(scope.tenantId);
      res.json({
        ...sbom,
        attestation_id: attestation.id,
        attested_sha256: attestation.content_sha256,
        attested_at: attestation.created_at,
      });
    } catch (error) { next(error); }
  });

  app.post('/api/v1/supplychain/verify', (_req, res, next) => {
    try {
      const { scope, principal, correlationId } = context(res);
      const verification = verifySupplyChain(scope.tenantId);
      appendAudit({
        tenantId: scope.tenantId,
        principalId: scope.principalId,
        action: 'supply_chain.verify',
        resourceType: 'supply_chain',
        resourceId: verification.attestation_id,
        correlationId,
        decision: verification.valid ? 'allow' : 'deny',
        details: { finding_count: verification.findings.length, valid: verification.valid, actor_roles: principal.roles },
      });
      res.json(verification);
    } catch (error) { next(error); }
  });

  app.post('/api/v1/sessions', (req, res) => {
    const { scope, principal, correlationId } = context(res);
    const profile = String(req.body.profile || 'knowledge-reader');
    if (!canUseAgentProfile(principal, profile)) {
      res.status(403).json(problem(403, 'PROFILE_NOT_ALLOWED', 'Agent Profile not allowed', '현재 principal에 등록되지 않은 Agent Profile입니다.', correlationId));
      return;
    }
    const active = (getDb().prepare("SELECT count(*) AS count FROM sessions WHERE tenant_id = ? AND principal_id = ? AND status = 'active' AND expires_at > ?").get(scope.tenantId, scope.principalId, nowIso()) as { count: number }).count;
    if (active >= 5) { res.status(409).json(problem(409, 'SESSION_LIMIT_EXCEEDED', 'Session limit exceeded', '동시에 활성화할 수 있는 Agent Session은 5개입니다.')); return; }
    const sessionId = id('ses');
    const createdAt = nowIso();
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    getDb().prepare(`INSERT INTO sessions (id, tenant_id, principal_id, objective, scope_json, profile, expires_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(sessionId, scope.tenantId, scope.principalId, String(req.body.objective || ''), JSON.stringify(scope.pushdown), profile, expiresAt, createdAt);
    res.status(201).json({ session_id: sessionId, status: 'active', expires_at: expiresAt, limits: { context_packs: 10, concurrent_tool_calls: 4 } });
  });

  app.post('/api/v1/context-packs', async (req, res, next) => {
    try {
      const { scope, principal, correlationId } = context(res);
      if (req.body.session_id) {
        const session = getDb().prepare("SELECT * FROM sessions WHERE id = ? AND tenant_id = ? AND principal_id = ? AND status = 'active' AND expires_at > ?")
          .get(String(req.body.session_id), scope.tenantId, scope.principalId, nowIso()) as JsonRecord | undefined;
        if (!session) { res.status(409).json(problem(409, 'SESSION_UNAVAILABLE', 'Session unavailable', 'Session이 만료되었거나 현재 principal이 사용할 수 없습니다.')); return; }
        if (Number(session.context_pack_count) >= 10) { res.status(409).json(problem(409, 'CONTEXT_PACK_LIMIT_EXCEEDED', 'Context Pack limit exceeded', 'Session당 Context Pack 한도는 10개입니다.')); return; }
      }
      const usageQuery = String(req.body.query || req.body.objective || '');
      const llmModelId = resolveActiveModelId(scope.tenantId, 'llm');
      const embeddingModelId = resolveActiveModelId(scope.tenantId, 'embedding');
      const rerankerModelId = resolveActiveModelId(scope.tenantId, 'reranker');
      assertModelCredentialsUsable(scope.tenantId, [llmModelId, embeddingModelId, rerankerModelId]
        .filter((value): value is string => Boolean(value)));
      for (const modelId of [llmModelId, embeddingModelId, rerankerModelId]) {
        quotaService.enforceBudgets({ tenantId: scope.tenantId, modelId });
      }
      const requestedPackageId = req.body.ontology_package_id ? String(req.body.ontology_package_id) : undefined;
      const selectedPack = requestedPackageId ? getOntologyPack(scope.tenantId, requestedPackageId) : undefined;
      if (requestedPackageId && (!selectedPack || selectedPack.status !== 'active'
        || (selectedPack.collection_id && !AuthorizationService.canRead(scope, {
          tenantId: scope.tenantId, collectionId: String(selectedPack.collection_id), securityLabel: scope.pushdown.securityLabelMax,
        })))) {
        res.status(404).type('application/problem+json').json(problem(404, 'ONTOLOGY_PACK_UNAVAILABLE', 'Ontology pack unavailable',
          'The selected ontology pack is not available in the current access scope.', correlationId));
        return;
      }
      const requestedCollectionId = req.body.collection_id ? String(req.body.collection_id) : undefined;
      if (selectedPack?.collection_id && requestedCollectionId && selectedPack.collection_id !== requestedCollectionId) {
        res.status(400).type('application/problem+json').json(problem(400, 'ONTOLOGY_PACK_COLLECTION_MISMATCH', 'Pack collection mismatch',
          'The selected ontology pack is linked to a different collection.', correlationId));
        return;
      }
      if (requestedCollectionId && !AuthorizationService.canRead(scope, {
        tenantId: scope.tenantId, collectionId: requestedCollectionId, securityLabel: scope.pushdown.securityLabelMax,
      })) {
        res.status(404).type('application/problem+json').json(problem(404, 'COLLECTION_UNAVAILABLE', 'Collection unavailable',
          'The selected collection is not available in the current access scope.', correlationId));
        return;
      }
      const collectionId = requestedCollectionId || (selectedPack?.collection_id ? String(selectedPack.collection_id) : undefined);
      const ontologyPackageId = requestedPackageId || (collectionId ? activeOntologyPackForCollection(scope.tenantId, collectionId) : undefined);
      const pack = await buildContextPackAsync(scope, {
        objective: String(req.body.objective || req.body.query || ''), query: req.body.query, sessionId: req.body.session_id,
        locale: req.body.locale || principal.locale, collectionId, ontologyPackageId,
        tokenBudget: req.body.token_budget === undefined ? undefined : Number(req.body.token_budget),
      });
      const usage = usageUnits(usageQuery, pack);
      quotaService.recordUsage({ tenantId: scope.tenantId, principalId: scope.principalId, tool: 'agent.build_context_pack', operationType: 'model', modelId: llmModelId, calls: 1, characters: usage.characters, tokens: usage.tokens, bytes: usage.bytes });
      quotaService.recordUsage({ tenantId: scope.tenantId, principalId: scope.principalId, tool: 'agent.build_context_pack', operationType: 'embedding', modelId: embeddingModelId, calls: 1, characters: usage.characters, tokens: usage.tokens, bytes: usage.bytes });
      quotaService.recordUsage({ tenantId: scope.tenantId, principalId: scope.principalId, tool: 'agent.build_context_pack', operationType: 'rerank', modelId: rerankerModelId, calls: 1, characters: usage.characters, tokens: usage.tokens, bytes: usage.bytes });
      res.status(201).json(pack);
    } catch (error) { next(error); }
  });

  app.get('/api/v1/context-packs/:id', (req, res) => {
    const pack = getContextPack(context(res).scope, req.params.id);
    if (!pack) { res.status(404).json(problem(404, 'RESOURCE_NOT_FOUND', 'Resource not found', 'Context Pack을 찾을 수 없습니다. ACL이 바뀌었다면 새 Pack을 생성하세요.')); return; }
    res.json(pack);
  });

  app.post('/api/v1/context-packs/:id/compact', (req, res, next) => {
    try { res.status(201).json(compactContextPack(context(res).scope, String(req.params.id), req.body.token_budget === undefined ? 1600 : Number(req.body.token_budget))); }
    catch (error) { next(error); }
  });

  app.post('/api/v1/documents/compare', (req, res, next) => {
    try { res.json(compareDocumentVersions(context(res).scope, req.body.left, req.body.right)); }
    catch (error) { next(error); }
  });

  app.post('/api/v1/context-packs/validate', (req, res) => res.json(validateContextPack(req.body)));

  app.post('/api/v1/deployments', (req, res, next) => {
    try {
      const { scope, principal, correlationId } = context(res);
      const deployment = executeDeployment({
        tenantId: scope.tenantId,
        principalId: scope.principalId,
        correlationId,
        roles: principal.roles,
        principal,
      }, req.body as JsonRecord);
      res.status(deployment.status === 'approval_required' ? 202 : 201).json(deployment);
    } catch (error) { next(error); }
  });

  app.post('/api/v1/deployments/:id/resume', (req, res, next) => {
    try {
      const { scope, principal, correlationId } = context(res);
      const deployment = resumeDeployment({
        tenantId: scope.tenantId,
        principalId: scope.principalId,
        correlationId,
        roles: principal.roles,
        principal,
      }, req.params.id, req.body as JsonRecord);
      res.json(deployment);
    } catch (error) { next(error); }
  });

  app.post('/api/v1/workflows', (req, res, next) => {
    try {
      assertWorkflowOrigin(req,res);
      const { principal, scope, correlationId } = context(res);
      const definition = req.body?.definition && typeof req.body.definition === 'object' && !Array.isArray(req.body.definition)
        ? req.body.definition as JsonRecord : req.body as JsonRecord;
      const workflow = createWorkflowDefinition({
        tenantId: scope.tenantId, principalId: scope.principalId, correlationId, principal,
      }, definition, req.header('idempotency-key'));
      res.status(201).json(workflow);
    } catch (error) { next(error); }
  });

  app.get('/api/v1/workflows/:id', (req, res, next) => {
    try {
      res.setHeader('Cache-Control','no-store');
      const { principal, scope, correlationId } = context(res);
      const workflow = getWorkflowDefinition(scope.tenantId, req.params.id, { tenantId:scope.tenantId,principalId:scope.principalId,correlationId,principal });
      if (!workflow) throw new WorkflowError(404, 'WORKFLOW_NOT_FOUND', 'Workflow not found.');
      res.json(workflow);
    } catch (error) { next(error); }
  });

  app.post('/api/v1/workflows/:id/plan', (req, res, next) => {
    try {
      const { principal, scope, correlationId } = context(res);
      const inputs = req.body?.inputs && typeof req.body.inputs === 'object' && !Array.isArray(req.body.inputs)
        ? req.body.inputs as JsonRecord : {};
      const plan = createWorkflowPlan({ tenantId: scope.tenantId, principalId: scope.principalId, correlationId, principal }, req.params.id, inputs);
      res.status(201).json(plan);
    } catch (error) { next(error); }
  });

  app.post('/api/v1/workflows/:id/simulate', (req, res, next) => {
    try {
      const { principal, scope, correlationId } = context(res);
      const inputs = req.body?.inputs && typeof req.body.inputs === 'object' && !Array.isArray(req.body.inputs)
        ? req.body.inputs as JsonRecord : {};
      const report = simulateWorkflow({ tenantId: scope.tenantId, principalId: scope.principalId, correlationId, principal }, req.params.id, inputs);
      res.json(report);
    } catch (error) { next(error); }
  });

  app.post('/api/v1/workflows/:id/execute', (req, res, next) => {
    try {
      assertWorkflowOrigin(req,res);
      const { principal, scope, correlationId } = context(res);
      const run = startWorkflowRun({ tenantId: scope.tenantId, principalId: scope.principalId, correlationId, principal }, req.params.id,
        { ...req.body, request_key: req.body?.request_key || req.header('idempotency-key') });
      res.status(201).json(run);
    } catch (error) { next(error); }
  });

  app.get('/api/v1/workflow-runs/:id', (req, res, next) => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      const { principal, scope, correlationId } = context(res);
      const run = getWorkflowRun(scope.tenantId, req.params.id, { tenantId: scope.tenantId, principalId: scope.principalId, correlationId, principal });
      if (!run) throw new WorkflowError(404, 'WORKFLOW_RUN_NOT_FOUND', 'Workflow run not found.');
      res.json(run);
    } catch (error) { next(error); }
  });

  const resumeRun = (req: Request, res: Response, next: NextFunction) => {
    try {
      assertWorkflowOrigin(req,res);
      const { principal, scope, correlationId } = context(res);
      const run = resumeWorkflowRun(
        { tenantId: scope.tenantId, principalId: scope.principalId, correlationId, principal },
        String(req.params.id),
        req.body as JsonRecord,
      );
      res.json(run);
    } catch (error) { next(error); }
  };

  app.post('/api/v1/workflow-runs/:id/resume', resumeRun);
  app.post('/api/v1/workflow-runs/:id/execute', resumeRun);

  app.post('/api/v1/workflow-runs/:id/verify', (req, res, next) => {
    try {
      const { principal, scope, correlationId } = context(res);
      const run = verifyWorkflowRun({ tenantId: scope.tenantId, principalId: scope.principalId, correlationId, principal }, req.params.id, req.body as JsonRecord);
      res.json(run);
    } catch (error) { next(error); }
  });

  app.post('/api/v1/workflow-runs/:id/handoff', (req, res, next) => {
    try {
      const { principal, scope, correlationId } = context(res);
      const handoff = createWorkflowHandoff({ tenantId: scope.tenantId, principalId: scope.principalId, correlationId, principal }, req.params.id, req.body as JsonRecord);
      res.status(201).json(handoff);
    } catch (error) { next(error); }
  });

  app.get('/api/v1/workflow-runs/:id/handoff', (req, res, next) => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      const { principal, scope, correlationId } = context(res);
      getWorkflowRun(scope.tenantId, req.params.id, { tenantId: scope.tenantId, principalId: scope.principalId, correlationId, principal });
      const handoff = getWorkflowHandoff(context(res).scope.tenantId, req.params.id);
      if (!handoff) throw new WorkflowError(404, 'WORKFLOW_HANDOFF_NOT_FOUND', 'Workflow handoff not found.');
      res.json(handoff);
    } catch (error) { next(error); }
  });

  app.get('/api/v1/tools', (req, res) => {
    const { principal } = context(res);
    const systemHealthEnabled = isEnabled(MCP_SYSTEM_HEALTH_FLAG, featureFlagScope(req, res));
    const tools = getToolCatalog(principal)
      .filter((tool) => systemHealthEnabled || (tool.core_tool || tool.name) !== 'system.health')
      .map((tool) => ({ ...tool, content_sha256: toolDefinitionContentSha256(tool) }));
    res.json({ total: tools.length, tools });
  });

  registerMcpRoutes(app);

  app.get('/api/v1/resources/read', (req, res) => {
    const { scope, correlationId } = context(res);
    const uri = String(req.query.uri || '');
    const resource = readResource(scope, uri);
    if (!resource) { const notFound = indistinguishableNotFound(); res.status(notFound.status).json(notFound.body); return; }
    appendAudit({ tenantId: scope.tenantId, principalId: scope.principalId, action: 'resource.read', resourceType: 'resource', correlationId, details: { uriHash: sha256(uri) } });
    res.json(resource);
  });

  app.post('/api/v1/backups', (_req, res, next) => {
    try {
      const { scope, correlationId } = context(res);
      const backup = createBackup(scope.tenantId);
      appendAudit({ tenantId: scope.tenantId, principalId: scope.principalId, action: 'backup.create', resourceType: 'backup', resourceId: backup.backupId, correlationId, details: { verified: backup.verified, databaseHash: backup.databaseHash } });
      res.status(201).json(backup);
    } catch (error) { next(error); }
  });

  app.get('/api/v1/backups', (_req, res) => res.json({ backups: listBackups(context(res).scope.tenantId).map((backup) => ({
    backup_id: backup.backup_id, created_at: backup.created_at,
    object_count: Array.isArray(backup.objects) ? backup.objects.length : 0,
  })) }));

  app.post('/api/v1/integrity/verify', (_req, res, next) => {
    try {
      const { principal, scope, correlationId } = context(res);
      if (!hasAdminRole(principal)) {
        res.status(403).type('application/problem+json').json(problem(
          403, 'ADMIN_REQUIRED', 'Administrator role required', 'Stored-artifact verification requires an administrator.', correlationId,
        ));
        return;
      }
      const verification = verifyStoredArtifacts(scope.tenantId);
      appendAudit({
        tenantId: scope.tenantId,
        principalId: scope.principalId,
        action: 'integrity.verify',
        resourceType: 'stored_artifacts',
        resourceId: scope.tenantId,
        decision: verification.valid ? 'allow' : 'error',
        correlationId,
        details: { valid: verification.valid, checked: verification.checked, findings: verification.findings.length },
      });
      res.json(verification);
    } catch (error) { next(error); }
  });

  app.post('/api/v1/models/embeddings/index', async (req, res, next) => {
    try {
      assertWorkflowOrigin(req, res);
      const { scope, principal, correlationId } = context(res);
      if (!requireSecurityAdmin(principal, correlationId, res)) return;
      res.json(await indexProviderFragments(scope, { after: req.body.after, limit: req.body.limit === undefined ? 32 : Number(req.body.limit),
        model_id: req.body.model_id, selection_revision: req.body.selection_revision }));
    } catch (error) { next(error); }
  });

  app.get('/api/v1/telemetry', (_req, res) => {
    const { scope, principal, correlationId } = context(res);
    if (!requireSecurityAdmin(principal, correlationId, res)) return;
    const auditCounts = getDb().prepare('SELECT action, count(*) AS count FROM audit_log WHERE tenant_id = ? GROUP BY action').all(scope.tenantId);
    const answerStatuses = getDb().prepare("SELECT json_extract(details_json, '$.answerStatus') AS status, count(*) AS count FROM audit_log WHERE tenant_id = ? AND action = 'ask' GROUP BY status").all(scope.tenantId);
    const askEvents = getDb().prepare("SELECT details_json FROM audit_log WHERE tenant_id = ? AND action = 'ask' ORDER BY seq DESC LIMIT 5000")
      .all(scope.tenantId) as Array<{ details_json: string }>;
    const details = askEvents.map((row) => JSON.parse(row.details_json) as { answerStatus?: string; stages?: Array<{ stage: string; elapsedMs: number }> });
    const successful = details.filter((entry) => entry.answerStatus === 'supported' || entry.answerStatus === 'partial').length;
    const evidenceTimes = details.map((entry) => (entry.stages || [])
      .filter((stage) => ['query_understanding', 'retrieval', 'fusion', 'acl_postcheck', 'evidence_pack'].includes(stage.stage))
      .reduce((total, stage) => total + Number(stage.elapsedMs || 0), 0)).filter((value) => value > 0).sort((a, b) => a - b);
    const percentile = (value: number) => evidenceTimes.length ? evidenceTimes[Math.min(evidenceTimes.length - 1, Math.ceil(evidenceTimes.length * value) - 1)] : null;
    res.json({
      north_star: {
        name: 'Verified Knowledge Task Success', formula: 'supported 또는 partial 답변 수 / 전체 ask 수',
        numerator_event: 'audit_log.ask where answerStatus in (supported, partial)', denominator_event: 'audit_log.ask', source: 'audit_log.details_json',
        numerator: successful, denominator: details.length, current_sample: details.length ? Number((successful / details.length).toFixed(4)) : null,
      },
      time_to_evidence: {
        formula: 'query_understanding부터 evidence_pack 완료까지 단계 elapsedMs 합의 P50/P95', source: 'audit_log.ask.details.stages',
        samples: evidenceTimes.length, p50_ms: percentile(0.5), p95_ms: percentile(0.95), status: evidenceTimes.length ? 'measured' : 'collecting',
      },
      audit_counts: auditCounts, answer_statuses: answerStatuses,
      stage_budgets_ms: { authorization: 40, query_understanding: 60, retrieval: 700, fusion: 120, acl_postcheck: 120, evidence_pack: 180, answer: 480, serialization: 300 },
    });
  });

  app.get('/api/v1/telemetry/export', (req, res) => {
    const { scope, principal, correlationId } = context(res);
    if (!requireSecurityAdmin(principal, correlationId, res)) return;
    const entries = getDb().prepare('SELECT * FROM audit_log WHERE tenant_id = ? ORDER BY seq DESC LIMIT ?')
      .all(scope.tenantId, Math.min(Number(req.query.limit || 250), 1000)) as JsonRecord[];
    const attributes = (values: JsonRecord) => Object.entries(values).map(([key, value]) => ({ key, value: typeof value === 'number' ? { intValue: String(value) } : { stringValue: String(value) } }));
    const resource = { attributes: attributes({ 'service.name': 'paikp', 'service.version': '1.1.0', 'deployment.environment': config.offline ? 'offline' : 'connected', 'paikp.tenant_id': scope.tenantId }) };
    const spans = entries.map((entry) => {
      const traceHash = sha256(String(entry.correlation_id));
      const timeUnixNano = String(BigInt(Date.parse(String(entry.created_at))) * 1_000_000n);
      return { traceId: traceHash.slice(0, 32), spanId: traceHash.slice(32, 48), name: String(entry.action), kind: 1, startTimeUnixNano: timeUnixNano, endTimeUnixNano: timeUnixNano,
        attributes: attributes({ 'paikp.resource_type': entry.resource_type || '', 'paikp.decision': entry.decision, 'paikp.policy.version': entry.policy_version }) };
    });
    const logs = entries.map((entry) => ({ timeUnixNano: String(BigInt(Date.parse(String(entry.created_at))) * 1_000_000n), severityText: entry.decision === 'allow' ? 'INFO' : 'WARN', body: { stringValue: String(entry.action) }, traceId: sha256(String(entry.correlation_id)).slice(0, 32), attributes: attributes({ 'paikp.principal_id': entry.principal_id, 'paikp.resource_id': entry.resource_id || '' }) }));
    const metricTime = String(BigInt(Date.now()) * 1_000_000n);
    const metrics = [{ name: 'paikp.audit.events', unit: '1', sum: { aggregationTemporality: 2, isMonotonic: true, dataPoints: [{ asInt: String(entries.length), timeUnixNano: metricTime }] } }];
    res.type('application/json').json({
      resourceSpans: [{ resource, scopeSpans: [{ scope: { name: 'paikp.audit', version: '1.1.0' }, spans }] }],
      resourceMetrics: [{ resource, scopeMetrics: [{ scope: { name: 'paikp.metrics', version: '1.1.0' }, metrics }] }],
      resourceLogs: [{ resource, scopeLogs: [{ scope: { name: 'paikp.audit', version: '1.1.0' }, logRecords: logs }] }],
    });
  });

  const webDist = path.join(config.rootDir, 'dist', 'web');
  if (fs.existsSync(webDist)) {
    app.use(express.static(webDist));
    app.get('*path', (_req, res) => res.sendFile(path.join(webDist, 'index.html')));
  }

  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const correlationId = context(res)?.correlationId;
    if (error instanceof ContextPackError || error instanceof DocumentComparisonError || error instanceof KnowledgeSelectionError) { res.status(error.status).type('application/problem+json').json(problem(error.status, error.code, 'Request unavailable', error.message, correlationId)); return; }
    if (error instanceof ProviderError || error instanceof ModelSettingsError) { res.status(error.status).json(problem(error.status, error.code, 'Model provider failed', error.message, correlationId)); return; }
    if (error instanceof SourceProvenanceError || error instanceof KnowledgeChangeError || error instanceof FactVerificationError || error instanceof FactVerifierSettingsError || error instanceof StructuredKnowledgeError || error instanceof TaskRuntimeError || error instanceof ReviewQueueError || error instanceof ResearchError || error instanceof BundledPackReviewError) {
      res.status(error.status).json(problem(error.status, error.code, 'Knowledge verification error', error.message, correlationId)); return;
    }
    if (error instanceof AgentAuthError || error instanceof AuthenticationError) {
      const status = error instanceof AgentAuthError ? error.status : 401;
      if (status === 401) {
        const origin = config.publicOrigin || config.oidcRedirectUri;
        res.setHeader('WWW-Authenticate', config.authMode === 'oidc' && origin
          ? `Bearer resource_metadata="${new URL(origin).origin}/.well-known/oauth-protected-resource/mcp"` : 'Bearer realm="PAIKP Agent"');
      }
      res.status(status).json(problem(status, error.code, 'Authentication failed', error.message, correlationId)); return;
    }
    if (error instanceof EvalOpsError) {
      res.status(error.status).type('application/problem+json').json(problem(
        error.status, error.code, error.title, error.message, correlationId,
      ));
      return;
    }
    if (error instanceof SecurityOpsError) {
      res.status(error.status).type('application/problem+json').json(problem(
        error.status, error.code, error.title, error.message, correlationId,
      ));
      return;
    }
    if (error instanceof QuotaError) {
      if (error.code === 'RATE_LIMITED' && error.details.retry_after_seconds) {
        res.setHeader('Retry-After', String(error.details.retry_after_seconds));
      }
      res.status(error.status).type('application/problem+json').json({ ...problem(error.status, error.code, error.title, error.message, correlationId), ...error.details });
      return;
    }
    if (error instanceof EnterpriseError) {
      res.status(error.status).type('application/problem+json').json(problem(
        error.status, error.code, error.title, error.message, correlationId,
      ));
      return;
    }
    if (error instanceof TenantCryptoError) {
      const status = error.code === 'ENCRYPTION_KEY_UNAVAILABLE' ? 503 : 500;
      res.status(status).type('application/problem+json').json(problem(
        status, error.code, 'Tenant encryption failed', error.message, correlationId,
      ));
      return;
    }
    if (error instanceof SecretBrokerError) {
      res.status(error.status).type('application/problem+json').json(problem(
        error.status, error.code, 'Secret broker request failed', error.message, correlationId,
      ));
      return;
    }
    if (error instanceof AdminError) {
      res.status(error.status).type('application/problem+json').json(problem(
        error.status, error.code, 'Administration request failed', error.message, correlationId,
      ));
      return;
    }
    if (error instanceof ApprovalError) { res.status(error.status).json(problem(error.status, error.code, 'Approval decision failed', error.message, correlationId)); return; }
    if (error instanceof PackageError) {
      res.status(error.status).type('application/problem+json').json({
        ...problem(error.status, error.code, error.title, error.message, correlationId),
        ...error.details,
      });
      return;
    }
    if (error instanceof OntologyError) {
      res.status(error.status).type('application/problem+json').json(problem(error.status, error.code, 'Ontology request failed', error.message, correlationId));
      return;
    }
    if (error instanceof ConnectorError) {
      res.status(error.status).type('application/problem+json').json(problem(error.status, error.code, 'Connector request failed', error.message, correlationId));
      return;
    }
    if (error instanceof FeedbackError) {
      res.status(error.status).type('application/problem+json').json(problem(
        error.status, error.code, 'Feedback request failed', error.message, correlationId,
      ));
      return;
    }
    if (error instanceof IngestError || error instanceof UploadError) { res.status(error.status).json(problem(error.status, error.code, 'Ingest failed', error.message, correlationId)); return; }
    if (error instanceof WorkflowError) {
      const title = error.code === 'WORKFLOW_DEFINITION_INVALID' ? 'Invalid workflow definition' : 'Workflow request failed';
      res.status(error.status).type('application/problem+json').json(problem(error.status, error.code, title, error.message, correlationId));
      return;
    }
    if (error instanceof ToolError) { res.status(error.status).type('application/problem+json').json(problem(error.status, error.code, error.title, error.message, correlationId)); return; }
    if (error instanceof multer.MulterError) { res.status(413).json(problem(413, 'UPLOAD_REJECTED', 'Upload rejected', error.message, correlationId)); return; }
    console.error(error);
    res.status(500).json(problem(500, 'INTERNAL_ERROR', 'Internal server error', '요청을 처리하지 못했습니다. Correlation ID로 운영 로그를 확인하세요.', correlationId));
  });

  return app;
}

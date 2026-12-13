import path from 'node:path';
import {availableParallelism} from 'node:os';
import { resolveProjectAi } from '../shared/project-ai.js';

const rootDir = process.cwd();
const dataDir = path.resolve(rootDir, process.env.PAIKP_DATA_DIR || '.data');
const projectAi = resolveProjectAi(process.env);

function integerSetting(name: string, fallback: number, minimum: number): number {
  const raw = process.env[name];
  if (raw == null || raw === '') return fallback;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= minimum ? value : fallback;
}

function booleanSetting(name: string, fallback = false): boolean {
  const raw = process.env[name];
  if (raw == null || raw === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(raw.trim().toLocaleLowerCase());
}

function evaluationSampleRate(): number {
  const rate = process.env.PAIKP_EVAL_SAMPLE_RATE;
  const percent = process.env.PAIKP_EVAL_SAMPLE_RATE_PERCENT;
  const raw = rate ?? percent;
  if (raw == null || raw === '') return process.env.NODE_ENV === 'test' ? 1 : 0.1;
  const value = Number(raw);
  if (!Number.isFinite(value)) return process.env.NODE_ENV === 'test' ? 1 : 0.1;
  const normalized = percent != null || value > 1 ? value / 100 : value;
  return Math.min(1, Math.max(0, normalized));
}

export const config = {
  rootDir,
  dataDir,
  databasePath: path.join(dataDir, 'paikp.sqlite'),
  objectStorePath: path.join(dataDir, 'objects'),
  backupPath: path.join(dataDir, 'backups'),
  adapterNames: {
    model: projectAi.adapter,
    vectorIndex: process.env.PAIKP_VECTOR_INDEX_ADAPTER || 'builtin',
    graphStore: process.env.PAIKP_GRAPH_STORE_ADAPTER || 'builtin',
    objectStore: process.env.PAIKP_OBJECT_STORE_ADAPTER || 'builtin',
    agentRuntime: process.env.PAIKP_AGENT_RUNTIME_ADAPTER || 'builtin',
  },
  port: Number(process.env.PAIKP_PORT || 4310),
  graphifyPython: process.env.PAIKP_GRAPHIFY_PYTHON || path.join(rootDir, 'addons/graphify/.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python'),
  owlPython: process.env.PAIKP_OWL_PYTHON || path.join(rootDir, 'addons/owl/.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python'),
  mcpAllowedOrigins: (process.env.PAIKP_MCP_ALLOWED_ORIGINS
    || `http://localhost:${process.env.PAIKP_PORT || 4310},http://127.0.0.1:${process.env.PAIKP_PORT || 4310},http://[::1]:${process.env.PAIKP_PORT || 4310},http://localhost:4311`)
    .split(',').map((origin) => origin.trim()).filter(Boolean),
  defaultTenant: process.env.PAIKP_DEFAULT_TENANT || 'acme',
  maxUploadBytes: integerSetting('PAIKP_MAX_UPLOAD_MB', 25, 1) * 1024 * 1024,
  maxUploadBatchBytes: integerSetting('PAIKP_MAX_UPLOAD_BATCH_MB', 50, 1) * 1024 * 1024,
  maxConcurrentUploads: Math.min(16, integerSetting('PAIKP_MAX_CONCURRENT_UPLOADS', 2, 1)),
  searchWorkers: Math.min(8, integerSetting('PAIKP_SEARCH_WORKERS', process.env.NODE_ENV === 'production' ? Math.max(1, availableParallelism() - 1) : 0, 0)),
  malware: {
    adapter: process.env.PAIKP_MALWARE_SCANNER || (process.env.NODE_ENV === 'production' ? 'clamd' : 'disabled'),
    host: process.env.PAIKP_CLAMD_HOST || '127.0.0.1',
    port: integerSetting('PAIKP_CLAMD_PORT', 3310, 1),
    timeoutMs: Math.min(60000, integerSetting('PAIKP_CLAMD_TIMEOUT_MS', 20000, 100)),
  },
  offline: projectAi.offline,
  seedDemo: process.env.PAIKP_SEED_DEMO !== 'false' && process.env.NODE_ENV !== 'production',
  seedWorldClassics: process.env.PAIKP_SEED_WORLD_CLASSICS === 'true'
    || (process.env.NODE_ENV !== 'test' && process.env.PAIKP_SEED_WORLD_CLASSICS !== 'false'),
  seedWorldHistory: process.env.PAIKP_SEED_WORLD_HISTORY === 'true'
    || (process.env.NODE_ENV !== 'test' && process.env.PAIKP_SEED_WORLD_HISTORY !== 'false'),
  seedAncientPhilosophy: process.env.PAIKP_SEED_ANCIENT_PHILOSOPHY === 'true'
    || (process.env.NODE_ENV !== 'test' && process.env.PAIKP_SEED_ANCIENT_PHILOSOPHY !== 'false'),
  seedReferenceWiki: process.env.PAIKP_SEED_REFERENCE_WIKI === 'true'
    || (process.env.NODE_ENV !== 'test' && process.env.PAIKP_SEED_REFERENCE_WIKI !== 'false'),
  authMode: process.env.PAIKP_AUTH_MODE || 'demo',
  publicOrigin: process.env.PAIKP_PUBLIC_ORIGIN || process.env.PAIKP_OIDC_REDIRECT_URI || '',
  localSignupEnabled: booleanSetting('PAIKP_LOCAL_SIGNUP_ENABLED', true),
  bootstrapAdminEmail: (process.env.PAIKP_BOOTSTRAP_ADMIN_EMAIL || 'admin@graph.cratos112.com').trim().toLocaleLowerCase(),
  httpsRedirect: booleanSetting('PAIKP_HTTPS_REDIRECT'),
  encryptionMasterKey: process.env.PAIKP_MASTER_KEY
    || (process.env.NODE_ENV === 'production' ? '' : 'paikp-development-key-change-before-production'),
  encryptionKeyRegistry: process.env.PAIKP_KEY_REGISTRY || '{}',
  oidcIssuer: process.env.PAIKP_OIDC_ISSUER || '',
  oidcAudience: process.env.PAIKP_OIDC_AUDIENCE || 'paikp',
  oidcJwksUri: process.env.PAIKP_OIDC_JWKS_URI || '',
  oidcClientId: process.env.PAIKP_OIDC_CLIENT_ID || '',
  oidcClientSecret: process.env.PAIKP_OIDC_CLIENT_SECRET || '',
  oidcRedirectUri: process.env.PAIKP_OIDC_REDIRECT_URI || '',
  oidcAuthorizationEndpoint: process.env.PAIKP_OIDC_AUTHORIZATION_ENDPOINT || '',
  oidcTokenEndpoint: process.env.PAIKP_OIDC_TOKEN_ENDPOINT || '',
  providerOrigins: (process.env.PAIKP_PROVIDER_ORIGINS || '').split(',').map((v) => v.trim()).filter(Boolean),
  providerTimeoutMs: integerSetting('PAIKP_PROVIDER_TIMEOUT_MS', 30000, 1),
  codexEnabled: projectAi.codexEnabled,
  codexExecutable: process.env.PAIKP_CODEX_BIN || '',
  codexTimeoutMs: integerSetting('PAIKP_CODEX_TIMEOUT_MS', 180000, 1000),
  ocr: {
    adapter: process.env.PAIKP_OCR_ADAPTER || 'unconfigured',
    languages: process.env.PAIKP_OCR_LANGUAGES || 'kor+eng',
    languageDirectory: path.resolve(rootDir, process.env.PAIKP_OCR_DATA_DIR || 'addons/ocr/tessdata'),
    timeoutMs: Math.min(300000, integerSetting('PAIKP_OCR_TIMEOUT_MS', 90000, 1000)),
    maxPages: Math.min(50, integerSetting('PAIKP_OCR_MAX_PAGES', 10, 1)),
    concurrency: Math.min(4, integerSetting('PAIKP_OCR_CONCURRENCY', 1, 1)),
    pdfInfo: process.env.PAIKP_PDFINFO_BIN || 'pdfinfo',
    pdfRender: process.env.PAIKP_PDFTOPPM_BIN || 'pdftoppm',
  },
  quotaWindowSeconds: integerSetting('PAIKP_QUOTA_WINDOW_SECONDS', 60, 1),
  principalCallLimit: integerSetting('PAIKP_PRINCIPAL_CALL_LIMIT', 10_000, 0),
  tenantCallLimit: integerSetting('PAIKP_TENANT_CALL_LIMIT', 100_000, 0),
  toolCallLimit: integerSetting('PAIKP_TOOL_CALL_LIMIT', 10_000, 0),
  modelCallLimit: integerSetting('PAIKP_MODEL_CALL_LIMIT', 10_000, 0),
  connectorCallLimit: integerSetting('PAIKP_CONNECTOR_CALL_LIMIT', 10_000, 0),
  storageQuotaBytes: integerSetting('PAIKP_STORAGE_QUOTA_BYTES', 10 * 1024 * 1024 * 1024, 0),
  budgetPeriodSeconds: integerSetting('PAIKP_BUDGET_PERIOD_SECONDS', 30 * 24 * 60 * 60, 1),
  batchJobConcurrency: integerSetting('PAIKP_BATCH_JOB_CONCURRENCY', 2, 1),
  bulkDeleteDualControlThreshold: integerSetting('PAIKP_BULK_DELETE_DUAL_CONTROL_THRESHOLD', 5, 1),
  knowledgePackageImportDualControlBytes: integerSetting('PAIKP_PACKAGE_IMPORT_DUAL_CONTROL_BYTES', 1024 * 1024, 1),
  documentRetentionDays: integerSetting('PAIKP_DOCUMENT_RETENTION_DAYS', 3_650, 0),
  conversationRetentionDays: integerSetting('PAIKP_CONVERSATION_RETENTION_DAYS', 365, 0),
  auditArtifactRetentionDays: integerSetting('PAIKP_AUDIT_RETENTION_DAYS', 2_555, 0),
  evalSampleRate: evaluationSampleRate(),
  contextSchemaPath: path.join(rootDir, 'spec', 'v1.1', 'context_pack.schema.json'),
  workflowSchemaPath: path.join(rootDir, 'spec', 'v1.1', 'workflow_definition.schema.json'),
  toolCatalogPath: path.join(rootDir, 'spec', 'v1.1', 'mcp_tool_catalog_84.json'),
  openApiPath: path.join(rootDir, 'spec', 'v1.1', 'paikp_openapi_3.1.1.json'),
};

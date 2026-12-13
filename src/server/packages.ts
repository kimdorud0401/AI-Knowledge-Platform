import { Ajv2020 } from 'ajv/dist/2020.js';
import { adapterRegistry } from './adapters.js';
import { morphAnalyzer, ngramAnalyzer } from './analyzers.js';
import { appendAudit } from './audit.js';
import { createDualControlApproval, type ApprovalRecord } from './approvals.js';
import { config } from './config.js';
import { signTenantArtifact, verifyTenantArtifactSignature } from './crypto.js';
import { getDb, transaction } from './db.js';
import { configuredTenantKeyResolver } from './enterprise.js';
import { id, nowIso, sha256 } from './id.js';
import {
  activeOntologyPackForCollection, applyOntologyPackImport, ontologyEntityForStorage, assertOntologyRelation, assertOntologyState, assertOntologyStatement,
  assertOntologyPackHierarchies, getEffectiveOntology, listOntologyExtensions,
  OntologyError,
} from './ontology.js';
import { canonicalJson } from './supplychain.js';
import { invalidateSearchCache } from './search.js';
import { PackageError } from './package-error.js';
export { PackageError } from './package-error.js';
import { collectPackageProvenance, validatePackageProvenance, importPackageProvenance, provenanceTransferTables } from './package-provenance.js';
import { validateStructuredPackage, importedStructuredFact } from './structured-package.js';
import { AuthorizationService } from './authz.js';
import { verifiedSourceVersionReadable } from './source-lineage.js';
import { assertPackageAdministrator, assertPackageAccessCompatible, collectSourceAccess, importPackageAccess, normalizePackageMappings,
  packageIdentityOptions, packageIdentityState, requiredPackageIdentities, validateSourceAccess } from './package-access.js';
import type { EffectiveScope, Principal } from '../shared/types.js';

type JsonRecord = Record<string, unknown>;
type StoredRow = Record<string, string | number | null>;
type PackageScope = { type: 'tenant'; collection_id?: never } | { type: 'collection'; collection_id: string };
type CompatibilityGrade = 'major' | 'minor' | 'patch';
export type PackageMergeStrategy = 'skip' | 'overwrite';

const PACKAGE_SCHEMA_VERSION = '1.3.0' as const;
const PACKAGE_VERSION = '1.3.0' as const;
const SIGNATURE_ALGORITHM = 'HMAC-SHA256' as const;
const SIGNATURE_PURPOSE = 'knowledge-package-manifest-v1';
const EMPTY_HMAC = '0'.repeat(64);
const SECTION_NAMES = ['ontology', 'knowledge', 'pages', 'index_configuration', 'policies'] as const;
type SectionName = typeof SECTION_NAMES[number];

export interface KnowledgePackageManifestSection {
  name: SectionName;
  sha256: string;
  bytes: number;
  records: number;
}

export interface KnowledgePackageManifest {
  schema_version: '1.0.0' | '1.1.0' | '1.2.0' | typeof PACKAGE_SCHEMA_VERSION;
  package_id: string;
  package_version: '1.0.0' | '1.1.0' | '1.2.0' | typeof PACKAGE_VERSION;
  source_tenant_id: string;
  scope: PackageScope;
  created_at: string;
  ontology_version: string;
  compatibility_grade: CompatibilityGrade;
  sections: KnowledgePackageManifestSection[];
  signature: {
    algorithm: typeof SIGNATURE_ALGORITHM;
    key_reference: string;
    key_version: number;
    hmac: string;
  };
}

export interface KnowledgePackageDocument {
  manifest: KnowledgePackageManifest;
  sections: Record<SectionName, unknown>;
}

export interface PackageIntegrityFinding extends JsonRecord {
  code: string;
  severity: 'high' | 'medium';
  resource_type: 'package';
  resource_id: string;
  message: string;
  expected_sha256?: string;
  actual_sha256?: string;
}

export interface PackageVerification {
  valid: boolean;
  checked_at: string;
  code?: string;
  package_id?: string;
  manifest?: KnowledgePackageManifest;
  document?: KnowledgePackageDocument;
  content_sha256?: string;
  size_bytes?: number;
  findings: PackageIntegrityFinding[];
}

const manifestSchema = {
  type: 'object',
  required: [
    'schema_version', 'package_id', 'package_version', 'source_tenant_id', 'scope', 'created_at',
    'ontology_version', 'compatibility_grade', 'sections', 'signature',
  ],
  properties: {
    schema_version: { enum: ['1.0.0', '1.1.0', '1.2.0', PACKAGE_SCHEMA_VERSION] },
    package_id: { type: 'string', pattern: '^pkg_[A-Za-z0-9]+$' },
    package_version: { enum: ['1.0.0', '1.1.0', '1.2.0', PACKAGE_VERSION] },
    source_tenant_id: { type: 'string', minLength: 1, maxLength: 256 },
    scope: {
      type: 'object',
      required: ['type'],
      properties: {
        type: { enum: ['tenant', 'collection'] },
        collection_id: { type: 'string', minLength: 1, maxLength: 256 },
      },
      allOf: [
        { if: { properties: { type: { const: 'collection' } } }, then: { required: ['collection_id'] } },
        { if: { properties: { type: { const: 'tenant' } } }, then: { not: { required: ['collection_id'] } } },
      ],
      additionalProperties: false,
    },
    created_at: { type: 'string', minLength: 1 },
    ontology_version: { type: 'string', pattern: '^\\d+\\.\\d+\\.\\d+$' },
    compatibility_grade: { enum: ['major', 'minor', 'patch'] },
    sections: {
      type: 'array', minItems: SECTION_NAMES.length, maxItems: SECTION_NAMES.length,
      items: {
        type: 'object', required: ['name', 'sha256', 'bytes', 'records'],
        properties: {
          name: { enum: SECTION_NAMES },
          sha256: { type: 'string', pattern: '^[a-f0-9]{64}$' },
          bytes: { type: 'integer', minimum: 0 },
          records: { type: 'integer', minimum: 0 },
        },
        additionalProperties: false,
      },
    },
    signature: {
      type: 'object', required: ['algorithm', 'key_reference', 'key_version', 'hmac'],
      properties: {
        algorithm: { const: SIGNATURE_ALGORITHM },
        key_reference: { type: 'string', minLength: 1, maxLength: 256 },
        key_version: { type: 'integer', minimum: 1 },
        hmac: { type: 'string', pattern: '^[a-f0-9]{64}$' },
      },
      additionalProperties: false,
    },
  },
  additionalProperties: false,
} as const;

const packageSchema = {
  type: 'object',
  required: ['manifest', 'sections'],
  properties: {
    manifest: manifestSchema,
    sections: {
      type: 'object',
      required: SECTION_NAMES,
      properties: Object.fromEntries(SECTION_NAMES.map((name) => [name, { type: 'object' }])),
      additionalProperties: false,
    },
  },
  additionalProperties: false,
} as const;

const ajv = new Ajv2020({ strict: false, allErrors: true, validateFormats: false });
const validatePackageSchema = ajv.compile(packageSchema);

function parseJson<T>(value: unknown, fallback: T): T {
  if (typeof value !== 'string') return fallback;
  try { return JSON.parse(value) as T; } catch { return fallback; }
}

function plainJsonRecord(value: unknown): JsonRecord {
  return value && typeof value === 'object' && !Array.isArray(value) ? { ...(value as JsonRecord) } : {};
}

function jsonArray(value: unknown): string[] {
  const parsed = typeof value === 'string' ? parseJson<unknown>(value, []) : value;
  return Array.isArray(parsed) ? parsed.map(String) : [];
}

function rawRows(sql: string, ...parameters: Array<string | number>): StoredRow[] {
  return getDb().prepare(sql).all(...parameters) as unknown as StoredRow[];
}

function rowsForIds(table: string, column: string, values: string[], tenantId: string): StoredRow[] {
  if (values.length === 0) return [];
  const rows: StoredRow[] = [];
  const orderBy = table === 'entity_aliases' ? 'entity_id, alias' : 'id';
  for (let offset = 0; offset < values.length; offset += 400) {
    const chunk = values.slice(offset, offset + 400);
    rows.push(...rawRows(
      `SELECT * FROM ${table} WHERE tenant_id = ? AND ${column} IN (${chunk.map(() => '?').join(',')}) ORDER BY ${orderBy}`,
      tenantId, ...chunk,
    ));
  }
  return rows;
}

function scopedRows(tenantId: string, collectionId?: string): {
  collections: StoredRow[];
  policies: StoredRow[];
  documents: StoredRow[];
  versions: StoredRow[];
  fragments: StoredRow[];
  evidence: StoredRow[];
  entities: StoredRow[];
  aliases: StoredRow[];
  relations: StoredRow[];
  statements: StoredRow[];
  pages: StoredRow[];
  categories: StoredRow[];
} {
  const collections = collectionId
    ? rawRows('SELECT * FROM collections WHERE tenant_id = ? AND id = ? ORDER BY id', tenantId, collectionId)
    : rawRows('SELECT * FROM collections WHERE tenant_id = ? ORDER BY id', tenantId);
  if (collectionId && collections.length === 0) {
    throw new PackageError(404, 'COLLECTION_NOT_FOUND', 'The collection scope was not found.');
  }
  const policies = collectionId
    ? rawRows('SELECT * FROM collection_policies WHERE tenant_id = ? AND collection_id = ? ORDER BY collection_id', tenantId, collectionId)
    : rawRows('SELECT * FROM collection_policies WHERE tenant_id = ? ORDER BY collection_id', tenantId);
  const documents = collectionId
    ? rawRows('SELECT * FROM documents WHERE tenant_id = ? AND collection_id = ? ORDER BY id', tenantId, collectionId)
    : rawRows('SELECT * FROM documents WHERE tenant_id = ? ORDER BY id', tenantId);
  const documentIds = documents.map((row) => String(row.id));
  const versions = rowsForIds('document_versions', 'document_id', documentIds, tenantId);
  const fragments = rowsForIds('fragments', 'document_id', documentIds, tenantId);
  const evidence = rowsForIds('evidence', 'document_id', documentIds, tenantId);
  const evidenceIds = new Set(evidence.map((row) => String(row.id)));
  const projectIds = new Set([
    ...documents.flatMap((row) => row.project_id ? [String(row.project_id)] : []),
    ...policies.flatMap((row) => row.project_id ? [String(row.project_id)] : []),
  ]);
  const allEntities = rawRows('SELECT * FROM entities WHERE tenant_id = ? ORDER BY id', tenantId);
  const entities = collectionId
    ? allEntities.filter((row) => row.evidence_id
      ? evidenceIds.has(String(row.evidence_id))
      : Boolean(row.project_id && projectIds.has(String(row.project_id))))
    : allEntities;
  const entityIds = new Set(entities.map((row) => String(row.id)));
  const aliases = rowsForIds('entity_aliases', 'entity_id', [...entityIds], tenantId);
  const allRelations = rawRows('SELECT * FROM relations WHERE tenant_id = ? ORDER BY id', tenantId);
  const relations = collectionId
    ? allRelations.filter((row) => entityIds.has(String(row.source_id)) && entityIds.has(String(row.target_id))
      && (!row.evidence_id || evidenceIds.has(String(row.evidence_id))))
    : allRelations;
  const allStatements = rawRows('SELECT * FROM statements WHERE tenant_id = ? ORDER BY id', tenantId);
  const statements = collectionId
    ? allStatements.filter((row) => {
      const statementEvidence = jsonArray(row.evidence_ids_json);
      return (entityIds.has(String(row.subject_id || ''))
        || statementEvidence.some((evidenceId) => evidenceIds.has(evidenceId)))
        && statementEvidence.every((evidenceId) => evidenceIds.has(evidenceId));
    })
    : allStatements;
  const allPages = rawRows("SELECT * FROM materialized_pages WHERE tenant_id = ? AND page_type IN ('wiki', 'faq') ORDER BY id", tenantId);
  const pages = collectionId
    ? allPages.filter((row) => {
      const pageEvidence = jsonArray(row.evidence_ids_json);
      return pageEvidence.length > 0 && pageEvidence.every((evidenceId) => evidenceIds.has(evidenceId));
    })
    : allPages;
  const allCategories = rawRows('SELECT * FROM wiki_categories WHERE tenant_id = ? ORDER BY id', tenantId);
  const pageCategoryIds = new Set(pages.map((row) => String(row.category_id || '')).filter(Boolean));
  const categories = collectionId ? allCategories.filter((row) => pageCategoryIds.has(String(row.id))) : allCategories;
  return { collections, policies, documents, versions, fragments, evidence, entities, aliases, relations, statements, pages, categories };
}

function parseModelRow(row: StoredRow): JsonRecord {
  const { capabilities_json: capabilitiesJson, cost_json: costJson, ...metadata } = row;
  return {
    ...metadata,
    capabilities: parseJson(capabilitiesJson, []),
    cost: parseJson(costJson, {}),
  };
}

function parsedPage(row: StoredRow): JsonRecord {
  return {
    ...row,
    body: parseJson(row.body_json, {}),
    evidence_ids: jsonArray(row.evidence_ids_json),
  };
}

function parsedEntity(row: StoredRow): JsonRecord {
  return { ...row, aliases: parseJson(row.aliases_json, []),properties:parseJson(row.properties_json,{}) };
}

function parsedStatement(row: StoredRow): JsonRecord {
  return {
    ...row,
    evidence_ids: jsonArray(row.evidence_ids_json),
    artifact_ids: jsonArray(row.artifact_ids_json),
  };
}

function countSection(name: SectionName, section: unknown): number {
  const value = section as JsonRecord;
  if (name === 'ontology') {
    return (Array.isArray(value.extensions) ? value.extensions.length : 0)
      + (Array.isArray(value.versions) ? value.versions.length : 0)
      + (Array.isArray(value.collection_ontologies) ? value.collection_ontologies.length : 0);
  }
  if (name === 'knowledge') {
    const provenance = value.provenance as JsonRecord | undefined;
    return ['entities', 'entity_aliases', 'relations', 'statements'].reduce(
      (total, key) => total + (Array.isArray(value[key]) ? value[key].length : 0), 0,
    ) + ['documents', 'document_versions', 'fragments', 'evidence', 'source_access', ...provenanceTransferTables].reduce(
      (total, key) => total + (Array.isArray(provenance?.[key]) ? (provenance?.[key] as unknown[]).length : 0), 0,
    );
  }
  if (name === 'pages') return (Array.isArray(value.wiki) ? value.wiki.length : 0) + (Array.isArray(value.faq) ? value.faq.length : 0)
    + (Array.isArray(value.categories) ? value.categories.length : 0);
  return Object.values(value).reduce<number>((total, item) => total + (Array.isArray(item) ? item.length : 0), 0);
}

function manifestSigningBytes(manifest: KnowledgePackageManifest): string {
  return canonicalJson({
    ...manifest,
    signature: { ...manifest.signature, hmac: EMPTY_HMAC },
  });
}

function tenantSigningIdentity(tenantId: string): { keyReference: string; keyVersion: number; key: Buffer | Uint8Array } {
  const row = getDb().prepare('SELECT encryption_key_ref, key_version FROM tenants WHERE id = ?')
    .get(tenantId) as { encryption_key_ref: string; key_version: number } | undefined;
  const keyReference = row?.encryption_key_ref || `tenant:${tenantId}`;
  const keyVersion = Number(row?.key_version || 1);
  const key = configuredTenantKeyResolver(keyReference, keyVersion);
  if (!key) throw new PackageError(503, 'PACKAGE_SIGNING_KEY_UNAVAILABLE', 'The tenant package-signing key is unavailable.');
  return { keyReference, keyVersion, key };
}

function packageSections(tenantId: string, collectionId?: string, accessScope?: EffectiveScope): Record<SectionName, unknown> {
  const scoped = scopedRows(tenantId, collectionId);
  const sourceAccess = collectSourceAccess(tenantId, scoped.documents);
  if (sourceAccess.some(entry => entry.restricted) && !accessScope) throw new PackageError(403, 'PACKAGE_EXPORT_SCOPE_REQUIRED', 'Permission-managed sources require the exporting principal’s current access scope.');
  const packageOntologyId = collectionId ? activeOntologyPackForCollection(tenantId, collectionId) : undefined;
  const ontology = listOntologyExtensions(tenantId, packageOntologyId ? { packageId: packageOntologyId } : {}) as JsonRecord;
  const effectiveOntology = getEffectiveOntology(tenantId, packageOntologyId);
  const current = getDb().prepare(`SELECT version, compatibility_grade, state_json, change_kind, created_at
    FROM ontology_versions WHERE tenant_id = ? AND is_current = 1`).get(tenantId) as StoredRow;
  const fragmentConfiguration = collectionId
    ? rawRows(`SELECT analyzer_id, analyzer_version, embedding_version, language, count(*) AS fragment_count
        FROM fragments WHERE tenant_id = ? AND collection_id = ?
        GROUP BY analyzer_id, analyzer_version, embedding_version, language
        ORDER BY analyzer_id, analyzer_version, embedding_version, language`, tenantId, collectionId)
    : rawRows(`SELECT analyzer_id, analyzer_version, embedding_version, language, count(*) AS fragment_count
        FROM fragments WHERE tenant_id = ?
        GROUP BY analyzer_id, analyzer_version, embedding_version, language
        ORDER BY analyzer_id, analyzer_version, embedding_version, language`, tenantId);
  const modelMetadata = rawRows(`SELECT id, tenant_id, name, kind, endpoint, capabilities_json, cost_json,
      data_policy, health, status, content_sha256, updated_at FROM model_registry WHERE tenant_id = ? ORDER BY id`, tenantId)
    .map(parseModelRow);
  const toolSchemas = rawRows('SELECT * FROM tool_schema_registry WHERE tenant_id = ? ORDER BY name, version', tenantId)
    .map((row) => ({ ...row, schema: parseJson(row.schema_json, {}) }));
  const supplyChain = rawRows(`SELECT id, tenant_id, attestation_type, content_json, content_sha256, created_at, updated_at
    FROM supply_chain_attestations WHERE tenant_id = ? ORDER BY id`, tenantId)
    .map((row) => ({ ...row, content: parseJson(row.content_json, {}) }));
  const tenant = getDb().prepare(`SELECT id, name, settings_json, quota_profile_json, feature_flags_json,
      key_version, status, created_at, updated_at FROM tenants WHERE id = ?`).get(tenantId) as StoredRow | undefined;
  return {
    ontology: {
      // The signed manifest identifies the tenant ontology version. The
      // collection pack version is recorded separately in effective.
      current_version: String(current.version),
      compatibility_grade: String(current.compatibility_grade),
      current_change_kind: current.change_kind,
      state: effectiveOntology.extension_state,
      effective: effectiveOntology,
      extensions: (Array.isArray(ontology.extensions) ? ontology.extensions : [])
        .filter((extension) => extension && typeof extension === 'object' && (extension as JsonRecord).status === 'applied'),
      versions: ontology.versions,
      collection_ontologies: collectionId ? [] : scoped.collections.flatMap(collection => {
        const packageId = activeOntologyPackForCollection(tenantId, String(collection.id));
        if (!packageId) return [];
        const pack = getDb().prepare('SELECT name,description,state_json FROM ontology_packs WHERE tenant_id=? AND id=?').get(tenantId, packageId) as StoredRow;
        return [{collection_id: collection.id, source_pack_id: packageId, name: pack.name, description: pack.description, state: parseJson(pack.state_json, {})}];
      }),
    },
    knowledge: {
      entities: scoped.entities.map(parsedEntity),
      entity_aliases: scoped.aliases,
      relations: scoped.relations,
      statements: scoped.statements.map(parsedStatement),
      provenance: {
        documents: scoped.documents,
        document_versions: scoped.versions,
        fragments: scoped.fragments,
        evidence: scoped.evidence,
        source_access: sourceAccess,
        ...collectPackageProvenance(tenantId, scoped.documents, scoped.versions, scoped.fragments, scoped.evidence),
      },
    },
    pages: {
      wiki: scoped.pages.filter((row) => row.page_type === 'wiki').map(parsedPage),
      faq: scoped.pages.filter((row) => row.page_type === 'faq').map(parsedPage),
      categories: scoped.categories,
    },
    index_configuration: {
      fragment_indexes: fragmentConfiguration,
      model_metadata: modelMetadata,
      tool_schemas: toolSchemas,
      supply_chain: supplyChain,
    },
    policies: {
      tenant: tenant ? {
        id: tenant.id,
        name: tenant.name,
        settings: parseJson(tenant.settings_json, {}),
        quota_profile: parseJson(tenant.quota_profile_json, { name: 'default' }),
        feature_flags: parseJson(tenant.feature_flags_json, {}),
        key_version: tenant.key_version,
      } : null,
      collections: scoped.collections,
      collection_policies: scoped.policies.map((row) => ({
        ...row,
        source: parseJson(row.source_json, {}),
        processing_policy: parseJson(row.processing_policy_json, {}),
      })),
      acl_defaults: {
        default_security_label: 'internal',
        deny_by_default: true,
        visible_statuses: ['published', 'approved', 'validated'],
        policy_versions: ['knowledge-access@1.4.0', 'existence-leak@1.1.0'],
      },
    },
  };
}

export function exportKnowledgePackage(input: {
  tenantId: string;
  principalId: string;
  correlationId: string;
  scopeType?: 'tenant' | 'collection';
  collectionId?: string;
  accessScope?: EffectiveScope;
}): JsonRecord {
  const scopeType = input.scopeType || (input.collectionId ? 'collection' : 'tenant');
  if (!['tenant', 'collection'].includes(scopeType)) {
    throw new PackageError(400, 'PACKAGE_SCOPE_INVALID', 'scope_type must be tenant or collection.');
  }
  if (scopeType === 'collection' && !input.collectionId) {
    throw new PackageError(400, 'PACKAGE_COLLECTION_REQUIRED', 'collection_id is required for a collection package.');
  }
  if (scopeType === 'tenant' && input.collectionId) {
    throw new PackageError(400, 'PACKAGE_SCOPE_INVALID', 'collection_id is only valid for collection packages.');
  }
  getEffectiveOntology(input.tenantId);
  const current = getDb().prepare(`SELECT version, compatibility_grade FROM ontology_versions
    WHERE tenant_id = ? AND is_current = 1`).get(input.tenantId) as { version: string; compatibility_grade: CompatibilityGrade };
  if (input.accessScope && (input.accessScope.tenantId !== input.tenantId || input.accessScope.principalId !== input.principalId)) throw new PackageError(403, 'PACKAGE_EXPORT_SCOPE_DENIED', 'The exporting scope does not match its actor.');
  const sections = packageSections(input.tenantId, input.collectionId, input.accessScope);
  validateSourceAccess((sections.knowledge as JsonRecord).provenance as JsonRecord, PACKAGE_SCHEMA_VERSION);
  if (input.accessScope) assertPackageReadAccess(input.accessScope, sections);
  validateStructuredPackage(sections.knowledge as JsonRecord, PACKAGE_SCHEMA_VERSION, true);
  const packageId = id('pkg');
  const createdAt = nowIso();
  const signing = tenantSigningIdentity(input.tenantId);
  const entries = SECTION_NAMES.map((name) => {
    const serialized = canonicalJson(sections[name]);
    return {
      name,
      sha256: sha256(serialized),
      bytes: Buffer.byteLength(serialized, 'utf8'),
      records: countSection(name, sections[name]),
    } satisfies KnowledgePackageManifestSection;
  });
  const manifest: KnowledgePackageManifest = {
    schema_version: PACKAGE_SCHEMA_VERSION,
    package_id: packageId,
    package_version: PACKAGE_VERSION,
    source_tenant_id: input.tenantId,
    scope: scopeType === 'collection'
      ? { type: 'collection', collection_id: String(input.collectionId) }
      : { type: 'tenant' },
    created_at: createdAt,
    ontology_version: current.version,
    compatibility_grade: current.compatibility_grade,
    sections: entries,
    signature: {
      algorithm: SIGNATURE_ALGORITHM,
      key_reference: signing.keyReference,
      key_version: signing.keyVersion,
      hmac: EMPTY_HMAC,
    },
  };
  manifest.signature.hmac = signTenantArtifact(manifestSigningBytes(manifest), signing.key, {
    tenantId: input.tenantId,
    purpose: SIGNATURE_PURPOSE,
    keyReference: signing.keyReference,
    keyVersion: signing.keyVersion,
  });
  const document: KnowledgePackageDocument = { manifest, sections };
  // Canonical bytes are the package-file identity used consistently by export,
  // import approval binding, and long-term integrity verification.
  const content = Buffer.from(canonicalJson(document), 'utf8');
  const objectStoreName = adapterRegistry.selectedName('objectStore');
  const objectKey = `knowledge-packages/${sha256(input.tenantId).slice(0, 24)}/exports/${packageId}.json`;
  const stored = adapterRegistry.resolve('objectStore').write(objectKey, content, { overwrite: false });
  getDb().prepare(`INSERT INTO knowledge_packages
    (id, tenant_id, scope_type, collection_id, package_version, ontology_version, compatibility_grade,
     object_store_name, object_key, manifest_json, content_sha256, size_bytes, created_by, created_at, verified_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    packageId, input.tenantId, scopeType, input.collectionId || null, PACKAGE_VERSION, current.version,
    current.compatibility_grade, objectStoreName, objectKey, JSON.stringify(manifest), sha256(content), stored.bytes,
    input.principalId, createdAt, createdAt,
  );
  appendAudit({
    tenantId: input.tenantId,
    principalId: input.principalId,
    action: 'package.export',
    resourceType: 'knowledge_package',
    resourceId: packageId,
    correlationId: input.correlationId,
    details: { scope_type: scopeType, collection_id: input.collectionId || null, content_sha256: sha256(content), size_bytes: stored.bytes },
  });
  return {
    id: packageId,
    package_id: packageId,
    package_version: PACKAGE_VERSION,
    scope: manifest.scope,
    ontology_version: current.version,
    compatibility_grade: current.compatibility_grade,
    object_store: { name: objectStoreName, key: objectKey },
    file_path: objectKey,
    content_sha256: sha256(content),
    size_bytes: stored.bytes,
    created_at: createdAt,
    manifest,
    package: document,
  };
}

/** Also used for an HTTP idempotency replay: an old export response must not bypass current access. */
export function assertPackageReadAccess(scope: EffectiveScope, sections: Record<string, unknown>): void {
  const knowledge = plainJsonRecord(sections.knowledge), provenance = plainJsonRecord(knowledge.provenance), pages = plainJsonRecord(sections.pages);
  const canReadRow = (row: StoredRow, document = false) => AuthorizationService.canRead(scope, {tenantId: String(row.tenant_id),
    collectionId: row.collection_id == null ? undefined : String(row.collection_id), projectId: row.project_id == null ? undefined : String(row.project_id),
    securityLabel: String(row.security_label || 'internal'), ...(document ? {resourceType: 'document', resourceId: String(row.id)} : {})}, 0, true);
  const denied = () => {throw new PackageError(403, 'PACKAGE_EXPORT_SCOPE_DENIED', 'The exported content is outside the principal’s current access. Create a new export within a readable collection.');};
  for (const document of recordArray(provenance.documents)) {
    const current = getDb().prepare('SELECT * FROM documents WHERE tenant_id=? AND id=?').get(scope.tenantId, String(document.id)) as StoredRow | undefined;
    if (!current || !canReadRow(document, true) || !canReadRow(current, true)) denied();
  }
  for (const version of recordArray(provenance.document_versions)) {
    if (!getDb().prepare('SELECT 1 FROM document_versions WHERE tenant_id=? AND document_id=? AND id=?').get(scope.tenantId, String(version.document_id), String(version.id))
      || !verifiedSourceVersionReadable(scope, String(version.id), 0, true)) denied();
  }
  for (const [table, rows] of [['fragments', provenance.fragments], ['evidence', provenance.evidence], ['entities', knowledge.entities],
    ['relations', knowledge.relations], ['statements', knowledge.statements], ['materialized_pages', pages.wiki], ['materialized_pages', pages.faq]] as const) {
    for (const row of recordArray(rows)) {
      const current = getDb().prepare(`SELECT * FROM ${table} WHERE tenant_id=? AND id=?`).get(scope.tenantId, String(row.id)) as StoredRow | undefined;
      if (!current || !canReadRow(row) || !canReadRow(current)) denied();
    }
  }
  for (const row of recordArray(provenance.deleted_evidence_access)) {
    if (![row.evidence_label, row.fragment_label].every(label => AuthorizationService.canRead(scope, {tenantId: scope.tenantId, securityLabel: String(label)}))) denied();
  }
}

export function listKnowledgePackages(tenantId: string): JsonRecord[] {
  return (getDb().prepare('SELECT * FROM knowledge_packages WHERE tenant_id = ? ORDER BY created_at DESC, id DESC')
    .all(tenantId) as unknown as StoredRow[]).map((row) => ({
      id: row.id,
      package_id: row.id,
      tenant_id: row.tenant_id,
      scope_type: row.scope_type,
      collection_id: row.collection_id,
      package_version: row.package_version,
      ontology_version: row.ontology_version,
      compatibility_grade: row.compatibility_grade,
      object_store: { name: row.object_store_name, key: row.object_key },
      file_path: row.object_key,
      content_sha256: row.content_sha256,
      size_bytes: Number(row.size_bytes),
      status: row.status,
      created_by: row.created_by,
      created_at: row.created_at,
      verified_at: row.verified_at,
      manifest: parseJson(row.manifest_json, {}),
    }));
}

export function readKnowledgePackage(tenantId: string, packageId: string): Buffer {
  const row = getDb().prepare(`SELECT id, object_store_name, object_key, content_sha256 FROM knowledge_packages
    WHERE tenant_id = ? AND id = ?`).get(tenantId, packageId) as {
      id: string; object_store_name: string; object_key: string; content_sha256: string;
    } | undefined;
  if (!row) throw new PackageError(404, 'PACKAGE_NOT_FOUND', 'The exported knowledge package was not found.');
  try {
    const content = adapterRegistry.resolve('objectStore', row.object_store_name).read(row.object_key);
    const verification = verifyKnowledgePackage(content);
    if (sha256(content) !== row.content_sha256 || !verification.valid || verification.package_id !== row.id) {
      throw new PackageError(400, 'PACKAGE_SIGNATURE_INVALID',
        'The stored package bytes or signed package identity do not match the export record.');
    }
    return content;
  } catch (error) {
    if (error instanceof PackageError) throw error;
    throw new PackageError(409, 'PACKAGE_FILE_UNAVAILABLE',
      error instanceof Error ? error.message : 'The exported knowledge package file is unavailable.');
  }
}

function decodePackage(input: unknown): { document: KnowledgePackageDocument; serialized: string } {
  let value = input;
  if (value && typeof value === 'object' && !Array.isArray(value) && 'package' in (value as JsonRecord)
    && !('manifest' in (value as JsonRecord))) value = (value as JsonRecord).package;
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) value = Buffer.from(value).toString('utf8');
  if (typeof value === 'string') {
    try { value = JSON.parse(value) as unknown; } catch {
      throw new PackageError(400, 'PACKAGE_MANIFEST_INVALID', 'The knowledge package is not valid JSON.');
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new PackageError(400, 'PACKAGE_MANIFEST_INVALID', 'A knowledge package JSON object is required.');
  }
  return { document: value as KnowledgePackageDocument, serialized: canonicalJson(value) };
}

function validatePackage(input: unknown): { document: KnowledgePackageDocument; serialized: string } {
  const decoded = decodePackage(input);
  if (!validatePackageSchema(decoded.document)) {
    const detail = (validatePackageSchema.errors || [])
      .map((error) => `${error.instancePath || '/'} ${error.message}`).join('; ');
    throw new PackageError(400, 'PACKAGE_MANIFEST_INVALID', detail || 'The package manifest does not match the required schema.');
  }
  const names = decoded.document.manifest.sections.map((section) => section.name);
  if (new Set(names).size !== SECTION_NAMES.length || SECTION_NAMES.some((name) => !names.includes(name))) {
    throw new PackageError(400, 'PACKAGE_MANIFEST_INVALID', 'The manifest must list each package section exactly once.');
  }
  const requiredArrays: Array<[JsonRecord, string[], string]> = [
    [sectionRecord(decoded.document, 'ontology'), ['extensions', 'versions'], 'ontology'],
    [sectionRecord(decoded.document, 'knowledge'), ['entities', 'entity_aliases', 'relations', 'statements'], 'knowledge'],
    [sectionRecord(decoded.document, 'pages'), ['wiki', 'faq'], 'pages'],
    [sectionRecord(decoded.document, 'index_configuration'), ['fragment_indexes', 'model_metadata', 'tool_schemas', 'supply_chain'], 'index_configuration'],
    [sectionRecord(decoded.document, 'policies'), ['collections', 'collection_policies'], 'policies'],
  ];
  const knowledge = sectionRecord(decoded.document, 'knowledge');
  const provenance = plainJsonRecord(knowledge.provenance);
  requiredArrays.push([provenance, ['documents', 'document_versions', 'fragments', 'evidence'], 'knowledge.provenance']);
  for (const [section, keys, label] of requiredArrays) {
    for (const key of keys) {
      if (!Array.isArray(section[key])) {
        throw new PackageError(400, 'PACKAGE_MANIFEST_INVALID', `${label}.${key} must be an array.`);
      }
    }
  }
  const ontologySection = sectionRecord(decoded.document, 'ontology');
  if (decoded.document.manifest.schema_version !== '1.0.0') {
    if (!Array.isArray(ontologySection.collection_ontologies)) throw new PackageError(400, 'PACKAGE_MANIFEST_INVALID', 'Collection ontology records are required.');
    const collectionIds = new Set(recordArray(sectionRecord(decoded.document, 'policies').collections).map(row => row.id));
    const seen = new Set<string>();
    for (const value of ontologySection.collection_ontologies) {
      const row = plainJsonRecord(value);
      if (typeof row.collection_id !== 'string' || !collectionIds.has(row.collection_id) || seen.has(row.collection_id)
        || typeof row.source_pack_id !== 'string' || !row.state || typeof row.state !== 'object' || Array.isArray(row.state)
        || decoded.document.manifest.scope.type === 'collection') throw new PackageError(400, 'PACKAGE_MANIFEST_INVALID', 'Collection ontology scope is invalid.');
      seen.add(row.collection_id);
    }
  }
  const ontologyState = ontologySection.state;
  if (String(ontologySection.current_version || '') !== decoded.document.manifest.ontology_version
    || !ontologyState || typeof ontologyState !== 'object' || Array.isArray(ontologyState)) {
    throw new PackageError(400, 'PACKAGE_MANIFEST_INVALID',
      'The ontology section must contain the signed current ontology version and state.');
  }
  for (const entry of decoded.document.manifest.sections) {
    if (entry.records !== countSection(entry.name, decoded.document.sections[entry.name])) {
      throw new PackageError(400, 'PACKAGE_MANIFEST_INVALID',
        `The manifest record count for section ${entry.name} does not match its contents.`);
    }
  }
  const manifest = decoded.document.manifest;
  if (manifest.schema_version !== manifest.package_version) throw new PackageError(400, 'PACKAGE_MANIFEST_INVALID', 'Package schema and format versions must match.');
  const key = configuredTenantKeyResolver(manifest.signature.key_reference, manifest.signature.key_version);
  if (!key) throw new PackageError(503, 'PACKAGE_SIGNING_KEY_UNAVAILABLE', 'The package signing key is unavailable.');
  if (!verifyTenantArtifactSignature(manifestSigningBytes(manifest), manifest.signature.hmac, key, {
    tenantId: manifest.source_tenant_id,
    purpose: SIGNATURE_PURPOSE,
    keyReference: manifest.signature.key_reference,
    keyVersion: manifest.signature.key_version,
  })) {
    throw new PackageError(400, 'PACKAGE_SIGNATURE_INVALID', 'The package manifest signature is invalid.');
  }
  const mismatches = manifest.sections.flatMap((entry) => {
    const section = decoded.document.sections[entry.name];
    const serialized = canonicalJson(section);
    const actual = sha256(serialized);
    const bytes = Buffer.byteLength(serialized, 'utf8');
    return actual === entry.sha256 && bytes === entry.bytes ? [] : [{ entry, actual, bytes }];
  });
  if (mismatches.length) {
    throw new PackageError(400, 'PACKAGE_SECTION_HASH_INVALID', 'One or more package sections failed hash verification.', {
      mismatches: mismatches.map(({ entry, actual, bytes }) => ({
        section: entry.name, expected_sha256: entry.sha256, actual_sha256: actual,
        expected_bytes: entry.bytes, actual_bytes: bytes,
      })),
    });
  }
  validatePackageProvenance(provenance, manifest.source_tenant_id, manifest.schema_version !== '1.0.0');
  validateSourceAccess(provenance, manifest.schema_version);
  validateStructuredPackage(knowledge, manifest.schema_version);
  return decoded;
}

export function verifyKnowledgePackage(input: unknown): PackageVerification {
  const checkedAt = nowIso();
  try {
    const { document, serialized } = validatePackage(input);
    return {
      valid: true,
      checked_at: checkedAt,
      package_id: document.manifest.package_id,
      manifest: document.manifest,
      document,
      content_sha256: sha256(serialized),
      size_bytes: Buffer.byteLength(serialized, 'utf8'),
      findings: [],
    };
  } catch (error) {
    const packageError = error instanceof PackageError
      ? error
      : new PackageError(400, 'PACKAGE_MANIFEST_INVALID', error instanceof Error ? error.message : String(error));
    let packageId = 'unknown';
    try { packageId = decodePackage(input).document.manifest?.package_id || 'unknown'; } catch { /* malformed artifact */ }
    const mismatch = packageError.details.mismatches;
    const findings: PackageIntegrityFinding[] = Array.isArray(mismatch)
      ? mismatch.map((item) => {
        const value = item as JsonRecord;
        return {
          code: 'PACKAGE_SECTION_HASH_INVALID', severity: 'high', resource_type: 'package', resource_id: packageId,
          section: value.section,
          message: `Package section ${String(value.section)} failed integrity verification.`,
          expected_sha256: String(value.expected_sha256 || ''), actual_sha256: String(value.actual_sha256 || ''),
        };
      })
      : [{
        code: packageError.code, severity: 'high', resource_type: 'package', resource_id: packageId,
        message: packageError.message,
      }];
    return { valid: false, checked_at: checkedAt, code: packageError.code, package_id: packageId, findings };
  }
}

function assertImportablePackage(input: unknown): { document: KnowledgePackageDocument; serialized: string; bytes: number; hash: string } {
  const verification = verifyKnowledgePackage(input);
  if (!verification.valid || !verification.document) {
    const tampered = verification.code === 'PACKAGE_SIGNATURE_INVALID' || verification.code === 'PACKAGE_SECTION_HASH_INVALID';
    throw new PackageError(
      400,
      tampered ? 'PACKAGE_SIGNATURE_INVALID' : verification.code || 'PACKAGE_MANIFEST_INVALID',
      tampered ? 'The knowledge package signature or signed section digests are invalid.' : verification.findings[0]?.message || 'The package is invalid.',
      { findings: verification.findings },
    );
  }
  if (verification.document.manifest.schema_version === '1.0.0'
    && ['documents', 'document_versions', 'fragments', 'evidence'].some(key => recordArray(
      plainJsonRecord(sectionRecord(verification.document!, 'knowledge').provenance)[key]).length)) {
    throw new PackageError(409, 'PACKAGE_PROVENANCE_UPGRADE_REQUIRED', 'This older package omits source authorship and proof ancestry. Re-export its sources with package format 1.1.0 before importing.');
  }
  const serialized = canonicalJson(verification.document);
  return {
    document: verification.document,
    serialized,
    bytes: Buffer.byteLength(serialized, 'utf8'),
    hash: sha256(serialized),
  };
}

function semanticMajor(version: string): number {
  const match = /^(\d+)\.(\d+)\.(\d+)$/u.exec(version);
  if (!match) throw new PackageError(400, 'PACKAGE_MANIFEST_INVALID', 'The package ontology version is not semantic.');
  return Number(match[1]);
}

function currentOntologyVersion(tenantId: string): string {
  getEffectiveOntology(tenantId);
  const row = getDb().prepare('SELECT version FROM ontology_versions WHERE tenant_id = ? AND is_current = 1')
    .get(tenantId) as { version: string };
  return row.version;
}

function assertCompatible(tenantId: string, document: KnowledgePackageDocument): string {
  const current = currentOntologyVersion(tenantId);
  if (semanticMajor(document.manifest.ontology_version) !== semanticMajor(current)) {
    throw new PackageError(409, 'PACKAGE_INCOMPATIBLE',
      `Package ontology ${document.manifest.ontology_version} is not compatible with tenant ontology ${current}.`, {
        package_ontology_version: document.manifest.ontology_version,
        tenant_ontology_version: current,
      });
  }
  return current;
}

function sectionRecord(document: KnowledgePackageDocument, name: SectionName): JsonRecord {
  const section = document.sections[name];
  return section && typeof section === 'object' && !Array.isArray(section) ? section as JsonRecord : {};
}

function recordArray(value: unknown): StoredRow[] {
  return Array.isArray(value)
    ? value.filter((item): item is StoredRow => Boolean(item && typeof item === 'object' && !Array.isArray(item)))
    : [];
}

export interface PackageConflict extends JsonRecord {
  resource_type: 'entity' | 'statement';
  id: string;
  tenant_id: string;
  foreign_tenant: boolean;
}

function detectConflicts(tenantId: string, document: KnowledgePackageDocument): PackageConflict[] {
  const knowledge = sectionRecord(document, 'knowledge');
  const definitions: Array<{ type: 'entity' | 'statement'; table: string; rows: StoredRow[] }> = [
    { type: 'entity', table: 'entities', rows: recordArray(knowledge.entities) },
    { type: 'statement', table: 'statements', rows: recordArray(knowledge.statements) },
  ];
  const conflicts: PackageConflict[] = [];
  for (const definition of definitions) {
    const values = [...new Set(definition.rows.map((row) => String(row.id || '')).filter(Boolean))];
    for (let offset = 0; offset < values.length; offset += 400) {
      const chunk = values.slice(offset, offset + 400);
      const existing = getDb().prepare(`SELECT id, tenant_id FROM ${definition.table}
        WHERE id IN (${chunk.map(() => '?').join(',')})`).all(...chunk) as Array<{ id: string; tenant_id: string }>;
      conflicts.push(...existing.map((row) => ({
        resource_type: definition.type,
        id: row.id,
        tenant_id: row.tenant_id,
        foreign_tenant: row.tenant_id !== tenantId,
      })));
    }
  }
  return conflicts.sort((a, b) => `${a.resource_type}:${a.id}`.localeCompare(`${b.resource_type}:${b.id}`));
}

function importTargetStateSha256(tenantId: string): string {
  const tables: Array<{ table: string; order: string }> = [
    { table: 'collections', order: 'id' },
    { table: 'collection_policies', order: 'collection_id' },
    { table: 'documents', order: 'id' },
    { table: 'document_versions', order: 'id' },
    { table: 'fragments', order: 'id' },
    { table: 'evidence', order: 'id' },
    { table: 'source_provenance', order: 'version_id' },
    { table: 'source_reviews', order: 'id' },
    { table: 'verified_source_versions', order: 'version_id' },
    { table: 'verified_source_links', order: 'version_id,evidence_id' },
    { table: 'deleted_evidence_access', order: 'evidence_id' },
    { table: 'source_imports', order: 'version_id,source_tenant_id,package_sha256' },
    { table: 'package_document_access', order: 'document_id' },
    { table: 'connector_items', order: 'connector_id,source_item_id' },
    { table: 'connector_principal_map', order: 'connector_id,source_account' },
    { table: 'resource_acl', order: 'resource_type,resource_id,connector_id,source_account,permission' },
    { table: 'ontology_packs', order: 'id' },
    { table: 'ontology_pack_versions', order: 'id' },
    { table: 'entities', order: 'id' },
    { table: 'entity_aliases', order: 'entity_id, normalized_alias' },
    { table: 'relations', order: 'id' },
    { table: 'statements', order: 'id' },
    { table: 'materialized_pages', order: 'id' },
  ];
  const tenant = getDb().prepare(`SELECT settings_json, quota_profile_json, feature_flags_json, updated_at
    FROM tenants WHERE id = ?`).get(tenantId) as StoredRow | undefined;
  const ontology = getDb().prepare(`SELECT version, compatibility_grade, state_json FROM ontology_versions
    WHERE tenant_id = ? AND is_current = 1`).get(tenantId) as StoredRow | undefined;
  const rows = Object.fromEntries(tables.map(({ table, order }) => [
    table,
    rawRows(`SELECT * FROM ${table} WHERE tenant_id = ? ORDER BY ${order}`, tenantId),
  ]));
  return sha256(canonicalJson({ tenant: tenant || null, ontology: ontology || null, rows, identity_state: packageIdentityState(tenantId) }));
}

function normalizeMergeStrategy(value: unknown, conflicts: PackageConflict[]): PackageMergeStrategy | undefined {
  if (value == null || value === '') {
    if (conflicts.length) {
      throw new PackageError(409, 'PACKAGE_CONFLICT', 'Entity or statement identifiers already exist; choose skip or overwrite.', {
        conflicts,
        allowed_merge_strategies: ['skip', 'overwrite'],
      }, 'Knowledge package conflicts detected');
    }
    return undefined;
  }
  if (value !== 'skip' && value !== 'overwrite') {
    throw new PackageError(400, 'PACKAGE_MERGE_STRATEGY_INVALID', 'merge_strategy must be skip or overwrite.');
  }
  if (value === 'overwrite' && conflicts.some((conflict) => conflict.foreign_tenant)) {
    throw new PackageError(409, 'PACKAGE_CONFLICT', 'Overwrite cannot replace identifiers owned by another tenant.', {
      conflicts,
      allowed_merge_strategies: ['skip'],
    }, 'Knowledge package conflicts detected');
  }
  return value;
}

function tableColumns(table: string): string[] {
  return (getDb().prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((column) => column.name);
}

function insertRows(
  table: string,
  rows: StoredRow[],
  options: {
    tenantId: string;
    strategy?: PackageMergeStrategy;
    overwriteById?: boolean;
    overwriteConflictColumns?: string[];
  },
): number {
  const available = new Set(tableColumns(table));
  let changed = 0;
  for (const original of rows) {
    const row: Record<string, unknown> = { ...original, tenant_id: options.tenantId };
    const columns = Object.keys(row).filter((column) => available.has(column) && row[column] !== undefined);
    if (columns.length === 0) continue;
    const conflictColumns = options.overwriteConflictColumns
      || (options.overwriteById && columns.includes('id') ? ['id'] : []);
    if (available.has('tenant_id') && available.has('id') && row.id != null) {
      const owner = getDb().prepare(`SELECT tenant_id FROM ${table} WHERE id = ?`).get(String(row.id)) as { tenant_id: string } | undefined;
      if (owner && owner.tenant_id !== options.tenantId) continue;
    }
    const updateColumns = columns.filter((column) => !conflictColumns.includes(column) && column !== 'tenant_id');
    const conflict = options.strategy === 'overwrite' && conflictColumns.length && updateColumns.length
      ? ` ON CONFLICT(${conflictColumns.join(',')}) DO UPDATE SET ${updateColumns.map((column) => `${column}=excluded.${column}`).join(',')}`
      : '';
    const verb = conflict ? 'INSERT' : 'INSERT OR IGNORE';
    const result = getDb().prepare(`${verb} INTO ${table} (${columns.join(',')})
      VALUES (${columns.map(() => '?').join(',')})${conflict}`).run(...columns.map((column) => row[column] as string | number | null));
    changed += Number(result.changes);
  }
  return changed;
}

function tenantOwnsId(table: string, tenantId: string, value: unknown): boolean {
  if (value == null || value === '') return false;
  return Boolean(getDb().prepare(`SELECT 1 FROM ${table} WHERE tenant_id = ? AND id = ?`).get(tenantId, String(value)));
}

function ontologyForKnowledgeRow(tenantId: string, row: StoredRow, fallback?: string): string | undefined {
  let evidenceId: string | number | null | undefined = row.evidence_id || jsonArray(row.evidence_ids_json)[0];
  const subject = !evidenceId && (row.subject_id || row.source_id) ? getDb().prepare('SELECT * FROM entities WHERE tenant_id=? AND id=?')
    .get(tenantId, String(row.subject_id || row.source_id)) as StoredRow | undefined : undefined;
  evidenceId ||= subject?.evidence_id;
  const anchor = subject || row;
  const sourceId = anchor.type === 'Document' ? anchor.external_id : typeof anchor.external_id === 'string' && anchor.external_id.startsWith('document-knowledge:')
    ? anchor.external_id.split(':')[1] : undefined;
  const collection = evidenceId ? getDb().prepare(`SELECT d.collection_id FROM evidence e JOIN documents d ON d.tenant_id=e.tenant_id AND d.id=e.document_id
    WHERE e.tenant_id=? AND e.id=? UNION ALL SELECT d.collection_id FROM deleted_evidence_access e JOIN documents d ON d.tenant_id=e.tenant_id AND d.id=e.document_id
    WHERE e.tenant_id=? AND e.evidence_id=? LIMIT 1`).get(tenantId, String(evidenceId), tenantId, String(evidenceId)) as StoredRow | undefined
    : sourceId ? getDb().prepare('SELECT collection_id FROM documents WHERE tenant_id=? AND id=?').get(tenantId, sourceId) as StoredRow | undefined : undefined;
  return collection ? activeOntologyPackForCollection(tenantId, String(collection.collection_id)) || fallback : fallback;
}

function rebuildFragmentIndexes(tenantId: string, rows: StoredRow[]): number {
  let rebuilt = 0;
  for (const source of rows) {
    const fragment = getDb().prepare(`SELECT f.id, f.collection_id, f.security_label, f.heading, f.content, d.title
      FROM fragments f JOIN documents d ON d.id = f.document_id AND d.tenant_id = f.tenant_id
      WHERE f.tenant_id = ? AND f.id = ?`).get(tenantId, String(source.id || '')) as StoredRow | undefined;
    if (!fragment) continue;
    getDb().prepare('DELETE FROM fragment_fts_morph WHERE tenant_id = ? AND fragment_id = ?')
      .run(tenantId, fragment.id);
    getDb().prepare('DELETE FROM fragment_fts_ngram WHERE tenant_id = ? AND fragment_id = ?')
      .run(tenantId, fragment.id);
    const morphText = `${String(fragment.title)} ${String(fragment.heading)} ${String(fragment.content)}`;
    const ngramText = `${String(fragment.title)} ${String(fragment.content)}`;
    getDb().prepare(`INSERT INTO fragment_fts_morph
      (fragment_id, tenant_id, collection_id, security_label, title, heading, analyzed)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
      fragment.id, tenantId, fragment.collection_id, fragment.security_label, fragment.title, fragment.heading,
      morphAnalyzer.analyze(morphText).join(' '),
    );
    getDb().prepare(`INSERT INTO fragment_fts_ngram
      (fragment_id, tenant_id, collection_id, security_label, title, ngrams)
      VALUES (?, ?, ?, ?, ?, ?)`).run(
      fragment.id, tenantId, fragment.collection_id, fragment.security_label, fragment.title,
      ngramAnalyzer.analyze(ngramText).join(' '),
    );
    rebuilt += 1;
  }
  return rebuilt;
}

function mergeStateValue(target: unknown, source: unknown, overwrite: boolean): JsonRecord {
  const targetState = target && typeof target === 'object' && !Array.isArray(target) ? target as JsonRecord : {};
  const sourceState = source && typeof source === 'object' && !Array.isArray(source) ? source as JsonRecord : {};
  const result: JsonRecord = {};
  for (const key of ['classes', 'properties', 'relation_types', 'constraints']) {
    const values = new Map<string, unknown>();
    const first = overwrite ? targetState[key] : sourceState[key];
    const second = overwrite ? sourceState[key] : targetState[key];
    for (const item of [...(Array.isArray(first) ? first : []), ...(Array.isArray(second) ? second : [])]) {
      const record = item && typeof item === 'object' && !Array.isArray(item) ? item as JsonRecord : undefined;
      const semanticName = typeof item === 'string' ? item
        : record?.name ?? record?.id ?? record?.type ?? record?.relation_type ?? record?.property;
      values.set(semanticName == null ? canonicalJson(item) : String(semanticName).toLocaleLowerCase(), item);
    }
    result[key] = [...values.values()];
  }
  const targetAliases = targetState.tool_aliases && typeof targetState.tool_aliases === 'object' && !Array.isArray(targetState.tool_aliases)
    ? targetState.tool_aliases as JsonRecord : {};
  const sourceAliases = sourceState.tool_aliases && typeof sourceState.tool_aliases === 'object' && !Array.isArray(sourceState.tool_aliases)
    ? sourceState.tool_aliases as JsonRecord : {};
  result.tool_aliases = overwrite ? { ...targetAliases, ...sourceAliases } : { ...sourceAliases, ...targetAliases };
  return result;
}

function applyOntologyState(tenantId: string, principalId: string, packageId: string, source: unknown, overwrite: boolean): number {
  const current = getDb().prepare('SELECT * FROM ontology_versions WHERE tenant_id = ? AND is_current = 1')
    .get(tenantId) as StoredRow;
  const sourceState = mergeStateValue({}, source, true);
  const merged = mergeStateValue(parseJson(current.state_json, {}), sourceState, overwrite);
  try {
    assertOntologyState(merged as unknown as Parameters<typeof assertOntologyState>[0]);
  } catch (error) {
    if (error instanceof OntologyError) throw new PackageError(422, 'PACKAGE_ONTOLOGY_INVALID', error.message);
    throw error;
  }
  const previousState = parseJson<JsonRecord>(current.state_json, {});
  if (canonicalJson(merged) === canonicalJson(previousState)) return 0;
  const changedExistingDefinition = ['classes', 'properties', 'relation_types', 'constraints'].some((key) => {
    const before = Array.isArray(previousState[key]) ? previousState[key] as unknown[] : [];
    const after = Array.isArray(merged[key]) ? merged[key] as unknown[] : [];
    const itemKey = (item: unknown): string => {
      const record = item && typeof item === 'object' && !Array.isArray(item) ? item as JsonRecord : undefined;
      return String(typeof item === 'string' ? item
        : record?.name ?? record?.id ?? record?.type ?? record?.relation_type ?? record?.property ?? canonicalJson(item))
        .toLocaleLowerCase();
    };
    const afterByKey = new Map(after.map((item) => [itemKey(item), canonicalJson(item)]));
    return before.some((item) => afterByKey.has(itemKey(item)) && afterByKey.get(itemKey(item)) !== canonicalJson(item));
  });
  const grade: CompatibilityGrade = changedExistingDefinition ? 'major' : 'minor';
  const match = /^(\d+)\.(\d+)\.(\d+)$/u.exec(String(current.version));
  if (!match) throw new PackageError(500, 'ONTOLOGY_VERSION_INVALID', 'The tenant ontology version is not semantic.');
  let major = Number(match[1]) + (grade === 'major' ? 1 : 0);
  let minor = grade === 'major' ? 0 : Number(match[2]) + 1;
  let version = `${major}.${minor}.0`;
  while (getDb().prepare('SELECT 1 FROM ontology_versions WHERE tenant_id = ? AND version = ?').get(tenantId, version)) {
    if (grade === 'major') major += 1;
    else minor += 1;
    version = `${major}.${minor}.0`;
  }
  const createdAt = nowIso();
  const extensionId = id('ontx');
  getDb().prepare(`INSERT INTO ontology_extensions
    (id, tenant_id, scope_type, package_id, description, classes_json, properties_json,
     relation_types_json, constraints_json, tool_aliases_json, change_kind, risk_classification,
     status, created_by, created_at, applied_at)
     VALUES (?, ?, 'tenant', NULL, ?, ?, ?, ?, ?, ?, ?, ?, 'applied', ?, ?, ?)`).run(
    extensionId, tenantId, `Ontology state imported from knowledge package ${packageId}.`,
    JSON.stringify(sourceState.classes || []), JSON.stringify(sourceState.properties || []),
    JSON.stringify(sourceState.relation_types || []), JSON.stringify(sourceState.constraints || []),
    JSON.stringify(sourceState.tool_aliases || {}), grade === 'major' ? 'narrowing' : 'addition',
    grade === 'major' ? 'destructive' : 'additive', principalId, createdAt, createdAt,
  );
  getDb().prepare('UPDATE ontology_versions SET is_current = 0 WHERE tenant_id = ? AND is_current = 1').run(tenantId);
  getDb().prepare(`INSERT INTO ontology_versions
    (id, tenant_id, version, compatibility_grade, change_kind, changelog_json, state_json,
     source_extension_id, is_current, created_by, created_at)
    VALUES (?, ?, ?, ?, 'package_import', ?, ?, ?, 1, ?, ?)`).run(
    id('ontv'), tenantId, version, grade,
    JSON.stringify([{ summary: `Imported ontology state from package ${packageId}.`, package_id: packageId }]),
    JSON.stringify(merged), extensionId, principalId, createdAt,
  );
  return 1;
}

function applyPackageDocument(input: {
  tenantId: string;
  principalId: string;
  correlationId: string;
  document: KnowledgePackageDocument;
  packageHash: string;
  sizeBytes: number;
  strategy?: PackageMergeStrategy;
  conflicts: PackageConflict[];
  migrationId: string;
  approvalId?: string;
  pendingMigration?: boolean;
  identityMappings?: unknown;
}): JsonRecord {
  const knowledge = sectionRecord(input.document, 'knowledge');
  const provenance = knowledge.provenance && typeof knowledge.provenance === 'object' && !Array.isArray(knowledge.provenance)
    ? knowledge.provenance as JsonRecord : {};
  const pages = sectionRecord(input.document, 'pages');
  const policies = sectionRecord(input.document, 'policies');
  const indexConfiguration = sectionRecord(input.document, 'index_configuration');
  const ontology = sectionRecord(input.document, 'ontology');
  const counts = transaction(() => {
    const entries = validateSourceAccess(provenance, input.document.manifest.schema_version);
    const mappings = normalizePackageMappings(input.tenantId, entries, input.identityMappings);
    assertPackageAccessCompatible(input.tenantId, input.document.manifest.source_tenant_id, entries, input.strategy === 'overwrite');
    const applied: JsonRecord = {};
    const sourceState = ontology.state ?? (ontology.effective as JsonRecord | undefined)?.extension_state;
    const ontologyPackageId = input.document.manifest.scope.type === 'collection'
      ? activeOntologyPackForCollection(input.tenantId, input.document.manifest.scope.collection_id)
        || `opack_${sha256(`${input.tenantId}:${input.document.manifest.source_tenant_id}:${input.document.manifest.scope.collection_id}`).slice(0, 24)}` : undefined;
    if (input.document.manifest.scope.type === 'collection' && input.document.manifest.scope.collection_id) {
      applied.ontology_versions = applyOntologyPackImport(
        input.tenantId, input.principalId, ontologyPackageId!,
        input.document.manifest.scope.collection_id, sourceState, input.strategy === 'overwrite',
      );
    } else {
      applied.ontology_versions = applyOntologyState(
        input.tenantId, input.principalId, input.document.manifest.package_id, sourceState, input.strategy === 'overwrite',
      );
    }
    const collectionRows = recordArray(policies.collections);
    applied.collections = insertRows('collections', collectionRows, { tenantId: input.tenantId });
    let collectionOntologies = 0;
    for (const row of recordArray(ontology.collection_ontologies)) {
      if (!tenantOwnsId('collections', input.tenantId, row.collection_id)) continue;
      const packId = activeOntologyPackForCollection(input.tenantId, String(row.collection_id))
        || `opack_${sha256(`${input.tenantId}:${input.document.manifest.source_tenant_id}:${row.source_pack_id}`).slice(0, 24)}`;
      collectionOntologies += applyOntologyPackImport(input.tenantId, input.principalId, packId, String(row.collection_id), row.state, input.strategy === 'overwrite');
    }
    applied.collection_ontologies = collectionOntologies;
    // A tenant import may replace a pack override that would conflict with the new tenant hierarchy.
    if (input.document.manifest.scope.type === 'tenant') {
      try { assertOntologyPackHierarchies(input.tenantId); } catch (error) {
        if (error instanceof OntologyError) throw new PackageError(422, 'PACKAGE_ONTOLOGY_INVALID', error.message);
        throw error;
      }
    }
    const policyRows = recordArray(policies.collection_policies)
      .filter((row) => tenantOwnsId('collections', input.tenantId, row.collection_id));
    applied.collection_policies = insertRows('collection_policies', policyRows, {
      tenantId: input.tenantId, strategy: input.strategy,
      overwriteConflictColumns: ['tenant_id', 'collection_id'],
    });
    const documentRows = recordArray(provenance.documents)
      .filter((row) => tenantOwnsId('collections', input.tenantId, row.collection_id));
    applied.documents = insertRows('documents', documentRows, { tenantId: input.tenantId });
    const versionRows = recordArray(provenance.document_versions)
      .filter((row) => tenantOwnsId('documents', input.tenantId, row.document_id));
    applied.document_versions = insertRows('document_versions', versionRows, { tenantId: input.tenantId });
    const fragmentRows = recordArray(provenance.fragments).filter((row) => (
      tenantOwnsId('documents', input.tenantId, row.document_id)
      && tenantOwnsId('document_versions', input.tenantId, row.version_id)
      && tenantOwnsId('collections', input.tenantId, row.collection_id)
    ));
    applied.fragments = insertRows('fragments', fragmentRows, { tenantId: input.tenantId });
    applied.fragment_indexes = rebuildFragmentIndexes(input.tenantId, fragmentRows);
    const evidenceRows = recordArray(provenance.evidence).filter((row) => (
      tenantOwnsId('documents', input.tenantId, row.document_id)
      && tenantOwnsId('fragments', input.tenantId, row.fragment_id)
    ));
    applied.evidence = insertRows('evidence', evidenceRows, { tenantId: input.tenantId });
    applied.provenance = importPackageProvenance(provenance, {tenantId: input.tenantId, principalId: input.principalId,
      sourceTenantId: input.document.manifest.source_tenant_id, packageId: input.document.manifest.package_id, packageHash: input.packageHash});
    applied.source_access = importPackageAccess({tenantId: input.tenantId, principalId: input.principalId, correlationId: input.correlationId, sourceTenantId: input.document.manifest.source_tenant_id,
      packageId: input.document.manifest.package_id, packageHash: input.packageHash, entries, mappings, overwrite: input.strategy === 'overwrite'});
    const structuredProofExists = (row: StoredRow, evidenceId: unknown) => tenantOwnsId('evidence', input.tenantId, evidenceId)
      || Boolean(row.verification_json && getDb().prepare('SELECT 1 FROM deleted_evidence_access WHERE tenant_id=? AND evidence_id=?').get(input.tenantId, String(evidenceId)));
    const entityRows = recordArray(knowledge.entities).filter((row) => (
      !row.evidence_id || tenantOwnsId('evidence', input.tenantId, row.evidence_id)
    )).map(row=>{
      try { return ontologyEntityForStorage(input.tenantId, row, ontologyForKnowledgeRow(input.tenantId, row, ontologyPackageId)) as StoredRow; } catch (error) {
        if (error instanceof OntologyError) throw new PackageError(422, 'PACKAGE_ONTOLOGY_INVALID', `Entity ${String(row.id || '')}: ${error.message}`);
        throw error;
      }
    });
    applied.entities = insertRows('entities', entityRows, {
      tenantId: input.tenantId, strategy: input.strategy, overwriteById: true,
    });
    const aliasRows = recordArray(knowledge.entity_aliases)
      .filter((row) => tenantOwnsId('entities', input.tenantId, row.entity_id));
    applied.entity_aliases = insertRows('entity_aliases', aliasRows, { tenantId: input.tenantId });
    const relationRows = recordArray(knowledge.relations).filter((row) => (
      tenantOwnsId('entities', input.tenantId, row.source_id)
      && tenantOwnsId('entities', input.tenantId, row.target_id)
      && (!row.evidence_id || structuredProofExists(row, row.evidence_id))
    ));
    for (const row of relationRows) {
      try { assertOntologyRelation(input.tenantId, row, ontologyForKnowledgeRow(input.tenantId, row, ontologyPackageId)); } catch (error) {
        if (error instanceof OntologyError) throw new PackageError(422, 'PACKAGE_ONTOLOGY_INVALID', `Relation ${String(row.id || '')}: ${error.message}`);
        throw error;
      }
    }
    applied.relations = insertRows('relations', relationRows.map(row => importedStructuredFact(row, 'relation')), {
      tenantId: input.tenantId, strategy: input.strategy, overwriteById: true,
    });
    const statementRows = recordArray(knowledge.statements).filter((row) => (
      (!row.subject_id || tenantOwnsId('entities', input.tenantId, row.subject_id))
      && jsonArray(row.evidence_ids ?? row.evidence_ids_json)
        .every((evidenceId) => structuredProofExists(row, evidenceId))
    ));
    for (const row of statementRows) {
      try {
        assertOntologyStatement(input.tenantId, {
          ...row,
          ...(row.verification_json ? {knowledge_status: 'candidate'} : {}),
          evidence_ids: jsonArray(row.evidence_ids ?? row.evidence_ids_json),
          artifact_ids: jsonArray(row.artifact_ids ?? row.artifact_ids_json),
        }, ontologyForKnowledgeRow(input.tenantId, row, ontologyPackageId), {allowDeletedEvidence: Boolean(row.verification_json)});
      } catch (error) {
        if (error instanceof OntologyError) throw new PackageError(422, 'PACKAGE_ONTOLOGY_INVALID', `Statement ${String(row.id || '')}: ${error.message}`);
        throw error;
      }
    }
    applied.statements = insertRows('statements', statementRows.map(row => importedStructuredFact(row, 'statement')), {
      tenantId: input.tenantId, strategy: input.strategy, overwriteById: true,
    });
    const sourceCategoryRows = recordArray(pages.categories);
    const categoryIdMap = new Map<string, string>();
    for (const sourceCategory of sourceCategoryRows) {
      const sourceId = String(sourceCategory.id || '');
      const name = typeof sourceCategory.name === 'string' ? sourceCategory.name.normalize('NFKC').trim().replace(/\s+/gu, ' ') : '';
      if (!sourceId || !name || name.length > 80) continue;
      const nameKey = name.toLocaleLowerCase('ko-KR');
      const existingByName = getDb().prepare('SELECT id FROM wiki_categories WHERE tenant_id = ? AND name_key = ?')
        .get(input.tenantId, nameKey) as { id: string } | undefined;
      if (existingByName) {
        categoryIdMap.set(sourceId, existingByName.id);
        if (input.strategy === 'overwrite') getDb().prepare('UPDATE wiki_categories SET description = ?, updated_at = ? WHERE tenant_id = ? AND id = ?')
          .run(String(sourceCategory.description || ''), nowIso(), input.tenantId, existingByName.id);
        continue;
      }
      const existingById = getDb().prepare('SELECT id FROM wiki_categories WHERE id = ?')
        .get(sourceId) as { id: string } | undefined;
      const targetId = existingById ? id('wcat') : sourceId;
      getDb().prepare(`INSERT INTO wiki_categories (id, tenant_id, name, name_key, description, created_by, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(targetId, input.tenantId, name, nameKey, String(sourceCategory.description || ''),
        input.principalId, nowIso(), nowIso());
      categoryIdMap.set(sourceId, targetId);
    }
    const pageRows = [...recordArray(pages.wiki), ...recordArray(pages.faq)].filter((row) => (
      jsonArray(row.evidence_ids ?? row.evidence_ids_json)
        .every((evidenceId) => tenantOwnsId('evidence', input.tenantId, evidenceId))
    )).map((row) => {
      const sourceCategoryId = String(row.category_id || '');
      const mappedCategoryId = categoryIdMap.get(sourceCategoryId)
        || (sourceCategoryId && tenantOwnsId('wiki_categories', input.tenantId, sourceCategoryId) ? sourceCategoryId : null);
      // A transferred verification is historical metadata, not a fact check in this tenant.
      const page = { ...row, category_id: mappedCategoryId, ...(row.generator_version === 'verified-change@1.0.0' ? {stale: 1} : {}) };
      const existingOwner = getDb().prepare('SELECT tenant_id FROM materialized_pages WHERE id = ?').get(String(row.id || '')) as { tenant_id: string } | undefined;
      const slugCollision = getDb().prepare('SELECT id FROM materialized_pages WHERE tenant_id = ? AND page_type = ? AND slug = ?')
        .get(input.tenantId, String(row.page_type || 'wiki'), String(row.slug || '')) as { id: string } | undefined;
      if ((existingOwner && existingOwner.tenant_id !== input.tenantId) || (slugCollision && slugCollision.id !== row.id)) {
        const newPageId = id('page');
        return { ...page, id: newPageId, slug: `${String(row.slug || 'wiki')}-${newPageId.slice(-8)}` };
      }
      return page;
    });
    applied.pages = insertRows('materialized_pages', pageRows, {
      tenantId: input.tenantId, strategy: input.strategy, overwriteById: true,
    });
    const modelRows = recordArray(indexConfiguration.model_metadata).map((row) => ({
      ...row,
      capabilities_json: JSON.stringify(row.capabilities || []),
      cost_json: JSON.stringify(row.cost || {}),
    } as StoredRow));
    applied.model_metadata = insertRows('model_registry', modelRows, { tenantId: input.tenantId });
    applied.tool_schemas = insertRows('tool_schema_registry', recordArray(indexConfiguration.tool_schemas), { tenantId: input.tenantId });
    const supplyChainRows = recordArray(indexConfiguration.supply_chain).map((row) => ({
      ...row,
      source_path: `knowledge-package:${input.document.manifest.package_id}`,
    } as StoredRow));
    applied.supply_chain = insertRows('supply_chain_attestations', supplyChainRows, { tenantId: input.tenantId });
    if (input.strategy === 'overwrite') {
      const tenant = policies.tenant && typeof policies.tenant === 'object' && !Array.isArray(policies.tenant)
        ? policies.tenant as JsonRecord : undefined;
      if (tenant) {
        const settings = plainJsonRecord(tenant.settings);
        settings.acl_defaults = policies.acl_defaults || settings.acl_defaults || {};
        getDb().prepare(`UPDATE tenants SET settings_json = ?, quota_profile_json = ?, feature_flags_json = ?, updated_at = ?
          WHERE id = ?`).run(
          JSON.stringify(settings), JSON.stringify(tenant.quota_profile || { name: 'default' }),
          JSON.stringify(tenant.feature_flags || {}), nowIso(), input.tenantId,
        );
        applied.tenant_policy = 1;
      }
    }
    const appliedAt = nowIso();
    if (input.pendingMigration) {
      getDb().prepare(`UPDATE knowledge_package_migrations SET status = 'completed', target_ontology_version = ?,
        conflicts_json = ?, applied_at = ? WHERE tenant_id = ? AND id = ? AND status = 'pending_approval'`).run(
        currentOntologyVersion(input.tenantId), JSON.stringify(input.conflicts), appliedAt, input.tenantId, input.migrationId,
      );
    } else {
      const appliedTargetVersion = currentOntologyVersion(input.tenantId);
      getDb().prepare(`INSERT INTO knowledge_package_migrations
        (id, tenant_id, package_id, source_tenant_id, source_ontology_version, target_ontology_version,
         merge_strategy, status, conflicts_json, approval_id, package_sha256, size_bytes, created_by, created_at, applied_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'completed', ?, ?, ?, ?, ?, ?, ?)`).run(
        input.migrationId, input.tenantId, input.document.manifest.package_id,
        input.document.manifest.source_tenant_id, input.document.manifest.ontology_version, appliedTargetVersion,
        input.strategy || null, JSON.stringify(input.conflicts), input.approvalId || null, input.packageHash,
        input.sizeBytes, input.principalId, appliedAt, appliedAt,
      );
    }
    return applied;
  });
  invalidateSearchCache();
  appendAudit({
    tenantId: input.tenantId,
    principalId: input.principalId,
    action: 'package.import',
    resourceType: 'knowledge_package_migration',
    resourceId: input.migrationId,
    correlationId: input.correlationId,
    details: {
      package_id: input.document.manifest.package_id,
      package_sha256: input.packageHash,
      merge_strategy: input.strategy || null,
      approval_id: input.approvalId || null,
      counts,
    },
  });
  const migration = getDb().prepare('SELECT * FROM knowledge_package_migrations WHERE tenant_id = ? AND id = ?')
    .get(input.tenantId, input.migrationId) as StoredRow;
  return {
    status: 'imported',
    migration: { ...migration, conflicts: parseJson(migration.conflicts_json, []), conflicts_json: undefined },
    counts,
    skipped_conflicts: input.strategy === 'skip' ? input.conflicts : [],
  };
}

export function previewKnowledgePackageImport(input: {tenantId: string; principal: Principal; package: unknown; mergeStrategy?: unknown; identityMappings?: unknown}): JsonRecord {
  assertPackageAdministrator(input.principal, input.tenantId);
  const validated = assertImportablePackage(input.package);
  const targetVersion = assertCompatible(input.tenantId, validated.document);
  const conflicts = detectConflicts(input.tenantId, validated.document);
  const strategy = normalizeMergeStrategy(input.mergeStrategy ?? 'skip', conflicts);
  const entries = validateSourceAccess(sectionRecord(validated.document, 'knowledge').provenance as JsonRecord, validated.document.manifest.schema_version);
  assertPackageAccessCompatible(input.tenantId, validated.document.manifest.source_tenant_id, entries, strategy === 'overwrite');
  const required = requiredPackageIdentities(entries);
  const mappings = input.identityMappings === undefined ? undefined : normalizePackageMappings(input.tenantId, entries, input.identityMappings);
  return {package_id: validated.document.manifest.package_id, source_tenant_id: validated.document.manifest.source_tenant_id,
    schema_version: validated.document.manifest.schema_version, package_sha256: validated.hash, size_bytes: validated.bytes,
    target_ontology_version: targetVersion, conflicts, merge_strategy: strategy || null,
    approval_required: strategy === 'overwrite' || validated.bytes > config.knowledgePackageImportDualControlBytes,
    ready: required.length === 0 || mappings !== undefined,
    restricted_documents: entries.filter(entry => entry.restricted).length,
    required_identities: required.map(principal => ({source_principal_id: principal, document_ids: entries.filter(entry => entry.principals.includes(principal)).map(entry => entry.document_id)})),
    identity_mappings: mappings, ...packageIdentityOptions(input.tenantId),
    retained_access_documents: strategy !== 'overwrite' ? entries.filter(entry => getDb().prepare('SELECT 1 FROM package_document_access WHERE tenant_id=? AND document_id=?').get(input.tenantId, entry.document_id)).map(entry => entry.document_id) : [],
  };
}

export function importKnowledgePackage(input: {
  tenantId: string;
  principal: Principal;
  correlationId: string;
  package: unknown;
  mergeStrategy?: unknown;
  identityMappings?: unknown;
}): JsonRecord {
  assertPackageAdministrator(input.principal, input.tenantId);
  const validated = assertImportablePackage(input.package);
  const targetVersion = assertCompatible(input.tenantId, validated.document);
  const conflicts = detectConflicts(input.tenantId, validated.document);
  const strategy = normalizeMergeStrategy(input.mergeStrategy, conflicts);
  const entries = validateSourceAccess(sectionRecord(validated.document, 'knowledge').provenance as JsonRecord, validated.document.manifest.schema_version);
  const identityMappings = normalizePackageMappings(input.tenantId, entries, input.identityMappings);
  assertPackageAccessCompatible(input.tenantId, validated.document.manifest.source_tenant_id, entries, strategy === 'overwrite');
  const migrationId = id('pmig');
  const needsApproval = strategy === 'overwrite' || validated.bytes > config.knowledgePackageImportDualControlBytes;
  if (!needsApproval) {
    return applyPackageDocument({
      tenantId: input.tenantId,
      principalId: input.principal.principalId,
      correlationId: input.correlationId,
      document: validated.document,
      packageHash: validated.hash,
      sizeBytes: validated.bytes,
      strategy,
      conflicts,
      migrationId,
      identityMappings,
    });
  }
  const objectStoreName = adapterRegistry.selectedName('objectStore');
  const stagedObjectKey = `knowledge-packages/${sha256(input.tenantId).slice(0, 24)}/staged/${migrationId}.json`;
  adapterRegistry.resolve('objectStore').write(stagedObjectKey, validated.serialized, { overwrite: false });
  const targetStateSha256 = importTargetStateSha256(input.tenantId);
  const binding = canonicalJson({
    target_tenant_id: input.tenantId,
    target_ontology_version: targetVersion,
    target_state_sha256: targetStateSha256,
    package_hash: validated.hash,
    merge_strategy: strategy || null,
    conflicts,
    identity_mappings: identityMappings,
  });
  const approval = transaction(() => {
    const created = createDualControlApproval({
      tenantId: input.tenantId,
      requestedBy: input.principal,
      requestType: 'manual',
      riskLevel: 'R3',
      summary: `Import knowledge package ${validated.document.manifest.package_id}.`,
      action: {
        kind: 'knowledge_package_import',
        migration_id: migrationId,
        package_id: validated.document.manifest.package_id,
        package_hash: validated.hash,
        merge_strategy: strategy || null,
        target_tenant_id: input.tenantId,
        target_ontology_version: targetVersion,
        target_state_sha256: targetStateSha256,
        identity_mappings: identityMappings,
        staged_object_store_name: objectStoreName,
        staged_object_key: stagedObjectKey,
        toolName: 'packages.import',
        toolVersion: PACKAGE_VERSION,
        argumentsHash: sha256(binding),
        target: validated.document.manifest.package_id,
        sessionId: null,
      },
      diff: { operation: 'knowledge_package_import', conflicts, merge_strategy: strategy || null, identity_mappings: identityMappings },
      preview: {
        package_id: validated.document.manifest.package_id,
        source_tenant_id: validated.document.manifest.source_tenant_id,
        size_bytes: validated.bytes,
        threshold_bytes: config.knowledgePackageImportDualControlBytes,
        overwrite: strategy === 'overwrite',
        dual_control: true,
      },
      correlationId: input.correlationId,
    });
    getDb().prepare(`INSERT INTO knowledge_package_migrations
      (id, tenant_id, package_id, source_tenant_id, source_ontology_version, target_ontology_version,
       merge_strategy, status, conflicts_json, approval_id, package_sha256, size_bytes,
       staged_object_store_name, staged_object_key, created_by, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'pending_approval', ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      migrationId, input.tenantId, validated.document.manifest.package_id,
      validated.document.manifest.source_tenant_id, validated.document.manifest.ontology_version, targetVersion,
      strategy || null, JSON.stringify(conflicts), created.id, validated.hash, validated.bytes,
      objectStoreName, stagedObjectKey, input.principal.principalId, nowIso(),
    );
    return created;
  });
  appendAudit({
    tenantId: input.tenantId,
    principalId: input.principal.principalId,
    action: 'package.import.request',
    resourceType: 'knowledge_package_migration',
    resourceId: migrationId,
    correlationId: input.correlationId,
    details: { approval_id: approval.id, package_id: validated.document.manifest.package_id, package_sha256: validated.hash,
      merge_strategy: strategy || null, size_bytes: validated.bytes, threshold_bytes: config.knowledgePackageImportDualControlBytes },
  });
  return { status: 'approval_required', migration_id: migrationId, approval_id: approval.id, approval };
}

export function finalizePackageImportApproval(input: {
  tenantId: string;
  approval: ApprovalRecord;
  principalId: string;
  correlationId: string;
}): JsonRecord | null {
  const action = input.approval.action;
  if (String(action.kind || '') !== 'knowledge_package_import' || String(action.toolName || action.tool_name || '') !== 'packages.import') {
    return null;
  }
  const migrationId = String(action.migration_id || '');
  const migration = getDb().prepare(`SELECT * FROM knowledge_package_migrations
    WHERE tenant_id = ? AND id = ? AND approval_id = ?`).get(input.tenantId, migrationId, input.approval.id) as StoredRow | undefined;
  if (!migration) throw new PackageError(404, 'PACKAGE_MIGRATION_NOT_FOUND', 'The approved package migration was not found.');
  if (input.approval.status === 'rejected' || input.approval.status === 'expired') {
    getDb().prepare(`UPDATE knowledge_package_migrations SET status = 'rejected'
      WHERE tenant_id = ? AND id = ? AND status = 'pending_approval'`).run(input.tenantId, migrationId);
    return { status: input.approval.status, migration_id: migrationId, approval_id: input.approval.id };
  }
  if (input.approval.status !== 'approved') {
    throw new PackageError(409, 'APPROVAL_NOT_APPROVED', 'The package import is blocked until approval is granted.');
  }
  if (input.approval.tenant_id !== input.tenantId || action.dual_control !== true
    || String(action.target_tenant_id || '') !== input.tenantId
    || String(action.package_hash || '') !== String(migration.package_sha256)
    || String(action.staged_object_store_name || '') !== String(migration.staged_object_store_name)
    || String(action.staged_object_key || '') !== String(migration.staged_object_key)) {
    throw new PackageError(409, 'KNOWLEDGE_PACKAGE_APPROVAL_BINDING_MISMATCH', 'The package import no longer matches its approval binding.');
  }
  const content = adapterRegistry.resolve('objectStore', String(migration.staged_object_store_name))
    .read(String(migration.staged_object_key));
  const validated = assertImportablePackage(content);
  const strategy = migration.merge_strategy == null ? undefined : String(migration.merge_strategy) as PackageMergeStrategy;
  const conflicts = detectConflicts(input.tenantId, validated.document);
  const targetVersion = assertCompatible(input.tenantId, validated.document);
  const targetStateSha256 = importTargetStateSha256(input.tenantId);
  const entries = validateSourceAccess(sectionRecord(validated.document, 'knowledge').provenance as JsonRecord, validated.document.manifest.schema_version);
  const identityMappings = normalizePackageMappings(input.tenantId, entries, action.identity_mappings);
  const binding = canonicalJson({
    target_tenant_id: input.tenantId,
    target_ontology_version: targetVersion,
    target_state_sha256: targetStateSha256,
    package_hash: validated.hash,
    merge_strategy: strategy || null,
    conflicts,
    identity_mappings: identityMappings,
  });
  if (validated.hash !== migration.package_sha256
    || targetVersion !== String(migration.target_ontology_version)
    || targetVersion !== String(action.target_ontology_version || '')
    || targetStateSha256 !== String(action.target_state_sha256 || '')
    || sha256(binding) !== String(action.argumentsHash || action.arguments_hash || '')) {
    throw new PackageError(409, 'KNOWLEDGE_PACKAGE_APPROVAL_BINDING_MISMATCH', 'The staged package or its conflict set changed after approval.');
  }
  normalizeMergeStrategy(strategy, conflicts);
  return applyPackageDocument({
    tenantId: input.tenantId,
    principalId: input.principalId,
    correlationId: input.correlationId,
    document: validated.document,
    packageHash: validated.hash,
    sizeBytes: validated.bytes,
    strategy,
    conflicts,
    migrationId,
    approvalId: input.approval.id,
    pendingMigration: true,
    identityMappings,
  });
}

export interface StoredPackageVerification extends JsonRecord {
  artifact_type: 'package';
  artifact_id: string;
  valid: boolean;
  checked_at: string;
  findings: PackageIntegrityFinding[];
}

export function verifyStoredPackages(tenantId?: string): StoredPackageVerification[] {
  const rows = (tenantId
    ? getDb().prepare('SELECT * FROM knowledge_packages WHERE tenant_id = ? ORDER BY created_at, id').all(tenantId)
    : getDb().prepare('SELECT * FROM knowledge_packages ORDER BY created_at, id').all()) as unknown as StoredRow[];
  return rows.map((row) => {
    const checkedAt = nowIso();
    const findings: PackageIntegrityFinding[] = [];
    try {
      const content = adapterRegistry.resolve('objectStore', String(row.object_store_name)).read(String(row.object_key));
      const actualContentHash = sha256(content);
      if (actualContentHash !== row.content_sha256) {
        findings.push({
          code: 'PACKAGE_FILE_HASH_INVALID', severity: 'high', resource_type: 'package', resource_id: String(row.id),
          message: 'The stored package file hash does not match its export record.',
          expected_sha256: String(row.content_sha256), actual_sha256: actualContentHash,
        });
      }
      const verification = verifyKnowledgePackage(content);
      findings.push(...verification.findings.map((finding) => ({ ...finding, resource_id: String(row.id) })));
    } catch (error) {
      findings.push({
        code: 'PACKAGE_FILE_UNAVAILABLE', severity: 'high', resource_type: 'package', resource_id: String(row.id),
        message: error instanceof Error ? error.message : String(error),
      });
    }
    const valid = findings.length === 0;
    getDb().prepare('UPDATE knowledge_packages SET status = ?, verified_at = ? WHERE tenant_id = ? AND id = ?')
      .run(valid ? 'exported' : 'corrupt', checkedAt, row.tenant_id, row.id);
    return { artifact_type: 'package', artifact_id: String(row.id), valid, checked_at: checkedAt, findings };
  });
}

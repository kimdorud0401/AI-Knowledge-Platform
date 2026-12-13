import fs from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { appendAudit } from './audit.js';
import { AuthorizationService } from './authz.js';
import { createApproval, getApproval, markApprovalExecuted } from './approvals.js';
import { config } from './config.js';
import { getDb, transaction, prepareRead } from './db.js';
import { id, nowIso, sha256 } from './id.js';
import type { EffectiveScope, Principal } from '../shared/types.js';
import {ontologyPropertyTypes,matchesOntologyPropertyType} from '../shared/ontology-property-types.js';
import { definitionSources, definitionTargets, directParents, relationEndpointTypes } from '../shared/ontology-graph.js';
import {entityWithProperties, entitySchemaView} from './entity-properties.js';
import { entityVisible, relationVisible } from './knowledge-visibility.js';
import {memoKnowledgeRead} from './knowledge-read.js';

type JsonRecord = Record<string, unknown>;
export type OntologyItem = string | JsonRecord;
export type OntologyChangeKind = 'addition' | 'removal' | 'description' | 'narrowing';
export type CompatibilityGrade = 'major' | 'minor' | 'patch';

export interface OntologyToolAlias {
  core_tool: string;
  preset_arguments: JsonRecord;
  description?: string;
}

export type OntologyToolAliases = Record<string, OntologyToolAlias>;

export interface OntologyState {
  classes: OntologyItem[];
  properties: OntologyItem[];
  relation_types: OntologyItem[];
  constraints: OntologyItem[];
  tool_aliases: OntologyToolAliases;
}

export interface OntologyExtensionInput {
  scope_type: 'tenant' | 'package';
  package_id?: string;
  description: string;
  classes: OntologyItem[];
  properties: OntologyItem[];
  relation_types: OntologyItem[];
  constraints: OntologyItem[];
  tool_aliases: OntologyToolAliases;
  change_kind: OntologyChangeKind;
  target_extension_id?: string;
}

interface OntologyExtensionRow extends JsonRecord {
  id: string;
  tenant_id: string;
  scope_type: 'tenant' | 'package';
  package_id: string | null;
  description: string;
  classes_json: string;
  properties_json: string;
  relation_types_json: string;
  constraints_json: string;
  tool_aliases_json: string;
  change_kind: OntologyChangeKind | 'rollback';
  risk_classification: 'additive' | 'destructive' | 'description-only';
  status: 'pending_review' | 'applied' | 'rejected';
  approval_id: string | null;
  target_extension_id: string | null;
  created_by: string;
  created_at: string;
  applied_at: string | null;
}

interface OntologyVersionRow extends JsonRecord {
  id: string;
  tenant_id: string;
  version: string;
  compatibility_grade: CompatibilityGrade;
  change_kind: string;
  changelog_json: string;
  state_json: string;
  source_extension_id: string | null;
  rollback_from_version: string | null;
  rollback_to_version: string | null;
  is_current: number;
  created_by: string;
  created_at: string;
}

interface OntologyPackRow extends JsonRecord {
  id: string;
  tenant_id: string;
  name: string;
  description: string;
  collection_id: string | null;
  version: string;
  status: 'draft' | 'active' | 'paused' | 'archived';
  state_json: string;
  created_by: string;
  created_at: string;
  updated_at: string;
}

interface OntologyPackVersionRow extends JsonRecord {
  id: string;
  tenant_id: string;
  package_id: string;
  version: string;
  compatibility_grade: CompatibilityGrade;
  change_kind: string;
  changelog_json: string;
  state_json: string;
  is_current: number;
  created_by: string;
  created_at: string;
}

export const CORE_ONTOLOGY_VERSION = '1.2.0';
export const CORE_CLASSES = [
  'Person', 'Organization', 'Project', 'Product', 'Document', 'Process', 'Task', 'Rule', 'Decision',
  'Risk', 'System', 'Event', 'Workflow', 'Entity',
] as const;
export const CORE_RELATION_TYPES = [
  'OWNED_BY', 'TECH_LED_BY', 'USES', 'HAS_RISK', 'GOVERNS', 'SELECTS', 'CONSTRAINS', 'REALIZED_BY',
  'BUILDS', 'DEPENDS_ON', 'PART_OF', 'REFERENCES',
] as const;

export const CORE_RELATION_DEFINITIONS: OntologyItem[] = [
  { name: 'OWNED_BY', label: '담당 주체', domain: ['Project', 'Process', 'System', 'Task'], range: ['Person', 'Organization'], inverse_label: '담당 대상', description: '대상의 소유 또는 운영 책임을 맡는 사람·조직. 기술 책임자와 구분한다.' },
  { name: 'TECH_LED_BY', label: '기술 책임자', domain: ['Project', 'Product', 'Process', 'System', 'Workflow'], range: ['Person', 'Organization'], inverse_label: '기술을 책임지는 대상', description: '설계·구현의 기술적 결정을 책임지는 사람·조직. 참여 사실만으로 책임을 부여하지 않는다.' },
  { name: 'USES', label: '사용한다', aliases: ['uses', '사용한다'], domain: ['Entity'], range: ['Entity'], inverse_label: '사용 주체', description: '주체가 업무·실행에 실제 사용하는 자원. 모든 선언된 지식 종류에 적용하며, 사용 권한이나 도입 검토만으로 실제 사용을 주장하지 않는다.' },
  { name: 'HAS_RISK', label: '위험을 가진다', domain: ['Person', 'Organization', 'Project', 'Product', 'Process', 'Task', 'System', 'Event', 'Workflow'], range: ['Risk'], inverse_label: '위험의 대상', description: '근거에서 식별한 위험과 그 영향을 받을 대상의 연결. 위험의 존재와 사고 발생을 구분한다.' },
  { name: 'GOVERNS', label: '규율한다', domain: ['Rule', 'Organization'], range: ['Project', 'Product', 'Process', 'Task', 'System', 'Workflow'], inverse_label: '적용 규정·관리 주체', description: '규정 또는 조직의 관리 범위에 포함되는 대상. 적용 기간과 예외는 근거에서 확인한다.' },
  { name: 'SELECTS', label: '선택한다', domain: ['Decision', 'Person', 'Organization'], range: ['Project', 'Product', 'Process', 'System'], inverse_label: '선택한 결정·주체', description: '결정 또는 주체가 명시적으로 채택한 대상. 후보·추천·비교 대상과 구분한다.' },
  { name: 'CONSTRAINS', label: '제약한다', domain: ['Rule', 'Risk', 'Decision'], range: ['Project', 'Product', 'Process', 'Task', 'System', 'Workflow'], inverse_label: '적용 제약', description: '대상의 허용 범위나 실행 조건을 제한하는 규정·위험·결정.' },
  { name: 'REALIZED_BY', label: '구현된다', domain: ['Project', 'Product', 'Decision'], range: ['Task', 'Process', 'System', 'Workflow'], inverse_label: '구현하는 대상', description: '계획·제품·결정을 실제 작업·절차·시스템으로 구현하는 관계. 계획과 완료 상태는 근거에 따라 구분한다.' },
  { name: 'BUILDS', label: '구축한다', domain: ['Person', 'Organization', 'Project', 'Process', 'Workflow'], range: ['Product', 'System'], inverse_label: '구축 주체', description: '제품·시스템을 제작하거나 구축하는 주체와 결과물의 관계.' },
  { name: 'DEPENDS_ON', label: '의존한다', aliases: ['depends on', '의존한다'], domain: ['Entity'], range: ['Entity'], allow_self: false, inverse_label: '의존하는 대상', description: '주체의 실행·성립에 필요한 선행 대상. 모든 선언된 지식 종류에 적용하며, 참조·연관·읽기 순서만으로 의존성을 만들지 않는다.' },
  { name: 'PART_OF', label: '일부이다', aliases: ['part of', '일부이다'], domain: ['Entity'], range: ['Entity'], allow_self: false, inverse_label: '구성 요소', description: '구성 요소에서 그 요소를 포함하는 전체로 향한다. 모든 선언된 지식 종류에 적용하며 동일 대상의 자기 포함은 허용하지 않는다.' },
  { name: 'REFERENCES', label: '참조한다', domain: ['Entity'], range: ['Entity'], inverse_label: '참조하는 대상', description: '원문에 명시된 지식 개체 간 참조. 문서 외의 선언된 종류도 참조할 수 있으며 사실성·지지·인과 관계를 의미하지 않는다.' },
];

const CORE_SEARCH_ALIASES: Record<string, string[]> = {
  Entity: ['entity', '지식 개체'],
  Person: ['person', '사람', '인물', '담당자'], Organization: ['organization', '조직', '회사', '부서'],
  Project: ['project', '프로젝트'], Product: ['product', '제품'], Document: ['document', '문서', '자료'],
  Process: ['process', '프로세스', '절차', '공정'], Task: ['task', '작업', '업무'], Rule: ['rule', '규정', '규칙', '정책'],
  Decision: ['decision', '결정', '의사결정'], Risk: ['risk', '위험', '리스크'], System: ['system', '시스템'],
  Event: ['event', '이벤트', '사건'], Workflow: ['workflow', '워크플로', '실행 절차'],
  OWNED_BY: ['owned by', '소유', '담당', '책임자'], TECH_LED_BY: ['technical lead', '기술 책임자'],
  USES: ['uses', '사용'], HAS_RISK: ['has risk', '위험 보유', '리스크'], GOVERNS: ['governs', '관리', '적용'],
  SELECTS: ['selects', '선택'], CONSTRAINS: ['constrains', '제약'], REALIZED_BY: ['realized by', '구현'],
  BUILDS: ['builds', '구축'], DEPENDS_ON: ['depends on', '의존', '종속'], PART_OF: ['part of', '소속', '일부'],
  REFERENCES: ['references', '참조', '링크'],
};

const EMPTY_STATE: OntologyState = {
  classes: [], properties: [], relation_types: [], constraints: [], tool_aliases: {},
};
const TOOL_NAME_PATTERN = '^[a-z][a-z0-9_-]*(?:\\.[a-z][a-z0-9_-]*)+$';
const TOOL_NAME = new RegExp(TOOL_NAME_PATTERN, 'u');
const CORE_TOOL_NAMES = new Set<string>([
  ...((JSON.parse(fs.readFileSync(config.toolCatalogPath, 'utf8')) as { tools?: Array<{ name?: string }> }).tools || [])
    .flatMap((tool) => typeof tool.name === 'string' ? [tool.name] : []),
  'task.submit', 'task.status', 'task.cancel', 'task.result', 'run.start', 'run.status', 'run.complete',
]);
const GOVERNANCE_ARGUMENT_KEYS = new Set([
  'approval_id', 'session_id', 'run_id', 'metadata', '_meta', 'tenant_id',
]);
const itemSchema = {
  anyOf: [
    { type: 'string', minLength: 1, maxLength: 200 },
    { type: 'object', minProperties: 1, additionalProperties: true },
  ],
};
const extensionRequestSchema = {
  type: 'object',
  properties: {
    scope_type: { enum: ['tenant', 'package'] },
    scope: { anyOf: [{ enum: ['tenant', 'package'] }, { type: 'object' }] },
    package_id: { type: 'string', minLength: 1, maxLength: 200 },
    description: { type: 'string', maxLength: 4000 },
    classes: { type: 'array', items: itemSchema, maxItems: 500 },
    properties: { type: 'array', items: itemSchema, maxItems: 500 },
    relation_types: { type: 'array', items: itemSchema, maxItems: 500 },
    constraints: { type: 'array', items: itemSchema, maxItems: 500 },
    tool_aliases: {
      type: 'object',
      maxProperties: 100,
      propertyNames: { pattern: TOOL_NAME_PATTERN, maxLength: 200 },
      additionalProperties: {
        anyOf: [
          { type: 'string', pattern: TOOL_NAME_PATTERN, maxLength: 200 },
          {
            type: 'object',
            properties: {
              core_tool: { type: 'string', pattern: TOOL_NAME_PATTERN, maxLength: 200 },
              tool: { type: 'string', pattern: TOOL_NAME_PATTERN, maxLength: 200 },
              target_tool: { type: 'string', pattern: TOOL_NAME_PATTERN, maxLength: 200 },
              target: { type: 'string', pattern: TOOL_NAME_PATTERN, maxLength: 200 },
              preset_arguments: { type: 'object' },
              preset_args: { type: 'object' },
              bindings: { type: 'object' },
              arguments: { type: 'object' },
              description: { type: 'string', maxLength: 1000 },
            },
            anyOf: [
              { required: ['core_tool'] }, { required: ['tool'] },
              { required: ['target_tool'] }, { required: ['target'] },
            ],
            additionalProperties: false,
          },
        ],
      },
    },
    additions: { type: 'object', additionalProperties: true },
    removals: { type: 'object', additionalProperties: true },
    change_kind: { enum: ['addition', 'removal', 'description', 'narrowing'] },
    operation: { enum: ['add', 'addition', 'remove', 'removal', 'delete', 'description', 'narrow', 'narrowing'] },
    target_extension_id: { type: 'string', minLength: 1, maxLength: 200 },
    approval_id: { type: 'string', minLength: 1, maxLength: 200 },
  },
  additionalProperties: false,
};
const ajv = new Ajv2020({ strict: false, allErrors: true, validateFormats: false });
const validateExtensionRequest = ajv.compile(extensionRequestSchema);

export class OntologyError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'OntologyError';
  }
}

function parseJson<T>(value: unknown, fallback: T): T {
  if (typeof value !== 'string') return fallback;
  try { return JSON.parse(value) as T; } catch { return fallback; }
}

function jsonRecord(value: unknown): JsonRecord | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as JsonRecord : null;
}

function toolAliases(value: unknown): OntologyToolAliases {
  const aliases = jsonRecord(value);
  if (!aliases) return {};
  const normalized: OntologyToolAliases = {};
  for (const [aliasName, rawDeclaration] of Object.entries(aliases)) {
    if (typeof rawDeclaration === 'string') {
      normalized[aliasName] = { core_tool: rawDeclaration, preset_arguments: {} };
      continue;
    }
    const declaration = jsonRecord(rawDeclaration);
    const coreTool = declaration?.core_tool ?? declaration?.tool ?? declaration?.target_tool ?? declaration?.target;
    if (!declaration || typeof coreTool !== 'string') continue;
    const rawPreset = declaration.preset_arguments ?? declaration.preset_args ?? declaration.bindings ?? declaration.arguments;
    const presetArguments = rawPreset === undefined
      ? {}
      : jsonRecord(rawPreset);
    if (!presetArguments) continue;
    normalized[aliasName] = {
      core_tool: coreTool,
      preset_arguments: structuredClone(presetArguments),
      ...(typeof declaration.description === 'string' ? { description: declaration.description } : {}),
    };
  }
  return normalized;
}

function ontologyItems(value: unknown): OntologyItem[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is OntologyItem => typeof item === 'string'
    || Boolean(item && typeof item === 'object' && !Array.isArray(item)));
}

const identifierFields = ['name', 'id', 'relation_type', 'property', 'class', 'type'];

function namedItem(item: OntologyItem): string {
  if (typeof item === 'string') return item.trim();
  const field = identifierFields.find(key => item[key] != null);
  return field ? String(item[field]).trim() : '';
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as JsonRecord;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

export function itemKey(item: OntologyItem): string {
  return namedItem(item) || canonicalJson(item);
}

// Compare identifiers without changing the spelling used in stored entity data.
// Anonymous constraints use their full JSON, including case-sensitive literals.
function definitionKey(item: OntologyItem): string {
  const name = namedItem(item);
  return name || typeof item === 'string' ? name.toUpperCase() : canonicalJson(item);
}

function preserveDeclaredNames(items: OntologyItem[], declarations: OntologyItem[]): OntologyItem[] {
  const names = new Map(declarations.map(item => [definitionKey(item), namedItem(item)]));
  return items.map(item => {
    const name = names.get(definitionKey(item));
    if (!name || namedItem(item) === name) return item;
    if (typeof item === 'string') return name;
    const field = identifierFields.find(key => item[key] != null);
    return field ? { ...item, [field]: name } : item;
  });
}

function normalizeDefinitionNames(input: OntologyState, current: OntologyState): void {
  assertUniqueDefinitionNames(input);
  input.classes = preserveDeclaredNames(input.classes, [...current.classes, ...CORE_CLASSES]);
  input.properties = preserveDeclaredNames(input.properties, current.properties);
}

function cloneState(state: OntologyState): OntologyState {
  return JSON.parse(JSON.stringify(state)) as OntologyState;
}

function parseState(value: unknown): OntologyState {
  const parsed = parseJson<JsonRecord>(value, {});
  return {
    classes: ontologyItems(parsed.classes),
    properties: ontologyItems(parsed.properties),
    relation_types: ontologyItems(parsed.relation_types),
    constraints: ontologyItems(parsed.constraints),
    tool_aliases: toolAliases(parsed.tool_aliases),
  };
}

function mergeItems(current: OntologyItem[], changes: OntologyItem[]): OntologyItem[] {
  const values = new Map(current.map((item) => [definitionKey(item), item]));
  for (const item of changes) values.set(definitionKey(item), item);
  return [...values.values()];
}

function removeItems(current: OntologyItem[], changes: OntologyItem[]): OntologyItem[] {
  const removed = new Set(changes.map(definitionKey));
  return current.filter((item) => !removed.has(definitionKey(item)));
}

function serializeExtension(row: OntologyExtensionRow): JsonRecord {
  return {
    id: row.id,
    extension_id: row.id,
    tenant_id: row.tenant_id,
    scope_type: row.scope_type,
    package_id: row.package_id,
    description: row.description,
    classes: parseJson<OntologyItem[]>(row.classes_json, []),
    properties: parseJson<OntologyItem[]>(row.properties_json, []),
    relation_types: parseJson<OntologyItem[]>(row.relation_types_json, []),
    constraints: parseJson<OntologyItem[]>(row.constraints_json, []),
    tool_aliases: toolAliases(parseJson<unknown>(row.tool_aliases_json, {})),
    change_kind: row.change_kind,
    risk_classification: row.risk_classification,
    status: row.status,
    approval_id: row.approval_id,
    target_extension_id: row.target_extension_id,
    created_by: row.created_by,
    created_at: row.created_at,
    applied_at: row.applied_at,
  };
}

function extensionInputFromRow(row: OntologyExtensionRow): OntologyExtensionInput {
  return {
    scope_type: row.scope_type,
    ...(row.package_id ? { package_id: row.package_id } : {}),
    description: row.description,
    classes: parseJson<OntologyItem[]>(row.classes_json, []),
    properties: parseJson<OntologyItem[]>(row.properties_json, []),
    relation_types: parseJson<OntologyItem[]>(row.relation_types_json, []),
    constraints: parseJson<OntologyItem[]>(row.constraints_json, []),
    tool_aliases: toolAliases(parseJson<unknown>(row.tool_aliases_json, {})),
    change_kind: row.change_kind as OntologyChangeKind,
    ...(row.target_extension_id ? { target_extension_id: row.target_extension_id } : {}),
  };
}

function serializeVersion(row: OntologyVersionRow): JsonRecord {
  return {
    id: row.id,
    version: row.version,
    compatibility_grade: row.compatibility_grade,
    change_kind: row.change_kind,
    changelog: parseJson<unknown[]>(row.changelog_json, []),
    source_extension_id: row.source_extension_id,
    rollback_from_version: row.rollback_from_version,
    rollback_to_version: row.rollback_to_version,
    is_current: Boolean(row.is_current),
    created_by: row.created_by,
    created_at: row.created_at,
  };
}

function findCurrentVersion(tenantId: string): OntologyVersionRow | undefined {
  return prepareRead('SELECT * FROM ontology_versions WHERE tenant_id = ? AND is_current = 1')
    .get(tenantId) as OntologyVersionRow | undefined;
}

function currentVersionRow(tenantId: string): OntologyVersionRow {
  let row = findCurrentVersion(tenantId);
  if (row) return row;
  const createdAt = nowIso();
  try {
    getDb().prepare(`INSERT INTO ontology_versions
      (id, tenant_id, version, compatibility_grade, change_kind, changelog_json, state_json,
       is_current, created_by, created_at)
      VALUES (?, ?, ?, 'patch', 'baseline', ?, ?, 1, 'system', ?)`) 
      .run(id('ontv'), tenantId, CORE_ONTOLOGY_VERSION,
        JSON.stringify([{ summary: 'PAIKP core ontology baseline.', kind: 'baseline' }]),
        JSON.stringify(EMPTY_STATE), createdAt);
  } catch (error) {
    row = getDb().prepare('SELECT * FROM ontology_versions WHERE tenant_id = ? AND is_current = 1')
      .get(tenantId) as OntologyVersionRow | undefined;
    if (!row) throw error;
  }
  return row || getDb().prepare('SELECT * FROM ontology_versions WHERE tenant_id = ? AND is_current = 1')
    .get(tenantId) as OntologyVersionRow;
}

/** Initialize the lazy baseline before entering a read-only search snapshot. */
export function ensureOntologyBaseline(tenantId:string):void {currentVersionRow(tenantId);}

/** Installing a baseline must not displace an active pack. */
export function ontologyPackBaselineStatus(tenantId: string, collectionId?: string | null): 'paused' | 'active' {
  return collectionId && getDb().prepare(`SELECT 1 FROM ontology_packs
    WHERE tenant_id = ? AND collection_id = ? AND status = 'active' LIMIT 1`)
    .get(tenantId, collectionId) ? 'paused' : 'active';
}

function ensureImportedOntologyPack(
  tenantId: string,
  packageId: string,
  principalId = 'system',
  metadata: { name?: string; description?: string; collectionId?: string | null } = {},
): OntologyPackRow {
  const db = getDb();
  const createdAt = nowIso();
  const status = ontologyPackBaselineStatus(tenantId, metadata.collectionId);
  const inserted = db.prepare(`INSERT OR IGNORE INTO ontology_packs
    (id, tenant_id, name, description, collection_id, version, status, state_json, created_by, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, '0.0.0', ?, ?, ?, ?, ?)`)
    .run(packageId, tenantId, metadata.name || packageId, metadata.description || '', metadata.collectionId || null, status,
      JSON.stringify(EMPTY_STATE), principalId, createdAt, createdAt);
  if (Number(inserted.changes) > 0) {
    db.prepare(`INSERT INTO ontology_pack_versions
      (id, tenant_id, package_id, version, compatibility_grade, change_kind, changelog_json, state_json,
       is_current, created_by, created_at)
      VALUES (?, ?, ?, '0.0.0', 'patch', 'baseline', ?, ?, 1, ?, ?)`)
      .run(id('opv'), tenantId, packageId, JSON.stringify([{ summary: 'Ontology pack baseline.' }]),
        JSON.stringify(EMPTY_STATE), principalId, createdAt);
    const legacyExtensions = db.prepare(`SELECT * FROM ontology_extensions
      WHERE tenant_id = ? AND scope_type = 'package' AND package_id = ? AND status = 'applied'
      ORDER BY COALESCE(applied_at, created_at), created_at, id`).all(tenantId, packageId) as OntologyExtensionRow[];
    let legacyState = cloneState(EMPTY_STATE);
    let legacyVersion = '0.0.0';
    for (const extension of legacyExtensions) {
      legacyState = applyChange(legacyState, extensionInputFromRow(extension));
      const grade = extensionGrade(extension.change_kind as OntologyChangeKind);
      legacyVersion = bumpVersion(legacyVersion, grade);
      db.prepare('UPDATE ontology_pack_versions SET is_current = 0 WHERE tenant_id = ? AND package_id = ? AND is_current = 1')
        .run(tenantId, packageId);
      db.prepare(`INSERT INTO ontology_pack_versions
        (id, tenant_id, package_id, version, compatibility_grade, change_kind, changelog_json, state_json,
         is_current, created_by, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`)
        .run(id('opv'), tenantId, packageId, legacyVersion, grade, extension.change_kind,
          JSON.stringify([{ summary: extension.description || `Restored legacy ontology pack extension ${extension.id}`,
            extension_id: extension.id, migrated_from_legacy: true }]), JSON.stringify(legacyState),
          extension.created_by, extension.applied_at || extension.created_at);
    }
    if (legacyExtensions.length) {
      db.prepare('UPDATE ontology_packs SET version = ?, state_json = ?, updated_at = ? WHERE tenant_id = ? AND id = ?')
        .run(legacyVersion, JSON.stringify(legacyState), legacyExtensions.at(-1)?.applied_at || createdAt, tenantId, packageId);
    }
  }
  return requireOntologyPack(tenantId, packageId);
}

function requireOntologyPack(tenantId: string, packageId: string, scope?: EffectiveScope): OntologyPackRow {
  const pack = getOntologyPack(tenantId, packageId);
  if (!pack || (scope && !AuthorizationService.canRead(scope, {
    tenantId, collectionId: pack.collection_id, securityLabel: scope.pushdown.securityLabelMax,
  }))) {
    throw new OntologyError(404, 'ONTOLOGY_PACK_NOT_FOUND', 'The ontology pack was not found.');
  }
  return pack;
}

function combineOntologyStates(base: OntologyState, overlay: OntologyState): OntologyState {
  return {
    classes: mergeItems(base.classes, overlay.classes),
    properties: mergeItems(base.properties, overlay.properties),
    relation_types: mergeItems(base.relation_types, overlay.relation_types),
    constraints: mergeItems(base.constraints, overlay.constraints),
    tool_aliases: { ...base.tool_aliases, ...overlay.tool_aliases },
  };
}

function packVersionRow(row: OntologyPackVersionRow): JsonRecord {
  return {
    id: row.id,
    version: row.version,
    compatibility_grade: row.compatibility_grade,
    change_kind: row.change_kind,
    changelog: parseJson<unknown[]>(row.changelog_json, []),
    is_current: Boolean(row.is_current),
    created_by: row.created_by,
    created_at: row.created_at,
  };
}

function bumpVersion(version: string, grade: CompatibilityGrade): string {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!match) throw new OntologyError(500, 'ONTOLOGY_VERSION_INVALID', 'The current ontology version is not semantic.');
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (grade === 'major') return `${major + 1}.0.0`;
  if (grade === 'minor') return `${major}.${minor + 1}.0`;
  return `${major}.${minor}.${patch + 1}`;
}

function stateFromContainer(value: unknown): Partial<OntologyState> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const record = value as JsonRecord;
  return {
    classes: ontologyItems(record.classes),
    properties: ontologyItems(record.properties),
    relation_types: ontologyItems(record.relation_types),
    constraints: ontologyItems(record.constraints),
    tool_aliases: toolAliases(record.tool_aliases),
  };
}

function validTypeList(value: unknown): boolean {
  return typeof value === 'string' && value.trim().length > 0
    || Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === 'string' && item.trim().length > 0);
}

function governancePresetKey(value: unknown): string | undefined {
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = governancePresetKey(item);
      if (found) return found;
    }
    return undefined;
  }
  const record = jsonRecord(value);
  if (!record) return undefined;
  for (const [key, nested] of Object.entries(record)) {
    if (GOVERNANCE_ARGUMENT_KEYS.has(key.toLocaleLowerCase())) return key;
    const found = governancePresetKey(nested);
    if (found) return found;
  }
  return undefined;
}

function validateExtensionSemantics(input: OntologyExtensionInput): void {
  for (const definition of input.relation_types) {
    if (typeof definition === 'string') continue;
    const name = relationName(definition);
    for (const key of ['minCount', 'maxCount']) {
      const value = definition[key];
      if (value !== undefined && (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)) {
        throw new OntologyError(400, 'ONTOLOGY_EXTENSION_SCHEMA_INVALID', `Relation ${name}.${key} must be a non-negative safe integer.`);
      }
    }
    const { minCount, maxCount } = definition;
    if (typeof minCount === 'number' && typeof maxCount === 'number' && minCount > maxCount) {
      throw new OntologyError(400, 'ONTOLOGY_EXTENSION_SCHEMA_INVALID', `Relation ${name}.minCount must not exceed maxCount.`);
    }
    for (const key of ['acyclic', 'symmetric', 'transitive']) {
      if (definition[key] !== undefined && typeof definition[key] !== 'boolean') {
        throw new OntologyError(400, 'ONTOLOGY_EXTENSION_SCHEMA_INVALID', `Relation ${name}.${key} must be boolean.`);
      }
    }
  }
  for(const definition of input.properties) {
    if(typeof definition==='string') continue;
    if(definition.value_type!==undefined && !(ontologyPropertyTypes as readonly unknown[]).includes(definition.value_type))
      throw new OntologyError(400,'ONTOLOGY_EXTENSION_SCHEMA_INVALID',`Property ${namedItem(definition)} value_type must be one of ${ontologyPropertyTypes.join(', ')}.`);
    for(const key of ['nullable','required']) if(definition[key]!==undefined && typeof definition[key]!=='boolean')
      throw new OntologyError(400,'ONTOLOGY_EXTENSION_SCHEMA_INVALID',`Property ${namedItem(definition)} ${key} must be boolean.`);
  }
  for (const [collection, definitions] of [
    ['properties', input.properties], ['relation_types', input.relation_types],
  ] as const) {
    for (const definition of definitions) {
      if (typeof definition === 'string') continue;
      for (const key of ['domain', 'range', 'source_types', 'target_types', 'source_type', 'target_type']) {
        if (definition[key] !== undefined && !validTypeList(definition[key])) {
          throw new OntologyError(400, 'ONTOLOGY_EXTENSION_SCHEMA_INVALID', `${collection}.${namedItem(definition)}.${key} must be a class name or a non-empty array of class names.`);
        }
      }
    }
  }
  for (const constraint of [...input.classes,...input.properties,...input.relation_types,...input.constraints]) {
    if (typeof constraint === 'string') continue;
    for (const schema of [constraint.schema,constraint.json_schema]) {
      if (schema === undefined) continue;
      if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
        throw new OntologyError(400, 'ONTOLOGY_EXTENSION_SCHEMA_INVALID', 'Constraint schema must be a JSON Schema object.');
      }
      try { ajv.compile(schema as object); } catch {
        throw new OntologyError(400, 'ONTOLOGY_EXTENSION_SCHEMA_INVALID', 'Constraint contains an invalid JSON Schema.');
      }
    }
  }
  for (const [aliasName, declaration] of Object.entries(input.tool_aliases)) {
    if (!TOOL_NAME.test(aliasName)) {
      throw new OntologyError(400, 'ONTOLOGY_EXTENSION_SCHEMA_INVALID', `Tool alias ${aliasName} must be a namespaced lower-case tool name.`);
    }
    if (!TOOL_NAME.test(declaration.core_tool)) {
      throw new OntologyError(400, 'ONTOLOGY_EXTENSION_SCHEMA_INVALID', `Tool alias ${aliasName} requires a fixed namespaced core_tool.`);
    }
    if (!CORE_TOOL_NAMES.has(declaration.core_tool)) {
      throw new OntologyError(400, 'ONTOLOGY_EXTENSION_SCHEMA_INVALID',
        `Tool alias ${aliasName} must target a registered fixed core tool.`);
    }
    if (aliasName === declaration.core_tool) {
      throw new OntologyError(400, 'ONTOLOGY_EXTENSION_SCHEMA_INVALID', `Tool alias ${aliasName} cannot target itself.`);
    }
    if (!jsonRecord(declaration.preset_arguments)) {
      throw new OntologyError(400, 'ONTOLOGY_EXTENSION_SCHEMA_INVALID', `Tool alias ${aliasName} preset_arguments must be an object.`);
    }
    const forbidden = governancePresetKey(declaration.preset_arguments);
    if (forbidden) {
      throw new OntologyError(400, 'ONTOLOGY_EXTENSION_SCHEMA_INVALID', `Tool alias ${aliasName} cannot preset governance argument ${forbidden}.`);
    }
  }
}

function assertClassHierarchy(classes: OntologyItem[]): Set<string> {
  const classNames = new Set([...CORE_CLASSES, ...classes.map(namedItem)]);
  const references = (definition: JsonRecord, field: 'subClassOf' | 'disjointWith') => {
    const path = `Class ${namedItem(definition)}.${field}`;
    if (!validTypeList(definition[field])) {
      throw new OntologyError(422, 'ONTOLOGY_STATE_INVALID', `${path} must be a class name or a non-empty array of class names.`);
    }
    const names = stringList(definition[field]).map(value => value.trim());
    for (const name of names) {
      if (!classNames.has(name)) {
        throw new OntologyError(422, 'ONTOLOGY_STATE_INVALID', `${path} references undeclared class ${name}.`);
      }
    }
    return names;
  };
  const parents = new Map<string, string[]>();
  for (const definition of classes) {
    if (typeof definition === 'string' || definition.subClassOf === undefined) continue;
    parents.set(namedItem(definition), references(definition, 'subClassOf'));
  }
  const visiting = new Set<string>(), checked = new Set<string>();
  const visit = (name: string): void => {
    if (checked.has(name)) return;
    if (visiting.has(name) || (name === 'Entity' && parents.has(name))) {
      throw new OntologyError(422, 'ONTOLOGY_STATE_INVALID', `Class ${name}.subClassOf creates an inheritance cycle.`);
    }
    visiting.add(name);
    for (const parent of parents.get(name) || []) visit(parent);
    visiting.delete(name);
    checked.add(name);
  };
  for (const name of parents.keys()) visit(name);
  for (const definition of classes) {
    if (typeof definition === 'string' || definition.disjointWith === undefined) continue;
    const name = namedItem(definition);
    const disjoint = references(definition, 'disjointWith');
    for (const candidate of classNames) {
      if (ontologyTypeApplies([name], candidate, classes) && ontologyTypeApplies(disjoint, candidate, classes)) {
        throw new OntologyError(422, 'ONTOLOGY_STATE_INVALID', `Class ${candidate} violates ${name}.disjointWith (${disjoint.join(', ')}).`);
      }
    }
  }
  return classNames;
}

// Check every overlay, including paused packs, against the proposed tenant state.
export function assertOntologyPackHierarchies(
  tenantId: string, state = parseState(currentVersionRow(tenantId).state_json), scope?: EffectiveScope,
): void {
  const packs = getDb().prepare('SELECT id, collection_id, state_json FROM ontology_packs WHERE tenant_id = ? ORDER BY id')
    .all(tenantId) as Pick<OntologyPackRow, 'id' | 'collection_id' | 'state_json'>[];
  const issues: string[] = [];
  let hidden = false;
  for (const pack of packs) {
    try {
      assertOntologyState(combineOntologyStates(state, parseState(pack.state_json)));
    } catch (error) {
      if (!(error instanceof OntologyError)) throw error;
      if (scope && !AuthorizationService.canRead(scope, {
        tenantId, collectionId: pack.collection_id, securityLabel: scope.pushdown.securityLabelMax,
      })) hidden = true;
      else issues.push(`Ontology pack ${pack.id}: ${error.message}`);
    }
  }
  if (hidden) issues.push('The change conflicts with a restricted ontology pack.');
  if (issues.length) throw new OntologyError(422, 'ONTOLOGY_STATE_INVALID', issues.join(' '));
}

function assertRelationReferences(definitions: OntologyItem[]): Set<string> {
  const declared = new Set([...CORE_RELATION_TYPES, ...definitions.map(relationName)]);
  for (const definition of definitions) {
    if (typeof definition === 'string') continue;
    const name = relationName(definition);
    for (const field of ['conflictsWith', 'inverseOf', 'propertyChain']) {
      const value = definition[field];
      if (value === undefined) continue;
      if (field === 'inverseOf' && typeof value !== 'string') {
        throw new OntologyError(422, 'ONTOLOGY_STATE_INVALID', `Relation ${name}.inverseOf requires a single predicate name.`);
      }
      if (field === 'propertyChain' && (!Array.isArray(value) || value.length !== 2)) {
        throw new OntologyError(422, 'ONTOLOGY_STATE_INVALID', `Relation ${name}.propertyChain requires exactly two predicate names.`);
      }
      if (!validTypeList(value)) {
        throw new OntologyError(422, 'ONTOLOGY_STATE_INVALID', `Relation ${name}.${field} requires non-empty predicate names.`);
      }
      for (const target of stringList(value).map(relationName)) {
        if (!declared.has(target)) {
          throw new OntologyError(422, 'ONTOLOGY_STATE_INVALID', `Relation ${name}.${field} references undeclared relation ${target}.`);
        }
        if (field !== 'propertyChain' && name === target) {
          throw new OntologyError(422, 'ONTOLOGY_STATE_INVALID', `Relation ${name}.${field} must reference another declared relation (${target}).`);
        }
      }
    }
  }
  return declared;
}

function assertUniqueDefinitionNames(state: OntologyState): void {
  const namedCollections = [state.classes, state.properties, state.relation_types];
  for (const definitions of namedCollections) {
    const names = definitions.map(namedItem);
    if (names.some((name) => !name)) throw new OntologyError(422, 'ONTOLOGY_STATE_INVALID', 'Ontology definitions require a name or id.');
    if (new Set(names.map(definitionKey)).size !== names.length) {
      throw new OntologyError(422, 'ONTOLOGY_STATE_INVALID', 'Ontology definition names must be unique within their collection.');
    }
  }
}

export function assertOntologyState(state: OntologyState, tenantId?: string, scope?: EffectiveScope): void {
  assertUniqueDefinitionNames(state);
  const coreNames = new Map(CORE_CLASSES.map(name => [definitionKey(name), name]));
  for (const item of state.classes) {
    const core = coreNames.get(definitionKey(item));
    if (core && namedItem(item) !== core) {
      throw new OntologyError(422, 'ONTOLOGY_STATE_INVALID', `Core class names must retain their original spelling: ${core}.`);
    }
  }
  const classNames = assertClassHierarchy(state.classes);
  const relationNames = assertRelationReferences(state.relation_types);
  for (const definition of state.relation_types) {
    if (typeof definition === 'string') continue;
    const { sources, targets } = relationEndpointTypes(definition);
    for (const className of [...sources, ...targets]) {
      if (!classNames.has(className)) throw new OntologyError(422, 'ONTOLOGY_STATE_INVALID', `Relation ${namedItem(definition)} references undeclared class ${className}.`);
    }
  }
  for (const definition of state.properties) {
    if (typeof definition === 'string') continue;
    for (const className of [...definitionSources(definition), ...definitionTargets(definition)]) {
      if (!classNames.has(className)) throw new OntologyError(422, 'ONTOLOGY_STATE_INVALID', `Property ${namedItem(definition)} references undeclared class ${className}.`);
    }
  }
  for (const constraint of state.constraints) {
    if (typeof constraint === 'string') continue;
    const relatedRelation = constraintRelation(constraint);
    if (relatedRelation && !relationNames.has(relatedRelation)) {
      throw new OntologyError(422, 'ONTOLOGY_STATE_INVALID', `Constraint references undeclared relation ${relatedRelation}.`);
    }
    const relatedClass = String(constraint.entity_type ?? constraint.class ?? constraint.class_name ?? '');
    const { sources, targets } = relationEndpointTypes(constraint);
    for (const className of [relatedClass, ...sources, ...targets]) {
      if (className && !classNames.has(className)) {
        throw new OntologyError(422, 'ONTOLOGY_STATE_INVALID', `Constraint references undeclared class ${className}.`);
      }
    }
  }
  validateExtensionSemantics({
    scope_type: 'tenant', description: '', classes: state.classes, properties: state.properties,
    relation_types: state.relation_types, constraints: state.constraints, tool_aliases: state.tool_aliases,
    change_kind: 'addition',
  });
  if (tenantId) assertOntologyPackHierarchies(tenantId, state, scope);
}

export function normalizeOntologyExtensionInput(value: unknown): OntologyExtensionInput {
  if (!validateExtensionRequest(value)) {
    const detail = (validateExtensionRequest.errors || []).map((error) => `${error.instancePath || '/'} ${error.message}`).join('; ');
    throw new OntologyError(400, 'ONTOLOGY_EXTENSION_SCHEMA_INVALID', detail || 'The ontology extension does not match the request schema.');
  }
  const raw = value as JsonRecord;
  const scopeRecord = raw.scope && typeof raw.scope === 'object' && !Array.isArray(raw.scope) ? raw.scope as JsonRecord : undefined;
  const scopeValue = raw.scope_type ?? (typeof raw.scope === 'string' ? raw.scope : scopeRecord?.type);
  const scopeType = String(scopeValue || 'tenant');
  if (!['tenant', 'package'].includes(scopeType)) {
    throw new OntologyError(400, 'ONTOLOGY_EXTENSION_SCOPE_INVALID', 'scope_type must be tenant or package.');
  }
  const packageValue = raw.package_id ?? scopeRecord?.package_id ?? scopeRecord?.id;
  const packageId = typeof packageValue === 'string' ? packageValue.trim() : '';
  if (scopeType === 'package' && !packageId) {
    throw new OntologyError(400, 'ONTOLOGY_PACKAGE_REQUIRED', 'package_id is required for a package-scoped extension.');
  }
  const additions = stateFromContainer(raw.additions);
  const removals = stateFromContainer(raw.removals);
  const operation = String(raw.change_kind || raw.operation || (raw.removals ? 'removal' : '')).toLocaleLowerCase();
  const changeKind: OntologyChangeKind = ['remove', 'removal', 'delete'].includes(operation)
    ? 'removal'
    : ['narrow', 'narrowing'].includes(operation)
      ? 'narrowing'
      : operation === 'description'
        ? 'description'
        : 'addition';
  const selected = changeKind === 'removal' && raw.removals ? removals : additions;
  const input: OntologyExtensionInput = {
    scope_type: scopeType as 'tenant' | 'package',
    ...(scopeType === 'package' ? { package_id: packageId } : {}),
    description: typeof raw.description === 'string' ? raw.description.trim() : '',
    classes: ontologyItems(raw.classes).length ? ontologyItems(raw.classes) : selected.classes || [],
    properties: ontologyItems(raw.properties).length ? ontologyItems(raw.properties) : selected.properties || [],
    relation_types: ontologyItems(raw.relation_types).length ? ontologyItems(raw.relation_types) : selected.relation_types || [],
    constraints: ontologyItems(raw.constraints).length ? ontologyItems(raw.constraints) : selected.constraints || [],
    tool_aliases: Object.keys(toolAliases(raw.tool_aliases)).length
      ? toolAliases(raw.tool_aliases)
      : selected.tool_aliases || {},
    change_kind: changeKind,
    ...(typeof raw.target_extension_id === 'string' ? { target_extension_id: raw.target_extension_id } : {}),
  };
  for (const [collection, items] of Object.entries({
    classes: input.classes, properties: input.properties, relation_types: input.relation_types,
  })) {
    if (items.some((item) => !namedItem(item))) {
      throw new OntologyError(400, 'ONTOLOGY_EXTENSION_SCHEMA_INVALID', `${collection} entries require a name.`);
    }
  }
  const definitionCount = input.classes.length + input.properties.length + input.relation_types.length
    + input.constraints.length + Object.keys(input.tool_aliases).length;
  if (changeKind === 'description') {
    if (!input.target_extension_id || !input.description || definitionCount !== 0) {
      throw new OntologyError(400, 'ONTOLOGY_DESCRIPTION_CHANGE_INVALID', 'A description-only change requires target_extension_id and description, with no schema definitions.');
    }
  } else if (definitionCount === 0 && !(changeKind === 'removal' && input.target_extension_id)) {
    throw new OntologyError(400, 'ONTOLOGY_EXTENSION_EMPTY', 'At least one class, property, relation type, constraint, or tool alias is required.');
  }
  validateExtensionSemantics(input);
  return input;
}

function extensionGrade(changeKind: OntologyChangeKind): CompatibilityGrade {
  if (changeKind === 'removal' || changeKind === 'narrowing') return 'major';
  if (changeKind === 'description') return 'patch';
  return 'minor';
}

function deriveChangeKind(input: OntologyExtensionInput, state: OntologyState): OntologyChangeKind {
  if (input.change_kind !== 'addition') return input.change_kind;
  const existingClasses = new Set([...CORE_CLASSES, ...state.classes].map(definitionKey));
  const existingProperties = new Set(state.properties.map(definitionKey));
  const existingRelations = new Set([...CORE_RELATION_TYPES, ...state.relation_types.map(relationName)]);
  const existingConstraints = new Set(state.constraints.map(definitionKey));
  const addedClasses = new Set(input.classes.map(definitionKey));
  const addedRelations = new Set(input.relation_types.map(relationName));
  for(const definition of input.properties) {
    if(typeof definition==='string' || !(definition.required===true || definition.value_type!==undefined || definition.schema!==undefined || definition.json_schema!==undefined)) continue;
    const domains = definitionSources(definition).map(definitionKey);
    if(!domains.length || domains.some(domain=>existingClasses.has(domain) && !addedClasses.has(domain))) return 'narrowing';
  }
  if (input.classes.some((item) => existingClasses.has(definitionKey(item)))
    || input.properties.some((item) => existingProperties.has(definitionKey(item)))
    || input.relation_types.some((item) => existingRelations.has(relationName(item)))
    || input.constraints.some((item) => existingConstraints.has(definitionKey(item)))
    || Object.keys(input.tool_aliases).some((aliasName) => state.tool_aliases[aliasName] !== undefined)) {
    return 'narrowing';
  }
  for (const constraint of input.constraints) {
    if (typeof constraint === 'string') {
      if (input.classes.length + input.properties.length + input.relation_types.length === 0) return 'narrowing';
      continue;
    }
    const relatedRelation = constraintRelation(constraint);
    if (relatedRelation && existingRelations.has(relatedRelation) && !addedRelations.has(relatedRelation)) return 'narrowing';
    const relatedClass = definitionKey(String(constraint.entity_type ?? constraint.class ?? constraint.class_name ?? ''));
    if (relatedClass && existingClasses.has(relatedClass) && !addedClasses.has(relatedClass)) return 'narrowing';
    const targetKind = String(constraint.target ?? constraint.subject ?? '').toLocaleLowerCase();
    const predicate = String(constraint.predicate ?? '');
    if (targetKind === 'statement' || predicate || (targetKind === 'entity' && !relatedClass)
      || (targetKind === 'relation' && !relatedRelation)) return 'narrowing';
  }
  return 'addition';
}

function applyChange(state: OntologyState, values: OntologyExtensionInput): OntologyState {
  const next = cloneState(state);
  if (values.change_kind === 'description') return next;
  const remove = values.change_kind === 'removal';
  for (const key of ['classes', 'properties', 'relation_types', 'constraints'] as const) {
    next[key] = remove ? removeItems(next[key], values[key]) : mergeItems(next[key], values[key]);
  }
  if (remove) {
    for (const aliasName of Object.keys(values.tool_aliases)) delete next.tool_aliases[aliasName];
  } else {
    next.tool_aliases = { ...next.tool_aliases, ...values.tool_aliases };
  }
  return next;
}

function applyPackageExtensionRow(
  tenantId: string,
  extensionId: string,
  principalId: string,
  correlationId: string,
): JsonRecord {
  const result = transaction((db) => {
    const extension = db.prepare('SELECT * FROM ontology_extensions WHERE tenant_id = ? AND id = ?')
      .get(tenantId, extensionId) as OntologyExtensionRow | undefined;
    if (!extension) throw new OntologyError(404, 'ONTOLOGY_EXTENSION_NOT_FOUND', 'The ontology extension proposal was not found.');
    const packageId = String(extension.package_id || '');
    if (!packageId) throw new OntologyError(400, 'ONTOLOGY_PACKAGE_REQUIRED', 'A package-scoped extension requires a pack id.');
    const pack = requireOntologyPack(tenantId, packageId);
    if (pack.status === 'archived') throw new OntologyError(409, 'ONTOLOGY_PACK_ARCHIVED', 'An archived ontology pack cannot be changed.');
    const currentVersion = db.prepare(`SELECT * FROM ontology_pack_versions
      WHERE tenant_id = ? AND package_id = ? AND is_current = 1`).get(tenantId, packageId) as OntologyPackVersionRow | undefined;
    if (extension.status === 'applied') {
      return { extension, pack, version: currentVersion, state: parseState(pack.state_json), created: false };
    }
    if (extension.status === 'rejected') throw new OntologyError(409, 'ONTOLOGY_EXTENSION_REJECTED', 'A rejected ontology proposal cannot be applied.');
    const tenantCurrent = db.prepare('SELECT * FROM ontology_versions WHERE tenant_id = ? AND is_current = 1')
      .get(tenantId) as OntologyVersionRow;
    const state = applyChange(parseState(pack.state_json), extensionInputFromRow(extension));
    assertOntologyState(combineOntologyStates(parseState(tenantCurrent.state_json), state));
    const grade = extensionGrade(extension.change_kind as OntologyChangeKind);
    const version = bumpVersion(pack.version, grade);
    const appliedAt = nowIso();
    db.prepare(`UPDATE ontology_pack_versions SET is_current = 0 WHERE tenant_id = ? AND package_id = ? AND is_current = 1`)
      .run(tenantId, packageId);
    const versionId = id('opv');
    db.prepare(`INSERT INTO ontology_pack_versions
      (id, tenant_id, package_id, version, compatibility_grade, change_kind, changelog_json, state_json,
       is_current, created_by, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`)
      .run(versionId, tenantId, packageId, version, grade, extension.change_kind,
        JSON.stringify([{ summary: extension.description || `${extension.change_kind} ontology pack extension ${extension.id}`,
          change_kind: extension.change_kind, compatibility_grade: grade, extension_id: extension.id }]),
        JSON.stringify(state), principalId, appliedAt);
    db.prepare(`UPDATE ontology_packs SET version = ?, state_json = ?, updated_at = ? WHERE tenant_id = ? AND id = ?`)
      .run(version, JSON.stringify(state), appliedAt, tenantId, packageId);
    db.prepare(`UPDATE ontology_extensions SET status = 'applied', applied_at = ? WHERE tenant_id = ? AND id = ?`)
      .run(appliedAt, tenantId, extension.id);
    if (extension.change_kind === 'description' && extension.target_extension_id) {
      db.prepare('UPDATE ontology_extensions SET description = ? WHERE tenant_id = ? AND id = ?')
        .run(extension.description, tenantId, extension.target_extension_id);
    }
    const updatedExtension = db.prepare('SELECT * FROM ontology_extensions WHERE tenant_id = ? AND id = ?')
      .get(tenantId, extension.id) as OntologyExtensionRow;
    const updatedPack = db.prepare('SELECT * FROM ontology_packs WHERE tenant_id = ? AND id = ?')
      .get(tenantId, packageId) as OntologyPackRow;
    const updatedVersion = db.prepare('SELECT * FROM ontology_pack_versions WHERE tenant_id = ? AND id = ?')
      .get(tenantId, versionId) as OntologyPackVersionRow;
    return { extension: updatedExtension, pack: updatedPack, version: updatedVersion, state, created: true };
  });
  if (result.created) {
    appendAudit({ tenantId, principalId, action: 'ontology.pack.extension.apply', resourceType: 'ontology_pack',
      resourceId: result.pack.id, correlationId,
      details: { extension_id: extensionId, version: result.pack.version, change_kind: result.extension.change_kind } });
  }
  return {
    extension: serializeExtension(result.extension),
    current_version: result.pack.version,
    version: result.version ? packVersionRow(result.version) : null,
    state: result.state,
    package_id: result.pack.id,
    tenant_ontology_version: currentVersionRow(tenantId).version,
  };
}

function applyExtensionRow(
  tenantId: string,
  extensionId: string,
  principalId: string,
  correlationId: string,
  scope?: EffectiveScope,
): JsonRecord {
  currentVersionRow(tenantId);
  const requested = getDb().prepare('SELECT scope_type FROM ontology_extensions WHERE tenant_id = ? AND id = ?')
    .get(tenantId, extensionId) as { scope_type?: string } | undefined;
  if (requested?.scope_type === 'package') {
    return applyPackageExtensionRow(tenantId, extensionId, principalId, correlationId);
  }
  const result = transaction((db) => {
    const extension = db.prepare('SELECT * FROM ontology_extensions WHERE tenant_id = ? AND id = ?')
      .get(tenantId, extensionId) as OntologyExtensionRow | undefined;
    if (!extension) throw new OntologyError(404, 'ONTOLOGY_EXTENSION_NOT_FOUND', 'The ontology extension proposal was not found.');
    const current = db.prepare('SELECT * FROM ontology_versions WHERE tenant_id = ? AND is_current = 1')
      .get(tenantId) as OntologyVersionRow;
    if (extension.status === 'applied') {
      return { extension, current, state: parseState(current.state_json), created: false };
    }
    if (extension.status === 'rejected') throw new OntologyError(409, 'ONTOLOGY_EXTENSION_REJECTED', 'A rejected ontology proposal cannot be applied.');
    const grade = extensionGrade(extension.change_kind as OntologyChangeKind);
    const state = applyChange(parseState(current.state_json), extensionInputFromRow(extension));
    assertOntologyState(state, tenantId, scope);
    const version = bumpVersion(current.version, grade);
    const appliedAt = nowIso();
    db.prepare('UPDATE ontology_versions SET is_current = 0 WHERE tenant_id = ? AND is_current = 1').run(tenantId);
    const versionId = id('ontv');
    db.prepare(`INSERT INTO ontology_versions
      (id, tenant_id, version, compatibility_grade, change_kind, changelog_json, state_json,
       source_extension_id, is_current, created_by, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`) 
      .run(versionId, tenantId, version, grade, extension.change_kind,
        JSON.stringify([{
          summary: extension.description || `${extension.change_kind} ontology extension ${extension.id}`,
          change_kind: extension.change_kind,
          compatibility_grade: grade,
          extension_id: extension.id,
        }]), JSON.stringify(state), extension.id, principalId, appliedAt);
    db.prepare(`UPDATE ontology_extensions SET status = 'applied', applied_at = ? WHERE tenant_id = ? AND id = ?`)
      .run(appliedAt, tenantId, extension.id);
    if (extension.change_kind === 'description' && extension.target_extension_id) {
      db.prepare('UPDATE ontology_extensions SET description = ? WHERE tenant_id = ? AND id = ?')
        .run(extension.description, tenantId, extension.target_extension_id);
    }
    const updatedExtension = db.prepare('SELECT * FROM ontology_extensions WHERE tenant_id = ? AND id = ?')
      .get(tenantId, extension.id) as OntologyExtensionRow;
    const updatedVersion = db.prepare('SELECT * FROM ontology_versions WHERE tenant_id = ? AND id = ?')
      .get(tenantId, versionId) as OntologyVersionRow;
    return { extension: updatedExtension, current: updatedVersion, state, created: true };
  });
  if (result.created) {
    appendAudit({
      tenantId, principalId, action: 'ontology.extension.apply', resourceType: 'ontology_extension',
      resourceId: extensionId, correlationId,
      details: { version: result.current.version, compatibility_grade: result.current.compatibility_grade, change_kind: result.extension.change_kind },
    });
  }
  return {
    extension: serializeExtension(result.extension),
    current_version: result.current.version,
    version: serializeVersion(result.current),
    state: result.state,
  };
}

export function ontologyImportTarget(tenantId: string, packageId: string): string {
  const pack = getOntologyPack(tenantId, packageId);
  const current = getReadOnlyOntology(tenantId, packageId);
  return sha256(canonicalJson([tenantId, packageId, pack?.collection_id, pack?.status, current.version, current.extension_state]));
}

function affectedTypes(input: OntologyExtensionInput, before: OntologyState, after: OntologyState, overlay = EMPTY_STATE) {
  function changed(kind: 'classes' | 'properties' | 'relation_types' | 'constraints') {
    const overridden = new Set(overlay[kind].map(definitionKey));
    return input[kind].filter(item => !overridden.has(definitionKey(item)));
  }
  const classes = new Set(changed('classes').map(namedItem));
  const relations = new Set(changed('relation_types').map(relationName));
  const properties = new Set(changed('properties').map(definitionKey));
  const constraints = new Set(changed('constraints').map(definitionKey));
  // A replacement or a removal can relax requirements on the old domain.
  for (const state of [before, after]) {
    for (const property of state.properties) {
      if (!properties.has(definitionKey(property))) continue;
      const domains = definitionSources(property);
      for (const domain of domains.length ? domains : ['Entity']) classes.add(domain);
    }
    for (const rule of state.constraints) {
      if (typeof rule === 'string' || !constraints.has(definitionKey(rule))) continue;
      const relation = constraintRelation(rule);
      const target = String(rule.target ?? rule.subject ?? '').toLowerCase();
      const type = String(rule.entity_type ?? rule.class ?? rule.class_name ?? '');
      if (relation) relations.add(relation);
      else if (target === 'relation') relations.add('*');
      else if (type || target === 'entity') classes.add(type || 'Entity');
    }
  }
  const types = [...classes];
  const entities = new Set<string>();
  for (const state of [before, after]) {
    const hierarchy = overlay.classes.length ? mergeItems(state.classes, overlay.classes) : state.classes;
    for (const type of expandOntologyClasses(types, hierarchy)) entities.add(type);
  }
  return { entities, relations };
}

function ontologyImpact(
  tenantId: string, input: OntologyExtensionInput, before: OntologyState, after: OntologyState,
  collectionId?: string | null, scope?: EffectiveScope,
) {
  const base = affectedTypes(input, before, after);
  const byCollection = new Map<string, typeof base>();
  if (input.scope_type === 'tenant' && base.entities.size + base.relations.size) {
    // An active pack can override a tenant definition or introduce its own subclasses.
    const packs = getDb().prepare(`SELECT collection_id, state_json FROM ontology_packs
      WHERE tenant_id = ? AND status = 'active' AND collection_id IS NOT NULL
      GROUP BY collection_id HAVING count(*) = 1`).all(tenantId);
    for (const pack of packs) {
      byCollection.set(String(pack.collection_id), affectedTypes(input, before, after, parseState(pack.state_json)));
    }
  }
  function count(table: 'entities' | 'relations') {
    const names = new Set(base[table]);
    for (const impact of byCollection.values()) for (const name of impact[table]) names.add(name);
    if (!names.size) return 0;
    const isEntity = table === 'entities';
    const universal = isEntity ? 'Entity' : '*';
    const type = isEntity ? 'r.type' : 'upper(r.type)';
    const source = isEntity ? "CASE WHEN r.type='Document' THEN r.external_id ELSE ev.document_id END" : 'ev.document_id';
    const params = [tenantId];
    let filter = '';
    if (!names.has(universal)) {
      filter += ` AND ${type} IN (SELECT value FROM json_each(?))`;
      params.push(JSON.stringify([...names]));
    }
    if (collectionId) {
      filter += ' AND d.collection_id = ?';
      params.push(collectionId);
    }
    const rows = getDb().prepare(`SELECT r.*, d.collection_id AS source_collection FROM ${table} r
      LEFT JOIN evidence ev ON ev.tenant_id = r.tenant_id AND ev.id = r.evidence_id
      LEFT JOIN documents d ON d.tenant_id = r.tenant_id AND d.id = ${source}
      WHERE r.tenant_id = ?${filter}`).iterate(...params);
    const visible = isEntity ? entityVisible : relationVisible;
    let total = 0;
    for (const row of rows) {
      const targets = (byCollection.get(String(row.source_collection)) ?? base)[table];
      const name = isEntity ? String(row.type) : relationName(String(row.type));
      if ((targets.has(universal) || targets.has(name)) && (!scope || visible(scope, row))) total++;
    }
    return total;
  }
  return { entities: count('entities'), relations: count('relations') };
}

function prepareOntologyExtension(tenantId: string, rawInput: unknown, scope?: EffectiveScope) {
  const input = normalizeOntologyExtensionInput(rawInput);
  const pack = input.scope_type === 'package'
    ? requireOntologyPack(tenantId, String(input.package_id), scope)
    : undefined;
  if (input.target_extension_id) {
    const target = getDb().prepare('SELECT * FROM ontology_extensions WHERE tenant_id = ? AND id = ?')
      .get(tenantId, input.target_extension_id) as OntologyExtensionRow | undefined;
    if (!target) throw new OntologyError(404, 'ONTOLOGY_EXTENSION_NOT_FOUND', 'The target ontology extension was not found.');
    if (target.status !== 'applied') {
      throw new OntologyError(409, 'ONTOLOGY_EXTENSION_TARGET_INVALID', 'Ontology changes may only target an applied extension.');
    }
    if (target.scope_type !== input.scope_type
      || (input.scope_type === 'package' && target.package_id !== input.package_id)) {
      throw new OntologyError(409, 'ONTOLOGY_EXTENSION_SCOPE_MISMATCH', 'A pack change can only target an applied extension in the same pack.');
    }
    if (input.change_kind === 'removal'
      && input.classes.length + input.properties.length + input.relation_types.length + input.constraints.length
        + Object.keys(input.tool_aliases).length === 0) {
      input.classes = parseJson<OntologyItem[]>(target.classes_json, []);
      input.properties = parseJson<OntologyItem[]>(target.properties_json, []);
      input.relation_types = parseJson<OntologyItem[]>(target.relation_types_json, []);
      input.constraints = parseJson<OntologyItem[]>(target.constraints_json, []);
      input.tool_aliases = toolAliases(parseJson<unknown>(target.tool_aliases_json, {}));
    }
  }
  if (pack?.status === 'archived') throw new OntologyError(409, 'ONTOLOGY_PACK_ARCHIVED', 'An archived ontology pack cannot be changed.');
  const current = currentVersionRow(tenantId);
  const tenantState = parseState(current.state_json);
  const packState = pack ? parseState(pack.state_json) : undefined;
  const comparisonState = packState ? combineOntologyStates(tenantState, packState) : tenantState;
  normalizeDefinitionNames(input, comparisonState);
  input.change_kind = deriveChangeKind(input, comparisonState);
  const state = applyChange(packState || tenantState, input);
  const effective = packState ? combineOntologyStates(tenantState, state) : state;
  assertOntologyState(effective, packState ? undefined : tenantId, scope);
  const affected = ontologyImpact(tenantId, input, comparisonState, effective, pack?.collection_id, scope);
  return { input, state, affected, currentVersion: pack?.version || current.version };
}

export function proposeOntologyExtension(
  tenantId: string,
  principal: Principal,
  rawInput: unknown,
  correlationId: string,
  importTarget?: string,
): JsonRecord {
  const scope = AuthorizationService.resolveScope(principal);
  const raw = rawInput as JsonRecord;
  if (raw && typeof raw.approval_id === 'string' && Object.keys(raw).every((key) => ['approval_id'].includes(key))) {
    return resumeOntologyExtension(tenantId, raw.approval_id, principal.principalId, correlationId, scope);
  }
  const { input, affected } = prepareOntologyExtension(tenantId, rawInput, scope);
  const extensionId = id('ontx');
  const createdAt = nowIso();
  const grade = extensionGrade(input.change_kind);
  const risk = grade === 'major' ? 'destructive' : grade === 'patch' ? 'description-only' : 'additive';
  return transaction((db) => {
    db.prepare(`INSERT INTO ontology_extensions
      (id, tenant_id, scope_type, package_id, description, classes_json, properties_json,
       relation_types_json, constraints_json, tool_aliases_json, change_kind, risk_classification, status,
       target_extension_id, created_by, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending_review', ?, ?, ?)`)
      .run(extensionId, tenantId, input.scope_type, input.package_id || null, input.description,
        JSON.stringify(input.classes), JSON.stringify(input.properties), JSON.stringify(input.relation_types),
        JSON.stringify(input.constraints), JSON.stringify(input.tool_aliases), input.change_kind, risk, input.target_extension_id || null,
        principal.principalId, createdAt);

    if (risk !== 'destructive') return { ...applyExtensionRow(tenantId, extensionId, principal.principalId, correlationId, scope), affected };
    const approval = createApproval({
      tenantId,
      requestedBy: principal,
      requestType: 'manual',
      riskLevel: 'R3',
      summary: input.description || `Review destructive ontology ${input.change_kind}.`,
      action: {
        kind: 'ontology_extension', extension_id: extensionId,
        toolName: 'ontology.extensions.apply', toolVersion: '1.0.0',
        ...(importTarget && { import_target: importTarget, package_id: input.package_id }),
        argumentsHash: sha256(canonicalJson(importTarget ? { input, importTarget } : input)), target: extensionId, sessionId: null,
      },
      diff: { change_kind: input.change_kind, before_extension_id: input.target_extension_id || null, proposed: input },
      preview: { compatibility_grade: grade, risk_classification: risk },
      correlationId,
    });
    db.prepare('UPDATE ontology_extensions SET approval_id = ? WHERE tenant_id = ? AND id = ?')
      .run(approval.id, tenantId, extensionId);
    appendAudit({
      tenantId, principalId: principal.principalId, action: 'ontology.extension.propose',
      resourceType: 'ontology_extension', resourceId: extensionId, correlationId,
      details: { approval_id: approval.id, change_kind: input.change_kind, risk_classification: risk },
    });
    const row = db.prepare('SELECT * FROM ontology_extensions WHERE tenant_id = ? AND id = ?')
      .get(tenantId, extensionId) as OntologyExtensionRow;
    const pack = input.scope_type === 'package'
      ? db.prepare('SELECT version, state_json FROM ontology_packs WHERE tenant_id = ? AND id = ?')
        .get(tenantId, String(input.package_id)) as { version: string; state_json: string } | undefined
      : undefined;
    return {
      extension: serializeExtension(row), approval_id: approval.id, affected,
      current_version: pack?.version || currentVersionRow(tenantId).version,
      state: pack ? parseState(pack.state_json) : parseState(currentVersionRow(tenantId).state_json),
    };
  });
}

export function simulateOntologyExtension(tenantId: string, rawInput: unknown, scope?: EffectiveScope): JsonRecord {
  const { input, state, affected, currentVersion } = prepareOntologyExtension(tenantId, rawInput, scope);
  const grade = extensionGrade(input.change_kind);
  return {
    current_version: currentVersion,
    projected_version: bumpVersion(currentVersion, grade),
    compatibility_grade: grade,
    change_kind: input.change_kind,
    risk_classification: grade === 'major' ? 'destructive' : grade === 'patch' ? 'description-only' : 'additive',
    affected,
    proposed_state: state,
  };
}

export function finalizeOntologyApproval(
  tenantId: string,
  approvalId: string,
  principalId: string,
  correlationId: string,
  scope?: EffectiveScope,
): JsonRecord | null {
  const approval = getApproval(tenantId, approvalId, correlationId);
  if (!approval) return null;
  if (approval.action.kind === 'ontology_rollback') {
    const targetVersion = String(approval.action.target_version || '');
    const requestedFromVersion = String(approval.action.current_version || '');
    const expectedArgumentsHash = sha256(canonicalJson({
      target_version: targetVersion, current_version: requestedFromVersion,
    }));
    if (String(approval.action.argumentsHash || approval.action.arguments_hash || '') !== expectedArgumentsHash) {
      throw new OntologyError(409, 'ONTOLOGY_APPROVAL_BINDING_MISMATCH', 'The ontology rollback no longer matches the reviewed approval binding.');
    }
    if (approval.status === 'rejected' || approval.status === 'expired') {
      return { approval_id: approvalId, approval_status: approval.status, target_version: targetVersion };
    }
    if (!['approved', 'executed'].includes(approval.status)) {
      throw new OntologyError(409, 'ONTOLOGY_APPROVAL_NOT_APPROVED', 'The ontology rollback is blocked until its approval is approved.');
    }
    if (approval.status === 'executed') {
      return { approval_id: approvalId, approval_status: approval.status, target_version: targetVersion };
    }
    const currentVersion = currentVersionRow(tenantId).version;
    if (currentVersion !== requestedFromVersion) {
      throw new OntologyError(409, 'ONTOLOGY_ROLLBACK_STATE_CHANGED', 'The current ontology changed after the rollback was reviewed. Submit a new rollback request.');
    }
    const result = rollbackOntology(tenantId, targetVersion, principalId, correlationId, scope);
    const executed = markApprovalExecuted(tenantId, approvalId, approval.requested_by, correlationId);
    return { ...result, approval_id: approvalId, approval_status: executed.status };
  }
  if (approval.action.kind !== 'ontology_extension') return null;
  const extensionId = String(approval.action.extension_id || '');
  const row = getDb().prepare('SELECT * FROM ontology_extensions WHERE tenant_id = ? AND id = ? AND approval_id = ?')
    .get(tenantId, extensionId, approvalId) as OntologyExtensionRow | undefined;
  if (!row) throw new OntologyError(404, 'ONTOLOGY_EXTENSION_NOT_FOUND', 'The approved ontology proposal was not found.');
  const importTarget = approval.action.import_target;
  const input = extensionInputFromRow(row);
  const expectedArgumentsHash = sha256(canonicalJson(importTarget ? { input, importTarget } : input));
  if (String(approval.action.argumentsHash || approval.action.arguments_hash || '') !== expectedArgumentsHash) {
    throw new OntologyError(409, 'ONTOLOGY_APPROVAL_BINDING_MISMATCH', 'The ontology proposal no longer matches the reviewed approval binding.');
  }
  if (approval.status === 'rejected' || approval.status === 'expired') {
    if (row.status === 'pending_review') {
      getDb().prepare("UPDATE ontology_extensions SET status = 'rejected' WHERE tenant_id = ? AND id = ?")
        .run(tenantId, extensionId);
      appendAudit({
        tenantId, principalId, action: 'ontology.extension.reject', resourceType: 'ontology_extension',
        resourceId: extensionId, correlationId, details: { approval_id: approvalId, approval_status: approval.status },
      });
    }
    const rejected = getDb().prepare('SELECT * FROM ontology_extensions WHERE tenant_id = ? AND id = ?')
      .get(tenantId, extensionId) as OntologyExtensionRow;
    return { extension: serializeExtension(rejected), current_version: currentVersionRow(tenantId).version };
  }
  if (!['approved', 'executed'].includes(approval.status)) {
    throw new OntologyError(409, 'ONTOLOGY_APPROVAL_NOT_APPROVED', 'The destructive ontology proposal is blocked until its approval is approved.');
  }
  if (importTarget && row.status !== 'applied' && (!row.package_id || row.package_id !== approval.action.package_id
    || importTarget !== ontologyImportTarget(tenantId, row.package_id)))
    throw new OntologyError(409, 'ONTOLOGY_IMPORT_CONFLICT', '승인 요청 이후 지식팩이 변경되었습니다. 다시 검토하세요.');
  const result = applyExtensionRow(tenantId, extensionId, principalId, correlationId, scope);
  if (approval.status === 'approved') {
    const executed = markApprovalExecuted(tenantId, approvalId, approval.requested_by, correlationId);
    result.approval_status = executed.status;
  }
  return result;
}

export function proposeOntologyRollback(
  tenantId: string,
  targetVersion: string,
  principal: Principal,
  correlationId: string,
): JsonRecord {
  if (!targetVersion) throw new OntologyError(400, 'ONTOLOGY_ROLLBACK_VERSION_REQUIRED', 'target_version is required.');
  const current = currentVersionRow(tenantId);
  const target = getDb().prepare('SELECT * FROM ontology_versions WHERE tenant_id = ? AND version = ?')
    .get(tenantId, targetVersion) as OntologyVersionRow | undefined;
  if (!target) throw new OntologyError(404, 'ONTOLOGY_VERSION_NOT_FOUND', 'The requested ontology version was not found.');
  if (target.version === current.version) throw new OntologyError(409, 'ONTOLOGY_ROLLBACK_CURRENT_VERSION', 'The ontology is already at the requested state.');
  assertOntologyState(parseState(target.state_json), tenantId, AuthorizationService.resolveScope(principal));
  const binding = { target_version: targetVersion, current_version: current.version };
  const grade = rollbackGrade(parseState(current.state_json), parseState(target.state_json));
  const approval = createApproval({
    tenantId,
    requestedBy: principal,
    requestType: 'manual',
    riskLevel: 'R4',
    summary: `Rollback ontology from ${current.version} to ${targetVersion}.`,
    action: {
      kind: 'ontology_rollback', ...binding,
      toolName: 'ontology.rollback', toolVersion: '1.0.0',
      argumentsHash: sha256(canonicalJson(binding)), target: targetVersion, sessionId: null,
    },
    diff: { rollback_from_version: current.version, rollback_to_version: targetVersion },
    preview: { compatibility_grade: grade, risk_classification: 'destructive' },
    correlationId,
  });
  appendAudit({
    tenantId, principalId: principal.principalId, action: 'ontology.rollback.propose',
    resourceType: 'ontology_version', resourceId: target.id, correlationId,
    details: { approval_id: approval.id, ...binding, compatibility_grade: grade },
  });
  return {
    approval_id: approval.id, approval_status: approval.status,
    current_version: current.version, target_version: targetVersion,
    compatibility_grade: grade, risk_classification: 'destructive',
  };
}

export function resumeOntologyExtension(
  tenantId: string,
  approvalId: string,
  principalId: string,
  correlationId: string,
  scope?: EffectiveScope,
): JsonRecord {
  const result = finalizeOntologyApproval(tenantId, approvalId, principalId, correlationId, scope);
  if (!result) throw new OntologyError(404, 'ONTOLOGY_APPROVAL_NOT_FOUND', 'The approval is not bound to an ontology proposal.');
  return result;
}

function pauseOtherActivePacks(tenantId: string, collectionId: string, packageId: string, timestamp: string): void {
  getDb().prepare(`UPDATE ontology_packs SET status = 'paused', updated_at = ?
    WHERE tenant_id = ? AND collection_id = ? AND id <> ? AND status = 'active'`)
    .run(timestamp, tenantId, collectionId, packageId);
}

export function createOntologyPack(
  tenantId: string,
  principal: Principal,
  rawInput: unknown,
  correlationId: string,
): JsonRecord {
  const input = rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput) ? rawInput as JsonRecord : {};
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  const description = typeof input.description === 'string' ? input.description.trim() : '';
  const collectionId = typeof input.collection_id === 'string' && input.collection_id.trim() ? input.collection_id.trim() : null;
  const status = String(input.status || 'active');
  if (!name || name.length > 160 || description.length > 4000) {
    throw new OntologyError(400, 'ONTOLOGY_PACK_INVALID', 'Pack name is required (160 characters max), and description must be 4,000 characters or less.');
  }
  if (!['draft', 'active', 'paused'].includes(status)) {
    throw new OntologyError(400, 'ONTOLOGY_PACK_STATUS_INVALID', 'Pack status must be draft, active, or paused.');
  }
  if (collectionId && !getDb().prepare('SELECT 1 FROM collections WHERE tenant_id = ? AND id = ?').get(tenantId, collectionId)) {
    throw new OntologyError(404, 'ONTOLOGY_PACK_COLLECTION_NOT_FOUND', 'The selected collection was not found in this tenant.');
  }
  const packageId = id('opk');
  const createdAt = nowIso();
  transaction((db) => {
    if (collectionId && status === 'active') pauseOtherActivePacks(tenantId, collectionId, packageId, createdAt);
    db.prepare(`INSERT INTO ontology_packs
      (id, tenant_id, name, description, collection_id, version, status, state_json, created_by, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, '0.0.0', ?, ?, ?, ?, ?)`)
      .run(packageId, tenantId, name, description, collectionId, status, JSON.stringify(EMPTY_STATE),
        principal.principalId, createdAt, createdAt);
    db.prepare(`INSERT INTO ontology_pack_versions
      (id, tenant_id, package_id, version, compatibility_grade, change_kind, changelog_json, state_json,
       is_current, created_by, created_at)
      VALUES (?, ?, ?, '0.0.0', 'patch', 'baseline', ?, ?, 1, ?, ?)`)
      .run(id('opv'), tenantId, packageId, JSON.stringify([{ summary: 'Ontology pack baseline.' }]),
        JSON.stringify(EMPTY_STATE), principal.principalId, createdAt);
  });
  appendAudit({ tenantId, principalId: principal.principalId, action: 'ontology.pack.create', resourceType: 'ontology_pack',
    resourceId: packageId, correlationId, details: { collection_id: collectionId, status } });
  return listOntologyPacks(tenantId).packs.find((pack) => pack.id === packageId) as JsonRecord;
}

export function updateOntologyPack(
  tenantId: string,
  packageId: string,
  rawInput: unknown,
  principalId: string,
  correlationId: string,
): JsonRecord {
  const current = getDb().prepare('SELECT * FROM ontology_packs WHERE tenant_id = ? AND id = ?')
    .get(tenantId, packageId) as OntologyPackRow | undefined;
  if (!current) throw new OntologyError(404, 'ONTOLOGY_PACK_NOT_FOUND', 'The ontology pack was not found.');
  const input = rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput) ? rawInput as JsonRecord : {};
  const name = input.name === undefined ? current.name : typeof input.name === 'string' ? input.name.trim() : '';
  const description = input.description === undefined ? current.description : typeof input.description === 'string' ? input.description.trim() : '';
  const collectionId = input.collection_id === undefined ? current.collection_id
    : typeof input.collection_id === 'string' && input.collection_id.trim() ? input.collection_id.trim() : null;
  const status = input.status === undefined ? current.status : String(input.status);
  if (!name || name.length > 160 || description.length > 4000) {
    throw new OntologyError(400, 'ONTOLOGY_PACK_INVALID', 'Pack name is required (160 characters max), and description must be 4,000 characters or less.');
  }
  if (!['draft', 'active', 'paused', 'archived'].includes(status)) {
    throw new OntologyError(400, 'ONTOLOGY_PACK_STATUS_INVALID', 'Pack status must be draft, active, paused, or archived.');
  }
  if (collectionId && !getDb().prepare('SELECT 1 FROM collections WHERE tenant_id = ? AND id = ?').get(tenantId, collectionId)) {
    throw new OntologyError(404, 'ONTOLOGY_PACK_COLLECTION_NOT_FOUND', 'The selected collection was not found in this tenant.');
  }
  const updatedAt = nowIso();
  transaction((db) => {
    if (collectionId && status === 'active' && (current.status !== status || current.collection_id !== collectionId)) {
      pauseOtherActivePacks(tenantId, collectionId, packageId, updatedAt);
    }
    db.prepare(`UPDATE ontology_packs SET name = ?, description = ?, collection_id = ?, status = ?, updated_at = ?
      WHERE tenant_id = ? AND id = ?`).run(name, description, collectionId, status, updatedAt, tenantId, packageId);
  });
  appendAudit({ tenantId, principalId, action: 'ontology.pack.update', resourceType: 'ontology_pack',
    resourceId: packageId, correlationId, details: { collection_id: collectionId, status } });
  return listOntologyPacks(tenantId).packs.find((pack) => pack.id === packageId) as JsonRecord;
}

export function getOntologyPack(tenantId: string, packageId: string): OntologyPackRow | undefined {
  return getDb().prepare('SELECT * FROM ontology_packs WHERE tenant_id = ? AND id = ?')
    .get(tenantId, packageId) as OntologyPackRow | undefined;
}

export function activeOntologyPackForCollection(tenantId: string, collectionId: string): string | undefined {
  return memoKnowledgeRead(tenantId,'active-ontology-pack',collectionId,()=>{
  const rows = prepareRead(`SELECT id FROM ontology_packs WHERE tenant_id = ? AND collection_id = ?
    AND status = 'active' ORDER BY updated_at DESC, id`).all(tenantId, collectionId) as Array<{ id: string }>;
  return rows.length === 1 ? rows[0].id : undefined;
  });
}

export function applyOntologyPackImport(
  tenantId: string,
  principalId: string,
  packageId: string,
  collectionId: string,
  source: unknown,
  overwrite: boolean,
): number {
  return transaction(() => {
    const pack = ensureImportedOntologyPack(tenantId, packageId, principalId, {
      name: packageId, description: `Imported from knowledge package ${packageId}.`, collectionId,
    });
    return applyImportedPackState(pack, principalId, collectionId, source, overwrite);
  });
}

function applyImportedPackState(
  pack: OntologyPackRow, principalId: string, collectionId: string, source: unknown, overwrite: boolean,
): number {
  const { tenant_id: tenantId, id: packageId } = pack;
  if (pack.status === 'archived') throw new OntologyError(409, 'ONTOLOGY_PACK_ARCHIVED', 'An archived ontology pack cannot be changed.');
  const currentTenant = currentVersionRow(tenantId);
  const currentPackState = parseState(pack.state_json);
  const tenantState = parseState(currentTenant.state_json);
  const importedState = { ...EMPTY_STATE, ...stateFromContainer(source) };
  let nextPackState: OntologyState;
  try {
    normalizeDefinitionNames(importedState, combineOntologyStates(tenantState, currentPackState));
    nextPackState = overwrite
      ? combineOntologyStates(currentPackState, importedState)
      : combineOntologyStates(importedState, currentPackState);
    if (canonicalState(nextPackState) === canonicalState(currentPackState)) return 0;
    assertOntologyState(combineOntologyStates(tenantState, nextPackState));
  } catch (error) {
    if (error instanceof OntologyError) throw new OntologyError(422, 'PACKAGE_ONTOLOGY_INVALID', error.message);
    throw error;
  }
  const grade = rollbackGrade(currentPackState, nextPackState);
  const changeKind = grade === 'major' ? 'narrowing' : 'addition';
  const version = bumpVersion(pack.version, grade);
  const timestamp = nowIso();
  const extensionId = id('ontx');
  getDb().prepare(`INSERT INTO ontology_extensions
    (id, tenant_id, scope_type, package_id, description, classes_json, properties_json,
     relation_types_json, constraints_json, tool_aliases_json, change_kind, risk_classification,
     status, created_by, created_at, applied_at)
     VALUES (?, ?, 'package', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'applied', ?, ?, ?)`)
    .run(extensionId, tenantId, packageId, `Ontology state imported from knowledge package ${packageId}.`,
      JSON.stringify(importedState.classes), JSON.stringify(importedState.properties),
      JSON.stringify(importedState.relation_types), JSON.stringify(importedState.constraints),
      JSON.stringify(importedState.tool_aliases), changeKind, grade === 'major' ? 'destructive' : 'additive',
      principalId, timestamp, timestamp);
  getDb().prepare('UPDATE ontology_pack_versions SET is_current = 0 WHERE tenant_id = ? AND package_id = ? AND is_current = 1')
    .run(tenantId, packageId);
  getDb().prepare(`INSERT INTO ontology_pack_versions
    (id, tenant_id, package_id, version, compatibility_grade, change_kind, changelog_json, state_json,
     is_current, created_by, created_at)
    VALUES (?, ?, ?, ?, ?, 'package_import', ?, ?, 1, ?, ?)`)
    .run(id('opv'), tenantId, packageId, version, grade,
      JSON.stringify([{ summary: `Imported ontology state from knowledge package ${packageId}.`, package_id: packageId }]),
      JSON.stringify(nextPackState), principalId, timestamp);
  if (collectionId) pauseOtherActivePacks(tenantId, collectionId, packageId, timestamp);
  getDb().prepare(`UPDATE ontology_packs SET collection_id = ?, version = ?, state_json = ?, status = 'active', updated_at = ?
    WHERE tenant_id = ? AND id = ?`).run(collectionId, version, JSON.stringify(nextPackState), timestamp, tenantId, packageId);
  return 1;
}

function canonicalState(state: OntologyState): string {
  return JSON.stringify({
    classes: [...state.classes].sort((a, b) => namedItem(a).localeCompare(namedItem(b))),
    properties: [...state.properties].sort((a, b) => namedItem(a).localeCompare(namedItem(b))),
    relation_types: [...state.relation_types].sort((a, b) => relationName(a).localeCompare(relationName(b))),
    constraints: [...state.constraints].sort((a, b) => itemKey(a).localeCompare(itemKey(b))),
    tool_aliases: Object.fromEntries(Object.entries(state.tool_aliases).sort(([a], [b]) => a.localeCompare(b))),
  });
}

export function listOntologyPacks(
  tenantId: string,
  options: { activeOnly?: boolean; visibleCollectionIds?: string[] } = {},
): { total: number; packs: JsonRecord[] } {
  const rows = getDb().prepare(`SELECT *,
      count(*) FILTER (WHERE status = 'active') OVER (PARTITION BY collection_id) AS active_count
    FROM ontology_packs WHERE tenant_id = ? ORDER BY updated_at DESC, name COLLATE NOCASE`)
    .all(tenantId) as Array<OntologyPackRow & { active_count: number }>;
  const scopedRows = rows.filter((row) => (!options.activeOnly || row.status === 'active')
    && (!options.visibleCollectionIds || !row.collection_id || options.visibleCollectionIds.includes(row.collection_id)));
  const count = (sql: string, ...params: Array<string | number>): number => Number((getDb().prepare(sql).get(...params) as { count: number }).count);
  const packs = scopedRows.map((row) => {
    const collectionId = row.collection_id;
    const metricCollections = collectionId ? [collectionId] : options.visibleCollectionIds;
    const metricSuffix = metricCollections ? ` AND collection_id IN (${metricCollections.map(() => '?').join(',')})` : '';
    const metricParams: string[] = metricCollections || [];
    const scopedCount = (sql: string, ...params: Array<string | number>): number => {
      if (metricCollections && metricCollections.length === 0) return 0;
      return count(sql, ...params, ...metricParams);
    };
    const docs = scopedCount(`SELECT count(*) AS count FROM documents WHERE tenant_id = ?${metricSuffix}`, tenantId);
    const chunks = scopedCount(`SELECT count(*) AS count FROM fragments WHERE tenant_id = ?${metricSuffix}`, tenantId);
    const nodes = metricCollections
      ? scopedCount(`SELECT count(DISTINCT e.id) AS count FROM entities e JOIN evidence ev ON ev.id = e.evidence_id
          JOIN documents d ON d.id = ev.document_id WHERE e.tenant_id = ? AND d.collection_id IN (${metricCollections.map(() => '?').join(',')})`, tenantId)
      : count('SELECT count(*) AS count FROM entities WHERE tenant_id = ?', tenantId);
    const edges = metricCollections
      ? scopedCount(`SELECT count(DISTINCT r.id) AS count FROM relations r JOIN evidence ev ON ev.id = r.evidence_id
          JOIN documents d ON d.id = ev.document_id WHERE r.tenant_id = ? AND d.collection_id IN (${metricCollections.map(() => '?').join(',')})`, tenantId)
      : count('SELECT count(*) AS count FROM relations WHERE tenant_id = ?', tenantId);
    const extensions = getDb().prepare(`SELECT
        sum(CASE WHEN status = 'applied' THEN 1 ELSE 0 END) AS applied,
        sum(CASE WHEN status = 'pending_review' THEN 1 ELSE 0 END) AS pending,
        count(*) AS total FROM ontology_extensions WHERE tenant_id = ? AND scope_type = 'package' AND package_id = ?`)
      .get(tenantId, row.id) as { applied: number | null; pending: number | null; total: number };
    const state = parseState(row.state_json);
    const definitions = state.classes.length + state.properties.length + state.relation_types.length + state.constraints.length
      + Object.keys(state.tool_aliases).length;
    const checks: Array<{ code: string; severity: 'warning' | 'info'; message: string }> = [];
    if (collectionId && row.status === 'active' && row.active_count > 1) {
      checks.push({ code: 'multiple_active_packs', severity: 'warning',
        message: '이 컬렉션에 사용 중인 팩이 여러 개여서 자동 적용되지 않습니다. 사용할 팩 하나만 남기고 나머지는 일시중지하세요.' });
    }
    if (definitions === 0) checks.push({ code: 'ontology_empty', severity: 'warning', message: '아직 등록된 온톨로지가 없습니다.' });
    if (docs === 0) checks.push({ code: 'no_documents', severity: 'warning', message: '연결된 문서가 없습니다.' });
    if (Number(extensions.pending || 0) > 0) checks.push({ code: 'pending_review', severity: 'info', message: `검수 대기 변경 ${extensions.pending}건이 있습니다.` });
    return {
      id: row.id, name: row.name, description: row.description, collection_id: collectionId,
      version: row.version, status: row.status, created_by: row.created_by,
      created_at: row.created_at, updated_at: row.updated_at,
      metrics: { documents: docs, chunks, nodes, edges, definitions, extensions: Number(extensions.total || 0),
        applied_extensions: Number(extensions.applied || 0), pending_extensions: Number(extensions.pending || 0),
        versions: count('SELECT count(*) AS count FROM ontology_pack_versions WHERE tenant_id = ? AND package_id = ?', tenantId, row.id) },
      health: checks.some((check) => check.severity === 'warning') ? 'warning' : 'healthy',
      checks,
    };
  });
  return { total: packs.length, packs };
}

export function listOntologyExtensions(
  tenantId: string,
  filters: { scopeType?: string; packageId?: string; visibleCollectionIds?: string[] } = {},
): JsonRecord {
  const current = currentVersionRow(tenantId);
  let rows = getDb().prepare('SELECT * FROM ontology_extensions WHERE tenant_id = ? ORDER BY created_at DESC, rowid DESC')
    .all(tenantId) as OntologyExtensionRow[];
  if (filters.scopeType) rows = rows.filter((row) => row.scope_type === filters.scopeType);
  if (filters.packageId) rows = rows.filter((row) => row.package_id === filters.packageId);
  if (filters.visibleCollectionIds) {
    const visiblePacks = new Set((getDb().prepare('SELECT id, collection_id FROM ontology_packs WHERE tenant_id = ?')
      .all(tenantId) as Array<{ id: string; collection_id: string | null }>)
      .filter((pack) => !pack.collection_id || filters.visibleCollectionIds!.includes(pack.collection_id))
      .map((pack) => pack.id));
    rows = rows.filter((row) => row.scope_type === 'tenant' || visiblePacks.has(row.package_id || ''));
  }
  const pack = filters.packageId
    ? getDb().prepare('SELECT * FROM ontology_packs WHERE tenant_id = ? AND id = ?').get(tenantId, filters.packageId) as OntologyPackRow | undefined
    : undefined;
  const versions = pack
    ? (getDb().prepare('SELECT * FROM ontology_pack_versions WHERE tenant_id = ? AND package_id = ? ORDER BY rowid DESC')
      .all(tenantId, pack.id) as OntologyPackVersionRow[]).map(packVersionRow)
    : (getDb().prepare('SELECT * FROM ontology_versions WHERE tenant_id = ? ORDER BY rowid DESC')
      .all(tenantId) as OntologyVersionRow[]).map(serializeVersion);
  return {
    current_version: pack?.version || current.version,
    extensions: rows.map(serializeExtension),
    versions,
    state: pack ? parseState(pack.state_json) : parseState(current.state_json),
    ...(pack ? { pack_id: pack.id, pack_status: pack.status, tenant_ontology_version: current.version } : {}),
  };
}

function stateKeys(items: OntologyItem[]): Set<string> {
  return new Set(items.map(definitionKey));
}

function structuralItem(item: OntologyItem): string {
  if (typeof item === 'string') return canonicalJson(item);
  const structural = Object.fromEntries(Object.entries(item)
    .filter(([key]) => !['description', 'label', 'comment', 'title'].includes(key)));
  return canonicalJson(structural);
}

function rollbackGrade(current: OntologyState, target: OntologyState): CompatibilityGrade {
  let removed = false;
  let added = false;
  let structurallyChanged = false;
  for (const key of ['classes', 'properties', 'relation_types', 'constraints'] as const) {
    const from = stateKeys(current[key]);
    const to = stateKeys(target[key]);
    if ([...from].some((item) => !to.has(item))) removed = true;
    if ([...to].some((item) => !from.has(item))) added = true;
    const fromByKey = new Map(current[key].map((item) => [definitionKey(item), structuralItem(item)]));
    const toByKey = new Map(target[key].map((item) => [definitionKey(item), structuralItem(item)]));
    if ([...fromByKey].some(([item, definition]) => toByKey.has(item) && toByKey.get(item) !== definition)) {
      structurallyChanged = true;
    }
  }
  const currentAliases = new Set(Object.keys(current.tool_aliases));
  const targetAliases = new Set(Object.keys(target.tool_aliases));
  if ([...currentAliases].some((aliasName) => !targetAliases.has(aliasName))) removed = true;
  if ([...targetAliases].some((aliasName) => !currentAliases.has(aliasName))) added = true;
  for (const aliasName of currentAliases) {
    const from = current.tool_aliases[aliasName];
    const to = target.tool_aliases[aliasName];
    if (to && canonicalJson({ core_tool: from.core_tool, preset_arguments: from.preset_arguments })
      !== canonicalJson({ core_tool: to.core_tool, preset_arguments: to.preset_arguments })) {
      structurallyChanged = true;
    }
  }
  return removed || structurallyChanged ? 'major' : added ? 'minor' : 'patch';
}

export function rollbackOntology(
  tenantId: string,
  targetVersion: string,
  principalId: string,
  correlationId: string,
  scope?: EffectiveScope,
): JsonRecord {
  if (!targetVersion) throw new OntologyError(400, 'ONTOLOGY_ROLLBACK_VERSION_REQUIRED', 'target_version is required.');
  currentVersionRow(tenantId);
  const result = transaction((db) => {
    const current = db.prepare('SELECT * FROM ontology_versions WHERE tenant_id = ? AND is_current = 1')
      .get(tenantId) as OntologyVersionRow;
    const target = db.prepare('SELECT * FROM ontology_versions WHERE tenant_id = ? AND version = ?')
      .get(tenantId, targetVersion) as OntologyVersionRow | undefined;
    if (!target) throw new OntologyError(404, 'ONTOLOGY_VERSION_NOT_FOUND', 'The requested ontology version was not found.');
    if (target.version === current.version) throw new OntologyError(409, 'ONTOLOGY_ROLLBACK_CURRENT_VERSION', 'The ontology is already at the requested state.');
    const currentState = parseState(current.state_json);
    const targetState = parseState(target.state_json);
    assertOntologyState(targetState, tenantId, scope);
    const grade = rollbackGrade(currentState, targetState);
    const version = bumpVersion(current.version, grade);
    const createdAt = nowIso();
    const extensionId = id('ontx');
    db.prepare(`INSERT INTO ontology_extensions
      (id, tenant_id, scope_type, package_id, description, classes_json, properties_json,
       relation_types_json, constraints_json, tool_aliases_json, change_kind, risk_classification, status, created_by,
       created_at, applied_at)
      VALUES (?, ?, 'tenant', NULL, ?, ?, ?, ?, ?, ?, 'rollback', ?, 'applied', ?, ?, ?)`) 
      .run(extensionId, tenantId, `Rollback ontology state to ${target.version}.`,
        JSON.stringify(targetState.classes), JSON.stringify(targetState.properties),
        JSON.stringify(targetState.relation_types), JSON.stringify(targetState.constraints), JSON.stringify(targetState.tool_aliases),
        grade === 'major' ? 'destructive' : grade === 'minor' ? 'additive' : 'description-only',
        principalId, createdAt, createdAt);
    db.prepare('UPDATE ontology_versions SET is_current = 0 WHERE tenant_id = ? AND is_current = 1').run(tenantId);
    const versionId = id('ontv');
    db.prepare(`INSERT INTO ontology_versions
      (id, tenant_id, version, compatibility_grade, change_kind, changelog_json, state_json,
       source_extension_id, rollback_from_version, rollback_to_version, is_current, created_by, created_at)
      VALUES (?, ?, ?, ?, 'rollback', ?, ?, ?, ?, ?, 1, ?, ?)`) 
      .run(versionId, tenantId, version, grade,
        JSON.stringify([{
          summary: `Restored ontology state from ${target.version}.`, change_kind: 'rollback',
          compatibility_grade: grade, rollback_from_version: current.version, rollback_to_version: target.version,
        }]), JSON.stringify(targetState), extensionId, current.version, target.version, principalId, createdAt);
    const versionRow = db.prepare('SELECT * FROM ontology_versions WHERE tenant_id = ? AND id = ?')
      .get(tenantId, versionId) as OntologyVersionRow;
    const extensionRow = db.prepare('SELECT * FROM ontology_extensions WHERE tenant_id = ? AND id = ?')
      .get(tenantId, extensionId) as OntologyExtensionRow;
    return { versionRow, extensionRow, state: targetState };
  });
  appendAudit({
    tenantId, principalId, action: 'ontology.rollback', resourceType: 'ontology_version',
    resourceId: result.versionRow.id, correlationId,
    details: { rollback_from_version: result.versionRow.rollback_from_version, rollback_to_version: targetVersion, version: result.versionRow.version },
  });
  return {
    current_version: result.versionRow.version,
    target_version: targetVersion,
    rollback_from_version: result.versionRow.rollback_from_version,
    rollback_to_version: result.versionRow.rollback_to_version,
    version: serializeVersion(result.versionRow),
    extension: serializeExtension(result.extensionRow),
    state: result.state,
  };
}

export function getEffectiveOntology(tenantId: string, packageId?: string): JsonRecord & OntologyState {
  return memoKnowledgeRead(tenantId,'effective-ontology',packageId,()=>getEffectiveOntologyUncached(tenantId,packageId));
}

type EffectiveOntology = JsonRecord & OntologyState & {
  version: string;
  extension_state: OntologyState;
  pack_state?: OntologyState;
};

export function getReadOnlyOntology(tenantId: string, packageId?: string): EffectiveOntology {
  const current = findCurrentVersion(tenantId) ?? { version: CORE_ONTOLOGY_VERSION, state_json: JSON.stringify(EMPTY_STATE) };
  return getEffectiveOntologyUncached(tenantId, packageId, current);
}

function getEffectiveOntologyUncached(
  tenantId: string, packageId?: string,
  current: Pick<OntologyVersionRow, 'version' | 'state_json'> = currentVersionRow(tenantId),
): EffectiveOntology {
  const tenantState = parseState(current.state_json);
  const pack = packageId
    ? getDb().prepare('SELECT * FROM ontology_packs WHERE tenant_id = ? AND id = ?').get(tenantId, packageId) as OntologyPackRow | undefined
    : undefined;
  if (packageId && !pack) throw new OntologyError(404, 'ONTOLOGY_PACK_NOT_FOUND', 'The ontology pack was not found.');
  const packState = pack ? parseState(pack.state_json) : cloneState(EMPTY_STATE);
  const state = combineOntologyStates(tenantState, packState);
  return {
    version: pack ? `${current.version}+${pack.id}@${pack.version}` : current.version,
    core_version: CORE_ONTOLOGY_VERSION,
    tenant_version: current.version,
    ...(pack ? { package_id: pack.id, package_version: pack.version, package_status: pack.status, pack_state: packState } : {}),
    classes: mergeItems(CORE_CLASSES.map(name => ({ name, label: CORE_SEARCH_ALIASES[name].find(term => /[가-힣]/u.test(term)) || name, aliases: CORE_SEARCH_ALIASES[name],
      ...(name === 'Entity' ? { description: '온톨로지에 선언된 모든 종류를 포함하는 공통 상위 종류. 개별 관계는 자료팩에서 더 좁은 출발·대상 종류로 정의할 수 있다.' } : {}) })), preserveDeclaredNames(state.classes, [...CORE_CLASSES])),
    properties: state.properties,
    relation_types: mergeItems(CORE_RELATION_DEFINITIONS, state.relation_types),
    constraints: state.constraints,
    tool_aliases: state.tool_aliases,
    extension_state: state,
  };
}

// Reuse ancestry only within the same effective snapshot. Pack overrides can
// give the same class name different parents in different collections.
const hierarchyCache = new WeakMap<OntologyItem[], {
  parents: Map<string, string[]>; ancestors: Map<string, Set<string>>;
}>();

export function ontologyTypeApplies(types: string[], entityType: string, classes: OntologyItem[]): boolean {
  if (!types.length || types.includes('Entity') || types.includes(entityType)) return true;
  let hierarchy = hierarchyCache.get(classes);
  if (!hierarchy) {
    const parents = new Map<string, string[]>();
    for (const item of classes) {
      if (typeof item === 'object' && item.subClassOf !== undefined) parents.set(namedItem(item), directParents(item));
    }
    hierarchy = { parents, ancestors: new Map() };
    hierarchyCache.set(classes, hierarchy);
  }
  const { parents, ancestors } = hierarchy;
  if (!parents.has(entityType)) return false;
  let lineage = ancestors.get(entityType);
  if (!lineage) {
    lineage = new Set(parents.get(entityType));
    // Set iteration visits each new ancestor once, even with multiple paths.
    for (const name of lineage) for (const parent of parents.get(name) || []) lineage.add(parent);
    ancestors.set(entityType, lineage);
  }
  return types.some(type => lineage.has(type));
}

export function expandOntologyClasses(types: string[], classes: OntologyItem[]): string[] {
  if (!types.length) return [];
  const expanded = new Set(types);
  for (const item of classes) {
    const name = namedItem(item);
    if (ontologyTypeApplies(types, name, classes)) expanded.add(name);
  }
  return [...expanded];
}

export interface OntologySearchExpansion {
  version: string;
  terms: string[];
  classNames: string[];
  relationTypes: string[];
  matches: Array<{ kind: 'class' | 'property' | 'relation' | 'constraint'; name: string }>;
}

function ontologyItemTerms(item: OntologyItem): string[] {
  const name = namedItem(item);
  if (typeof item === 'string') return [...new Set([item, ...(CORE_SEARCH_ALIASES[item] || CORE_SEARCH_ALIASES[item.toLocaleUpperCase()] || [])])];
  const direct = [name, item.label, item.title]
    .filter((value): value is string => typeof value === 'string' && value.trim().length > 0);
  const lists = [item.aliases, item.synonyms, item.search_terms, item.searchTerms]
    .flatMap((value) => Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : []);
  return [...new Set([...direct, ...lists, ...(CORE_SEARCH_ALIASES[name] || CORE_SEARCH_ALIASES[name.toLocaleUpperCase()] || [])])];
}

function normalizedOntologyText(value: string): string {
  return value.normalize('NFKC').toLocaleLowerCase().replace(/[\s_.-]+/gu, ' ').trim();
}

/** Expands a query only from the tenant's current, approved ontology snapshot. */
export function expandQueryWithOntology(tenantId: string, query: string, packageId?: string): OntologySearchExpansion {
  const ontology = getEffectiveOntology(tenantId, packageId);
  const normalizedQuery = normalizedOntologyText(query);
  const queryTokens = new Set(normalizedQuery.split(' ').filter((token) => token.length >= 2));
  const terms = new Set<string>();
  const classNames = new Set<string>();
  const relationTypes = new Set<string>();
  const matches: OntologySearchExpansion['matches'] = [];
  const visit = (kind: OntologySearchExpansion['matches'][number]['kind'], item: OntologyItem): void => {
    const values = ontologyItemTerms(item);
    const matched = values.some((value) => {
      const normalized = normalizedOntologyText(value);
      if (normalized.length < 2) return false;
      if (normalizedQuery.includes(normalized) || normalized.includes(normalizedQuery)) return true;
      const tokens = normalized.split(' ').filter((token) => token.length >= 2);
      return tokens.length > 0 && tokens.every((token) => queryTokens.has(token));
    });
    if (!matched) return;
    values.forEach((value) => terms.add(value));
    const name = namedItem(item);
    matches.push({ kind, name });
    if (kind === 'class') classNames.add(name);
    if (kind === 'relation') relationTypes.add(name.toLocaleUpperCase());
  };
  ontology.classes.forEach((item) => visit('class', item));
  ontology.properties.forEach((item) => visit('property', item));
  ontology.relation_types.forEach((item) => visit('relation', item));
  ontology.constraints.forEach((item) => visit('constraint', item));
  return {
    version: String(ontology.version), terms: [...terms].slice(0, 32), classNames: expandOntologyClasses([...classNames], ontology.classes),
    relationTypes: [...relationTypes], matches: matches.slice(0, 24),
  };
}

function stringList(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String).filter(Boolean);
  return typeof value === 'string' && value ? [value] : [];
}

export function relationName(value: OntologyItem): string {
  return definitionKey(value);
}

function constraintRelation(value: OntologyItem): string {
  if (typeof value === 'string') return '';
  return definitionKey(String(value.relation_type ?? value.relationType ?? ''));
}

type ValidationResult = { valid: boolean; errors: string[]; warnings?: string[] };
type ValidationOptions = { allowDeletedEvidence?: boolean };

export function validateOntologyPayload(tenantId: string, payload: JsonRecord, packageId?: string, options: ValidationOptions = {}): ValidationResult {
  return inspectOntologyPayload(tenantId, payload, packageId, options).result;
}

function inspectOntologyPayload(tenantId: string, payload: JsonRecord, packageId?: string, options: ValidationOptions = {}): {
  result: ValidationResult; entity?: JsonRecord;
} {
  const keys = Object.keys(jsonRecord(payload) || {});
  if (keys.length !== 1 || !['entity', 'relation', 'statement'].includes(keys[0])) {
    return { result: { valid: false, errors: ['The payload must contain exactly one of entity, relation, or statement.'] } };
  }
  let subject = jsonRecord(payload[keys[0]]);
  if (!subject) {
    return { result: { valid: false, errors: ['The ontology validation target must be an object.'] } };
  }
  const ontology = getEffectiveOntology(tenantId, packageId);
  const warnings: string[] = [];
  const errors: string[] = [];
  const entityTypes = new Set(ontology.classes.map(namedItem));
  const applySchemaConstraint = (rule: JsonRecord, target: unknown, label: string): void => {
    for(const schema of [rule.schema,rule.json_schema]) {
      if(schema===undefined) continue;
      if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {errors.push(`${label} has an invalid extension-defined JSON Schema constraint.`);continue;}
      try {
        const validate = ajv.compile(schema as object);
        const value = payload.entity && subject && target === subject ? entitySchemaView(subject, schema as JsonRecord) : target;
        if (!validate(value)) errors.push(...(validate.errors || []).map((error) => `${label}${error.instancePath || '/'} ${error.message}`));
      } catch {
        errors.push(`${label} has an invalid extension-defined JSON Schema constraint.`);
      }
    }
  };
  const hasSubjectProperty = (target: JsonRecord, property: string): boolean => {
    const properties = target.properties && typeof target.properties === 'object' && !Array.isArray(target.properties)
      ? target.properties as JsonRecord
      : {};
    return Object.hasOwn(target,property) && target[property]!==undefined || Object.hasOwn(properties,property) && properties[property]!==undefined;
  };
  if (payload.entity) {
    const declaredProperties = new Set(ontology.properties.map(namedItem));
    try { subject = entityWithProperties(subject, declaredProperties); }
    catch (error) { return { result: { valid: false, errors: [(error as Error).message] } }; }
    if (!subject.name || typeof subject.name !== 'string') errors.push('Entity.name must be a string.');
    const entityType = String(subject.type || '');
    if (!entityTypes.has(entityType)) errors.push('Entity.type is not declared in the ontology.');
    const classDefinitions = (ontology.classes as OntologyItem[])
      .filter((item) => typeof item === 'object' && ontologyTypeApplies([namedItem(item)], entityType, ontology.classes));
    for (const classDefinition of classDefinitions as JsonRecord[]) {
      for (const property of stringList(classDefinition.required_properties ?? classDefinition.required)) {
        if (!hasSubjectProperty(subject, property)) errors.push(`${entityType} requires property ${property}.`);
      }
      applySchemaConstraint(classDefinition, subject, entityType);
    }
    const properties = jsonRecord(subject.properties) || {};
    for (const name of Object.keys(properties)) {
      if (!declaredProperties.has(name)) warnings.push(`${entityType}.${name} is not declared in the ontology.`);
    }
    for (const propertyDefinition of ontology.properties as OntologyItem[]) {
      if (typeof propertyDefinition === 'string') continue;
      const domains = definitionSources(propertyDefinition);
      const propertyName = namedItem(propertyDefinition);
      if (!ontologyTypeApplies(domains, entityType, ontology.classes)) {
        if (Object.hasOwn(properties, propertyName))
          warnings.push(`${entityType}.${propertyName} is outside its domain (${domains.join(', ')}).`);
        continue;
      }
      if (propertyDefinition.required === true && !hasSubjectProperty(subject, propertyName)) {
        errors.push(`${entityType} requires property ${propertyName}.`);
      }
      const hasTop=Object.hasOwn(subject,propertyName) && subject[propertyName]!==undefined;
      const hasNested=Object.hasOwn(properties,propertyName) && properties[propertyName]!==undefined;
      if(!hasTop && !hasNested) continue;
      const value=hasNested ? properties[propertyName] : subject[propertyName];
      if(value===null) {
        if(propertyDefinition.nullable!==true) errors.push(`${entityType}.${propertyName} must not be null; expected ${propertyDefinition.value_type || 'a non-null value'}.`);
      } else if(propertyDefinition.value_type!==undefined && !matchesOntologyPropertyType(value,propertyDefinition.value_type))
        errors.push(`${entityType}.${propertyName} must have type ${propertyDefinition.value_type}.`);
      applySchemaConstraint(propertyDefinition,value,`${entityType}.${propertyName}`);
    }
    for (const constraint of ontology.constraints as OntologyItem[]) {
      if (typeof constraint === 'string' || constraint.relation_type || constraint.relationType) continue;
      const targetKind = String(constraint.target ?? constraint.subject ?? '').toLocaleLowerCase();
      const constrainedClass = String(constraint.entity_type ?? constraint.class ?? constraint.class_name ?? '');
      if (targetKind !== 'entity' && !constrainedClass) continue;
      if (constrainedClass && !ontologyTypeApplies([constrainedClass], entityType, ontology.classes)) continue;
      for (const property of stringList(constraint.required_properties ?? constraint.required)) {
        if (!hasSubjectProperty(subject, property)) errors.push(`${entityType} requires property ${property}.`);
      }
      applySchemaConstraint(constraint, subject, entityType);
    }
  }
  if (payload.relation) {
    const sourceId = String(subject.source_id || '');
    const targetId = String(subject.target_id || '');
    const type = String(subject.type || '').toLocaleUpperCase();
    if (!sourceId || !targetId || !type) errors.push('Relation source_id, target_id, and type are required.');
    const relationDefinitions = ontology.relation_types as OntologyItem[];
    const declared = new Set(relationDefinitions.map(relationName));
    if (type && !declared.has(type)) errors.push(`Relation type ${type} is not declared in the ontology.`);
    const endpoints = sourceId && targetId
      ? getDb().prepare('SELECT id, type FROM entities WHERE tenant_id = ? AND id IN (?, ?)')
        .all(tenantId, sourceId, targetId) as Array<{ id: string; type: string }>
      : [];
    const sourceType = endpoints.find((entry) => entry.id === sourceId)?.type;
    const targetType = endpoints.find((entry) => entry.id === targetId)?.type;
    if (sourceId && targetId && (sourceId === targetId ? endpoints.length !== 1 : endpoints.length !== 2)) {
      errors.push('Relation endpoints must exist in the current tenant.');
    }
    if (sourceId === targetId && ['DEPENDS_ON', 'PART_OF'].includes(type)) {
      errors.push('Self-referential hierarchy and dependency relations are not allowed.');
    }
    const definition = relationDefinitions.find((item) => relationName(item) === type);
    const rules: JsonRecord[] = [];
    if (definition && typeof definition === 'object') rules.push(definition);
    for (const constraint of ontology.constraints as OntologyItem[]) {
      if (typeof constraint === 'object' && constraintRelation(constraint) === type) rules.push(constraint);
    }
    for (const rule of rules) {
      const { sources, targets } = relationEndpointTypes(rule);
      // Entity is the universal base type, including declared extension classes.
      if (sourceType && !ontologyTypeApplies(sources, sourceType, ontology.classes)) errors.push(`${type} source domain must be one of ${sources.join(', ')}.`);
      if (targetType && !ontologyTypeApplies(targets, targetType, ontology.classes)) errors.push(`${type} target range must be one of ${targets.join(', ')}.`);
      const kind = String(rule.kind ?? rule.constraint ?? rule.type ?? '').toLocaleLowerCase();
      const disallowSelf = rule.allow_self === false || rule.disallow_self === true
        || ['no_self', 'no_self_relation', 'irreflexive'].includes(kind);
      if (disallowSelf && sourceId === targetId) errors.push(`${type} does not allow a self relation.`);
      const required = stringList(rule.required_properties ?? rule.required);
      for (const field of required) if (subject[field] === undefined) errors.push(`${type} requires relation property ${field}.`);
      applySchemaConstraint(rule, subject, type);
    }
  }
  if (payload.statement) {
    const statement = payload.statement as JsonRecord;
    if (!statement.predicate || !statement.object_text) errors.push('Statement predicate and object_text are required.');
    const hasEvidence = Array.isArray(statement.evidence_ids) && statement.evidence_ids.length > 0;
    const hasGovernedArtifact = Boolean(statement.source_run_id)
      && Array.isArray(statement.artifact_ids) && statement.artifact_ids.length > 0;
    if (!hasEvidence && !hasGovernedArtifact) errors.push('Statement requires Evidence or a governed run artifact reference.');
    const subjectId = statement.subject_id ? String(statement.subject_id) : '';
    if (subjectId && !getDb().prepare('SELECT 1 FROM entities WHERE tenant_id = ? AND id = ?').get(tenantId, subjectId)) {
      errors.push('Statement subject_id must reference an Entity in the current tenant.');
    }
    const evidenceIds = Array.isArray(statement.evidence_ids) ? statement.evidence_ids.map(String) : [];
    if (evidenceIds.length) {
      const historical = options.allowDeletedEvidence && ['candidate','deprecated','rejected'].includes(String(statement.knowledge_status));
      const placeholders = evidenceIds.map(() => '?').join(',');
      const found = getDb().prepare(`SELECT count(*) AS count FROM (SELECT id FROM evidence WHERE tenant_id=? AND id IN (${placeholders})
        ${historical ? `UNION SELECT evidence_id AS id FROM deleted_evidence_access WHERE tenant_id=? AND evidence_id IN (${placeholders})` : ''})`)
        .get(tenantId, ...evidenceIds, ...(historical ? [tenantId, ...evidenceIds] : [])) as { count: number };
      if (Number(found.count) !== new Set(evidenceIds).size) errors.push('Statement Evidence references must exist in the current tenant.');
    }
    for (const constraint of ontology.constraints as OntologyItem[]) {
      if (typeof constraint === 'string') continue;
      const targetKind = String(constraint.target ?? constraint.subject ?? '').toLocaleLowerCase();
      const predicate = String(constraint.predicate ?? '');
      if (targetKind !== 'statement' && (!predicate || predicate !== String(statement.predicate || ''))) continue;
      for (const property of stringList(constraint.required_properties ?? constraint.required)) {
        if (!hasSubjectProperty(statement, property)) errors.push(`Statement requires property ${property}.`);
      }
      applySchemaConstraint(constraint, statement, 'Statement');
    }
  }
  const result = { valid: errors.length === 0, errors, ...(warnings.length ? {warnings} : {}) };
  return { result, entity: payload.entity ? subject : undefined };
}

export function assertOntologyEntity(tenantId: string, entity: JsonRecord, packageId?: string): void {
  const result = validateOntologyPayload(tenantId, { entity }, packageId);
  if (!result.valid) throw new OntologyError(422, 'ONTOLOGY_ENTITY_INVALID', result.errors.join('; '));
}

/** Retain custom properties accepted by the ontology when importing an Entity. */
export function ontologyEntityForStorage(tenantId:string,entity:JsonRecord,packageId?:string):JsonRecord {
  const { result, entity: normalized } = inspectOntologyPayload(tenantId, { entity }, packageId);
  if (!result.valid || !normalized) throw new OntologyError(422, 'ONTOLOGY_ENTITY_INVALID', result.errors.join('; '));
  return {...normalized, properties_json: JSON.stringify(normalized.properties)};
}

export function assertOntologyRelation(tenantId: string, relation: JsonRecord, packageId?: string): void {
  const result = validateOntologyPayload(tenantId, { relation }, packageId);
  if (!result.valid) throw new OntologyError(422, 'ONTOLOGY_RELATION_INVALID', result.errors.join('; '));
}

export function assertOntologyStatement(tenantId: string, statement: JsonRecord, packageId?: string, options: {allowDeletedEvidence?: boolean} = {}): void {
  const result = validateOntologyPayload(tenantId, { statement }, packageId, options);
  if (!result.valid) throw new OntologyError(422, 'ONTOLOGY_STATEMENT_INVALID', result.errors.join('; '));
}

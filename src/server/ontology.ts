import fs from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { appendAudit } from './audit.js';
import { createApproval, getApproval, markApprovalExecuted } from './approvals.js';
import { config } from './config.js';
import { getDb, transaction } from './db.js';
import { id, nowIso, sha256 } from './id.js';
import type { Principal } from '../shared/types.js';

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

export const CORE_ONTOLOGY_VERSION = '1.1.0';
export const CORE_CLASSES = [
  'Person', 'Organization', 'Project', 'Product', 'Document', 'Process', 'Task', 'Rule', 'Decision',
  'Risk', 'System', 'Event', 'Workflow',
] as const;
export const CORE_RELATION_TYPES = [
  'OWNED_BY', 'TECH_LED_BY', 'USES', 'HAS_RISK', 'GOVERNS', 'SELECTS', 'CONSTRAINS', 'REALIZED_BY',
  'BUILDS', 'DEPENDS_ON', 'PART_OF',
] as const;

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

function namedItem(item: OntologyItem): string {
  if (typeof item === 'string') return item.trim();
  return String(item.name ?? item.id ?? item.relation_type ?? item.property ?? item.class ?? item.type ?? '').trim();
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as JsonRecord;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

function itemKey(item: OntologyItem): string {
  return namedItem(item) || canonicalJson(item);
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
  const values = new Map(current.map((item) => [itemKey(item), item]));
  for (const item of changes) values.set(itemKey(item), item);
  return [...values.values()];
}

function removeItems(current: OntologyItem[], changes: OntologyItem[]): OntologyItem[] {
  const removed = new Set(changes.map(itemKey));
  return current.filter((item) => !removed.has(itemKey(item)));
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

function currentVersionRow(tenantId: string): OntologyVersionRow {
  let row = getDb().prepare('SELECT * FROM ontology_versions WHERE tenant_id = ? AND is_current = 1')
    .get(tenantId) as OntologyVersionRow | undefined;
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
  for (const constraint of input.constraints) {
    if (typeof constraint === 'string') continue;
    const schema = constraint.schema ?? constraint.json_schema;
    if (schema === undefined) continue;
    if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
      throw new OntologyError(400, 'ONTOLOGY_EXTENSION_SCHEMA_INVALID', 'Constraint schema must be a JSON Schema object.');
    }
    try { ajv.compile(schema as object); } catch {
      throw new OntologyError(400, 'ONTOLOGY_EXTENSION_SCHEMA_INVALID', 'Constraint contains an invalid JSON Schema.');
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
  const existingClasses = new Set([...CORE_CLASSES, ...state.classes.map(namedItem)]);
  const existingProperties = new Set(state.properties.map(namedItem));
  const existingRelations = new Set([...CORE_RELATION_TYPES, ...state.relation_types.map(relationName)]);
  const addedClasses = new Set(input.classes.map(namedItem));
  const addedRelations = new Set(input.relation_types.map(relationName));
  if (input.classes.some((item) => existingClasses.has(namedItem(item)))
    || input.properties.some((item) => existingProperties.has(namedItem(item)))
    || input.relation_types.some((item) => existingRelations.has(relationName(item)))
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
    const relatedClass = String(constraint.entity_type ?? constraint.class ?? constraint.class_name ?? '').trim();
    if (relatedClass && existingClasses.has(relatedClass) && !addedClasses.has(relatedClass)) return 'narrowing';
    const targetKind = String(constraint.target ?? constraint.subject ?? '').toLocaleLowerCase();
    if (['entity', 'statement', 'relation'].includes(targetKind)
      && !relatedRelation && !relatedClass
      && input.classes.length + input.properties.length + input.relation_types.length === 0) return 'narrowing';
  }
  return 'addition';
}

function applyChange(state: OntologyState, row: OntologyExtensionRow): OntologyState {
  const next = cloneState(state);
  if (row.change_kind === 'description') return next;
  const values: OntologyState = {
    classes: parseJson<OntologyItem[]>(row.classes_json, []),
    properties: parseJson<OntologyItem[]>(row.properties_json, []),
    relation_types: parseJson<OntologyItem[]>(row.relation_types_json, []),
    constraints: parseJson<OntologyItem[]>(row.constraints_json, []),
    tool_aliases: toolAliases(parseJson<unknown>(row.tool_aliases_json, {})),
  };
  const remove = row.change_kind === 'removal';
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

function applyExtensionRow(
  tenantId: string,
  extensionId: string,
  principalId: string,
  correlationId: string,
): JsonRecord {
  currentVersionRow(tenantId);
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
    const state = applyChange(parseState(current.state_json), extension);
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

export function proposeOntologyExtension(
  tenantId: string,
  principal: Principal,
  rawInput: unknown,
  correlationId: string,
): JsonRecord {
  const raw = rawInput as JsonRecord;
  if (raw && typeof raw.approval_id === 'string' && Object.keys(raw).every((key) => ['approval_id'].includes(key))) {
    return resumeOntologyExtension(tenantId, raw.approval_id, principal.principalId, correlationId);
  }
  const input = normalizeOntologyExtensionInput(rawInput);
  if (input.target_extension_id) {
    const target = getDb().prepare('SELECT * FROM ontology_extensions WHERE tenant_id = ? AND id = ?')
      .get(tenantId, input.target_extension_id) as OntologyExtensionRow | undefined;
    if (!target) throw new OntologyError(404, 'ONTOLOGY_EXTENSION_NOT_FOUND', 'The target ontology extension was not found.');
    if (target.status !== 'applied') {
      throw new OntologyError(409, 'ONTOLOGY_EXTENSION_TARGET_INVALID', 'Ontology changes may only target an applied extension.');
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
  const current = currentVersionRow(tenantId);
  input.change_kind = deriveChangeKind(input, parseState(current.state_json));
  const extensionId = id('ontx');
  const createdAt = nowIso();
  const grade = extensionGrade(input.change_kind);
  const risk = grade === 'major' ? 'destructive' : grade === 'patch' ? 'description-only' : 'additive';
  getDb().prepare(`INSERT INTO ontology_extensions
    (id, tenant_id, scope_type, package_id, description, classes_json, properties_json,
     relation_types_json, constraints_json, tool_aliases_json, change_kind, risk_classification, status,
     target_extension_id, created_by, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending_review', ?, ?, ?)`) 
    .run(extensionId, tenantId, input.scope_type, input.package_id || null, input.description,
      JSON.stringify(input.classes), JSON.stringify(input.properties), JSON.stringify(input.relation_types),
      JSON.stringify(input.constraints), JSON.stringify(input.tool_aliases), input.change_kind, risk, input.target_extension_id || null,
      principal.principalId, createdAt);

  if (risk !== 'destructive') return applyExtensionRow(tenantId, extensionId, principal.principalId, correlationId);
  try {
    const approval = createApproval({
      tenantId,
      requestedBy: principal,
      requestType: 'manual',
      riskLevel: 'R3',
      summary: input.description || `Review destructive ontology ${input.change_kind}.`,
      action: {
        kind: 'ontology_extension', extension_id: extensionId,
        toolName: 'ontology.extensions.apply', toolVersion: '1.0.0',
        argumentsHash: sha256(canonicalJson(input)), target: extensionId, sessionId: null,
      },
      diff: { change_kind: input.change_kind, before_extension_id: input.target_extension_id || null, proposed: input },
      preview: { compatibility_grade: grade, risk_classification: risk },
      correlationId,
    });
    getDb().prepare('UPDATE ontology_extensions SET approval_id = ? WHERE tenant_id = ? AND id = ?')
      .run(approval.id, tenantId, extensionId);
    appendAudit({
      tenantId, principalId: principal.principalId, action: 'ontology.extension.propose',
      resourceType: 'ontology_extension', resourceId: extensionId, correlationId,
      details: { approval_id: approval.id, change_kind: input.change_kind, risk_classification: risk },
    });
    const row = getDb().prepare('SELECT * FROM ontology_extensions WHERE tenant_id = ? AND id = ?')
      .get(tenantId, extensionId) as OntologyExtensionRow;
    return {
      extension: serializeExtension(row), approval_id: approval.id, current_version: currentVersionRow(tenantId).version,
      state: parseState(currentVersionRow(tenantId).state_json),
    };
  } catch (error) {
    getDb().prepare('DELETE FROM ontology_extensions WHERE tenant_id = ? AND id = ? AND status = ?')
      .run(tenantId, extensionId, 'pending_review');
    throw error;
  }
}

export function finalizeOntologyApproval(
  tenantId: string,
  approvalId: string,
  principalId: string,
  correlationId: string,
): JsonRecord | null {
  const approval = getApproval(tenantId, approvalId, correlationId);
  if (!approval || approval.action.kind !== 'ontology_extension') return null;
  const extensionId = String(approval.action.extension_id || '');
  const row = getDb().prepare('SELECT * FROM ontology_extensions WHERE tenant_id = ? AND id = ? AND approval_id = ?')
    .get(tenantId, extensionId, approvalId) as OntologyExtensionRow | undefined;
  if (!row) throw new OntologyError(404, 'ONTOLOGY_EXTENSION_NOT_FOUND', 'The approved ontology proposal was not found.');
  const expectedArgumentsHash = sha256(canonicalJson(extensionInputFromRow(row)));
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
  const result = applyExtensionRow(tenantId, extensionId, principalId, correlationId);
  if (approval.status === 'approved') {
    const executed = markApprovalExecuted(tenantId, approvalId, approval.requested_by, correlationId);
    result.approval_status = executed.status;
  }
  return result;
}

export function resumeOntologyExtension(
  tenantId: string,
  approvalId: string,
  principalId: string,
  correlationId: string,
): JsonRecord {
  const result = finalizeOntologyApproval(tenantId, approvalId, principalId, correlationId);
  if (!result) throw new OntologyError(404, 'ONTOLOGY_APPROVAL_NOT_FOUND', 'The approval is not bound to an ontology proposal.');
  return result;
}

export function listOntologyExtensions(
  tenantId: string,
  filters: { scopeType?: string; packageId?: string } = {},
): JsonRecord {
  const current = currentVersionRow(tenantId);
  let rows = getDb().prepare('SELECT * FROM ontology_extensions WHERE tenant_id = ? ORDER BY created_at DESC, rowid DESC')
    .all(tenantId) as OntologyExtensionRow[];
  if (filters.scopeType) rows = rows.filter((row) => row.scope_type === filters.scopeType);
  if (filters.packageId) rows = rows.filter((row) => row.package_id === filters.packageId);
  const versions = getDb().prepare('SELECT * FROM ontology_versions WHERE tenant_id = ? ORDER BY rowid DESC')
    .all(tenantId) as OntologyVersionRow[];
  return {
    current_version: current.version,
    extensions: rows.map(serializeExtension),
    versions: versions.map(serializeVersion),
    state: parseState(current.state_json),
  };
}

function stateKeys(items: OntologyItem[]): Set<string> {
  return new Set(items.map(itemKey));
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
    const fromByKey = new Map(current[key].map((item) => [itemKey(item), structuralItem(item)]));
    const toByKey = new Map(target[key].map((item) => [itemKey(item), structuralItem(item)]));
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

export function getEffectiveOntology(tenantId: string): JsonRecord & OntologyState {
  const current = currentVersionRow(tenantId);
  const state = parseState(current.state_json);
  return {
    version: current.version,
    classes: mergeItems([...CORE_CLASSES], state.classes),
    properties: state.properties,
    relation_types: mergeItems([...CORE_RELATION_TYPES], state.relation_types),
    constraints: state.constraints,
    tool_aliases: state.tool_aliases,
    extension_state: state,
  };
}

function stringList(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String).filter(Boolean);
  return typeof value === 'string' && value ? [value] : [];
}

function relationName(value: OntologyItem): string {
  return namedItem(value).toLocaleUpperCase();
}

function constraintRelation(value: OntologyItem): string {
  if (typeof value === 'string') return '';
  return String(value.relation_type ?? value.relationType ?? '').toLocaleUpperCase();
}

function constraintLists(value: JsonRecord): { sources: string[]; targets: string[] } {
  return {
    sources: stringList(value.domain ?? value.source_types ?? value.sourceTypes ?? value.source_type),
    targets: stringList(value.range ?? value.target_types ?? value.targetTypes ?? value.target_type),
  };
}

export function validateOntologyPayload(tenantId: string, payload: JsonRecord): { valid: boolean; errors: string[] } {
  const ontology = getEffectiveOntology(tenantId);
  const errors: string[] = [];
  const subject = (payload.entity || payload.relation || payload.statement || payload) as JsonRecord;
  if (!subject || typeof subject !== 'object' || Array.isArray(subject)) {
    return { valid: false, errors: ['The ontology validation target must be an object.'] };
  }
  const entityTypes = new Set(ontology.classes.map(namedItem));
  const applySchemaConstraint = (rule: JsonRecord, target: JsonRecord, label: string): void => {
    const schema = rule.schema ?? rule.json_schema;
    if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return;
    try {
      const validate = ajv.compile(schema as object);
      if (!validate(target)) errors.push(...(validate.errors || []).map((error) => `${label}${error.instancePath || '/'} ${error.message}`));
    } catch {
      errors.push(`${label} has an invalid extension-defined JSON Schema constraint.`);
    }
  };
  const hasSubjectProperty = (target: JsonRecord, property: string): boolean => {
    const properties = target.properties && typeof target.properties === 'object' && !Array.isArray(target.properties)
      ? target.properties as JsonRecord
      : {};
    return target[property] !== undefined || properties[property] !== undefined;
  };
  if (payload.entity) {
    if (!subject.name || typeof subject.name !== 'string') errors.push('Entity.name must be a string.');
    const entityType = String(subject.type || '');
    if (!entityTypes.has(entityType)) errors.push('Entity.type is not declared in the ontology.');
    const classDefinition = (ontology.classes as OntologyItem[])
      .find((item) => namedItem(item) === entityType && typeof item === 'object');
    if (classDefinition && typeof classDefinition === 'object') {
      for (const property of stringList(classDefinition.required_properties ?? classDefinition.required)) {
        if (!hasSubjectProperty(subject, property)) errors.push(`${entityType} requires property ${property}.`);
      }
      applySchemaConstraint(classDefinition, subject, entityType);
    }
    for (const propertyDefinition of ontology.properties as OntologyItem[]) {
      if (typeof propertyDefinition === 'string') continue;
      const domains = stringList(propertyDefinition.domain ?? propertyDefinition.entity_types ?? propertyDefinition.entity_type);
      if (!domains.includes(entityType)) continue;
      const propertyName = namedItem(propertyDefinition);
      if (propertyDefinition.required === true && !hasSubjectProperty(subject, propertyName)) {
        errors.push(`${entityType} requires property ${propertyName}.`);
      }
    }
    for (const constraint of ontology.constraints as OntologyItem[]) {
      if (typeof constraint === 'string' || constraint.relation_type || constraint.relationType) continue;
      const targetKind = String(constraint.target ?? constraint.subject ?? '').toLocaleLowerCase();
      const constrainedClass = String(constraint.entity_type ?? constraint.class ?? constraint.class_name ?? '');
      if (!(targetKind === 'entity' || constrainedClass === entityType)) continue;
      if (constrainedClass && constrainedClass !== entityType) continue;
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
    if (type === 'OWNED_BY') {
      if (sourceType && !['Project', 'Process', 'System', 'Task'].includes(sourceType)) errors.push('OWNED_BY source domain is invalid.');
      if (targetType && !['Person', 'Organization'].includes(targetType)) errors.push('OWNED_BY target range is invalid.');
    }
    const definition = relationDefinitions.find((item) => relationName(item) === type);
    const rules: JsonRecord[] = [];
    if (definition && typeof definition === 'object') rules.push(definition);
    for (const constraint of ontology.constraints as OntologyItem[]) {
      if (typeof constraint === 'object' && constraintRelation(constraint) === type) rules.push(constraint);
    }
    for (const rule of rules) {
      const { sources, targets } = constraintLists(rule);
      if (sourceType && sources.length && !sources.includes(sourceType)) errors.push(`${type} source domain must be one of ${sources.join(', ')}.`);
      if (targetType && targets.length && !targets.includes(targetType)) errors.push(`${type} target range must be one of ${targets.join(', ')}.`);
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
    if (!Array.isArray(statement.evidence_ids) || statement.evidence_ids.length === 0) errors.push('Statement requires at least one Evidence reference.');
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
  return { valid: errors.length === 0, errors };
}

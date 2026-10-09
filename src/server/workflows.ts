import fs from 'node:fs';
import { Ajv2020, type ErrorObject } from 'ajv/dist/2020.js';
import { appendAudit } from './audit.js';
import { createApproval, getApproval, markApprovalExecuted } from './approvals.js';
import { config } from './config.js';
import { getDb, transaction } from './db.js';
import { id as makeId, nowIso, sha256 } from './id.js';
import { recordStatement } from './knowledge.js';
import {
  issueCredential, redeemCredential, sanitizeExecutionOutput, sanitizeWorkflowArtifact,
} from './secrets.js';
import { WorkspaceGuard, WorkspaceGuardError } from './workspace.js';
import { assertTenantActive } from './tenant-access.js';
import { coreWorkflowDefinitionErrors, executeRegisteredStep, isCoreWorkflowStep, requireWorkflowTool } from './workflow-runtime.js';
import { assertCoreWorkflowCancellable, coreWorkflowStepResult, prepareCoreWorkflowRetry, startCoreWorkflowStep, stopCoreWorkflowTasks } from './workflow-core.js';
import type { Principal } from '../shared/types.js';
import { orderWorkflowSteps, resolveWorkflowValue, workflowBindingErrors } from './workflow-bindings.js';
import { assertWorkflowManageable, assertWorkflowReadable, createWorkflowSnapshot, isDurableWorkflow, isRemoteWorkflowStep, remoteWorkflowDefinitionErrors,
  prepareRemoteWorkflowRetry, remoteWorkflowIdentity, remoteWorkflowStepResult, startRemoteWorkflowStep, stopRemoteWorkflowTasks, workflowSnapshot } from './workflow-remote.js';
import { assertWorkflowDeadline, executeWorkflowControl, isWorkflowControl, workflowControlErrors, workflowStepGate } from './workflow-controls.js';
import { compileWorkflowSchema } from './workflow-schema.js';
import { assertWorkflowAuthor, assertWorkflowDefinitionReadable, workflowOwnerId, workflowPrincipal } from './workflow-access.js';
import { freezeWorkflowMap, WORKFLOW_MAP_LIMITS, workflowExecutionSteps, workflowInspectionSteps, workflowItemBinding, workflowMapCanStart, workflowMapChildren,
  workflowMapDescendant, workflowMapErrors, workflowStateSettled, workflowTemplateSteps } from './workflow-map.js';
import { WORKFLOW_CORE_RETRY_ERRORS, WorkflowCoreStepFailure, WorkflowRemoteStepFailure, workflowRetryDefinitionErrors, workflowRetryPolicy } from './workflow-retry.js';
import { workflowRoleDefinitionErrors, workflowRoleValues, resolveWorkflowRoles, stopWorkflowRoleApprovals } from './workflow-roles.js';
import { assertWorkflowFailureCurrent, recordWorkflowFailure, workflowFailureDefinitionErrors, workflowFailurePolicy } from './workflow-failures.js';

export type JsonRecord = Record<string, unknown>;

function stopWorkflowTasks(row: JsonRecord, reason: string, steps?: Set<string>): void {
  stopWorkflowRoleApprovals(row,reason,steps);
  stopRemoteWorkflowTasks(row, reason, steps);
  stopCoreWorkflowTasks(row, reason, steps);
}

export interface WorkflowContext {
  tenantId: string;
  principalId: string;
  correlationId: string;
  roles?: string[];
  principal?: Principal;
  /** Trusted entry-point policy; never copied from a request body. */
  remoteOnly?: boolean;
}

export interface WorkflowValidationResult {
  valid: boolean;
  errors: string[];
}

interface ToolRegistryEntry {
  name: string;
  risk_level: string;
  approval_mode?: string;
}

const stepTypes = ['tool', 'agent', 'approval', 'connector', 'condition', 'map', 'wait', 'manual'] as const;
const riskRank: Record<string, number> = { R0: 0, R1: 1, R2: 2, R3: 3, R4: 4, R5: 5 };

// This intentionally extends the DD-002 shape with the generic per-step fields
// required by the REST contract. Canonical DD-002 aliases are normalized on write.
export const workflowDefinitionSchema = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  type: 'object',
  required: ['version', 'title', 'steps'],
  properties: {
    workflow_id: { type: 'string', pattern: '^wf_[a-z0-9_]+$' },
    workflow_type: { enum: ['standard', 'deployment'] },
    runtime: { const: 'durable' },
    version: { type: 'string', pattern: '^\\d+\\.\\d+\\.\\d+$' },
    title: { type: 'string', minLength: 1 },
    description: { type: 'string' },
    risk: { enum: ['R1', 'R2', 'R3', 'R4', 'R5'] },
    inputs_schema: { type: 'object' },
    outputs_schema: { type: 'object' },
    roles: { type: 'object' },
    on_failure: { enum: ['fail','escalate'] },
    environment: { type: 'string', minLength: 1 },
    artifact_hash: { type: 'string', pattern: '^[a-fA-F0-9]{64}$' },
    rollback_plan: { type: ['object', 'string'] },
    steps: {
      type: 'array',
      minItems: 1,
      items: {
        type: 'object',
        required: ['id', 'type'],
        properties: {
          id: { type: 'string', pattern: '^[a-z][a-z0-9_]*$' },
          type: { enum: stepTypes },
          role: { type: 'string', minLength: 1 },
          inputs: { type: 'object' },
          outputs: {},
          conditions: { type: 'array' },
          compensation: { oneOf: [{ const: 'manual' }, { type: 'object' }, { type: 'null' }] },
          approval_policy: { type: ['object', 'string', 'null'] },
          depends_on: { type: 'array', items: { type: 'string' }, uniqueItems: true },
          when: { type: 'array' },
          checks: { type: 'array' },
          arguments: { type: 'object' },
          on_failure: { enum: ['fail','continue','escalate'] },
        },
        additionalProperties: true,
      },
    },
  },
  additionalProperties: true,
} as const;

const ajv = new Ajv2020({ strict: false, validateFormats: false, allErrors: true });
const validateSchema = ajv.compile(workflowDefinitionSchema);

let registry: ToolRegistryEntry[] = [];
try {
  registry = (JSON.parse(fs.readFileSync(config.toolCatalogPath, 'utf8')) as { tools?: ToolRegistryEntry[] }).tools || [];
} catch {
  // Definition validation remains available if a deployment omits the optional catalog.
}

export class WorkflowError extends Error {
  constructor(public readonly status: number, public readonly code: string, message: string) {
    super(message);
  }
}

function isRecord(value: unknown): value is JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function asRecord(value: unknown): JsonRecord {
  return isRecord(value) ? value : {};
}

function asArray(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  return value === undefined || value === null || value === '' ? [] : [value];
}

function uniqueStrings(values: unknown[]): string[] {
  return [...new Set(values.flatMap((value) => typeof value === 'string' && value.trim() ? [value] : []))];
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as JsonRecord;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

function registryTool(name: unknown): ToolRegistryEntry | undefined {
  return typeof name === 'string' ? registry.find((entry) => entry.name === name) : undefined;
}

function formatSchemaError(error: ErrorObject): string {
  return `${error.instancePath || '/'} ${error.message || 'is invalid'}`;
}

export function validateWorkflowDefinition(value: unknown): WorkflowValidationResult {
  const validShape = validateSchema(value);
  const errors = validShape ? [] : (validateSchema.errors || []).map(formatSchemaError);
  if (!isRecord(value) || !Array.isArray(value.steps)) return { valid: errors.length === 0, errors };

  const workflowType = String(value.workflow_type ?? value.type ?? 'standard').toLocaleLowerCase();
  if (!['standard', 'deployment'].includes(workflowType)) errors.push('/workflow_type must be standard or deployment');
  if (workflowType === 'deployment') {
    if (typeof value.environment !== 'string' || !value.environment.trim()) {
      errors.push('/environment is required for a deployment workflow');
    }
    if (typeof value.artifact_hash !== 'string' || !/^[a-f0-9]{64}$/i.test(value.artifact_hash)) {
      errors.push('/artifact_hash must be a SHA-256 hash for a deployment workflow');
    }
    if (!(typeof value.rollback_plan === 'string' && value.rollback_plan.trim()) && !isRecord(value.rollback_plan)) {
      errors.push('/rollback_plan is required for a deployment workflow');
    }
  }

  const ids = new Set<string>();
  const dependencies = new Map<string, string[]>();
  for (const [index, candidate] of value.steps.entries()) {
    if (!isRecord(candidate)) continue;
    const stepId = typeof candidate.id === 'string' ? candidate.id : '';
    if (stepId && ids.has(stepId)) errors.push(`/steps/${index}/id must be unique`);
    if (stepId) ids.add(stepId);
    dependencies.set(stepId, Array.isArray(candidate.depends_on)
      ? candidate.depends_on.filter((item): item is string => typeof item === 'string')
      : index > 0 && isRecord(value.steps[index - 1]) && typeof value.steps[index - 1].id === 'string'
        ? [String(value.steps[index - 1].id)] : []);
  }

  const allSteps = workflowTemplateSteps(value.steps.filter(isRecord));
  if (isRecord(value.roles) && Object.keys(value.roles).length && !isDurableWorkflow(value)) errors.push('/roles require the durable runtime');
  errors.push(...workflowMapErrors(value.steps.filter(isRecord)));
  errors.push(...workflowRetryDefinitionErrors(allSteps));
  errors.push(...workflowFailureDefinitionErrors(value, allSteps));
  for (const [index, candidate] of allSteps.entries()) {
    if (!validateSchema({ version: '1.0.0', title: 'Step', steps: [candidate] })) errors.push(...(validateSchema.errors || []).map(formatSchemaError));

    if (candidate.type === 'tool' && (typeof candidate.tool !== 'string' || !candidate.tool)) {
      errors.push(`/steps/${index}/tool is required for a tool step`);
    }
    if (candidate.type === 'connector' && (typeof candidate.connector !== 'string' || typeof candidate.action !== 'string')) {
      errors.push(`/steps/${index} connector and action are required for a connector step`);
    }
    if (candidate.type === 'approval' && candidate.policy == null && candidate.approval_policy == null) {
      errors.push(`/steps/${index}/approval_policy is required for an approval step`);
    }
    if (candidate.type === 'map' && (candidate.items == null || !isRecord(candidate.step))) {
      errors.push(`/steps/${index} items and step are required for a map step`);
    }
    if (candidate.type === 'wait' && !isRecord(candidate.until)) {
      errors.push(`/steps/${index}/until is required for a wait step`);
    }
    if (candidate.compensation !== undefined && candidate.compensation !== null) {
      if (typeof candidate.compensation === 'string' && candidate.compensation !== 'manual') {
        errors.push(`/steps/${index}/compensation string must be manual`);
      } else if (isRecord(candidate.compensation)
        && (typeof candidate.compensation.action !== 'string' || !candidate.compensation.action)) {
        errors.push(`/steps/${index}/compensation requires an action`);
      }
    }
  }

  for (const [stepId, refs] of dependencies) {
    for (const dependency of refs) {
      if (dependency === stepId) errors.push(`/steps/${stepId}/depends_on cannot reference itself`);
      else if (!ids.has(dependency)) errors.push(`/steps/${stepId}/depends_on references unknown step ${dependency}`);
    }
  }

  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (stepId: string): boolean => {
    if (visiting.has(stepId)) return true;
    if (visited.has(stepId)) return false;
    visiting.add(stepId);
    const cyclic = (dependencies.get(stepId) || []).some(visit);
    visiting.delete(stepId);
    visited.add(stepId);
    return cyclic;
  };
  if ([...ids].some(visit)) errors.push('/steps dependency graph must be acyclic');
  if (errors.length === 0) {
    const steps = value.steps.map((step, index) => normalizedStep(step as JsonRecord, index,
      index ? String((value.steps as JsonRecord[])[index - 1].id) : undefined));
    if (isDurableWorkflow({ ...value, steps })) {
      const templates = workflowTemplateSteps(steps);
      errors.push(...remoteWorkflowDefinitionErrors(templates), ...coreWorkflowDefinitionErrors(templates),
        ...workflowRoleDefinitionErrors(value,templates), ...workflowBindingErrors(steps,['requester',...Object.keys(asRecord(value.roles))]), ...workflowControlErrors(value, templates));
      for (const parent of templates.filter(step => step.type === 'map')) {
        const child = parent.step as JsonRecord;
        const sideEffect = child.type === 'connector' || child.file || child.artifact
          || child.type === 'tool' && !isRemoteWorkflowStep(child) && (riskRank[registryTool(child.tool)?.risk_level || 'R3'] >= 3);
        if (sideEffect && !isCoreWorkflowStep(child) && (typeof child.idempotency_key !== 'string' || !child.idempotency_key.includes('${item_index}'))) errors.push(`/steps/${String(parent.id)}/step requires an idempotency_key containing item_index`);
        if (sideEffect && child.compensation == null) errors.push(`/steps/${String(parent.id)}/step requires compensation or explicit manual recovery`);
      }
      for (const step of allSteps) {
        if (step.when !== undefined && step.conditions !== undefined && canonicalJson(step.when) !== canonicalJson(step.conditions)) {
          errors.push(`/steps/${String(step.id)} when and conditions must not conflict`);
        }
      }
      if (steps.length > 256) errors.push('/steps remote workflows support at most 256 steps');
      for (const key of ['inputs_schema', 'outputs_schema']) {
        try {
          const schema = asRecord(value[key]);
          if (schema.$async) throw new Error('asynchronous schemas are unsupported');
          compileWorkflowSchema(schema);
        } catch { errors.push(`/${key} must be a supported synchronous JSON Schema`); }
      }
    }
  }
  return { valid: errors.length === 0, errors };
}

function normalizedStep(candidate: JsonRecord, index: number, previousId?: string): JsonRecord {
  const type = String(candidate.type || 'manual');
  const explicitInputs = isRecord(candidate.inputs) ? candidate.inputs : isRecord(candidate.arguments) ? candidate.arguments : {};
  const outputs = candidate.outputs !== undefined ? candidate.outputs : !isRemoteWorkflowStep(candidate) && candidate.expected_outputs !== undefined ? candidate.expected_outputs : {};
  const conditions = Array.isArray(candidate.conditions) ? candidate.conditions
    : Array.isArray(candidate.when) ? candidate.when
      : type !== 'condition' && Array.isArray(candidate.checks) ? candidate.checks : [];
  const role = String(candidate.role || candidate.owner || candidate.assignee_role || candidate.profile
    || (type === 'approval' ? 'approver' : 'system'));
  const dependsOn = Array.isArray(candidate.depends_on)
    ? candidate.depends_on.filter((item): item is string => typeof item === 'string')
    : previousId ? [previousId] : [];
  const approvalPolicy = Object.prototype.hasOwnProperty.call(candidate, 'approval_policy')
    ? candidate.approval_policy : type === 'approval' ? candidate.policy ?? null : null;
  const rawCompensation = Object.prototype.hasOwnProperty.call(candidate, 'compensation') ? candidate.compensation : null;
  const compensation = isRecord(rawCompensation)
    ? { ...rawCompensation, arguments: isRecord(rawCompensation.arguments) ? rawCompensation.arguments : {} }
    : rawCompensation;
  const nested = isRecord(candidate.step) ? normalizedStep(candidate.step, 0) : candidate.step;
  return {
    ...candidate,
    id: String(candidate.id || `step_${index + 1}`),
    type,
    role,
    inputs: explicitInputs,
    outputs,
    conditions,
    compensation,
    approval_policy: approvalPolicy,
    depends_on: dependsOn,
    ...(nested === undefined ? {} : { step: nested }),
  };
}

export function normalizeWorkflowDefinition(value: JsonRecord, workflowId: string): JsonRecord {
  const rawSteps = Array.isArray(value.steps) ? value.steps.filter(isRecord) : [];
  const steps: JsonRecord[] = [];
  for (const [index, step] of rawSteps.entries()) {
    steps.push(normalizedStep(step, index, steps[index - 1] ? String(steps[index - 1].id) : undefined));
  }
  return {
    ...value,
    workflow_id: workflowId,
    workflow_type: String(value.workflow_type ?? value.type ?? 'standard').toLocaleLowerCase(),
    version: String(value.version),
    title: String(value.title),
    description: String(value.description || ''),
    risk: String(value.risk || 'R1'),
    inputs_schema: isRecord(value.inputs_schema) ? value.inputs_schema : { type: 'object' },
    steps: isDurableWorkflow({ ...value, steps }) ? orderWorkflowSteps(steps) : steps,
  };
}

function workflowResponse(row: JsonRecord): JsonRecord {
  const definition = normalizeWorkflowDefinition(JSON.parse(String(row.definition_json)) as JsonRecord, String(row.id));
  return { ...definition, id: row.id, workflow_id: row.id, status: row.status, created_at: row.created_at,
    created_by: row.created_by || null, revision: row.revision || sha256(String(row.definition_json)), updated_at: row.updated_at || row.created_at };
}

export function createWorkflowDefinition(context: WorkflowContext, input: JsonRecord, requestKey?: string): JsonRecord {
  return saveWorkflowDefinition(context, input, { requestKey });
}

export function updateWorkflowDefinition(context: WorkflowContext, workflowId: string, input: JsonRecord, revision: string, requestKey?: string): JsonRecord {
  return saveWorkflowDefinition(context, { ...input, workflow_id: workflowId }, { workflowId, revision, requestKey });
}

function saveWorkflowDefinition(context: WorkflowContext, input: JsonRecord, options: { workflowId?: string; revision?: string; requestKey?: string }): JsonRecord {
  const author = assertWorkflowAuthor(context), ownerId = workflowOwnerId(author);
  if (author.agent && !options.requestKey) throw new WorkflowError(400, 'WORKFLOW_REQUEST_KEY_REQUIRED', 'Agent의 정의 저장에는 Idempotency-Key 또는 request_key가 필요합니다.');
  const validation = validateWorkflowDefinition(input);
  if (!validation.valid) {
    throw new WorkflowError(400, 'WORKFLOW_DEFINITION_INVALID', validation.errors.join('; '));
  }
  const requestHash = sha256(canonicalJson({ input, workflowId: options.workflowId || null, revision: options.revision || null }));
  if (options.requestKey && !/^[\w.:-]{8,128}$/u.test(options.requestKey)) throw new WorkflowError(400, 'WORKFLOW_REQUEST_KEY_INVALID', '요청 키는 8~128자로 지정하세요.');
  return transaction((db) => {
  if (options.requestKey) {
    const previous = db.prepare('SELECT * FROM workflow_versions WHERE tenant_id=? AND COALESCE(actor_id,created_by)=? AND request_key=?')
      .get(context.tenantId, context.principalId, options.requestKey) as JsonRecord | undefined;
    if (previous) {
      assertWorkflowDefinitionReadable(context, previous);
      if (previous.request_hash !== requestHash) throw new WorkflowError(409, 'IDEMPOTENCY_CONFLICT', '같은 요청 키의 내용이 달라졌습니다.');
      const current = db.prepare('SELECT * FROM workflows WHERE tenant_id=? AND id=?').get(context.tenantId,String(previous.workflow_id)) as JsonRecord | undefined;
      if (!current) throw new WorkflowError(404,'WORKFLOW_NOT_FOUND','Workflow를 찾을 수 없습니다.');
      assertWorkflowDefinitionReadable(context,current);
      return workflowResponse({ ...previous, id: previous.workflow_id, status: 'published', created_at: current.created_at, updated_at: previous.created_at });
    }
  }
  const requestedId = options.workflowId || (typeof input.workflow_id === 'string' && input.workflow_id
    ? input.workflow_id : typeof input.id === 'string' && input.id ? input.id : makeId('wf'));
  if (!/^wf_[a-z0-9_]+$/.test(requestedId)) {
    throw new WorkflowError(400, 'WORKFLOW_DEFINITION_INVALID', '/workflow_id must match ^wf_[a-z0-9_]+$');
  }
  const definition = normalizeWorkflowDefinition(input, requestedId);
  for (const key of ['id','created_by','revision','updated_at','created_at','status']) delete definition[key];
  assertWorkflowDefinitionReadable(context, { definition_json: JSON.stringify(definition), created_by: ownerId });
  if (isDurableWorkflow(definition) && Object.keys(asRecord(definition.roles)).length) resolveWorkflowRoles(context.tenantId,ownerId,definition);
  const createdAt = nowIso();
  const revision = sha256(canonicalJson(definition));
  const existing = db.prepare('SELECT * FROM workflows WHERE tenant_id=? AND id=?').get(context.tenantId, requestedId) as JsonRecord | undefined;
  if (options.workflowId) {
    if (!existing) throw new WorkflowError(404, 'WORKFLOW_NOT_FOUND', 'Workflow를 찾을 수 없습니다.');
    assertWorkflowAuthor(context, existing);
    if (!options.revision || options.revision !== existing.revision) throw new WorkflowError(409, 'WORKFLOW_REVISION_CONFLICT', '다른 수정이 저장되었습니다. 현재 버전을 다시 확인하세요.');
    const before = String(existing.version).split('.').map(BigInt), after = String(definition.version).split('.').map(BigInt);
    const different = after.findIndex((part, index) => part !== before[index]);
    if (different < 0 || after[different] < before[different]) throw new WorkflowError(409, 'WORKFLOW_VERSION_CONFLICT', '이전보다 높은 버전으로 저장하세요.');
    db.prepare(`INSERT OR IGNORE INTO workflow_versions (tenant_id,workflow_id,version,revision,definition_json,created_by,created_at)
      VALUES (?,?,?,?,?,?,?)`).run(context.tenantId, requestedId, String(existing.version), String(existing.revision), String(existing.definition_json), ownerId, String(existing.updated_at || existing.created_at));
    db.prepare('UPDATE workflows SET version=?,title=?,description=?,risk=?,definition_json=?,revision=?,updated_at=? WHERE tenant_id=? AND id=?')
      .run(String(definition.version),String(definition.title),String(definition.description),String(definition.risk),JSON.stringify(definition),revision,createdAt,context.tenantId,requestedId);
  } else {
  try {
    getDb().prepare(`INSERT INTO workflows
      (id, tenant_id, version, title, description, risk, definition_json, status, created_at, created_by, revision, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'published', ?, ?, ?, ?)`)
      .run(requestedId, context.tenantId, String(definition.version), String(definition.title), String(definition.description),
        String(definition.risk), JSON.stringify(definition), createdAt, ownerId, revision, createdAt);
  } catch (error) {
    if (String(error).includes('UNIQUE constraint failed')) {
      throw new WorkflowError(409, 'WORKFLOW_ALREADY_EXISTS', 'A workflow with this id already exists.');
    }
    throw error;
  }
  }
  db.prepare(`INSERT INTO workflow_versions (tenant_id,workflow_id,version,revision,definition_json,created_by,actor_id,created_at,request_key,request_hash)
    VALUES (?,?,?,?,?,?,?,?,?,?)`).run(context.tenantId, requestedId, String(definition.version), revision, JSON.stringify(definition), ownerId, context.principalId, createdAt, options.requestKey || null, requestHash);
  appendAudit({
    tenantId: context.tenantId, principalId: context.principalId, action: options.workflowId ? 'workflow.update' : 'workflow.create', resourceType: 'workflow',
    resourceId: requestedId, correlationId: context.correlationId,
    details: { version: definition.version, stepCount: Array.isArray(definition.steps) ? definition.steps.length : 0 },
  });
  return getWorkflowDefinition(context.tenantId, requestedId, context)!;
  });
}

export function getWorkflowDefinition(tenantId: string, workflowId: string, context?: WorkflowContext): JsonRecord | null {
  const row = getDb().prepare('SELECT * FROM workflows WHERE tenant_id = ? AND id = ?').get(tenantId, workflowId) as JsonRecord | undefined;
  if (row && context) assertWorkflowDefinitionReadable(context, row);
  return row ? workflowResponse(row) : null;
}

function requiredWorkflow(tenantId: string, workflowId: string, context?: WorkflowContext): JsonRecord {
  const workflow = getWorkflowDefinition(tenantId, workflowId, context);
  if (!workflow) throw new WorkflowError(404, 'WORKFLOW_NOT_FOUND', 'Workflow not found.');
  return workflow;
}

function runWorkflow(row: JsonRecord): JsonRecord {
  const snapshot = workflowSnapshot(row);
  const definition = snapshot.definition || requiredWorkflow(String(row.tenant_id), String(row.workflow_id));
  return { ...definition, steps: workflowExecutionSteps(definition, parseJsonArray(row.step_state_json).filter(isRecord)) };
}

function isDeploymentWorkflow(workflow: JsonRecord): boolean {
  return String(workflow.workflow_type ?? workflow.type ?? 'standard').toLocaleLowerCase() === 'deployment';
}

function requireExecutionChannel(workflow: JsonRecord, channel: 'workflow' | 'deployment'): void {
  if (isDeploymentWorkflow(workflow) && channel !== 'deployment') {
    throw new WorkflowError(409, 'DEPLOYMENT_CHANNEL_REQUIRED',
      'Deployment workflows can only be executed through POST /api/v1/deployments.');
  }
  if (!isDeploymentWorkflow(workflow) && channel === 'deployment') {
    throw new WorkflowError(400, 'DEPLOYMENT_WORKFLOW_REQUIRED', 'The selected workflow is not typed as a deployment workflow.');
  }
}

function stepTargets(step: JsonRecord): string[] {
  const inputs = asRecord(step.inputs);
  const argumentsValue = asRecord(step.arguments);
  const targets = asArray(step.targets ?? step.target ?? inputs.targets ?? inputs.target ?? inputs.target_id
    ?? argumentsValue.targets ?? argumentsValue.target ?? argumentsValue.target_id ?? argumentsValue.entity_id);
  if (!targets.length && step.type === 'tool' && step.tool) targets.push(step.tool);
  if (!targets.length && step.type === 'connector') targets.push(`${String(step.connector)}.${String(step.action)}`);
  return uniqueStrings(targets.map((target) => typeof target === 'string' ? target : JSON.stringify(target)));
}

function stepChanges(step: JsonRecord): string[] {
  const outputs = step.outputs;
  const changes = asArray(step.changes ?? step.change ?? step.objective ?? step.action ?? step.title);
  if (!changes.length && Array.isArray(outputs)) changes.push(...outputs);
  if (!changes.length && isRecord(outputs)) changes.push(...Object.keys(outputs));
  if (!changes.length) changes.push(`${String(step.type)} step ${String(step.id)}`);
  return uniqueStrings(changes.map((change) => typeof change === 'string' ? change : JSON.stringify(change)));
}

function stepRisk(step: JsonRecord, workflowRisk: string): string {
  return registryTool(step.tool)?.risk_level || (typeof step.risk === 'string' ? step.risk : workflowRisk);
}

function stepRisks(step: JsonRecord, workflowRisk: string): string[] {
  return uniqueStrings([...asArray(step.risks), stepRisk(step, workflowRisk)]);
}

export function createWorkflowPlan(context: WorkflowContext, workflowId: string, inputs: JsonRecord = {}): JsonRecord {
  const workflow = requiredWorkflow(context.tenantId, workflowId, context);
  const workflowRisk = String(workflow.risk || 'R1');
  const steps = workflowInspectionSteps(workflow.steps as JsonRecord[]).map((step) => {
    const targets = stepTargets(step);
    const changes = stepChanges(step);
    return {
      step_id: step.id,
      ...(step.per_item ? { per_item: true, map_parent_id: step.map_parent_id } : {}),
      targets,
      target: targets.length === 1 ? targets[0] : targets,
      changes,
      change: changes.length === 1 ? changes[0] : changes,
      owner: step.role,
      dependencies: step.depends_on,
      risks: stepRisks(step, workflowRisk),
      ...(step.retry ? { retry: workflowRetryPolicy(step) } : {}),
    };
  });
  const owners = uniqueStrings(steps.map((step) => step.owner));
  const planId = makeId('wfp');
  const timestamp = nowIso();
  const plan: JsonRecord = {
    id: planId,
    plan_id: planId,
    workflow_id: workflowId,
    workflow_version: workflow.version,
    status: 'planned',
    inputs,
    targets: uniqueStrings(steps.flatMap((step) => step.targets)),
    changes: uniqueStrings(steps.flatMap((step) => step.changes)),
    owner: owners.length === 1 ? owners[0] : owners,
    owners,
    dependencies: steps.map((step) => ({ step_id: step.step_id, depends_on: step.dependencies })),
    risks: uniqueStrings(steps.flatMap((step) => step.risks)),
    steps,
    created_at: timestamp,
  };
  getDb().prepare(`INSERT INTO workflow_plans
    (id, tenant_id, workflow_id, workflow_version, inputs_json, plan_json, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(planId, context.tenantId, workflowId, String(workflow.version), JSON.stringify(inputs), JSON.stringify(plan), timestamp, timestamp);
  appendAudit({
    tenantId: context.tenantId, principalId: context.principalId, action: 'workflow.plan', resourceType: 'workflow_plan',
    resourceId: planId, correlationId: context.correlationId, details: { workflowId, version: workflow.version, stepCount: steps.length },
  });
  return plan;
}

export function simulateWorkflow(context: WorkflowContext, workflowId: string, inputs: JsonRecord = {}): JsonRecord {
  const workflow = requiredWorkflow(context.tenantId, workflowId, context);
  const principal = isDurableWorkflow(workflow) ? workflowPrincipal(context) : null;
  const resolvedRoles = principal ? resolveWorkflowRoles(context.tenantId,principal.agent?.ownerId || principal.principalId,workflow) : {};
  const workflowRisk = String(workflow.risk || 'R1');
  const containsMap = (workflow.steps as JsonRecord[]).some(step => step.type === 'map');
  const steps = workflowInspectionSteps(workflow.steps as JsonRecord[]).map((step) => {
    const core = isCoreWorkflowStep(step) ? requireWorkflowTool(workflowPrincipal(context), String(step.tool)) : null;
    const tool = registryTool(step.tool);
    const riskLevel = core?.risk_level || stepRisk(step, workflowRisk);
    const externalCalls: JsonRecord[] = [];
    if (step.type === 'tool') externalCalls.push({ kind: 'tool', name: step.tool, executed: false });
    if (step.type === 'connector') externalCalls.push({ kind: 'connector', name: `${String(step.connector)}.${String(step.action)}`, executed: false });
    if (step.type === 'agent' && isRemoteWorkflowStep(step)) externalCalls.push({ kind: 'agent', name: String(step.profile || step.agent), executed: false });
    const explicitPolicy = step.approval_policy;
    const approvalRequired = isRemoteWorkflowStep(step)
      ? explicitPolicy != null || (step.type === 'tool' ? asRecord(step.inputs).mode : step.mode) !== 'analysis'
      : core ? core.replay_policy !== 'verified' && (riskRank[riskLevel] || 0) >= 3
      : explicitPolicy != null || step.type === 'approval'
        || tool?.approval_mode === 'required' || tool?.approval_mode === 'policy' || (riskRank[riskLevel] || 0) >= 3;
    const requiredApprovals = approvalRequired ? [{
      policy: explicitPolicy ?? step.policy ?? (tool ? `tool-risk-${riskLevel}` : 'workflow-policy'),
      risk_level: riskLevel,
      reason: step.type === 'approval' ? 'approval step' : tool ? 'tool registry policy' : 'workflow policy',
    }] : [];
    const estimatedCost = externalCalls.length ? Number((((riskRank[riskLevel] || 0) + 1) * (step.type === 'connector' ? 0.05 : 0.01)).toFixed(2)) : 0;
    return {
      step_id: step.id,
      ...(step.per_item ? { per_item: true, map_parent_id: step.map_parent_id } : {}),
      impact: { targets: stepTargets(step), changes: stepChanges(step), risk_level: riskLevel },
      external_calls: externalCalls,
      max_attempts: isRemoteWorkflowStep(step) ? workflowRetryPolicy(step).max_attempts : 1,
      required_approvals: requiredApprovals,
      risk_level: riskLevel,
      estimated_cost: estimatedCost,
      estimated_cost_currency: 'USD',
      expected_outcome: step.expected_outcome ?? step.outputs,
    };
  });
  const simulationId = makeId('wfs');
  const report: JsonRecord = {
    id: simulationId,
    simulation_id: simulationId,
    workflow_id: workflowId,
    workflow_version: workflow.version,
    dry_run: true,
    resolved_roles: resolvedRoles,
    inputs,
    steps,
    summary: {
      step_count: steps.length,
      contains_map: containsMap,
      external_call_count: containsMap ? null : steps.reduce((count, step) => count + step.external_calls.length, 0),
      max_external_call_count: containsMap ? null : steps.reduce((count, step) => count + step.external_calls.length * step.max_attempts, 0),
      required_approval_count: containsMap ? null : steps.reduce((count, step) => count + step.required_approvals.length, 0),
      estimated_cost: containsMap ? null : Number(steps.reduce((cost, step) => cost + step.estimated_cost, 0).toFixed(2)),
      ...((containsMap || steps.some(step => step.max_attempts > 1)) ? { note: [
        ...(containsMap ? ['반복 내부의 호출·승인은 항목 하나에 대한 예상입니다. 전체 횟수와 비용은 실행 중 목록이 확정된 뒤 결정됩니다.'] : []),
        ...(steps.some(step => step.max_attempts > 1) ? ['호출 수와 모의 비용은 첫 시도 기준입니다. 재시도 시 추가 호출을 사용하며 단계별 최대 시도 수를 함께 확인하세요.'] : []),
      ].join(' ') } : {}),
    },
    created_at: nowIso(),
  };
  appendAudit({
    tenantId: context.tenantId, principalId: context.principalId, action: 'workflow.simulate', resourceType: 'workflow',
    resourceId: workflowId, correlationId: context.correlationId, details: { simulationId, dryRun: true, stepCount: steps.length },
  });
  return report;
}


function parseJsonRecord(value: unknown): JsonRecord {
  try { return asRecord(JSON.parse(String(value))); } catch { return {}; }
}

function parseJsonArray(value: unknown): unknown[] {
  try { const parsed = JSON.parse(String(value)); return Array.isArray(parsed) ? parsed : []; } catch { return []; }
}

interface WorkspaceMutation {
  target: string;
  content: string;
  allowedPaths: string[];
  egressAllowlist: string[];
  outboundUrls: string[];
}

interface FilePreview {
  id: string;
  preview_id: string;
  run_id: string;
  step_id: string;
  approval_id: string | null;
  target: string;
  before_content_hash: string;
  after_content_hash: string;
  unified_diff: string;
  created_at: string;
}

function contentString(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Buffer.isBuffer(value)) return value.toString('utf8');
  return JSON.stringify(value ?? '', null, 2);
}

function stepConfiguration(step: JsonRecord, inputs: JsonRecord): JsonRecord {
  const stepId = String(step.id);
  const perStep = asRecord(asRecord(inputs.steps)[stepId] ?? inputs[stepId]);
  return {
    ...asRecord(step.inputs),
    ...asRecord(step.arguments),
    ...asRecord(step.file),
    ...asRecord(step.artifact),
    ...perStep,
  };
}

function redeemStepCredentials(context: WorkflowContext, step: JsonRecord, inputs: JsonRecord): void {
  const configuration = stepConfiguration(step, inputs);
  const refs = uniqueStrings([
    ...asArray(configuration.credential_refs ?? configuration.secret_refs),
    configuration.credential_ref,
    configuration.secret_ref,
    step.credential_ref,
    step.secret_ref,
  ]);
  if (!refs.length) return;
  const configuredTtl = Number(configuration.credential_ttl_seconds ?? step.credential_ttl_seconds ?? 60);
  const ttlSeconds = Number.isSafeInteger(configuredTtl) && configuredTtl > 0 ? configuredTtl : 60;
  for (const ref of refs) {
    const token = issueCredential(context.tenantId, ref, ttlSeconds);
    const serverSideValue = redeemCredential(token);
    if (!serverSideValue) throw new WorkflowError(500, 'CREDENTIAL_EXPIRED', 'The issued credential could not be redeemed.');
    appendAudit({
      tenantId: context.tenantId,
      principalId: context.principalId,
      action: 'secret.credential.redeem',
      resourceType: 'secret_reference',
      resourceId: ref,
      correlationId: context.correlationId,
      details: { stepId: step.id, ttlSeconds, oneTime: true },
    });
  }
}

function stepOutboundUrls(step: JsonRecord, inputs: JsonRecord): string[] {
  const configuration = stepConfiguration(step, inputs);
  return uniqueStrings([
    ...asArray(configuration.urls),
    ...asArray(configuration.destinations),
    configuration.url,
    configuration.outbound_url,
    configuration.endpoint,
    configuration.destination,
  ]);
}

function stepEgressAllowlist(step: JsonRecord, inputs: JsonRecord): string[] {
  const configuration = stepConfiguration(step, inputs);
  const workspace = asRecord(inputs.workspace);
  const executionPolicy = asRecord(step.execution_policy ?? workspace.execution_policy ?? inputs.execution_policy);
  return uniqueStrings([
    ...asArray(configuration.egress_allowlist),
    ...asArray(step.egress_allowlist),
    ...asArray(executionPolicy.egress_allowlist ?? executionPolicy.allowed_destinations),
    ...asArray(workspace.egress_allowlist),
    ...asArray(inputs.egress_allowlist),
  ]);
}

function isWorkspaceWriteStep(step: JsonRecord): boolean {
  const tool = String(step.tool || '').toLocaleLowerCase();
  const connector = String(step.connector || '').toLocaleLowerCase();
  const action = String(step.action || '').toLocaleLowerCase();
  return isRecord(step.file) || isRecord(step.artifact)
    || ['workspace.apply_patch', 'workspace.write_file', 'filesystem.write_file', 'file.write', 'artifact.write'].includes(tool)
    || (connector === 'filesystem' && ['write', 'write_file', 'apply_patch'].includes(action));
}

function workspaceMutation(step: JsonRecord, inputs: JsonRecord): WorkspaceMutation | null {
  if (!isWorkspaceWriteStep(step)) return null;
  const configuration = stepConfiguration(step, inputs);
  const workspace = asRecord(inputs.workspace);
  const boundaries = asRecord(step.boundaries ?? configuration.boundaries ?? workspace.boundaries);
  const targetValue = configuration.path ?? configuration.target_path ?? configuration.file_path ?? step.path;
  if (typeof targetValue !== 'string' || !targetValue.trim()) {
    throw new WorkflowError(400, 'WORKSPACE_TARGET_REQUIRED', `Workspace write step ${String(step.id)} requires a path.`);
  }
  const contentValue = configuration.content ?? configuration.after_content ?? configuration.patch ?? step.content;
  if (contentValue === undefined) {
    throw new WorkflowError(400, 'WORKSPACE_CONTENT_REQUIRED', `Workspace write step ${String(step.id)} requires content or patch.`);
  }
  const target = targetValue.replaceAll('\\', '/');
  const allowedPaths = uniqueStrings([
    ...asArray(configuration.allowed_paths),
    ...asArray(boundaries.allowed_paths),
    ...asArray(workspace.allowed_paths),
    ...asArray(inputs.allowed_paths),
  ]);
  return {
    target,
    content: contentString(contentValue),
    allowedPaths: allowedPaths.length ? allowedPaths : [target],
    egressAllowlist: stepEgressAllowlist(step, inputs),
    outboundUrls: stepOutboundUrls(step, inputs),
  };
}

function diffLines(content: string): string[] {
  if (!content) return [];
  const lines = content.replaceAll('\r\n', '\n').split('\n');
  if (lines.at(-1) === '') lines.pop();
  return lines;
}

export function unifiedDiff(target: string, before: string, after: string): string {
  if (before === after) return `--- a/${target}\n+++ b/${target}\n`;
  const beforeLines = diffLines(before);
  const afterLines = diffLines(after);
  const hunk = `@@ -${beforeLines.length ? 1 : 0},${beforeLines.length} +${afterLines.length ? 1 : 0},${afterLines.length} @@`;
  return [
    `--- a/${target}`,
    `+++ b/${target}`,
    hunk,
    ...beforeLines.map((line) => `-${line}`),
    ...afterLines.map((line) => `+${line}`),
    '',
  ].join('\n');
}

function workspaceGuard(context: WorkflowContext, runId: string, mutation: Pick<WorkspaceMutation, 'allowedPaths' | 'egressAllowlist'>): WorkspaceGuard {
  return new WorkspaceGuard({
    executionId: runId,
    tenantId: context.tenantId,
    principalId: context.principalId,
    correlationId: context.correlationId,
    allowedPaths: mutation.allowedPaths,
    egressAllowlist: mutation.egressAllowlist,
  });
}

function createFilePreview(
  context: WorkflowContext,
  runId: string,
  stepId: string,
  mutation: WorkspaceMutation,
  guard: WorkspaceGuard,
): FilePreview {
  const resolved = guard.resolvePath(mutation.target);
  const before = fs.existsSync(resolved) ? guard.readFile(mutation.target) : '';
  const previewId = makeId('prv');
  const createdAt = nowIso();
  const preview: FilePreview = {
    id: previewId,
    preview_id: previewId,
    run_id: runId,
    step_id: stepId,
    approval_id: null,
    target: mutation.target,
    before_content_hash: sha256(before),
    after_content_hash: sha256(mutation.content),
    unified_diff: unifiedDiff(mutation.target, before, mutation.content),
    created_at: createdAt,
  };
  getDb().prepare(`INSERT INTO previews
    (id, tenant_id, run_id, step_id, approval_id, target, before_hash, after_hash, diff_text, created_at)
    VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)`)
    .run(previewId, context.tenantId, runId, stepId, mutation.target, preview.before_content_hash,
      preview.after_content_hash, preview.unified_diff, createdAt);
  appendAudit({
    tenantId: context.tenantId,
    principalId: context.principalId,
    action: 'workflow.preview.create',
    resourceType: 'preview',
    resourceId: previewId,
    correlationId: context.correlationId,
    details: { runId, stepId, target: mutation.target, beforeHash: preview.before_content_hash, afterHash: preview.after_content_hash },
  });
  return preview;
}

function previewApproval(
  context: WorkflowContext,
  workflow: JsonRecord,
  runId: string,
  step: JsonRecord,
  preview: FilePreview,
): string {
  const approval = createApproval({
    tenantId: context.tenantId,
    requestedBy: context.principalId,
    requestType: 'manual',
    riskLevel: stepRisk(step, String(workflow.risk || 'R3')),
    summary: `Apply workspace change ${preview.target} for workflow step ${String(step.id)}`,
    action: {
      toolName: 'workspace.apply_patch',
      toolVersion: '1.0.0',
      argumentsHash: preview.after_content_hash,
      target: { run_id: runId, step_id: step.id, path: preview.target, before_hash: preview.before_content_hash, after_hash: preview.after_content_hash },
      sessionId: null,
      workflow_id: workflow.id,
      run_id: runId,
      step_id: step.id,
      preview_id: preview.id,
    },
    diff: preview.unified_diff,
    preview: { ...preview, diff: preview.unified_diff },
    correlationId: context.correlationId,
  });
  getDb().prepare('UPDATE previews SET approval_id = ? WHERE tenant_id = ? AND id = ?')
    .run(approval.id, context.tenantId, preview.id);
  return approval.id;
}

function previewRows(tenantId: string, runId: string): JsonRecord[] {
  return (getDb().prepare('SELECT * FROM previews WHERE tenant_id = ? AND run_id = ? ORDER BY created_at')
    .all(tenantId, runId) as JsonRecord[]).map((row) => ({
    id: row.id,
    preview_id: row.id,
    run_id: row.run_id,
    step_id: row.step_id,
    approval_id: row.approval_id,
    target: row.target,
    before_content_hash: row.before_hash,
    after_content_hash: row.after_hash,
    unified_diff: row.diff_text,
    created_at: row.created_at,
  }));
}

function artifactRows(tenantId: string, runId: string): JsonRecord[] {
  return getDb().prepare('SELECT * FROM workflow_artifacts WHERE tenant_id = ? AND run_id = ? ORDER BY created_at')
    .all(tenantId, runId) as JsonRecord[];
}

function candidateRows(tenantId: string, runId: string): JsonRecord[] {
  return (getDb().prepare(`SELECT id, subject_id, predicate, object_text, knowledge_type, knowledge_status,
      confidence, evidence_ids_json, source_run_id, artifact_ids_json, security_label, created_at
    FROM statements WHERE tenant_id = ? AND source_run_id = ? ORDER BY created_at`)
    .all(tenantId, runId) as JsonRecord[]).map((row) => ({
    ...row,
    evidence_ids: parseJsonArray(row.evidence_ids_json),
    artifact_ids: parseJsonArray(row.artifact_ids_json),
  }));
}

function runResponse(row: JsonRecord): JsonRecord {
  const stepState = parseJsonArray(row.step_state_json);
  for (const state of stepState.filter(isRecord)) if (Array.isArray(state.map_items)) {
    const children = workflowMapChildren({ id: state.step_id }, stepState.filter(isRecord));
    state.map_progress = { total: children.length, completed: children.filter(child => child.status === 'completed').length,
      skipped: children.filter(child => child.status === 'skipped').length, failed: children.filter(child => child.status === 'failed').length,
      active: children.filter(child => !['pending','completed','skipped','failed','cancelled','compensated'].includes(String(child.status))).length };
  }
  const pendingStep = stepState.find((step) => isRecord(step) && step.status === 'approval_required') as JsonRecord | undefined;
  return {
    id: row.id,
    run_id: row.id,
    workflow_id: row.workflow_id,
    workflow_version: row.workflow_version,
    workflow_title: workflowSnapshot(row).definition?.title || row.workflow_id,
    definition: workflowSnapshot(row).definition || null,
    resolved_roles: workflowSnapshot(row).resolved_roles || {},
    runtime_steps: workflowSnapshot(row).definition ? workflowExecutionSteps(workflowSnapshot(row).definition, stepState.filter(isRecord))
      .map(step => ({ id: step.id, type: step.type, title: step.title, depends_on: step.depends_on, join: step.join, then: step.then, else: step.else, retry: step.retry,
        on_failure: workflowFailurePolicy(workflowSnapshot(row).definition, step),
        ...(workflowItemBinding(step) ? { parent_id: workflowItemBinding(step)!.parent_id, item_index: workflowItemBinding(step)!.item_index } : {}) })) : [],
    owner_id: workflowSnapshot(row).principal_id || null,
    requested_by: workflowSnapshot(row).requester_id || workflowSnapshot(row).principal_id || null,
    connection_id: workflowSnapshot(row).connection_id || null,
    plan_id: row.plan_id,
    status: row.status,
    inputs: parseJsonRecord(row.inputs_json),
    step_state: stepState,
    outputs: parseJsonRecord(row.outputs_json),
    verification: parseJsonRecord(row.verification_json),
    recovery: parseJsonRecord(row.recovery_json),
    escalation_approval_id: row.escalation_approval_id || null,
    manual_escalation: Boolean(row.escalation_approval_id),
    artifact_hash: row.artifact_hash || null,
    evidence_references: parseJsonArray(row.evidence_refs_json),
    current_step_id: row.current_step_id,
    error: row.error,
    created_at: row.created_at,
    updated_at: row.updated_at,
    started_at: row.started_at,
    verified_at: row.verified_at,
    completed_at: row.completed_at,
    workspace_id: row.id,
    pending_approval: pendingStep ? {
      approval_id: pendingStep.approval_id,
      preview_id: pendingStep.preview_id,
      step_id: pendingStep.step_id,
    } : null,
    pending_agent: stepState.find((step) => isRecord(step) && step.status === 'waiting_agent') || null,
    pending_tools: stepState.filter((step) => isRecord(step) && step.status === 'waiting_tool'),
    pending_retries: stepState.filter((step) => isRecord(step) && step.status === 'waiting_retry'),
    pending_failures: stepState.filter((step) => isRecord(step) && step.status === 'waiting_resolution'),
    pending_inputs: stepState.filter((step) => isRecord(step) && step.status === 'waiting_input'),
    pending_waits: stepState.filter((step) => isRecord(step) && step.status === 'waiting_event'),
    previews: previewRows(String(row.tenant_id), String(row.id)),
    artifacts: artifactRows(String(row.tenant_id), String(row.id)),
    knowledge_candidates: candidateRows(String(row.tenant_id), String(row.id)),
  };
}

export function getWorkflowRun(tenantId: string, runId: string, context?: WorkflowContext): JsonRecord | null {
  const row = getDb().prepare('SELECT * FROM workflow_runs WHERE tenant_id = ? AND id = ?').get(tenantId, runId) as JsonRecord | undefined;
  if (row && context) assertWorkflowReadable(context, row);
  return row ? runResponse(row) : null;
}

export function cancelWorkflowRun(context: WorkflowContext, runId: string): JsonRecord {
  return transaction((db) => {
    const row = db.prepare('SELECT * FROM workflow_runs WHERE tenant_id=? AND id=?').get(context.tenantId, runId) as JsonRecord | undefined;
    if (!row || !workflowSnapshot(row).principal_id || !workflowSnapshot(row).managed_remote) throw new WorkflowError(404, 'WORKFLOW_RUN_NOT_FOUND', '취소할 실행을 찾을 수 없습니다.');
    assertWorkflowManageable(context, row);
    if (!['planned','running','verifying'].includes(String(row.status))) return runResponse(row);
    const states = (JSON.parse(String(row.step_state_json)) as JsonRecord[]).map(state => ['completed','skipped','failed','compensated'].includes(String(state.status))
      ? state : { ...state, status: 'cancelled', completed_at: nowIso() });
    assertCoreWorkflowCancellable(row);
    stopWorkflowTasks(row, '사용자가 Workflow를 취소했습니다.');
    db.prepare("UPDATE workflow_runs SET status='cancelled',step_state_json=?,current_step_id=NULL,updated_at=?,completed_at=? WHERE tenant_id=? AND id=?")
      .run(JSON.stringify(states),nowIso(),nowIso(),context.tenantId,runId);
    appendAudit({ tenantId: context.tenantId, principalId: context.principalId, correlationId: context.correlationId,
      action: 'workflow.cancel', resourceType: 'workflow_run', resourceId: runId, details: { external_actions_reverted: false } });
    return getWorkflowRun(context.tenantId, runId, context)!;
  });
}

function recordWorkflowSnapshot(
  context: WorkflowContext,
  runId: string,
  stepId: string,
  target: string,
  existed: boolean,
  content: string,
): void {
  getDb().prepare(`INSERT OR IGNORE INTO workflow_snapshots
    (id, tenant_id, run_id, step_id, workspace_path, existed, content, content_hash, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(makeId('snp'), context.tenantId, runId, stepId, target, existed ? 1 : 0,
      existed ? Buffer.from(content, 'utf8') : null, sha256(content), nowIso());
}

function completeWorkspaceMutation(
  context: WorkflowContext,
  runId: string,
  step: JsonRecord,
  mutation: WorkspaceMutation,
  previewId: string,
  approvalId: string,
  suppliedOutput: unknown,
): JsonRecord {
  const guard = workspaceGuard(context, runId, mutation);
  for (const url of mutation.outboundUrls) guard.checkEgress(url);
  const preview = getDb().prepare(`SELECT target, before_hash, after_hash, approval_id FROM previews
    WHERE tenant_id = ? AND run_id = ? AND id = ? AND step_id = ?`)
    .get(context.tenantId, runId, previewId, String(step.id)) as JsonRecord | undefined;
  const resolved = guard.resolvePath(mutation.target);
  const existedBefore = fs.existsSync(resolved);
  const currentContent = existedBefore ? guard.readFile(mutation.target) : '';
  const bindingValid = preview
    && preview.approval_id === approvalId
    && preview.target === mutation.target
    && preview.before_hash === sha256(currentContent)
    && preview.after_hash === sha256(mutation.content);
  if (!bindingValid) {
    appendAudit({
      tenantId: context.tenantId,
      principalId: context.principalId,
      action: 'workflow.approval.denied',
      resourceType: 'workflow_run',
      resourceId: runId,
      decision: 'deny',
      correlationId: context.correlationId,
      details: { code: 'APPROVAL_BINDING_MISMATCH', approvalId, previewId, stepId: step.id },
    });
    throw new WorkflowError(409, 'APPROVAL_BINDING_MISMATCH', 'The workspace changed after its approved preview was created.');
  }
  if (step.snapshot === true) {
    recordWorkflowSnapshot(context, runId, String(step.id), mutation.target, existedBefore, currentContent);
  }
  guard.writeFile(mutation.target, mutation.content);
  const artifactId = makeId('art');
  const createdAt = nowIso();
  const contentHash = sha256(mutation.content);
  getDb().prepare(`INSERT INTO workflow_artifacts
    (id, tenant_id, run_id, step_id, preview_id, workspace_path, content_hash, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(artifactId, context.tenantId, runId, String(step.id), previewId, mutation.target, contentHash, createdAt);
  markApprovalExecuted(context.tenantId, approvalId, context.principalId, context.correlationId);
  appendAudit({
    tenantId: context.tenantId,
    principalId: context.principalId,
    action: 'workflow.artifact.write',
    resourceType: 'workflow_artifact',
    resourceId: artifactId,
    correlationId: context.correlationId,
    details: { runId, stepId: step.id, previewId, approvalId, target: mutation.target, contentHash },
  });
  const base = isRecord(suppliedOutput) ? suppliedOutput : suppliedOutput === undefined ? {} : { result: suppliedOutput };
  return {
    ...base,
    status: 'completed',
    artifact_id: artifactId,
    written: true,
    path: mutation.target,
    content_hash: contentHash,
    preview_id: previewId,
    approval_id: approvalId,
  };
}

function restoreWorkflowSnapshots(
  context: WorkflowContext,
  runId: string,
  stepId?: string,
): JsonRecord[] {
  const rows = (stepId
    ? getDb().prepare(`SELECT id, step_id, workspace_path, existed, content, content_hash FROM workflow_snapshots
        WHERE tenant_id = ? AND run_id = ? AND step_id = ? ORDER BY created_at DESC`).all(context.tenantId, runId, stepId)
    : getDb().prepare(`SELECT id, step_id, workspace_path, existed, content, content_hash FROM workflow_snapshots
        WHERE tenant_id = ? AND run_id = ? ORDER BY created_at DESC`).all(context.tenantId, runId)) as JsonRecord[];
  const restored: JsonRecord[] = [];
  for (const row of rows) {
    const target = String(row.workspace_path);
    const guard = workspaceGuard(context, runId, { allowedPaths: [target], egressAllowlist: [] });
    const resolved = guard.resolvePath(target);
    if (Number(row.existed) === 1) {
      const content = row.content instanceof Uint8Array ? Buffer.from(row.content) : Buffer.from(String(row.content ?? ''), 'utf8');
      guard.writeFile(target, content);
    } else if (fs.existsSync(resolved)) {
      fs.rmSync(resolved, { force: true });
    }
    const snapshotStepId = String(row.step_id);
    const result = { snapshot_id: row.id, step_id: snapshotStepId, path: target, restored: true, existed: Number(row.existed) === 1 };
    restored.push(result);
    appendAudit({
      tenantId: context.tenantId,
      principalId: context.principalId,
      action: 'workflow.snapshot.restore',
      resourceType: 'workflow_snapshot',
      resourceId: String(row.id),
      correlationId: context.correlationId,
      details: { runId, stepId: snapshotStepId, path: target, contentHash: row.content_hash, existed: result.existed },
    });
  }
  return restored;
}

function executeStepCompensation(
  context: WorkflowContext,
  runId: string,
  step: JsonRecord,
  inputs: JsonRecord,
  outputs?: JsonRecord,
): JsonRecord | null {
  if (step.compensation == null) return null;
  if (typeof step.compensation === 'string') {
    throw new Error(step.compensation === 'manual'
      ? `Compensation for ${String(step.id)} requires manual escalation.`
      : `Compensation for ${String(step.id)} is invalid.`);
  }
  if (!isRecord(step.compensation)) throw new Error(`Compensation for ${String(step.id)} is invalid.`);
  const compensation = outputs ? resolveWorkflowValue(step.compensation, inputs, outputs, runId, false, workflowItemBinding(step)) as JsonRecord : step.compensation;
  if (compensation.fail === true || compensation.unresolvable === true || compensation.status === 'failed') {
    throw new Error(String(compensation.error || `Compensation for ${String(step.id)} failed.`));
  }
  const compensationStep = normalizedStep({
    ...compensation,
    id: `${String(step.id)}_compensation`,
    type: compensation.type ?? (compensation.tool ? 'tool' : compensation.connector ? 'connector' : 'manual'),
  }, 0);
  const mutation = workspaceMutation(compensationStep, inputs);
  if (mutation) {
    const guard = workspaceGuard(context, runId, mutation);
    for (const url of mutation.outboundUrls) guard.checkEgress(url);
    guard.writeFile(mutation.target, mutation.content);
  }
  const output = mutation ? { status: 'completed', target: mutation.target } : executeRegisteredStep(context, compensationStep, inputs);
  appendAudit({
    tenantId: context.tenantId,
    principalId: context.principalId,
    action: 'workflow.compensation.execute',
    resourceType: 'workflow_run',
    resourceId: runId,
    correlationId: context.correlationId,
    details: { stepId: step.id, compensationType: compensationStep.type, tool: compensationStep.tool ?? null },
  });
  return { step_id: step.id, compensation_step_id: compensationStep.id, status: 'completed', output };
}

function recoverWorkflowExecution(
  context: WorkflowContext,
  runId: string,
  workflow: JsonRecord,
  inputs: JsonRecord,
  stepState: JsonRecord[],
  outputs: JsonRecord,
  error: unknown,
): JsonRecord {
  const failedAt = nowIso();
  const message = sanitizeExecutionOutput(context.tenantId, error instanceof Error ? error.message : String(error));
  const failedRow = getDb().prepare('SELECT * FROM workflow_runs WHERE tenant_id=? AND id=?').get(context.tenantId, runId) as JsonRecord;
  if (workflowSnapshot(failedRow).managed_remote) stopWorkflowTasks(failedRow, message);
  let recoveredStates = stepState.map((state) => ['running', 'waiting_map', 'waiting_retry', 'waiting_resolution', 'waiting_agent', 'waiting_tool', 'waiting_input', 'waiting_event', 'approval_required'].includes(String(state.status)) ? { ...state, status: 'failed', error: message } : state);
  const steps = workflow.steps as JsonRecord[];
  const recoveryOutputs: JsonRecord = { ...outputs };
  const recoveryStates = stepState.map(state => ({ ...state }));
  for (const step of [...steps].reverse()) {
    const state = recoveryStates.find(candidate => candidate.step_id === step.id);
    if (step.type === 'map' && state?.map_items) state.output = workflowMapChildren(step, recoveryStates).map(child => child.output ?? { status: child.status });
    if (state?.output !== undefined) recoveryOutputs[String(step.id)] = state.output;
  }
  const completedIndices = recoveredStates.flatMap((state, index) => state.status === 'completed' ? [index] : [])
    .sort((left, right) => Number(recoveredStates[right].completed_order ?? right) - Number(recoveredStates[left].completed_order ?? left));
  const compensations: JsonRecord[] = [];
  const snapshots: JsonRecord[] = [];
  const recoveryErrors: JsonRecord[] = [];
  let unresolved = false;
  let recoveryAttempted = 0;

  try {
    assertTenantActive(context.tenantId);
    snapshots.push(...restoreWorkflowSnapshots(context, runId));
    recoveryAttempted += snapshots.length;
    const restoredStepIds = new Set(snapshots.map((snapshot) => String(snapshot.step_id)));
    recoveredStates = recoveredStates.map((state) => restoredStepIds.has(String(state.step_id))
      ? { ...state, status: 'compensated', compensated_at: nowIso(), recovery: 'snapshot' }
      : state);
  } catch (snapshotError) {
    unresolved = true;
    recoveryErrors.push({
      step_id: null,
      error: snapshotError instanceof Error ? snapshotError.message : String(snapshotError),
      recovery: 'snapshot',
    });
  }
  const restoredStepIds = new Set(snapshots.map((snapshot) => String(snapshot.step_id)));

  for (const state of recoveredStates) if (state.status === 'failed' && state.local_effect_started === true && !restoredStepIds.has(String(state.step_id))) {
    unresolved = true;
    recoveryErrors.push({ step_id: state.step_id, error: '실패한 항목의 로컬 변경 결과를 확인할 수 없습니다. 완료된 다른 항목의 보상과 별도로 확인해야 합니다.' });
  }

  for (const index of completedIndices) {
    const step = steps[index];
    if (restoredStepIds.has(String(step.id))) continue;
    try {
      if (step.compensation == null) {
        if (step.snapshot === true || ['tool', 'connector'].includes(String(step.type)) || isRemoteWorkflowStep(step) && step.mode === 'external_action') {
          unresolved = true;
          recoveryErrors.push({ step_id: step.id, error: 'A side-effecting step has no usable compensation or snapshot.' });
        }
        continue;
      }
      recoveryAttempted += 1;
      const compensation = executeStepCompensation(context, runId, step, inputs, workflowSnapshot(failedRow).managed_remote ? recoveryOutputs : undefined);
      if (!compensation) {
        unresolved = true;
        recoveryErrors.push({ step_id: step.id, error: 'The configured compensation did not complete.' });
        continue;
      }
      compensations.push(compensation);
      recoveredStates = recoveredStates.map((state, stateIndex) => stateIndex === index
        ? { ...state, status: 'compensated', compensated_at: nowIso(), recovery: 'compensation' }
        : state);
    } catch (recoveryError) {
      unresolved = true;
      recoveryErrors.push({
        step_id: step.id,
        error: recoveryError instanceof Error ? recoveryError.message : String(recoveryError),
      });
    }
  }
  if (recoveryAttempted === 0) {
    unresolved = true;
    recoveryErrors.push({ step_id: null, error: 'No automatic recovery action was available for the failed run.' });
  }

  let escalationApprovalId: string | null = null;
  if (unresolved) {
    const escalation = createApproval({
      tenantId: context.tenantId,
      requestedBy: context.principalId,
      requestType: 'manual',
      riskLevel: 'R5',
      summary: `Manual recovery required for workflow run ${runId}`,
      action: {
        kind: 'workflow_failure_escalation',
        manual_escalation: true,
        workflow_id: workflow.id,
        run_id: runId,
        failed_step_id: recoveredStates.find((state) => state.status === 'failed')?.step_id ?? null,
      },
      diff: { completed_steps: completedIndices.map((index) => steps[index]?.id), recovery_errors: recoveryErrors },
      preview: { error: message, outputs },
      correlationId: context.correlationId,
    });
    escalationApprovalId = escalation.id;
  }
  const status = unresolved ? 'failed' : 'compensated';
  const recovery = sanitizeExecutionOutput(context.tenantId, {
    status: unresolved ? 'manual_escalation' : 'compensated',
    manual_escalation: unresolved,
    compensations,
    snapshots,
    errors: recoveryErrors,
    escalation_approval_id: escalationApprovalId,
    recovered_at: nowIso(),
  });
  getDb().prepare(`UPDATE workflow_runs SET status = ?, step_state_json = ?, outputs_json = ?, error = ?,
      recovery_json = ?, escalation_approval_id = ?, current_step_id = NULL, completed_at = ?, updated_at = ?
    WHERE id = ? AND tenant_id = ?`)
    .run(status, JSON.stringify(recoveredStates), JSON.stringify(outputs), message, JSON.stringify(recovery),
      escalationApprovalId, status === 'compensated' ? failedAt : null, failedAt, runId, context.tenantId);
  appendAudit({
    tenantId: context.tenantId,
    principalId: context.principalId,
    action: 'workflow.execute',
    resourceType: 'workflow_run',
    resourceId: runId,
    decision: 'error',
    correlationId: context.correlationId,
    details: {
      workflowId: workflow.id,
      status,
      recoveryStatus: recovery.status,
      escalationApprovalId,
      code: error instanceof WorkspaceGuardError ? error.code : 'WORKFLOW_EXECUTION_FAILED',
    },
  });
  return getWorkflowRun(context.tenantId, runId) as JsonRecord;
}

/** Only explicit, effect-free item failures may be accepted by a map threshold. */
function recordMapItemFailure(context: WorkflowContext, row: JsonRecord, step: JsonRecord, states: JsonRecord[], error: unknown): boolean {
  if (!workflowItemBinding(step)) return false;
  const code = error instanceof Error && 'code' in error ? String(error.code) : error instanceof Error ? error.message.split(':')[0] : '';
  const safe = ['WORKFLOW_MAP_ITEMS_INVALID', 'WORKFLOW_MAP_LIMIT_EXCEEDED', 'WORKFLOW_MAP_THRESHOLD_EXCEEDED', 'WORKFLOW_APPROVAL_STOPPED'].includes(code)
    || code === 'WORKFLOW_STEP_TIMEOUT' && (isWorkflowControl(step) || step.type === 'map')
    || error instanceof WorkflowRemoteStepFailure && error.safeAnalysisFailure && isRemoteWorkflowStep(step)
      && (step.type === 'tool' ? asRecord(step.inputs).mode : step.mode) === 'analysis';
  if (!safe) return false;
  const message = sanitizeExecutionOutput(context.tenantId, error instanceof Error ? error.message : String(error));
  const affected = new Set(states.filter(state => state.step_id === step.id || workflowMapDescendant(state.step_id, step.id)).map(state => String(state.step_id)));
  if (states.some(state => affected.has(String(state.step_id)) && state.mode === 'external_action' && ['waiting_agent','running'].includes(String(state.status)))) return false;
  stopWorkflowTasks({ ...row, step_state_json: JSON.stringify(states) }, message, affected);
  for (const state of states) {
    if (state.step_id === step.id) Object.assign(state, { status: 'failed', error: message, error_code: code, completed_at: nowIso(), output: { status: 'failed', error: message, code } });
    else if (affected.has(String(state.step_id)) && !['completed', 'skipped', 'failed', 'cancelled'].includes(String(state.status))) Object.assign(state, { status: 'cancelled', error: message });
  }
  getDb().prepare('UPDATE workflow_runs SET step_state_json=?,updated_at=? WHERE tenant_id=? AND id=?')
    .run(JSON.stringify(states), nowIso(), context.tenantId, String(row.id));
  appendAudit({ ...context, action: 'workflow.map.item_failed', resourceType: 'workflow_run', resourceId: String(row.id),
    details: { step_id: step.id, parent_id: workflowItemBinding(step)!.parent_id, item_index: workflowItemBinding(step)!.item_index, code } });
  return true;
}

function recordAttemptFailure(context: WorkflowContext, row: JsonRecord, step: JsonRecord, states: JsonRecord[], outputs: JsonRecord, error: unknown): boolean {
  const state = states.find(candidate => candidate.step_id === step.id);
  const core = error instanceof WorkflowCoreStepFailure && isCoreWorkflowStep(step) && state?.status === 'waiting_tool';
  const remote = error instanceof WorkflowRemoteStepFailure && isRemoteWorkflowStep(step) && state?.status === 'waiting_agent';
  if ((!core && !remote) || !(error instanceof WorkflowCoreStepFailure || error instanceof WorkflowRemoteStepFailure) || !state || state.task_id !== error.taskId) return false;
  const policy = workflowRetryPolicy(step), attempt = Number(state.attempt ?? 1), failedAt = nowIso();
  const safe = error instanceof WorkflowCoreStepFailure ? error.retrySafe && (WORKFLOW_CORE_RETRY_ERRORS as readonly string[]).includes(error.failureCode)
    : state.mode === 'analysis' && error.safeAnalysisFailure;
  const retry = safe && attempt < policy.max_attempts && policy.retryable_errors.includes(error.failureCode);
  const retryAt = new Date(Date.now() + policy.backoff_seconds * 1000).toISOString();
  const history = [...asArray(state.attempt_history), { attempt, task_id: state.task_id, status: 'failed', failure_code: error.failureCode,
    started_at: state.attempt_started_at || state.started_at, completed_at: failedAt, ...(retry ? { retry_at: retryAt } : {}) }];
  const next = { ...state, attempt_history: history, failure_code: error.failureCode,
    ...(retry ? { status: 'waiting_retry', next_attempt: attempt + 1, retry_at: retryAt,
      output: { status: 'waiting_retry', task_id: state.task_id, attempt, next_attempt: attempt + 1, retry_at: retryAt, failure_code: error.failureCode } } : {}) };
  const nextOutputs = retry && !workflowItemBinding(step) ? { ...outputs, [String(step.id)]: next.output } : outputs;
  transaction((db) => {
    db.prepare('UPDATE workflow_runs SET step_state_json=?,outputs_json=?,updated_at=? WHERE tenant_id=? AND id=?')
      .run(JSON.stringify(states.map(saved => saved.step_id === step.id ? next : saved)), JSON.stringify(nextOutputs), failedAt, context.tenantId, String(row.id));
    appendAudit({ ...context, action: `workflow.${core ? 'tool' : 'remote'}.${retry ? 'retry_scheduled' : 'attempt_failed'}`, resourceType: 'workflow_run', resourceId: String(row.id),
      details: { step_id: step.id, task_id: state.task_id, attempt, failure_code: error.failureCode, ...(retry ? { retry_at: retryAt, next_attempt: attempt + 1 } : {}) } });
  });
  Object.assign(state, next); Object.assign(outputs, nextOutputs);
  return retry;
}

function executeWorkflowSteps(
  context: WorkflowContext,
  workflow: JsonRecord,
  runId: string,
  inputs: JsonRecord,
  suppliedOutputs: JsonRecord,
  evidenceReferences: unknown[],
  initialStepState: JsonRecord[],
  initialOutputs: JsonRecord,
  startIndex: number,
  approved?: { stepId: string; approvalId: string; previewId: string; mutation: WorkspaceMutation },
): JsonRecord {
  assertTenantActive(context.tenantId);
  const steps = workflow.steps as JsonRecord[];
  let stepState = initialStepState;
  const outputs = initialOutputs;
  const runRow = getDb().prepare('SELECT * FROM workflow_runs WHERE tenant_id=? AND id=?').get(context.tenantId, runId) as JsonRecord;
  const managedRemote = workflowSnapshot(runRow).managed_remote === true;
  if (managedRemote) {
    const identity = remoteWorkflowIdentity(context, runRow);
    context = { ...context, principalId: identity.principal.principalId, principal: identity.principal };
    assertWorkflowDeadline(runRow);
    for (const state of stepState) if (state.failure_id && (state.status === 'waiting_resolution' || state.failure_tolerated === true)) assertWorkflowFailureCurrent(context, runRow, state);
  }
  const saveProgress = () => getDb().prepare('UPDATE workflow_runs SET step_state_json=?,outputs_json=?,updated_at=? WHERE tenant_id=? AND id=?')
    .run(JSON.stringify(stepState), JSON.stringify(outputs), nowIso(), context.tenantId, runId);
  const completeStep = (index: number, step: JsonRecord, result: unknown) => {
    const stepId = String(step.id), output = sanitizeExecutionOutput(context.tenantId, result);
    const outputRecord = isRecord(output) ? output : {};
    if (step.fail === true || step.should_fail === true || step.simulate_failure === true
      || outputRecord.status === 'failed' || outputRecord.fail === true) {
      throw new WorkflowError(500, 'WORKFLOW_STEP_FAILED', String(outputRecord.error || step.error || `Workflow step ${stepId} failed.`));
    }
    if (!workflowItemBinding(step)) outputs[stepId] = output;
    const completedAt = nowIso();
    stepState = stepState.map((state, stateIndex) => stateIndex === index ? {
      ...state, step_id: stepId, status: 'completed', started_at: state.started_at || completedAt, completed_at: completedAt,
      completed_order: Math.max(0, ...stepState.map((item) => Number(item.completed_order || 0))) + 1,
      output, evidence_references: evidenceReferences,
      ...(isRemoteWorkflowStep(step) || isCoreWorkflowStep(step) ? { attempt_history: [...asArray(state.attempt_history), { attempt: Number(state.attempt ?? 1), task_id: state.task_id,
        status: 'completed', started_at: state.attempt_started_at || state.started_at, completed_at: completedAt }] } : {}),
    } : state);
    saveProgress();
  };
  try {
    for (let index = startIndex; index < steps.length; index += 1) {
      if (stepState[index]?.status === 'waiting_resolution') continue;
      if (['completed', 'skipped', 'failed', 'cancelled'].includes(String(stepState[index]?.status))) continue;
      let step = steps[index];
      const stepId = String(step.id);
      const rewindParent = () => { const binding = workflowItemBinding(step); if (binding) index = steps.findIndex(candidate => candidate.id === binding.parent_id) - 1; };
      try {
      if (managedRemote) {
        if (!workflowMapCanStart(step, steps, stepState)) continue;
        if (stepState[index]?.status === 'approval_required' && !stepState[index]?.pending_role && approved?.stepId !== stepId) continue;
        const gate = workflowStepGate(step, steps, stepState, inputs, outputs, runId,workflowRoleValues(workflowSnapshot(runRow)));
        if (gate === 'waiting') continue;
        if (gate !== 'ready') {
          const output = { status: 'skipped', reason: gate };
          if (!workflowItemBinding(step)) outputs[stepId] = output;
          stepState[index] = { ...stepState[index], status: 'skipped', skipped_at: nowIso(), output };
          saveProgress();
          appendAudit({ ...context, action: 'workflow.step.skip', resourceType: 'workflow_run', resourceId: runId, details: { step_id: stepId, reason: gate } });
          rewindParent();
          continue;
        }
      }
      let remoteOutput: JsonRecord | null = null;
      if (managedRemote && stepState[index]?.status === 'waiting_retry') {
        if (isCoreWorkflowStep(step)) prepareCoreWorkflowRetry(context, runRow, step, stepState[index]);
        else prepareRemoteWorkflowRetry(context, runRow, step, stepState[index]);
        if (Date.now() < Date.parse(String(stepState[index].retry_at))) continue;
      }
      if (managedRemote && stepState[index]?.status === 'waiting_agent') {
        remoteOutput = remoteWorkflowStepResult(context, runRow, stepState[index]);
        if (!remoteOutput) continue;
      } else if (managedRemote && stepState[index]?.status === 'waiting_tool') {
        remoteOutput = coreWorkflowStepResult(context, runRow, step, stepState[index]);
        if (!remoteOutput) {
          const saved = getDb().prepare('SELECT step_state_json,outputs_json FROM workflow_runs WHERE id=?').get(runId) as JsonRecord;
          stepState = parseJsonArray(saved.step_state_json).filter(isRecord); Object.assign(outputs, parseJsonRecord(saved.outputs_json));
          continue;
        }
      } else if (managedRemote && (isRemoteWorkflowStep(step) || isCoreWorkflowStep(step))
        && stepState.filter((state) => ['waiting_agent','waiting_tool'].includes(String(state.status))).length >= Number(workflow.max_concurrency ?? 1)) {
        continue;
      }
      const stepStartedAt = nowIso();
      stepState = stepState.map((state, stateIndex) => stateIndex === index
        ? { ...state, step_id: stepId, status: 'running', started_at: state.started_at || stepStartedAt }
        : state);
      getDb().prepare('UPDATE workflow_runs SET current_step_id = ?, step_state_json = ?, updated_at = ? WHERE id = ? AND tenant_id = ?')
        .run(stepId, JSON.stringify(stepState), stepStartedAt, runId, context.tenantId);

      if (managedRemote && step.type === 'map') {
        let state = stepState[index];
        const seconds = step.timeout_seconds ?? asRecord(workflow.timeouts).default_step_seconds;
        if (seconds && Date.now() >= Date.parse(String(state.started_at)) + Number(seconds) * 1000) throw new WorkflowError(409, 'WORKFLOW_STEP_TIMEOUT', `반복 단계 ${stepId}의 실행 기한이 지났습니다.`);
        if (!Array.isArray(state.map_items)) {
          const candidateStates = stepState.map(saved => saved.step_id === stepId ? { ...saved, map_items: freezeWorkflowMap(step, inputs, outputs, runId,workflowRoleValues(workflowSnapshot(runRow))) } : saved);
          const expanded = workflowExecutionSteps(workflowSnapshot(runRow).definition, candidateStates);
          const nextStates = expanded.map(candidate => candidateStates.find(saved => saved.step_id === candidate.id) || { step_id: candidate.id, status: 'pending' });
          if (JSON.stringify(nextStates.map(saved => saved.map_items)).length > WORKFLOW_MAP_LIMITS.bytes) throw new Error('WORKFLOW_MAP_LIMIT_EXCEEDED');
          steps.splice(0, steps.length, ...expanded); stepState = nextStates; state = stepState[index];
        }
        const children = workflowMapChildren(step, stepState), failures = children.filter(child => child.status === 'failed');
        state.status = 'waiting_map';
        state.map_progress = { total: children.length, completed: children.filter(child => child.status === 'completed').length,
          skipped: children.filter(child => child.status === 'skipped').length, failed: failures.length,
          active: children.filter(child => !['pending','completed','skipped','failed','cancelled'].includes(String(child.status))).length };
        saveProgress();
        const unhandledFailures = failures.filter(child => !child.failure_id);
        if (unhandledFailures.length > Number(step.failure_threshold ?? 0)) throw new WorkflowError(409, 'WORKFLOW_MAP_THRESHOLD_EXCEEDED', `반복 단계 ${stepId}: 실패 ${unhandledFailures.length}건이 허용 범위를 넘었습니다.`);
        if (children.some(child => !['completed','skipped','failed'].includes(String(child.status)))) continue;
        for (const child of failures) for (const saved of stepState) {
          if ((saved.step_id === child.step_id || workflowMapDescendant(saved.step_id, child.step_id)) && ['failed','cancelled'].includes(String(saved.status))) saved.failure_tolerated = true;
        }
        completeStep(index, step, children.map(child => child.output));
        rewindParent(); continue;
      }
      if (managedRemote && isWorkflowControl(step)) {
        // Signal consumption and its step result commit together. The transaction
        // must end before any later executor performs an external side effect.
        transaction(() => {
          const current = getDb().prepare('SELECT * FROM workflow_runs WHERE tenant_id=? AND id=?').get(context.tenantId, runId) as JsonRecord;
          const control = executeWorkflowControl(context, current, step, stepState[index], inputs, outputs);
          if (control.waiting) {
            const output = { status: control.waiting.status };
            if (!workflowItemBinding(step)) outputs[stepId] = output;
            stepState[index] = { ...control.waiting, output };
            saveProgress();
          } else {
            completeStep(index, step, control.output);
          }
        });
        if (stepState[index].status === 'completed') rewindParent();
        continue;
      } else if (managedRemote) {
        const binding = workflowItemBinding(step), compensation = step.compensation;
        step = { ...resolveWorkflowValue({ ...step, _map: undefined, compensation: undefined, conditions: [], when: [], checks: [] }, inputs, outputs, runId, false, binding,workflowRoleValues(workflowSnapshot(runRow))) as JsonRecord,
          compensation, ...(binding ? { _map: binding } : {}) };
        if (binding && !isRemoteWorkflowStep(step) && step.idempotency_key !== undefined) {
          if (typeof step.idempotency_key !== 'string' || !step.idempotency_key || step.idempotency_key.length > 512
            || stepState.some(state => state.step_id !== stepId && state.idempotency_key === step.idempotency_key)) {
            throw new WorkflowError(409, 'WORKFLOW_IDEMPOTENCY_CONFLICT', '항목별 외부 작업 키가 비어 있거나 중복됩니다. 서로 다른 키로 정의하세요.');
          }
          stepState[index].idempotency_key = step.idempotency_key; saveProgress();
        }
      }
      if (isRemoteWorkflowStep(step) && !remoteOutput) {
        startRemoteWorkflowStep(context, runRow, step, stepState, outputs);
        const saved = getDb().prepare('SELECT step_state_json,outputs_json FROM workflow_runs WHERE id=?').get(runId) as JsonRecord;
        stepState = parseJsonArray(saved.step_state_json).filter(isRecord); Object.assign(outputs, parseJsonRecord(saved.outputs_json));
        continue;
      }
      if (isCoreWorkflowStep(step)) {
        if (remoteOutput) { completeStep(index, step, remoteOutput); rewindParent(); }
        else {
          startCoreWorkflowStep(context, runRow, step);
          const saved = getDb().prepare('SELECT step_state_json,outputs_json FROM workflow_runs WHERE id=?').get(runId) as JsonRecord;
          stepState = parseJsonArray(saved.step_state_json).filter(isRecord); Object.assign(outputs, parseJsonRecord(saved.outputs_json));
        }
        continue;
      }
      if (!isRemoteWorkflowStep(step)) redeemStepCredentials(context, step, inputs);

      const requestedMutation = approved?.stepId === stepId ? approved.mutation : workspaceMutation(step, inputs);
      const mutation = requestedMutation ? {
        ...requestedMutation,
        content: sanitizeWorkflowArtifact(context.tenantId, requestedMutation.content),
      } : null;
      let output: unknown;
      if (remoteOutput) {
        output = remoteOutput;
      } else if (mutation && approved?.stepId === stepId) {
        output = completeWorkspaceMutation(
          context, runId, step, mutation, approved.previewId, approved.approvalId,
          { status: 'completed' },
        );
        approved = undefined;
      } else if (mutation) {
        const guard = workspaceGuard(context, runId, mutation);
        for (const url of mutation.outboundUrls) guard.checkEgress(url);
        const preview = createFilePreview(context, runId, stepId, mutation, guard);
        const approvalId = previewApproval(context, workflow, runId, step, preview);
        const pendingOutput = {
          status: 'approval_required',
          approval_id: approvalId,
          preview_id: preview.id,
          target: preview.target,
          before_content_hash: preview.before_content_hash,
          after_content_hash: preview.after_content_hash,
          diff: preview.unified_diff,
        };
        if (!workflowItemBinding(step)) outputs[stepId] = pendingOutput;
        stepState = stepState.map((state, stateIndex) => stateIndex === index ? {
          step_id: stepId,
          status: 'approval_required',
          started_at: state.started_at || stepStartedAt,
          approval_id: approvalId,
          preview_id: preview.id,
          pending_mutation: mutation,
          output: pendingOutput,
        } : state);
        const waitingAt = nowIso();
        getDb().prepare(`UPDATE workflow_runs SET status = 'running', current_step_id = ?, step_state_json = ?, outputs_json = ?,
          updated_at = ? WHERE id = ? AND tenant_id = ?`)
          .run(stepId, JSON.stringify(stepState), JSON.stringify(outputs), waitingAt, runId, context.tenantId);
        appendAudit({
          tenantId: context.tenantId,
          principalId: context.principalId,
          action: 'workflow.execute',
          resourceType: 'workflow_run',
          resourceId: runId,
          correlationId: context.correlationId,
          details: { workflowId: workflow.id, status: 'approval_required', stepId, approvalId, previewId: preview.id },
        });
        if (managedRemote) continue;
        return getWorkflowRun(context.tenantId, runId) as JsonRecord;
      } else {
        const outboundUrls = stepOutboundUrls(step, inputs);
        if (outboundUrls.length) {
          const guard = workspaceGuard(context, runId, { allowedPaths: [], egressAllowlist: stepEgressAllowlist(step, inputs) });
          for (const url of outboundUrls) guard.checkEgress(url);
        }
        if (workflowItemBinding(step) && (step.type === 'connector' || step.type === 'tool' && riskRank[registryTool(step.tool)?.risk_level || 'R3'] >= 3)) {
          stepState[index].local_effect_started = true; saveProgress();
        }
        output = executeRegisteredStep(context, step, inputs);
      }

      completeStep(index, step, output);
      rewindParent();
      } catch (error) {
        if (managedRemote && recordAttemptFailure(context, runRow, step, stepState, outputs, error)) continue;
        if (managedRemote && recordWorkflowFailure(context, runRow, step, stepState, outputs, error)) { rewindParent(); continue; }
        if (!recordMapItemFailure(context, runRow, step, stepState, error)) throw error;
        rewindParent();
      }
    }
    if (managedRemote && stepState.some((state) => !workflowStateSettled(state))) {
      getDb().prepare('UPDATE workflow_runs SET current_step_id=? WHERE id=?')
        .run(String(stepState.find((state) => !workflowStateSettled(state))?.step_id), runId);
      return getWorkflowRun(context.tenantId, runId) as JsonRecord;
    }
    const verifyingAt = nowIso();
    const currentRow = getDb().prepare('SELECT verification_json FROM workflow_runs WHERE tenant_id = ? AND id = ?')
      .get(context.tenantId, runId) as JsonRecord;
    const previousVerification = parseJsonRecord(currentRow.verification_json);
    const verification = { ...previousVerification, state_history: ['planned', 'running', 'verifying'] };
    getDb().prepare(`UPDATE workflow_runs SET status = 'verifying', current_step_id = NULL, step_state_json = ?, outputs_json = ?,
      verification_json = ?, updated_at = ? WHERE id = ? AND tenant_id = ?`)
      .run(JSON.stringify(stepState), JSON.stringify(outputs), JSON.stringify(verification), verifyingAt, runId, context.tenantId);
    appendAudit({
      tenantId: context.tenantId,
      principalId: context.principalId,
      action: 'workflow.execute',
      resourceType: 'workflow_run',
      resourceId: runId,
      correlationId: context.correlationId,
      details: { workflowId: workflow.id, status: 'verifying', stepCount: steps.length },
    });
    return managedRemote ? verifyWorkflowRun(context, runId) : getWorkflowRun(context.tenantId, runId) as JsonRecord;
  } catch (error) {
    const persisted = getDb().prepare('SELECT step_state_json,outputs_json FROM workflow_runs WHERE id=?').get(runId) as JsonRecord;
    return recoverWorkflowExecution(context, runId, workflow, inputs,
      parseJsonArray(persisted.step_state_json).filter(isRecord), parseJsonRecord(persisted.outputs_json), error);
  }
}

function startWorkflowRunForChannel(
  context: WorkflowContext,
  workflowId: string,
  input: JsonRecord,
  channel: 'workflow' | 'deployment',
): JsonRecord {
  const workflow = requiredWorkflow(context.tenantId, workflowId, context);
  requireExecutionChannel(workflow, channel);
  let requestedRunId = typeof input.run_id === 'string' && input.run_id ? input.run_id : '';
  if (!requestedRunId && typeof input.approval_id === 'string' && input.approval_id) {
    const approval = getApproval(context.tenantId, input.approval_id, context.correlationId);
    requestedRunId = typeof approval?.action.run_id === 'string' ? approval.action.run_id : '';
    if (!requestedRunId) throw new WorkflowError(409, 'WORKFLOW_APPROVAL_INVALID', 'The approval is not bound to a workflow run.');
  }
  if (requestedRunId) {
    const run = getWorkflowRun(context.tenantId, requestedRunId);
    if (!run || run.workflow_id !== workflowId) {
      throw new WorkflowError(409, 'WORKFLOW_RUN_INVALID', 'The workflow run does not belong to this workflow.');
    }
    return resumeWorkflowRunForChannel(context, requestedRunId, input, channel);
  }
  const planId = typeof input.plan_id === 'string' ? input.plan_id : null;
  if (planId) {
    const plan = getDb().prepare('SELECT id FROM workflow_plans WHERE tenant_id = ? AND id = ? AND workflow_id = ?')
      .get(context.tenantId, planId, workflowId);
    if (!plan) throw new WorkflowError(409, 'WORKFLOW_PLAN_INVALID', 'The plan does not belong to this workflow.');
  }
  const inputs = sanitizeExecutionOutput(context.tenantId, asRecord(input.inputs));
  const requestKey = typeof input.request_key === 'string' ? input.request_key : null;
  const requestHash = sha256(canonicalJson({ workflow_id: workflowId, inputs, plan_id: planId, evidence_references: asArray(input.evidence_references),
    ...(input.definition_revision ? { definition_revision: input.definition_revision } : {}) }));
  if (requestKey) {
    if (!/^[\w.:-]{8,128}$/u.test(requestKey)) throw new WorkflowError(400, 'WORKFLOW_REQUEST_KEY_INVALID', '요청 키는 8~128자의 영문·숫자·밑줄·점·콜론·하이픈으로 지정하세요.');
    const previous = getDb().prepare("SELECT * FROM workflow_runs WHERE tenant_id=? AND COALESCE(json_extract(execution_snapshot_json,'$.requester_id'),json_extract(execution_snapshot_json,'$.principal_id'))=? AND request_key=?")
      .get(context.tenantId, context.principalId, requestKey) as JsonRecord | undefined;
    if (previous) {
      assertWorkflowReadable(context, previous);
      if (previous.request_hash !== requestHash) throw new WorkflowError(409, 'IDEMPOTENCY_CONFLICT', '같은 요청 키로 다른 Workflow 입력을 제출할 수 없습니다.');
      return runResponse(previous);
    }
  }
  if (input.definition_revision && input.definition_revision !== workflow.revision) throw new WorkflowError(409, 'WORKFLOW_REVISION_CONFLICT', '정의가 변경되었습니다. 최신 내용을 확인하고 실행하세요.');
  const snapshot = createWorkflowSnapshot(context, workflow);
  if (snapshot.managed_remote) {
    if (!requestKey) throw new WorkflowError(400, 'WORKFLOW_REQUEST_KEY_REQUIRED', '원격 Workflow 실행에는 request_key 또는 Idempotency-Key가 필요합니다.');
    if (input.step_outputs || input.outputs) throw new WorkflowError(400, 'WORKFLOW_OUTPUT_IMMUTABLE', '실행 결과는 등록된 실행기에서 받습니다.');
    const validateInputs = compileWorkflowSchema(asRecord(workflow.inputs_schema));
    if (!validateInputs(inputs)) throw new WorkflowError(400, 'WORKFLOW_INPUT_INVALID', (validateInputs.errors || []).map(formatSchemaError).join('; '));
  }
  const suppliedOutputs: JsonRecord = {}; // Results come only from a trusted executor.
  const evidenceReferences = asArray(input.evidence_references);
  const steps = workflow.steps as JsonRecord[];
  const runId = makeId('wfr');
  const createdAt = nowIso();
  const stepState: JsonRecord[] = steps.map((step) => ({ step_id: step.id, status: 'pending' }));
  const initialVerification = {
    state_history: ['planned'],
    expected_outcome_checks: [],
    policy_check: null,
    artifact_hash_recorded: false,
    execution_request: { step_outputs: suppliedOutputs },
  };
  getDb().prepare(`INSERT INTO workflow_runs
    (id, tenant_id, workflow_id, workflow_version, plan_id, status, inputs_json, step_state_json, outputs_json,
     verification_json, evidence_refs_json, created_at, updated_at, execution_snapshot_json, request_key, request_hash)
    VALUES (?, ?, ?, ?, ?, 'planned', ?, ?, '{}', ?, ?, ?, ?, ?, ?, ?)`)
    .run(runId, context.tenantId, workflowId, String(workflow.version), planId, JSON.stringify(inputs), JSON.stringify(stepState),
      JSON.stringify(initialVerification), JSON.stringify(evidenceReferences), createdAt, createdAt, JSON.stringify(snapshot), requestKey, requestHash);

  const startedAt = nowIso();
  getDb().prepare("UPDATE workflow_runs SET status = 'running', started_at = ?, updated_at = ?, verification_json = ? WHERE id = ? AND tenant_id = ?")
    .run(startedAt, startedAt, JSON.stringify({ ...initialVerification, state_history: ['planned', 'running'] }), runId, context.tenantId);
  return executeWorkflowSteps(context, workflow, runId, inputs, suppliedOutputs, evidenceReferences, stepState, {}, 0);
}

export function startWorkflowRun(context: WorkflowContext, workflowId: string, input: JsonRecord = {}): JsonRecord {
  return startWorkflowRunForChannel(context, workflowId, input, 'workflow');
}

export const executeWorkflow = startWorkflowRun;

function resumeWorkflowRunForChannel(
  context: WorkflowContext,
  runId: string,
  input: JsonRecord,
  channel: 'workflow' | 'deployment',
): JsonRecord {
  const row = getDb().prepare('SELECT * FROM workflow_runs WHERE tenant_id = ? AND id = ?')
    .get(context.tenantId, runId) as JsonRecord | undefined;
  if (!row) throw new WorkflowError(404, 'WORKFLOW_RUN_NOT_FOUND', 'Workflow run not found.');
  assertWorkflowManageable(context, row);
  const managedRemote = workflowSnapshot(row).managed_remote === true;
  if (row.status !== 'running') {
    if (managedRemote) return runResponse(row);
    throw new WorkflowError(409, 'WORKFLOW_RUN_STATE_INVALID', `A ${String(row.status)} run cannot be resumed.`);
  }
  const workflow = runWorkflow(row);
  requireExecutionChannel(workflow, channel);
  const steps = workflow.steps as JsonRecord[];
  const stepState = parseJsonArray(row.step_state_json).filter(isRecord);
  const pendingIndex = stepState.findIndex((state) => state.status === 'approval_required' && (!input.approval_id || state.approval_id === input.approval_id));
  if (managedRemote) {
    const identity = remoteWorkflowIdentity(context, row);
    context = { ...context, principalId: identity.principal.principalId, principal: identity.principal };
    assertWorkflowDeadline(row);
  }
  if (pendingIndex < 0) {
    if (input.approval_id) throw new WorkflowError(409, 'WORKFLOW_APPROVAL_INVALID', '이 실행에서 기다리는 승인 ID가 아닙니다.');
    if (managedRemote) return advanceRemoteWorkflowRun(context, row);
    throw new WorkflowError(409, 'WORKFLOW_APPROVAL_NOT_PENDING', 'The workflow run has no pending approval step.');
  }
  const pending = stepState[pendingIndex];
  const step = steps[pendingIndex];
  const approvalId = String(input.approval_id || pending.approval_id || '');
  if (pending.pending_role) return advanceRemoteWorkflowRun(context,row);
  if (isRecord(pending.pending_core)) {
    if (approvalId !== pending.approval_id) throw new WorkflowError(409, 'WORKFLOW_APPROVAL_INVALID', '이 단계에 연결된 승인이 필요합니다.');
    startCoreWorkflowStep(context, row, step, true);
    return getWorkflowRun(context.tenantId, runId) as JsonRecord;
  }
  if (isRecord(pending.pending_remote)) {
    if (approvalId !== pending.approval_id) throw new WorkflowError(409, 'WORKFLOW_APPROVAL_INVALID', '이 단계에 연결된 승인이 필요합니다.');
    startRemoteWorkflowStep(context, row, step, stepState, parseJsonRecord(row.outputs_json), { args: pending.pending_remote, approvalId });
    return getWorkflowRun(context.tenantId, runId) as JsonRecord;
  }
  const approval = approvalId ? getApproval(context.tenantId, approvalId, context.correlationId) : null;
  const mutation = asRecord(pending.pending_mutation) as unknown as WorkspaceMutation;
  const target = asRecord(approval?.action.target);
  const valid = approval?.request_type === 'manual'
    && approval.status === 'approved'
    && approval.requested_by === context.principalId
    && approval.id === pending.approval_id
    && String(approval.action.run_id || '') === runId
    && String(approval.action.step_id || '') === String(step.id)
    && String(approval.action.preview_id || '') === String(pending.preview_id)
    && String(target.after_hash || '') === sha256(mutation.content)
    && String(target.path || '') === mutation.target;
  if (!valid) {
    appendAudit({
      tenantId: context.tenantId,
      principalId: context.principalId,
      action: 'workflow.approval.denied',
      resourceType: 'workflow_run',
      resourceId: runId,
      decision: 'deny',
      correlationId: context.correlationId,
      details: { code: approval ? 'WORKFLOW_APPROVAL_INVALID' : 'APPROVAL_NOT_FOUND', approvalId, stepId: step.id },
    });
    throw new WorkflowError(409, approval ? 'WORKFLOW_APPROVAL_INVALID' : 'APPROVAL_NOT_FOUND',
      approval ? 'The approval is not valid for this workflow mutation.' : 'The approval request was not found.');
  }
  const suppliedOutputs: JsonRecord = {};
  return executeWorkflowSteps(
    context,
    workflow,
    runId,
    parseJsonRecord(row.inputs_json),
    suppliedOutputs,
    parseJsonArray(row.evidence_refs_json),
    stepState,
    parseJsonRecord(row.outputs_json),
    pendingIndex,
    { stepId: String(step.id), approvalId, previewId: String(pending.preview_id), mutation },
  );
}

export function resumeWorkflowRun(context: WorkflowContext, runId: string, input: JsonRecord = {}): JsonRecord {
  return resumeWorkflowRunForChannel(context, runId, input, 'workflow');
}

function advanceRemoteWorkflowRun(context: WorkflowContext, previous: JsonRecord): JsonRecord {
  const db = getDb();
  const row = db.prepare('SELECT * FROM workflow_runs WHERE tenant_id=? AND id=?').get(context.tenantId, String(previous.id)) as JsonRecord;
  if (!['planned', 'running', 'verifying'].includes(String(row.status))) return runResponse(row);
  const identity = remoteWorkflowIdentity(context, row);
  context = { ...context, principalId: identity.principal.principalId, principal: identity.principal };
  assertWorkflowDeadline(row);
  if (row.status === 'verifying') return verifyWorkflowRun(context, String(row.id));
  const definition = runWorkflow(row);
  let states = parseJsonArray(row.step_state_json).filter(isRecord);
  // Commit the running cursor before any local adapter runs. A process exit must
  // leave an uncertain side effect visible; it must not roll back to pending.
  const interrupted = states.find((state) => state.status === 'running' && !(definition.steps as JsonRecord[])
    .some((step) => step.id === state.step_id && (isRemoteWorkflowStep(step) || isCoreWorkflowStep(step) || isWorkflowControl(step) || step.type === 'map')));
  if (interrupted) throw new WorkflowError(409, 'WORKFLOW_INTERRUPTED_SIDE_EFFECT', '로컬 단계의 실행 결과를 확인한 뒤 새 Workflow로 제출하세요.');
  for (const approvalStep of states.filter((state) => state.status === 'approval_required')) {
    if (approvalStep.pending_role) continue; // Durable approval controls consume their decision atomically with completion.
    const latestRow = db.prepare('SELECT * FROM workflow_runs WHERE tenant_id=? AND id=?').get(context.tenantId, String(row.id)) as JsonRecord;
    states = parseJsonArray(latestRow.step_state_json).filter(isRecord);
    if (states.find(state => state.step_id === approvalStep.step_id)?.status !== 'approval_required') continue;
    const approval = getApproval(context.tenantId, String(approvalStep.approval_id), context.correlationId);
    if (approval?.status === 'pending') continue;
    if (approval?.status !== 'approved') {
      const error = new WorkflowError(409, 'WORKFLOW_APPROVAL_STOPPED', '승인이 거절되었거나 만료되어 실행을 중단했습니다.');
      const step = (runWorkflow(latestRow).steps as JsonRecord[]).find(item => item.id === approvalStep.step_id)!;
      if (recordMapItemFailure(context, latestRow, step, states, error)) {
        return executeWorkflowSteps(context, runWorkflow(latestRow), String(row.id), parseJsonRecord(row.inputs_json), {},
          parseJsonArray(row.evidence_refs_json), states, parseJsonRecord(latestRow.outputs_json), 0);
      }
      throw error;
    }
    const result = resumeWorkflowRunForChannel(context, String(row.id), { approval_id: approval.id }, isDeploymentWorkflow(definition) ? 'deployment' : 'workflow');
    if (result.status !== 'running') return result;
  }
  const refreshed = db.prepare('SELECT * FROM workflow_runs WHERE id=?').get(String(row.id)) as JsonRecord;
  states = parseJsonArray(refreshed.step_state_json).filter(isRecord);
  if (row.status === 'planned') db.prepare("UPDATE workflow_runs SET status='running',started_at=COALESCE(started_at,?),updated_at=? WHERE id=?")
    .run(nowIso(), nowIso(), String(row.id));
  return executeWorkflowSteps(context, runWorkflow(refreshed), String(row.id), parseJsonRecord(row.inputs_json), {},
    parseJsonArray(row.evidence_refs_json), states, parseJsonRecord(refreshed.outputs_json), 0);
}

/** Startup and periodic recovery only advance stored remote runs; browser polling is unnecessary. */
export function recoverRemoteWorkflows(): void {
  const rows = getDb().prepare(`SELECT * FROM workflow_runs WHERE status IN ('planned','running','verifying')
    AND json_extract(execution_snapshot_json,'$.managed_remote')=1 ORDER BY updated_at,id LIMIT 100`).all() as JsonRecord[];
  for (const row of rows) {
    const context = { tenantId: String(row.tenant_id), principalId: String(workflowSnapshot(row).principal_id), correlationId: String(row.id) };
    try {
      advanceRemoteWorkflowRun(context, row);
      // Rotate long waits fairly through the bounded scheduler batch.
      getDb().prepare("UPDATE workflow_runs SET updated_at=? WHERE id=? AND status IN ('planned','running')").run(nowIso(), String(row.id));
    } catch (error) {
      transaction((db) => {
        const current = db.prepare('SELECT * FROM workflow_runs WHERE id=?').get(String(row.id)) as JsonRecord;
        if (!['planned', 'running', 'verifying'].includes(String(current.status))) return;
        const message = sanitizeExecutionOutput(context.tenantId, error instanceof Error ? error.message : 'Workflow 재개에 실패했습니다.');
        stopWorkflowTasks(current, message);
        const states = parseJsonArray(current.step_state_json).filter(isRecord).map((state) =>
          ['running', 'waiting_map', 'waiting_retry', 'waiting_resolution', 'waiting_agent', 'waiting_tool', 'waiting_input', 'waiting_event', 'approval_required'].includes(String(state.status)) ? { ...state, status: 'failed', error: message } : state);
        db.prepare("UPDATE workflow_runs SET status='failed',step_state_json=?,error=?,current_step_id=NULL,updated_at=? WHERE id=?")
          .run(JSON.stringify(states), message, nowIso(), String(row.id));
        appendAudit({ ...context, action: 'workflow.remote.stopped', resourceType: 'workflow_run', resourceId: String(row.id), decision: 'deny',
          details: { code: error instanceof Error && 'code' in error ? error.code : 'WORKFLOW_RESUME_FAILED' } });
      });
    }
  }
}

function deploymentResponse(row: JsonRecord): JsonRecord {
  let rollbackPlan: unknown = null;
  try { rollbackPlan = JSON.parse(String(row.rollback_plan_json)); } catch { rollbackPlan = null; }
  return {
    id: row.id,
    deployment_id: row.id,
    workflow_id: row.workflow_id,
    workflow_version: row.workflow_version,
    run_id: row.run_id || null,
    approval_id: row.approval_id,
    requested_by: row.requested_by,
    approved_by: row.approved_by || null,
    environment: row.environment,
    artifact_hash: row.artifact_hash,
    rollback_plan: rollbackPlan,
    status: row.status,
    created_at: row.created_at,
    updated_at: row.updated_at,
    deployed_at: row.deployed_at || null,
  };
}

function deploymentBinding(workflow: JsonRecord): {
  environment: string;
  artifactHash: string;
  rollbackPlan: unknown;
  rollbackPlanHash: string;
} {
  const environment = String(workflow.environment || '').trim();
  const artifactHash = String(workflow.artifact_hash || '').toLocaleLowerCase();
  const rollbackPlan = workflow.rollback_plan;
  if (!environment || !/^[a-f0-9]{64}$/.test(artifactHash)
    || (!(typeof rollbackPlan === 'string' && rollbackPlan.trim()) && !isRecord(rollbackPlan))) {
    throw new WorkflowError(400, 'DEPLOYMENT_DEFINITION_INVALID',
      'Deployment workflows require environment, artifact_hash, and rollback_plan.');
  }
  return { environment, artifactHash, rollbackPlan, rollbackPlanHash: sha256(canonicalJson(rollbackPlan)) };
}

function assertDeploymentRequestMatches(input: JsonRecord, binding: ReturnType<typeof deploymentBinding>): void {
  const suppliedEnvironment = input.environment;
  const suppliedArtifactHash = input.artifact_hash;
  const suppliedRollbackPlan = input.rollback_plan;
  if ((suppliedEnvironment !== undefined && String(suppliedEnvironment) !== binding.environment)
    || (suppliedArtifactHash !== undefined && String(suppliedArtifactHash).toLocaleLowerCase() !== binding.artifactHash)
    || (suppliedRollbackPlan !== undefined && sha256(canonicalJson(suppliedRollbackPlan)) !== binding.rollbackPlanHash)) {
    throw new WorkflowError(409, 'DEPLOYMENT_BINDING_MISMATCH',
      'The deployment request does not match the workflow environment, artifact hash, and rollback plan.');
  }
}

export function resumeDeployment(
  context: WorkflowContext,
  deploymentId: string,
  input: JsonRecord = {},
): JsonRecord {
  if (!context.roles?.some((role) => ['knowledge-admin', 'admin', 'platform-admin']
    .includes(role.toLocaleLowerCase()))) {
    throw new WorkflowError(403, 'DEPLOYMENT_ADMIN_REQUIRED',
      'Operational deployments require an administrator as the initiating control.');
  }
  const deployment = getDb().prepare('SELECT * FROM deployments WHERE tenant_id = ? AND id = ?')
    .get(context.tenantId, deploymentId) as JsonRecord | undefined;
  if (!deployment) throw new WorkflowError(404, 'DEPLOYMENT_NOT_FOUND', 'Deployment not found.');
  if (deployment.requested_by !== context.principalId
    || deployment.status !== 'running'
    || !deployment.run_id
    || (input.run_id !== undefined && String(input.run_id) !== String(deployment.run_id))) {
    throw new WorkflowError(409, 'DEPLOYMENT_RESUME_INVALID',
      'The deployment is not bound to a resumable run owned by this requester.');
  }
  const run = resumeWorkflowRunForChannel(context, String(deployment.run_id), input, 'deployment');
  const updatedAt = nowIso();
  const runStatus = String(run.status);
  const deploymentStatus = ['running', 'verifying', 'completed', 'failed', 'compensated'].includes(runStatus)
    ? runStatus : 'running';
  getDb().prepare('UPDATE deployments SET status = ?, updated_at = ? WHERE tenant_id = ? AND id = ?')
    .run(deploymentStatus, updatedAt, context.tenantId, deploymentId);
  appendAudit({
    tenantId: context.tenantId,
    principalId: context.principalId,
    action: 'deployment.resume',
    resourceType: 'deployment',
    resourceId: deploymentId,
    correlationId: context.correlationId,
    details: { runId: deployment.run_id, status: deploymentStatus, approvalId: input.approval_id ?? null },
  });
  const updated = getDb().prepare('SELECT * FROM deployments WHERE tenant_id = ? AND id = ?')
    .get(context.tenantId, deploymentId) as JsonRecord;
  return { ...deploymentResponse(updated), run };
}

export function executeDeployment(context: WorkflowContext, input: JsonRecord = {}): JsonRecord {
  if (!context.roles?.some((role) => ['knowledge-admin', 'admin', 'platform-admin']
    .includes(role.toLocaleLowerCase()))) {
    throw new WorkflowError(403, 'DEPLOYMENT_ADMIN_REQUIRED',
      'Operational deployments require an administrator as the initiating control.');
  }
  if (typeof input.deployment_id === 'string' && input.deployment_id
    && (input.run_id !== undefined || input.resume === true)) {
    return resumeDeployment(context, input.deployment_id, input);
  }
  const workflowId = String(input.workflow_id || input.workflowId || '');
  if (!workflowId) throw new WorkflowError(400, 'DEPLOYMENT_WORKFLOW_REQUIRED', 'workflow_id is required.');
  const workflow = requiredWorkflow(context.tenantId, workflowId, context);
  requireExecutionChannel(workflow, 'deployment');
  const binding = deploymentBinding(workflow);
  assertDeploymentRequestMatches(input, binding);

  const approvalId = typeof input.approval_id === 'string' ? input.approval_id : '';
  if (!approvalId) {
    const deploymentId = makeId('dep');
    const createdAt = nowIso();
    const approval = createApproval({
      tenantId: context.tenantId,
      requestedBy: context.principalId,
      requestType: 'manual',
      riskLevel: 'R5',
      summary: `Deploy ${workflowId} to ${binding.environment}`,
      action: {
        kind: 'deployment',
        dual_control: true,
        deployment_id: deploymentId,
        workflow_id: workflowId,
        workflow_version: workflow.version,
        environment: binding.environment,
        artifact_hash: binding.artifactHash,
        rollback_plan_hash: binding.rollbackPlanHash,
      },
      diff: { environment: binding.environment, artifact_hash: binding.artifactHash },
      preview: { rollback_plan: binding.rollbackPlan, dual_control: true },
      dualControl: true,
      correlationId: context.correlationId,
    });
    getDb().prepare(`INSERT INTO deployments
      (id, tenant_id, workflow_id, workflow_version, approval_id, requested_by, environment,
       artifact_hash, rollback_plan_json, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'approval_required', ?, ?)`)
      .run(deploymentId, context.tenantId, workflowId, String(workflow.version), approval.id,
        context.principalId, binding.environment, binding.artifactHash, JSON.stringify(binding.rollbackPlan), createdAt, createdAt);
    appendAudit({
      tenantId: context.tenantId,
      principalId: context.principalId,
      action: 'deployment.request',
      resourceType: 'deployment',
      resourceId: deploymentId,
      correlationId: context.correlationId,
      details: { workflowId, environment: binding.environment, artifactHash: binding.artifactHash, approvalId: approval.id },
    });
    return { ...deploymentResponse(getDb().prepare('SELECT * FROM deployments WHERE tenant_id = ? AND id = ?')
      .get(context.tenantId, deploymentId) as JsonRecord), approval };
  }

  const approval = getApproval(context.tenantId, approvalId, context.correlationId);
  const action = approval?.action || {};
  const deployment = getDb().prepare('SELECT * FROM deployments WHERE tenant_id = ? AND approval_id = ?')
    .get(context.tenantId, approvalId) as JsonRecord | undefined;
  const valid = approval?.request_type === 'manual'
    && approval.status === 'approved'
    && approval.requested_by === context.principalId
    && action.kind === 'deployment'
    && action.dual_control === true
    && action.workflow_id === workflowId
    && action.workflow_version === workflow.version
    && action.environment === binding.environment
    && action.artifact_hash === binding.artifactHash
    && action.rollback_plan_hash === binding.rollbackPlanHash
    && deployment
    && deployment.workflow_id === workflowId
    && deployment.status === 'approval_required';
  if (!valid) {
    throw new WorkflowError(409, 'DEPLOYMENT_APPROVAL_INVALID',
      'A distinct administrator must approve the exact deployment before it can execute.');
  }

  const run = startWorkflowRunForChannel(context, workflowId, {
    inputs: asRecord(input.inputs),
    outputs: isRecord(input.outputs) ? input.outputs : isRecord(input.step_outputs) ? input.step_outputs : {},
    evidence_references: asArray(input.evidence_references),
  }, 'deployment');
  const deployedAt = nowIso();
  const runStatus = String(run.status);
  const deploymentStatus = ['running', 'verifying', 'completed', 'failed', 'compensated'].includes(runStatus)
    ? runStatus : 'running';
  getDb().prepare(`UPDATE deployments SET run_id = ?, approved_by = ?, status = ?, deployed_at = ?, updated_at = ?
    WHERE tenant_id = ? AND id = ? AND status = 'approval_required'`)
    .run(String(run.run_id), approval.decided_by, deploymentStatus, deployedAt, deployedAt,
      context.tenantId, String(deployment.id));
  markApprovalExecuted(context.tenantId, approvalId, context.principalId, context.correlationId);
  appendAudit({
    tenantId: context.tenantId,
    principalId: context.principalId,
    action: 'deployment.execute',
    resourceType: 'deployment',
    resourceId: String(deployment.id),
    correlationId: context.correlationId,
    details: {
      workflowId,
      runId: run.run_id,
      environment: binding.environment,
      artifactHash: binding.artifactHash,
      approvalId,
      approvedBy: approval.decided_by,
      dualControl: true,
    },
  });
  const updated = getDb().prepare('SELECT * FROM deployments WHERE tenant_id = ? AND id = ?')
    .get(context.tenantId, String(deployment.id)) as JsonRecord;
  return { ...deploymentResponse(updated), run };
}

export const startDeployment = executeDeployment;

function readPath(value: unknown, path: string): unknown {
  const normalized = path.replace(/^\$\.?/, '').replace(/^outputs\.?/, '');
  if (!normalized) return value;
  return normalized.split('.').reduce<unknown>((current, part) => isRecord(current) || Array.isArray(current)
    ? (current as Record<string, unknown>)[part] : undefined, value);
}

function valuesEqual(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function assertionResult(assertion: unknown, outputs: JsonRecord): JsonRecord {
  if (typeof assertion === 'boolean') return { assertion, passed: assertion };
  if (typeof assertion === 'string') return { assertion, passed: readPath(outputs, assertion) !== undefined };
  if (!isRecord(assertion)) return { assertion, passed: false };
  if (typeof assertion.passed === 'boolean') return { ...assertion, passed: assertion.passed };
  const base = typeof assertion.step_id === 'string' ? outputs[assertion.step_id] : outputs;
  const actual = typeof assertion.path === 'string' ? readPath(base, assertion.path) : base;
  const expected = assertion.expected ?? assertion.value ?? assertion.right;
  const op = String(assertion.op || (expected === undefined ? 'exists' : 'eq'));
  let passed = false;
  if (op === 'exists') passed = actual !== undefined;
  else if (op === 'eq') passed = valuesEqual(actual, expected);
  else if (op === 'ne') passed = !valuesEqual(actual, expected);
  else if (op === 'in') passed = Array.isArray(expected) && expected.some((item) => valuesEqual(item, actual));
  else if (op === 'gt') passed = Number(actual) > Number(expected);
  else if (op === 'gte') passed = Number(actual) >= Number(expected);
  else if (op === 'lt') passed = Number(actual) < Number(expected);
  else if (op === 'lte') passed = Number(actual) <= Number(expected);
  return { ...assertion, actual, expected, op, passed };
}

function definitionAssertions(workflow: JsonRecord, outputs: JsonRecord, states?: JsonRecord[]): JsonRecord[] {
  const checks: JsonRecord[] = [];
  for (const step of workflow.steps as JsonRecord[]) {
    const stepId = String(step.id);
    const state = states?.find(state => state.step_id === stepId);
    if (state?.failure_tolerated === true && workflowStateSettled(state)) {
      checks.push({ step_id: stepId, assertion: state.failure_id ? (state.failure_decision ? 'failure_continued_by_owner' : 'failure_continued_by_policy') : 'failure_within_map_threshold', passed: true }); continue;
    }
    if (states?.some((state) => state.step_id === stepId && state.status === 'skipped')) {
      checks.push({ step_id: stepId, assertion: 'explicitly_skipped', passed: true }); continue;
    }
    const actual = workflowItemBinding(step) ? state?.output : outputs[stepId];
    checks.push({ step_id: stepId, assertion: 'output_recorded', passed: actual !== undefined });
    const expected = step.expected_outcome ?? step.outputs;
    if (Array.isArray(expected)) {
      for (const key of expected.filter((item): item is string => typeof item === 'string')) {
        checks.push({ step_id: stepId, assertion: `output.${key} exists`, passed: readPath(actual, key) !== undefined });
      }
    } else if (isRecord(expected) && Array.isArray(expected.required)) {
      for (const key of expected.required.filter((item): item is string => typeof item === 'string')) {
        checks.push({ step_id: stepId, assertion: `output.${key} exists`, passed: readPath(actual, key) !== undefined });
      }
    } else if (isRecord(expected) && Array.isArray(expected.assertions)) {
      checks.push(...expected.assertions.map((assertion) => assertionResult(
        isRecord(assertion) ? { ...assertion, step_id: assertion.step_id ?? stepId } : assertion, { ...outputs, [stepId]: actual })));
    } else if (isRecord(expected) && Object.keys(expected).length && !('type' in expected) && !('properties' in expected)) {
      for (const [key, expectedValue] of Object.entries(expected)) {
        checks.push({ step_id: stepId, assertion: `output.${key} equals expected`, expected: expectedValue,
          actual: readPath(actual, key), passed: valuesEqual(readPath(actual, key), expectedValue) });
      }
    }
  }
  return checks;
}

function policyPassed(value: unknown): boolean {
  if (value === true) return true;
  if (!isRecord(value)) return false;
  return value.passed === true || value.decision === 'allow' || value.status === 'passed';
}

/**
 * Converts verified run artifacts into reviewable knowledge candidates. This is
 * intentionally not a publication API: every record starts at `candidate` and
 * can only advance through the existing statement status transition route.
 */
export function createKnowledgeUpdateCandidates(context: WorkflowContext, runId: string): JsonRecord[] {
  const run = getDb().prepare('SELECT * FROM workflow_runs WHERE tenant_id = ? AND id = ?')
    .get(context.tenantId, runId) as JsonRecord | undefined;
  if (!run) throw new WorkflowError(404, 'WORKFLOW_RUN_NOT_FOUND', 'Workflow run not found.');
  assertWorkflowReadable(context, run);
  if (run.status !== 'completed') {
    throw new WorkflowError(409, 'WORKFLOW_RUN_STATE_INVALID', 'Knowledge candidates can only be emitted for a completed run.');
  }
  const existing = candidateRows(context.tenantId, runId);
  if (existing.length) return existing;

  let artifacts = artifactRows(context.tenantId, runId);
  if (!artifacts.length) {
    const artifactId = makeId('art');
    const createdAt = nowIso();
    getDb().prepare(`INSERT INTO workflow_artifacts
      (id, tenant_id, run_id, step_id, preview_id, workspace_path, content_hash, created_at)
      VALUES (?, ?, ?, '__run_outputs__', NULL, 'run-output.json', ?, ?)`)
      .run(artifactId, context.tenantId, runId, String(run.artifact_hash), createdAt);
    artifacts = artifactRows(context.tenantId, runId);
  }

  const statementIds: string[] = [];
  for (const artifact of artifacts) {
    const statement = recordStatement({
      tenantId: context.tenantId,
      predicate: `workflow.artifact.${String(artifact.id)}`,
      objectText: `Workflow ${String(run.workflow_id)} produced ${String(artifact.workspace_path)}.`,
      knowledgeType: 'Generated',
      knowledgeStatus: 'candidate',
      confidence: 1,
      evidenceIds: [],
      securityLabel: 'internal',
      sourceRunId: runId,
      artifactIds: [String(artifact.id)],
    });
    statementIds.push(statement.statementId);
    appendAudit({
      tenantId: context.tenantId,
      principalId: context.principalId,
      action: 'workflow.knowledge_candidate',
      resourceType: 'statement',
      resourceId: statement.statementId,
      correlationId: context.correlationId,
      details: { runId, artifactId: artifact.id, knowledgeStatus: 'candidate' },
    });
  }
  const emittedAt = nowIso();
  getDb().prepare(`INSERT INTO outbox (id, tenant_id, event_type, aggregate_id, payload_json, created_at)
    VALUES (?, ?, 'workflow.knowledge_candidates.created', ?, ?, ?)`)
    .run(makeId('evt'), context.tenantId, runId, JSON.stringify({ run_id: runId, statement_ids: statementIds }), emittedAt);
  return candidateRows(context.tenantId, runId);
}

export function verifyWorkflowRun(context: WorkflowContext, runId: string, input: JsonRecord = {}): JsonRecord {
  const current = getWorkflowRun(context.tenantId, runId, context);
  if (!current) throw new WorkflowError(404, 'WORKFLOW_RUN_NOT_FOUND', 'Workflow run not found.');
  const row = getDb().prepare('SELECT * FROM workflow_runs WHERE tenant_id=? AND id=?').get(context.tenantId, runId) as JsonRecord;
  const managedRemote = workflowSnapshot(row).managed_remote === true;
  if (managedRemote && input.outputs && Object.keys(asRecord(input.outputs)).length) {
    throw new WorkflowError(400, 'WORKFLOW_OUTPUT_IMMUTABLE', '저장된 원격 실행 결과는 요청에서 덮어쓸 수 없습니다.');
  }
  if (current.status === 'completed') {
    createKnowledgeUpdateCandidates(context, runId);
    return getWorkflowRun(context.tenantId, runId) as JsonRecord;
  }
  if (current.status !== 'verifying') {
    throw new WorkflowError(409, 'WORKFLOW_RUN_STATE_INVALID', `A ${String(current.status)} run cannot be verified.`);
  }
  const workflow = runWorkflow(row);
  if (managedRemote) {
    remoteWorkflowIdentity(context, row); assertWorkflowDeadline(row);
    for (const state of current.step_state as JsonRecord[]) if (state.failure_id && state.failure_tolerated === true) assertWorkflowFailureCurrent(context, row, state);
  }
  const outputs = sanitizeExecutionOutput(context.tenantId,
    { ...asRecord(current.outputs), ...asRecord(input.outputs) });
  const suppliedAssertions = Array.isArray(input.expected_outcome_assertions) ? input.expected_outcome_assertions
    : isRecord(input.expected_outcome) && Array.isArray(input.expected_outcome.assertions) ? input.expected_outcome.assertions : [];
  const expectedChecks = [
    ...definitionAssertions(workflow, outputs, managedRemote ? current.step_state as JsonRecord[] : undefined),
    ...(!managedRemote ? suppliedAssertions.map((assertion) => assertionResult(assertion, outputs)) : []),
  ];
  if (managedRemote) {
    const validateOutput = compileWorkflowSchema(asRecord(workflow.outputs_schema));
    expectedChecks.push({ assertion: 'outputs_schema', passed: Boolean(validateOutput(outputs)), errors: validateOutput.errors || [] });
  }
  const policyCheckValue = managedRemote ? { passed: (current.step_state as JsonRecord[]).every(workflowStateSettled),
    basis: 'current_acl_and_completed_steps', knowledge_verified: false } : input.policy_check ?? input.policy_passed ?? input.policy;
  const passedPolicy = policyPassed(policyCheckValue);
  const artifactHash = sha256(JSON.stringify(outputs));
  const expectedPassed = expectedChecks.length > 0 && expectedChecks.every((check) => check.passed === true);
  const passed = expectedPassed && passedPolicy && /^[a-f0-9]{64}$/.test(artifactHash);
  const previousVerification = asRecord(current.verification);
  const stateHistory = Array.isArray(previousVerification.state_history)
    ? previousVerification.state_history : ['planned', 'running', 'verifying'];
  const verification = {
    ...previousVerification,
    state_history: [...stateHistory, passed ? 'completed' : 'failed'],
    expected_outcome_checks: expectedChecks,
    expected_outcomes_passed: expectedPassed,
    policy_check: { value: policyCheckValue ?? null, passed: passedPolicy },
    artifact_hash_recorded: true,
    artifact_hash: artifactHash,
    passed,
    verified_at: nowIso(),
  };
  const failureReasons = [
    ...(!expectedPassed ? ['Expected outcome assertions failed.'] : []),
    ...(!passedPolicy ? ['Policy check failed.'] : []),
  ];
  getDb().prepare(`UPDATE workflow_runs SET status = ?, outputs_json = ?, verification_json = ?, artifact_hash = ?, error = ?,
    verified_at = ?, completed_at = ?, updated_at = ? WHERE tenant_id = ? AND id = ? AND status = 'verifying'`)
    .run(passed ? 'completed' : 'failed', JSON.stringify(outputs), JSON.stringify(verification), artifactHash,
      passed ? null : failureReasons.join(' '), verification.verified_at, passed ? verification.verified_at : null,
      verification.verified_at, context.tenantId, runId);
  getDb().prepare(`UPDATE deployments SET status = ?, updated_at = ?
    WHERE tenant_id = ? AND run_id = ? AND status IN ('running', 'verifying')`)
    .run(passed ? 'completed' : 'failed', verification.verified_at, context.tenantId, runId);
  appendAudit({
    tenantId: context.tenantId, principalId: context.principalId, action: 'workflow.verify', resourceType: 'workflow_run',
    resourceId: runId, decision: passed ? 'allow' : 'error', correlationId: context.correlationId,
    details: { passed, expectedOutcomesPassed: expectedPassed, policyPassed: passedPolicy, artifactHash },
  });
  if (passed) createKnowledgeUpdateCandidates(context, runId);
  return getWorkflowRun(context.tenantId, runId) as JsonRecord;
}

function handoffResponse(row: JsonRecord): JsonRecord {
  const document = parseJsonRecord(row.handoff_json);
  return { ...document, id: row.id, handoff_id: row.id, run_id: row.run_id, created_at: row.created_at, updated_at: row.updated_at };
}

export function createWorkflowHandoff(context: WorkflowContext, runId: string, input: JsonRecord = {}): JsonRecord {
  const run = getWorkflowRun(context.tenantId, runId, context);
  if (!run) throw new WorkflowError(404, 'WORKFLOW_RUN_NOT_FOUND', 'Workflow run not found.');
  const row = getDb().prepare('SELECT * FROM workflow_runs WHERE tenant_id=? AND id=?').get(context.tenantId, runId) as JsonRecord;
  const workflow = runWorkflow(row);
  const stepState = run.step_state as JsonRecord[];
  const completedIds = new Set(stepState.filter(workflowStateSettled).map((step) => String(step.step_id)));
  const completedSteps = stepState.filter((step) => step.status === 'completed').map((step) => ({
    step_id: step.step_id,
    output: step.output,
    completed_at: step.completed_at,
    evidence_references: step.evidence_references || [],
  }));
  const remainingSteps = (workflow.steps as JsonRecord[]).filter((step) => !completedIds.has(String(step.id))).map((step) => ({
    step_id: step.id,
    owner: step.role,
    dependencies: step.depends_on,
    expected_outcome: step.expected_outcome ?? step.outputs,
  }));
  const evidenceReferences = asArray(input.evidence_references).length
    ? asArray(input.evidence_references) : asArray(run.evidence_references);
  const risks = uniqueStrings((workflow.steps as JsonRecord[]).flatMap((step) => stepRisks(step, String(workflow.risk || 'R1'))));
  const handoffId = makeId('wfh');
  const timestamp = nowIso();
  const document: JsonRecord = {
    id: handoffId,
    handoff_id: handoffId,
    run_id: runId,
    workflow_id: run.workflow_id,
    workflow_version: run.workflow_version,
    completed_steps: completedSteps,
    tolerated_failures: stepState.filter(step => step.failure_tolerated === true).map(step => ({ step_id: step.step_id, status: step.status, error: step.error })),
    current_state: {
      status: run.status,
      current_step_id: run.current_step_id,
      artifact_hash: run.artifact_hash,
      verification: run.verification,
    },
    remaining_steps: remainingSteps,
    risks,
    evidence_references: evidenceReferences,
    notes: input.notes || '',
    created_at: timestamp,
  };
  getDb().prepare(`INSERT INTO workflow_handoffs
    (id, tenant_id, run_id, handoff_json, evidence_refs_json, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(handoffId, context.tenantId, runId, JSON.stringify(document), JSON.stringify(evidenceReferences), timestamp, timestamp);
  appendAudit({
    tenantId: context.tenantId, principalId: context.principalId, action: 'workflow.handoff', resourceType: 'workflow_handoff',
    resourceId: handoffId, correlationId: context.correlationId,
    details: { runId, workflowId: run.workflow_id, status: run.status, completedStepCount: completedSteps.length },
  });
  return document;
}

export function getWorkflowHandoff(tenantId: string, runId: string): JsonRecord | null {
  const row = getDb().prepare(`SELECT * FROM workflow_handoffs WHERE tenant_id = ? AND run_id = ?
    ORDER BY created_at DESC LIMIT 1`).get(tenantId, runId) as JsonRecord | undefined;
  return row ? handoffResponse(row) : null;
}

import fs from 'node:fs';
import { Ajv2020, type ErrorObject } from 'ajv/dist/2020.js';
import { appendAudit } from './audit.js';
import { createApproval, getApproval, markApprovalExecuted } from './approvals.js';
import { config } from './config.js';
import { getDb } from './db.js';
import { id as makeId, nowIso, sha256 } from './id.js';
import { recordStatement } from './knowledge.js';
import {
  issueCredential, redeemCredential, sanitizeExecutionOutput, sanitizeWorkflowArtifact,
} from './secrets.js';
import { WorkspaceGuard, WorkspaceGuardError } from './workspace.js';

export type JsonRecord = Record<string, unknown>;

export interface WorkflowContext {
  tenantId: string;
  principalId: string;
  correlationId: string;
  roles?: string[];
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
    version: { type: 'string', pattern: '^\\d+\\.\\d+\\.\\d+$' },
    title: { type: 'string', minLength: 1 },
    description: { type: 'string' },
    risk: { enum: ['R1', 'R2', 'R3', 'R4', 'R5'] },
    inputs_schema: { type: 'object' },
    outputs_schema: { type: 'object' },
    roles: { type: 'object' },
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
  return { valid: errors.length === 0, errors };
}

function normalizedStep(candidate: JsonRecord, index: number, previousId?: string): JsonRecord {
  const type = String(candidate.type || 'manual');
  const explicitInputs = isRecord(candidate.inputs) ? candidate.inputs : isRecord(candidate.arguments) ? candidate.arguments : {};
  const outputs = candidate.outputs !== undefined ? candidate.outputs : candidate.expected_outputs !== undefined ? candidate.expected_outputs : {};
  const conditions = Array.isArray(candidate.conditions) ? candidate.conditions
    : Array.isArray(candidate.when) ? candidate.when
      : Array.isArray(candidate.checks) ? candidate.checks : [];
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
    steps,
  };
}

function workflowResponse(row: JsonRecord): JsonRecord {
  const definition = normalizeWorkflowDefinition(JSON.parse(String(row.definition_json)) as JsonRecord, String(row.id));
  return { ...definition, id: row.id, workflow_id: row.id, status: row.status, created_at: row.created_at };
}

export function createWorkflowDefinition(context: WorkflowContext, input: JsonRecord): JsonRecord {
  const validation = validateWorkflowDefinition(input);
  if (!validation.valid) {
    throw new WorkflowError(400, 'WORKFLOW_DEFINITION_INVALID', validation.errors.join('; '));
  }
  const requestedId = typeof input.workflow_id === 'string' && input.workflow_id
    ? input.workflow_id : typeof input.id === 'string' && input.id ? input.id : makeId('wf');
  if (!/^wf_[a-z0-9_]+$/.test(requestedId)) {
    throw new WorkflowError(400, 'WORKFLOW_DEFINITION_INVALID', '/workflow_id must match ^wf_[a-z0-9_]+$');
  }
  const definition = normalizeWorkflowDefinition(input, requestedId);
  const createdAt = nowIso();
  try {
    getDb().prepare(`INSERT INTO workflows
      (id, tenant_id, version, title, description, risk, definition_json, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'published', ?)`)
      .run(requestedId, context.tenantId, String(definition.version), String(definition.title), String(definition.description),
        String(definition.risk), JSON.stringify(definition), createdAt);
  } catch (error) {
    if (String(error).includes('UNIQUE constraint failed')) {
      throw new WorkflowError(409, 'WORKFLOW_ALREADY_EXISTS', 'A workflow with this id already exists.');
    }
    throw error;
  }
  appendAudit({
    tenantId: context.tenantId, principalId: context.principalId, action: 'workflow.create', resourceType: 'workflow',
    resourceId: requestedId, correlationId: context.correlationId,
    details: { version: definition.version, stepCount: Array.isArray(definition.steps) ? definition.steps.length : 0 },
  });
  return { ...definition, id: requestedId, status: 'published', created_at: createdAt };
}

export function getWorkflowDefinition(tenantId: string, workflowId: string): JsonRecord | null {
  const row = getDb().prepare('SELECT * FROM workflows WHERE tenant_id = ? AND id = ?').get(tenantId, workflowId) as JsonRecord | undefined;
  return row ? workflowResponse(row) : null;
}

function requiredWorkflow(tenantId: string, workflowId: string): JsonRecord {
  const workflow = getWorkflowDefinition(tenantId, workflowId);
  if (!workflow) throw new WorkflowError(404, 'WORKFLOW_NOT_FOUND', 'Workflow not found.');
  return workflow;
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
  const workflow = requiredWorkflow(context.tenantId, workflowId);
  const workflowRisk = String(workflow.risk || 'R1');
  const steps = (workflow.steps as JsonRecord[]).map((step) => {
    const targets = stepTargets(step);
    const changes = stepChanges(step);
    return {
      step_id: step.id,
      targets,
      target: targets.length === 1 ? targets[0] : targets,
      changes,
      change: changes.length === 1 ? changes[0] : changes,
      owner: step.role,
      dependencies: step.depends_on,
      risks: stepRisks(step, workflowRisk),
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
  const workflow = requiredWorkflow(context.tenantId, workflowId);
  const workflowRisk = String(workflow.risk || 'R1');
  const steps = (workflow.steps as JsonRecord[]).map((step) => {
    const tool = registryTool(step.tool);
    const riskLevel = stepRisk(step, workflowRisk);
    const externalCalls: JsonRecord[] = [];
    if (step.type === 'tool') externalCalls.push({ kind: 'tool', name: step.tool, executed: false });
    if (step.type === 'connector') externalCalls.push({ kind: 'connector', name: `${String(step.connector)}.${String(step.action)}`, executed: false });
    const explicitPolicy = step.approval_policy;
    const approvalRequired = explicitPolicy != null || step.type === 'approval'
      || tool?.approval_mode === 'required' || tool?.approval_mode === 'policy' || (riskRank[riskLevel] || 0) >= 3;
    const requiredApprovals = approvalRequired ? [{
      policy: explicitPolicy ?? step.policy ?? (tool ? `tool-risk-${riskLevel}` : 'workflow-policy'),
      risk_level: riskLevel,
      reason: step.type === 'approval' ? 'approval step' : tool ? 'tool registry policy' : 'workflow policy',
    }] : [];
    const estimatedCost = externalCalls.length ? Number((((riskRank[riskLevel] || 0) + 1) * (step.type === 'connector' ? 0.05 : 0.01)).toFixed(2)) : 0;
    return {
      step_id: step.id,
      impact: { targets: stepTargets(step), changes: stepChanges(step), risk_level: riskLevel },
      external_calls: externalCalls,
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
    inputs,
    steps,
    summary: {
      step_count: steps.length,
      external_call_count: steps.reduce((count, step) => count + step.external_calls.length, 0),
      required_approval_count: steps.reduce((count, step) => count + step.required_approvals.length, 0),
      estimated_cost: Number(steps.reduce((cost, step) => cost + step.estimated_cost, 0).toFixed(2)),
    },
    created_at: nowIso(),
  };
  appendAudit({
    tenantId: context.tenantId, principalId: context.principalId, action: 'workflow.simulate', resourceType: 'workflow',
    resourceId: workflowId, correlationId: context.correlationId, details: { simulationId, dryRun: true, stepCount: steps.length },
  });
  return report;
}

function defaultOutput(step: JsonRecord): unknown {
  const expected = step.outputs;
  if (Array.isArray(expected)) return Object.fromEntries(expected.filter((item): item is string => typeof item === 'string').map((key) => [key, null]));
  if (isRecord(expected) && Array.isArray(expected.required)) {
    return Object.fromEntries(expected.required.filter((item): item is string => typeof item === 'string').map((key) => [key, null]));
  }
  return { status: 'completed' };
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
  const pendingStep = stepState.find((step) => isRecord(step) && step.status === 'approval_required') as JsonRecord | undefined;
  return {
    id: row.id,
    run_id: row.id,
    workflow_id: row.workflow_id,
    workflow_version: row.workflow_version,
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
    previews: previewRows(String(row.tenant_id), String(row.id)),
    artifacts: artifactRows(String(row.tenant_id), String(row.id)),
    knowledge_candidates: candidateRows(String(row.tenant_id), String(row.id)),
  };
}

export function getWorkflowRun(tenantId: string, runId: string): JsonRecord | null {
  const row = getDb().prepare('SELECT * FROM workflow_runs WHERE tenant_id = ? AND id = ?').get(tenantId, runId) as JsonRecord | undefined;
  return row ? runResponse(row) : null;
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
): JsonRecord | null {
  if (step.compensation == null) return null;
  if (typeof step.compensation === 'string') {
    throw new Error(step.compensation === 'manual'
      ? `Compensation for ${String(step.id)} requires manual escalation.`
      : `Compensation for ${String(step.id)} is invalid.`);
  }
  if (!isRecord(step.compensation)) throw new Error(`Compensation for ${String(step.id)} is invalid.`);
  const compensation = step.compensation;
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
  const output = compensation.output ?? compensation.outputs ?? defaultOutput(compensationStep);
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
  let recoveredStates = stepState.map((state) => state.status === 'running' ? { ...state, status: 'failed', error: message } : state);
  const steps = workflow.steps as JsonRecord[];
  const completedIndices = recoveredStates.flatMap((state, index) => state.status === 'completed' ? [index] : []).reverse();
  const compensations: JsonRecord[] = [];
  const snapshots: JsonRecord[] = [];
  const recoveryErrors: JsonRecord[] = [];
  let unresolved = false;
  let recoveryAttempted = 0;

  try {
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

  for (const index of completedIndices) {
    const step = steps[index];
    if (restoredStepIds.has(String(step.id))) continue;
    try {
      if (step.compensation == null) {
        if (step.snapshot === true || ['tool', 'connector'].includes(String(step.type))) {
          unresolved = true;
          recoveryErrors.push({ step_id: step.id, error: 'A side-effecting step has no usable compensation or snapshot.' });
        }
        continue;
      }
      recoveryAttempted += 1;
      const compensation = executeStepCompensation(context, runId, step, inputs);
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
  const steps = workflow.steps as JsonRecord[];
  let stepState = initialStepState;
  const outputs = initialOutputs;
  try {
    for (let index = startIndex; index < steps.length; index += 1) {
      const step = steps[index];
      const stepId = String(step.id);
      const stepStartedAt = nowIso();
      stepState = stepState.map((state, stateIndex) => stateIndex === index
        ? { step_id: stepId, status: 'running', started_at: state.started_at || stepStartedAt }
        : state);
      getDb().prepare('UPDATE workflow_runs SET current_step_id = ?, step_state_json = ?, updated_at = ? WHERE id = ? AND tenant_id = ?')
        .run(stepId, JSON.stringify(stepState), stepStartedAt, runId, context.tenantId);

      redeemStepCredentials(context, step, inputs);

      const requestedMutation = approved?.stepId === stepId ? approved.mutation : workspaceMutation(step, inputs);
      const mutation = requestedMutation ? {
        ...requestedMutation,
        content: sanitizeWorkflowArtifact(context.tenantId, requestedMutation.content),
      } : null;
      const suppliedOutput = Object.prototype.hasOwnProperty.call(suppliedOutputs, stepId)
        ? suppliedOutputs[stepId] : undefined;
      let output: unknown;
      if (mutation && approved?.stepId === stepId) {
        output = completeWorkspaceMutation(
          context, runId, step, mutation, approved.previewId, approved.approvalId,
          suppliedOutput === undefined ? defaultOutput(step) : suppliedOutput,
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
        outputs[stepId] = pendingOutput;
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
        return getWorkflowRun(context.tenantId, runId) as JsonRecord;
      } else {
        const outboundUrls = stepOutboundUrls(step, inputs);
        if (outboundUrls.length) {
          const guard = workspaceGuard(context, runId, { allowedPaths: [], egressAllowlist: stepEgressAllowlist(step, inputs) });
          for (const url of outboundUrls) guard.checkEgress(url);
        }
        output = suppliedOutput === undefined ? defaultOutput(step) : suppliedOutput;
      }

      output = sanitizeExecutionOutput(context.tenantId, output);
      const outputRecord = isRecord(output) ? output : {};
      if (step.fail === true || step.should_fail === true || step.simulate_failure === true
        || outputRecord.status === 'failed' || outputRecord.fail === true) {
        throw new WorkflowError(500, 'WORKFLOW_STEP_FAILED',
          String(outputRecord.error || step.error || `Workflow step ${stepId} failed.`));
      }

      outputs[stepId] = output;
      const completedAt = nowIso();
      stepState = stepState.map((state, stateIndex) => stateIndex === index ? {
        step_id: stepId,
        status: 'completed',
        started_at: state.started_at || stepStartedAt,
        completed_at: completedAt,
        output,
        evidence_references: evidenceReferences,
      } : state);
      getDb().prepare('UPDATE workflow_runs SET step_state_json = ?, outputs_json = ?, updated_at = ? WHERE id = ? AND tenant_id = ?')
        .run(JSON.stringify(stepState), JSON.stringify(outputs), completedAt, runId, context.tenantId);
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
    return getWorkflowRun(context.tenantId, runId) as JsonRecord;
  } catch (error) {
    return recoverWorkflowExecution(context, runId, workflow, inputs, stepState, outputs, error);
  }
}

function startWorkflowRunForChannel(
  context: WorkflowContext,
  workflowId: string,
  input: JsonRecord,
  channel: 'workflow' | 'deployment',
): JsonRecord {
  const workflow = requiredWorkflow(context.tenantId, workflowId);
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
  const suppliedOutputs = sanitizeExecutionOutput(context.tenantId,
    isRecord(input.outputs) ? input.outputs : isRecord(input.step_outputs) ? input.step_outputs : {});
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
     verification_json, evidence_refs_json, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, 'planned', ?, ?, '{}', ?, ?, ?, ?)`)
    .run(runId, context.tenantId, workflowId, String(workflow.version), planId, JSON.stringify(inputs), JSON.stringify(stepState),
      JSON.stringify(initialVerification), JSON.stringify(evidenceReferences), createdAt, createdAt);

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
  if (row.status !== 'running') {
    throw new WorkflowError(409, 'WORKFLOW_RUN_STATE_INVALID', `A ${String(row.status)} run cannot be resumed.`);
  }
  const workflow = requiredWorkflow(context.tenantId, String(row.workflow_id));
  requireExecutionChannel(workflow, channel);
  const steps = workflow.steps as JsonRecord[];
  const stepState = parseJsonArray(row.step_state_json).filter(isRecord);
  const pendingIndex = stepState.findIndex((state) => state.status === 'approval_required');
  if (pendingIndex < 0) throw new WorkflowError(409, 'WORKFLOW_APPROVAL_NOT_PENDING', 'The workflow run has no pending approval step.');
  const pending = stepState[pendingIndex];
  const step = steps[pendingIndex];
  const approvalId = String(input.approval_id || pending.approval_id || '');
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
  const verification = parseJsonRecord(row.verification_json);
  const executionRequest = asRecord(verification.execution_request);
  const suppliedOutputs = sanitizeExecutionOutput(context.tenantId, isRecord(input.outputs) ? input.outputs
    : isRecord(input.step_outputs) ? input.step_outputs : asRecord(executionRequest.step_outputs));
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
  const workflow = requiredWorkflow(context.tenantId, workflowId);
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

function definitionAssertions(workflow: JsonRecord, outputs: JsonRecord): JsonRecord[] {
  const checks: JsonRecord[] = [];
  for (const step of workflow.steps as JsonRecord[]) {
    const stepId = String(step.id);
    const actual = outputs[stepId];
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
        isRecord(assertion) ? { ...assertion, step_id: assertion.step_id ?? stepId } : assertion, outputs)));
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
      subjectId: runId,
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
  const current = getWorkflowRun(context.tenantId, runId);
  if (!current) throw new WorkflowError(404, 'WORKFLOW_RUN_NOT_FOUND', 'Workflow run not found.');
  if (current.status === 'completed') {
    createKnowledgeUpdateCandidates(context, runId);
    return getWorkflowRun(context.tenantId, runId) as JsonRecord;
  }
  if (current.status !== 'verifying') {
    throw new WorkflowError(409, 'WORKFLOW_RUN_STATE_INVALID', `A ${String(current.status)} run cannot be verified.`);
  }
  const workflow = requiredWorkflow(context.tenantId, String(current.workflow_id));
  const outputs = sanitizeExecutionOutput(context.tenantId,
    { ...asRecord(current.outputs), ...asRecord(input.outputs) });
  const suppliedAssertions = Array.isArray(input.expected_outcome_assertions) ? input.expected_outcome_assertions
    : isRecord(input.expected_outcome) && Array.isArray(input.expected_outcome.assertions) ? input.expected_outcome.assertions : [];
  const expectedChecks = [
    ...definitionAssertions(workflow, outputs),
    ...suppliedAssertions.map((assertion) => assertionResult(assertion, outputs)),
  ];
  const policyCheckValue = input.policy_check ?? input.policy_passed ?? input.policy;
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
  const run = getWorkflowRun(context.tenantId, runId);
  if (!run) throw new WorkflowError(404, 'WORKFLOW_RUN_NOT_FOUND', 'Workflow run not found.');
  const workflow = requiredWorkflow(context.tenantId, String(run.workflow_id));
  const stepState = run.step_state as JsonRecord[];
  const completedIds = new Set(stepState.filter((step) => step.status === 'completed').map((step) => String(step.step_id)));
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

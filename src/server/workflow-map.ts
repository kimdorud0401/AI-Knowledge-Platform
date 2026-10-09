import { resolveWorkflowValue, type WorkflowItemBinding } from './workflow-bindings.js';
import type { JsonRecord } from './workflows.js';

type Row = Record<string, any>;
export const WORKFLOW_MAP_LIMITS = { items: 1024, steps: 4096, depth: 8, bytes: 4_000_000 } as const;
const marker = '__map_';
const record = (value: unknown): value is Row => !!value && typeof value === 'object' && !Array.isArray(value);
export const workflowItemBinding = (step: JsonRecord): WorkflowItemBinding | undefined => step._map as WorkflowItemBinding | undefined;
export const mapChildId = (parent: string, index: number): string => `${parent}${marker}${index}`;
export const workflowStateSettled = (state: JsonRecord): boolean => ['completed', 'skipped'].includes(String(state.status))
  || state.failure_tolerated === true && ['failed', 'cancelled'].includes(String(state.status));

/** Template traversal is bounded even before schema validation. */
export function workflowTemplateSteps(steps: JsonRecord[], depth = 0): JsonRecord[] {
  return steps.flatMap(step => [step, ...(depth < WORKFLOW_MAP_LIMITS.depth && step.type === 'map' && record(step.step)
    ? workflowTemplateSteps([step.step], depth + 1) : [])]);
}

/** Names in inspection reports are scoped to their enclosing template, not generated instances. */
export function workflowInspectionSteps(steps: JsonRecord[], parentId = ''): JsonRecord[] {
  return steps.flatMap(step => {
    const scopedId = parentId ? `${parentId}.${String(step.id)}` : String(step.id);
    return [{ ...step, id: scopedId, ...(parentId ? { map_parent_id: parentId, per_item: true } : {}) },
      ...(step.type === 'map' ? workflowInspectionSteps([step.step as JsonRecord], scopedId) : [])];
  });
}

export function workflowMapErrors(steps: JsonRecord[]): string[] {
  const errors: string[] = [];
  const visit = (step: Row, depth: number) => {
    const at = `/steps/${String(step.id)}`;
    if ('_map' in step || String(step.id).includes(marker)) errors.push(`${at} uses reserved map runtime metadata or an id`);
    if (depth && Array.isArray(step.depends_on) && step.depends_on.length) errors.push(`${at} embedded steps inherit the map dependency; depends_on must be empty`);
    if (depth && step.type === 'condition') errors.push(`${at} use when to filter map items; branch targets belong to the outer DAG`);
    if (step.type !== 'map') return;
    if (depth >= WORKFLOW_MAP_LIMITS.depth) { errors.push(`${at} supports at most ${WORKFLOW_MAP_LIMITS.depth} nested maps`); return; }
    if (!(Array.isArray(step.items) || typeof step.items === 'string' && /^\$\{[^{}]+\}$/u.test(step.items))) errors.push(`${at}/items must be an array or a single array expression`);
    if (Array.isArray(step.items) && step.items.length > WORKFLOW_MAP_LIMITS.items) errors.push(`${at}/items exceeds ${WORKFLOW_MAP_LIMITS.items}`);
    if (step.max_concurrency !== undefined && (!Number.isInteger(step.max_concurrency) || step.max_concurrency < 1 || step.max_concurrency > 16)) errors.push(`${at}/max_concurrency must be 1..16`);
    if (step.failure_threshold !== undefined && (!Number.isInteger(step.failure_threshold) || step.failure_threshold < 0 || step.failure_threshold > WORKFLOW_MAP_LIMITS.items)) errors.push(`${at}/failure_threshold must be 0..${WORKFLOW_MAP_LIMITS.items}`);
    if (['file', 'artifact', 'credential_refs', 'credentials'].some(key => step[key] !== undefined) || step.compensation != null) errors.push(`${at} map effects and compensation must be defined on the embedded step`);
    if (step.timeout_seconds !== undefined && (!Number.isInteger(step.timeout_seconds) || step.timeout_seconds < 1 || step.timeout_seconds > 31_536_000)) errors.push(`${at}/timeout_seconds must be 1 second to 1 year`);
    if (record(step.step)) visit(step.step, depth + 1);
  };
  steps.forEach(step => visit(step, 0));
  return errors;
}

/** Items are frozen in the parent's cursor. Reconstructing the graph never re-evaluates them. */
export function workflowExecutionSteps(definition: JsonRecord, states: JsonRecord[]): JsonRecord[] {
  const byId = new Map(states.map(state => [String(state.step_id), state]));
  const result: JsonRecord[] = [];
  const visit = (step: JsonRecord, depth: number) => {
    if (result.length >= WORKFLOW_MAP_LIMITS.steps || depth > WORKFLOW_MAP_LIMITS.depth) throw new Error('WORKFLOW_MAP_LIMIT_EXCEEDED');
    result.push(step);
    const items = byId.get(String(step.id))?.map_items;
    if (step.type !== 'map' || !Array.isArray(items)) return;
    if (items.length > WORKFLOW_MAP_LIMITS.items) throw new Error('WORKFLOW_MAP_LIMIT_EXCEEDED');
    const binding = workflowItemBinding(step), template = step.step as JsonRecord;
    items.forEach((item, item_index) => visit({ ...template, id: mapChildId(String(step.id), item_index), depends_on: [],
      _map: { parent_id: step.id, item_index, item, template_id: template.id,
        output_aliases: { ...binding?.output_aliases, [binding?.template_id || String(step.id)]: step.id } } }, depth + 1));
  };
  (definition.steps as JsonRecord[]).forEach(step => visit(step, 0));
  return result;
}

export function freezeWorkflowMap(step: JsonRecord, inputs: JsonRecord, outputs: JsonRecord, runId: string, roles: Record<string,string> = {}): unknown[] {
  const items = resolveWorkflowValue(step.items, inputs, outputs, runId, false, workflowItemBinding(step), roles);
  if (!Array.isArray(items)) throw new Error('WORKFLOW_MAP_ITEMS_INVALID: items must resolve to an array');
  if (items.length > WORKFLOW_MAP_LIMITS.items || JSON.stringify(items).length > WORKFLOW_MAP_LIMITS.bytes) throw new Error('WORKFLOW_MAP_LIMIT_EXCEEDED');
  return items;
}

export function workflowMapCanStart(step: JsonRecord, steps: JsonRecord[], states: JsonRecord[]): boolean {
  const binding = workflowItemBinding(step);
  if (!binding) return true;
  const parent = states.find(state => state.step_id === binding.parent_id);
  if (parent?.status !== 'waiting_map') return false;
  const current = states.find(state => state.step_id === step.id);
  if (current?.status !== 'pending') return true; // A started item retains its slot through approvals and waits.
  const definition = steps.find(candidate => candidate.id === binding.parent_id)!;
  const active = states.filter(state => String(state.step_id).startsWith(`${binding.parent_id}${marker}`)
    && !String(state.step_id).slice(String(binding.parent_id).length + marker.length).includes(marker)
    && !['pending', 'completed', 'skipped', 'failed', 'cancelled', 'compensated'].includes(String(state.status))).length;
  return active < Number(definition.max_concurrency ?? 1);
}

export function workflowMapChildren(step: JsonRecord, states: JsonRecord[]): JsonRecord[] {
  const parent = states.find(state => state.step_id === step.id);
  return (parent?.map_items as unknown[] || []).map((_, index) => states.find(state => state.step_id === mapChildId(String(step.id), index))!);
}
export const workflowMapDescendant = (id: unknown, parentId: unknown): boolean => String(id).startsWith(`${String(parentId)}${marker}`);

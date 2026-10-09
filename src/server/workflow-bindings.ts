type RecordValue = Record<string, unknown>;
export interface WorkflowItemBinding { parent_id: string; item_index: number; item: unknown; template_id?: string; output_aliases?: Record<string, string> }
const blocked = new Set(['__proto__', 'prototype', 'constructor']);
const expression = /\$\{([^{}]*)\}/gu;

function pathParts(source: string): string[] {
  const parts = source.replace(/\[item_index\]/gu, '.@item_index').replace(/\[(\d+)\]/gu, '.$1').split('.');
  if (!/^(?:(?:inputs|item|steps\.[a-z][a-z0-9_]*\.output)(?:\.[a-zA-Z0-9_]+|\[(?:\d+|item_index)\])*|item_index|instance\.id|roles\.[a-z][a-z0-9_]*)$/u.test(source)
    || parts.some((part) => blocked.has(part))) throw new Error(`WORKFLOW_EXPRESSION_INVALID: ${source}`);
  return parts;
}

/** ACL projection for a stored definition only. Concrete inputs/results must never use this projection. */
export function workflowStaticReferences(definition: unknown): unknown {
  const deferred = Symbol('workflow binding');
  let nodes = 0;
  const visit = (value: unknown, depth: number, key?: string): unknown => {
    if (depth > 40 || ++nodes > 20_000) throw new Error('WORKFLOW_INPUT_TOO_COMPLEX');
    if (typeof value === 'string' && value.includes('${')) {
      const matches = [...value.matchAll(expression)];
      if (!matches.length || value.replace(expression, '').includes('${')) throw new Error('WORKFLOW_EXPRESSION_INVALID');
      for (const match of matches) pathParts(match[1]);
      if (key === 'verification_json' || key === 'evidence_ids_json') {
        try { return JSON.stringify(visit(JSON.parse(value), depth + 1)); }
        catch { if (!(matches.length === 1 && matches[0][0] === value)) return value; }
      }
      // A dynamic version/fragment does not hide an already concrete document URI.
      if (key === 'resource_uri' && /^pkp:\/\/document\/[^/$]+(?:\/|$)/u.test(value)) return value;
      return deferred;
    }
    if (Array.isArray(value)) return value.map(child => visit(child, depth + 1)).filter(child => child !== deferred);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value)
      .map(([key, child]) => [key, visit(child, depth + 1, key)]).filter(([, child]) => child !== deferred));
    return value;
  };
  const value = visit(definition, 0);
  return value === deferred ? undefined : value;
}

/** References are data paths, never JavaScript. Inserted output is not evaluated again. */
export function resolveWorkflowValue(value: unknown, inputs: RecordValue, outputs: RecordValue, runId: string, allowMissing = false, binding?: WorkflowItemBinding, roles: Record<string,string> = {}): unknown {
  const scopedOutputs = { ...outputs, ...Object.fromEntries(Object.entries(binding?.output_aliases || {}).filter(([, id]) => Object.hasOwn(outputs, id)).map(([alias, id]) => [alias, outputs[id]])) };
  const environment = { inputs, roles, steps: Object.fromEntries(Object.entries(scopedOutputs).map(([key, output]) => [key, { output }])), instance: { id: runId },
    ...(binding ? { item: binding.item, item_index: binding.item_index } : {}) };
  let nodes = 0;
  const read = (source: string): unknown => {
    let current: unknown = environment;
    for (const key of pathParts(source)) {
      const part = key === '@item_index' && binding ? String(binding.item_index) : key;
      if (!current || typeof current !== 'object' || !Object.hasOwn(current, part)) {
        if (allowMissing) return undefined;
        throw new Error(`WORKFLOW_REFERENCE_UNAVAILABLE: ${source}`);
      }
      current = (current as RecordValue)[part];
    }
    return current;
  };
  const visit = (item: unknown, depth: number): unknown => {
    if (depth > 40 || ++nodes > 20_000) throw new Error('WORKFLOW_INPUT_TOO_COMPLEX');
    if (typeof item === 'string') {
      const matches = [...item.matchAll(expression)];
      if (!matches.length) {
        if (item.includes('${')) throw new Error('WORKFLOW_EXPRESSION_INVALID');
        return item;
      }
      if (item.replace(expression, '').includes('${')) throw new Error('WORKFLOW_EXPRESSION_INVALID');
      if (matches.length === 1 && matches[0][0] === item) return read(matches[0][1]);
      let missing = false;
      const interpolated = item.replace(expression, (_all, source: string) => {
        const result = read(source);
        if (result === undefined) missing = true;
        if (result !== null && typeof result === 'object') throw new Error('WORKFLOW_INTERPOLATION_REQUIRES_SCALAR');
        return String(result ?? '');
      });
      return missing ? undefined : interpolated;
    }
    if (Array.isArray(item)) return item.map((child) => visit(child, depth + 1));
    if (item && typeof item === 'object') return Object.fromEntries(Object.entries(item).map(([key, child]) => {
      if (blocked.has(key)) throw new Error('WORKFLOW_INPUT_KEY_INVALID');
      return [key, visit(child, depth + 1)];
    }));
    return item;
  };
  const resolved = visit(value, 0);
  if ((JSON.stringify(resolved)?.length || 0) > 4_000_000) throw new Error('WORKFLOW_INPUT_TOO_LARGE');
  return resolved;
}

export function workflowBindingErrors(steps: RecordValue[], roleNames: string[] = ['requester']): string[] {
  const errors: string[] = [];
  const ancestors = (step: RecordValue, found = new Set<string>()): Set<string> => {
    for (const dependency of step.depends_on as string[]) {
      if (found.has(dependency)) continue;
      found.add(dependency);
      const parent = steps.find((candidate) => candidate.id === dependency);
      if (parent) ancestors(parent, found);
    }
    return found;
  };
  for (const step of steps) {
    const dependencies = ancestors(step);
    const inspect = (value: unknown, depth = 0, insideMap = false, compensation = false, parents: string[] = []): void => {
      if (depth > 40) { errors.push(`/steps/${String(step.id)} input nesting exceeds 40`); return; }
      if (typeof value === 'string') {
        if (value.replace(expression, '').includes('${')) errors.push(`/steps/${String(step.id)} malformed expression`);
        for (const match of value.matchAll(expression)) {
          try {
            const parts = pathParts(match[1]);
            if (parts[0] === 'roles' && !roleNames.includes(parts[1])) errors.push(`/steps/${String(step.id)} references an undeclared role`);
            if (!insideMap && (['item','item_index'].includes(parts[0]) || parts.includes('@item_index'))) errors.push(`/steps/${String(step.id)} item bindings require an embedded map step`);
            if (parts[0] === 'steps' && !dependencies.has(parts[1]) && !(compensation && parents.includes(parts[1]))) {
              errors.push(`/steps/${String(step.id)} may only reference outputs of dependencies`);
            }
          } catch (error) { errors.push(String(error)); }
        }
      } else if (value && typeof value === 'object') Object.entries(value).forEach(([key, child]) => {
        const mapChild = key === 'step' && (value as RecordValue).type === 'map';
        inspect(child, depth + 1, insideMap || mapChild, compensation || key === 'compensation',
          mapChild ? [...parents, String((value as RecordValue).id)] : parents);
      });
    };
    inspect(step);
  }
  return errors;
}

/** Stable topological order; independent remote steps may wait concurrently. */
export function orderWorkflowSteps(steps: RecordValue[]): RecordValue[] {
  const ordered: RecordValue[] = [], done = new Set<string>();
  while (ordered.length < steps.length) {
    const ready = steps.find((step) => !done.has(String(step.id)) && (step.depends_on as string[]).every((dependency) => done.has(dependency)));
    if (!ready) throw new Error('WORKFLOW_DEPENDENCY_INVALID');
    ordered.push(ready); done.add(String(ready.id));
  }
  return ordered;
}

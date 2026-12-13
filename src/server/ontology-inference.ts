import { definitionName, listValue, relationEndpointTypes } from '../shared/ontology-graph.js';
import type { InferenceConclusion, InferencePremise, OntologyInference } from '../shared/ontology-inference.js';
import type { EffectiveScope } from '../shared/types.js';
import { withKnowledgeSnapshot } from './knowledge-read.js';
import { ontologyTypeApplies } from './ontology.js';
import { intersectValidity, loadOntologyNeighborhood } from './ontology-neighborhood.js';

const maxDepth = 8;

export function inferRelations(scope: EffectiveScope, entityId: string, packageId?: string): OntologyInference {
  return withKnowledgeSnapshot(scope.tenantId, () => infer(loadOntologyNeighborhood(scope, entityId, {
    packageId, depth: maxDepth, direction: 'both',
  })), () => {});
}

function infer({ root, entities, relations, ontology, truncated }: ReturnType<typeof loadOntologyNeighborhood>): OntologyInference {
  const ontology_version = String(ontology.version);
  const definitions = new Map(ontology.relation_types.map(item =>
    [definitionName(item).trim().toUpperCase(), typeof item === 'string' ? {} : item]));
  function applies(type: string, source: string, target: string) {
    const definition = definitions.get(type);
    if (!definition || source === target) return false;
    const constraints = ontology.constraints.filter(item => typeof item !== 'string'
      && String(item.relation_type ?? item.relationType).toUpperCase() === type);
    return [definition, ...constraints].every(rule => {
      if (typeof rule === 'string') return true;
      const { sources, targets } = relationEndpointTypes(rule);
      return ontologyTypeApplies(sources, entities.get(source)!.type, ontology.classes)
        && ontologyTypeApplies(targets, entities.get(target)!.type, ontology.classes);
    });
  }
  // One deterministic witness per directed assertion bounds duplicate chain joins.
  const unique = new Set<string>();
  const assertions: InferencePremise[] = relations.filter(edge => {
    const key = JSON.stringify([edge.source_id, edge.type, edge.target_id]);
    if (unique.has(key) || !applies(edge.type, edge.source_id, edge.target_id)) return false;
    unique.add(key);
    return true;
  }).map(({ id, type, source_id, target_id, evidence_ids, valid_from, valid_to }) => ({
    id, type, source_id, target_id, evidence_ids, valid_from, valid_to,
    label: String(definitions.get(type)?.label ?? type),
    source_name: entities.get(source_id)!.name, target_name: entities.get(target_id)!.name,
  }));
  const items: InferenceConclusion[] = [];
  const seen = new Set<string>();
  function add(rule: InferenceConclusion['rule'], type: string, target_id: string, ...premises: InferencePremise[]) {
    const key = JSON.stringify([type, target_id]);
    if (seen.has(key) || !applies(type, root.id, target_id)) return;
    seen.add(key);
    items.push({ type, label: String(definitions.get(type)?.label ?? type), source_id: root.id, source_name: root.name,
      target_id, target_name: entities.get(target_id)!.name, rule, ontology_version, premises, conflict: false,
      ...intersectValidity(premises), evidence_ids: [...new Set(premises.flatMap(fact => fact.evidence_ids))] });
  }
  function conflicts<T extends Pick<InferencePremise, 'source_id' | 'type' | 'target_id'>>(rows: T[]) {
    const key = (row: T, type = row.type) => JSON.stringify([row.source_id, type, row.target_id]);
    const present = new Set(rows.map(row => key(row)));
    const disputed = new Set<string>();
    for (const row of rows) {
      for (const type of listValue(definitions.get(row.type)?.conflictsWith)) {
        const other = key(row, type.trim().toUpperCase());
        if (present.has(other)) {
          disputed.add(key(row));
          disputed.add(other);
        }
      }
    }
    return (row: T) => disputed.has(key(row));
  }
  for (const fact of assertions) if (fact.source_id === root.id) add('direct', fact.type, fact.target_id, fact);
  const disputed = conflicts(assertions);
  const facts = assertions.filter(fact => !disputed(fact));
  const outgoing = facts.filter(fact => fact.source_id === root.id);
  const bySource = new Map<string, InferencePremise[]>();
  for (const fact of facts) {
    const edges = bySource.get(fact.source_id) ?? [];
    edges.push(fact);
    bySource.set(fact.source_id, edges);
  }
  for (const fact of facts) {
    if (fact.target_id !== root.id) continue;
    if (definitions.get(fact.type)?.symmetric === true) add('symmetric', fact.type, fact.source_id, fact);
    for (const [name, rule] of definitions) {
      if (typeof rule.inverseOf !== 'string') continue;
      const inverse = rule.inverseOf.trim().toUpperCase();
      if (name === fact.type) add('inverseOf', inverse, fact.source_id, fact);
      if (inverse === fact.type) add('inverseOf', name, fact.source_id, fact);
    }
  }
  for (const [type, rule] of definitions) {
    if (rule.transitive === true) {
      const reached = new Map<string, InferencePremise[]>([[root.id, []]]);
      for (const [source, path] of reached) {
        for (const fact of bySource.get(source) ?? []) {
          if (fact.type !== type || reached.has(fact.target_id)) continue;
          if (path.length >= maxDepth) { truncated = true; continue; }
          const next = [...path, fact];
          reached.set(fact.target_id, next);
          if (path.length) add('transitive', type, fact.target_id, ...next);
        }
      }
    }
    const chain = listValue(rule.propertyChain).map(name => name.trim().toUpperCase());
    if (chain.length === 2) {
      for (const first of outgoing) {
        if (first.type !== chain[0]) continue;
        for (const second of bySource.get(first.target_id) ?? []) {
          if (second.type === chain[1])
            add('propertyChain', type, second.target_id, first, second);
        }
      }
    }
  }
  const conflict = conflicts(items);
  for (const item of items) item.conflict = conflict(item);
  return { entity_id: root.id, ontology_version, read_only: true, truncated, items };
}

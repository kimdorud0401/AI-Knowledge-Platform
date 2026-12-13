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
  type Assertion = Pick<InferencePremise, 'source_id' | 'type' | 'target_id'>;
  const key = (row: Assertion, type = row.type) => JSON.stringify([row.source_id, type, row.target_id]);
  const present = new Set<string>();
  const assertions: InferencePremise[] = relations.filter(edge => {
    const id = key(edge);
    if (present.has(id) || !applies(edge.type, edge.source_id, edge.target_id)) return false;
    present.add(id);
    return true;
  }).map(({ id, type, source_id, target_id, evidence_ids, valid_from, valid_to }) => ({
    id, type, source_id, target_id, evidence_ids, valid_from, valid_to,
    label: String(definitions.get(type)?.label ?? type),
    source_name: entities.get(source_id)!.name, target_name: entities.get(target_id)!.name,
  }));
  const items: InferenceConclusion[] = [];
  const seen = new Set<string>();
  function add(rule: InferenceConclusion['rule'], type: string, target_id: string, ...premises: InferencePremise[]) {
    const id = key({ source_id: root.id, type, target_id });
    if (seen.has(id) || !applies(type, root.id, target_id)) return;
    seen.add(id);
    items.push({ type, label: String(definitions.get(type)?.label ?? type), source_id: root.id, source_name: root.name,
      target_id, target_name: entities.get(target_id)!.name, rule, ontology_version, premises, conflict: false,
      ...intersectValidity(premises), evidence_ids: [...new Set(premises.flatMap(fact => fact.evidence_ids))] });
  }
  function pairs(field: 'conflictsWith' | 'inverseOf') {
    const index = new Map<string, Set<string>>();
    function link(from: string, to: string) {
      const types = index.get(from) ?? new Set<string>();
      types.add(to);
      index.set(from, types);
    }
    for (const [type, rule] of definitions) {
      for (const name of listValue(rule[field])) {
        const other = name.trim().toUpperCase();
        link(type, other);
        link(other, type);
      }
    }
    return index;
  }
  const inverses = pairs('inverseOf');
  const incompatible = pairs('conflictsWith');
  function conflict(row: Assertion) {
    for (const type of incompatible.get(row.type) ?? []) {
      if (present.has(key(row, type))) return true;
    }
    return false;
  }
  for (const fact of assertions) if (fact.source_id === root.id) add('direct', fact.type, fact.target_id, fact);
  const facts = assertions.filter(fact => !conflict(fact));
  const bySource = new Map<string, InferencePremise[]>();
  for (const fact of facts) {
    const edges = bySource.get(fact.source_id) ?? [];
    edges.push(fact);
    bySource.set(fact.source_id, edges);
  }
  function derive(sourceId: string, types: Iterable<string>, emit: typeof add) {
    for (const fact of facts) {
      if (fact.target_id !== sourceId) continue;
      if (definitions.get(fact.type)?.symmetric === true) emit('symmetric', fact.type, fact.source_id, fact);
      for (const inverse of inverses.get(fact.type) ?? []) emit('inverseOf', inverse, fact.source_id, fact);
    }
    for (const type of types) {
      const rule = definitions.get(type);
      if (!rule) continue;
      if (rule.transitive === true) {
        const reached = new Map<string, InferencePremise[]>([[sourceId, []]]);
        for (const [source, path] of reached) {
          for (const fact of bySource.get(source) ?? []) {
            if (fact.type !== type || reached.has(fact.target_id)) continue;
            if (path.length >= maxDepth) { truncated = true; continue; }
            const next = [...path, fact];
            reached.set(fact.target_id, next);
            if (path.length) emit('transitive', type, fact.target_id, ...next);
          }
        }
      }
      const chain = listValue(rule.propertyChain).map(name => name.trim().toUpperCase());
      if (chain.length === 2) {
        for (const first of bySource.get(sourceId) ?? []) {
          if (first.type !== chain[0]) continue;
          for (const second of bySource.get(first.target_id) ?? []) {
            if (second.type === chain[1])
              emit('propertyChain', type, second.target_id, first, second);
          }
        }
      }
    }
  }
  derive(root.id, definitions.keys(), add);
  // An inferred assertion can dispute a direct edge anywhere along a proof.
  // Away from the root, only seek predicates and endpoints that could do so.
  const checks = new Map<string, Set<string>>();
  const wanted = new Set<string>();
  for (const item of items) {
    present.add(key(item));
    for (const premise of item.premises) {
      if (premise.source_id === root.id) continue;
      for (const type of incompatible.get(premise.type) ?? []) {
        const types = checks.get(premise.source_id) ?? new Set<string>();
        types.add(type);
        checks.set(premise.source_id, types);
        wanted.add(key(premise, type));
      }
    }
  }
  for (const [source_id, types] of checks) {
    derive(source_id, types, (_, type, target_id) => {
      const id = key({ source_id, type, target_id });
      if (wanted.has(id) && !present.has(id) && applies(type, source_id, target_id)) present.add(id);
    });
  }
  for (const item of items) item.conflict = conflict(item);
  const supported = items.filter(item => item.rule === 'direct' || !item.premises.some(fact =>
    conflict(fact) || item.rule === 'transitive' && fact.target_id !== item.target_id &&
      conflict({ source_id: root.id, type: item.type, target_id: fact.target_id })));
  return { entity_id: root.id, ontology_version, read_only: true, truncated, items: supported };
}

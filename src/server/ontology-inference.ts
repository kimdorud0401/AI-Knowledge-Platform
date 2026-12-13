import { definitionName, listValue, relationEndpointTypes } from '../shared/ontology-graph.js';
import type { InferenceConclusion, InferencePremise, InferenceProof, OntologyInference } from '../shared/ontology-inference.js';
import type { EffectiveScope } from '../shared/types.js';
import { withKnowledgeSnapshot } from './knowledge-read.js';
import { ontologyTypeApplies } from './ontology.js';
import { intersectValidity, loadOntologyNeighborhood } from './ontology-neighborhood.js';

const maxDepth = 8;
const maxProofs = 4;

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
  type Assertion = Pick<InferencePremise, 'source_id' | 'type' | 'target_id'>;
  const key = (row: Assertion, type = row.type) => JSON.stringify([row.source_id, type, row.target_id]);
  const direct = new Set<string>();
  const assertions: InferencePremise[] = relations.filter(edge => {
    const id = key(edge);
    if (!applies(edge.type, edge.source_id, edge.target_id)) return false;
    direct.add(id);
    return true;
  }).map(({ id, type, source_id, target_id, evidence_ids, valid_from, valid_to }) => ({
    id, type, source_id, target_id, evidence_ids, valid_from, valid_to,
    label: String(definitions.get(type)?.label ?? type),
    source_name: entities.get(source_id)!.name, target_name: entities.get(target_id)!.name,
  }));
  const conclusions = new Map<string, InferenceConclusion>();
  function add(rule: InferenceProof['rule'], type: string, target_id: string, ...premises: InferencePremise[]) {
    const id = key({ source_id: root.id, type, target_id });
    const existing = conclusions.get(id);
    if (!existing && !applies(type, root.id, target_id)) return;
    if (existing?.alternative_proofs?.length === maxProofs - 1) { truncated = true; return; }
    const proof = { rule, premises, ...intersectValidity(premises),
      evidence_ids: [...new Set(premises.flatMap(fact => fact.evidence_ids))] };
    if (!existing) {
      conclusions.set(id, { type, label: String(definitions.get(type)?.label ?? type), source_id: root.id, source_name: root.name,
        target_id, target_name: entities.get(target_id)!.name, ontology_version, conflict: false, ...proof });
      return;
    }
    const alternatives = existing.alternative_proofs ??= [];
    alternatives.push(proof);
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
  let present = direct;
  function conflict(row: Assertion) {
    for (const type of incompatible.get(row.type) ?? []) {
      if (present.has(key(row, type))) return true;
    }
    return false;
  }
  function indexFacts(checking: boolean) {
    const facts: InferencePremise[] = [];
    const bySource = new Map<string, InferencePremise[]>();
    const counts = new Map<string, number>();
    for (const fact of assertions) {
      if (conflict(fact)) continue;
      const id = key(fact);
      const count = counts.get(id) ?? 0;
      // One witness establishes reachability. On output keep one extra
      // witness to detect truncation without multiplying duplicate joins.
      if (count >= (checking ? 1 : maxProofs + 1)) continue;
      counts.set(id, count + 1);
      facts.push(fact);
      const edges = bySource.get(fact.source_id) ?? [];
      edges.push(fact);
      bySource.set(fact.source_id, edges);
    }
    return { facts, bySource, checking };
  }
  function derive({ facts, bySource, checking }: ReturnType<typeof indexFacts>,
    sourceId: string, types: Iterable<string>, emit: typeof add) {
    for (const fact of facts) {
      if (fact.target_id !== sourceId) continue;
      if (definitions.get(fact.type)?.symmetric === true) emit('symmetric', fact.type, fact.source_id, fact);
      for (const inverse of inverses.get(fact.type) ?? []) emit('inverseOf', inverse, fact.source_id, fact);
    }
    for (const type of types) {
      const rule = definitions.get(type);
      if (!rule) continue;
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
      if (rule.transitive === true) {
        // Breadth-first expansion keeps the shortest prefixes, including
        // independent paths that merge before the final step.
        const visits = new Map<string, number>();
        const queue: InferencePremise[][] = [[]];
        for (const path of queue) {
          const source = path.at(-1)?.target_id ?? sourceId;
          for (const fact of bySource.get(source) ?? []) {
            const target = fact.target_id;
            if (fact.type !== type || target === sourceId || path.some(step => step.target_id === target)) continue;
            const count = visits.get(target) ?? 0;
            if (checking && count) continue;
            if (path.length >= maxDepth || count >= maxProofs) { truncated = true; continue; }
            visits.set(target, count + 1);
            const next = [...path, fact];
            if (!conflict({ source_id: sourceId, type, target_id: target })) queue.push(next);
            if (path.length) emit('transitive', type, target, ...next);
          }
        }
      }
    }
  }
  // Discover disputes before ranking any proof. A single shortest path
  // suffices for reachability, even when many paths merge at one vertex.
  if (incompatible.size) {
    const sources = new Set([root.id]);
    for (const fact of assertions) if (incompatible.has(fact.type)) sources.add(fact.source_id);
    // Read only the previous pass so rule order cannot decide disputes.
    // Rebuild from direct facts to retract counterproofs whose premises or
    // transitive prefixes became disputed, including those away from root.
    for (let pass = 0; pass < maxDepth; pass++) {
      const graph = indexFacts(true);
      const next = new Set(direct);
      for (const source_id of sources) {
        derive(graph, source_id, incompatible.keys(), (_, type, target_id) => {
          if (!incompatible.has(type)) return;
          const id = key({ source_id, type, target_id });
          if (!next.has(id) && applies(type, source_id, target_id)) next.add(id);
        });
      }
      if (next.size === present.size && [...next].every(id => present.has(id))) break;
      if (pass === maxDepth - 1) {
        // Cyclic disputes may oscillate. Withhold uncertain premises.
        truncated = true;
        for (const id of present) next.add(id);
      }
      present = next;
    }
  }

  // Direct disputes remain visible, but cannot support any further inference.
  for (const fact of assertions) if (fact.source_id === root.id) add('direct', fact.type, fact.target_id, fact);
  derive(indexFacts(false), root.id, definitions.keys(), add);
  const items = [...conclusions.values()];
  for (const item of items) item.conflict = conflict(item);
  return { entity_id: root.id, ontology_version, read_only: true, truncated, items };
}

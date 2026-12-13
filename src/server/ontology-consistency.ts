import { classificationRelation, diagnoseCycles, definitionName, listValue, relationEndpointTypes } from '../shared/ontology-graph.js';
import type { EffectiveScope } from '../shared/types.js';
import { ontologyTypeApplies, type OntologyState } from './ontology.js';
import { withKnowledgeSnapshot } from './knowledge-read.js';
import { loadOntologyNeighborhood } from './ontology-neighborhood.js';

function strictTypes(ontology: OntologyState) {
  const strict = new Set([classificationRelation]);
  for (const rule of ontology.relation_types) {
    if (typeof rule === 'string') continue;
    const type = definitionName(rule).trim().toUpperCase();
    if (diagnoseCycles(rule)) strict.add(type);
    else strict.delete(type);
  }
  return strict;
}

export function diagnoseConsistency(scope: EffectiveScope, entityId: string, packageId?: string) {
  return withKnowledgeSnapshot(scope.tenantId, () => diagnose(scope, entityId, packageId), () => {});
}

function diagnose(scope: EffectiveScope, entityId: string, packageId?: string) {
  const reversed = new Map<string, Set<string>>();
  function incomingAtRoot(ontology: OntologyState) {
    const counted = new Set<string>();
    for (const rule of ontology.relation_types) {
      if (typeof rule !== 'string' && (rule.minCount !== undefined || rule.maxCount !== undefined))
        counted.add(definitionName(rule).trim().toUpperCase());
    }
    function link(stored: string, type: string) {
      if (!counted.has(type)) return;
      const types = reversed.get(stored) ?? new Set<string>();
      types.add(type);
      reversed.set(stored, types);
    }
    for (const rule of ontology.relation_types) {
      if (typeof rule === 'string') continue;
      const type = definitionName(rule).trim().toUpperCase();
      if (rule.symmetric === true) link(type, type);
      for (const name of listValue(rule.inverseOf)) {
        const inverse = name.trim().toUpperCase();
        link(type, inverse);
        link(inverse, type);
      }
    }
    return new Set(reversed.keys());
  }
  const { root, relations, truncated, ontology } = loadOntologyNeighborhood(scope, entityId, {
    packageId, depth: 8, followTypes: strictTypes, incomingAtRoot,
  });
  const violations = [], uncertain = [];
  if (truncated) uncertain.push({ code: 'TRAVERSAL_LIMIT' });
  for (const relation_type of strictTypes(ontology)) {
    const edges = relations.filter(edge => edge.type === relation_type);
    const reached = new Set([entityId]);
    for (const id of reached) {
      for (const edge of edges) if (edge.source_id === id) reached.add(edge.target_id);
    }
    if (edges.some(edge => reached.has(edge.source_id) && edge.target_id === entityId))
      violations.push({ code: 'CYCLE', relation_type });
  }
  const outgoing = new Map<string, Set<string>>();
  for (const edge of relations) {
    if (edge.source_id !== entityId) continue;
    const targets = outgoing.get(edge.type) ?? new Set<string>();
    targets.add(edge.target_id);
    outgoing.set(edge.type, targets);
  }
  const checked = new Set<string>();
  for (const rule of ontology.relation_types) {
    if (typeof rule === 'string' || !ontologyTypeApplies(relationEndpointTypes(rule).sources, root.type, ontology.classes)) continue;
    const relation_type = definitionName(rule).trim().toUpperCase();
    const targets = new Set(outgoing.get(relation_type));
    for (const conflict of listValue(rule.conflictsWith)) {
      const other = conflict.trim().toUpperCase();
      const relation_types = [relation_type, other].sort();
      const pair = JSON.stringify(relation_types);
      if (other === relation_type || checked.has(pair)) continue;
      checked.add(pair);
      for (const target_id of targets) {
        if (outgoing.get(other)?.has(target_id)) violations.push({ code: 'CONFLICT', relation_types, target_id });
      }
    }
    // Conflicts and cycles use stored direction. Counts also include the reverse assertions.
    for (const edge of relations) {
      if (edge.target_id === entityId && reversed.get(edge.type)?.has(relation_type)) targets.add(edge.source_id);
    }
    if (typeof rule.minCount === 'number' && targets.size < rule.minCount)
      uncertain.push({ code: 'MIN_COUNT', relation_type, count: targets.size, limit: rule.minCount });
    if (typeof rule.maxCount === 'number' && targets.size > rule.maxCount)
      violations.push({ code: 'MAX_COUNT', relation_type, count: targets.size, limit: rule.maxCount });
  }
  return { entity_id: entityId, ontology_version: ontology.version, read_only: true, violations, uncertain };
}

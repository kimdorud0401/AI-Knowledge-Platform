export type Definition = string | Record<string, unknown>;
export type DefinitionKind = 'classes' | 'properties' | 'relation_types' | 'constraints';
export type Vocabulary = Partial<Record<DefinitionKind, Definition[]>>;

export const definitionName = (item: Definition): string => typeof item === 'string' ? item : String(item.name ?? item.id ?? item.relation_type ?? item.property ?? item.class ?? item.type ?? '');
export const classificationRelation = 'NARROWER_THAN_CONCEPT';
export function diagnoseCycles(item: Definition): boolean {
  const acyclic = typeof item === 'string' ? undefined : item.acyclic;
  return acyclic === undefined ? definitionName(item).trim().toUpperCase() === classificationRelation : acyclic === true;
}
export const listValue = (value: unknown): string[] => Array.isArray(value) ? value.map(String) : typeof value === 'string' && value ? [value] : [];
const classReferences = (value: unknown) => listValue(value).map(name => name.trim()).filter(Boolean);
export const directParents = (item: Definition): string[] => typeof item === 'string' ? [] : classReferences(item.subClassOf);

const sourceTypes = (item: Record<string, unknown>) => item.domain ?? item.source_types ?? item.sourceTypes ?? item.source_type;
export const definitionSources = (item: Definition) => typeof item === 'string' ? [] : classReferences(sourceTypes(item) ?? item.entity_types ?? item.entity_type ?? item.class ?? item.class_name);
export const definitionTargets = (item: Definition) => typeof item === 'string' ? [] : classReferences(item.range ?? item.target_types ?? item.targetTypes ?? item.target_type);

export function relationEndpointTypes(item: Record<string, unknown>) {
  return { sources: classReferences(sourceTypes(item)), targets: definitionTargets(item) };
}

export function ontologyConnections(vocabulary: Vocabulary, limit = Infinity) {
  const names = new Set((vocabulary.classes || []).map(definitionName));
  const edges: Array<{ source: string; target: string; definition: Definition }> = [];
  for (const definition of vocabulary.relation_types || []) {
    for (const source of new Set(definitionSources(definition))) for (const target of new Set(definitionTargets(definition))) {
      if (names.has(source) && names.has(target)) {
        if (edges.length >= limit) throw new RangeError('Ontology graph connection limit exceeded');
        edges.push({ source, target, definition });
      }
    }
  }
  return edges;
}

export interface GraphifyVisualization {
  html: string;
  graph: {
    directed: true; multigraph: true; graph: Record<string, unknown>;
    nodes: Array<Record<string, unknown> & { id: string }>;
    links: Array<Record<string, unknown> & { source: string; target: string }>;
  };
  unlinked_relations: number;
  version: string;
}

export type GraphifyInput = GraphifyVisualization['graph'] & { unlinked_relations: number };

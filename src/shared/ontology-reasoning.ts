export const reasoningPredicates = ['rdfs:subClassOf', 'rdfs:subPropertyOf', 'rdfs:domain', 'rdfs:range',
  'owl:equivalentClass', 'owl:equivalentProperty', 'owl:inverseOf', 'owl:disjointWith'] as const;
export type ReasoningPredicate = typeof reasoningPredicates[number];

/** A simulation of the saved schema, never a collection of verified facts. */
export interface OntologyReasoning {
  ontology_version: string;
  inferred: Array<{ source: string; predicate: ReasoningPredicate; target: string }>;
  warnings: string[];
  truncated: boolean;
}

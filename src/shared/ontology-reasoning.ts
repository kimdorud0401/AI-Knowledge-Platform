/** A simulation of the saved schema, never a collection of verified facts. */
export interface OntologyReasoning {
  ontology_version: string;
  inferred: Array<{ source: string; predicate: string; target: string }>;
  warnings: string[];
  truncated: boolean;
}

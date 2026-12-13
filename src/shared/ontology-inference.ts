interface InferenceFact {
  source_id: string;
  source_name: string;
  target_id: string;
  target_name: string;
  type: string;
  label: string;
  evidence_ids: string[];
  valid_from: string | null;
  valid_to: string | null;
}

export interface InferencePremise extends InferenceFact {
  id: string;
}

export interface InferenceConclusion extends InferenceFact {
  rule: 'direct' | 'inverseOf' | 'symmetric' | 'transitive' | 'propertyChain';
  ontology_version: string;
  premises: InferencePremise[];
  conflict: boolean;
  alternative_proofs?: InferenceProof[];
}

export type InferenceProof = Pick<InferenceConclusion,
  'rule' | 'premises' | 'valid_from' | 'valid_to' | 'evidence_ids'
>;

export interface OntologyInference {
  entity_id: string;
  ontology_version: string;
  read_only: true;
  truncated: boolean;
  items: InferenceConclusion[];
}

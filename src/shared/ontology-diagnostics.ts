export interface OntologyEntityDiagnostic {
  entity_id: string;
  name: string;
  type: string;
  errors: string[];
  warnings: string[];
}

export interface OntologyEntityDiagnosticsPage {
  items: OntologyEntityDiagnostic[];
  checked: number;
  cursor: string | null;
  ontology_version: string;
  read_only: true;
}

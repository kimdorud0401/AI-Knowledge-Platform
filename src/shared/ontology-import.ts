import type { Definition } from './ontology-graph.js';

export interface ImportDefinitions {
  classes: Definition[];
  properties: Definition[];
  relation_types: Definition[];
  constraints: Definition[];
}

export interface OntologyImport {
  definitions: ImportDefinitions;
  source_iri?: string;
  source_version?: string;
  warnings: string[];
}

export interface ImportPreview extends OntologyImport {
  package_id: string;
  version: string;
  preview_id: string;
  conflicts: string[];
  unchanged: number;
}

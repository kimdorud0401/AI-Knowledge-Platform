import type { ImportDefinitions, OntologyImport } from '../shared/ontology-import.js';
import { sha256 } from './id.js';
import { getReadOnlyOntology, OntologyError } from './ontology.js';
import { ontologyJsonLd, projectOntologyJsonLd } from './ontology-jsonld.js';
import { canonicalJson } from './supplychain.js';

const portable = 'paikp:portable';
type JsonObject = Record<string, unknown>;
const isObject = (value: unknown): value is JsonObject =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function invalid(): never {
  throw new OntologyError(422, 'INVALID_ONTOLOGY_IMPORT', '지원하지 않는 파일 형식이거나 온톨로지 그래프와 복원 정보가 일치하지 않습니다.');
}

const forbiddenKeys = new Set([
  'proto', 'prototype', 'constructor', 'tool', 'tools', 'toolaliases', 'coretool', 'targettool',
  'presetarguments', 'presetargs', 'permissions', 'acl', 'roles', 'principals', 'principalid',
  'users', 'userid', 'tenantid', 'createdby', 'approvalid', 'sessionid', 'authorization', 'cookie',
]);

function checkNested(value: unknown, depth = 0) {
  if (depth > 64) invalid();
  if (Array.isArray(value)) {
    for (const child of value) checkNested(child, depth + 1);
  } else if (isObject(value)) {
    for (const [key, child] of Object.entries(value)) {
      const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, '');
      if (forbiddenKeys.has(normalized) || /(?:secret|password|passwd|token|apikey|privatekey|credentials?)/.test(normalized)) invalid();
      if (['$ref', '$dynamicRef', '$recursiveRef'].includes(key) && (typeof child !== 'string' || !child.startsWith('#'))) invalid();
      checkNested(child, depth + 1);
    }
  }
}

const fields = new Set([
  'name', 'id', 'iri', 'label', 'title', 'description', 'comment', 'aliases', 'synonyms', 'search_terms', 'searchTerms',
  'subClassOf', 'disjointWith', 'domain', 'range', 'source_types', 'sourceTypes', 'source_type', 'target_types',
  'targetTypes', 'target_type', 'entity_type', 'entity_types', 'class', 'class_name', 'property', 'relation_type',
  'relationType', 'predicate', 'value_type', 'required', 'required_properties', 'nullable', 'schema', 'json_schema',
  'minCount', 'maxCount', 'inverse_label', 'allow_self', 'disallow_self', 'acyclic', 'symmetric', 'transitive',
  'inverseOf', 'propertyChain', 'conflictsWith', 'auto_extract', 'kind', 'type', 'subject', 'target', 'constraint',
]);

function checkDefinitions(value: unknown): asserts value is ImportDefinitions {
  const kinds = ['classes', 'properties', 'relation_types', 'constraints'];
  if (!isObject(value) || Object.keys(value).length !== kinds.length) invalid();
  for (const kind of kinds) {
    const items = value[kind];
    if (!Array.isArray(items) || items.length > 500) invalid();
    for (const item of items) {
      if (typeof item === 'string' && item.trim()) continue;
      if (!isObject(item) || !Object.keys(item).length) invalid();
      for (const [field, entry] of Object.entries(item)) {
        if (!fields.has(field)) invalid();
        if (field === 'schema' || field === 'json_schema') checkNested(entry);
        else if (isObject(entry) || (Array.isArray(entry) && !entry.every(v => typeof v === 'string'))) invalid();
      }
    }
  }
}

function checksum(file: unknown, definitions: unknown) {
  // Omit undefined projection fields just as the HTTP JSON serializer does.
  return sha256(canonicalJson(JSON.parse(JSON.stringify({ file, version: 1, definitions }))));
}

export function portableOntologyJsonLd(tenantId: string, packageId?: string) {
  const effective = getReadOnlyOntology(tenantId, packageId);
  const file = ontologyJsonLd({ ...effective, version: effective.version }, tenantId, packageId);
  const state = effective.pack_state ?? effective.extension_state;
  if (!isObject(state)) invalid();
  const { classes, properties, relation_types, constraints } = state;
  const definitions = { classes, properties, relation_types, constraints };
  checkDefinitions(definitions);
  file['@graph'][0][portable] = {
    '@type': '@json', '@value': { version: 1, definitions, sha256: checksum(file, definitions) },
  };
  return file;
}

export function readPortableOntology(document: unknown): OntologyImport | undefined {
  if (!isObject(document)) return;
  const graph = document['@graph'];
  if (!Array.isArray(graph) || !graph.some(node => isObject(node) && Object.hasOwn(node, portable))) return;
  const [node, ...rest] = graph;
  if (!isObject(node) || node['@type'] !== 'owl:Ontology' || rest.some(item => !isObject(item) || Object.hasOwn(item, portable))) invalid();
  const { [portable]: metadata, ...ontology } = node;
  const source_iri = ontology['@id'], source_version = ontology['owl:versionInfo'];
  if (typeof source_iri !== 'string' || !/^urn:paikp:ontology:[a-f0-9]{64}$/.test(source_iri)
    || typeof source_version !== 'string' || !source_version.trim()) invalid();
  if (!isObject(metadata) || metadata['@type'] !== '@json' || Object.keys(metadata).length !== 2) invalid();
  const payload = metadata['@value'];
  if (!isObject(payload) || payload.version !== 1 || Object.keys(payload).length !== 3) invalid();
  const { definitions } = payload;
  checkDefinitions(definitions);
  if (payload.sha256 !== checksum({ ...document, '@graph': [ontology, ...rest] }, definitions)) invalid();
  // The checksum can be recomputed by the sender. Independently project the
  // selected definitions and match them against the graph including inherited terms.
  const expected = projectOntologyJsonLd({ ...definitions, version: source_version }, source_iri);
  if (canonicalJson(document['@context']) !== canonicalJson(expected['@context'])) invalid();
  const counts = new Map<string, number>();
  const ids = new Set<string>();
  const inheritedProperties = new Set<unknown>();
  for (const entry of [ontology, ...rest]) {
    if (!isObject(entry)) invalid();
    const iri = entry['@id'];
    if (iri !== undefined) {
      if (typeof iri !== 'string' || ids.has(iri)) invalid();
      ids.add(iri);
      if (entry['@type'] === 'owl:DatatypeProperty') inheritedProperties.add(iri);
    }
    const key = canonicalJson(entry);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  for (const entry of expected['@graph']) inheritedProperties.delete(entry['@id']);
  const warnings = new Set(['상속된 정의는 가져오지 않습니다. JSON Schema 등 표준 그래프에 표현되지 않는 내용은 파일의 복원 정보에서 가져오므로 변경 사항을 확인하세요.']);
  for (const entry of expected['@graph']) {
    const key = canonicalJson(JSON.parse(JSON.stringify(entry)));
    const count = counts.get(key);
    if (!count) {
      // Inherited nullable or array fields suppress the generated required count.
      const path = entry['sh:path'];
      if (entry['sh:minCount'] !== 1 || !isObject(path) || !inheritedProperties.has(path['@id'])) invalid();
      warnings.add('상속된 속성의 필수 여부를 표준 그래프로 확인할 수 없습니다. 복원 정보의 필수 속성을 확인하세요.');
      continue;
    }
    counts.set(key, count - 1);
  }
  return { definitions, warnings: [...warnings], source_iri, source_version };
}

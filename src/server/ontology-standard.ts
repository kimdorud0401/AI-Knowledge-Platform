import jsonld from 'jsonld';
import type { OntologyImport } from '../shared/ontology-import.js';
import { CORE_CLASSES, CORE_RELATION_TYPES, OntologyError } from './ontology.js';

const OWL = 'http://www.w3.org/2002/07/owl#';
const RDFS = 'http://www.w3.org/2000/01/rdf-schema#';
const SKOS = 'http://www.w3.org/2004/02/skos/core#';
const XSD = 'http://www.w3.org/2001/XMLSchema#';
const RDF = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';
const SH = 'http://www.w3.org/ns/shacl#';
const PAIKP = 'urn:paikp:vocab:';

const supported = new Set([
  ...['Class', 'Ontology', 'versionInfo', 'versionIRI', 'DatatypeProperty', 'ObjectProperty', 'SymmetricProperty',
    'TransitiveProperty', 'inverseOf', 'unionOf', 'disjointWith', 'propertyChainAxiom'].map(key => OWL + key),
  ...['Class', 'label', 'comment', 'domain', 'range', 'subClassOf', 'seeAlso'].map(key => RDFS + key),
  ...['Concept', 'ConceptScheme', 'prefLabel', 'altLabel', 'definition', 'inScheme', 'broader'].map(key => SKOS + key),
  ...['PropertyShape', 'NodeShape', 'path', 'property', 'class', 'or', 'targetClass', 'targetSubjectsOf',
    'targetObjectsOf', 'minCount', 'maxCount', 'datatype', 'deactivated'].map(key => SH + key),
  RDF + 'Property', RDF + 'first', RDF + 'rest', PAIKP + 'name', PAIKP + 'sourceIRI', PAIKP + 'inverseLabel',
  '@id', '@type', '@graph',
]);

// Flattening merges repeated subjects and assigns IDs to inline blank nodes.
interface Node { '@id': string; '@type'?: string[]; [predicate: string]: unknown }
interface Value { '@id'?: string; '@value'?: unknown; '@list'?: Value[] }
interface EndpointConstraint extends Record<string, unknown> { relation_type: string }
interface Term extends Record<string, unknown> { name: string; iri: string }
const values = (node: Node, predicate: string) => (node[predicate] ?? []) as Value[];
const hasType = (node: Node, type: string) => node['@type']?.includes(type);
const labels = (node: Node, predicate: string) => values(node, predicate)
  .map(v => v['@value']).filter((v): v is string => typeof v === 'string' && !!v.trim()).map(v => v.trim());

function invalid(message: string): never {
  throw new OntologyError(422, 'INVALID_ONTOLOGY_IMPORT', message);
}

function id(value: Value) {
  return value['@id'] || invalid('An IRI reference is required.');
}

function single(node: Node, predicate: string): Value | undefined {
  const entries = values(node, predicate);
  if (entries.length > 1) invalid('Multiple values cannot be combined for ' + predicate);
  return entries[0];
}

function datatype(value: Value): string {
  const iri = id(value);
  switch (iri) {
    case XSD + 'string': return 'string';
    case XSD + 'integer': return 'integer';
    case XSD + 'boolean': return 'boolean';
    case XSD + 'decimal':
    case XSD + 'float':
    case XSD + 'double': return 'number';
    default: return invalid('Unsupported datatype ' + iri);
  }
}

function count(node: Node, key: string) {
  const entry = single(node, SH + key);
  if (!entry) return;
  const raw = entry['@value'];
  const value = typeof raw === 'string' && /^\+?\d+$/.test(raw) ? Number(raw) : raw;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) invalid('Invalid sh:' + key);
  return value;
}

function assign(field: Term | EndpointConstraint, key: string, value: string | number | string[] | undefined) {
  if (value === undefined) return;
  const old = field[key];
  if (old === undefined) field[key] = value;
  else if (Array.isArray(old) && Array.isArray(value) && old.length === value.length && old.every(v => value.includes(v))) return;
  else if (old !== value) invalid((field.name ?? field.relation_type) + '의 ' + key + ' 정의가 서로 충돌합니다.');
}

function term(node: Node): Term {
  const iri = node['@id'];
  const name = labels(node, PAIKP + 'name')[0] || iri.split(/[/#:]/).at(-1);
  if (!name || iri.startsWith('_:')) invalid('Definitions need a named IRI.');
  const names = [...labels(node, SKOS + 'prefLabel'), ...labels(node, RDFS + 'label')];
  const label = names[0];
  names.push(...labels(node, SKOS + 'altLabel'));
  const aliases = [...new Set(names.filter(n => n !== label && n !== name))];
  const description = labels(node, RDFS + 'comment')[0] || labels(node, SKOS + 'definition')[0];
  const original = single(node, PAIKP + 'sourceIRI');
  return { iri: original ? id(original) : iri, name, ...(label && { label }), ...(aliases.length && { aliases }), ...(description && { description }) };
}

export async function readStandardOntology(document: unknown): Promise<OntologyImport> {
  if (!document || typeof document !== 'object') invalid('Expected a local JSON-LD document.');
  let remaining = 60_000;
  function checkInput(value: unknown, depth: number) {
    if (depth > 64 || --remaining < 0) invalid('The JSON-LD document exceeds the nesting or value limit.');
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value) && value.length > 5000) invalid('Too many JSON-LD entries.');
    for (const [key, child] of Object.entries(value)) {
      if (key === '@import' || (key === '@context' && [child].flat().some(c => typeof c === 'string'))) {
        invalid('Remote JSON-LD contexts are disabled.');
      }
      checkInput(child, depth + 1);
    }
  }
  checkInput(document, 0);
  if (Buffer.byteLength(JSON.stringify(document)) > 2 * 1024 * 1024) invalid('JSON-LD document exceeds 2 MiB.');
  const options = {
    safe: true,
    documentLoader: async () => invalid('Remote contexts are disabled.'),
  };
  const flattened = await jsonld.flatten(document, undefined, options)
    .catch(() => invalid('Invalid JSON-LD. Use only inline contexts and absolute IRIs.'));
  if (!Array.isArray(flattened)) invalid('Expected a flattened graph.');
  const warnings = new Set<string>();
  const nodes: Node[] = [];
  for (const node of flattened) {
    nodes.push(node);
    if (node['@graph']) {
      warnings.add('이름이 있는 그래프의 내용을 하나의 온톨로지로 합칩니다.');
      nodes.push(...node['@graph']);
    }
  }
  if (nodes.length > 5000) invalid('The graph exceeds 5000 nodes.');
  const graph = new Map(nodes.map(n => [n['@id'], n]));
  const relations = new Map<string, Term>();
  const properties = new Map<string, Term>();
  const classes = new Map<string, Term>();
  if (graph.size !== nodes.length) invalid('The same subject occurs in multiple graphs.');
  const headers = nodes.filter(n => hasType(n, OWL + 'Ontology'));
  if (headers.length > 1) invalid('Expected at most one owl:Ontology.');
  const source = headers[0];
  const deactivated = new Set<string>();
  for (const node of nodes) {
    const iri = node['@id'];
    for (const key of [...Object.keys(node), ...node['@type'] ?? []]) {
      if (!supported.has(key)) warnings.add('지원하지 않는 유형 또는 술어를 제외했습니다. ' + key);
    }
    const disabled = single(node, SH + 'deactivated');
    if (disabled) {
      const value = disabled['@value'];
      if (value === true || value === 'true' || value === '1') {
        deactivated.add(iri);
        warnings.add('비활성화된 SHACL 제약(sh:deactivated)을 제외했습니다.');
      } else if (value !== false && value !== 'false' && value !== '0') invalid('Invalid sh:deactivated.');
    }
    const range = single(node, RDFS + 'range')?.['@id'];
    if (hasType(node, OWL + 'DatatypeProperty') || (hasType(node, RDF + 'Property') && range?.startsWith(XSD))) {
      properties.set(iri, term(node));
    } else if (hasType(node, RDF + 'Property') || ['ObjectProperty', 'TransitiveProperty', 'SymmetricProperty']
      .some(type => hasType(node, OWL + type))) {
      relations.set(iri, term(node));
    }
    if (node[OWL + 'unionOf']) {
      if (!iri.startsWith('_:')) warnings.add('owl:unionOf 합집합은 정의역과 치역에서만 사용하고 별도 클래스로 가져오지 않습니다. ' + iri);
      continue;
    }
    if (hasType(node, SKOS + 'Concept')) warnings.add('SKOS 개념은 클래스로, 상위 개념 연결은 상속 관계로 변환합니다.');
    if (hasType(node, OWL + 'Class') || hasType(node, RDFS + 'Class') || hasType(node, SKOS + 'Concept')) {
      classes.set(node['@id'], term(node));
    }
  }
  let references = 0;
  // The platform exports a separate glossary. Only link generated terms to
  // their scoped classes, since rdfs:seeAlso does not imply equivalence.
  if (source?.['@id'].startsWith('urn:paikp:ontology:')) {
    const scope = source['@id'];
    for (const [iri, concept] of classes) {
      if (!iri.startsWith(scope + ':term:')) continue;
      const target = single(graph.get(iri)!, RDFS + 'seeAlso')?.['@id'];
      const item = target?.startsWith(scope + ':class:') && classes.get(target);
      if (!item) invalid('Missing glossary class.');
      const aliases = (concept.aliases as string[] ?? []).filter(n => n !== item.name);
      if (aliases.length) item.aliases = aliases;
      classes.delete(iri);
    }
  }
  function list(value: Value): Value[] {
    if (value['@list']) {
      references += value['@list'].length;
      if (references > 20_000 || !value['@list'].length) invalid('Empty or oversized list.');
      return value['@list'];
    }
    const result: Value[] = [];
    const visited = new Set<string>();
    let cursor = id(value);
    while (cursor !== RDF + 'nil') {
      const node = graph.get(cursor);
      if (!node || visited.has(cursor) || ++references > 20_000) invalid('Invalid or cyclic RDF list.');
      visited.add(cursor);
      result.push(single(node, RDF + 'first') || invalid('Missing rdf:first.'));
      cursor = id(single(node, RDF + 'rest') || invalid('Missing rdf:rest.'));
    }
    if (!result.length) invalid('Empty RDF list.');
    return result;
  }
  function relationName(value: Value) {
    const iri = id(value);
    return relations.get(iri)?.name || CORE_RELATION_TYPES.find(name => name === iri.split(/[/#:]/).at(-1))
      || invalid('Undeclared relation ' + iri);
  }
  function className(value: Value): string {
    const iri = id(value);
    if (iri === OWL + 'Thing') return 'Entity';
    return classes.get(iri)?.name || CORE_CLASSES.find(name => name === iri.split(/[/#:]/).at(-1))
      || invalid('Undeclared class ' + iri);
  }
  for (const node of nodes) {
    const iri = node['@id'];
    const relation = relations.get(iri);
    const field = properties.get(iri) ?? relation;
    if (field) {
      warnings.add('정의역과 치역은 값 검증에 사용합니다. OWL 추론 결과와 XSD 숫자 정밀도가 원본과 다를 수 있습니다.');
      for (const key of ['domain', 'range']) {
        const target = single(node, RDFS + key);
        if (!target) continue;
        if (!relation && key === 'range') {
          field.value_type = datatype(target);
          continue;
        }
        const expression = graph.get(id(target));
        const union = expression && single(expression, OWL + 'unionOf');
        field[key] = union ? list(union).map(className) : [className(target)];
      }
    }
    if (relation) {
      const inverse = single(node, OWL + 'inverseOf');
      if (inverse) relation.inverseOf = relationName(inverse);
      const inverseLabel = labels(node, PAIKP + 'inverseLabel')[0];
      if (inverseLabel) relation.inverse_label = inverseLabel;
      if (hasType(node, OWL + 'SymmetricProperty')) relation.symmetric = true;
      if (hasType(node, OWL + 'TransitiveProperty')) relation.transitive = true;
      const chain = single(node, OWL + 'propertyChainAxiom');
      if (chain) {
        const steps = list(chain);
        if (steps.length !== 2) invalid('Only two-step property chains are supported.');
        relation.propertyChain = steps.map(relationName);
      }
    }
    const item = classes.get(iri);
    if (!item) continue;
    const parents = [...values(node, RDFS + 'subClassOf'), ...values(node, SKOS + 'broader')].map(className);
    const disjoint = values(node, OWL + 'disjointWith').map(className);
    if (parents.length) item.subClassOf = [...new Set(parents)];
    if (disjoint.length) item.disjointWith = disjoint;
  }
  function allowedClasses(shape: Node) {
    const direct = single(shape, SH + 'class');
    const or = single(shape, SH + 'or');
    if (direct && or) invalid('Cannot combine sh:class with sh:or.');
    if (direct) return [className(direct)];
    if (or) return list(or).map(v => {
      const option = graph.get(id(v)) || invalid('Missing sh:or member.');
      return className(single(option, SH + 'class') || invalid('Only sh:class alternatives are supported.'));
    });
  }

  function applyShape(shape: Node, targets: string[]) {
    if (deactivated.has(shape['@id'])) return;
    const path = id(single(shape, SH + 'path') || invalid('Missing sh:path.'));
    const type = single(shape, SH + 'datatype');
    const range = allowedClasses(shape);
    const min = count(shape, 'minCount'), max = count(shape, 'maxCount');
    if (min !== undefined && max !== undefined && min > max) invalid('sh:minCount exceeds sh:maxCount.');
    if (!properties.has(path) && !relations.has(path)) {
      const item = term(graph.get(path) ?? { '@id': path });
      if (type) properties.set(path, item);
      else if (range) relations.set(path, item);
      else invalid('Undeclared sh:path ' + path);
    }
    warnings.add('SHACL 대상은 정의역으로 변환합니다. 속성값은 하나만 허용하며 관계 수는 확인 가능한 사실로 계산합니다.');
    const field = properties.get(path);
    if (field) {
      if (range || (min ?? 0) > 1 || max === 0) invalid('Unsupported scalar property shape ' + path);
      assign(field, 'domain', targets);
      if (type) assign(field, 'value_type', datatype(type));
      if (min === 1) field.required = true;
    } else {
      if (type) invalid('Cannot use sh:datatype on an object property.');
      const relation = relations.get(path)!;
      assign(relation, 'domain', targets);
      assign(relation, 'range', range);
      assign(relation, 'minCount', min);
      assign(relation, 'maxCount', max);
    }
  }

  const endpoints = new Map<string, EndpointConstraint>();
  for (const shape of nodes) {
    if (deactivated.has(shape['@id'])) continue;
    const targets = values(shape, SH + 'targetClass').map(className);
    if (targets.length) {
      if (shape[SH + 'path']) applyShape(shape, targets);
      else if (shape[SH + 'class'] || shape[SH + 'or'])
        warnings.add('sh:targetClass 노드 자체의 sh:class 또는 sh:or 제약은 가져오지 않습니다. ' + targets.join(', '));
      for (const property of values(shape, SH + 'property')) {
        applyShape(graph.get(id(property)) || invalid('Missing referenced property shape.'), targets);
      }
    }
    for (const [predicate, endpoint] of [['targetSubjectsOf', 'domain'], ['targetObjectsOf', 'range']]) {
      for (const target of values(shape, SH + predicate)) {
        const allowed = allowedClasses(shape) || invalid('Expected class constraint on sh:' + predicate);
        const name = relationName(target);
        const constraint = endpoints.get(name) ?? { relation_type: name };
        assign(constraint, endpoint, allowed);
        endpoints.set(name, constraint);
      }
    }
  }

  const constraints = [...endpoints.values()];
  if (!classes.size && !properties.size && !relations.size && !constraints.length) invalid('No supported ontology definitions.');
  return {
    definitions: { classes: [...classes.values()], properties: [...properties.values()], relation_types: [...relations.values()], constraints },
    source_iri: source?.['@id'], source_version: source && (labels(source, OWL + 'versionInfo')[0] || single(source, OWL + 'versionIRI')?.['@id']),
    warnings: [...warnings],
  };
}

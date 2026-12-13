import { definitionName, relationEndpointTypes } from '../shared/ontology-graph.js';
import { sha256 } from './id.js';
import type { OntologyItem, OntologyState } from './ontology.js';

const context = {
  '@version': 1.1,
  sh: 'http://www.w3.org/ns/shacl#',
  xsd: 'http://www.w3.org/2001/XMLSchema#',
  skos: 'http://www.w3.org/2004/02/skos/core#',
  owl: 'http://www.w3.org/2002/07/owl#',
  rdfs: 'http://www.w3.org/2000/01/rdf-schema#',
  paikp: 'urn:paikp:vocab:',
};

type Node = Record<string, unknown>;
const literal = (value: unknown) => typeof value === 'string' && value.trim() ? value.trim() : undefined;

function strings(value: unknown) {
  return (Array.isArray(value) ? value : [value]).map(literal).filter((v): v is string => !!v);
}

function datatype(type: unknown) {
  switch (type) {
    case 'string[]':
    case 'string': return { '@id': 'xsd:string' };
    case 'integer': return { '@id': 'xsd:integer' };
    case 'number': return { '@id': 'xsd:double' };
    case 'boolean': return { '@id': 'xsd:boolean' };
  }
}

function count(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function definition(item: OntologyItem) {
  const fields: Node = typeof item === 'string' ? {} : item;
  const name = definitionName(item).trim();
  const label = literal(fields.label) ?? literal(fields.title) ?? name;
  const source = literal(fields.iri);
  return { name, fields, labels: {
    'paikp:name': name, 'rdfs:label': label, ...(source && { 'paikp:sourceIRI': { '@id': source } }),
  } };
}

export function ontologyJsonLd(ontology: OntologyState & { version: unknown }, tenantId: string, packageId?: string) {
  const scope = 'urn:paikp:ontology:' + sha256(JSON.stringify([tenantId, packageId]));
  return projectOntologyJsonLd(ontology, scope);
}

export function projectOntologyJsonLd(ontology: Omit<OntologyState, 'tool_aliases'> & { version: unknown }, scope: string) {
  const id = (kind: string, name: string) => scope + ':' + kind + ':' + sha256(JSON.stringify(name));
  const possiblyEmpty = new Set<string>();
  for (const item of ontology.properties) {
    const { name, fields } = definition(item);
    if (fields.nullable === true || fields.value_type === 'string[]') possiblyEmpty.add(name);
  }
  const graph: Node[] = [{
    '@id': scope, '@type': 'owl:Ontology', 'owl:versionInfo': literal(ontology.version),
    'rdfs:comment': '정의 전용. Entity는 공통 상위 클래스. SKOS 상위 용어는 명시된 부모만 반영. '
      + 'OWL 추론은 근거와 권한, 기간, 탐색 한도를 재현하지 않음. SHACL은 제공한 데이터만 검사. '
      + 'number는 xsd:double, string[]는 반복 문자열(순서와 중복 손실). null과 빈 배열은 필수 검사 생략. '
      + '독립 관계 제약은 출발·도착 타입만 각각 검사. '
      + 'JSON Schema, 그 밖의 독립 제약, 순환·자기 참조·상충 검사와 관계 자체의 속성 제약은 생략.',
  }];
  const propertyRef = (name: string) => ({ '@id': id('property', name) });
  const classRef = (name: string) => ({ '@id': id('class', name) });
  const termRef = (name: string) => ({ '@id': id('term', name) });
  const scheme = { '@id': scope + ':glossary' };
  graph.push({ ...scheme, '@type': 'skos:ConceptScheme' });
  for (const item of ontology.classes) {
    const { name, fields, labels } = definition(item);
    const parents = strings(fields.subClassOf);
    required([name], fields);
    graph.push({
      ...classRef(name), '@type': 'owl:Class', ...labels,
      'rdfs:subClassOf': !parents.length && name !== 'Entity' ? [classRef('Entity')] : parents.map(classRef),
      'owl:disjointWith': strings(fields.disjointWith).map(classRef),
    });
    const aliases = [name, ...strings(fields.aliases), ...strings(fields.synonyms)];
    graph.push({
      ...termRef(name), '@type': 'skos:Concept', 'skos:inScheme': scheme, 'rdfs:seeAlso': classRef(name),
      'skos:prefLabel': labels['rdfs:label'],
      'skos:altLabel': [...new Set(aliases)].filter(alias => alias !== labels['rdfs:label']),
      'skos:broader': parents.map(termRef),
    });
  }
  const relationRef = (name: string) => ({ '@id': id('relation', name.toUpperCase()) });

  function union(types: string[]) {
    if (types.length < 2) return types.length ? classRef(types[0]) : undefined;
    return { '@type': 'owl:Class', 'owl:unionOf': { '@list': types.map(classRef) } };
  }

  function allowedClasses(types: string[]): Node {
    if (!types.length) return {};
    if (types.length === 1) return { 'sh:class': classRef(types[0]) };
    return { 'sh:or': { '@list': types.map(type => ({ 'sh:class': classRef(type) })) } };
  }

  function shape(domains: string[], path: Node, constraints: Node) {
    if (Object.values(constraints).every(v => v === undefined)) return;
    graph.push({
      '@type': 'sh:PropertyShape', 'sh:targetClass': (domains.length ? domains : ['Entity']).map(classRef),
      'sh:path': path, ...constraints,
    });
  }

  function required(domains: string[], fields: Node) {
    for (const name of strings(fields.required_properties ?? fields.required)) {
      if (!possiblyEmpty.has(name)) shape(domains, propertyRef(name), { 'sh:minCount': 1 });
    }
  }

  for (const item of ontology.constraints) {
    if (typeof item === 'string') continue;
    const relation = literal(item.relation_type ?? item.relationType);
    if (relation) {
      const { sources, targets } = relationEndpointTypes(item);
      if (sources.length) graph.push({
        '@type': 'sh:NodeShape', 'sh:targetSubjectsOf': relationRef(relation), ...allowedClasses(sources),
      });
      if (targets.length) graph.push({
        '@type': 'sh:NodeShape', 'sh:targetObjectsOf': relationRef(relation), ...allowedClasses(targets),
      });
      continue;
    }
    const domain = literal(item.entity_type ?? item.class ?? item.class_name);
    if (domain || literal(item.target ?? item.subject)?.toLowerCase() === 'entity') {
      required(domain ? [domain] : [], item);
    }
  }

  for (const item of ontology.properties) {
    const { name, fields, labels } = definition(item);
    const domains = strings(fields.domain ?? fields.entity_types ?? fields.entity_type);
    const range = datatype(fields.value_type);
    shape(domains, propertyRef(name), {
      'sh:datatype': range, 'sh:minCount': fields.required === true && !possiblyEmpty.has(name) ? 1 : undefined,
    });
    graph.push({
      'rdfs:range': range, ...propertyRef(name), '@type': 'owl:DatatypeProperty', ...labels, 'rdfs:domain': union(domains),
    });
  }
  for (const item of ontology.relation_types) {
    const { name, fields, labels } = definition(item);
    const { sources, targets } = relationEndpointTypes(fields);
    shape(sources, relationRef(name), {
      'sh:minCount': count(fields.minCount), 'sh:maxCount': count(fields.maxCount),
      ...allowedClasses(targets),
    });
    const types = ['owl:ObjectProperty'];
    if (fields.symmetric === true) types.push('owl:SymmetricProperty');
    if (fields.transitive === true) types.push('owl:TransitiveProperty');
    const inverse = literal(fields.inverseOf);
    const chain = strings(fields.propertyChain);
    graph.push({
      ...relationRef(name), '@type': types, ...labels, 'paikp:inverseLabel': literal(fields.inverse_label),
      'rdfs:domain': union(sources), 'rdfs:range': union(targets),
      'owl:inverseOf': inverse && relationRef(inverse),
      'owl:propertyChainAxiom': chain.length === 2 ? { '@list': chain.map(relationRef) } : undefined,
    });
  }
  return { '@context': context, '@graph': graph };
}

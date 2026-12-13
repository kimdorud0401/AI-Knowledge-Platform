import { expect, test } from 'vitest';
import { ontologyJsonLd } from './ontology-jsonld.js';
import { readStandardOntology } from './ontology-standard.js';

const owl = 'http://www.w3.org/2002/07/owl#';
const rdfs = 'http://www.w3.org/2000/01/rdf-schema#';
const context = {
  '@version': 1.1, owl, rdfs, ex: 'https://example.org/',
  skos: 'http://www.w3.org/2004/02/skos/core#',
  sh: 'http://www.w3.org/ns/shacl#', xsd: 'http://www.w3.org/2001/XMLSchema#',
  parent: { '@id': 'rdfs:subClassOf', '@type': '@id' },
};
const ref = (id: string) => ({ '@id': 'ex:' + id });
const read = (...nodes: object[]) => readStandardOntology({ '@context': context, '@graph': nodes });
const cls = (id: string) => ({ ...ref(id), '@type': 'owl:Class' });

test('local JSON-LD aliases and repeated descriptions resolve to one hierarchy with source IRIs', async () => {
  const result = await read(
    { ...ref('schema'), '@type': 'owl:Ontology', 'owl:versionInfo': '3.0' },
    { ...cls('Cat'), parent: 'ex:Animal', 'owl:disjointWith': ref('Dog') },
    { ...ref('Cat'), 'skos:prefLabel': { '@language': 'ko', '@value': '고양이' }, 'skos:altLabel': '냥이' },
    cls('Animal'), cls('Dog'),
    { ...ref('Kitten'), '@type': 'skos:Concept', 'skos:broader': ref('Cat') },
  );
  expect(result).toMatchObject({ source_iri: 'https://example.org/schema', source_version: '3.0' });
  expect(result.definitions.classes).toEqual(expect.arrayContaining([
    expect.objectContaining({ name: 'Cat', iri: 'https://example.org/Cat', label: '고양이', aliases: ['냥이'],
      subClassOf: ['Animal'], disjointWith: ['Dog'] }),
    expect.objectContaining({ name: 'Kitten', subClassOf: ['Cat'] }),
  ]));
});

test('OWL maps ordered chains, inverse direction, union members, property flags and literal datatypes', async () => {
  const { definitions } = await read(cls('Cat'), cls('Dog'),
    { ...ref('age'), '@type': 'owl:DatatypeProperty', 'rdfs:range': { '@id': 'xsd:integer' }, 'rdfs:domain': ref('Cat') },
    { '@id': '_:pets', '@type': 'owl:Class', 'owl:unionOf': { '@list': [ref('Dog'), ref('Cat')] } },
    { ...ref('knows'), '@type': ['owl:ObjectProperty', 'owl:TransitiveProperty', 'owl:SymmetricProperty'],
      'rdfs:domain': { '@id': '_:pets' }, 'rdfs:range': ref('Dog'), 'owl:inverseOf': ref('knownBy'),
      'owl:propertyChainAxiom': { '@list': [ref('knownBy'), ref('knows')] } },
    { ...ref('knownBy'), '@type': 'owl:ObjectProperty' },
  );
  expect(definitions.properties).toMatchObject([{ name: 'age', value_type: 'integer', domain: ['Cat'] }]);
  expect(definitions.relation_types).toContainEqual(expect.objectContaining({
    name: 'knows', inverseOf: 'knownBy', domain: ['Dog', 'Cat'], range: ['Dog'], symmetric: true, transitive: true,
    propertyChain: ['knownBy', 'knows'],
  }));
});

test('SHACL combines nested and referenced property shapes with declared endpoints and typed counts', async () => {
  const { definitions } = await read(cls('Cat'), cls('Dog'),
    { ...ref('likes'), '@type': 'owl:ObjectProperty' },
    { '@type': 'sh:NodeShape', 'sh:targetClass': ref('Cat'), 'sh:property': [
      { 'sh:path': ref('age'), 'sh:datatype': { '@id': 'xsd:integer' }, 'sh:minCount': 1, 'sh:maxCount': 1 },
      ref('friendsShape'),
    ] },
    { ...ref('friendsShape'), '@type': 'sh:PropertyShape', 'sh:path': ref('likes'),
      'sh:class': ref('Dog'), 'sh:minCount': { '@value': '2', '@type': 'xsd:integer' }, 'sh:maxCount': 4 },
  );
  expect(definitions.properties).toMatchObject([{ name: 'age', value_type: 'integer', domain: ['Cat'], required: true }]);
  expect(definitions.relation_types).toMatchObject([{ name: 'likes', range: ['Dog'], domain: ['Cat'], minCount: 2, maxCount: 4 }]);
});

test('expanded OWL imports stay offline and unrepresentable axioms are visible in preview', async () => {
  const result = await readStandardOntology([
    { '@id': 'urn:test:catalog', '@type': [owl + 'Ontology'], [owl + 'imports']: [{ '@id': 'https://example.org/more' }] },
    { '@id': 'urn:test:Boat', '@type': [rdfs + 'Class'], [owl + 'equivalentClass']: [{ '@id': 'urn:test:Ship' }] },
  ]);
  expect(result.definitions.classes).toMatchObject([{ name: 'Boat' }]);
  expect(result.warnings.join(' ')).toMatch(/equivalentClass/);
  expect(result.warnings.join(' ')).toMatch(/imports/);
});

test('rejects remote or unused scoped contexts, unresolved references, intersections and oversized graphs', async () => {
  for (const document of [
    { '@context': 'https://example.invalid/context', ...cls('Vehicle') },
    { '@context': { ...context, '@import': 'https://example.invalid/import' }, ...cls('Vehicle') },
    { '@context': { ...context, field: { '@id': 'ex:field', '@context': 'file:///etc/hosts' } }, ...cls('Vehicle') },
    { '@context': context, ...cls('Vehicle'), parent: 'ex:Missing' },
    { '@context': context, '@graph': [cls('A'), cls('B'), {
      ...ref('x'), '@type': 'owl:ObjectProperty', 'rdfs:domain': [ref('A'), ref('B')],
    }] },
    { '@context': context, '@graph': Array.from({ length: 5001 }, (_, i) => cls('C' + i)) },
  ]) await expect(readStandardOntology(document)).rejects.toMatchObject({ status: 422, code: 'INVALID_ONTOLOGY_IMPORT' });
});

test('standard export preserves the imported IRI and reuses the linked glossary as aliases', async () => {
  const file = ontologyJsonLd({
    version: '1.0', tool_aliases: {}, properties: [], relation_types: [], constraints: [],
    classes: ['Entity', { name: 'Boat', label: '배', aliases: ['Ship'], iri: 'urn:test:Boat' }],
  }, 'tenant');
  const result = await readStandardOntology(JSON.parse(JSON.stringify(file)));
  expect(result.definitions.classes).toHaveLength(2);
  expect(result.definitions.classes).toContainEqual(expect.objectContaining({
    name: 'Boat', iri: 'urn:test:Boat', label: '배', aliases: ['Ship'],
  }));
});

test('a named ontology graph preserves the header and leaves disabled SHACL shapes inactive', async () => {
  const result = await readStandardOntology({
    '@context': context, ...ref('schema'), '@type': 'owl:Ontology', 'owl:versionIRI': ref('v1'),
    '@graph': [cls('Pet'), { ...ref('code'), '@type': 'owl:DatatypeProperty' },
      { '@type': 'sh:NodeShape', 'sh:targetClass': ref('Pet'), 'sh:property': [
        { 'sh:path': ref('code'), 'sh:minCount': 1, 'sh:deactivated': true },
      ] }],
  });
  expect(result.source_version).toBe('https://example.org/v1');
  expect(result.definitions.properties).toEqual([{ name: 'code', iri: 'https://example.org/code' }]);
  expect(result.warnings.join(' ')).toContain('deactivated');
});

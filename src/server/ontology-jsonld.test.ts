import { expect, it } from 'vitest';
import { ontologyJsonLd } from './ontology-jsonld.js';
import type { OntologyState } from './ontology.js';

function snapshot(changes: Partial<OntologyState>) {
  return { version: '1.0', classes: [], properties: [], relation_types: [], constraints: [], tool_aliases: {}, ...changes };
}

it('keeps class identities stable across versions, scoped to tenant and pack, and labels literal', () => {
  const data = {
    ...snapshot({ classes: [{ name: '문서 /#', label: '@context' }] }),
    created_by: 'secret author',
  };
  const file = ontologyJsonLd(data, 'secret tenant');
  expect(file['@context']).toMatchObject({ '@version': 1.1, owl: 'http://www.w3.org/2002/07/owl#' });
  expect(file['@graph']).toContainEqual(expect.objectContaining({ '@type': 'owl:Ontology', 'owl:versionInfo': '1.0' }));
  const identity = (document: typeof file) => document['@graph'].find(node => node['@type'] === 'owl:Class')?.['@id'];
  const iri = identity(file);
  expect(iri).toMatch(/^urn:[^\s#]+$/);
  expect(file['@graph']).toContainEqual(expect.objectContaining({ '@id': iri, 'paikp:name': '문서 /#', 'rdfs:label': '@context' }));
  expect(iri).toBe(identity(ontologyJsonLd({ ...data, version: '2.0' }, 'secret tenant')));
  expect(iri).not.toBe(identity(ontologyJsonLd(data, 'other')));
  expect(iri).not.toBe(identity(ontologyJsonLd(data, 'secret tenant', 'default')));
  expect(JSON.stringify(file)).not.toContain('secret');
});

it('projects declared parents into a separate SKOS glossary without asserting equivalence', () => {
  const graph = ontologyJsonLd(snapshot({ classes: [
    'Person', 'Organization', { name: 'Writer', label: '저자', aliases: ['저자', 'Author'], subClassOf: 'Person', disjointWith: 'Organization' },
  ] }), 'tenant')['@graph'];
  const person = graph.find(node => node['paikp:name'] === 'Person');
  const organization = graph.find(node => node['paikp:name'] === 'Organization');
  expect(graph.find(node => node['paikp:name'] === 'Writer')).toMatchObject({
    'rdfs:subClassOf': [{ '@id': person?.['@id'] }], 'owl:disjointWith': [{ '@id': organization?.['@id'] }],
  });
  const parent = graph.find(node => node['skos:prefLabel'] === 'Person');
  expect(parent?.['@id']).not.toBe(person?.['@id']);
  expect(graph.find(node => node['skos:prefLabel'] === '저자')).toMatchObject({
    '@type': 'skos:Concept', 'skos:altLabel': ['Writer', 'Author'], 'skos:broader': [{ '@id': parent?.['@id'] }],
  });
  expect(JSON.stringify(graph)).not.toMatch(/sameAs|equivalentClass|exactMatch/);
});

const example = snapshot({
  classes: ['Entity', 'Person', 'Organization', { name: 'Writer', label: '저자', subClassOf: 'Person' }],
  properties: [{ name: 'LINKS', value_type: 'string' }, { name: 'age', value_type: 'integer', required: true, domain: 'Person' }],
  relation_types: [
    { name: 'KNOWS', symmetric: true }, { name: 'OWNS', transitive: true }, { name: 'OWNED_BY', inverseOf: 'owns' },
    { name: 'LINKS', propertyChain: ['knows', 'OWNS'], inverse_label: '연결됨', domain: 'Person', range: ['Person', 'Organization'], minCount: 1, maxCount: 2 },
  ],
});

it('preserves outgoing OWL relation semantics and ordered chains, distinct from same-name literal properties', () => {
  const graph = ontologyJsonLd(example, 'tenant')['@graph'];
  const ref = (name: string) => ({ '@id': graph.find(n => n['paikp:name'] === name)?.['@id'] });
  const links = graph.find(n => n['paikp:inverseLabel'] === '연결됨');
  expect(links).toMatchObject({
    '@type': ['owl:ObjectProperty'], 'rdfs:domain': ref('Person'),
    'rdfs:range': { 'owl:unionOf': { '@list': [ref('Person'), ref('Organization')] } },
    'owl:propertyChainAxiom': { '@list': [ref('KNOWS'), ref('OWNS')] },
  });
  expect(graph.find(n => n['@type'] === 'owl:DatatypeProperty')?.['@id']).not.toEqual(links?.['@id']);
  expect(graph.find(n => n['paikp:name'] === 'OWNED_BY')?.['owl:inverseOf']).toEqual(ref('OWNS'));
  expect(graph.find(n => n['paikp:name'] === 'OWNS')?.['@type']).toContain('owl:TransitiveProperty');
  expect(graph.find(n => n['paikp:name'] === 'KNOWS')?.['@type']).toContain('owl:SymmetricProperty');
});

it('constrains each outgoing value to one allowed type and counts all targets together', () => {
  const graph = ontologyJsonLd(example, 'tenant')['@graph'];
  const ref = (name: string) => ({ '@id': graph.find(n => n['paikp:name'] === name)?.['@id'] });
  const path = { '@id': graph.find(n => n['paikp:inverseLabel'] === '연결됨')?.['@id'] };
  expect(graph.find(n => n['sh:maxCount'] === 2)).toMatchObject({
    '@type': 'sh:PropertyShape', 'sh:targetClass': [ref('Person')], 'sh:path': path,
    'sh:minCount': 1, 'sh:or': { '@list': [{ 'sh:class': ref('Person') }, { 'sh:class': ref('Organization') }] },
  });
  expect(graph.find(n => n['sh:datatype'])).toBeDefined();
  expect(graph.find(n => n['sh:minCount'] === 1 && !n['sh:or'])).toMatchObject({
    'sh:targetClass': [ref('Person')], 'sh:path': ref('age'), 'sh:datatype': { '@id': 'xsd:integer' },
  });
});

it('records losses without forcing nulls or empty arrays to have RDF values or exposing raw schemas', () => {
  const file = ontologyJsonLd(snapshot({
    classes: ['Entity', { name: 'Person', required_properties: ['tags'] }],
    properties: [
      { name: 'tags', value_type: 'string[]', required: true },
      { name: 'alias', nullable: true, required: true },
      { name: 'code', schema: { const: 'secret' }, value_type: 'constructor', label: { '@id': 'secret' } },
    ],
    constraints: [{ class: 'Person', required: ['code'] }],
    relation_types: [{ name: 'NEVER', maxCount: 0 }],
  }), 'tenant');
  const graph = file['@graph'];
  const code = graph.find(n => n['paikp:name'] === 'code');
  expect(graph.filter(n => n['sh:minCount'] !== undefined)).toMatchObject([
    { 'sh:path': { '@id': code?.['@id'] }, 'sh:minCount': 1 },
  ]);
  expect(graph.find(n => n['sh:maxCount'] === 0)).toBeDefined();
  expect(graph.find(n => n['paikp:name'] === 'Person')?.['rdfs:subClassOf']).toEqual([
    { '@id': graph.find(n => n['paikp:name'] === 'Entity')?.['@id'] },
  ]);
  expect(graph.find(n => n['@type'] === 'owl:Ontology')?.['rdfs:comment']).toContain('JSON Schema');
  expect(JSON.stringify(file)).not.toContain('secret');
});

it('restricts OWNED_BY objects to Employee even when the declared range allows any Person', () => {
  const graph = ontologyJsonLd(snapshot({
    classes: ['System', 'Person', { name: 'Employee', subClassOf: 'Person' }],
    relation_types: [{ name: 'OWNED_BY', domain: 'System', range: 'Person' }],
    constraints: [{ relation_type: 'owned_by', range: 'Employee' }],
  }), 'tenant')['@graph'];
  const ref = (name: string) => ({ '@id': graph.find(n => n['paikp:name'] === name)?.['@id'] });
  expect(graph.find(n => n['sh:path'])).toMatchObject({ 'sh:path': ref('OWNED_BY'), 'sh:class': ref('Person') });
  expect(graph.find(n => n['sh:targetObjectsOf'])).toMatchObject({
    '@type': 'sh:NodeShape', 'sh:targetObjectsOf': ref('OWNED_BY'), 'sh:class': ref('Employee'),
  });
});

it('requires every standalone endpoint rule while allowing alternatives within a rule', () => {
  const graph = ontologyJsonLd(snapshot({
    classes: ['System', 'Cable', 'Person', 'Employee', 'Contractor'],
    relation_types: ['OWNED_BY'],
    constraints: [
      { relation_type: 'OWNED_BY', domain: ['System', 'Cable'], range: 'Person' },
      { relationType: 'OWNED_BY', targetTypes: ['Employee', 'Contractor'] },
    ],
  }), 'tenant')['@graph'];
  const ref = (name: string) => ({ '@id': graph.find(n => n['paikp:name'] === name)?.['@id'] });
  expect(graph.find(n => n['sh:targetSubjectsOf'])).toMatchObject({
    '@type': 'sh:NodeShape', 'sh:targetSubjectsOf': ref('OWNED_BY'),
    'sh:or': { '@list': [{ 'sh:class': ref('System') }, { 'sh:class': ref('Cable') }] },
  });
  expect(graph).toEqual(expect.arrayContaining([
    expect.objectContaining({ 'sh:targetObjectsOf': ref('OWNED_BY'), 'sh:class': ref('Person') }),
    expect.objectContaining({
      'sh:targetObjectsOf': ref('OWNED_BY'),
      'sh:or': { '@list': [{ 'sh:class': ref('Employee') }, { 'sh:class': ref('Contractor') }] },
    }),
  ]));
});

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { expect, it } from 'vitest';
import { id, sha256 } from './id.js';
import { canonicalJson } from './supplychain.js';
import { applyOntologyPackImport } from './ontology.js';
import { portableOntologyJsonLd, readPortableOntology } from './ontology-portable.js';

it('round trips the stored definitions of all 28 published packs without copying inherited definitions', () => {
  const paths = readdirSync('packs').map(key => `packs/${key}/ontology-pack.json`).filter(path => existsSync(path));
  expect(paths).toHaveLength(28);
  for (const path of paths) {
    const { state, collection_id } = JSON.parse(readFileSync(path, 'utf8'));
    const { classes, properties, relation_types, constraints } = state;
    const tenant = id('tenant'), pack = id('pack');
    applyOntologyPackImport(tenant, 'reviewer', pack, collection_id, state, true);
    const file = JSON.parse(JSON.stringify(portableOntologyJsonLd(tenant, pack)));
    const restored = readPortableOntology(file);
    expect(restored?.definitions, path).toStrictEqual({ classes, properties, relation_types, constraints });
    expect(restored?.source_iri).toEqual(file['@graph'][0]['@id']);
    expect(restored?.source_version).toContain(pack);
  }
});

it('rejects changes to either half of a portable file, including the context and metadata version', () => {
  const file = JSON.parse(JSON.stringify(portableOntologyJsonLd(id('tenant'))));
  for (const alter of [
    () => { file['@graph'][1]['@id'] = 'urn:other'; },
    () => { file['@context'].owl = 'urn:other:'; },
    () => { file['@graph'][0]['paikp:portable']['@value'].definitions.classes.push('Injected'); },
    () => { file['@graph'][0]['paikp:portable']['@value'].version = 2; },
    () => { file['@graph'][0]['paikp:portable'] = null; },
    () => { file['@graph'].reverse(); },
  ]) {
    const original = structuredClone(file);
    alter();
    expect(() => readPortableOntology(file)).toThrow(expect.objectContaining({ code: 'INVALID_ONTOLOGY_IMPORT' }));
    Object.assign(file, original);
  }
  delete file['@graph'][0]['paikp:portable'];
  expect(readPortableOntology(file)).toBeUndefined();
});

it('refuses to disclose sensitive or unsafe nested values in portable metadata', () => {
  for (const key of ['clientSecret', 'api_key', 'access-token', '__proto__', 'constructor', 'tool_aliases', 'principal_id', 'permissions']) {
    const tenant = id('tenant'), pack = id('pack');
    const schema = { examples: [{ [key]: 'sensitive-value' }] };
    applyOntologyPackImport(tenant, 'reviewer', pack, 'collection', { classes: [{ name: 'Sample', schema }] }, true);
    expect(() => portableOntologyJsonLd(tenant, pack), key).toThrow(expect.objectContaining({ status: 422 }));
  }
});

it('checks the definitions independently of a checksum supplied by the sender', () => {
  for (const extra of [
    { classes: null }, { facts: [] }, { tool_aliases: {} }, { classes: [{ name: 'Bad', command: 'task.submit' }] },
    { properties: [{ name: 'Bad', schema: { $ref: 'https://example.org/schema' } }] },
  ]) {
    const file = JSON.parse(JSON.stringify(portableOntologyJsonLd(id('tenant'))));
    const header = file['@graph'][0];
    const metadata = header['paikp:portable'];
    delete header['paikp:portable'];
    const definitions = Object.assign(metadata['@value'].definitions, extra);
    metadata['@value'].sha256 = sha256(canonicalJson({ file, version: 1, definitions }));
    header['paikp:portable'] = metadata;
    expect(() => readPortableOntology(file)).toThrow(expect.objectContaining({ code: 'INVALID_ONTOLOGY_IMPORT' }));
  }
});

it('preserves list order, local schemas, nulls, independent constraints and inference rules but excludes executable aliases', () => {
  const tenant = id('tenant'), pack = id('pack');
  const definitions = {
    classes: ['Publication', { name: 'Book', subClassOf: 'Publication', iri: 'urn:book', label: '책',
      description: '단행본', aliases: ['서적', '도서'], required_properties: ['tags'] }],
    properties: [{ name: 'tags', domain: ['Book'], value_type: 'string[]', nullable: true,
      schema: { $defs: { tag: { type: 'string' } }, items: { $ref: '#/$defs/tag' }, examples: [null, [], ['b', 'a', 'b']] } }],
    relation_types: [
      { name: 'Writes', domain: 'Person', range: 'Book', inverse_label: '저자', minCount: 0, maxCount: 2 },
      { name: 'WrittenBy', inverseOf: 'Writes' },
      { name: 'Coauthor', propertyChain: ['Writes', 'WrittenBy'], symmetric: true, allow_self: false },
    ],
    constraints: [{ name: 'known-author', relation_type: 'Writes', required_properties: ['byline'] },
      { name: 'publication-title', entity_type: 'Publication', json_schema: { required: ['title'] } }],
  };
  const tool_aliases = { 'private.lookup': { core_tool: 'task.status', preset_arguments: { token: 'private-token' } } };
  applyOntologyPackImport(tenant, 'reviewer', pack, 'collection', { ...definitions, tool_aliases }, true);
  const serialized = JSON.stringify(portableOntologyJsonLd(tenant, pack));
  expect(serialized).not.toMatch(/private-token|private.lookup|tool_aliases/);
  expect(readPortableOntology(JSON.parse(serialized))?.definitions).toStrictEqual(definitions);
});

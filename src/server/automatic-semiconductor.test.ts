import { readFileSync } from 'node:fs';
import { expect, it, onTestFinished } from 'vitest';
import { AUTOMATIC_KNOWLEDGE_OWNER, ensureAutomaticOntology } from './automatic-knowledge.js';
import { getDb } from './db.js';
import { id, nowIso } from './id.js';
import { applyOntologyPackImport, getOntologyPack, updateOntologyPack, type OntologyState } from './ontology.js';

const collection = 'col_semiconductor_processes';
const shipped = JSON.parse(readFileSync('packs/semiconductor-8-processes/ontology-pack.json', 'utf8'));

function newCollection() {
  const tenant = id('semiconductor'), db = getDb(), at = nowIso();
  db.prepare('INSERT INTO tenants(id,name,created_at) VALUES(?,?,?)').run(tenant, tenant, at);
  db.prepare('INSERT INTO collections(id,tenant_id,name,updated_at) VALUES(?,?,?,?)').run(collection, tenant, shipped.name, at);
  onTestFinished(() => { db.prepare('DELETE FROM collections WHERE id=? AND tenant_id=?').run(collection, tenant); });
  return tenant;
}

it('starts a semiconductor collection with the shipped definitions and document metadata', () => {
  const tenant = newCollection();
  const pack = ensureAutomaticOntology(tenant, collection)!;
  const state: OntologyState = JSON.parse(String(getOntologyPack(tenant, pack)?.state_json));
  expect(state).toEqual({
    ...shipped.state,
    classes: expect.arrayContaining([...shipped.state.classes, expect.objectContaining({ name: 'DocumentSection' }), expect.objectContaining({ name: 'DocumentKeyword' })]),
    relation_types: expect.arrayContaining([...shipped.state.relation_types, expect.objectContaining({ name: 'HAS_SECTION' }), expect.objectContaining({ name: 'HAS_KEYWORD' })]),
  });
});

it('keeps existing semiconductor definitions and respects a pause even with conflicting document metadata', () => {
  const tenant = newCollection(), pack = id('legacy');
  applyOntologyPackImport(tenant, AUTOMATIC_KNOWLEDGE_OWNER, pack, collection,
    { classes: [{ name: 'ProcessStage', label: '사용자 정의 공정' }] }, true);
  const before = getOntologyPack(tenant, pack);
  const text = '---\nauthor: A\ngenre: manual\n---\n';
  expect(ensureAutomaticOntology(tenant, collection, text)).toBe(pack);
  expect(getOntologyPack(tenant, pack)).toEqual(before);

  updateOntologyPack(tenant, pack, { status: 'paused' }, 'editor', id('pause'));
  expect(ensureAutomaticOntology(tenant, collection, text)).toBeUndefined();
  expect(getOntologyPack(tenant, pack)).toMatchObject({ status: 'paused', state_json: before?.state_json });
});

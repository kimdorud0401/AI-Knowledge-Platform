import request from 'supertest';
import { expect, it } from 'vitest';
import { createApp } from './app.js';
import { id } from './id.js';
import { ingestDocument } from './ingest.js';
import { applyOntologyPackImport, assertOntologyState, getEffectiveOntology, simulateOntologyExtension, validateOntologyPayload } from './ontology.js';

const app = createApp();
const url = '/api/v1/ontology/extensions';

function curator(tenant: string) {
  return { 'x-tenant-id': tenant, 'x-principal-id': 'curator', 'x-roles': 'knowledge-curator' };
}

function propose(tenant: string, change: object) {
  return request(app).post(url).set(curator(tenant)).set('idempotency-key', id('req')).send(change);
}

it('leaves no pending extension when automatic application fails validation', async () => {
  const tenant = id('tenant');
  await propose(tenant, { properties: [{ name: 'serial', domain: 'Unknown' }] }).expect(422);
  const history = await request(app).get(url).set(curator(tenant)).expect(200);
  expect(history.body.extensions).toEqual([]);
});

it('reviews case variants of core and tenant definitions as overrides and retains their declared names', async () => {
  const tenant = id('tenant');
  await propose(tenant, {
    classes: ['Gadget'], properties: [{ name: 'serialCode', domain: 'Gadget' }],
  }).expect(201);
  const change = {
    classes: [{ name: 'person', label: 'Owner' }, { name: 'GADGET', label: 'Device' }],
    properties: [{ name: 'SerialCode', domain: 'Gadget', required: true }],
  };
  const simulation = simulateOntologyExtension(tenant, change);
  expect(simulation).toMatchObject({
    change_kind: 'narrowing',
    proposed_state: {
      classes: [{ name: 'Gadget', label: 'Device' }, { name: 'Person', label: 'Owner' }],
      properties: [{ name: 'serialCode', domain: 'Gadget', required: true }],
    },
  });
  const pending = await propose(tenant, change).expect(202);
  await request(app).post(`/api/v1/approvals/${pending.body.approval_id}/decision`)
    .set({ ...curator(tenant), 'x-principal-id': 'reviewer', 'x-roles': 'knowledge-admin', 'idempotency-key': id('req') })
    .send({ decision: 'approved', reason: 'Reviewed class labels and required serial code.' }).expect(200);
  expect(getEffectiveOntology(tenant).extension_state).toEqual(simulation.proposed_state);
  const removal = simulateOntologyExtension(tenant, { removals: { classes: ['PERSON'], properties: ['SERIALCODE'] } });
  expect(removal.proposed_state).toMatchObject({ classes: [{ name: 'Gadget' }], properties: [] });
});

it('does not auto-apply a core class under another spelling or collapse two new declarations', async () => {
  const tenant = id('tenant');
  await propose(tenant, { classes: ['person'] }).expect(202);
  await propose(tenant, { classes: ['Widget', 'WIDGET'] }).expect(422);
  expect(getEffectiveOntology(tenant).extension_state).toMatchObject({ classes: [] });
});

async function documentFixture() {
  const tenant = id('tenant');
  const added = await propose(tenant, {
    classes: ['Material', { name: 'DocumentSection', subClassOf: 'Material' }], relation_types: ['HAS_SECTION'],
  }).expect(201);
  const collections = [id('col'), id('col')];
  const pack = id('pack');
  for (const collectionId of collections) {
    applyOntologyPackImport(tenant, 'curator', collectionId === collections[0] ? pack : id('pack'), collectionId,
      { classes: ['Reference'] }, true);
    await ingestDocument({
      tenantId: tenant, principalId: 'curator', title: collectionId, filename: 'reference.md',
      mimeType: 'text/markdown', buffer: Buffer.from(`# Chapter ${collectionId}\n\nReference text.`),
      collectionId, securityLabel: 'public',
    });
  }
  return { tenant, pack, collections, target: added.body.extension.id };
}

it('shares the impact of a required property across simulation and proposal, including subclasses', async () => {
  const { tenant, collections } = await documentFixture();
  const change = { properties: [{ name: 'serial', required: true, domain: 'Material' }] };
  expect(simulateOntologyExtension(tenant, change).affected).toEqual({ entities: 2, relations: 0 });
  const pending = await request(app).post(url).set({ ...curator(tenant), 'x-collections': collections.join(',') })
    .set('idempotency-key', id('req')).send(change).expect(202);
  expect(pending.body.affected).toEqual({ entities: 2, relations: 0 });
});

it('counts only the selected pack collection once per affected entity and relation', async () => {
  const { tenant, pack } = await documentFixture();
  const scope = { scope_type: 'package', package_id: pack };
  const rules = {
    constraints: [
      { class: 'Material', required: ['serial'] },
      { class_name: 'DocumentSection', required: ['owner'] },
      { relation_type: 'has_section', allow_self: false },
    ],
  };
  expect(simulateOntologyExtension(tenant, { ...scope, ...rules }).affected).toEqual({ entities: 1, relations: 1 });
  expect(simulateOntologyExtension(tenant, { ...scope, classes: ['Material'], relation_types: ['HAS_SECTION'] }).affected)
    .toEqual({ entities: 1, relations: 1 });
  expect(simulateOntologyExtension(tenant, { ...scope, constraints: [{ target: 'entity', required: ['owner'] }] }).affected)
    .toEqual({ entities: 2, relations: 0 });
});

it('limits an extension-ID removal to visible records for MCP simulation and REST proposal', async () => {
  const { tenant, collections, target } = await documentFixture();
  const payload = { change_kind: 'removal', target_extension_id: target };
  const headers = { ...curator(tenant), 'x-collections': collections[0] };
  const { body } = await request(app).post('/mcp').set(headers).send({
    jsonrpc: '2.0', id: id('req'), method: 'tools/call', params: { name: 'ontology.simulate_change', arguments: { payload } },
  }).expect(200);
  expect(body.result.structuredContent.data).toMatchObject({
    affected: { entities: 1, relations: 1 }, proposed_state: { classes: [], relation_types: [] },
  });
  const pending = await request(app).post(url).set(headers).set('idempotency-key', id('req')).send(payload).expect(202);
  expect(pending.body.affected).toEqual({ entities: 1, relations: 1 });
});

it('uses the active subclass hierarchy of each collection for a tenant rule', async () => {
  const { tenant, collections, pack } = await documentFixture();
  applyOntologyPackImport(tenant, 'curator', pack, collections[0], { classes: ['DocumentSection'] }, true);
  const change = { constraints: [{ class: 'Material', required: ['serial'] }] };
  expect(simulateOntologyExtension(tenant, change).affected).toEqual({ entities: 1, relations: 0 });
});

it('preserves core, tenant and pack spellings during import and rejects ambiguous declarations before merging', async () => {
  const tenant = id('tenant'), pack = id('pack'), collection = id('col');
  await propose(tenant, { classes: ['Gadget'], properties: ['serialNumber'] }).expect(201);
  const save = (state: object) => applyOntologyPackImport(tenant, 'curator', pack, collection, state, true);
  save({ classes: ['Widget'] });
  save({ classes: ['person', 'gadget', 'WIDGET'], properties: ['SERIALNUMBER'] });
  expect(getEffectiveOntology(tenant, pack).pack_state).toMatchObject({
    classes: ['Widget', 'Person', 'Gadget'], properties: ['serialNumber'],
  });
  expect(() => save({ classes: ['Part', 'PART'] })).toThrow(/unique/);
  expect(getEffectiveOntology(tenant, pack).pack_state).toMatchObject({ classes: ['Widget', 'Person', 'Gadget'] });
});

it('rejects a noncanonical core spelling in an unnormalized ontology snapshot', () => {
  expect(() => assertOntologyState({
    classes: ['person'], properties: [], relation_types: [], constraints: [], tool_aliases: {},
  })).toThrow(/Person/);
});

it('uses the same property domain aliases for risk, impact and payload validation', async () => {
  const { tenant } = await documentFixture();
  const change = { classes: ['Machine'], properties: [{ name: 'serial', source_types: ['Machine'], required: true }] };
  expect(simulateOntologyExtension(tenant, change)).toMatchObject({
    change_kind: 'addition', affected: { entities: 0, relations: 0 },
  });
  await propose(tenant, change).expect(201);
  expect(validateOntologyPayload(tenant, { entity: { type: 'Person', name: 'Ada' } }).valid).toBe(true);
  expect(validateOntologyPayload(tenant, { entity: { type: 'Machine', name: 'Mill' } }).valid).toBe(false);
});

import request from 'supertest';
import { expect, it } from 'vitest';
import { createApp } from './app.js';
import { id } from './id.js';
import { applyOntologyPackImport } from './ontology.js';

const app = createApp();

function fixture() {
  const tenantId = id('tenant'), collectionId = id('col'), packageId = id('pack');
  const headers = {
    'x-tenant-id': tenantId, 'x-principal-id': 'author', 'x-roles': 'knowledge-curator', 'x-collections': collectionId,
  };
  const post = (route: string, body: object, actor = headers) => request(app)
    .post('/api/v1/' + route).set(actor).set('idempotency-key', id('req')).send(body);
  const propose = (body: object, actor = headers) => post('ontology/extensions', body, actor);
  const save = (state: object) => applyOntologyPackImport(tenantId, 'author', packageId, collectionId, state, true);
  return { headers, packageId, post, propose, save };
}

it('blocks tenant class removal before review and identifies the dependent relation and pack', async () => {
  const { packageId, propose, save } = fixture();
  await propose({ classes: ['Shared'] }).expect(201);
  save({ relation_types: [{ name: 'LINKS_SHARED', domain: 'Person', range: 'Shared' }] });

  const blocked = await propose({ removals: { classes: ['Shared'] } }).expect(422);
  expect(blocked.body.detail).toContain(packageId);
  expect(blocked.body.detail).toContain('Relation LINKS_SHARED references undeclared class Shared');
  await propose({ scope_type: 'package', package_id: packageId, classes: ['Local'] }).expect(201);
});

it('gives the same scoped pack diagnostics when simulating a removal by extension ID', async () => {
  const { headers, packageId, propose, save } = fixture();
  const added = await propose({ classes: ['Shared'] }).expect(201);
  save({ properties: [{ name: 'private_code', domain: 'Shared' }] });
  const payload = { change_kind: 'removal', target_extension_id: added.body.extension.id };
  const simulate = (actor: typeof headers) => request(app).post('/mcp').set(actor).send({
    jsonrpc: '2.0', id: id('req'), method: 'tools/call',
    params: { name: 'ontology.simulate_change', arguments: { payload } },
  }).expect(200);

  const simulation = await simulate(headers);
  const blocked = await propose(payload).expect(422);
  expect(simulation.body.error?.data?.detail).toBe(blocked.body.detail);
  expect(blocked.body.detail).toContain(packageId);
  expect(blocked.body.detail).toContain('Property private_code references undeclared class Shared');

  const limited = { ...headers, 'x-collections': 'other' };
  const hidden = await simulate(limited);
  const rejected = await propose(payload, limited).expect(422);
  expect(hidden.body.error?.data?.detail).toBe(rejected.body.detail);
  expect(rejected.body.detail).not.toContain(packageId);
  expect(rejected.body.detail).not.toContain('private_code');
});

it('blocks rollback for property ranges and constraint targets in separate packs', async () => {
  const { headers, packageId, post, propose, save } = fixture();
  const before = await propose({ classes: ['Previous'] }).expect(201);
  await propose({ classes: ['Shared'] }).expect(201);
  save({ properties: [{ name: 'owner', domain: 'Previous', range: ['Person', 'Shared'] }] });
  const second = id('pack');
  applyOntologyPackImport(headers['x-tenant-id'], 'author', second, headers['x-collections'],
    { constraints: [{ name: 'NeedsCode', entity_type: 'Shared', required: ['code'] }] }, true);

  const rollback = { target_version: before.body.current_version };
  const blocked = await post('ontology/rollback', rollback).expect(422);
  expect(blocked.body.detail).toContain(packageId);
  expect(blocked.body.detail).toContain('Property owner references undeclared class Shared');
  expect(blocked.body.detail).toContain(second);
  expect(blocked.body.detail).toContain('Constraint references undeclared class Shared');

  const redacted = await post('ontology/rollback', rollback, { ...headers, 'x-collections': 'other' }).expect(422);
  expect(redacted.body.detail).not.toContain(packageId);
  expect(redacted.body.detail).not.toContain(second);
  expect(redacted.body.detail).not.toContain('owner');
});

it.each(['removal', 'rollback'])('rechecks pack constraints added during %s review without disclosing restricted definitions', async kind => {
  const { headers, packageId, post, propose, save } = fixture();
  const before = await propose({ classes: ['Previous'] }).expect(201);
  const added = await propose({ classes: ['Shared'] }).expect(201);
  const pending = await (kind === 'rollback'
    ? post('ontology/rollback', { target_version: before.body.current_version })
    : propose({ removals: { classes: ['Shared'] } })).expect(202);
  save({ constraints: [{ name: 'PrivateEndpoints', relation_type: 'USES', target_types: ['Shared'] }] });

  const reviewer = { ...headers, 'x-principal-id': 'reviewer', 'x-roles': 'knowledge-admin', 'x-collections': 'other' };
  const blocked = await post(`approvals/${pending.body.approval_id}/decision`,
    { decision: 'approved', reason: 'Review completed' }, reviewer).expect(422);
  expect(blocked.body.detail).not.toContain(packageId);
  expect(blocked.body.detail).toContain('restricted ontology pack');
  const reviews = await request(app).get('/api/v1/approvals?status=pending').set(reviewer).expect(200);
  expect(reviews.body.approvals).toContainEqual(expect.objectContaining({ id: pending.body.approval_id }));
  const current = await request(app).get('/api/v1/ontology/extensions').set(headers).expect(200);
  expect(current.body.current_version).toBe(added.body.current_version);
  await propose({ scope_type: 'package', package_id: packageId, classes: ['Local'] }).expect(201);
});

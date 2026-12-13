import request from 'supertest';
import { expect, it } from 'vitest';
import { createApp } from './app.js';
import { id } from './id.js';
import { simulateOntologyExtension, validateOntologyPayload } from './ontology.js';

const app = createApp();

function propose(tenant: string, change: object) {
  return request(app).post('/api/v1/ontology/extensions')
    .set({ 'x-tenant-id': tenant, 'x-principal-id': 'curator', 'x-roles': 'knowledge-curator', 'idempotency-key': id('req') })
    .send(change);
}

it('requires review for a statement predicate constraint without an explicit target', async () => {
  const tenant = id('predicate');
  const change = { constraints: [{ predicate: 'status', required: ['owner_code'] }] };
  const pending = await propose(tenant, change).expect(202);
  expect(pending.body.extension).toMatchObject({ change_kind: 'narrowing', status: 'pending_review' });
  expect(simulateOntologyExtension(tenant, change)).toMatchObject({ change_kind: 'narrowing', compatibility_grade: 'major' });
  const statement = { predicate: 'status', object_text: 'active', source_run_id: 'run', artifact_ids: ['report'] };
  expect(validateOntologyPayload(tenant, { statement }).valid).toBe(true);
});

it('keeps a global constraint pending even alongside an unrelated new class', async () => {
  const tenant = id('global');
  const change = { classes: ['Gadget'], constraints: [{ target: 'entity', required: ['owner_code'] }] };
  const pending = await propose(tenant, change).expect(202);
  expect(pending.body.extension).toMatchObject({ change_kind: 'narrowing', status: 'pending_review' });
  expect(validateOntologyPayload(tenant, { entity: { type: 'Person', name: 'Ada' } }).valid).toBe(true);
});

it('keeps a required field in force until a replacement constraint with the same name is approved', async () => {
  const tenant = id('replacement');
  const name = 'GadgetNeedsSerial';
  const original = { name, class: 'Gadget', required: ['serial'] };
  const created = await propose(tenant, { classes: ['Gadget'], constraints: [original] }).expect(201);
  expect(created.body.extension).toMatchObject({ change_kind: 'addition', status: 'applied' });

  const pending = await propose(tenant, { constraints: [{ name, description: 'Reworded' }] }).expect(202);
  expect(pending.body.extension).toMatchObject({ change_kind: 'narrowing', status: 'pending_review' });
  expect(pending.body.current_version).toBe(created.body.current_version);
  const gadget = { entity: { type: 'Gadget', name: 'Watch' } };
  expect(validateOntologyPayload(tenant, gadget).errors).toContain('Gadget requires property serial.');

  await request(app).post(`/api/v1/approvals/${pending.body.approval_id}/decision`)
    .set({ 'x-tenant-id': tenant, 'x-principal-id': 'reviewer', 'x-roles': 'knowledge-admin', 'idempotency-key': id('req') })
    .send({ decision: 'approved', reason: 'Reviewed retirement of serial numbers.' }).expect(200);
  expect(validateOntologyPayload(tenant, gadget).valid).toBe(true);
});

it('reviews both explicit removal and replacement by a bare constraint name bundled with a new class', async () => {
  const tenant = id('removal');
  const name = 'GadgetNeedsSerial';
  const rule = { name, class: 'Gadget', required: ['serial'] };
  await propose(tenant, { classes: ['Gadget'], constraints: [rule] }).expect(201);

  const removal = await propose(tenant, { removals: { constraints: [name] } }).expect(202);
  expect(removal.body.extension).toMatchObject({ change_kind: 'removal', status: 'pending_review' });
  const replacement = await propose(tenant, { classes: ['Device'], constraints: [name] }).expect(202);
  expect(replacement.body.extension).toMatchObject({ change_kind: 'narrowing', status: 'pending_review' });
  expect(validateOntologyPayload(tenant, { entity: { type: 'Gadget', name: 'Watch' } }).valid).toBe(false);
});

import { expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from './app.js';
import { getEffectiveOntology, validateOntologyPayload } from './ontology.js';
import { draftDefinition, newDraft } from '../web/ontology-editor-model.js';

it('persists form definitions, reviews edits and removals, and enforces a required-field rule', async () => {
  const app = createApp();
  const tenant = `editor_${crypto.randomUUID()}`;
  const headers = { 'x-tenant-id': tenant, 'x-principal-id': 'editor_requester', 'x-roles': 'knowledge-curator', 'x-clearance': 'restricted' };
  const pack = await request(app).post('/api/v1/ontology/packs').set(headers).send({ name: '고객 지원', status: 'draft' }).expect(201);
  const packageId = pack.body.id as string;
  const post = (body: object) => request(app).post('/api/v1/ontology/extensions').set(headers).set('idempotency-key', crypto.randomUUID())
    .send({ scope_type: 'package', package_id: packageId, description: '업무 규칙 정비', ...body });
  const approve = (approval: string) => request(app).post(`/api/v1/approvals/${approval}/decision`)
    .set({ ...headers, 'x-principal-id': 'editor_reviewer', 'x-roles': 'knowledge-admin' }).set('idempotency-key', crypto.randomUUID())
    .send({ decision: 'approved', reason: '영향과 정의를 확인했습니다.' }).expect(200);
  const concept = draftDefinition({ ...newDraft(), label: '고객 문의', description: '접수한 질문' });
  await post({ change_kind: 'addition', classes: [concept] }).expect(201);
  const property = draftDefinition({ ...newDraft('properties'), label: '담당 부서', sources: [String(concept.name)] });
  await post({ change_kind: 'addition', properties: [property] }).expect(201);
  const relation = draftDefinition({ ...newDraft('relation_types'), label: '처리한다', sources: ['Person'], targets: [String(concept.name)] });
  await post({ change_kind: 'addition', relation_types: [relation] }).expect(201);
  const changed = draftDefinition({ ...newDraft('classes', concept), label: '고객 요청' });
  const edit = await post({ change_kind: 'narrowing', classes: [changed] }).expect(202);
  expect(getEffectiveOntology(tenant, packageId).classes).toContainEqual(concept);
  await approve(edit.body.approval_id);
  expect(getEffectiveOntology(tenant, packageId).classes).toContainEqual(changed);
  expect(getEffectiveOntology(tenant, packageId).relation_types).toContainEqual(relation);
  const rule = draftDefinition({ ...newDraft('constraints'), label: '담당 부서 필수', sources: [String(concept.name)], requiredFields: [String(property.name)] });
  const ruleProposal = await post({ change_kind: 'narrowing', constraints: [rule] }).expect(202);
  await approve(ruleProposal.body.approval_id);
  expect(validateOntologyPayload(tenant, { entity: { name: '요청 1', type: concept.name } }, packageId).valid).toBe(false);
  expect(validateOntologyPayload(tenant, { entity: { name: '요청 1', type: concept.name, properties: { [String(property.name)]: '지원팀' } } }, packageId).valid).toBe(true);
  const removal = await post({ change_kind: 'removal', relation_types: [relation] }).expect(202);
  expect(getEffectiveOntology(tenant, packageId).relation_types).toContainEqual(relation);
  await approve(removal.body.approval_id);
  expect(getEffectiveOntology(tenant, packageId).relation_types).not.toContainEqual(relation);
  await request(app).get(`/api/v1/ontology?package_id=${packageId}`).set({ ...headers, 'x-roles': 'platform-admin' }).expect(200);
});

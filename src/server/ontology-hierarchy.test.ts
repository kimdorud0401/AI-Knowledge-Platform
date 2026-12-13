import { expect, it } from 'vitest';
import { decideApproval } from './approvals.js';
import { exportKnowledgePackage, finalizePackageImportApproval, importKnowledgePackage } from './packages.js';
import { getDb } from './db.js';
import { id, nowIso } from './id.js';
import type { Principal } from '../shared/types.js';
import { AuthorizationService } from './authz.js';
import { callTool } from './mcp.js';
import { searchKnowledge } from './search.js';
import { ingestDocument } from './ingest.js';
import { listAutomaticRelationCandidates } from './ontology-auto-verification.js';
import { applyOntologyPackImport, getEffectiveOntology, ontologyEntityForStorage, proposeOntologyExtension } from './ontology.js';

it.each(['Missing', '', null, [], ['System', 7], { name: 'System' }].map(subClassOf => ({ subClassOf })))(
  'rejects undeclared or malformed subClassOf %j during pack import', ({ subClassOf }) => {
    const classes = [{ name: 'CriticalSystem', subClassOf }];
    expect(() => applyOntologyPackImport(id('tenant'), 'author', id('pack'), id('col'), { classes }, true))
      .toThrow(/CriticalSystem.*subClassOf/u);
  },
);

it('rejects inheritance cycles, including self-inheritance and the implicit Entity root', () => {
  const tenant = id('tenant'), pack = id('pack'), collection = id('col');
  const save = (name: string, subClassOf: string) =>
    applyOntologyPackImport(tenant, 'author', pack, collection, { classes: [{ name, subClassOf }] }, true);
  save('Asset', 'System');
  save('Service', 'Asset');
  expect(() => save('Service', 'Service')).toThrow(/cycle/iu);
  expect(() => save('System', 'Service')).toThrow(/cycle/iu);
  expect(() => save('Entity', 'Asset')).toThrow(/cycle/iu);
});

function fixture() {
  const tenantId = id('tenant'), pack = id('pack'), collectionId = id('col');
  const principal: Principal = {
    tenantId, principalId: 'author', displayName: 'Author', roles: ['employee', 'knowledge-curator'],
    collectionIds: [collectionId], projectIds: [], clearance: 'internal', locale: 'en',
  };
  const scope = AuthorizationService.resolveScope(principal);
  const save = (state: object) => applyOntologyPackImport(tenantId, 'author', pack, collectionId, state, true);
  const validate = async (payload: object) =>
    (await callTool('ontology.validate', { package_id: pack, payload }, principal, scope)).data;
  return { tenantId, pack, collectionId, principal, scope, save, validate };
}

it('rejects tenant edits that would break a pack hierarchy before submitting for approval', () => {
  const { tenantId, principal, save } = fixture();
  const propose = (changes: object) => proposeOntologyExtension(tenantId, principal,
    { scope_type: 'tenant', description: 'Edit asset hierarchy', ...changes }, id('trace'));
  propose({ classes: ['Asset', 'Service'] });
  save({ classes: [{ name: 'Service', subClassOf: 'Asset' }] });
  expect(() => propose({ classes: [{ name: 'Asset', subClassOf: 'Service' }] })).toThrow(/cycle/iu);
  expect(() => propose({ classes: ['Asset'], change_kind: 'removal' })).toThrow(/undeclared class Asset/u);
});

function hierarchyImport() {
  const source = fixture(), target = fixture();
  const { tenantId, collectionId } = target;
  proposeOntologyExtension(source.tenantId, source.principal, {
    scope_type: 'tenant', description: 'Classify services as assets', classes: ['Asset', { name: 'Service', subClassOf: 'Asset' }],
  }, id('trace'));
  getDb().prepare('INSERT INTO collections (id, tenant_id, name, updated_at) VALUES (?, ?, ?, ?)')
    .run(collectionId, source.tenantId, 'Services', nowIso());
  applyOntologyPackImport(source.tenantId, 'author', source.pack, collectionId, {
    classes: [{ name: 'Asset', subClassOf: 'System' }],
  }, true);
  const document = exportKnowledgePackage({ tenantId: source.tenantId, principalId: 'author', correlationId: id('trace') }).package;
  // Simulate a separate destination database with the same collection ID.
  getDb().prepare('UPDATE collections SET tenant_id = ? WHERE id = ?').run(tenantId, collectionId);
  proposeOntologyExtension(tenantId, target.principal, {
    scope_type: 'tenant', description: 'Existing service types', classes: ['Asset', 'Service'],
  }, id('trace'));
  target.save({ classes: [{ name: 'Asset', subClassOf: 'Service' }] });
  const overwrite = () => {
    const principal = { ...target.principal, roles: ['platform-admin'] };
    const pending = importKnowledgePackage({ tenantId, principal, correlationId: id('trace'), package: document, mergeStrategy: 'overwrite' });
    const reviewer = { ...principal, principalId: 'reviewer' };
    const approval = decideApproval(tenantId, String(pending.approval_id), reviewer, 'approved', 'Reviewed hierarchy');
    return finalizePackageImportApproval({ tenantId, principalId: reviewer.principalId, correlationId: id('trace'), approval });
  };
  return { ...target, overwrite };
}

it('accepts a tenant import when its collection update resolves a temporary inheritance cycle', () => {
  const { tenantId, pack, overwrite } = hierarchyImport();
  expect(overwrite()).toMatchObject({ status: 'imported' });
  expect(getEffectiveOntology(tenantId, pack).classes).toEqual(expect.arrayContaining([
    { name: 'Asset', subClassOf: 'System' }, { name: 'Service', subClassOf: 'Asset' },
  ]));
});

it('rolls back the tenant import and its collection update if another pack would retain a cycle', () => {
  const { tenantId, pack, overwrite } = hierarchyImport();
  applyOntologyPackImport(tenantId, 'author', id('pack'), id('col'), {
    classes: [{ name: 'Asset', subClassOf: 'Service' }],
  }, true);
  const before = getEffectiveOntology(tenantId, pack);
  expect(overwrite).toThrow(/inheritance cycle/iu);
  expect(getEffectiveOntology(tenantId, pack)).toEqual(before);
});

it('enforces every branch of a diamond hierarchy once, along with common Entity rules', async () => {
  const { save, validate } = fixture();
  save({
    classes: [
      { name: 'Gateway', subClassOf: ['Managed', 'Audited'] },
      { name: 'Managed', subClassOf: 'System', required_properties: ['region'] },
      { name: 'Audited', subClassOf: 'System' },
      { name: 'System', required_properties: ['owner'] },
      { name: 'Entity', required_properties: ['origin'] },
    ],
    properties: [{ name: 'capacity', domain: 'System', value_type: 'integer', required: true }],
    constraints: [{ class: 'Audited', required_properties: ['reviewer'] }],
  });
  const check = (properties: object) => validate({ entity: { type: 'Gateway', name: 'Gateway A', properties } });
  const result = await check({ capacity: 'large' });
  expect(result).toMatchObject({ valid: false, errors: expect.arrayContaining([
    'Gateway requires property region.', 'Gateway requires property owner.',
    'Gateway requires property origin.', 'Gateway requires property reviewer.',
    expect.stringMatching(/capacity.*integer/u),
  ]) });
  expect((result as { errors: string[] }).errors).toHaveLength(5);
  expect(await check({ capacity: 8, owner: 'Ops', region: 'KR', reviewer: 'Kim', origin: 'Log' }))
    .toMatchObject({ valid: true });
});

it('retains inherited properties when storing a subtype', () => {
  const { tenantId, pack, save } = fixture();
  save({
    classes: [{ name: 'Gateway', subClassOf: 'System' }],
    properties: [{ name: 'capacity', domain: 'System', value_type: 'integer' }],
  });
  const stored = ontologyEntityForStorage(tenantId, { type: 'Gateway', name: 'A', capacity: 3 }, pack);
  expect(JSON.parse(String(stored.properties_json))).toEqual({ capacity: 3 });
});

function entity(tenantId: string, type: string, name: string, security = 'internal') {
  const key = id('ent');
  getDb().prepare('INSERT INTO entities (id, tenant_id, type, name, security_label, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(key, tenantId, type, name, security, nowIso(), nowIso());
  return key;
}

const classes = [
  { name: 'Gateway', subClassOf: ' Appliance ' }, { name: 'Appliance', subClassOf: 'System' },
  { name: 'Operator', subClassOf: ['Person', 'Employee'] }, 'Employee', 'Cable',
];

it('accepts inherited relation endpoints in the declared direction only', async () => {
  const { tenantId, save, validate } = fixture();
  save({ classes, constraints: [{ relation_type: 'OWNED_BY', domain: 'Appliance', range: 'Employee' }] });
  const gateway = entity(tenantId, 'Gateway', 'Alpha'), operator = entity(tenantId, 'Operator', 'Kim');
  const check = (source_id: string, target_id: string) =>
    validate({ relation: { type: 'OWNED_BY', source_id, target_id } });
  expect(await check(gateway, operator)).toMatchObject({ valid: true });
  expect(await check(operator, gateway)).toMatchObject({ valid: false });
});

it('finds visible subclasses by a parent alias without classifying PART_OF components', () => {
  const { tenantId, save, pack, scope } = fixture();
  save({ classes: [...classes, { name: 'System', aliases: ['Equipment'] }] });
  const gateway = entity(tenantId, 'Gateway', 'Alpha'), cable = entity(tenantId, 'Cable', 'Braid');
  entity(tenantId, 'Gateway', 'Hidden', 'restricted');
  getDb().prepare(`INSERT INTO relations
    (id, tenant_id, source_id, target_id, type, label, confidence, status, extractor_version, security_label, created_at)
    VALUES (?, ?, ?, ?, 'PART_OF', 'part of', 1, 'approved', 'manual', 'internal', ?)`)
    .run(id('rel'), tenantId, cable, gateway, nowIso());
  const search = (ontologyPackageId?: string) => searchKnowledge('Equipment', scope, {
    type: 'entity', ontologyPackageId, noCache: true,
  }).results.map(row => row.id);
  expect(search(pack)).toEqual([gateway]);
  expect(search()).toEqual([]);
});

it('applies a parent class filter to lexical matches before pagination', () => {
  const { tenantId, save, pack, scope } = fixture();
  save({ classes });
  entity(tenantId, 'Cable', 'Alpha cable');
  const gateway = entity(tenantId, 'Gateway', 'Alpha gateway');
  const result = searchKnowledge('Alpha', scope, {
    ontologyPackageId: pack, type: 'entity', entityClass: 'System', limit: 1, noCache: true,
  });
  expect(result.results.map(row => row.id)).toEqual([gateway]);
});

it('extracts an explicit predicate between descendants of the declared endpoint classes', async () => {
  const { tenantId, collectionId, scope, save } = fixture();
  getDb().prepare('INSERT INTO collections (id, tenant_id, name, updated_at) VALUES (?, ?, ?, ?)')
    .run(collectionId, tenantId, 'Equipment', nowIso());
  save({ classes, relation_types: [{ name: 'MONITORS', label: 'monitors', sourceTypes: [' Person '], target_type: ' System ' }] });
  const sentence = 'Operator Kim monitors Gateway A.';
  await ingestDocument({
    tenantId, collectionId, principalId: 'author', title: 'Monitoring', filename: 'monitoring.md',
    mimeType: 'text/markdown', buffer: Buffer.from(sentence + ' Gateway A monitors Operator Kim.'), securityLabel: 'public',
  });
  expect(listAutomaticRelationCandidates(scope).items).toMatchObject([{ type: 'MONITORS', sentence }]);
});

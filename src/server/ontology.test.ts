import { adapterRegistry } from './adapters.js';
import { beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from './app.js';
import { createApproval } from './approvals.js';
import { getDb } from './db.js';
import { id, nowIso, sha256 } from './id.js';
import { recordStatement } from './knowledge.js';
import { seedIfEmpty } from './seed.js';
import { ingestDocument } from './ingest.js';

type Headers = Record<string, string>;
type JsonRecord = Record<string, any>;

const app = createApp();
const suiteToken = crypto.randomUUID().replaceAll('-', '').slice(0, 12);

function tenant(label: string): string {
  return `test_ontology_${label}_${suiteToken}`;
}

function principal(
  tenantId: string,
  principalId = `user_ontology_${suiteToken}`,
  roles = 'employee,knowledge-curator,knowledge-admin',
  projects: string[] = [],
): Headers {
  return {
    'x-tenant-id': tenantId,
    'x-principal-id': principalId,
    'x-clearance': 'restricted',
    'x-collections': 'col_policies,col_projects,col_product,col_security',
    'x-projects': projects.join(','),
    'x-roles': roles,
  };
}

function idempotencyKey(label: string): string {
  return `${label}-${crypto.randomUUID()}`;
}

function postExtension(headers: Headers, body: JsonRecord) {
  return request(app)
    .post('/api/v1/ontology/extensions')
    .set(headers)
    .set('idempotency-key', idempotencyKey('ontology-extension'))
    .send(body);
}

function decide(headers: Headers, approvalId: string, decision: 'approved' | 'rejected', reason: string) {
  return request(app)
    .post(`/api/v1/approvals/${approvalId}/decision`)
    .set(headers)
    .set('idempotency-key', idempotencyKey('ontology-approval'))
    .send({ decision, reason });
}

async function callTool(headers: Headers, name: string, args: JsonRecord): Promise<JsonRecord> {
  const response = await request(app).post('/mcp').set(headers).send({
    jsonrpc: '2.0',
    id: crypto.randomUUID(),
    method: 'tools/call',
    params: { name, arguments: args },
  }).expect(200);
  expect(response.body.error, JSON.stringify(response.body.error)).toBeUndefined();
  return response.body.result.structuredContent as JsonRecord;
}

function extensionRecord(body: JsonRecord): JsonRecord {
  return (body.extension && typeof body.extension === 'object' ? body.extension : body) as JsonRecord;
}

function extensionId(body: JsonRecord): string {
  const extension = extensionRecord(body);
  return String(extension.id ?? extension.extension_id ?? body.extension_id ?? '');
}

function approvalId(body: JsonRecord): string {
  const extension = extensionRecord(body);
  return String(body.approval_id ?? extension.approval_id ?? '');
}

function currentVersion(body: JsonRecord): string {
  return String(body.current_version ?? body.version ?? body.ontology_version ?? '');
}

function semver(version: string): [number, number, number] {
  expect(version).toMatch(/^\d+\.\d+\.\d+$/);
  return version.split('.').map(Number) as [number, number, number];
}

function expectVersionBump(previous: string, next: string, grade: 'major' | 'minor' | 'patch'): void {
  const [previousMajor, previousMinor, previousPatch] = semver(previous);
  const [nextMajor, nextMinor, nextPatch] = semver(next);
  if (grade === 'major') expect([nextMajor, nextMinor, nextPatch]).toEqual([previousMajor + 1, 0, 0]);
  if (grade === 'minor') expect([nextMajor, nextMinor, nextPatch]).toEqual([previousMajor, previousMinor + 1, 0]);
  if (grade === 'patch') expect([nextMajor, nextMinor, nextPatch]).toEqual([previousMajor, previousMinor, previousPatch + 1]);
}

function namedValue(value: unknown): string {
  if (typeof value === 'string') return value;
  if (!value || typeof value !== 'object') return '';
  const record = value as JsonRecord;
  return String(record.name ?? record.type ?? record.id ?? record.relation_type ?? '');
}

function stateHas(body: JsonRecord, collection: 'classes' | 'properties' | 'relation_types' | 'constraints', name: string): boolean {
  const state = body.state && typeof body.state === 'object' ? body.state as JsonRecord : body;
  const values = Array.isArray(state[collection]) ? state[collection] as unknown[] : [];
  return values.some((value) => namedValue(value) === name);
}

function insertEntity(tenantId: string, entityId: string, type: string, name: string, projectId: string | null = null): void {
  const timestamp = nowIso();
  getDb().prepare(`INSERT INTO entities
    (id, tenant_id, type, name, aliases_json, external_id, status, summary, project_id,
     security_label, evidence_id, created_at, updated_at)
    VALUES (?, ?, ?, ?, '[]', ?, 'published', '', ?, 'internal', NULL, ?, ?)`) 
    .run(entityId, tenantId, type, name, entityId, projectId, timestamp, timestamp);
}

beforeAll(async () => { await seedIfEmpty(); });

describe('Ontology extensions, versions, temporal knowledge, and timelines', () => {
  it('protects pack history across collection scopes, tenants, and reader roles', async () => {
    const headers = principal('acme');
    const restricted = { ...headers, 'x-collections': 'col_product' };
    const reader = { ...headers, 'x-roles': 'employee' };
    const hidden = await request(app).post('/api/v1/ontology/packs').set(headers)
      .send({ name: `Private ${suiteToken}`, collection_id: 'col_security' }).expect(201);
    const extension = await postExtension(headers, {
      scope_type: 'package', package_id: hidden.body.id, description: 'Restricted pack definition',
      classes: [`PrivateConcept${suiteToken}`], change_kind: 'addition',
    }).expect(201);
    const historyUrl = `/api/v1/ontology/extensions?scope_type=package&package_id=${hidden.body.id}`;
    await request(app).get(historyUrl).set(reader).expect(403);
    await request(app).get(historyUrl).set(restricted).expect(404);
    await request(app).get(historyUrl).set(principal(tenant('other'))).expect(404);
    await request(app).get('/api/v1/ontology/extensions?package_id=missing-pack').set(headers).expect(404);
    await request(app).get('/api/v1/ontology/extensions?scope_type=invalid').set(headers).expect(400);
    await request(app).get(`${historyUrl.replace('scope_type=package', 'scope_type=tenant')}`).set(headers).expect(400);
    const all = await request(app).get('/api/v1/ontology/extensions').set(restricted).expect(200);
    expect(JSON.stringify(all.body)).not.toContain(extensionId(extension.body));
    expect(JSON.stringify(all.body)).not.toContain(`PrivateConcept${suiteToken}`);
    const allowed = await request(app).get(historyUrl).set(headers).expect(200);
    expect(allowed.body.extensions).toContainEqual(expect.objectContaining({ id: extensionId(extension.body) }));
    // Ordinary readers still use the effective schema for active, visible packs.
    await request(app).get(`/api/v1/ontology?package_id=${hidden.body.id}`).set(reader).expect(200);
  });

  it('KNO-002 stores tenant and package extensions, validates their schema, and governs relation declarations', async () => {
    const tenantId = tenant('domain');
    const headers = principal(tenantId);
    const projectId = id('ent');
    const personId = id('ent');
    const className = `ServiceCapability${suiteToken}`;
    const propertyName = `capability_owner_${suiteToken}`;
    const relationType = `SUPPORTED_BY_${suiteToken.toUpperCase()}`;
    const createdPack = await request(app).post('/api/v1/ontology/packs').set(headers)
      .send({ name: `Support ${suiteToken}`, description: 'Support service ontology' }).expect(201);
    const packageId = String(createdPack.body.id);
    expect(createdPack.body).toMatchObject({ name: `Support ${suiteToken}`, version: '0.0.0', status: 'active' });
    insertEntity(tenantId, projectId, 'Project', 'Extension test project');
    insertEntity(tenantId, personId, 'Person', 'Extension test owner');

    const packageExtension = await postExtension(headers, {
      scope_type: 'package',
      package_id: packageId,
      description: 'A package-scoped service capability ontology extension',
      classes: [{ name: className, description: 'A supported service capability' }],
      properties: [{ name: propertyName, domain: [className], range: ['Person'], required: true }],
      relation_types: [{ name: relationType, domain: ['Project'], range: ['Person'] }],
      constraints: [{ type: 'no_self_relation', relation_type: relationType }],
      change_kind: 'addition',
    }).expect(201);
    expect(extensionId(packageExtension.body)).toMatch(/^ontx_/);
    expect(extensionRecord(packageExtension.body)).toMatchObject({
      scope_type: 'package',
      package_id: packageId,
      status: 'applied',
      risk_classification: 'additive',
    });
    semver(currentVersion(packageExtension.body));

    const tenantClass = `TenantConcept${suiteToken}`;
    const tenantExtension = await postExtension(headers, {
      scope_type: 'tenant',
      description: 'A tenant-scoped class addition',
      classes: [{ name: tenantClass }],
      change_kind: 'addition',
    }).expect(201);
    expect(extensionRecord(tenantExtension.body)).toMatchObject({ scope_type: 'tenant', status: 'applied' });

    const invalidPackage = await postExtension(headers, {
      scope_type: 'package',
      classes: [{ name: `InvalidPackageConcept${suiteToken}` }],
      change_kind: 'addition',
    }).expect(400);
    expect(invalidPackage.body).toMatchObject({
      type: expect.stringMatching(/^https:\/\//),
      status: 400,
      code: expect.any(String),
      detail: expect.any(String),
    });

    const listed = await request(app).get('/api/v1/ontology/extensions').set(headers).expect(200);
    expect(currentVersion(listed.body)).toBe(currentVersion(tenantExtension.body));
    expect(listed.body.extensions).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: extensionId(packageExtension.body), scope_type: 'package', package_id: packageId }),
      expect.objectContaining({ id: extensionId(tenantExtension.body), scope_type: 'tenant' }),
    ]));
    expect(stateHas(listed.body, 'classes', className)).toBe(false);
    expect(stateHas(listed.body, 'classes', tenantClass)).toBe(true);
    expect(stateHas(listed.body, 'relation_types', relationType)).toBe(false);
    const packageOntology = await request(app).get('/api/v1/ontology').query({ package_id: packageId }).set(headers).expect(200);
    expect(packageOntology.body.package_version).toBe(currentVersion(packageExtension.body));
    expect(stateHas(packageOntology.body, 'classes', className)).toBe(true);
    expect(stateHas(packageOntology.body, 'relation_types', relationType)).toBe(true);
    const packList = await request(app).get('/api/v1/ontology/packs').set(headers).expect(200);
    expect(packList.body.packs).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: packageId, version: '0.1.0', metrics: expect.objectContaining({ definitions: 4, applied_extensions: 1 }) }),
    ]));
    const packSearch = await request(app).get('/api/v1/search').query({ q: relationType, ontology_package_id: packageId })
      .set(headers).expect(200);
    expect(packSearch.body.plan.ontologyMatches).toContainEqual({ kind: 'relation', name: relationType });

    const declared = await callTool(headers, 'ontology.validate', {
      package_id: packageId,
      payload: { relation: { source_id: projectId, target_id: personId, type: relationType } },
    });
    expect(declared.data).toMatchObject({ valid: true, errors: [] });

    const constrained = await callTool(headers, 'ontology.validate', {
      package_id: packageId,
      payload: { relation: { source_id: personId, target_id: projectId, type: relationType } },
    });
    expect(constrained.data.valid).toBe(false);

    const missingRequiredProperty = await callTool(headers, 'ontology.validate', {
      package_id: packageId,
      payload: { entity: { type: className, name: 'Capability without its required owner' } },
    });
    expect(missingRequiredProperty.data.valid).toBe(false);
    const completeEntity = await callTool(headers, 'ontology.validate', {
      package_id: packageId,
      payload: { entity: { type: className, name: 'Complete capability', properties: { [propertyName]: personId } } },
    });
    expect(completeEntity.data.valid).toBe(true);

    const undeclared = await callTool(headers, 'ontology.validate', {
      payload: { relation: { source_id: projectId, target_id: personId, type: `UNDECLARED_${suiteToken.toUpperCase()}` } },
    });
    expect(undeclared.data.valid).toBe(false);
    expect(undeclared.data.errors).toEqual(expect.arrayContaining([expect.any(String)]));
  });

  it('KNO-003 applies semantic compatibility grades and rolls back to a recorded ontology state', async () => {
    const tenantId = tenant('version');
    const requesterId = `user_version_requester_${suiteToken}`;
    const requester = principal(tenantId, requesterId);
    const approver = principal(tenantId, `user_version_approver_${suiteToken}`, 'employee,knowledge-admin');
    const initial = await request(app).get('/api/v1/ontology/extensions').set(requester).expect(200);
    const initialVersion = currentVersion(initial.body);
    semver(initialVersion);
    const className = `VersionedConcept${suiteToken}`;

    const addition = await postExtension(requester, {
      scope_type: 'tenant',
      description: 'Initial versioned class',
      classes: [{ name: className }],
      change_kind: 'addition',
    }).expect(201);
    const extensionIdValue = extensionId(addition.body);
    const additionVersion = currentVersion(addition.body);
    expectVersionBump(initialVersion, additionVersion, 'minor');

    const description = await postExtension(requester, {
      scope_type: 'tenant',
      target_extension_id: extensionIdValue,
      description: 'Clarified prose only; ontology shape is unchanged',
      change_kind: 'description',
    }).expect(201);
    const descriptionVersion = currentVersion(description.body);
    expectVersionBump(additionVersion, descriptionVersion, 'patch');

    const removal = await postExtension(requester, {
      scope_type: 'tenant',
      target_extension_id: extensionIdValue,
      description: 'Remove the versioned concept',
      classes: [{ name: className }],
      change_kind: 'removal',
    }).expect(202);
    expect(extensionRecord(removal.body)).toMatchObject({ status: 'pending_review', risk_classification: 'destructive' });
    const removalApprovalId = approvalId(removal.body);
    expect(removalApprovalId).toMatch(/^apr_/);
    expect((await decide(approver, removalApprovalId, 'approved', 'Removal and compatibility impact reviewed')).status).toBe(200);

    const afterRemoval = await request(app).get('/api/v1/ontology/extensions').set(requester).expect(200);
    const removalVersion = currentVersion(afterRemoval.body);
    expectVersionBump(descriptionVersion, removalVersion, 'major');
    expect(stateHas(afterRemoval.body, 'classes', className)).toBe(false);
    expect(afterRemoval.body.versions).toEqual(expect.arrayContaining([
      expect.objectContaining({ version: additionVersion, compatibility_grade: 'minor' }),
      expect.objectContaining({ version: descriptionVersion, compatibility_grade: 'patch' }),
      expect.objectContaining({ version: removalVersion, compatibility_grade: 'major' }),
    ]));

    const rollback = await request(app)
      .post('/api/v1/ontology/rollback')
      .set(requester)
      .set('idempotency-key', idempotencyKey('ontology-rollback'))
      .send({ target_version: descriptionVersion })
      .expect(202);
    expect(rollback.body).toMatchObject({
      target_version: descriptionVersion,
      approval_status: 'pending',
      risk_classification: 'destructive',
    });
    const employee = { ...principal(tenantId, `user_employee_${suiteToken}`, 'employee'), 'x-collections': '' };
    const denied = await decide(employee, rollback.body.approval_id, 'approved', 'Rollback reviewed').expect(403);
    expect(denied.body.code).toBe('DUAL_CONTROL_ADMIN_REQUIRED');
    const unchanged = await request(app).get('/api/v1/ontology/extensions').set(requester).expect(200);
    expect(currentVersion(unchanged.body)).toBe(removalVersion);

    const rollbackDecision = await decide(
      approver, String(rollback.body.approval_id), 'approved', 'Rollback target and compatibility impact reviewed',
    ).expect(200);
    expect(rollbackDecision.body.ontology).toMatchObject({
      target_version: descriptionVersion,
      approval_status: 'executed',
    });

    const restored = await request(app).get('/api/v1/ontology/extensions').set(requester).expect(200);
    expect(currentVersion(restored.body)).toBe(currentVersion(rollbackDecision.body.ontology));
    expect(stateHas(restored.body, 'classes', className)).toBe(true);
    const rollbackVersion = (restored.body.versions as JsonRecord[]).find((version) =>
      version.change_kind === 'rollback' && version.rollback_to_version === descriptionVersion);
    expect(rollbackVersion).toMatchObject({
      rollback_from_version: removalVersion,
      rollback_to_version: descriptionVersion,
      is_current: expect.anything(),
    });
  });

  it('KNO-013 auto-approves additive proposals but blocks destructive proposals for independent human review', async () => {
    const tenantId = tenant('review');
    const requesterId = `user_review_requester_${suiteToken}`;
    const requester = principal(tenantId, requesterId);
    const reviewer = principal(tenantId, `user_review_human_${suiteToken}`, 'employee,knowledge-admin');
    const className = `ReviewedConcept${suiteToken}`;

    const additive = await postExtension(requester, {
      scope_type: 'tenant',
      description: 'Safe additive proposal',
      classes: [{ name: className }],
      change_kind: 'addition',
    }).expect(201);
    expect(extensionRecord(additive.body)).toMatchObject({ status: 'applied', risk_classification: 'additive' });
    const targetExtensionId = extensionId(additive.body);

    const disguisedNarrowing = await postExtension(requester, {
      scope_type: 'tenant',
      description: 'An overwrite cannot bypass review by claiming to be additive',
      classes: [{ name: className, required_properties: ['restricted_field'] }],
      change_kind: 'addition',
    }).expect(202);
    expect(extensionRecord(disguisedNarrowing.body)).toMatchObject({
      status: 'pending_review', risk_classification: 'destructive', change_kind: 'narrowing',
    });

    const destructive = await postExtension(requester, {
      scope_type: 'tenant',
      target_extension_id: targetExtensionId,
      description: 'Destructive removal requiring review',
      classes: [{ name: className }],
      change_kind: 'removal',
    }).expect(202);
    expect(extensionRecord(destructive.body)).toMatchObject({ status: 'pending_review', risk_classification: 'destructive' });
    const reviewApprovalId = approvalId(destructive.body);
    expect(reviewApprovalId).toMatch(/^apr_/);

    const stillApplied = await request(app).get('/api/v1/ontology/extensions').set(requester).expect(200);
    expect(stateHas(stillApplied.body, 'classes', className)).toBe(true);

    const selfApproval = await decide(requester, reviewApprovalId, 'approved', 'Attempting self approval');
    expect(selfApproval.status).toBe(409);
    expect(selfApproval.body).toMatchObject({ code: 'SELF_APPROVAL_FORBIDDEN', status: 409 });
    expect((getDb().prepare('SELECT status FROM approvals WHERE tenant_id = ? AND id = ?')
      .get(tenantId, reviewApprovalId) as JsonRecord).status).toBe('pending');

    expect((await decide(reviewer, reviewApprovalId, 'approved', 'Independent reviewer approved the destructive diff')).status).toBe(200);
    const applied = await request(app).get('/api/v1/ontology/extensions').set(requester).expect(200);
    expect(stateHas(applied.body, 'classes', className)).toBe(false);
    const proposal = (applied.body.extensions as JsonRecord[]).find((extension) => extension.id === extensionId(destructive.body));
    expect(proposal).toMatchObject({ status: 'applied', approval_id: reviewApprovalId });
    expect((getDb().prepare('SELECT status FROM approvals WHERE tenant_id = ? AND id = ?')
      .get(tenantId, reviewApprovalId) as JsonRecord).status).toBe('executed');
  });

  it('KNO-008 defensively migrates temporal columns, supersedes statements, and answers statement queries as of validity time', async () => {
    const tenantId = tenant('statements');
    const entityId = id('ent');
    const headers = principal(tenantId);
    insertEntity(tenantId, entityId, 'Project', 'Temporal statement project');
    const sourceCollection = id('col'); headers['x-collections'] += `,${sourceCollection}`; headers['x-projects'] = entityId;
    const source = await ingestDocument({tenantId, principalId: 'fixture', collectionId: sourceCollection, projectId: entityId,
      title: `Temporal observation ${tenantId}`, filename: 'temporal.txt', mimeType: 'text/plain', buffer: Buffer.from(`Temporal observation ${tenantId}`), securityLabel: 'internal'});
    const evidenceId = String(getDb().prepare('SELECT id FROM evidence WHERE document_id=? AND tenant_id=?').get(source.documentId, tenantId)!.id);
    const predicate = `release.status.${suiteToken}`;
    const firstObserved = '2026-02-01T00:00:00.000Z';
    const secondObserved = '2026-03-01T00:00:00.000Z';

    const relationColumns = new Set((getDb().prepare('PRAGMA table_info(relations)').all() as Array<{ name: string }>).map((column) => column.name));
    const statementColumns = new Set((getDb().prepare('PRAGMA table_info(statements)').all() as Array<{ name: string }>).map((column) => column.name));
    for (const column of ['valid_from', 'valid_to', 'observed_at', 'superseded']) {
      expect(relationColumns.has(column), `relations.${column}`).toBe(true);
      expect(statementColumns.has(column), `statements.${column}`).toBe(true);
    }

    const first = recordStatement({
      tenantId,
      subjectId: entityId,
      predicate,
      objectText: 'The release is in private preview.',
      knowledgeType: 'Fact',
      knowledgeStatus: 'approved',
      confidence: 0.9,
      evidenceIds: [evidenceId],
      securityLabel: 'internal',
      validFrom: '2026-01-01T00:00:00.000Z',
      observedAt: firstObserved,
    });
    const second = recordStatement({
      tenantId,
      subjectId: entityId,
      predicate,
      objectText: 'The release is generally available.',
      knowledgeType: 'Fact',
      knowledgeStatus: 'approved',
      confidence: 0.95,
      evidenceIds: [evidenceId],
      securityLabel: 'internal',
      validFrom: secondObserved,
      validTo: '2099-12-31T23:59:59.000Z',
      observedAt: secondObserved,
    });

    const storedFirst = getDb().prepare(`SELECT valid_from, valid_to, observed_at, superseded, superseded_at, superseded_by
      FROM statements WHERE tenant_id = ? AND id = ?`).get(tenantId, first.statementId) as JsonRecord;
    const storedSecond = getDb().prepare(`SELECT valid_from, valid_to, observed_at, superseded
      FROM statements WHERE tenant_id = ? AND id = ?`).get(tenantId, second.statementId) as JsonRecord;
    expect(storedFirst).toMatchObject({
      valid_from: '2026-01-01T00:00:00.000Z',
      valid_to: secondObserved,
      observed_at: firstObserved,
      superseded: 1,
      superseded_at: secondObserved,
      superseded_by: second.statementId,
    });
    expect(storedSecond).toMatchObject({
      valid_from: secondObserved,
      valid_to: '2099-12-31T23:59:59.000Z',
      observed_at: secondObserved,
      superseded: 0,
    });

    const historical = await request(app).get('/api/v1/statements')
      .query({ subject_id: entityId, as_of: '2026-02-15T00:00:00.000Z' }).set(headers).expect(200);
    expect((historical.body.statements as JsonRecord[]).map((statement) => statement.id)).toEqual([first.statementId]);

    const currentAtTime = await request(app).get('/api/v1/statements')
      .query({ subject_id: entityId, as_of: '2026-04-01T00:00:00.000Z' }).set(headers).expect(200);
    expect((currentAtTime.body.statements as JsonRecord[]).map((statement) => statement.id)).toEqual([second.statementId]);

    const current = await request(app).get('/api/v1/statements').query({ subject_id: entityId }).set(headers).expect(200);
    expect((current.body.statements as JsonRecord[]).map((statement) => statement.id)).toEqual([second.statementId]);
  });

  it('KNO-008 filters graph relations by validity windows and superseded state', async () => {
    const tenantId = tenant('graph');
    const sourceId = id('ent');
    const historicalTargetId = id('ent');
    const currentTargetId = id('ent');
    const headers = principal(tenantId);
    insertEntity(tenantId, sourceId, 'Project', 'Temporal graph source');
    insertEntity(tenantId, historicalTargetId, 'System', 'Historical dependency');
    insertEntity(tenantId, currentTargetId, 'System', 'Current dependency');
    const historicalRelationId = id('rel');
    const currentRelationId = id('rel');

    getDb().prepare(`INSERT INTO relations
      (id, tenant_id, source_id, target_id, type, label, confidence, status, valid_from, valid_to,
       observed_at, superseded, superseded_at, superseded_by, extractor_version, evidence_id,
       security_label, created_at)
      VALUES (?, ?, ?, ?, 'USES', 'historical dependency', 0.9, 'approved', ?, ?, ?, 1, ?, ?,
        'ontology-test@1.0.0', NULL, 'internal', ?)`) 
      .run(historicalRelationId, tenantId, sourceId, historicalTargetId,
        '2026-01-01T00:00:00.000Z', '2026-02-28T23:59:59.000Z', '2026-01-01T00:00:00.000Z',
        '2026-03-01T00:00:00.000Z', currentRelationId, '2026-01-01T00:00:00.000Z');
    getDb().prepare(`INSERT INTO relations
      (id, tenant_id, source_id, target_id, type, label, confidence, status, valid_from, valid_to,
       observed_at, superseded, extractor_version, evidence_id, security_label, created_at)
      VALUES (?, ?, ?, ?, 'USES', 'current dependency', 0.95, 'approved', ?, NULL, ?, 0,
        'ontology-test@1.0.0', NULL, 'internal', ?)`) 
      .run(currentRelationId, tenantId, sourceId, currentTargetId,
        '2026-03-01T00:00:00.000Z', '2026-03-01T00:00:00.000Z', '2026-03-01T00:00:00.000Z');

    const historical = await request(app).get('/api/v1/graph')
      .query({ root: sourceId, depth: 1, as_of: '2026-02-15T00:00:00.000Z' }).set(headers).expect(200);
    expect((historical.body.edges as JsonRecord[]).map((edge) => edge.id)).toContain(historicalRelationId);
    expect((historical.body.edges as JsonRecord[]).map((edge) => edge.id)).not.toContain(currentRelationId);

    const currentAtTime = await request(app).get('/api/v1/graph')
      .query({ root: sourceId, depth: 1, as_of: '2026-04-01T00:00:00.000Z' }).set(headers).expect(200);
    expect((currentAtTime.body.edges as JsonRecord[]).map((edge) => edge.id)).toContain(currentRelationId);
    expect((currentAtTime.body.edges as JsonRecord[]).map((edge) => edge.id)).not.toContain(historicalRelationId);

    const current = await request(app).get('/api/v1/graph').query({ root: sourceId, depth: 1 }).set(headers).expect(200);
    expect((current.body.edges as JsonRecord[]).map((edge) => edge.id)).toContain(currentRelationId);
    expect((current.body.edges as JsonRecord[]).map((edge) => edge.id)).not.toContain(historicalRelationId);
  });

  it('KNO-012 returns an ordered entity timeline with document, statement, workflow, and approval references', async () => {
    const tenantId = tenant('timeline');
    const entityId = id('ent');
    const requesterId = `user_timeline_requester_${suiteToken}`;
    const requester = principal(tenantId, requesterId, 'employee,knowledge-curator,knowledge-admin', [entityId]);
    const reviewer = principal(tenantId, `user_timeline_reviewer_${suiteToken}`, 'employee,knowledge-admin', [entityId]);
    insertEntity(tenantId, entityId, 'Project', 'Timeline aggregation project');

    const documentId = id('doc');
    const firstVersionId = id('ver');
    const secondVersionId = id('ver');
    const evidenceId = id('evd');
    const documentCreated = '2026-01-05T09:00:00.000Z';
    adapterRegistry.resolve('objectStore').write(`${tenantId}/${documentId}/v1.txt`, `${documentId}:v1`);
    adapterRegistry.resolve('objectStore').write(`${tenantId}/${documentId}/v2.txt`, `${documentId}:v2`);
    getDb().prepare(`INSERT INTO documents
      (id, tenant_id, collection_id, project_id, title, source_type, mime_type, status, security_label,
       author, language, content_hash, current_version, summary, sensitivity_summary, retention_until,
       created_at, updated_at)
      VALUES (?, ?, 'col_projects', ?, 'Timeline source document', 'upload', 'text/plain', 'published',
        'internal', 'timeline test', 'en', ?, 2, '', '{}', NULL, ?, ?)`) 
      .run(documentId, tenantId, entityId, sha256(`${documentId}:current`), documentCreated, '2026-02-05T09:00:00.000Z');
    getDb().prepare(`INSERT INTO document_versions
      (id, tenant_id, document_id, version, content_hash, object_path, parser_id, parser_version,
       normalized_content, ocr_confidence, ocr_regions, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 'timeline-parser', '1.0.0', ?, NULL, '[]', ?)`) 
      .run(firstVersionId, tenantId, documentId, 1, sha256(`${documentId}:v1`), `${tenantId}/${documentId}/v1.txt`,
        'Timeline version one', documentCreated);
    getDb().prepare(`INSERT INTO document_versions
      (id, tenant_id, document_id, version, content_hash, object_path, parser_id, parser_version,
       normalized_content, ocr_confidence, ocr_regions, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 'timeline-parser', '1.0.0', ?, NULL, '[]', ?)`) 
      .run(secondVersionId, tenantId, documentId, 2, sha256(`${documentId}:v2`), `${tenantId}/${documentId}/v2.txt`,
        'Timeline version two', '2026-02-05T09:00:00.000Z');
    const fragmentId = id('frg');
    getDb().prepare(`INSERT INTO fragments(id,tenant_id,document_id,version_id,collection_id,project_id,ordinal,content,token_count,location,language,security_label,analyzer_id,analyzer_version,vector_json,created_at)
      VALUES (?,?,?,?,'col_projects',?,0,'Timeline evidence',2,'version 2','en','internal','fixture','1','[]',?)`)
      .run(fragmentId, tenantId, documentId, secondVersionId, entityId, '2026-02-05T09:00:00.000Z');
    getDb().prepare(`INSERT INTO evidence
      (id, tenant_id, document_id, fragment_id, quote, location, confidence, source_authority,
       security_label, created_at)
      VALUES (?, ?, ?, ?, 'Timeline evidence', 'version 2', 0.95, 'internal', 'internal', ?)`) 
      .run(evidenceId, tenantId, documentId, fragmentId, '2026-02-05T09:00:00.000Z');

    const predicate = `timeline.status.${suiteToken}`;
    const firstStatement = recordStatement({
      tenantId, subjectId: entityId, predicate, objectText: 'Timeline state one', knowledgeType: 'Fact',
      knowledgeStatus: 'approved', confidence: 0.9, evidenceIds: [evidenceId], securityLabel: 'internal',
      validFrom: '2026-02-10T00:00:00.000Z', observedAt: '2026-02-10T10:00:00.000Z',
    });
    const secondStatement = recordStatement({
      tenantId, subjectId: entityId, predicate, objectText: 'Timeline state two', knowledgeType: 'Fact',
      knowledgeStatus: 'approved', confidence: 0.95, evidenceIds: [evidenceId], securityLabel: 'internal',
      validFrom: '2026-03-10T00:00:00.000Z', observedAt: '2026-03-10T10:00:00.000Z',
    });

    const workflowId = `wf_timeline_${suiteToken}`;
    const runId = id('run');
    getDb().prepare(`INSERT INTO workflows
      (id, tenant_id, version, title, description, risk, definition_json, status, created_at)
      VALUES (?, ?, '1.0.0', 'Timeline decision workflow', '', 'R2', '{}', 'published', ?)`) 
      .run(workflowId, tenantId, '2026-04-01T00:00:00.000Z');
    getDb().prepare(`INSERT INTO workflow_runs
      (id, tenant_id, workflow_id, workflow_version, plan_id, status, inputs_json, step_state_json,
       outputs_json, verification_json, artifact_hash, evidence_refs_json, current_step_id, error,
       created_at, updated_at, started_at, verified_at, completed_at)
      VALUES (?, ?, ?, '1.0.0', NULL, 'completed', ?, '[]', ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?)`) 
      .run(runId, tenantId, workflowId, JSON.stringify({ entity_id: entityId }),
        JSON.stringify({ decision: 'proceed' }), JSON.stringify({ passed: true }), sha256(`${runId}:artifact`),
        JSON.stringify([evidenceId]), '2026-04-01T08:00:00.000Z', '2026-04-01T10:00:00.000Z',
        '2026-04-01T08:30:00.000Z', '2026-04-01T10:00:00.000Z', '2026-04-01T10:00:00.000Z');

    const approval = createApproval({
      tenantId,
      requestedBy: requesterId,
      requesterType: 'user',
      requestType: 'manual',
      riskLevel: 'R3',
      summary: 'Approve a timeline decision for the entity',
      action: {
        toolName: 'timeline.decision',
        toolVersion: '1.0.0',
        argumentsHash: sha256(entityId),
        target: { entity_id: entityId },
        sessionId: null,
      },
      diff: { entity_id: entityId, decision: 'proceed' },
      preview: { entity_id: entityId, workflow_run_id: runId },
      correlationId: id('trc'),
    });
    expect((await decide(reviewer, approval.id, 'approved', 'Entity decision reviewed')).status).toBe(200);

    const response = await request(app).get(`/api/v1/entities/${entityId}/timeline`).set(requester).expect(200);
    const events = (response.body.events ?? response.body.timeline) as JsonRecord[];
    expect(Array.isArray(events)).toBe(true);
    expect(events.length).toBeGreaterThanOrEqual(7);
    const timestamps = events.map((event) => Date.parse(String(event.timestamp)));
    expect(timestamps.every(Number.isFinite)).toBe(true);
    expect(timestamps).toEqual([...timestamps].sort((left, right) => left - right));
    expect(events.every((event) => typeof event.type === 'string' && event.type.length > 0
      && typeof event.summary === 'string' && event.summary.length > 0)).toBe(true);
    expect(events.every((event) => event.source_reference || event.source || event.evidence
      || event.evidence_id || (Array.isArray(event.evidence_ids) && event.evidence_ids.length > 0))).toBe(true);

    const types = events.map((event) => String(event.type).toLocaleLowerCase());
    expect(types.some((type) => type.includes('document'))).toBe(true);
    expect(types.some((type) => type.includes('statement') && !type.includes('supersed'))).toBe(true);
    expect(types.some((type) => type.includes('supersed'))).toBe(true);
    expect(types.some((type) => type.includes('workflow'))).toBe(true);
    expect(types.some((type) => type.includes('approval'))).toBe(true);
    expect(events.some((event) => JSON.stringify(event).includes(firstVersionId))).toBe(true);
    expect(events.some((event) => JSON.stringify(event).includes(secondVersionId))).toBe(true);
    expect(events.some((event) => JSON.stringify(event).includes(firstStatement.statementId))).toBe(true);
    expect(events.some((event) => JSON.stringify(event).includes(secondStatement.statementId))).toBe(true);
    expect(events.some((event) => JSON.stringify(event).includes(runId))).toBe(true);
    expect(events.some((event) => JSON.stringify(event).includes(approval.id))).toBe(true);

    await request(app).get(`/api/v1/entities/${entityId}/timeline`)
      .set(principal(`${tenantId}_other`, `user_other_${suiteToken}`)).expect(404);
  });
});

// Read-only review of production code; all fixtures live in a fresh temporary DB.
// Run after npm run build: node scripts/review-2026-09-25.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import request from 'supertest';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'paikp-review-'));
process.env.PAIKP_DATA_DIR = dataDir;
process.env.PAIKP_SEED_DEMO = 'false';
process.env.PAIKP_AUTH_MODE = 'demo';
const { createApp } = await import('../dist-server/server/app.js');
const { getDb, closeDb } = await import('../dist-server/server/db.js');
const { config } = await import('../dist-server/server/config.js');
const { AuthorizationService } = await import('../dist-server/server/authz.js');
const { ingestDocument } = await import('../dist-server/server/ingest.js');
const { createLocalSession } = await import('../dist-server/server/local-auth.js');
const { createTenant, softDeleteTenant } = await import('../dist-server/server/enterprise.js');
const { searchKnowledge } = await import('../dist-server/server/search.js');
const { buildContextPack } = await import('../dist-server/server/context-pack.js');
const { createWorkflowDefinition, startWorkflowRun } = await import('../dist-server/server/workflows.js');
const { adapterRegistry } = await import('../dist-server/server/adapters.js');
const { createBackup } = await import('../dist-server/server/backup.js');
const db = getDb();
const app = createApp();
const observed = {};
const tenant = 'review_tenant';
const stamp = new Date().toISOString();
const reader = { 'x-tenant-id': tenant, 'x-principal-id': 'reader', 'x-roles': 'employee',
  'x-collections': 'review_allowed', 'x-projects': 'review_member', 'x-clearance': 'internal' };
const invoke = (r) => r.timeout({ response: 8000, deadline: 10000 });

try {
  createTenant({ tenantId: tenant, name: 'Review fixture', principalId: 'fixture', correlationId: 'review' });
  for (const collection of ['review_allowed', 'review_forbidden']) {
    db.prepare('INSERT INTO collections (id, tenant_id, name, updated_at) VALUES (?, ?, ?, ?)')
      .run(collection, tenant, collection, stamp);
  }
  const upload = await invoke(request(app).post('/api/v1/documents').set(reader)
    .field('collection_id', 'review_forbidden').field('title', 'Review private collection injection')
    .attach('file', Buffer.from('An unauthorized collection received this unique review document.'), 'review.md'));
  const injected = db.prepare('SELECT collection_id, status FROM documents WHERE id = ?').get(upload.body.documentId || '');
  observed.unauthorizedUpload = { httpStatus: upload.status, stored: injected || null };
  assert.equal(upload.status, 201);
  assert.equal(injected.collection_id, 'review_forbidden');
  const directRead = await invoke(request(app).get(`/api/v1/documents/${upload.body.documentId}`).set(reader));
  const jobs = await invoke(request(app).get('/api/v1/jobs').set(reader));
  const telemetry = await invoke(request(app).get('/api/v1/telemetry/export').set(reader));
  observed.operationsLeak = { directDocumentStatus: directRead.status, jobsStatus: jobs.status,
    jobsContainHiddenDocument: JSON.stringify(jobs.body).includes(upload.body.documentId),
    telemetryStatus: telemetry.status,
    telemetryContainsHiddenDocument: JSON.stringify(telemetry.body).includes(upload.body.documentId) };
  assert.equal(directRead.status, 404);
  assert.equal(observed.operationsLeak.jobsContainHiddenDocument, true);
  assert.equal(observed.operationsLeak.telemetryContainsHiddenDocument, true);
  await invoke(request(app).post('/api/v1/subscriptions').set(reader).send({ target_type: 'topic', keyword: 'reviewsecrettopic' })).expect(201);
  const hiddenTopic = await ingestDocument({ tenantId: tenant, principalId: 'another_user', title: 'Restricted topic fixture',
    filename: 'secret-topic.md', mimeType: 'text/markdown', collectionId: 'review_forbidden', securityLabel: 'restricted',
    buffer: Buffer.from('reviewsecrettopic exists only in this restricted document.') });
  const notices = await invoke(request(app).get('/api/v1/notifications').set(reader));
  const hiddenTopicRead = await invoke(request(app).get(`/api/v1/documents/${hiddenTopic.documentId}`).set(reader));
  observed.topicNotificationLeak = { directReadStatus: hiddenTopicRead.status, notificationStatus: notices.status,
    containsRestrictedDocumentId: JSON.stringify(notices.body).includes(hiddenTopic.documentId) };
  assert.equal(observed.topicNotificationLeak.containsRestrictedDocumentId, true);

  const projectDoc = await ingestDocument({ tenantId: tenant, principalId: 'fixture', title: 'Project scope fixture',
    filename: 'project.md', mimeType: 'text/markdown', buffer: Buffer.from('Review private project contents.'),
    collectionId: 'review_allowed', projectId: 'review_unassigned', securityLabel: 'internal' });
  db.prepare(`INSERT INTO local_users (id, tenant_id, username, email, display_name, password_hash,
    roles_json, collection_ids_json, clearance, status, must_change_password, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run('review_local_user', tenant, 'review_local', 'review@example.invalid', 'Review', 'unused fixture hash',
      '["employee"]', '["review_allowed"]', 'internal', 'active', 0, stamp, stamp);
  const session = createLocalSession('review_local_user');
  config.authMode = 'local';
  const localRead = await invoke(request(app).get(`/api/v1/documents/${projectDoc.documentId}`)
    .set('Cookie', `paikp_session=${session.token}`));
  observed.emptyProjectMembership = { httpStatus: localRead.status, projectId: localRead.body.project_id,
    contentReturned: Array.isArray(localRead.body.fragments) && localRead.body.fragments.length > 0 };
  assert.equal(localRead.status, 200);
  assert.equal(observed.emptyProjectMembership.contentReturned, true);
  config.authMode = 'demo';

  const image = await ingestDocument({ tenantId: tenant, principalId: 'fixture', title: 'Blank image fixture',
    filename: 'blank.png', mimeType: 'image/png', collectionId: 'review_allowed', securityLabel: 'internal',
    buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aGN8AAAAASUVORK5CYII=', 'base64') });
  const imageVersion = db.prepare('SELECT parser_id, normalized_content, ocr_confidence FROM document_versions WHERE id = ?').get(image.versionId);
  const evidence = db.prepare('SELECT confidence FROM evidence WHERE document_id = ? LIMIT 1').get(image.documentId);
  observed.ocr = { status: image.status, parser: imageVersion.parser_id,
    extractedText: imageVersion.normalized_content, ocrConfidence: imageVersion.ocr_confidence, evidenceConfidence: evidence.confidence };
  assert.equal(image.status, 'indexed');
  assert.equal(evidence.confidence, 1);

  const reviewScope = AuthorizationService.resolveScope({ tenantId: tenant, principalId: 'reader', displayName: 'Reader',
    roles: ['employee'], collectionIds: ['review_allowed', 'review_forbidden'], projectIds: [], clearance: 'internal', locale: 'en' });
  const filtered = searchKnowledge('Review private collection injection', reviewScope,
    { collectionId: 'review_allowed', noCache: true, limit: 100 });
  observed.searchCollectionFilter = { requestedCollection: 'review_allowed',
    wrongCollectionEntityReturned: filtered.results.some((item) => item.title === 'Review private collection injection') };
  assert.equal(observed.searchCollectionFilter.wrongCollectionEntityReturned, true);
  const pack = buildContextPack(reviewScope, { objective: 'Review project scope', tokenBudget: 400 });
  observed.contextBudget = { requested: 400, reportedUsed: pack.token_budget.used,
    serializedCharacters: JSON.stringify(pack).length, sameHeuristicEstimate: Math.ceil(JSON.stringify(pack).length / 3.6) };
  assert.ok(observed.contextBudget.sameHeuristicEstimate > 400);

  const context = { tenantId: tenant, principalId: 'fixture', correlationId: 'review', roles: ['admin'] };
  const workflow = createWorkflowDefinition(context, { workflow_id: 'wf_review_wait', version: '1.0.0',
    title: 'Review wait semantics', risk: 'R1', steps: [
      { id: 'await_event', type: 'wait', until: { event: 'review.event.that.never.happened' } },
      { id: 'invoke_connector', type: 'connector', connector: 'review_unregistered', action: 'execute' },
    ] });
  const workflowRun = startWorkflowRun(context, workflow.id);
  observed.workflow = { status: workflowRun.status, stepStates: workflowRun.step_state || workflowRun.steps,
    outputs: workflowRun.outputs };
  assert.equal(workflowRun.status, 'verifying');
  assert.equal(workflowRun.outputs.invoke_connector.status, 'completed');

  const memory = new Map();
  const restoreAdapter = adapterRegistry.override('objectStore', 'review-memory', {
    exists: (key) => memory.has(key), read: (key) => { if (!memory.has(key)) throw new Error('Missing object'); return memory.get(key); },
    write: (key, content) => { const value = Buffer.from(content); memory.set(key, value); return { key, bytes: value.length, updatedAt: stamp }; },
    list: () => [...memory].map(([key, value]) => ({ key, bytes: value.length, updatedAt: stamp })),
  });
  try {
    const stored = await ingestDocument({ tenantId: tenant, principalId: 'fixture', title: 'Adapter fixture',
      filename: 'adapter.md', mimeType: 'text/markdown', collectionId: 'review_allowed', securityLabel: 'internal',
      buffer: Buffer.from('Review object storage adapter persistence fixture.') });
    const backup = createBackup(tenant);
    observed.objectAdapterBackup = { documentStatus: stored.status, selectedStore: adapterRegistry.selectedName('objectStore'),
      selectedStoreObjectCount: memory.size, backupObjectCount: backup.objectCount, backupVerified: backup.verified,
      databaseDocumentCount: db.prepare('SELECT count(*) AS count FROM documents').get().count };
    assert.equal(memory.size, 0);
    assert.equal(backup.objectCount, 0);
    assert.equal(backup.verified, true);
  } finally { restoreAdapter(); }

  softDeleteTenant({ tenantId: tenant, principalId: 'fixture', correlationId: 'review', approvalId: 'fixture-approved' });
  config.authMode = 'local';
  const afterDeletion = await invoke(request(app).get(`/api/v1/documents/${projectDoc.documentId}`)
    .set('Cookie', `paikp_session=${session.token}`));
  observed.deletedTenantAccess = { tenantStatus: db.prepare('SELECT status FROM tenants WHERE id = ?').get(tenant).status,
    existingLocalSessionReadStatus: afterDeletion.status };
  assert.equal(afterDeletion.status, 200);
  config.authMode = 'demo';

  const imageTar = path.join(dataDir, 'fixture-image.tar');
  const bundleDir = path.join(dataDir, 'offline-bundle');
  fs.writeFileSync(imageTar, 'Review fixture only, not an executable container image.');
  const bundleProcess = spawnSync(process.execPath, ['scripts/offline-bundle.mjs', 'create', imageTar, bundleDir], { encoding: 'utf8' });
  assert.equal(bundleProcess.status, 0, bundleProcess.stderr);
  const bundle = JSON.parse(bundleProcess.stdout);
  const compose = fs.readFileSync(path.join(bundleDir, 'compose.yaml'), 'utf8');
  observed.offlineBundle = { manifestVerified: bundle.verified,
    requiresLocalBuild: /^\s+build: \./m.test(compose),
    hasImageReference: /^\s+image:/m.test(compose),
    dockerfilePresent: fs.existsSync(path.join(bundleDir, 'Dockerfile')),
    requiredRootEnvPresent: fs.existsSync(path.join(bundleDir, '.env')),
    suppliedOfflineEnvPresent: fs.existsSync(path.join(bundleDir, 'deploy', 'offline.env')) };
  assert.equal(observed.offlineBundle.manifestVerified, true);
  assert.equal(observed.offlineBundle.dockerfilePresent, false);

  const searchTenant = 'review_search_window';
  for (let index = 0; index < 481; index += 1) {
    await ingestDocument({ tenantId: searchTenant, principalId: 'fixture', title: `Window filler ${index}`,
      filename: `filler-${index}.md`, mimeType: 'text/markdown', collectionId: 'review_window_collection',
      projectId: 'unassigned_project', securityLabel: 'internal',
      buffer: Buffer.from(`reviewwindowtoken searchable filler ${index}.`) });
  }
  const windowTarget = await ingestDocument({ tenantId: searchTenant, principalId: 'fixture', title: 'Window target',
    filename: 'target.md', mimeType: 'text/markdown', collectionId: 'review_window_collection',
    projectId: 'member_project', securityLabel: 'internal', buffer: Buffer.from('reviewwindowtoken exact authorized result.') });
  db.prepare('UPDATE fragments SET created_at = ? WHERE document_id = ?').run('2000-01-01T00:00:00.000Z', windowTarget.documentId);
  const windowScope = AuthorizationService.resolveScope({ tenantId: searchTenant, principalId: 'window_reader', displayName: 'Reader',
    roles: ['employee'], collectionIds: ['review_window_collection'], projectIds: ['member_project'], clearance: 'internal', locale: 'en' });
  const windowSearch = searchKnowledge('reviewwindowtoken', windowScope, { type: 'fragment', noCache: true });
  observed.candidateWindow = { hiddenMatchingDocuments: 481, authorizedMatchingDocuments: 1,
    returnedFragments: windowSearch.results.length, targetReturned: windowSearch.results.some(item => item.documentId === windowTarget.documentId) };
  assert.equal(observed.candidateWindow.targetReturned, false);

  const scope = AuthorizationService.resolveScope({ tenantId: tenant, principalId: 'reader', displayName: 'Reader',
    roles: ['employee'], collectionIds: ['review_allowed'], projectIds: [], clearance: 'internal', locale: 'en' });
  observed.projectAuthorization = AuthorizationService.canRead(scope, { tenantId: tenant, collectionId: 'review_allowed',
    projectId: 'review_unassigned', securityLabel: 'internal', status: 'published' });
  console.log(JSON.stringify({ dataDir, observed }, null, 2));
} finally {
  closeDb();
}

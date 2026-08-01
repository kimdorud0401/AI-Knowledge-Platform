import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createApp } from './app.js';
import {
  FilesystemConnector,
  HttpConnector,
  runConformanceKit,
} from './connectors.js';
import { getDb } from './db.js';
import { seedIfEmpty } from './seed.js';

type Headers = Record<string, string>;
type JsonRecord = Record<string, any>;

interface TestScope {
  tenantId: string;
  collectionId: string;
  token: string;
  admin: Headers;
  reader: Headers;
}

const app = createApp();
const temporaryDirectories: string[] = [];

beforeAll(async () => { await seedIfEmpty(); });

afterAll(() => {
  for (const directory of temporaryDirectories) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

function tempDirectory(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'paikp-connectors-'));
  temporaryDirectories.push(directory);
  return directory;
}

function testScope(): TestScope {
  const token = crypto.randomUUID().replaceAll('-', '').slice(0, 16);
  const tenantId = `ten_con_${token}`;
  const collectionId = `col_con_${token}`;
  const common = {
    'x-tenant-id': tenantId,
    'x-clearance': 'restricted',
    'x-collections': collectionId,
    'x-projects': `prj_con_${token}`,
  };
  return {
    tenantId,
    collectionId,
    token,
    admin: {
      ...common,
      'x-principal-id': `user_con_admin_${token}`,
      'x-roles': 'employee,knowledge-curator,knowledge-admin',
    },
    reader: {
      ...common,
      'x-principal-id': `user_con_reader_${token}`,
      'x-roles': 'employee',
    },
  };
}

function writeSidecar(directory: string, value: JsonRecord): void {
  fs.writeFileSync(path.join(directory, '.permissions.json'), JSON.stringify(value), 'utf8');
}

async function registerFilesystemConnector(scope: TestScope, directory: string): Promise<JsonRecord> {
  const response = await request(app)
    .post('/api/v1/connectors')
    .set(scope.admin)
    .set('idempotency-key', `register-${crypto.randomUUID()}`)
    .send({
      connector_type: 'filesystem',
      config: {
        directory,
        collection_id: scope.collectionId,
        security_label: 'internal',
      },
      credential_ref: `connector-fs-${scope.token}`,
      schedule_expression: '*/15 * * * *',
      enabled: true,
    })
    .expect(201);
  return response.body as JsonRecord;
}

async function syncConnector(scope: TestScope, connectorId: string): Promise<JsonRecord> {
  const response = await request(app)
    .post(`/api/v1/connectors/${connectorId}/sync`)
    .set(scope.admin)
    .set('idempotency-key', `sync-${crypto.randomUUID()}`)
    .send({})
    .expect(202);
  return response.body as JsonRecord;
}

describe('Connector framework', () => {
  it('ING-015 ING-002 passes the conformance kit for the filesystem connector', async () => {
    const directory = tempDirectory();
    fs.writeFileSync(path.join(directory, 'doc.txt'), 'filesystem connector conformance content', 'utf8');
    writeSidecar(directory, {
      principal_mappings: { 'source-reader': 'platform-reader' },
      files: { 'doc.txt': ['source-reader'] },
    });

    const report = await runConformanceKit(new FilesystemConnector({ directory }));

    expect(report).toMatchObject({
      connector_type: 'filesystem',
      passed: true,
      failures: [],
    });
    expect(report.checks.map((check) => check.name)).toEqual([
      'capability_declaration',
      'cursor_resume',
      'idempotent_consumption',
      'partial_failure_taxonomy',
      'permission_collection',
    ]);
    expect(report.checks.every((check) => check.passed)).toBe(true);
  });

  it('ING-015 ING-002 passes the conformance kit for the HTTP connector with an injected fetch stub', async () => {
    const url = `https://connector.invalid/${crypto.randomUUID()}.txt`;
    const fetchStub = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      if (headers.get('if-none-match') === '"fixture-v1"') {
        return new Response(null, { status: 304, headers: { etag: '"fixture-v1"' } });
      }
      return new Response('HTTP connector conformance content', {
        status: 200,
        headers: { etag: '"fixture-v1"', 'content-type': 'text/plain' },
      });
    });
    const connector = new HttpConnector({ items: [{ url, source_id: 'fixture', title: 'Fixture' }] }, fetchStub as typeof fetch);

    const report = await runConformanceKit(connector);

    expect(report).toMatchObject({ connector_type: 'http', passed: true, failures: [] });
    expect(report.checks.find((check) => check.name === 'permission_collection')).toMatchObject({ passed: true, skipped: true });
    expect(fetchStub).toHaveBeenCalledTimes(3);
    const resumedHeaders = new Headers(fetchStub.mock.calls[2]?.[1]?.headers);
    expect(resumedHeaders.get('if-none-match')).toBe('"fixture-v1"');
  });

  it('ADM-003 registers, lists, dry-tests, and syncs a connector with persisted state and a batch job', async () => {
    const scope = testScope();
    const directory = tempDirectory();
    fs.writeFileSync(path.join(directory, 'managed.txt'), `managed connector ${scope.token}`, 'utf8');
    writeSidecar(directory, {
      principal_mappings: { managed_source: scope.reader['x-principal-id'] },
      files: { 'managed.txt': ['managed_source'] },
    });

    const registered = await registerFilesystemConnector(scope, directory);
    expect(registered).toMatchObject({
      id: expect.stringMatching(/^con_/),
      tenant_id: scope.tenantId,
      connector_type: 'filesystem',
      credential_ref: `connector-fs-${scope.token}`,
      schedule_expression: '*/15 * * * *',
      enabled: true,
      state: { cursor: null, last_job_id: null, last_sync_at: null },
    });
    expect(registered.config).not.toHaveProperty('credential');

    const listed = await request(app).get('/api/v1/connectors').set(scope.admin).expect(200);
    expect(listed.body.connectors).toContainEqual(expect.objectContaining({ id: registered.id, connector_type: 'filesystem' }));

    const tested = await request(app)
      .post(`/api/v1/connectors/${registered.id}/test`)
      .set(scope.admin)
      .send({})
      .expect(200);
    expect(tested.body).toMatchObject({
      passed: true,
      items: 1,
      cursor_persisted: false,
      descriptor: { connector_type: 'filesystem' },
    });
    const stateBeforeSync = getDb().prepare(`SELECT cursor, last_job_id, last_sync_at FROM connector_state
      WHERE tenant_id = ? AND connector_id = ?`).get(scope.tenantId, registered.id) as JsonRecord;
    expect(stateBeforeSync).toMatchObject({ cursor: null, last_job_id: null, last_sync_at: null });

    const synced = await syncConnector(scope, String(registered.id));
    expect(synced).toMatchObject({
      connector_id: registered.id,
      job_id: expect.stringMatching(/^job_/),
      status: 'completed',
      items_seen: 1,
      ingested: 1,
      permissions_applied: 1,
      next_cursor: expect.any(String),
    });

    const state = getDb().prepare(`SELECT cursor, last_job_id, last_sync_at FROM connector_state
      WHERE tenant_id = ? AND connector_id = ?`).get(scope.tenantId, registered.id) as JsonRecord;
    expect(state).toMatchObject({ cursor: synced.next_cursor, last_job_id: synced.job_id, last_sync_at: expect.any(String) });

    const jobs = await request(app).get('/api/v1/jobs').set(scope.admin).expect(200);
    const syncJob = (jobs.body.jobs as JsonRecord[]).find((job) => job.id === synced.job_id);
    expect(syncJob).toMatchObject({
      id: synced.job_id,
      tenant_id: scope.tenantId,
      job_type: 'connector_sync',
      lane: 'batch',
      resource_id: registered.id,
      status: 'completed',
    });
  });

  it('ING-014 propagates a mapped filesystem permission revocation to search invisibility in the same sync cycle', async () => {
    const scope = testScope();
    const directory = tempDirectory();
    const marker = `permissionrevocation${scope.token}`;
    fs.writeFileSync(path.join(directory, 'doc.txt'), `${marker} visible before source permission revocation`, 'utf8');
    writeSidecar(directory, {
      principal_mappings: { source_reader: scope.reader['x-principal-id'] },
      files: { 'doc.txt': ['source_reader'] },
    });
    const connector = await registerFilesystemConnector(scope, directory);

    await syncConnector(scope, String(connector.id));
    const visible = await request(app).get('/api/v1/search').query({ q: marker }).set(scope.reader).expect(200);
    expect(visible.body.total).toBeGreaterThan(0);

    writeSidecar(directory, {
      principal_mappings: { source_reader: scope.reader['x-principal-id'] },
      files: { 'doc.txt': [] },
    });
    await syncConnector(scope, String(connector.id));

    const hidden = await request(app).get('/api/v1/search').query({ q: marker }).set(scope.reader).expect(200);
    expect(hidden.body).toMatchObject({ total: 0, results: [] });
    const aclCount = getDb().prepare(`SELECT count(*) AS count FROM resource_acl
      WHERE tenant_id = ? AND connector_id = ? AND principal_id = ?`)
      .get(scope.tenantId, connector.id, scope.reader['x-principal-id']) as { count: number };
    expect(aclCount.count).toBe(0);
  });

  it('ING-014 defaults an unmapped source account to deny and records permission drift in outbox and audit', async () => {
    const scope = testScope();
    const directory = tempDirectory();
    const marker = `unmappedpermission${scope.token}`;
    const unmappedAccount = `unmapped-${scope.token}@source.invalid`;
    fs.writeFileSync(path.join(directory, 'doc.txt'), `${marker} must remain denied`, 'utf8');
    writeSidecar(directory, {
      principal_mappings: {},
      files: { 'doc.txt': [unmappedAccount] },
    });
    const connector = await registerFilesystemConnector(scope, directory);

    const synced = await syncConnector(scope, String(connector.id));
    expect(synced.drift_count).toBeGreaterThan(0);
    const link = getDb().prepare(`SELECT document_id FROM connector_items
      WHERE tenant_id = ? AND connector_id = ? AND source_item_id = 'doc.txt'`)
      .get(scope.tenantId, connector.id) as { document_id: string };
    const document = getDb().prepare('SELECT security_label FROM documents WHERE tenant_id = ? AND id = ?')
      .get(scope.tenantId, link.document_id) as { security_label: string };
    expect(document.security_label).toBe('restricted');

    const aclRows = getDb().prepare(`SELECT principal_id, source_account FROM resource_acl
      WHERE tenant_id = ? AND resource_type = 'document' AND resource_id = ? AND connector_id = ?`)
      .all(scope.tenantId, link.document_id, connector.id) as JsonRecord[];
    expect(aclRows).toEqual([]);
    expect(aclRows.some((row) => row.source_account === unmappedAccount)).toBe(false);

    const denied = await request(app).get('/api/v1/search').query({ q: marker }).set(scope.reader).expect(200);
    expect(denied.body).toMatchObject({ total: 0, results: [] });

    const events = getDb().prepare(`SELECT payload_json FROM outbox
      WHERE tenant_id = ? AND event_type = 'connector.permission_drift' ORDER BY created_at DESC`)
      .all(scope.tenantId) as Array<{ payload_json: string }>;
    expect(events.map((event) => JSON.parse(event.payload_json))).toContainEqual(expect.objectContaining({
      connector_id: connector.id,
      kind: 'unmapped_account',
      source_account: unmappedAccount,
      item_id: 'doc.txt',
    }));
    const audit = getDb().prepare(`SELECT action, decision, details_json FROM audit_log
      WHERE tenant_id = ? AND resource_id = ? AND action = 'connector.permission_drift' ORDER BY seq DESC LIMIT 1`)
      .get(scope.tenantId, connector.id) as JsonRecord;
    expect(audit).toMatchObject({ action: 'connector.permission_drift', decision: 'error' });
    expect(JSON.parse(String(audit.details_json))).toMatchObject({
      kind: 'unmapped_account',
      source_account: unmappedAccount,
      item_id: 'doc.txt',
    });

    writeSidecar(directory, {
      principal_mappings: { [unmappedAccount]: scope.reader['x-principal-id'] },
      files: { 'doc.txt': [unmappedAccount] },
    });
    await syncConnector(scope, String(connector.id));
    const repairedDocument = getDb().prepare('SELECT security_label FROM documents WHERE tenant_id = ? AND id = ?')
      .get(scope.tenantId, link.document_id) as { security_label: string };
    expect(repairedDocument.security_label).toBe('internal');
    const repaired = await request(app).get('/api/v1/search').query({ q: marker }).set(scope.reader).expect(200);
    expect(repaired.body.total).toBeGreaterThan(0);
  });

  it('ING-015 returns a structured failed conformance report for malformed connector pages', async () => {
    const malformedConnector = {
      descriptor: new FilesystemConnector({ directory: '.' }).descriptor,
      listChanges: vi.fn(async () => ({
        items: [null],
        next_cursor: 'opaque-malformed-cursor',
        errors: [null],
      })),
      listPermissions: vi.fn(async () => ({ principal_mappings: [], item_acls: [] })),
    } as unknown as Parameters<typeof runConformanceKit>[0];

    const reportPromise = runConformanceKit(malformedConnector);
    await expect(reportPromise).resolves.toMatchObject({
      connector_type: 'filesystem',
      passed: false,
      checks: expect.any(Array),
      failures: expect.any(Array),
    });
    const report = await reportPromise;
    expect(report.failures).toEqual(expect.arrayContaining([
      expect.objectContaining({ check: 'cursor_resume' }),
      expect.objectContaining({ check: 'partial_failure_taxonomy' }),
    ]));
    expect(report.checks).toHaveLength(5);
  });

  it('ADM-003 rejects camelCase raw credential material in connector config without persistence', async () => {
    const scope = testScope();
    const directory = tempDirectory();
    const rejected = await request(app)
      .post('/api/v1/connectors')
      .set(scope.admin)
      .set('idempotency-key', `raw-secret-${crypto.randomUUID()}`)
      .send({
        connector_type: 'filesystem',
        config: {
          directory,
          collection_id: scope.collectionId,
          apiToken: `raw-secret-${scope.token}`,
        },
        enabled: true,
      })
      .expect(422);

    expect(rejected.body).toMatchObject({
      status: 422,
      code: 'PERMANENT',
      detail: expect.stringContaining('config.apiToken'),
    });
    const persisted = getDb().prepare('SELECT count(*) AS count FROM connectors WHERE tenant_id = ?')
      .get(scope.tenantId) as { count: number };
    expect(persisted.count).toBe(0);
  });

  it('ING-014 removes a stale connector-managed principal mapping and denies its still-referenced ACL account with drift', async () => {
    const scope = testScope();
    const directory = tempDirectory();
    const marker = `mappingremoved${scope.token}`;
    const sourceAccount = `source_removed_${scope.token}`;
    fs.writeFileSync(path.join(directory, 'doc.txt'), `${marker} loses its managed identity mapping`, 'utf8');
    writeSidecar(directory, {
      principal_mappings: { [sourceAccount]: scope.reader['x-principal-id'] },
      files: { 'doc.txt': [sourceAccount] },
    });
    const connector = await registerFilesystemConnector(scope, directory);

    await syncConnector(scope, String(connector.id));
    const initiallyVisible = await request(app).get('/api/v1/search').query({ q: marker }).set(scope.reader).expect(200);
    expect(initiallyVisible.body.total).toBeGreaterThan(0);
    expect(getDb().prepare(`SELECT managed_by_connector FROM connector_principal_map
      WHERE tenant_id = ? AND connector_id = ? AND source_account = ?`)
      .get(scope.tenantId, connector.id, sourceAccount)).toMatchObject({ managed_by_connector: 1 });

    writeSidecar(directory, {
      principal_mappings: {},
      files: { 'doc.txt': [sourceAccount] },
    });
    const revoked = await syncConnector(scope, String(connector.id));
    expect(revoked.drift_count).toBeGreaterThan(0);
    expect(getDb().prepare(`SELECT principal_id FROM connector_principal_map
      WHERE tenant_id = ? AND connector_id = ? AND source_account = ?`)
      .get(scope.tenantId, connector.id, sourceAccount)).toBeUndefined();

    const link = getDb().prepare(`SELECT document_id FROM connector_items
      WHERE tenant_id = ? AND connector_id = ? AND source_item_id = 'doc.txt'`)
      .get(scope.tenantId, connector.id) as { document_id: string };
    expect(getDb().prepare('SELECT security_label FROM documents WHERE tenant_id = ? AND id = ?')
      .get(scope.tenantId, link.document_id)).toMatchObject({ security_label: 'restricted' });
    const grants = getDb().prepare(`SELECT source_account FROM resource_acl
      WHERE tenant_id = ? AND connector_id = ? AND resource_id = ?`)
      .all(scope.tenantId, connector.id, link.document_id) as JsonRecord[];
    expect(grants).toEqual([]);
    const hidden = await request(app).get('/api/v1/search').query({ q: marker }).set(scope.reader).expect(200);
    expect(hidden.body).toMatchObject({ total: 0, results: [] });

    const driftPayloads = (getDb().prepare(`SELECT payload_json FROM outbox
      WHERE tenant_id = ? AND event_type = 'connector.permission_drift'`)
      .all(scope.tenantId) as Array<{ payload_json: string }>).map((row) => JSON.parse(row.payload_json));
    expect(driftPayloads).toContainEqual(expect.objectContaining({
      connector_id: connector.id,
      kind: 'unmapped_account',
      source_account: sourceAccount,
      item_id: 'doc.txt',
    }));
  });

  it('ING-014 preserves a confidential manual upload deduped and later unlinked by a connector', async () => {
    const scope = testScope();
    const directory = tempDirectory();
    const content = Buffer.from(`confidentialdedupe${scope.token} manual source bytes`, 'utf8');
    const uploaded = await request(app)
      .post('/api/v1/documents')
      .set(scope.admin)
      .field('collection_id', scope.collectionId)
      .field('title', 'Confidential manual source')
      .field('security_label', 'confidential')
      .attach('file', content, { filename: 'shared.txt', contentType: 'text/plain' })
      .expect(201);
    fs.writeFileSync(path.join(directory, 'shared.txt'), content);
    writeSidecar(directory, {
      principal_mappings: { source_reader: scope.reader['x-principal-id'] },
      files: { 'shared.txt': ['source_reader'] },
    });
    const connector = await registerFilesystemConnector(scope, directory);

    const linked = await syncConnector(scope, String(connector.id));
    expect(linked).toMatchObject({ duplicates: 1, ingested: 0 });
    expect(getDb().prepare('SELECT source_type, security_label, status FROM documents WHERE tenant_id = ? AND id = ?')
      .get(scope.tenantId, uploaded.body.documentId)).toMatchObject({
      source_type: 'upload',
      security_label: 'confidential',
      status: 'published',
    });

    fs.unlinkSync(path.join(directory, 'shared.txt'));
    const unlinked = await syncConnector(scope, String(connector.id));
    expect(unlinked.deleted).toBe(1);
    expect(getDb().prepare('SELECT source_type, security_label, status FROM documents WHERE tenant_id = ? AND id = ?')
      .get(scope.tenantId, uploaded.body.documentId)).toMatchObject({
      source_type: 'upload',
      security_label: 'confidential',
      status: 'published',
    });
  });
});

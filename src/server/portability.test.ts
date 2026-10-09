import { sha256 } from './id.js';
import fs from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { adapterRegistry, type ObjectStoreAdapter } from './adapters.js';
import { createApp } from './app.js';
import { verifyBackup } from './backup.js';
import { getDb } from './db.js';
import { id, nowIso } from './id.js';
import { getEffectiveOntology } from './ontology.js';
import { verifyKnowledgePackage } from './packages.js';

type Headers = Record<string, string>;
type JsonRecord = Record<string, any>;

const app = createApp();
const suiteToken = crypto.randomUUID().replaceAll('-', '').slice(0, 12);
const tenantId = `test_portability_${suiteToken}`;
const collectionId = `col_portability_${suiteToken}`;
const projectId = `prj_portability_${suiteToken}`;
const contractEntityId = `ent_contract_${suiteToken}`;
const otherEntityId = `ent_other_${suiteToken}`;
const inaccessibleEntityId = `ent_hidden_contract_${suiteToken}`;
const statementId = `stm_portability_${suiteToken}`;
const wikiCategoryId = `wcat_portability_${suiteToken}`;
const documentId = `doc_portability_${suiteToken}`;
const versionId = `ver_portability_${suiteToken}`;
const fragmentId = `frg_portability_${suiteToken}`;
const evidenceId = `evd_portability_${suiteToken}`;
let exportedPackage: JsonRecord | undefined;
let exportedPackageId = '';
let ontologySeeded = false;

function headers(principalId: string, roles = 'employee,knowledge-admin', targetTenant = tenantId): Headers {
  return {
    'x-tenant-id': targetTenant,
    'x-principal-id': principalId,
    'x-roles': roles,
    'x-clearance': 'restricted',
    'x-collections': collectionId,
    'x-projects': projectId,
  };
}

function idempotency(label: string): string {
  return `${label}-${crypto.randomUUID()}`;
}

function ensureTenant(targetTenant: string, name = 'Portability test tenant'): void {
  const timestamp = nowIso();
  getDb().prepare('INSERT OR IGNORE INTO tenants (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)')
    .run(targetTenant, name, timestamp, timestamp);
}

function seedPortableKnowledge(): void {
  ensureTenant(tenantId);
  const timestamp = nowIso();
  adapterRegistry.resolve('objectStore').write(`portable/${suiteToken}.txt`, 'Agreement Alpha is owned by Vendor Beta.');
  getDb().prepare(`INSERT OR IGNORE INTO collections
    (id, tenant_id, name, description, color, document_count, updated_at)
    VALUES (?, ?, ?, '', '#3558F0', 0, ?)`).run(collectionId, tenantId, 'Portable contracts', timestamp);
  getDb().prepare(`INSERT OR IGNORE INTO collection_policies
    (tenant_id, collection_id, domain, project_id, source_json, processing_policy_json, updated_at)
    VALUES (?, ?, 'Contracts', ?, '{}', ?, ?)`).run(
    tenantId, collectionId, projectId, JSON.stringify({ parser_profile: 'strict', publish: 'approved' }), timestamp,
  );
  getDb().prepare(`INSERT OR IGNORE INTO documents
    (id, tenant_id, collection_id, project_id, title, source_type, mime_type, status, security_label,
     author, language, content_hash, current_version, summary, sensitivity_summary, created_at, updated_at)
    VALUES (?, ?, ?, ?, 'Portable agreement', 'upload', 'text/plain', 'published', 'internal', 'Legal',
      'en', ?, 1, 'Portable source document', '{}', ?, ?)`).run(
    documentId, tenantId, collectionId, projectId, sha256('Agreement Alpha is owned by Vendor Beta.'), timestamp, timestamp,
  );
  getDb().prepare(`INSERT OR IGNORE INTO document_versions
    (id, tenant_id, document_id, version, content_hash, object_path, parser_id, parser_version,
     normalized_content, ocr_regions, created_at)
    VALUES (?, ?, ?, 1, ?, ?, 'plain-text', '1.0.0', 'Agreement Alpha is owned by Vendor Beta.', '[]', ?)`).run(
    versionId, tenantId, documentId, sha256('Agreement Alpha is owned by Vendor Beta.'), `portable/${suiteToken}.txt`, timestamp,
  );
  getDb().prepare(`INSERT OR IGNORE INTO fragments
    (id, tenant_id, document_id, version_id, collection_id, project_id, ordinal, heading, content,
     token_count, location, language, security_label, analyzer_id, analyzer_version, vector_json,
     embedding_version, created_at)
    VALUES (?, ?, ?, ?, ?, ?, 0, 'Ownership', 'Agreement Alpha is owned by Vendor Beta.', 8,
      'paragraph 1', 'en', 'internal', 'paikp-ko-morph-lite', '1.0.0', '[]', 'builtin-hash-192@1.0.0', ?)`).run(
    fragmentId, tenantId, documentId, versionId, collectionId, projectId, timestamp,
  );
  getDb().prepare(`INSERT OR IGNORE INTO evidence
    (id, tenant_id, document_id, fragment_id, quote, location, confidence, source_authority,
     security_label, created_at)
    VALUES (?, ?, ?, ?, 'Agreement Alpha is owned by Vendor Beta.', 'paragraph 1', 1.0,
      'internal', 'internal', ?)`).run(evidenceId, tenantId, documentId, fragmentId, timestamp);
  for (const [entityId, type, name, alias] of [
    [contractEntityId, 'Contract', 'Agreement Alpha', 'agreementalpha'],
    [otherEntityId, 'Organization', 'Vendor Beta', 'vendorbeta'],
  ]) {
    getDb().prepare(`INSERT OR IGNORE INTO entities
      (id, tenant_id, type, name, aliases_json, external_id, status, summary, project_id,
       security_label, evidence_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 'published', ?, ?, 'internal', NULL, ?, ?)`).run(
      entityId, tenantId, type, name, JSON.stringify([alias]), entityId, `${name} portable record`, projectId, timestamp, timestamp,
    );
    getDb().prepare(`INSERT OR IGNORE INTO entity_aliases
      (tenant_id, entity_id, alias, normalized_alias) VALUES (?, ?, ?, ?)`).run(tenantId, entityId, alias, alias);
  }
  getDb().prepare('UPDATE entities SET evidence_id = ? WHERE tenant_id = ? AND id = ?')
    .run(evidenceId, tenantId, contractEntityId);
  getDb().prepare(`INSERT OR IGNORE INTO entities
    (id, tenant_id, type, name, aliases_json, external_id, status, summary, project_id,
     security_label, evidence_id, created_at, updated_at)
    VALUES (?, ?, 'Contract', 'Agreement Alpha Restricted', '["agreementalpharestricted"]', ?, 'published',
      'Must remain hidden by project ACL', ?, 'restricted', NULL, ?, ?)`).run(
    inaccessibleEntityId, tenantId, inaccessibleEntityId, `prj_hidden_${suiteToken}`, timestamp, timestamp,
  );
  getDb().prepare(`INSERT OR IGNORE INTO relations
    (id, tenant_id, source_id, target_id, type, label, confidence, status, extractor_version,
     evidence_id, security_label, created_at)
     VALUES (?, ?, ?, ?, 'REFERENCES', 'references', 0.99, 'published', 'test@1', ?, 'internal', ?)`).run(
    `rel_portability_${suiteToken}`, tenantId, contractEntityId, otherEntityId, evidenceId, timestamp,
  );
  getDb().prepare(`INSERT OR IGNORE INTO statements
    (id, tenant_id, subject_id, predicate, object_text, knowledge_type, knowledge_status, confidence,
     evidence_ids_json, artifact_ids_json, security_label, created_at)
     VALUES (?, ?, ?, 'contract.vendor', 'Vendor Beta', 'Fact', 'published', 0.99, ?, '[]', 'internal', ?)`).run(
    statementId, tenantId, contractEntityId, JSON.stringify([evidenceId]), timestamp,
  );
  getDb().prepare(`INSERT OR IGNORE INTO wiki_categories
    (id, tenant_id, name, name_key, description, created_by, created_at, updated_at)
    VALUES (?, ?, ?, ?, 'Contract references', 'test', ?, ?)`).run(
    wikiCategoryId, tenantId, `Contract references ${suiteToken}`, `contract references ${suiteToken}`, timestamp, timestamp,
  );
  getDb().prepare(`INSERT OR IGNORE INTO materialized_pages
    (id, tenant_id, page_type, slug, title, summary, body_json, evidence_ids_json, generator_version,
     source_snapshot, stale, status, security_label, category_id, created_at, updated_at)
     VALUES (?, ?, 'wiki', ?, 'Portable contracts', 'Contract package page', ?, ?, 'test@1', ?, 0,
      'published', 'internal', ?, ?, ?)`).run(
    `page_portability_${suiteToken}`, tenantId, `portable-contracts-${suiteToken}`,
    JSON.stringify({ sections: ['Contracts'] }), JSON.stringify([evidenceId]), `snapshot-${suiteToken}`, wikiCategoryId, timestamp, timestamp,
  );
  getDb().prepare(`INSERT OR IGNORE INTO materialized_pages
    (id, tenant_id, page_type, slug, title, summary, body_json, evidence_ids_json, generator_version,
     source_snapshot, stale, status, security_label, created_at, updated_at)
    VALUES (?, ?, 'faq', ?, 'Who owns Agreement Alpha?', 'Vendor Beta owns it.', ?, ?, 'test@1', ?, 0,
      'published', 'internal', ?, ?)`).run(
    `faq_portability_${suiteToken}`, tenantId, `portable-faq-${suiteToken}`,
    JSON.stringify({ answer: 'Vendor Beta' }), JSON.stringify([evidenceId]), `faq-snapshot-${suiteToken}`, timestamp, timestamp,
  );
}

async function ensureExport(): Promise<JsonRecord> {
  if (exportedPackage) return exportedPackage;
  if (!ontologySeeded) {
    await request(app).post('/api/v1/ontology/extensions')
      .set(headers(`admin_ontology_export_${suiteToken}`))
      .set('idempotency-key', idempotency('package-ontology-extension'))
      .send({
        scope_type: 'tenant', description: 'Portable contract clause class',
        classes: [
          { name: 'Contract', description: 'A governed agreement between organizations.' },
          { name: `PortableClause${suiteToken}`, description: 'Package export fixture' },
        ],
        change_kind: 'addition',
      }).expect(201);
    ontologySeeded = true;
  }
  const response = await request(app).post('/api/v1/packages/export')
    .set({...headers(`admin_export_${suiteToken}`), 'x-projects': `${projectId},prj_hidden_${suiteToken}`})
    .set('idempotency-key', idempotency('package-export'))
    .send({ scope_type: 'tenant' })
    .expect(201);
  exportedPackage = response.body.package as JsonRecord;
  exportedPackageId = String(response.body.package_id);
  return exportedPackage;
}

beforeAll(() => seedPortableKnowledge());

describe('Knowledge portability and vendor independence', () => {
  it('BR-012 ADM-008 exports a signed, hashed, tenant-scoped Knowledge Package and lists it', async () => {
    const denied = await request(app).post('/api/v1/packages/export').set(headers(`limited_export_${suiteToken}`))
      .set('idempotency-key', idempotency('limited-package-export')).send({scope_type: 'tenant'}).expect(403);
    expect(denied.body.code).toBe('PACKAGE_EXPORT_SCOPE_DENIED');
    const document = await ensureExport();
    expect(document.manifest).toMatchObject({
      schema_version: '1.3.0',
      package_version: '1.3.0',
      source_tenant_id: tenantId,
      scope: { type: 'tenant' },
      ontology_version: expect.stringMatching(/^\d+\.\d+\.\d+$/),
      compatibility_grade: expect.stringMatching(/^(major|minor|patch)$/),
      signature: {
        algorithm: 'HMAC-SHA256',
        key_reference: expect.any(String),
        key_version: expect.any(Number),
        hmac: expect.stringMatching(/^[a-f0-9]{64}$/),
      },
    });
    expect(document.manifest.sections.map((section: JsonRecord) => section.name)).toEqual([
      'ontology', 'knowledge', 'pages', 'index_configuration', 'policies',
    ]);
    expect(document.manifest.sections.every((section: JsonRecord) => /^[a-f0-9]{64}$/.test(section.sha256))).toBe(true);
    expect(document.sections.knowledge).toMatchObject({
      entities: expect.arrayContaining([expect.objectContaining({ id: contractEntityId })]),
      relations: expect.any(Array),
      statements: expect.arrayContaining([expect.objectContaining({ id: statementId, evidence_ids: [evidenceId] })]),
      provenance: expect.objectContaining({
        evidence: expect.arrayContaining([expect.objectContaining({ id: evidenceId })]),
        documents: expect.arrayContaining([expect.objectContaining({ id: documentId })]),
      }),
    });
    expect(document.sections.pages.wiki).toEqual(expect.arrayContaining([
      expect.objectContaining({ title: 'Portable contracts', category_id: wikiCategoryId }),
    ]));
    expect(document.sections.pages.categories).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: wikiCategoryId, name: `Contract references ${suiteToken}` }),
    ]));
    expect(document.sections.pages.faq).toEqual(expect.arrayContaining([
      expect.objectContaining({ title: 'Who owns Agreement Alpha?' }),
    ]));
    expect(document.sections.index_configuration).toHaveProperty('model_metadata');
    expect(document.sections.policies).toHaveProperty('acl_defaults');
    expect(document.sections.ontology.extensions).toEqual(expect.arrayContaining([
      expect.objectContaining({ status: 'applied' }),
    ]));

    const listed = await request(app).get('/api/v1/packages')
      .set(headers(`admin_export_${suiteToken}`)).expect(200);
    expect(listed.body.packages).toEqual(expect.arrayContaining([
      expect.objectContaining({ package_id: exportedPackageId, content_sha256: expect.stringMatching(/^[a-f0-9]{64}$/) }),
    ]));

    const collectionExport = await request(app).post('/api/v1/packages/export')
      .set(headers(`admin_collection_export_${suiteToken}`))
      .set('idempotency-key', idempotency('package-collection-export'))
      .send({ scope_type: 'collection', collection_id: collectionId })
      .expect(201);
    expect(collectionExport.body.package.manifest.scope).toEqual({
      type: 'collection', collection_id: collectionId,
    });
    expect(collectionExport.body.package.sections.ontology.current_version)
      .toBe(collectionExport.body.package.manifest.ontology_version);
    expect(verifyKnowledgePackage(collectionExport.body.package).valid).toBe(true);
  });

  it('ADM-009 validates before import, reports conflicts, rejects tampering/incompatible majors, and executes overwrite with dual control', async () => {
    const document = await ensureExport();
    const nonAdmin = await request(app).post('/api/v1/packages/import')
      .set(headers(`reader_import_${suiteToken}`, 'employee'))
      .set('idempotency-key', idempotency('package-non-admin'))
      .send({ package: document, merge_strategy: 'skip' })
      .expect(403);
    expect(nonAdmin.body.code).toBe('ADMIN_REQUIRED');

    const tamperedBytes = Buffer.from(JSON.stringify(document), 'utf8');
    const originalByte = Buffer.from('Agreement Alpha', 'utf8');
    const byteOffset = tamperedBytes.indexOf(originalByte);
    expect(byteOffset).toBeGreaterThanOrEqual(0);
    tamperedBytes[byteOffset] = 'X'.charCodeAt(0);
    const tampered = JSON.parse(tamperedBytes.toString('utf8')) as JsonRecord;
    const rejectedTamper = await request(app).post('/api/v1/packages/import')
      .set(headers(`admin_import_${suiteToken}`))
      .set('idempotency-key', idempotency('package-tampered'))
      .send({ package: tampered, merge_strategy: 'skip' })
      .expect(400);
    expect(rejectedTamper.body.code).toBe('PACKAGE_SIGNATURE_INVALID');

    const collision = await request(app).post('/api/v1/packages/import')
      .set(headers(`admin_import_${suiteToken}`))
      .set('idempotency-key', idempotency('package-conflict'))
      .send({ package: document })
      .expect(409);
    expect(collision.body).toMatchObject({
      code: 'PACKAGE_CONFLICT',
      conflicts: expect.arrayContaining([
        expect.objectContaining({ resource_type: 'entity', id: contractEntityId }),
        expect.objectContaining({ resource_type: 'statement', id: statementId }),
      ]),
    });

    const skipped = await request(app).post('/api/v1/packages/import')
      .set(headers(`admin_import_${suiteToken}`))
      .set('idempotency-key', idempotency('package-skip'))
      .send({ package: document, merge_strategy: 'skip' })
      .expect(201);
    expect(skipped.body).toMatchObject({ status: 'imported', migration: { status: 'completed', merge_strategy: 'skip' } });

    const overwrite = await request(app).post('/api/v1/packages/import')
      .set(headers(`admin_overwrite_${suiteToken}`))
      .set('idempotency-key', idempotency('package-overwrite'))
      .send({ package: document, merge_strategy: 'overwrite' })
      .expect(202);
    expect(overwrite.body).toMatchObject({
      status: 'approval_required',
      approval_id: expect.stringMatching(/^apr_/),
      approval: { dual_control: true, risk_level: 'R3' },
    });
    const approvalId = String(overwrite.body.approval_id);
    const selfApproval = await request(app).post(`/api/v1/approvals/${approvalId}/decision`)
      .set(headers(`admin_overwrite_${suiteToken}`))
      .set('idempotency-key', idempotency('package-self-approval'))
      .send({ decision: 'approved', reason: 'self approval must fail' });
    expect([403, 409]).toContain(selfApproval.status);
    const originalEntity = getDb().prepare('SELECT summary FROM entities WHERE tenant_id = ? AND id = ?')
      .get(tenantId, contractEntityId) as { summary: string };
    getDb().prepare('UPDATE entities SET summary = ? WHERE tenant_id = ? AND id = ?')
      .run('Changed after review was requested', tenantId, contractEntityId);
    const staleApproval = await request(app).post(`/api/v1/approvals/${approvalId}/decision`)
      .set(headers(`admin_stale_approver_${suiteToken}`))
      .set('idempotency-key', idempotency('package-stale-approval'))
      .send({ decision: 'approved', reason: 'This target changed after the approval preview.' })
      .expect(409);
    expect(staleApproval.body.code).toBe('KNOWLEDGE_PACKAGE_APPROVAL_BINDING_MISMATCH');
    expect((getDb().prepare('SELECT status FROM approvals WHERE tenant_id = ? AND id = ?')
      .get(tenantId, approvalId) as { status: string }).status).toBe('pending');
    getDb().prepare('UPDATE entities SET summary = ? WHERE tenant_id = ? AND id = ?')
      .run(originalEntity.summary, tenantId, contractEntityId);
    const approved = await request(app).post(`/api/v1/approvals/${approvalId}/decision`)
      .set(headers(`admin_approver_${suiteToken}`))
      .set('idempotency-key', idempotency('package-approval'))
      .send({ decision: 'approved', reason: 'Package hashes, conflicts, and overwrite preview reviewed.' })
      .expect(200);
    expect(approved.body).toMatchObject({ status: 'executed', enterprise: { status: 'imported', approval_status: 'executed' } });
    const migration = getDb().prepare(`SELECT status, merge_strategy, approval_id FROM knowledge_package_migrations
      WHERE tenant_id = ? AND approval_id = ?`).get(tenantId, approvalId) as JsonRecord;
    expect(migration).toMatchObject({ status: 'completed', merge_strategy: 'overwrite', approval_id: approvalId });

    const transferSource = `test_package_transfer_source_${suiteToken}`;
    const transferTarget = `test_package_transfer_target_${suiteToken}`;
    const transferredClass = `TransferredClause${suiteToken}`;
    ensureTenant(transferSource, 'Transfer source');
    ensureTenant(transferTarget, 'Transfer target');
    const transferCategoryId = `wcat_transfer_${suiteToken}`;
    const transferCategoryName = `Transferred knowledge ${suiteToken}`;
    const transferTimestamp = nowIso();
    getDb().prepare(`INSERT INTO wiki_categories (id, tenant_id, name, name_key, description, created_by, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'Transferred category', 'test', ?, ?)`).run(
      transferCategoryId, transferSource, transferCategoryName, transferCategoryName.toLocaleLowerCase('ko-KR'), transferTimestamp, transferTimestamp,
    );
    getDb().prepare(`INSERT INTO materialized_pages
      (id, tenant_id, page_type, slug, title, summary, body_json, evidence_ids_json, generator_version,
       source_snapshot, stale, status, security_label, category_id, created_at, updated_at)
      VALUES (?, ?, 'wiki', ?, 'Transferred Wiki', 'Category transfer fixture', '{"sections":["Transfer"]}', '[]', 'test@1',
        'transfer-snapshot', 0, 'draft', 'internal', ?, ?, ?)`).run(
      `page_transfer_${suiteToken}`, transferSource, `transferred-wiki-${suiteToken}`, transferCategoryId, transferTimestamp, transferTimestamp,
    );
    await request(app).post('/api/v1/ontology/extensions')
      .set(headers(`transfer_source_admin_${suiteToken}`, 'employee,knowledge-admin', transferSource))
      .set('idempotency-key', idempotency('package-transfer-ontology'))
      .send({ scope_type: 'tenant', description: 'Cross-tenant ontology fixture',
        classes: [{ name: transferredClass }], change_kind: 'addition' })
      .expect(201);
    const transferExport = await request(app).post('/api/v1/packages/export')
      .set(headers(`transfer_source_admin_${suiteToken}`, 'employee,knowledge-admin', transferSource))
      .set('idempotency-key', idempotency('package-transfer-export'))
      .send({ scope_type: 'tenant' })
      .expect(201);
    const transferred = await request(app).post('/api/v1/packages/import')
      .set(headers(`transfer_target_admin_${suiteToken}`, 'employee,knowledge-admin', transferTarget))
      .set('idempotency-key', idempotency('package-transfer-import'))
      .send({ package: transferExport.body.package })
      .expect(201);
    expect(transferred.body).toMatchObject({ status: 'imported', migration: { status: 'completed' } });
    expect(getEffectiveOntology(transferTarget).classes).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: transferredClass }),
    ]));
    const transferredCategory = getDb().prepare('SELECT id, name FROM wiki_categories WHERE tenant_id = ? AND name = ?')
      .get(transferTarget, transferCategoryName) as JsonRecord;
    const transferredPage = getDb().prepare('SELECT category_id FROM materialized_pages WHERE tenant_id = ? AND title = ?')
      .get(transferTarget, 'Transferred Wiki') as JsonRecord;
    expect(transferredCategory.name).toBe(transferCategoryName);
    expect(String(transferredCategory.id)).toMatch(/^wcat_/u);
    expect(transferredPage.category_id).toBe(transferredCategory.id);

    const sourceTenant = `test_package_major_source_${suiteToken}`;
    const targetTenant = `test_package_major_target_${suiteToken}`;
    ensureTenant(sourceTenant, 'Major source');
    ensureTenant(targetTenant, 'Major target');
    getEffectiveOntology(sourceTenant);
    getDb().prepare("UPDATE ontology_versions SET version = '2.0.0', compatibility_grade = 'major' WHERE tenant_id = ? AND is_current = 1")
      .run(sourceTenant);
    const majorExport = await request(app).post('/api/v1/packages/export')
      .set(headers(`major_source_admin_${suiteToken}`, 'employee,knowledge-admin', sourceTenant))
      .set('idempotency-key', idempotency('package-major-export'))
      .send({ scope_type: 'tenant' })
      .expect(201);
    const incompatible = await request(app).post('/api/v1/packages/import')
      .set(headers(`major_target_admin_${suiteToken}`, 'employee,knowledge-admin', targetTenant))
      .set('idempotency-key', idempotency('package-major-import'))
      .send({ package: majorExport.body.package })
      .expect(409);
    expect(incompatible.body.code).toBe('PACKAGE_INCOMPATIBLE');
  });

  it('NFR-030 recomputes backup and package manifests and reports stored bit rot', async () => {
    await ensureExport();
    const backupBase = adapterRegistry.resolve('objectStore');
    const backupObjects = new Map([['integrity/probe.txt', Buffer.from('healthy artifact', 'utf8')]]);
    const backupStore: ObjectStoreAdapter = {
      exists: (key) => backupObjects.has(key) || backupBase.exists(key),
      read: (key) => Buffer.from(backupObjects.get(key) || backupBase.read(key)),
      write: (key, content) => {
        const value = Buffer.isBuffer(content) ? Buffer.from(content) : Buffer.from(content, 'utf8');
        backupObjects.set(key, value);
        return { key, bytes: value.byteLength, updatedAt: nowIso() };
      },
      list: () => [...backupBase.list(), ...[...backupObjects.entries()].map(([key, value]) => ({ key, bytes: value.byteLength, updatedAt: nowIso() }))],
    };
    const restoreBackupStore = adapterRegistry.override('objectStore', `backup-memory-${suiteToken}`, backupStore);
    let backup: any;
    try {
      backup = await request(app).post('/api/v1/backups')
        .set(headers(`integrity_admin_${suiteToken}`))
        .set('idempotency-key', idempotency('backup-create'))
        .send({})
        .expect(201);
    } finally {
      restoreBackupStore();
    }
    expect(backup.body.verified).toBe(true);
    const manifestFile = String(backup.body.manifestFile);
    const originalManifest = fs.readFileSync(manifestFile);
    const backupManifest = JSON.parse(originalManifest.toString('utf8')) as JsonRecord;
    const firstObject = backupManifest.objects[0] as JsonRecord;
    expect(firstObject).toBeDefined();
    const objectPath = path.join(path.dirname(manifestFile), 'objects', ...String(firstObject.path).split('/'));
    const originalBackupObject = fs.readFileSync(objectPath);
    fs.appendFileSync(objectPath, Buffer.from('bit-rot', 'utf8'));
    expect(verifyBackup(manifestFile)).toMatchObject({
      valid: false,
      findings: expect.arrayContaining([expect.objectContaining({ code: 'BACKUP_OBJECT_HASH_INVALID' })]),
    });

    const stored = getDb().prepare(`SELECT object_store_name, object_key FROM knowledge_packages
      WHERE tenant_id = ? AND id = ?`).get(tenantId, exportedPackageId) as JsonRecord;
    const objectStore = adapterRegistry.resolve('objectStore', String(stored.object_store_name));
    const originalPackage = objectStore.read(String(stored.object_key));
    let sweep: any;
    try {
      objectStore.write(String(stored.object_key), Buffer.concat([
        originalPackage, Buffer.from('\n', 'utf8'),
      ]), { overwrite: true });
      fs.appendFileSync(manifestFile, Buffer.from('{', 'utf8'));
      sweep = await request(app).post('/api/v1/integrity/verify')
        .set(headers(`integrity_admin_${suiteToken}`))
        .set('idempotency-key', idempotency('integrity-sweep'))
        .send({})
        .expect(200);
    } finally {
      objectStore.write(String(stored.object_key), originalPackage, { overwrite: true });
      fs.writeFileSync(objectPath, originalBackupObject);
      fs.writeFileSync(manifestFile, originalManifest);
    }
    expect(sweep.body).toMatchObject({
      valid: false,
      checked: expect.any(Number),
      findings: expect.arrayContaining([
        expect.objectContaining({ resource_type: 'package', resource_id: exportedPackageId, code: 'PACKAGE_FILE_HASH_INVALID' }),
        expect.objectContaining({ resource_type: 'backup', code: 'BACKUP_MANIFEST_INVALID' }),
      ]),
    });
    const recovered = await request(app).post('/api/v1/integrity/verify')
      .set(headers(`integrity_admin_${suiteToken}`))
      .set('idempotency-key', idempotency('integrity-recovery-sweep'))
      .send({})
      .expect(200);
    expect(recovered.body.valid, JSON.stringify(recovered.body)).toBe(true);
  }, 60_000);

  it('BR-010 substitutes the configured object store through the adapter registry', async () => {
    const fakeTenant = `test_adapter_fake_${suiteToken}`;
    ensureTenant(fakeTenant, 'Fake adapter tenant');
    const memory = new Map<string, Buffer>();
    const fake: ObjectStoreAdapter = {
      exists: (key) => memory.has(key),
      read: (key) => {
        const value = memory.get(key);
        if (!value) throw new Error(`Missing fake object ${key}`);
        return Buffer.from(value);
      },
      write: (key, content, options = {}) => {
        if (options.overwrite === false && memory.has(key)) throw new Error(`Duplicate fake object ${key}`);
        const value = Buffer.isBuffer(content) ? Buffer.from(content) : Buffer.from(content, 'utf8');
        memory.set(key, value);
        return { key, bytes: value.byteLength, updatedAt: nowIso() };
      },
      list: (prefix = '') => [...memory.entries()].filter(([key]) => key.startsWith(prefix))
        .map(([key, value]) => ({ key, bytes: value.byteLength, updatedAt: nowIso() })),
    };
    const restore = adapterRegistry.override('objectStore', `memory-${suiteToken}`, fake);
    try {
      const response = await request(app).post('/api/v1/packages/export')
        .set(headers(`fake_adapter_admin_${suiteToken}`, 'employee,knowledge-admin', fakeTenant))
        .set('idempotency-key', idempotency('fake-adapter-export'))
        .send({ scope_type: 'tenant' })
        .expect(201);
      expect(response.body.object_store.name).toBe(`memory-${suiteToken}`);
      expect(memory.has(String(response.body.object_store.key))).toBe(true);
      expect(JSON.parse(memory.get(String(response.body.object_store.key))!.toString('utf8')).manifest.package_id)
        .toBe(response.body.package_id);
      getDb().prepare('DELETE FROM knowledge_packages WHERE tenant_id = ? AND id = ?').run(fakeTenant, response.body.package_id);
    } finally {
      restore();
    }
  });

  it('MCP-015 exposes only applied tenant aliases, merges fixed bindings, and inherits core risk and ACL behavior', async () => {
    const aliasName = `contract${suiteToken}.search`;
    const disabledHealthAlias = `health${suiteToken}.check`;
    const pendingAlias = `pending${suiteToken}.search`;
    const admin = headers(`alias_admin_${suiteToken}`);
    getDb().prepare(`INSERT INTO feature_flags
      (id, tenant_id, environment, profile, name, enabled, created_at, updated_at)
      VALUES (?, ?, '*', '*', 'mcp.tool.system.health', 0, ?, ?)`).run(
      id('flg'), tenantId, nowIso(), nowIso(),
    );
    const applied = await request(app).post('/api/v1/ontology/extensions')
      .set(admin)
      .set('idempotency-key', idempotency('alias-extension'))
      .send({
        scope_type: 'tenant',
        description: 'Contract-specific search alias',
        tool_aliases: {
          [aliasName]: {
            core_tool: 'knowledge.search',
            preset_arguments: { filters: { entity_class: 'Contract' } },
          },
          [disabledHealthAlias]: { core_tool: 'system.health', preset_arguments: {} },
        },
        change_kind: 'addition',
      }).expect(201);
    expect(applied.body.extension).toMatchObject({ status: 'applied', tool_aliases: { [aliasName]: expect.any(Object) } });

    const session = await request(app).post('/api/v1/sessions')
      .set(admin)
      .set('idempotency-key', idempotency('alias-session'))
      .send({ objective: 'Search contracts through a domain alias', profile: 'knowledge-reader' })
      .expect(201);
    const sessionId = String(session.body.session_id);
    const listed = await request(app).post('/mcp').set(admin).send({
      jsonrpc: '2.0', id: crypto.randomUUID(), method: 'tools/list', params: { session_id: sessionId },
    }).expect(200);
    expect(listed.body.result.tools).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: aliasName }),
    ]));
    expect(listed.body.result.tools.some((tool: JsonRecord) => tool.name === disabledHealthAlias)).toBe(false);

    const called = await request(app).post('/mcp').set(admin).send({
      jsonrpc: '2.0',
      id: crypto.randomUUID(),
      method: 'tools/call',
      params: {
        name: aliasName,
        arguments: { query: 'agreementalpha', session_id: sessionId, filters: { entity_class: 'Organization' } },
      },
    }).expect(200);
    expect(called.body.error, JSON.stringify(called.body.error)).toBeUndefined();
    expect(called.body.result.structuredContent.data.results).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: contractEntityId }),
    ]));
    expect(called.body.result.structuredContent.data.results.some((item: JsonRecord) => item.id === otherEntityId)).toBe(false);
    expect(called.body.result.structuredContent.data.results.some((item: JsonRecord) => item.id === inaccessibleEntityId)).toBe(false);
    const toolCall = getDb().prepare(`SELECT tool_name, risk_level FROM tool_calls
      WHERE tenant_id = ? AND tool_name = ? ORDER BY created_at DESC LIMIT 1`).get(tenantId, aliasName) as JsonRecord;
    expect(toolCall).toMatchObject({ tool_name: aliasName, risk_level: 'R1' });

    const disabledCall = await request(app).post('/mcp').set(admin).send({
      jsonrpc: '2.0', id: crypto.randomUUID(), method: 'tools/call',
      params: { name: disabledHealthAlias, arguments: { session_id: sessionId } },
    }).expect(200);
    expect(disabledCall.body.error?.data?.code).toBe('FEATURE_DISABLED');

    const pending = await request(app).post('/api/v1/ontology/extensions')
      .set(admin)
      .set('idempotency-key', idempotency('pending-alias-extension'))
      .send({
        scope_type: 'tenant',
        description: 'Unapproved domain alias',
        tool_aliases: {
          [pendingAlias]: { core_tool: 'knowledge.search', preset_arguments: { filters: { entity_class: 'Contract' } } },
        },
        change_kind: 'narrowing',
      }).expect(202);
    expect(pending.body.extension).toMatchObject({ status: 'pending_review' });
    const listedAfterPending = await request(app).post('/mcp').set(admin).send({
      jsonrpc: '2.0', id: crypto.randomUUID(), method: 'tools/list', params: { session_id: sessionId },
    }).expect(200);
    expect(listedAfterPending.body.result.tools.some((tool: JsonRecord) => tool.name === pendingAlias)).toBe(false);

    const otherTenant = `test_alias_other_${suiteToken}`;
    ensureTenant(otherTenant, 'Other alias tenant');
    const otherTools = await request(app).post('/mcp')
      .set(headers(`other_alias_reader_${suiteToken}`, 'employee', otherTenant))
      .send({ jsonrpc: '2.0', id: crypto.randomUUID(), method: 'tools/list', params: {} })
      .expect(200);
    expect(otherTools.body.result.tools.some((tool: JsonRecord) => tool.name === aliasName)).toBe(false);
  });
});

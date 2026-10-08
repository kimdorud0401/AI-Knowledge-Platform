import { beforeAll, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createApp } from './app.js';
import {
  builtinOcrAdapter,
  getBuiltinOcrInvocationCount,
  resetBuiltinOcrInvocationCount,
} from './analyzers.js';
import { getDb } from './db.js';
import { reprocessDocuments, runRetentionSweep } from './ingest.js';
import { id, nowIso } from './id.js';
import { recordStatement } from './knowledge.js';
import { createOntologyPack } from './ontology.js';
import { seedIfEmpty } from './seed.js';
import type { Principal } from '../shared/types.js';

type Headers = Record<string, string>;
type JsonRecord = Record<string, any>;

interface IsolatedScope {
  tenantId: string;
  collectionId: string;
  token: string;
  employee: Headers;
  curator: Headers;
}

interface UploadedDocument {
  documentId: string;
  versionId: string;
  contentHash: string;
}

const app = createApp();

beforeAll(async () => { await seedIfEmpty(); });

function isolatedScope(): IsolatedScope {
  const token = crypto.randomUUID().replaceAll('-', '').slice(0, 16);
  const tenantId = `ten_ing_${token}`;
  const collectionId = `col_ing_${token}`;
  const common = {
    'x-tenant-id': tenantId,
    'x-collections': collectionId,
    'x-projects': `prj_ing_${token}`,
  };
  return {
    tenantId,
    collectionId,
    token,
    employee: {
      ...common,
      'x-principal-id': `user_ing_employee_${token}`,
      'x-clearance': 'confidential',
      'x-roles': 'employee',
    },
    curator: {
      ...common,
      'x-principal-id': `user_ing_curator_${token}`,
      'x-clearance': 'restricted',
      'x-roles': 'employee,knowledge-curator,knowledge-admin',
    },
  };
}

async function uploadDocument(
  scope: IsolatedScope,
  content: Buffer,
  options: {
    filename?: string;
    mimeType?: string;
    title?: string;
    securityLabel?: string;
    headers?: Headers;
  } = {},
): Promise<UploadedDocument> {
  const filename = options.filename || `lifecycle-${crypto.randomUUID()}.md`;
  const response = await request(app)
    .post('/api/v1/documents')
    .set(options.headers || scope.curator)
    .field('collection_id', scope.collectionId)
    .field('title', options.title || filename)
    .field('security_label', options.securityLabel || 'internal')
    .attach('file', content, {
      filename,
      contentType: options.mimeType || 'text/markdown',
    })
    .expect(201);
  return response.body as UploadedDocument;
}

function makeTextPdf(text: string): Buffer {
  const escaped = text.replaceAll('\\', '\\\\').replaceAll('(', '\\(').replaceAll(')', '\\)');
  const stream = `BT\n/F1 12 Tf\n72 720 Td\n(${escaped}) Tj\nET\n`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}endstream`,
  ];
  let body = '%PDF-1.4\n';
  const offsets = [0];
  objects.forEach((object, index) => {
    offsets.push(Buffer.byteLength(body));
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xrefOffset = Buffer.byteLength(body);
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  body += offsets.slice(1)
    .map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`)
    .join('');
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(body, 'ascii');
}

function evidenceFor(documentId: string): JsonRecord[] {
  return getDb().prepare('SELECT * FROM evidence WHERE document_id = ? ORDER BY id').all(documentId) as JsonRecord[];
}

function fragmentsFor(documentId: string): JsonRecord[] {
  return getDb().prepare('SELECT * FROM fragments WHERE document_id = ? ORDER BY id').all(documentId) as JsonRecord[];
}

function countByIds(table: string, column: string, values: string[]): number {
  if (values.length === 0) return 0;
  const row = getDb().prepare(`SELECT count(*) AS count FROM ${table} WHERE ${column} IN (${values.map(() => '?').join(',')})`)
    .get(...values) as { count: number };
  return Number(row.count);
}

function insertPage(scope: IsolatedScope, pageType: 'wiki' | 'faq', evidenceIds: string[], label: string): string {
  const pageId = id('page');
  const createdAt = nowIso();
  getDb().prepare(`INSERT INTO materialized_pages
    (id, tenant_id, page_type, slug, title, summary, body_json, evidence_ids_json, generator_version,
     source_snapshot, stale, status, security_label, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'test-generator@1.0.0', '{}', 0, 'published', 'internal', ?, ?)`) 
    .run(pageId, scope.tenantId, pageType, `${label}-${crypto.randomUUID()}`, label, `${label} summary`,
      JSON.stringify({ sections: [label] }), JSON.stringify(evidenceIds), createdAt, createdAt);
  return pageId;
}

function insertStatement(scope: IsolatedScope, evidenceIds: string[], label: string): string {
  const subjectId = `subject_${scope.token}_${crypto.randomUUID()}`;
  const createdAt = nowIso();
  getDb().prepare(`INSERT INTO entities
    (id, tenant_id, type, name, aliases_json, status, summary, security_label, created_at, updated_at)
    VALUES (?, ?, 'Project', ?, '[]', 'published', '', 'internal', ?, ?)`)
    .run(subjectId, scope.tenantId, label, createdAt, createdAt);
  return recordStatement({
    tenantId: scope.tenantId,
    subjectId,
    predicate: `lifecycle.${label}.${crypto.randomUUID()}`,
    objectText: `${label} lifecycle claim`,
    knowledgeType: 'Claim',
    knowledgeStatus: 'published',
    confidence: 0.9,
    evidenceIds,
    securityLabel: 'internal',
  }).statementId;
}

describe('Ingest lifecycle', () => {
  it('ING-007 OCRs only text-less images and stores region confidence while skipping a text PDF', async () => {
    const scope = isolatedScope();
    const imageMarker = `OCRIMAGE${scope.token}`;
    resetBuiltinOcrInvocationCount();
    const ocr = vi.spyOn(builtinOcrAdapter, 'recognize').mockResolvedValueOnce({ text: imageMarker, regions: [{ text: imageMarker, confidence: 0.73, page: 1 }] });

    const image = await uploadDocument(scope, Buffer.from(`${imageMarker} recovered by selective OCR`, 'utf8'), {
      filename: `scan-${scope.token}.png`,
      mimeType: 'image/png',
    });
    expect(ocr).toHaveBeenCalledTimes(1);

    const imageVersion = getDb().prepare(`SELECT parser_id, normalized_content, ocr_confidence, ocr_regions
      FROM document_versions WHERE tenant_id = ? AND id = ?`).get(scope.tenantId, image.versionId) as JsonRecord;
    const imageRegions = JSON.parse(String(imageVersion.ocr_regions)) as Array<{ text: string; confidence: number }>;
    expect(imageVersion.parser_id).toContain(builtinOcrAdapter.adapterId);
    expect(imageVersion.normalized_content).toContain(imageMarker);
    expect(Number(imageVersion.ocr_confidence)).toBeGreaterThanOrEqual(0);
    expect(Number(imageVersion.ocr_confidence)).toBeLessThanOrEqual(1);
    expect(imageRegions.length).toBeGreaterThan(0);
    expect(imageRegions.every((region) => region.confidence >= 0 && region.confidence <= 1)).toBe(true);
    expect(fragmentsFor(image.documentId).some((fragment) => String(fragment.content).includes(imageMarker))).toBe(true);

    const pdfMarker = `TEXTPDF${scope.token}`;
    const textPdf = await uploadDocument(scope, makeTextPdf(pdfMarker), {
      filename: `text-${scope.token}.pdf`,
      mimeType: 'application/pdf',
    });
    expect(ocr).toHaveBeenCalledTimes(1);

    const pdfVersion = getDb().prepare(`SELECT parser_id, normalized_content, ocr_confidence, ocr_regions
      FROM document_versions WHERE tenant_id = ? AND id = ?`).get(scope.tenantId, textPdf.versionId) as JsonRecord;
    expect(pdfVersion.parser_id).toBe('pdf-parse@1.1.1');
    expect(pdfVersion.normalized_content).toContain(pdfMarker);
    expect(pdfVersion.ocr_confidence).toBeNull();
    expect(JSON.parse(String(pdfVersion.ocr_regions))).toEqual([]);
    expect(getDb().prepare('SELECT confidence FROM evidence WHERE document_id = ?').get(image.documentId)?.confidence).toBe(0.73);
    ocr.mockRestore();
  });

  it('ING-011 classifies PII secrets and regulated data, masks samples, and automatically restricts secret documents', async () => {
    const scope = isolatedScope();
    const marker = `SENSITIVITY${scope.token}`;
    const rawValues = [
      '900101-1234567',
      '010-1234-5678',
      'lifecycle.person@example.com',
      '4111 1111 1111 1111',
      'AKIA1234567890ABCDEF',
      'sk-1234567890abcdefghijklmnop',
      'SuperSecret!42',
    ];
    const content = Buffer.from(`# ${marker}

주민등록번호 900101-1234567
전화번호 010-1234-5678
이메일 lifecycle.person@example.com
카드 4111 1111 1111 1111
AWS AKIA1234567890ABCDEF
API sk-1234567890abcdefghijklmnop
비밀번호: SuperSecret!42`, 'utf8');

    const uploaded = await uploadDocument(scope, content, {
      filename: `sensitive-${scope.token}.md`,
      title: marker,
      securityLabel: 'internal',
      headers: scope.employee,
    });
    const document = getDb().prepare(`SELECT security_label, sensitivity_summary FROM documents
      WHERE tenant_id = ? AND id = ?`).get(scope.tenantId, uploaded.documentId) as JsonRecord;
    const summary = JSON.parse(String(document.sensitivity_summary)) as JsonRecord;
    const findings = getDb().prepare(`SELECT category, pattern_name, masked_sample FROM sensitivity_findings
      WHERE tenant_id = ? AND document_id = ? ORDER BY pattern_name`).all(scope.tenantId, uploaded.documentId) as JsonRecord[];

    expect(document.security_label).toBe('restricted');
    expect(findings.map((finding) => finding.pattern_name)).toEqual(expect.arrayContaining([
      'korean_resident_registration_number',
      'phone_number',
      'email_address',
      'credit_card_number',
      'aws_access_key',
      'sk_api_key',
      'password_value',
    ]));
    expect(new Set(findings.map((finding) => finding.category))).toEqual(new Set(['pii', 'secret', 'regulated']));
    expect(summary).toMatchObject({
      total: findings.length,
      has_secret: true,
      categories: { pii: expect.any(Number), secret: expect.any(Number), regulated: expect.any(Number) },
    });
    expect(summary.categories.pii).toBeGreaterThan(0);
    expect(summary.categories.secret).toBeGreaterThan(0);
    expect(summary.categories.regulated).toBeGreaterThan(0);
    const maskedSamples = findings.map((finding) => String(finding.masked_sample)).join('\n');
    for (const rawValue of rawValues) expect(maskedSamples).not.toContain(rawValue);

    const fragmentLabels = getDb().prepare('SELECT DISTINCT security_label FROM fragments WHERE document_id = ?')
      .all(uploaded.documentId) as JsonRecord[];
    const evidenceLabels = getDb().prepare('SELECT DISTINCT security_label FROM evidence WHERE document_id = ?')
      .all(uploaded.documentId) as JsonRecord[];
    expect(fragmentLabels).toEqual([{ security_label: 'restricted' }]);
    expect(evidenceLabels).toEqual([{ security_label: 'restricted' }]);

    await request(app).get(`/api/v1/documents/${uploaded.documentId}`).set(scope.employee).expect(404);
    const deniedSearch = await request(app).get('/api/v1/search').query({ q: marker }).set(scope.employee).expect(200);
    expect((deniedSearch.body.results as JsonRecord[]).some((result) => result.documentId === uploaded.documentId)).toBe(false);
    const allowed = await request(app).get(`/api/v1/documents/${uploaded.documentId}`).set(scope.curator).expect(200);
    expect(allowed.body.security_label).toBe('restricted');
    expect(allowed.body.sensitivity_findings.length).toBe(findings.length);
  });

  it('ING-009 reparses only document versions with an obsolete parser version', async () => {
    const scope = isolatedScope();
    const staleMarker = `PARSERSTALE${scope.token}`;
    const stale = await uploadDocument(scope, Buffer.from(`# ${staleMarker}\n\n${staleMarker} source text.`));
    const current = await uploadDocument(scope, Buffer.from(`# PARSERCURRENT${scope.token}\n\nCurrent source text.`));
    const requestedVersion = `parser-test-${scope.token}`;
    const currentSentinel = `parser-current-sentinel-${scope.token}`;

    getDb().prepare('UPDATE document_versions SET parser_version = ?, normalized_content = ? WHERE tenant_id = ? AND id = ?')
      .run('parser-old', 'obsolete parser output', scope.tenantId, stale.versionId);
    getDb().prepare('UPDATE document_versions SET parser_version = ?, normalized_content = ? WHERE tenant_id = ? AND id = ?')
      .run(requestedVersion, currentSentinel, scope.tenantId, current.versionId);
    const fragmentsBefore = getDb().prepare(`SELECT id, embedding_version, vector_json FROM fragments
      WHERE tenant_id = ? ORDER BY id`).all(scope.tenantId) as JsonRecord[];

    const response = await request(app).post('/api/v1/reprocess').set(scope.curator)
      .set('idempotency-key', `ing-${crypto.randomUUID()}`)
      .send({ scope: 'parser', version: requestedVersion }).expect(200);
    expect(response.body).toMatchObject({ scope: 'parser', version: requestedVersion, processed: 1, skipped: 1 });
    expect(response.body.resourceIds).toEqual([stale.versionId]);

    const staleVersion = getDb().prepare(`SELECT parser_version, normalized_content FROM document_versions
      WHERE tenant_id = ? AND id = ?`).get(scope.tenantId, stale.versionId) as JsonRecord;
    const currentVersion = getDb().prepare(`SELECT parser_version, normalized_content FROM document_versions
      WHERE tenant_id = ? AND id = ?`).get(scope.tenantId, current.versionId) as JsonRecord;
    expect(staleVersion.parser_version).toBe(requestedVersion);
    expect(staleVersion.normalized_content).toContain(staleMarker);
    expect(currentVersion).toEqual({ parser_version: requestedVersion, normalized_content: currentSentinel });
    expect(getDb().prepare(`SELECT id, embedding_version, vector_json FROM fragments
      WHERE tenant_id = ? ORDER BY id`).all(scope.tenantId)).toEqual(fragmentsBefore);
  });

  it('ING-009 re-embeds only fragments with an obsolete embedding version', async () => {
    const scope = isolatedScope();
    const stale = await uploadDocument(scope, Buffer.from(`# EMBEDDINGSTALE${scope.token}\n\nStale embedding source text.`));
    const current = await uploadDocument(scope, Buffer.from(`# EMBEDDINGCURRENT${scope.token}\n\nCurrent embedding source text.`));
    const staleFragment = fragmentsFor(stale.documentId)[0];
    const currentFragment = fragmentsFor(current.documentId)[0];
    const requestedVersion = `embedding-test-${scope.token}`;

    getDb().prepare('UPDATE fragments SET embedding_version = ?, vector_json = ? WHERE tenant_id = ? AND id = ?')
      .run('embedding-old', '[]', scope.tenantId, staleFragment.id);
    getDb().prepare('UPDATE fragments SET embedding_version = ?, vector_json = ? WHERE tenant_id = ? AND id = ?')
      .run(requestedVersion, '[0.424242]', scope.tenantId, currentFragment.id);
    const parserRowsBefore = getDb().prepare(`SELECT id, parser_id, parser_version, normalized_content FROM document_versions
      WHERE tenant_id = ? ORDER BY id`).all(scope.tenantId) as JsonRecord[];

    const response = await request(app).post('/api/v1/reprocess').set(scope.curator)
      .set('idempotency-key', `ing-${crypto.randomUUID()}`)
      .send({ scope: 'embedding', version: requestedVersion }).expect(200);
    expect(response.body).toMatchObject({ scope: 'embedding', version: requestedVersion, processed: 1, skipped: 1 });
    expect(response.body.resourceIds).toEqual([staleFragment.id]);

    const staleAfter = getDb().prepare('SELECT embedding_version, vector_json FROM fragments WHERE tenant_id = ? AND id = ?')
      .get(scope.tenantId, staleFragment.id) as JsonRecord;
    const currentAfter = getDb().prepare('SELECT embedding_version, vector_json FROM fragments WHERE tenant_id = ? AND id = ?')
      .get(scope.tenantId, currentFragment.id) as JsonRecord;
    expect(staleAfter.embedding_version).toBe(requestedVersion);
    expect(JSON.parse(String(staleAfter.vector_json))).toHaveLength(192);
    expect(currentAfter).toEqual({ embedding_version: requestedVersion, vector_json: '[0.424242]' });
    expect(getDb().prepare(`SELECT id, parser_id, parser_version, normalized_content FROM document_versions
      WHERE tenant_id = ? ORDER BY id`).all(scope.tenantId)).toEqual(parserRowsBefore);
  });

  it('ING-009 continuously derives evidence-backed ontology relations and reconciles them on reprocess and deletion', async () => {
    const scope = isolatedScope();
    const timestamp = nowIso();
    getDb().prepare('INSERT OR IGNORE INTO tenants (id, name, created_at) VALUES (?, ?, ?)')
      .run(scope.tenantId, scope.tenantId, timestamp);
    getDb().prepare(`INSERT OR IGNORE INTO collections (id, tenant_id, name, description, updated_at)
      VALUES (?, ?, ?, '', ?)`).run(scope.collectionId, scope.tenantId, scope.collectionId, timestamp);
    const principal: Principal = {
      tenantId: scope.tenantId, principalId: `ontology_curator_${scope.token}`, displayName: 'Ontology curator',
      roles: ['employee', 'knowledge-curator', 'knowledge-admin'], collectionIds: [scope.collectionId],
      projectIds: [`prj_ing_${scope.token}`], clearance: 'restricted', locale: 'ko-KR',
    };
    const pack = createOntologyPack(scope.tenantId, principal, {
      name: `Automatic relations ${scope.token}`, collection_id: scope.collectionId, status: 'active',
    }, id('trc'));
    await request(app).post('/api/v1/ontology/extensions').set(scope.curator)
      .set('idempotency-key', `ontology-ing-${crypto.randomUUID()}`).send({
      scope_type: 'package', package_id: String(pack.id), description: 'Automatic relation extraction test vocabulary',
      change_kind: 'addition',
      classes: [
        { name: 'AutoStorageGroup', label: 'Storage Group', aliases: ['Storage Group Alpha', '저장 그룹 알파'] },
        { name: 'AutoDatabase', label: 'Database', aliases: ['Database Beta'] },
      ],
      relation_types: [{ name: 'STORES_FILES', label: 'stores', aliases: ['stores'], domain: ['AutoStorageGroup'], range: ['AutoDatabase'] }],
    }).expect(201);

    const sentence = 'Storage Group Alpha stores Database Beta.';
    const schemaExpansionSentence = 'Storage Group Alpha protects Database Beta.';
    const koreanSovSentence = '저장 그룹 알파는 데이터베이스 파일을 관리합니다.';
    const ambiguousSentences = 'Storage Group Alpha and Database Beta are listed together.\nDatabase Beta stores Storage Group Alpha.';
    const uploaded = await uploadDocument(scope, Buffer.from(`# Relation source\n\n${sentence}\n${schemaExpansionSentence}\n${koreanSovSentence}\n${ambiguousSentences}`));
    const readRelations = () => getDb().prepare(`SELECT r.*, e.quote, src.type AS source_type, dst.type AS target_type
      FROM relations r JOIN evidence e ON e.id = r.evidence_id AND e.tenant_id = r.tenant_id
      JOIN entities src ON src.id = r.source_id AND src.tenant_id = r.tenant_id
      JOIN entities dst ON dst.id = r.target_id AND dst.tenant_id = r.tenant_id
      WHERE r.tenant_id = ? AND e.document_id = ? AND r.extractor_version LIKE 'ontology-auto@%'`)
      .all(scope.tenantId, uploaded.documentId) as JsonRecord[];
    const initial = readRelations();
    expect(initial).toHaveLength(1);
    expect(initial[0]).toMatchObject({ type: 'STORES_FILES', status: 'approved', source_type: 'AutoStorageGroup', target_type: 'AutoDatabase', quote: sentence });

    const headed = await uploadDocument(scope, Buffer.from(`# Inline heading ## Section label ${sentence}`), {
      title: 'Inline heading',
    });
    const headedEvidence = getDb().prepare(`SELECT e.quote FROM relations r
      JOIN evidence e ON e.id = r.evidence_id AND e.tenant_id = r.tenant_id
      WHERE r.tenant_id = ? AND e.document_id = ? AND r.extractor_version LIKE 'ontology-auto@%'`)
      .get(scope.tenantId, headed.documentId) as JsonRecord;
    expect(headedEvidence.quote).toBe(sentence);

    const duplicate = await request(app).post('/api/v1/documents').set(scope.curator)
      .field('collection_id', scope.collectionId).field('title', `duplicate-${scope.token}`)
      .attach('file', Buffer.from(`# Relation source\n\n${sentence}\n${schemaExpansionSentence}\n${koreanSovSentence}\n${ambiguousSentences}`), {
        filename: `duplicate-${scope.token}.md`, contentType: 'text/markdown',
      }).expect(200);
    expect(duplicate.body.documentId).toBe(uploaded.documentId);
    expect(readRelations()).toHaveLength(1);

    const schemaUpdate = await request(app).post('/api/v1/ontology/extensions').set(scope.curator)
      .set('idempotency-key', `ontology-ing-${crypto.randomUUID()}`).send({
      scope_type: 'package', package_id: String(pack.id), description: 'Add protection relation vocabulary',
      change_kind: 'addition',
      classes: [{ name: 'AutoDatabaseFile', label: 'Database file', aliases: ['데이터베이스 파일'] }],
      relation_types: [
        { name: 'PROTECTS_DATABASE', label: 'protects', aliases: ['protects'], domain: ['AutoStorageGroup'], range: ['AutoDatabase'] },
        { name: 'MANAGES_DATABASE_FILES', label: 'manages database files', aliases: ['관리합니다'], domain: ['AutoStorageGroup'], range: ['AutoDatabaseFile'] },
      ],
    }).expect(201);
    expect(schemaUpdate.body.relation_sync).toMatchObject({ status: 'completed', processed: 2, relationsCreated: 2 });
    expect(readRelations().map((relation) => relation.type).sort()).toEqual([
      'MANAGES_DATABASE_FILES', 'PROTECTS_DATABASE', 'STORES_FILES',
    ]);

    const reprocessed = await reprocessDocuments({
      tenantId: scope.tenantId, scope: 'ontology', version: 'ontology-auto@1.0.0', collectionId: scope.collectionId,
    });
    expect(reprocessed).toMatchObject({ scope: 'ontology', processed: 2, skipped: 0, relationsCreated: 0, relationsUpdated: 0, relationsDeprecated: 0 });
    expect(readRelations()).toHaveLength(3);

    const secondDocument = await uploadDocument(scope, Buffer.from(`# Second relation source\n\n${sentence}\n${schemaExpansionSentence}\n${koreanSovSentence} It is a separate corroborating note.`));
    const secondEvidenceRelation = getDb().prepare(`SELECT r.id FROM relations r
      JOIN evidence e ON e.id = r.evidence_id AND e.tenant_id = r.tenant_id
      WHERE r.tenant_id = ? AND e.document_id = ? AND r.extractor_version LIKE 'ontology-auto@%'`)
      .all(scope.tenantId, secondDocument.documentId) as JsonRecord[];
    expect(secondEvidenceRelation).toHaveLength(3);

    const deleted = await request(app).delete(`/api/v1/documents/${uploaded.documentId}`).set(scope.curator)
      .set('idempotency-key', `ing-${crypto.randomUUID()}`).expect(200);
    expect(deleted.body.counts.relationsDeprecated).toBeGreaterThanOrEqual(1);
    expect((getDb().prepare(`SELECT status FROM relations WHERE tenant_id = ? AND id = ?`)
      .get(scope.tenantId, initial[0].id) as JsonRecord).status).toBe('deprecated');
    const autoEntityStatuses = getDb().prepare(`SELECT status FROM entities WHERE tenant_id = ?
      AND external_id LIKE 'ontology-auto:%'`).all(scope.tenantId) as JsonRecord[];
    expect(autoEntityStatuses.length).toBeGreaterThan(0);
    expect(autoEntityStatuses.every((entity) => entity.status === 'published')).toBe(true);

    const pausedPack = await request(app).patch(`/api/v1/ontology/packs/${pack.id}`).set(scope.curator)
      .set('idempotency-key', `ontology-ing-${crypto.randomUUID()}`).send({ status: 'paused' }).expect(200);
    expect(pausedPack.body.relation_sync[0]).toMatchObject({ status: 'completed', relationsDeprecated: 4 });
    const resumedPack = await request(app).patch(`/api/v1/ontology/packs/${pack.id}`).set(scope.curator)
      .set('idempotency-key', `ontology-ing-${crypto.randomUUID()}`).send({ status: 'active' }).expect(200);
    expect(resumedPack.body.relation_sync[0]).toMatchObject({ status: 'completed', relationsUpdated: 4 });
    const secondLiveRelations = getDb().prepare(`SELECT status FROM relations r
      JOIN evidence e ON e.id = r.evidence_id AND e.tenant_id = r.tenant_id
      WHERE r.tenant_id = ? AND e.document_id = ? AND r.extractor_version LIKE 'ontology-auto@%'`)
      .all(scope.tenantId, secondDocument.documentId) as JsonRecord[];
    expect(secondLiveRelations).toHaveLength(3);
    expect(secondLiveRelations.every((relation) => relation.status === 'approved')).toBe(true);

    await request(app).delete(`/api/v1/documents/${secondDocument.documentId}`).set(scope.curator)
      .set('idempotency-key', `ing-${crypto.randomUUID()}`).expect(200);
    await request(app).delete(`/api/v1/documents/${headed.documentId}`).set(scope.curator)
      .set('idempotency-key', `ing-${crypto.randomUUID()}`).expect(200);
    const orphanedEntities = getDb().prepare(`SELECT status FROM entities WHERE tenant_id = ?
      AND external_id LIKE 'ontology-auto:%'`).all(scope.tenantId) as JsonRecord[];
    expect(orphanedEntities.every((entity) => entity.status === 'deleted')).toBe(true);
  });

  it('ING-012 propagates API deletion through indexes evidence statements pages outbox audit and citations', async () => {
    const scope = isolatedScope();
    const marker = `DELETECASCADE${scope.token}`;
    const target = await uploadDocument(scope, Buffer.from(`# ${marker}\n\n${marker} is a uniquely attributable deletion lifecycle fact with supporting evidence.`), {
      title: marker,
    });
    const control = await uploadDocument(scope, Buffer.from(`# CONTROLDOC${scope.token}\n\nControl evidence must remain after deleting another document.`));
    const targetFragments = fragmentsFor(target.documentId);
    const targetEvidence = evidenceFor(target.documentId);
    const controlEvidence = evidenceFor(control.documentId);
    const targetFragmentIds = targetFragments.map((row) => String(row.id));
    const targetEvidenceIds = targetEvidence.map((row) => String(row.id));
    const targetOnlyStatement = insertStatement(scope, targetEvidenceIds, 'target-only');
    const mixedStatement = insertStatement(scope, [targetEvidenceIds[0], String(controlEvidence[0].id)], 'mixed-source');
    const wikiPage = insertPage(scope, 'wiki', targetEvidenceIds, `target-wiki-${scope.token}`);
    const faqPage = insertPage(scope, 'faq', targetEvidenceIds, `target-faq-${scope.token}`);
    const controlPage = insertPage(scope, 'wiki', [String(controlEvidence[0].id)], `control-wiki-${scope.token}`);

    const searchBefore = await request(app).get('/api/v1/search').query({ q: marker }).set(scope.curator).expect(200);
    expect((searchBefore.body.results as JsonRecord[]).some((result) => result.documentId === target.documentId)).toBe(true);
    const askBefore = await request(app).post('/api/v1/ask').set(scope.curator).send({ question: marker }).expect(200);
    expect((askBefore.body.evidence as JsonRecord[]).some((item) => item.documentId === target.documentId)).toBe(true);

    const deleted = await request(app).delete(`/api/v1/documents/${target.documentId}`).set(scope.curator)
      .set('idempotency-key', `ing-${crypto.randomUUID()}`).expect(200);
    expect(deleted.body).toMatchObject({ documentId: target.documentId, status: 'deleted', reason: 'manual' });
    expect((getDb().prepare('SELECT status FROM documents WHERE tenant_id = ? AND id = ?')
      .get(scope.tenantId, target.documentId) as JsonRecord).status).toBe('deleted');
    expect(countByIds('fragments', 'id', targetFragmentIds)).toBe(0);
    expect(countByIds('fragment_fts_morph', 'fragment_id', targetFragmentIds)).toBe(0);
    expect(countByIds('fragment_fts_ngram', 'fragment_id', targetFragmentIds)).toBe(0);
    expect(countByIds('evidence', 'id', targetEvidenceIds)).toBe(0);

    const targetStatement = getDb().prepare(`SELECT knowledge_status, deprecation_reason, evidence_ids_json FROM statements
      WHERE tenant_id = ? AND id = ?`).get(scope.tenantId, targetOnlyStatement) as JsonRecord;
    const mixed = getDb().prepare(`SELECT knowledge_status, deprecation_reason, evidence_ids_json FROM statements
      WHERE tenant_id = ? AND id = ?`).get(scope.tenantId, mixedStatement) as JsonRecord;
    expect(targetStatement).toEqual({ knowledge_status: 'deprecated', deprecation_reason: 'source_deleted', evidence_ids_json: JSON.stringify(targetEvidenceIds) });
    expect(mixed.knowledge_status).toBe('deprecated');
    expect(mixed.deprecation_reason).toBe('source_deleted');
    expect(JSON.parse(String(mixed.evidence_ids_json))).toEqual([targetEvidenceIds[0], controlEvidence[0].id]);

    const pageStates = getDb().prepare(`SELECT id, stale FROM materialized_pages WHERE tenant_id = ? AND id IN (?, ?, ?)`)
      .all(scope.tenantId, wikiPage, faqPage, controlPage) as JsonRecord[];
    expect(pageStates.find((page) => page.id === wikiPage)?.stale).toBe(1);
    expect(pageStates.find((page) => page.id === faqPage)?.stale).toBe(1);
    expect(pageStates.find((page) => page.id === controlPage)?.stale).toBe(0);

    const outbox = getDb().prepare(`SELECT payload_json FROM outbox
      WHERE tenant_id = ? AND aggregate_id = ? AND event_type = 'document.deleted'`).get(scope.tenantId, target.documentId) as JsonRecord;
    expect(JSON.parse(String(outbox.payload_json))).toMatchObject({ documentId: target.documentId, reason: 'manual' });
    const audit = getDb().prepare(`SELECT action, principal_id, details_json FROM audit_log
      WHERE tenant_id = ? AND resource_id = ? AND action = 'document.delete' ORDER BY seq DESC LIMIT 1`)
      .get(scope.tenantId, target.documentId) as JsonRecord;
    expect(audit).toMatchObject({ action: 'document.delete', principal_id: scope.curator['x-principal-id'] });
    expect(JSON.parse(String(audit.details_json))).toMatchObject({ reason: 'manual' });
    expect((getDb().prepare('SELECT status FROM documents WHERE tenant_id = ? AND id = ?')
      .get(scope.tenantId, control.documentId) as JsonRecord).status).toBe('published');
    expect(fragmentsFor(control.documentId).length).toBeGreaterThan(0);
    expect(evidenceFor(control.documentId).length).toBeGreaterThan(0);

    const searchAfter = await request(app).get('/api/v1/search').query({ q: marker }).set(scope.curator).expect(200);
    expect((searchAfter.body.results as JsonRecord[]).some((result) => result.type === 'fragment'
      && (result.documentId === target.documentId || targetFragmentIds.includes(String(result.id))))).toBe(false);
    const askAfter = await request(app).post('/api/v1/ask').set(scope.curator).send({ question: marker }).expect(200);
    expect((askAfter.body.evidence as JsonRecord[]).some((item) => item.documentId === target.documentId
      || targetEvidenceIds.includes(String(item.evidenceId)))).toBe(false);
    await request(app).get(`/api/v1/documents/${target.documentId}`).set(scope.curator).expect(404);
  });

  it('ING-012 uses the same cascade for retention expiry while preserving unexpired documents', async () => {
    const scope = isolatedScope();
    const marker = `RETENTIONDELETE${scope.token}`;
    const expired = await uploadDocument(scope, Buffer.from(`# ${marker}\n\n${marker} is evidence from a retention-expired document.`), {
      title: marker,
    });
    const future = await uploadDocument(scope, Buffer.from(`# RETENTIONFUTURE${scope.token}\n\nThis unexpired document must remain indexed.`));
    const expiredFragments = fragmentsFor(expired.documentId);
    const expiredEvidence = evidenceFor(expired.documentId);
    const expiredFragmentIds = expiredFragments.map((row) => String(row.id));
    const expiredEvidenceIds = expiredEvidence.map((row) => String(row.id));
    const retainedFragmentIds = fragmentsFor(future.documentId).map((row) => String(row.id));
    const retainedEvidenceIds = evidenceFor(future.documentId).map((row) => String(row.id));
    const statementId = insertStatement(scope, expiredEvidenceIds, 'retention-only');
    const wikiPage = insertPage(scope, 'wiki', expiredEvidenceIds, `retention-wiki-${scope.token}`);
    const faqPage = insertPage(scope, 'faq', expiredEvidenceIds, `retention-faq-${scope.token}`);
    const asOf = new Date();
    getDb().prepare('UPDATE documents SET retention_until = ? WHERE tenant_id = ? AND id = ?')
      .run(new Date(asOf.getTime() - 60_000).toISOString(), scope.tenantId, expired.documentId);
    getDb().prepare('UPDATE documents SET retention_until = ? WHERE tenant_id = ? AND id = ?')
      .run(new Date(asOf.getTime() + 60_000).toISOString(), scope.tenantId, future.documentId);

    const swept = runRetentionSweep({
      tenantId: scope.tenantId,
      asOf: asOf.toISOString(),
      principalId: 'system:test-retention',
      correlationId: id('trc'),
    });
    expect(swept).toMatchObject({ deleted: 1, deletedCount: 1, documentIds: [expired.documentId] });
    expect((getDb().prepare('SELECT status FROM documents WHERE tenant_id = ? AND id = ?')
      .get(scope.tenantId, expired.documentId) as JsonRecord).status).toBe('deleted');
    expect(countByIds('fragments', 'id', expiredFragmentIds)).toBe(0);
    expect(countByIds('fragment_fts_morph', 'fragment_id', expiredFragmentIds)).toBe(0);
    expect(countByIds('fragment_fts_ngram', 'fragment_id', expiredFragmentIds)).toBe(0);
    expect(countByIds('evidence', 'id', expiredEvidenceIds)).toBe(0);
    expect(getDb().prepare(`SELECT knowledge_status, deprecation_reason FROM statements
      WHERE tenant_id = ? AND id = ?`).get(scope.tenantId, statementId)).toEqual({
      knowledge_status: 'deprecated',
      deprecation_reason: 'source_deleted',
    });
    expect((getDb().prepare('SELECT stale FROM materialized_pages WHERE tenant_id = ? AND id = ?')
      .get(scope.tenantId, wikiPage) as JsonRecord).stale).toBe(1);
    expect((getDb().prepare('SELECT stale FROM materialized_pages WHERE tenant_id = ? AND id = ?')
      .get(scope.tenantId, faqPage) as JsonRecord).stale).toBe(1);

    expect((getDb().prepare('SELECT status FROM documents WHERE tenant_id = ? AND id = ?')
      .get(scope.tenantId, future.documentId) as JsonRecord).status).toBe('published');
    expect(countByIds('fragments', 'id', retainedFragmentIds)).toBe(retainedFragmentIds.length);
    expect(countByIds('evidence', 'id', retainedEvidenceIds)).toBe(retainedEvidenceIds.length);
    const outbox = getDb().prepare(`SELECT payload_json FROM outbox
      WHERE tenant_id = ? AND aggregate_id = ? AND event_type = 'document.deleted'`).get(scope.tenantId, expired.documentId) as JsonRecord;
    expect(JSON.parse(String(outbox.payload_json))).toMatchObject({ reason: 'retention_expired' });
    const audit = getDb().prepare(`SELECT principal_id, details_json FROM audit_log
      WHERE tenant_id = ? AND resource_id = ? AND action = 'document.delete' ORDER BY seq DESC LIMIT 1`)
      .get(scope.tenantId, expired.documentId) as JsonRecord;
    expect(audit.principal_id).toBe('system:test-retention');
    expect(JSON.parse(String(audit.details_json))).toMatchObject({ reason: 'retention_expired' });

    const searchAfter = await request(app).get('/api/v1/search').query({ q: marker }).set(scope.curator).expect(200);
    expect((searchAfter.body.results as JsonRecord[]).some((result) => result.type === 'fragment'
      && result.documentId === expired.documentId)).toBe(false);
    const askAfter = await request(app).post('/api/v1/ask').set(scope.curator).send({ question: marker }).expect(200);
    expect((askAfter.body.evidence as JsonRecord[]).some((item) => item.documentId === expired.documentId
      || expiredEvidenceIds.includes(String(item.evidenceId)))).toBe(false);
  });
});

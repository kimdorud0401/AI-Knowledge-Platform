import JSZip from 'jszip';
import { beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from './app.js';
import { getDb } from './db.js';
import { nowIso } from './id.js';
import { recordStatement } from './knowledge.js';
import { seedIfEmpty } from './seed.js';

type Headers = Record<string, string>;
type JsonRecord = Record<string, any>;

const app = createApp();

function uniqueToken(prefix: string): string {
  return `${prefix}${crypto.randomUUID().replaceAll('-', '').slice(0, 16)}`;
}

function principal(principalId: string, roles = 'employee', restricted = false): Headers {
  return {
    'x-principal-id': principalId,
    'x-clearance': restricted ? 'restricted' : 'confidential',
    'x-collections': restricted
      ? 'col_policies,col_projects,col_product,col_security'
      : 'col_policies,col_projects,col_product',
    'x-projects': restricted ? 'prj_atlas,prj_portable,prj_nebula' : 'prj_atlas,prj_portable',
    'x-roles': roles,
  };
}

function binaryParser(response: NodeJS.ReadableStream, callback: (error: Error | null, body?: Buffer) => void): void {
  const chunks: Buffer[] = [];
  response.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
  response.on('end', () => callback(null, Buffer.concat(chunks)));
  response.on('error', (error) => callback(error as Error));
}

beforeAll(async () => { await seedIfEmpty(); });

describe('Knowledge experience requirements', () => {
  it('SRCH-020 restricts diagnostics to curators and explains unchanged fused results', async () => {
    const reader = principal(uniqueToken('user_srch_reader_'));
    const curator = principal(uniqueToken('user_srch_curator_'), 'employee,knowledge-curator', true);
    const query = {
      q: 'Atlas',
      type: 'fragment',
      collection: 'col_projects',
      project: 'prj_atlas',
      security: 'internal',
      limit: 10,
    };

    const forbidden = await request(app).get('/api/v1/search')
      .query({ ...query, diagnostics: true }).set(reader).expect(403)
      .expect('content-type', /application\/problem\+json/);
    expect(forbidden.body.code).toBe('DIAGNOSTICS_FORBIDDEN');

    const normal = await request(app).get('/api/v1/search').query(query).set(curator).expect(200);
    const explained = await request(app).get('/api/v1/search')
      .query({ ...query, diagnostics: true }).set(curator).expect(200);
    expect(normal.body.results.length).toBeGreaterThan(0);
    expect(normal.body.results.some((item: JsonRecord) => item.diagnostics !== undefined)).toBe(false);
    expect(explained.body.results.map((item: JsonRecord) => ({ id: item.id, score: item.score })))
      .toEqual(normal.body.results.map((item: JsonRecord) => ({ id: item.id, score: item.score })));

    for (const result of explained.body.results as JsonRecord[]) {
      expect(result.diagnostics).toMatchObject({
        keywordScore: expect.any(Number),
        vectorScore: expect.any(Number),
        graphScore: expect.any(Number),
        rrfFusedScore: expect.any(Number),
        appliedFilters: {
          collectionId: 'col_projects',
          projectId: 'prj_atlas',
          type: 'fragment',
          securityLabel: 'internal',
        },
        metadataFilterHits: {
          collectionId: expect.any(Boolean),
          projectId: expect.any(Boolean),
          type: expect.any(Boolean),
          securityLabel: expect.any(Boolean),
        },
      });
      expect(Array.isArray(result.diagnostics.rrfRankInputs)).toBe(true);
      expect(result.diagnostics.rrfRankInputs.every((input: JsonRecord) =>
        typeof input.rank === 'number' && typeof input.weight === 'number'
        && typeof input.contribution === 'number')).toBe(true);
    }
    expect(explained.body.results.some((result: JsonRecord) => result.type === 'fragment'
      && result.diagnostics.rrfRankInputs.length > 0
      && Object.values(result.diagnostics.metadataFilterHits).every((hit) => hit === true))).toBe(true);
  });

  it('EXP-010 persists factual feedback provenance and audits curator status changes', async () => {
    const reporterId = uniqueToken('user_feedback_reporter_');
    const curatorId = uniqueToken('user_feedback_curator_');
    const reporter = principal(reporterId);
    const curator = principal(curatorId, 'employee,knowledge-curator', true);
    const marker = uniqueToken('feedbackCorrection');

    const created = await request(app).post('/api/v1/feedback').set(reporter).send({
      target_type: 'entity',
      target_id: 'prj_atlas',
      category: 'wrong-entity',
      comment: `${marker} should identify the corrected Atlas entity fact.`,
    }).expect(201);
    expect(created.body).toMatchObject({
      id: expect.stringMatching(/^fbk_/),
      principal_id: reporterId,
      target_type: 'entity',
      target_id: 'prj_atlas',
      category: 'wrong-entity',
      status: 'open',
      correction_statement_id: expect.stringMatching(/^stm_/),
    });

    const stored = getDb().prepare('SELECT * FROM feedback WHERE tenant_id = ? AND id = ?')
      .get('acme', created.body.id) as JsonRecord;
    expect(stored.comment).toContain(marker);
    const correction = getDb().prepare(`SELECT knowledge_status, knowledge_type, object_text,
        source_run_id, artifact_ids_json FROM statements WHERE tenant_id = ? AND id = ?`)
      .get('acme', created.body.correction_statement_id) as JsonRecord;
    expect(correction).toMatchObject({
      knowledge_status: 'candidate',
      knowledge_type: 'Correction',
      source_run_id: created.body.id,
    });
    expect(correction.object_text).toContain(marker);
    expect(JSON.parse(correction.artifact_ids_json)).toContain(created.body.id);

    await request(app).get('/api/v1/feedback').set(reporter).expect(403);
    const open = await request(app).get('/api/v1/feedback')
      .query({ status: 'open' }).set(curator).expect(200);
    expect(open.body.feedback.some((item: JsonRecord) => item.id === created.body.id)).toBe(true);

    const triaged = await request(app).patch(`/api/v1/feedback/${created.body.id}`)
      .set(curator).send({ status: 'triaged' }).expect(200);
    expect(triaged.body.status).toBe('triaged');
    const resolved = await request(app).patch(`/api/v1/feedback/${created.body.id}`)
      .set(curator).send({ status: 'resolved' }).expect(200);
    expect(resolved.body.status).toBe('resolved');
    const resolvedList = await request(app).get('/api/v1/feedback')
      .query({ status: 'resolved' }).set(curator).expect(200);
    expect(resolvedList.body.feedback.some((item: JsonRecord) => item.id === created.body.id)).toBe(true);

    const audits = getDb().prepare(`SELECT principal_id, action, details_json FROM audit_log
      WHERE tenant_id = ? AND resource_type = 'feedback' AND resource_id = ? ORDER BY seq`)
      .all('acme', created.body.id) as JsonRecord[];
    const statusAudits = audits.filter((row) => row.action === 'feedback.status.update');
    expect(statusAudits).toHaveLength(2);
    expect(statusAudits.every((row) => row.principal_id === curatorId)).toBe(true);
    expect(statusAudits.map((row) => JSON.parse(row.details_json).status)).toEqual(['triaged', 'resolved']);
  });

  it('EXP-012 exports ACL-filtered cited answers as JSON, Markdown, and valid DOCX', async () => {
    const marker = uniqueToken('exportEvidence');
    const reviewer = principal(uniqueToken('user_export_reviewer_'), 'employee,knowledge-curator', true);
    const reader = principal(uniqueToken('user_export_reader_'));
    const title = `${marker} restricted export source`;
    const content = Buffer.from(`# ${title}\n\n${marker} is the authoritative restricted export statement with citation evidence.`, 'utf8');
    const ingested = await request(app).post('/api/v1/documents').set(reviewer)
      .field('collection_id', 'col_security')
      .field('security_label', 'restricted')
      .field('title', title)
      .attach('file', content, { filename: `${marker}.md`, contentType: 'text/markdown' })
      .expect(201);

    const json = await request(app).get('/api/v1/answers/export')
      .query({ question: marker, format: 'json' }).set(reviewer).expect(200)
      .expect('content-type', /application\/json/);
    expect(json.body.question).toBe(marker);
    expect(json.body.citations.some((citation: JsonRecord) => citation.documentId === ingested.body.documentId)).toBe(true);
    expect(json.body.evidence).toEqual(json.body.citations);

    const deniedContent = await request(app).get('/api/v1/answers/export')
      .query({ question: marker, format: 'json' }).set(reader).expect(200);
    expect(deniedContent.body.evidence.some((evidence: JsonRecord) =>
      evidence.documentId === ingested.body.documentId)).toBe(false);
    expect(deniedContent.body.citations.some((citation: JsonRecord) =>
      citation.documentId === ingested.body.documentId)).toBe(false);

    const markdown = await request(app).get('/api/v1/answers/export')
      .query({ question: marker, format: 'md' }).set(reviewer).expect(200)
      .expect('content-type', /text\/markdown/);
    expect(markdown.text).toContain('## Citations');
    expect(markdown.text).toContain(`pkp://document/${ingested.body.documentId}`);
    expect(markdown.headers['content-disposition']).toContain('answer.md');

    const docx = await request(app).get('/api/v1/answers/export')
      .query({ question: marker, format: 'docx' }).set(reviewer).buffer(true).parse(binaryParser).expect(200)
      .expect('content-type', /application\/vnd\.openxmlformats-officedocument\.wordprocessingml\.document/);
    expect(Buffer.isBuffer(docx.body)).toBe(true);
    const archive = await JSZip.loadAsync(docx.body as Buffer);
    expect(archive.file('[Content_Types].xml')).not.toBeNull();
    expect(archive.file('_rels/.rels')).not.toBeNull();
    const documentXml = await archive.file('word/document.xml')!.async('string');
    expect(documentXml).toContain(marker);
    expect(documentXml).toContain(`pkp://document/${ingested.body.documentId}`);
  });

  it('EXP-013 emits isolated topic, entity supersession, and deletion notifications with outbox links', async () => {
    const marker = uniqueToken('subscriptionTopic');
    const subscriberId = uniqueToken('user_subscription_owner_');
    const outsiderId = uniqueToken('user_subscription_outsider_');
    const subscriber = principal(subscriberId, 'employee,knowledge-curator', true);
    const outsider = principal(outsiderId, 'employee,knowledge-curator', true);

    const topicSubscription = await request(app).post('/api/v1/subscriptions').set(subscriber)
      .send({ target_type: 'topic', keyword: marker }).expect(201);
    expect(topicSubscription.body).toMatchObject({ target_type: 'topic', keyword: marker });

    const title = `${marker} lifecycle document`;
    const content = Buffer.from(`# ${title}\n\n${marker} lifecycle evidence tracks version creation and deletion propagation.`, 'utf8');
    const ingested = await request(app).post('/api/v1/documents').set(subscriber)
      .field('collection_id', 'col_product')
      .field('security_label', 'internal')
      .field('title', title)
      .attach('file', content, { filename: `${marker}.md`, contentType: 'text/markdown' })
      .expect(201);

    const documentSubscription = await request(app).post('/api/v1/subscriptions').set(subscriber)
      .send({ target_type: 'document', target_id: ingested.body.documentId }).expect(201);
    const evidence = getDb().prepare(`SELECT id, fragment_id FROM evidence
      WHERE tenant_id = ? AND document_id = ? ORDER BY created_at LIMIT 1`)
      .get('acme', ingested.body.documentId) as JsonRecord;

    const entityId = `ent_${marker}`;
    const createdAt = nowIso();
    getDb().prepare(`INSERT INTO entities
      (id, tenant_id, type, name, aliases_json, status, summary, security_label, evidence_id, created_at, updated_at)
      VALUES (?, 'acme', 'Project', ?, '[]', 'published', ?, 'internal', ?, ?, ?)`)
      .run(entityId, `${marker} entity`, `${marker} subscription entity`, evidence.id, createdAt, createdAt);
    const entitySubscription = await request(app).post('/api/v1/subscriptions').set(subscriber)
      .send({ target_type: 'entity', target_id: entityId }).expect(201);

    const predicate = `subscription.status.${marker}`;
    const firstStatement = recordStatement({
      tenantId: 'acme', subjectId: entityId, predicate, objectText: 'initial value',
      knowledgeType: 'Fact', knowledgeStatus: 'published', confidence: 0.9,
      evidenceIds: [evidence.id], securityLabel: 'internal',
    });
    const replacementStatement = recordStatement({
      tenantId: 'acme', subjectId: entityId, predicate, objectText: 'replacement value',
      knowledgeType: 'Fact', knowledgeStatus: 'published', confidence: 0.95,
      evidenceIds: [evidence.id], securityLabel: 'internal',
    });
    const superseded = getDb().prepare('SELECT superseded, superseded_by FROM statements WHERE id = ?')
      .get(firstStatement.statementId) as JsonRecord;
    expect(superseded).toMatchObject({ superseded: 1, superseded_by: replacementStatement.statementId });

    await request(app).delete(`/api/v1/documents/${ingested.body.documentId}`)
      .set(subscriber).expect(200);

    const listed = await request(app).get('/api/v1/notifications').set(subscriber).expect(200);
    const notifications = listed.body.notifications as JsonRecord[];
    expect(notifications.some((item) => item.subscription_id === topicSubscription.body.id
      && item.change_type === 'document.version.created'
      && item.reference_id === ingested.body.versionId)).toBe(false);
    expect(notifications.some((item) => item.subscription_id === entitySubscription.body.id
      && item.change_type === 'statement.created'
      && item.reference_id === replacementStatement.statementId)).toBe(true);
    expect(notifications.some((item) => item.subscription_id === entitySubscription.body.id
      && item.change_type === 'statement.superseded'
      && item.reference_id === replacementStatement.statementId)).toBe(true);
    expect(notifications.some((item) => item.subscription_id === documentSubscription.body.id
      && item.change_type === 'document.deleted'
      && item.target_id === ingested.body.documentId)).toBe(false);
    expect(notifications.filter((item) => [topicSubscription.body.id, documentSubscription.body.id,
      entitySubscription.body.id].includes(item.subscription_id))
      .every((item) => typeof item.reference_link === 'string' && item.reference_link.startsWith('pkp://'))).toBe(true);

    const isolated = await request(app).get('/api/v1/notifications').set(outsider).expect(200);
    expect(isolated.body.notifications.some((item: JsonRecord) => item.principal_id === subscriberId)).toBe(false);
    expect(isolated.body.notifications.some((item: JsonRecord) =>
      [topicSubscription.body.id, documentSubscription.body.id, entitySubscription.body.id]
        .includes(item.subscription_id))).toBe(false);

    const notificationIds = notifications
      .filter((item) => [topicSubscription.body.id, documentSubscription.body.id, entitySubscription.body.id]
        .includes(item.subscription_id))
      .map((item) => item.id);
    const outbox = getDb().prepare(`SELECT aggregate_id, payload_json FROM outbox
      WHERE tenant_id = 'acme' AND event_type = 'subscription.notify'`)
      .all() as JsonRecord[];
    const emitted = outbox.filter((event) => notificationIds.includes(event.aggregate_id));
    expect(emitted.length).toBe(notificationIds.length);
    expect(emitted.every((event) => {
      const payload = JSON.parse(event.payload_json) as JsonRecord;
      return payload.principal_id === subscriberId
        && typeof payload.reference_id === 'string' && payload.reference_id.length > 0
        && typeof payload.reference_link === 'string' && payload.reference_link.startsWith('pkp://');
    })).toBe(true);
  });
});

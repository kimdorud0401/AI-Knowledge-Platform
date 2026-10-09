import fs from 'node:fs';
import path from 'node:path';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/server/app.js';
import { getDb } from '../src/server/db.js';
import { recordStatement } from '../src/server/knowledge.js';
import { seedIfEmpty } from '../src/server/seed.js';

const employee = {
  'x-principal-id': 'uat_employee', 'x-clearance': 'confidential',
  'x-collections': 'col_policies,col_projects,col_product', 'x-projects': 'prj_atlas,prj_portable', 'x-roles': 'employee',
};
const reviewer = {
  'x-principal-id': 'uat_reviewer', 'x-clearance': 'restricted',
  'x-collections': 'col_policies,col_projects,col_product,col_security', 'x-projects': 'prj_atlas,prj_portable,prj_nebula', 'x-roles': 'employee,knowledge-curator',
};
const admin = { ...reviewer, 'x-principal-id': 'uat_admin', 'x-roles': 'employee,knowledge-curator,knowledge-admin' };
const key = () => ({ 'idempotency-key': `uat-${crypto.randomUUID()}` });

beforeAll(async () => { await seedIfEmpty(); });

describe('MVP pilot UAT-01–08', () => {
  const app = createApp();

  it('UAT-01 answers a policy question with traceable sentence evidence and abstains safely', async () => {
    const answer = await request(app).post('/api/v1/ask').set(employee).send({ question: '개인정보 보존 기간과 파기 절차는 어떻게 되나요?' }).expect(200);
    expect(answer.body.answerStatus).toBe('supported');
    expect(answer.body.sentences.every((sentence: { evidenceIds: string[] }) => sentence.evidenceIds.length)).toBeTruthy();
    const absent = await request(app).post('/api/v1/ask').set(employee).send({ question: 'QZX-999 우주 회계 규정은 무엇인가요?' }).expect(200);
    expect(absent.body).toMatchObject({ answerStatus: 'insufficient', evidence: [] });
    expect(absent.body.gap.suggestions).toHaveLength(3);
    const comparison = await request(app).post('/api/v1/ask').set(employee).send({ question: '개인정보 보존 규정과 장애 대응 프로세스를 비교해 주세요' }).expect(200);
    expect(comparison.body.comparison?.differences).toHaveLength(2);
  });

  it('UAT-02 ingests immutable content, rejects malware and exposes the indexed evidence', async () => {
    const marker = crypto.randomUUID();
    const content = Buffer.from(`# UAT 수집 ${marker}\n\nAtlas 검수 표식 ${marker}는 원본 Evidence와 함께 보존한다.`);
    const created = await request(app).post('/api/v1/documents').set(employee).field('collection_id', 'col_product')
      .attach('file', content, { filename: `uat-${marker}.md`, contentType: 'text/markdown' }).expect(201);
    const document = await request(app).get(`/api/v1/documents/${created.body.documentId}`).set(employee).expect(200);
    expect(document.body.versions[0].content_hash).toBe(created.body.contentHash);
    expect(document.body.fragments[0].location).toContain('단락');
    const version = getDb().prepare('SELECT object_path FROM document_versions WHERE document_id = ? LIMIT 1').get(created.body.documentId) as { object_path: string };
    const failedJobId = `job_uat_${crypto.randomUUID()}`;
    const now = new Date().toISOString();
    const checkpoint = { contentHash: created.body.contentHash, objectPath: version.object_path, input: { title: `UAT 수집 ${marker}`, filename: `uat-${marker}.md`, mimeType: 'text/markdown', collectionId: 'col_product', securityLabel: 'internal', author: 'uat_employee', bulk: false } };
    getDb().prepare(`INSERT INTO jobs (id, tenant_id, job_type, status, stage, attempts, checkpoint_json, error, created_at, updated_at)
      VALUES (?, 'acme', 'ingest', 'failed', 'dead_letter', 1, ?, 'synthetic parser outage', ?, ?)`)
      .run(failedJobId, JSON.stringify(checkpoint), now, now);
    const retried = await request(app).post(`/api/v1/jobs/${failedJobId}/retry`).set(reviewer).set(key()).send({}).expect(202);
    expect(retried.body).toMatchObject({ documentId: created.body.documentId, status: 'duplicate' });
    await request(app).post('/api/v1/documents').set(employee).field('collection_id', 'col_product')
      .attach('file', Buffer.from('safe-prefix\nEICAR-STANDARD-ANTIVIRUS-TEST-FILE'), { filename: 'blocked.txt', contentType: 'text/plain' }).expect(422);
  });

  it('UAT-03 keeps restricted knowledge indistinguishable from missing knowledge', async () => {
    const denied = await request(app).get('/api/v1/entities/prj_nebula').set(employee).expect(404);
    const missing = await request(app).get('/api/v1/entities/not-present').set(employee).expect(404);
    expect(denied.body).toEqual(missing.body);
    const allowed = await request(app).get('/api/v1/entities/prj_nebula').set(reviewer).expect(200);
    expect(allowed.body.name).toBe('Project Nebula');
  });

  it('UAT-04 explores graph impact and materialized Wiki, FAQ, Project, Person and Process views', async () => {
    const graph = await request(app).get('/api/v1/graph').query({ root: 'prj_atlas', depth: 2 }).set(employee).expect(200);
    expect(graph.body.nodes.length).toBeGreaterThan(2);
    const impact = await request(app).get('/api/v1/impact/prj_atlas').set(employee).expect(200);
    expect(impact.body.impacted.length).toBeGreaterThan(0);
    const directed = await request(app).get('/api/v1/graph').query({ root: 'prj_atlas', depth: 1, direction: 'out', as_of: '2026-07-19T00:00:00Z' }).set(employee).expect(200);
    expect(directed.body.edges.every((edge: { source: string }) => edge.source === 'prj_atlas')).toBe(true);
    const pages = await request(app).get('/api/v1/pages').set(employee).expect(200);
    expect(new Set(pages.body.pages.map((page: { page_type: string }) => page.page_type))).toEqual(new Set(['wiki', 'faq']));
    for (const type of ['Project', 'Person', 'Process']) {
      const entities = await request(app).get('/api/v1/entities').query({ type }).set(employee).expect(200);
      expect(entities.body.total).toBeGreaterThan(0);
    }
  });

  it('UAT-05 preserves contradictory claims and reports ontology constraint violations', async () => {
    const evidence = getDb().prepare("SELECT evidence_id AS id FROM entities WHERE tenant_id='acme' AND id='rule_privacy'").get() as { id: string };
    const predicate = `uat.conflict.${crypto.randomUUID()}`;
    recordStatement({ tenantId: 'acme', subjectId: 'rule_privacy', predicate, objectText: '보존 기간은 3년이다.', knowledgeType: 'Claim', knowledgeStatus: 'approved', confidence: .9, evidenceIds: [evidence.id], securityLabel: 'internal' });
    const second = recordStatement({ tenantId: 'acme', subjectId: 'rule_privacy', predicate, objectText: '보존 기간은 4년이다.', knowledgeType: 'Claim', knowledgeStatus: 'candidate', confidence: .6, evidenceIds: [evidence.id], securityLabel: 'internal' });
    expect(second.conflictId).toMatch(/^cnf_/);
    const resolution = await request(app).get('/api/v1/entities/resolve').query({ q: '아틀라스' }).set(employee).expect(200);
    expect(resolution.body.candidates[0]).toMatchObject({ id: 'prj_atlas', decision: 'auto-link' });
    const conflicts = await request(app).get('/api/v1/conflicts').set(employee).expect(200);
    expect(conflicts.body.conflicts.find((item: { id: string }) => item.id === second.conflictId).statements).toHaveLength(2);
    const validation = await request(app).post('/mcp').set(employee).send({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'ontology.validate', arguments: { payload: { relation: { source_id: 'prj_atlas', target_id: 'prj_atlas', type: 'DEPENDS_ON' } } } } }).expect(200);
    expect(validation.body.result.structuredContent.data.valid).toBe(false);
  });

  it('UAT-06 maintains scoped multi-turn session context and a schema-valid Context Pack', async () => {
    const sessionPrincipalId = `uat_session_${crypto.randomUUID()}`;
    const scoped = { ...employee, 'x-principal-id': sessionPrincipalId };
    const session = await request(app).post('/api/v1/sessions').set(scoped).set(key())
      .send({ objective: 'Atlas 위험 검토', profile: 'knowledge-reader' }).expect(201);
    await request(app).post('/api/v1/ask').set(scoped).send({ session_id: session.body.session_id, question: 'Atlas 프로젝트의 주요 위험은 무엇인가요?' }).expect(200);
    const followup = await request(app).post('/api/v1/ask').set(scoped).send({ session_id: session.body.session_id, question: '그 대응은?' }).expect(200);
    expect(followup.body.resolved_query).toContain('후속 질문');
    const pack = await request(app).post('/api/v1/context-packs').set(scoped).set(key())
      .send({ session_id: session.body.session_id, objective: '위험 대응 인계', query: 'Atlas 위험 대응', token_budget: 1200 }).expect(201);
    expect(pack.body).toMatchObject({ schema_version: '1.1.0', session_id: session.body.session_id });
    const now = new Date().toISOString();
    for (let index = 0; index < 4; index += 1) getDb().prepare(`INSERT INTO tool_calls
      (id, tenant_id, session_id, principal_id, tool_name, status, arguments_hash, policy_decision, created_at, updated_at)
      VALUES (?, 'acme', ?, ?, 'knowledge.search', 'running', ?, 'allow', ?, ?)`)
      .run(`inv_uat_limit_${crypto.randomUUID()}`, session.body.session_id, sessionPrincipalId, crypto.randomUUID(), now, now);
    const limited = await request(app).post('/mcp').set(scoped).send({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'agent.get_capabilities', arguments: { session_id: session.body.session_id } } }).expect(200);
    expect(limited.body.error.data.code).toBe('CONCURRENT_TOOL_LIMIT_EXCEEDED');
    getDb().prepare("UPDATE tool_calls SET status = 'succeeded' WHERE session_id = ? AND principal_id = ? AND status = 'running'").run(session.body.session_id, sessionPrincipalId);
  });

  it('UAT-07 negotiates MCP and exposes governed collection, model, tool and Agent registries', async () => {
    const init = await request(app).post('/mcp').set(employee).send({ jsonrpc: '2.0', id: 7, method: 'initialize', params: {} }).expect(200);
    expect(init.body.result.protocolVersion).toBe('2025-11-25');
    const [collections, models, agents, tools] = await Promise.all([
      request(app).get('/api/v1/collections').set(admin), request(app).get('/api/v1/models').set(admin),
      request(app).get('/api/v1/agents').set(admin), request(app).get('/api/v1/tools').set(admin),
    ]);
    expect(collections.body.collections.every((item: { processing_policy: unknown }) => item.processing_policy)).toBe(true);
    expect(new Set(models.body.models.map((model: { kind: string }) => model.kind))).toEqual(new Set(['embedding', 'llm', 'reranker']));
    expect(agents.body.agents[0]).toMatchObject({ agent_type: 'mcp-client', profile: 'knowledge-reader' });
    expect(tools.body.total).toBe(91); // Includes Workflow core tools and role-policy discovery.
    expect(tools.body.tools.map((tool: { name: string }) => tool.name)).toEqual(expect.arrayContaining([
      'knowledge.propose_change', 'knowledge.get_change', 'knowledge.get_change_target', 'knowledge.get_grounding_rules', 'knowledge.preview_bundled_update', 'document.get_source',
      'agent.list_executors', 'agent.delegate',
      'workflow.create', 'workflow.update', 'workflow.start', 'workflow.resume', 'workflow.cancel',
      'workflow.list', 'workflow.list_tools', 'workflow.list_role_policies', 'workflow.list_runs', 'workflow.list_versions', 'workflow.readiness', 'workflow.send_event',
    ]));
  });

  it('UAT-08 creates a restorable SQLite+Object backup and produces operational KPI telemetry', async () => {
    const backup = await request(app).post('/api/v1/backups').set(admin).set(key()).send({}).expect(201);
    expect(backup.body.verified).toBe(true);
    const manifest = JSON.parse(fs.readFileSync(backup.body.manifestFile, 'utf8')) as { objects: Array<{ path: string }> };
    expect(manifest.objects.length).toBeGreaterThan(0);
    const backupDir = path.dirname(backup.body.manifestFile);
    expect(manifest.objects.every((entry) => fs.existsSync(path.join(backupDir, 'objects', ...entry.path.split('/'))))).toBe(true);
    const telemetry = await request(app).get('/api/v1/telemetry').set(admin).expect(200);
    expect(telemetry.body.north_star).toMatchObject({ numerator_event: expect.any(String), denominator_event: expect.any(String), source: expect.any(String) });
    expect(telemetry.body.time_to_evidence).toMatchObject({ status: 'measured', p95_ms: expect.any(Number) });
    const otlp = await request(app).get('/api/v1/telemetry/export').set(admin).expect(200);
    expect(otlp.body).toMatchObject({ resourceSpans: expect.any(Array), resourceMetrics: expect.any(Array), resourceLogs: expect.any(Array) });
  });
});

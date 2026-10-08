import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createApp } from './app.js';
import { adapterRegistry } from './adapters.js';
import { AuthorizationService } from './authz.js';
import { getDb } from './db.js';
import { factVerifier, verifyProposedClaims } from './fact-verifier.js';
import { id } from './id.js';
import { ingestDocument } from './ingest.js';
import { answerQuestion } from './search.js';
import { getSourceProvenance, reviewSourceProvenance } from './source-provenance.js';
import { taskReportMarkdown } from '../shared/task-report.js';
import type { Principal } from '../shared/types.js';

const app = createApp();
function user() {
  const principal: Principal = { tenantId: 'acme', principalId: id('task_user'), roles: ['employee','knowledge-curator'], displayName: '작업 사용자',
    collectionIds: ['col_product','col_policies'], projectIds: ['prj_atlas','prj_portable'], clearance: 'confidential', locale: 'ko-KR' };
  const headers = { 'x-principal-id': principal.principalId, 'x-roles': principal.roles.join(','), 'x-clearance': principal.clearance,
    'x-collections': principal.collectionIds.join(','), 'x-projects': principal.projectIds.join(',') };
  return { principal, scope: AuthorizationService.resolveScope(principal), headers };
}
async function terminal(headers: Record<string, string>, taskId: string) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const row = (await request(app).get(`/api/v1/tasks/${taskId}`).set(headers).expect(200)).body;
    if (['succeeded','failed','cancelled'].includes(row.status)) return row;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('Task did not finish');
}
const submit = (headers: Record<string, string>, body: Record<string, unknown>) => request(app).post('/api/v1/tasks').set(headers).send({ request_key: id('request'), ...body });

describe('durable task runtime and REST contracts', () => {
  it('executes an actual research request once, shares its MCP status, and exports exactly the displayed report', async () => {
    const owner = user(); const input = { tool: 'knowledge.ask', args: { question: '개인정보 보존 기간과 파기 절차는 어떻게 되나요?' }, request_key: id('request') };
    const first = await submit(owner.headers, input).expect(202);
    const second = await submit(owner.headers, input).expect(202);
    expect(second.body.task_id).toBe(first.body.task_id);
    await submit(owner.headers, { ...input, args: { question: '다른 질문' } }).expect(409);
    expect((await terminal(owner.headers, first.body.task_id)).status).toBe('succeeded');
    const result = await request(app).get(`/api/v1/tasks/${first.body.task_id}/result`).set(owner.headers).expect(200);
    expect(result.body.report.title).toBe('근거 기반 조사'); expect(result.body.report.evidence.length).toBeGreaterThan(0);
    const exported = await request(app).get(`/api/v1/tasks/${first.body.task_id}/export`).set(owner.headers).expect(200);
    expect(exported.text).toBe(taskReportMarkdown(result.body.report));
    expect(exported.headers['content-disposition']).toContain('attachment');
    const rpc = await request(app).post('/mcp').set(owner.headers).send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'task.status', arguments: { task_id: first.body.task_id } } }).expect(200);
    expect(rpc.body.result.structuredContent.data).toMatchObject({ task_id: first.body.task_id, status: 'succeeded', attempts: 1 });
    await request(app).get(`/api/v1/tasks/${first.body.task_id}/result`).set(user().headers).expect(404);
    const listed = await request(app).get('/api/v1/tasks?limit=1').set(owner.headers).expect(200);
    expect(listed.body.tasks.map((task: { task_id: string }) => task.task_id)).toEqual([first.body.task_id]);
  });

  it('cancels a running model operation, discards its late result and preserves both attempts on retry', async () => {
    const owner = user(); let release!: () => void, entered!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const restore = adapterRegistry.override('model', 'task-cancellation', { answer: async (query, scope) => {
      const answer = answerQuestion(query, scope); entered(); await blocked; return answer;
    } });
    let taskId = '';
    try {
      taskId = (await submit(owner.headers, { tool: 'knowledge.ask', args: { question: 'Atlas 검색 위험' } }).expect(202)).body.task_id;
      await started;
      await request(app).post(`/api/v1/tasks/${taskId}/cancel`).set(owner.headers).send({}).expect(200);
      release(); await new Promise((resolve) => setTimeout(resolve, 25));
      const result = await request(app).get(`/api/v1/tasks/${taskId}/result`).set(owner.headers).expect(200);
      expect(result.body).toMatchObject({ status: 'cancelled', result: { code: 'TASK_CANCELLED' } });
      expect(result.body.result).not.toHaveProperty('data');
    } finally { release(); restore(); }
    const retried = await request(app).post(`/api/v1/tasks/${taskId}/retry`).set(owner.headers).send({ request_key: 'retry-network-safe-01' }).expect(202);
    const replay = await request(app).post(`/api/v1/tasks/${taskId}/retry`).set(owner.headers).send({ request_key: 'retry-network-safe-01' }).expect(202);
    expect(retried.body).toMatchObject({ retry_of: taskId }); expect(replay.body.task_id).toBe(retried.body.task_id);
    expect((await terminal(owner.headers, retried.body.task_id)).status).toBe('succeeded');
    expect(getDb().prepare('SELECT status FROM tasks WHERE id=?').get(taskId)?.status).toBe('cancelled');
  });

  it('prevents a cancelled verification task from automatically publishing and records the linked task', async () => {
    const owner = user(), marker = id('instrument');
    const source = await ingestDocument({ tenantId: 'acme', principalId: owner.principal.principalId, collectionId: 'col_product', title: marker,
      filename: 'check.md', mimeType: 'text/markdown', actingPrincipal: owner.principal, buffer: Buffer.from(`# ${marker}\n\n${marker} 장비의 검사 주기는 17일이다.`) });
    reviewSourceProvenance(owner.principal, owner.scope, source.documentId, { revision: getSourceProvenance(owner.scope, source.documentId)!.revision,
      reason: '작성 기관의 원문을 직접 확인했습니다.', trust_level: 'verified', source_class: 'primary', content_origin: 'human' });
    const evidence = getDb().prepare('SELECT e.id,f.content FROM evidence e JOIN fragments f ON f.id=e.fragment_id WHERE e.document_id=?').get(source.documentId)!;
    let release!: () => void, entered!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; }); const started = new Promise<void>((resolve) => { entered = resolve; });
    const mock = vi.spyOn(factVerifier, 'verify').mockImplementationOnce(async (scope, claims, asOf) => {
      const result = verifyProposedClaims(scope, claims, asOf); expect(result.passed).toBe(true); entered(); await blocked; return result;
    });
    try {
      const proposed = { target_type: 'wiki', request_key: id('proposal'), claims: [{ id: 'interval', text: `${marker} 장비의 검사 주기는 17일이다.`, evidence: [{ evidence_id: evidence.id, document_version: 1, content_hash: source.contentHash, quote: evidence.content }] }] };
      const task = (await submit(owner.headers, { tool: 'knowledge.propose_change', args: proposed }).expect(202)).body;
      await started;
      await request(app).post(`/api/v1/tasks/${task.task_id}/cancel`).set(owner.headers).send({}).expect(200);
      release(); await new Promise((resolve) => setTimeout(resolve, 30));
      const change = getDb().prepare('SELECT * FROM knowledge_changes WHERE requested_by=? AND request_key=?').get(owner.principal.principalId, proposed.request_key)!;
      expect(change).toMatchObject({ status: 'held', task_id: task.task_id, target_id: null });
      expect(JSON.parse(String(change.verification_json)).hold_reasons).toContain('TASK_CANCELLED');
    } finally { release(); mock.mockRestore(); }
  });

  it('checks current evidence permissions when retrieving a stored task result', async () => {
    const owner = user(), marker = id('acl_task');
    const source = await ingestDocument({ tenantId: 'acme', principalId: owner.principal.principalId, collectionId: 'col_product', title: marker,
      filename: 'acl.md', mimeType: 'text/markdown', buffer: Buffer.from(`# ${marker}\n\n고유 검색 표식 ${marker}는 이 문서에서 확인한다.`), actingPrincipal: owner.principal });
    const task = (await submit(owner.headers, { tool: 'knowledge.search', args: { query: marker, max_results: 5 } }).expect(202)).body;
    await terminal(owner.headers, task.task_id);
    await request(app).get(`/api/v1/tasks/${task.task_id}/result`).set(owner.headers).expect(200);
    getDb().prepare("UPDATE documents SET security_label='restricted' WHERE id=?").run(source.documentId);
    await request(app).get(`/api/v1/tasks/${task.task_id}/result`).set(owner.headers).expect(403);
    await request(app).get(`/api/v1/tasks/${task.task_id}/export`).set(owner.headers).expect(403);
  });

  it('resumes a persisted read after a real process restart and holds an uncertain mutation', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paikp-task-restart-'));
    const env = { ...process.env, PAIKP_DATA_DIR: dir, NODE_ENV: 'test', PAIKP_AUTH_MODE: 'demo', PAIKP_MODEL_ADAPTER: 'builtin', PAIKP_CODEX_ENABLED: 'false', PAIKP_OFFLINE: 'true', PAIKP_SEED_DEMO: 'true' };
    const setup = `
      const { seedIfEmpty } = await import('./src/server/seed.ts'); await seedIfEmpty();
      const { getDb, closeDb } = await import('./src/server/db.ts');
      const { AuthorizationService } = await import('./src/server/authz.ts');
      const { createTask } = await import('./src/server/task-runtime.ts');
      const p = { tenantId:'acme', principalId:'restart-user', displayName:'Restart', roles:['employee','knowledge-curator'], collectionIds:['col_product'], projectIds:['prj_atlas','prj_portable'], clearance:'confidential', locale:'ko-KR' };
      const s = AuthorizationService.resolveScope(p);
      const read = createTask(p,s,{tool:'knowledge.search',args:{query:'Atlas'},sessionId:null,requestKey:'recover-read',replayPolicy:'read'});
      const mutation = createTask(p,s,{tool:'wiki.generate_draft',args:{title:'Do not repeat'},sessionId:null,requestKey:'recover-mutation',replayPolicy:'manual'});
      getDb().prepare("UPDATE tasks SET status='running',attempts=1 WHERE id IN (?,?)").run(read.task_id,mutation.task_id);
      closeDb(); console.log(JSON.stringify({read:read.task_id,mutation:mutation.task_id})); process.exit(0);`;
    const ids = JSON.parse(execFileSync(process.execPath, ['--import','tsx','--input-type=module','-e',setup], { env, encoding: 'utf8' }));
    const resume = `
      await import('./src/server/app.ts');
      const { recoverInterruptedWork } = await import('./src/server/recovery.ts'); recoverInterruptedWork();
      const { recoverTaskQueue } = await import('./src/server/task-runtime.ts'); recoverTaskQueue();
      const { getDb, closeDb } = await import('./src/server/db.ts');
      for (let i=0;i<100;i++) { const row=getDb().prepare("SELECT count(*) AS n FROM tasks WHERE status IN ('queued','running')").get(); if (!row.n) break; await new Promise(r=>setTimeout(r,20)); }
      const rows=getDb().prepare('SELECT id,status,attempts,result_json FROM tasks ORDER BY id').all();
      closeDb(); console.log(JSON.stringify(rows)); process.exit(0);`;
    const rows = JSON.parse(execFileSync(process.execPath, ['--import','tsx','--input-type=module','-e',resume], { env, encoding: 'utf8' })) as any[];
    expect(rows.find((row) => row.id === ids.read)).toMatchObject({ status: 'succeeded', attempts: 2 });
    expect(rows.find((row) => row.id === ids.mutation)).toMatchObject({ status: 'failed', attempts: 1, result_json: expect.stringContaining('PROCESS_INTERRUPTED') });
  });
});

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createApp } from './app.js';
import { createAgentConnection } from './agent-auth.js';
import { recoverDelegations } from './agent-delegation.js';
import { AuthorizationService } from './authz.js';
import { config } from './config.js';
import { getDb } from './db.js';
import { id, nowIso } from './id.js';
import { ingestDocument } from './ingest.js';
import { createLocalSession } from './local-auth.js';
import { getSourceProvenance, reviewSourceProvenance } from './source-provenance.js';
import { recoverTaskQueue } from './task-runtime.js';
import type { Principal } from '../shared/types.js';

const app = createApp(), origin = 'https://delegation.example';
const previous = { authMode: config.authMode, publicOrigin: config.publicOrigin };
beforeAll(() => Object.assign(config, { authMode: 'local', publicOrigin: origin }));
afterAll(() => Object.assign(config, previous));
function account() {
  const userId = id('delegator');
  const principal: Principal = { tenantId: 'acme', principalId: userId, displayName: '작업 요청자', locale: 'ko-KR',
    roles: ['employee','knowledge-curator'], collectionIds: [id('delegate_collection')], projectIds: [], clearance: 'internal' };
  getDb().prepare(`INSERT INTO local_users (id,tenant_id,username,email,display_name,password_hash,roles_json,collection_ids_json,project_ids_json,
    clearance,status,created_at,updated_at) VALUES (?,'acme',?,?,'작업 요청자','test-only',?,?,'[]','internal','active',?,?)`)
    .run(userId,userId,`${userId}@example.test`,JSON.stringify(principal.roles),JSON.stringify(principal.collectionIds),nowIso(),nowIso());
  const scope = AuthorizationService.resolveScope(principal);
  return { principal, scope, cookie: `paikp_session=${createLocalSession(userId).token}` };
}
async function fixture(modes = ['analysis'], shared = account()) {
  const credentials = createAgentConnection(shared.principal, { name: '원격 작업기', scopes: ['knowledge:read','tasks:execute','knowledge:propose'] });
  const registered = await request(app).post('/api/v1/agent-executors').set('Origin', origin).set('Cookie', shared.cookie)
    .send({ connection_id: credentials.connection_id, profile: 'research', modes }).expect(201);
  return { ...shared, credentials, executor: registered.body, auth: `Bearer ${credentials.access_token}` };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
const submit = (f: Fixture, extra: Record<string, unknown> = {}, auth?: string) => {
  const req = request(app).post('/api/v1/agent-delegations');
  if (auth) req.set('Authorization', auth); else req.set('Origin', origin).set('Cookie', f.cookie);
  return req.send({ target_profile: 'research', executor_id: f.executor.id, executor_revision: f.executor.revision,
    objective: '원문 근거를 정리해서 결과물을 작성한다.', mode: 'analysis', request_key: id('delegate_request'), ...extra });
};
const worker = (f: Fixture, action: string, body: Record<string, unknown>) => request(app).post(`/api/v1/agent-executors/${f.executor.id}/${action}`).set('Authorization', f.auth).send(body);
async function started(f: Fixture, extra: Record<string, unknown> = {}) {
  const response = await submit(f, extra).expect(202), taskId = response.body.data.task_id as string, key = crypto.randomUUID();
  const claimed = await worker(f, 'claim', { claim_key: key }).expect(200);
  expect(claimed.body.task.task_id).toBe(taskId);
  return { taskId, key, claim: claimed.body.task };
}
const completion = (taskId: string, key: string, extra: Record<string, unknown> = {}) => ({ task_id: taskId, claim_key: key,
  result: { outcome: 'succeeded', summary: '외부 Agent에서 요청한 조사를 완료했습니다.', artifacts: [{ name: '조사 기록', media_type: 'text/markdown', content: '조사한 내용을 정리했습니다.' }], ...extra } });

describe('remote executor delegation', () => {
  it('runs the standalone worker against a real HTTP server and preserves a receipt without rerunning the adapter after a restart', async () => {
    const f = await fixture(), server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const address = server.address() as { port: number }, serverUrl = `http://127.0.0.1:${address.port}`;
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'paikp-remote-worker-'));
    const journal = path.join(directory, 'state.json'), filename = path.join(directory, 'worker.json');
    const execute = promisify(execFile);
    try {
      await fs.writeFile(path.join(directory, 'credentials.json'), JSON.stringify(f.credentials));
      await fs.writeFile(path.join(directory, 'adapter.mjs'), `import fs from 'node:fs'; let input=''; process.stdin.on('data', data=>input+=data); process.stdin.on('end',()=>{const task=JSON.parse(input); fs.appendFileSync('executions.txt',task.task_id+'\\n'); process.stdout.write(JSON.stringify({outcome:'succeeded',summary:'Real adapter completed',artifacts:[{name:'worker output',media_type:'text/plain',content:task.inputs.topic}]}));});`);
      await fs.writeFile(filename, JSON.stringify({ server_url: serverUrl, executor_id: f.executor.id, credentials_file: 'credentials.json', state_file: 'state.json', command: [process.execPath, path.join(directory,'adapter.mjs')] }));
      const input = { topic: '실제 프로세스가 받은 작업 입력', command: ['untrusted-command-must-not-run'] };
      const task = (await submit(f, { inputs: input }).expect(202)).body.data;
      // The bridge exercises real credential rotation before its first claim.
      await fs.writeFile(path.join(directory, 'credentials.json'), JSON.stringify({ ...f.credentials, access_expires_at: '2000-01-01' }));
      const command = [path.resolve('scripts/remote-agent-worker.mjs'), '--config', filename, '--once'];
      const first = await execute(process.execPath, command, { windowsHide: true });
      expect(JSON.parse(first.stdout)).toMatchObject({ status:'succeeded',task_id:task.task_id });
      expect((await fs.readFile(path.join(directory,'executions.txt'),'utf8')).trim()).toBe(task.task_id);
      const result = await request(app).get(`/api/v1/tasks/${task.task_id}/result`).set('Cookie',f.cookie).expect(200);
      expect(result.body.report.sections[0].text).toBe(input.topic);
      const receipt = JSON.parse(await fs.readFile(`${journal}.last-result`,'utf8'));
      await fs.writeFile(journal,JSON.stringify({ server_url:serverUrl,executor_id:f.executor.id,phase:'completed',claim_key:receipt.claim_key,task:{task_id:task.task_id},result:receipt.result }));
      expect(JSON.parse((await execute(process.execPath, command, { windowsHide:true })).stdout).status).toBe('succeeded');
      expect((await fs.readFile(path.join(directory,'executions.txt'),'utf8')).trim().split('\n')).toEqual([task.task_id]);
      const credentials = JSON.parse(await fs.readFile(path.join(directory,'credentials.json'),'utf8'));
      const live = { ...f,auth:`Bearer ${credentials.access_token}` }, interrupted = await started(live);
      await fs.writeFile(journal,JSON.stringify({server_url:serverUrl,executor_id:f.executor.id,phase:'executing',claim_key:interrupted.key,task:interrupted.claim}));
      expect(JSON.parse((await execute(process.execPath, command, {windowsHide:true})).stdout).status).toBe('failed');
      expect((await fs.readFile(path.join(directory,'executions.txt'),'utf8')).trim().split('\n')).toEqual([task.task_id]);
      const stopped = await request(app).get(`/api/v1/tasks/${interrupted.taskId}/result`).set('Cookie',f.cookie).expect(200);
      expect(stopped.body.result.summary).toContain('process was interrupted');
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      // Remove only the fresh, resolved test directory owned by this fixture.
      const target = path.resolve(directory), root = path.resolve(os.tmpdir()) + path.sep;
      if (!target.startsWith(root) || !path.basename(target).startsWith('paikp-remote-worker-')) throw new Error('Unsafe test cleanup path');
      await fs.rm(target, {recursive:true,force:true});
    }
  });
  it('registers only an owned execution connection through a human same-origin session', async () => {
    const f = await fixture(), other = account();
    await request(app).post('/api/v1/agent-executors').set('Cookie', f.cookie).send({}).expect(403);
    await request(app).post('/api/v1/agent-executors').set('Authorization', f.auth).send({}).expect(403);
    await request(app).post('/api/v1/agent-executors').set('Origin', origin).set('Cookie', other.cookie)
      .send({ connection_id: f.credentials.connection_id, profile: 'stolen' }).expect(403);
    const readonly = createAgentConnection(f.principal, { name: '읽기 전용', scopes: ['knowledge:read'] });
    await request(app).post('/api/v1/agent-executors').set('Origin', origin).set('Cookie', f.cookie)
      .send({ connection_id: readonly.connection_id, profile: 'readonly' }).expect(403);
    const list = await request(app).get('/api/v1/agent-executors').set('Cookie', f.cookie).expect(200);
    expect(list.body.executors).toEqual([expect.objectContaining({ id: f.executor.id, state: 'offline', modes: ['analysis'] })]);
    expect((await request(app).get('/api/v1/agent-executors').set('Cookie', other.cookie).expect(200)).body.executors).toEqual([]);
    await request(app).post(`/api/v1/agent-executors/${f.executor.id}/claim`).set('Cookie', f.cookie).send({ claim_key: crypto.randomUUID() }).expect(403);
  });
  it('completes a persisted job, rotates worker credentials, and exports the actual artifact with an honest provenance label', async () => {
    let f = await fixture();
    const s = await started(f, { inputs: { topic: '개인 연구' }, expected_outputs: ['검토 보고서'] });
    expect(s.claim).toMatchObject({ mode: 'analysis', inputs: { topic: '개인 연구' }, expected_outputs: ['검토 보고서'] });
    const rotated = await request(app).post('/auth/agent/token').send({ grant_type: 'refresh_token', refresh_token: f.credentials.refresh_token }).expect(200);
    f = { ...f, auth: `Bearer ${rotated.body.access_token}` };
    await worker(f, 'heartbeat', { task_id: s.taskId, claim_key: s.key, progress: 50 }).expect(200);
    expect((await request(app).get(`/api/v1/tasks/${s.taskId}`).set('Cookie', f.cookie).expect(200)).body).toMatchObject({ status: 'running', progress: 50, attempts: 1 });
    await worker(f, 'complete', completion(s.taskId, s.key)).expect(200);
    const result = await request(app).get(`/api/v1/tasks/${s.taskId}/result`).set('Cookie', f.cookie).expect(200);
    expect(result.body.result.data).toMatchObject({ kind: 'remote_agent_result', verification: 'agent_reported' });
    expect(result.body.report).toMatchObject({ title: '원격 Agent 작업 결과', sections: [{ heading: '조사 기록', text: '조사한 내용을 정리했습니다.' }] });
    const exported = await request(app).get(`/api/v1/tasks/${s.taskId}/export`).set('Cookie', f.cookie).expect(200);
    expect(exported.text).toContain('조사한 내용을 정리했습니다.'); expect(exported.text).toContain('별도의 근거 검증');
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM knowledge_changes WHERE requested_by=?').get(`agent:${f.credentials.connection_id}`)?.n).toBe(0);
  });
  it('deduplicates submission, lost claim responses and completion while rejecting changed results or payloads', async () => {
    const f = await fixture(), requestKey = id('deduplicate');
    const first = (await submit(f, { request_key: requestKey }).expect(202)).body.data;
    expect((await submit(f, { request_key: requestKey }).expect(202)).body.data.task_id).toBe(first.task_id);
    await submit(f, { request_key: requestKey, objective: '다른 작업' }).expect(409);
    const key = crypto.randomUUID();
    await worker(f, 'claim', { claim_key: key }).expect(200);
    expect((await worker(f, 'claim', { claim_key: key }).expect(200)).body.task.task_id).toBe(first.task_id);
    await worker(f, 'claim', { claim_key: crypto.randomUUID() }).expect(409);
    const body = completion(first.task_id, key);
    await worker(f, 'complete', body).expect(200); await worker(f, 'complete', body).expect(200);
    await worker(f, 'complete', completion(first.task_id, key, { summary: '다른 내용' })).expect(409);
    await submit(f).expect(202);
    expect((await worker(f, 'claim', { claim_key: key }).expect(200)).body.task).toEqual({ task_id: first.task_id, status: 'succeeded', accepted_result: true });
    expect(getDb().prepare("SELECT COUNT(*) AS n FROM audit_log WHERE resource_id=? AND action='agent.delegation.complete'").get(first.task_id)?.n).toBe(1);
    expect(JSON.stringify(getDb().prepare('SELECT * FROM agent_delegations WHERE task_id=?').get(first.task_id))).not.toContain(key);
  });
  it('keeps a live claim across server recovery and never redispatches an expired lease', async () => {
    const f = await fixture(), s = await started(f);
    recoverTaskQueue(); recoverDelegations();
    expect((await worker(f, 'claim', { claim_key: s.key }).expect(200)).body.task.status).toBe('running');
    expect(getDb().prepare('SELECT attempts FROM tasks WHERE id=?').get(s.taskId)?.attempts).toBe(1);
    getDb().prepare("UPDATE agent_delegations SET lease_expires_at='2000-01-01' WHERE task_id=?").run(s.taskId);
    recoverDelegations();
    expect((await worker(f, 'claim', { claim_key: crypto.randomUUID() }).expect(200)).body.task).toBeNull();
    await worker(f, 'complete', completion(s.taskId, s.key)).expect(409);
    const result = await request(app).get(`/api/v1/tasks/${s.taskId}/result`).set('Cookie', f.cookie).expect(200);
    expect(result.body.result.code).toBe('DELEGATION_LEASE_EXPIRED');
    await request(app).post(`/api/v1/tasks/${s.taskId}/retry`).set('Cookie', f.cookie).send({}).expect(409);
  });
  it('cancels a running delegation and rejects its late completion and heartbeat', async () => {
    const f = await fixture(), s = await started(f);
    expect((await request(app).post(`/api/v1/tasks/${s.taskId}/cancel`).set('Cookie', f.cookie).send({}).expect(200)).body.status).toBe('cancelled');
    await worker(f, 'complete', completion(s.taskId, s.key)).expect(409);
    await worker(f, 'heartbeat', { task_id: s.taskId, claim_key: s.key }).expect(409);
    const result = await request(app).get(`/api/v1/tasks/${s.taskId}/result`).set('Cookie', f.cookie).expect(200);
    expect(result.body.result.detail).toContain('이미 실행한 외부 변경');
  });
  it('does not let another connection claim or forge a worker result', async () => {
    const f = await fixture(), second = await fixture(['analysis'], f), stranger = await fixture();
    const s = await started(f);
    await request(app).post(`/api/v1/agent-executors/${f.executor.id}/complete`).set('Authorization', second.auth).send(completion(s.taskId,s.key)).expect(404);
    await request(app).post(`/api/v1/agent-executors/${f.executor.id}/claim`).set('Authorization', stranger.auth).send({ claim_key: crypto.randomUUID() }).expect(404);
    await worker(f, 'complete', completion(s.taskId, crypto.randomUUID())).expect(403);
    await submit(f, { inputs: { document_ids:['unreadable-document'] } }).expect(403);
  });
  it('stops delegation after owner grants change, connection revocation or executor disable', async () => {
    for (const change of ['owner','revoke','disable']) {
      const f = await fixture(), s = await started(f);
      if (change === 'owner') getDb().prepare("UPDATE local_users SET roles_json='[\"employee\"]' WHERE id=?").run(f.principal.principalId);
      else if (change === 'revoke') await request(app).delete(`/api/v1/agent-connections/${f.credentials.connection_id}`).set('Origin',origin).set('Cookie',f.cookie).expect(204);
      else await request(app).patch(`/api/v1/agent-executors/${f.executor.id}`).set('Origin',origin).set('Cookie',f.cookie).send({ enabled: false, revision: f.executor.revision }).expect(200);
      recoverDelegations();
      expect(getDb().prepare('SELECT status FROM tasks WHERE id=?').get(s.taskId)?.status).toBe('failed');
      expect((await worker(f, 'complete', completion(s.taskId,s.key))).status).toBeGreaterThanOrEqual(400);
    }
  });
  it('rejects external actions on analysis executors and requires approval bound to the exact executor for an external executor', async () => {
    const f = await fixture(); await submit(f, { mode: 'external_action' }).expect(403);
    const external = await fixture(['analysis','external_action']);
    const input = { mode: 'external_action', objective: '지정된 외부 업무 처리', request_key: id('external') };
    const approval = await submit(external, input, external.auth).expect(200);
    expect(approval.body.status).toBe('approval_required');
    expect(getDb().prepare("SELECT 1 FROM tasks WHERE tenant_id='acme' AND request_key=?").get(input.request_key)).toBeUndefined();
    const approved = await request(app).post(`/api/v1/approvals/${approval.body.data.approval_id}/decision`).set('Cookie', external.cookie)
      .send({ decision: 'approved', reason: '외부 작업 대상과 실행 내용을 확인했습니다.' });
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    const queued = await submit(external, { ...input, approval_id: approval.body.data.approval_id }, external.auth).expect(202);
    expect(queued.body.data.mode).toBe('external_action');
    const repeated = await submit(external, { ...input, approval_id: approval.body.data.approval_id }, external.auth).expect(202);
    expect(repeated.body.data.task_id).toBe(queued.body.data.task_id);
    await submit(external, { ...input, objective:'승인되지 않은 다른 작업',approval_id:approval.body.data.approval_id }, external.auth).expect(409);
    const claimed = await worker(external, 'claim', { claim_key: crypto.randomUUID() }).expect(200);
    expect(claimed.body.task.mode).toBe('external_action');
  });
  it('does not broaden a narrower requesting Agent to the worker collection or reuse an obsolete executor revision', async () => {
    const f = await fixture();
    const narrow = createAgentConnection(f.principal, { name: '좁은 요청자', scopes: ['knowledge:read','tasks:execute'], collection_ids: [] });
    await submit(f, {}, `Bearer ${narrow.access_token}`).expect(403);
    await request(app).patch(`/api/v1/agent-executors/${f.executor.id}`).set('Origin',origin).set('Cookie',f.cookie).send({ enabled: false, revision: f.executor.revision }).expect(200);
    await request(app).patch(`/api/v1/agent-executors/${f.executor.id}`).set('Origin',origin).set('Cookie',f.cookie).send({ enabled: true, revision: f.executor.revision }).expect(409);
  });
  it('uses one MCP and REST task contract and keeps delegation out of the in-process work queue', async () => {
    const f = await fixture();
    const rpc = await request(app).post('/mcp').set('Authorization',f.auth).send({ jsonrpc:'2.0',id:'delegate',method:'tools/call',params:{ name:'agent.delegate',arguments:{
      target_profile:'research',executor_id:f.executor.id,mode:'analysis',objective:'MCP 요청을 원격 Agent로 실행',request_key:id('mcp_delegate') } } }).expect(200);
    expect(rpc.body.error).toBeUndefined(); const taskId = rpc.body.result.structuredContent.data.task_id;
    expect((await request(app).get(`/api/v1/tasks/${taskId}`).set('Authorization',f.auth).expect(200)).body.status).toBe('queued');
    await request(app).post('/api/v1/tasks').set('Authorization',f.auth).send({ tool:'agent.delegate',args:{},request_key:id('nested_delegate') }).expect(400);
    recoverTaskQueue(); await new Promise((resolve) => setTimeout(resolve, 150));
    expect(getDb().prepare('SELECT status,attempts FROM tasks WHERE id=?').get(taskId)).toMatchObject({ status:'queued',attempts:0 });
    const discovered = await request(app).post('/mcp').set('Authorization',f.auth).send({ jsonrpc:'2.0',id:'executors',method:'tools/call',params:{ name:'agent.list_executors',arguments:{} } }).expect(200);
    expect(discovered.body.result.structuredContent.data.executors[0].id).toBe(f.executor.id);
  });
  it('validates result references and sends proposed knowledge through the existing fact gate', async () => {
    const f = await fixture();
    const source = await ingestDocument({ tenantId:'acme',principalId:f.principal.principalId,collectionId:f.principal.collectionIds[0],title:'원격 작업 근거',
      filename:'delegate.txt',mimeType:'text/plain',buffer:Buffer.from('정기 점검 간격은 7일이다.'),securityLabel:'internal',actingPrincipal:f.principal,accessScope:f.scope });
    reviewSourceProvenance(f.principal,f.scope,source.documentId,{ revision:getSourceProvenance(f.scope,source.documentId)!.revision,
      trust_level:'verified',source_class:'primary',content_origin:'human',reason:'원문 문서와 발행 주체를 직접 확인했습니다.' });
    const evidence = getDb().prepare('SELECT e.id,f.content FROM evidence e JOIN fragments f ON f.id=e.fragment_id WHERE e.document_id=?').get(source.documentId)!;
    const s = await started(f,{ inputs:{ document_id:source.documentId } });
    await worker(f,'complete',completion(s.taskId,s.key,{ evidence_ids:['unreadable-evidence'] })).expect(403);
    const change = await request(app).post('/api/v1/knowledge-changes').set('Authorization',f.auth).send({ target_type:'wiki',request_key:id('remote_fact'),
      claims:[{ id:'interval',text:'정기 점검 간격은 7일이다.',evidence:[{ evidence_id:evidence.id,document_version:1,content_hash:source.contentHash,quote:evidence.content }] }] }).expect(201);
    expect(change.body.status).toBe('applied');
    const artifact = {name:'공백 보존',media_type:'text/plain',content:'    들여쓰기와 마지막 줄바꿈\n'};
    await worker(f,'complete',completion(s.taskId,s.key,{ evidence_ids:[evidence.id],artifacts:[artifact] })).expect(200);
    const result = await request(app).get(`/api/v1/tasks/${s.taskId}/result`).set('Cookie',f.cookie).expect(200);
    expect(result.body.report.evidence[0].quote).toContain('7일');
    expect(result.body.report.sections[0].text).toBe(artifact.content);
    getDb().prepare("UPDATE documents SET status='deleted' WHERE id=?").run(source.documentId);
    await request(app).get(`/api/v1/tasks/${s.taskId}/result`).set('Cookie',f.cookie).expect(404);
  });
});

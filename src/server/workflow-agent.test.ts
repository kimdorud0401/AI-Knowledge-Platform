import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from './app.js';
import { authenticateAgentToken, createAgentConnection, refreshAgentCredential } from './agent-auth.js';
import { decideApproval } from './approvals.js';
import { config } from './config.js';
import { closeDb, getDb } from './db.js';
import { id, nowIso } from './id.js';
import { createLocalSession, getActiveLocalAccount } from './local-auth.js';
import { registerStepExecutor } from './workflow-runtime.js';
import { recoverRemoteWorkflows } from './workflows.js';

type Row = Record<string, any>;
const app = createApp(), origin = 'https://workflow-agent.example';
const previous = { authMode:config.authMode, publicOrigin:config.publicOrigin, mcpAllowedOrigins:config.mcpAllowedOrigins };
beforeAll(()=>Object.assign(config,{authMode:'local',publicOrigin:origin,mcpAllowedOrigins:[origin]}));
afterAll(()=>Object.assign(config,previous));
function owner() {
  const userId = id('workflow_owner');
  getDb().prepare(`INSERT INTO local_users(id,tenant_id,username,email,display_name,password_hash,roles_json,collection_ids_json,project_ids_json,
    clearance,status,created_at,updated_at) VALUES (?,'acme',?,?,'소유자','test-only','["employee","knowledge-curator"]','["col_product","col_policies"]','[]','internal','active',?,?)`)
    .run(userId,userId,`${userId}@example.test`,nowIso(),nowIso());
  return { userId, cookie:`paikp_session=${createLocalSession(userId).token}`, principal:getActiveLocalAccount('acme',userId)! };
}
type Owner = ReturnType<typeof owner>;
const permissions = ['knowledge:read','tasks:execute','workflows:write','workflows:execute'];
function connection(human = owner(), scopes = permissions, collectionIds = ['col_product']) {
  return { ...human, ...createAgentConnection(human.principal,{name:'업무 Agent',scopes,collection_ids:collectionIds}) };
}
type Agent = ReturnType<typeof connection>;
const humanPost = (f:Owner,url:string)=>request(app).post(url).set('Cookie',f.cookie).set('Origin',origin);
const post = (f:Agent,url:string)=>request(app).post(url).set('Authorization',`Bearer ${f.access_token}`);
const get = (f:Agent,url:string)=>request(app).get(url).set('Authorization',`Bearer ${f.access_token}`);
const readOwner = (f:Owner,url:string)=>request(app).get(url).set('Cookie',f.cookie);
const definition = (steps:Row[]=[{id:'wait',type:'wait',until:{duration_seconds:3600}}],extra:Row={})=>({workflow_id:id('wf'),version:'1.0.0',title:'원격 업무',runtime:'durable',steps,...extra});
const remote = (extra:Row={})=>({id:'research',type:'agent',runtime:'remote',profile:'general',mode:'analysis',objective:'근거 조사',...extra});
const create = async(f:Agent,body=definition(),key=id('save'))=>(await post(f,'/api/v1/workflows').set('Idempotency-Key',key).send(body).expect(201)).body;
const start = async(f:Agent,wf:Row,key=id('run'),extra:Row={})=>(await post(f,`/api/v1/workflows/${wf.id}/execute`).send({request_key:key,...extra}).expect(201)).body;
const call = (f:Agent,name:string,args:Row={})=>post(f,'/mcp').send({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}}).expect(200);
async function mcp(f:Agent,name:string,args:Row={}) {
  const response=await call(f,name,args);
  expect(response.body.error,JSON.stringify(response.body)).toBeUndefined();
  expect(response.body.result.isError).toBe(false);
  return response.body.result.structuredContent.data;
}
async function executor(f:Agent,modes=['analysis']) {
  const worker = connection(f,['knowledge:read','tasks:execute']);
  const saved=(await humanPost(f,'/api/v1/agent-executors').send({connection_id:worker.connection_id,profile:'general',modes}).expect(201)).body;
  return {worker,executor:saved};
}
const workerPost = (f:Awaited<ReturnType<typeof executor>>,action:string,body:Row)=>post(f.worker,`/api/v1/agent-executors/${f.executor.id}/${action}`).send(body);
const count = (runId:string)=>Number(getDb().prepare('SELECT count(*) AS n FROM tasks WHERE run_id=?').get(runId)?.n);

describe('remote Agent workflow contract',()=>{
  it('requires explicit authoring and execution grants without widening existing task tokens',async()=>{
    const human=owner(), wf=(await humanPost(human,'/api/v1/workflows').send(definition()).expect(201)).body;
    for (const scopes of [['knowledge:read'],['knowledge:read','tasks:execute'],['knowledge:read','workflows:write'],['knowledge:read','workflows:execute']]) {
      const agent=connection(human,scopes), tools=(await post(agent,'/mcp').send({jsonrpc:'2.0',id:1,method:'tools/list'}).expect(200)).body.result.tools;
      expect(tools.some((tool:Row)=>tool.name==='workflow.get')).toBe(true);
      expect(tools.some((tool:Row)=>tool.name==='workflow.create')).toBe(scopes.includes('workflows:write'));
      expect(tools.some((tool:Row)=>tool.name==='workflow.start')).toBe(scopes.includes('workflows:execute'));
      await get(agent,`/api/v1/workflows/${wf.id}`).expect(200);
      if (!scopes.includes('workflows:write')) await post(agent,'/api/v1/workflows').set('Idempotency-Key',id('save')).send(definition()).expect(403);
      if (!scopes.includes('workflows:execute')) await post(agent,`/api/v1/workflows/${wf.id}/execute`).send({request_key:id('run')}).expect(403);
      else {
        const run=await start(agent,wf);
        expect((await mcp(agent,'workflow.cancel',{workflow_instance_id:run.id})).status).toBe('cancelled');
        expect(tools.find((tool:Row)=>tool.name==='workflow.start').annotations.readOnlyHint).toBe(false);
      }
    }
  });

  it('shares an owned definition with the human, records the Agent actor, and replays REST/MCP saves across version updates',async()=>{
    const f=connection(), body=definition(), key=id('save'), wf=await create(f,body,key);
    expect(wf.created_by).toBe(f.userId);
    expect((await mcp(f,'workflow.create',{definition:body,request_key:key})).revision).toBe(wf.revision);
    expect((await readOwner(f,'/api/v1/workflows').expect(200)).body.items.find((row:Row)=>row.id===wf.id).editable).toBe(true);
    const edit={workflow_id:wf.id,definition:{...body,version:'1.0.1',title:'수정된 원격 업무'},revision:wf.revision,request_key:id('edit')};
    const updated=await mcp(f,'workflow.update',edit);
    const replay=(await request(app).put(`/api/v1/workflows/${wf.id}`).set('Authorization',`Bearer ${f.access_token}`)
      .set('Idempotency-Key',edit.request_key).send({definition:edit.definition,revision:edit.revision}).expect(200)).body;
    expect(replay.revision).toBe(updated.revision);
    expect((await call(f,'workflow.update',{...edit,request_key:id('new_edit')})).body.error.data.code).toBe('WORKFLOW_REVISION_CONFLICT');
    expect((await mcp(f,'workflow.get',{workflow_id:wf.id,version:'1.0.0'})).title).toBe(body.title);
    expect((await mcp(f,'workflow.list_versions',{workflow_id:wf.id})).versions.every((row:Row)=>row.actor_id===`agent:${f.connection_id}`)).toBe(true);
    await post(f,'/api/v1/workflows').send(definition()).expect(400);
    await readOwner(owner(),`/api/v1/workflows/${wf.id}`).expect(404);
    // Identical idempotency keys belong to the initiator, not all connections of the owner.
    const other=connection(f), second=await create(other,definition(),key);
    const human=(await humanPost(f,'/api/v1/workflows').set('Idempotency-Key',key).send(definition()).expect(201)).body;
    expect(new Set([wf.id,second.id,human.id]).size).toBe(3);
  });

  it('runs real remote tasks after token rotation and a database reopen without changing the initiating authority',async()=>{
    let f=connection(); const runner=await executor(f), wf=await create(f,definition([remote(),remote({id:'next'})]));
    const key=id('run'), run=await mcp(f,'workflow.start',{workflow_id:wf.id,request_key:key,definition_revision:wf.revision});
    expect(run).toMatchObject({status:'running',owner_id:f.userId,requested_by:`agent:${f.connection_id}`,connection_id:f.connection_id});
    expect((await start(f,wf,key,{definition_revision:wf.revision})).id).toBe(run.id);
    expect(count(run.id)).toBe(1);
    const claimKey=crypto.randomUUID(), job=(await workerPost(runner,'claim',{claim_key:claimKey}).expect(200)).body.task;
    f={...f,...refreshAgentCredential(f.refresh_token)};
    closeDb(); recoverRemoteWorkflows();
    await workerPost(runner,'complete',{task_id:job.task_id,claim_key:claimKey,result:{outcome:'succeeded',summary:'확인 전 조사 결과',artifacts:[]}}).expect(200);
    recoverRemoteWorkflows();
    expect(count(run.id)).toBe(2);
    const nextKey=crypto.randomUUID(), next=(await workerPost(runner,'claim',{claim_key:nextKey}).expect(200)).body.task;
    await workerPost(runner,'complete',{task_id:next.task_id,claim_key:nextKey,result:{outcome:'succeeded',summary:'완료된 산출물',artifacts:[]}}).expect(200);
    recoverRemoteWorkflows();
    const completed=await mcp(f,'workflow.get_status',{workflow_instance_id:run.id});
    expect(completed).toMatchObject({status:'completed',verification:{policy_check:{value:{knowledge_verified:false}}}});
    expect((await mcp(f,'workflow.list_runs',{})).items.some((item:Row)=>item.id===run.id)).toBe(true);
    expect(getDb().prepare('SELECT DISTINCT principal_id FROM tasks WHERE run_id=?').all(run.id)).toEqual([{principal_id:`agent:${f.connection_id}`}]);
    const snapshots=getDb().prepare('SELECT principal_snapshot_json FROM tasks WHERE run_id=?').all(run.id)
      .map(row=>JSON.parse(String(row.principal_snapshot_json)));
    expect(JSON.stringify(snapshots)).not.toContain(f.access_token);
    expect(snapshots.every(snapshot=>snapshot.principal.agent.credentialId==='')).toBe(true);
  });

  it('keeps human input assigned to the owner and consumes an authenticated MCP event after restart',async()=>{
    const f=connection(), wf=await create(f,definition([
      {id:'input',type:'manual',assignee_role:'requester',form_schema:{type:'object',required:['topic'],properties:{topic:{type:'string'}}}},
      {id:'event',type:'wait',until:{event_type:'ready',correlation:'${steps.input.output.data.topic}',source_connection_id:f.connection_id},
        event_schema:{type:'object',required:['ok'],properties:{ok:{const:true}}}},
    ]));
    const run=await start(f,wf);
    expect(run.pending_inputs[0].assignee_id).toBe(f.userId);
    await post(f,`/api/v1/workflow-runs/${run.id}/steps/input/input`).send({request_key:id('input'),data:{topic:'research'}}).expect(403);
    await humanPost(f,`/api/v1/workflow-runs/${run.id}/steps/input/input`).send({request_key:id('input'),data:{topic:'research'}}).expect(202);
    closeDb(); recoverRemoteWorkflows();
    const args={workflow_instance_id:run.id,step_id:'event',event_type:'ready',correlation:'research',data:{ok:true},request_key:id('event')};
    const receipt=await mcp(f,'workflow.send_event',args);
    expect((await mcp(f,'workflow.send_event',args)).signal_id).toBe(receipt.signal_id);
    closeDb(); recoverRemoteWorkflows();
    expect((await get(f,`/api/v1/workflow-runs/${run.id}`).expect(200)).body.status).toBe('completed');
  });

  it('returns a lost run receipt after definition changes and resumes only the pinned version',async()=>{
    const f=connection(),wf=await create(f),args={workflow_id:wf.id,request_key:id('run'),definition_revision:wf.revision};
    const run=await mcp(f,'workflow.start',args);
    await mcp(f,'workflow.update',{workflow_id:wf.id,definition:definition([{id:'local',type:'tool',tool:'local.unavailable'}],{workflow_id:wf.id,version:'1.0.1'}),revision:wf.revision,request_key:id('edit')});
    const replay=await mcp(f,'workflow.start',args);
    expect(replay.id).toBe(run.id); expect(replay.workflow_version).toBe('1.0.0');
    expect((await mcp(f,'workflow.resume',{workflow_instance_id:run.id})).workflow_version).toBe('1.0.0');
    expect((await call(f,'workflow.start',{workflow_id:wf.id,request_key:id('new_run')})).body.error.data.code).toBe('WORKFLOW_AGENT_RUNTIME_UNSUPPORTED');
    expect((await mcp(f,'workflow.cancel',{workflow_instance_id:run.id})).status).toBe('cancelled');
  });

  it('cannot manage another connection or human run, and owner cancellation prevents a late worker result',async()=>{
    const f=connection(), other=connection(f), runner=await executor(f), wf=await create(f,definition([remote()])), key=id('run');
    const run=await start(f,wf,key), otherRun=await start(other,wf,key);
    expect(run.id).not.toBe(otherRun.id);
    for(const action of ['resume','cancel']) await post(other,`/api/v1/workflow-runs/${run.id}/${action}`).send({}).expect(403);
    const claimKey=crypto.randomUUID(), job=(await workerPost(runner,'claim',{claim_key:claimKey}).expect(200)).body.task;
    await humanPost(f,`/api/v1/workflow-runs/${run.id}/cancel`).send({}).expect(200);
    expect(getDb().prepare('SELECT status FROM tasks WHERE run_id=?').get(run.id)?.status).toBe('cancelled');
    await workerPost(runner,'complete',{task_id:job.task_id,claim_key:claimKey,result:{outcome:'succeeded',summary:'late',artifacts:[]}}).expect(409);
    const humanRun=(await humanPost(f,`/api/v1/workflows/${wf.id}/execute`).send({request_key:key}).expect(201)).body;
    await post(f,`/api/v1/workflow-runs/${humanRun.id}/resume`).send({}).expect(403);
    await post(f,`/api/v1/workflow-runs/${otherRun.id}/cancel`).send({}).expect(403);
  });

  it('stops accepted tasks on connection revocation, expiry, scope changes and owner role loss',async()=>{
    for(const change of ['revoke','expiry','scope','owner']) {
      const f=connection(), runner=await executor(f), wf=await create(f,definition([remote()])),run=await start(f,wf);
      if(change==='revoke') await request(app).delete(`/api/v1/agent-connections/${f.connection_id}`).set('Cookie',f.cookie).set('Origin',origin).expect(204);
      if(change==='expiry') getDb().prepare("UPDATE agent_connections SET expires_at='2000-01-01' WHERE id=?").run(f.connection_id);
      if(change==='scope') getDb().prepare("UPDATE agent_connections SET collection_ids_json='[]' WHERE id=?").run(f.connection_id);
      if(change==='owner') getDb().prepare("UPDATE local_users SET roles_json='[\"employee\"]' WHERE id=?").run(f.userId);
      if (change==='revoke' || change==='expiry') {
        const denied=await humanPost(f,`/api/v1/workflow-runs/${run.id}/resume`).send({}).expect(403);
        expect(denied.body.code).toBe('WORKFLOW_AUTH_CHANGED');
      }
      closeDb(); recoverRemoteWorkflows();
      expect(getDb().prepare('SELECT status FROM workflow_runs WHERE id=?').get(run.id)?.status).toBe('failed');
      expect(getDb().prepare('SELECT status FROM tasks WHERE run_id=?').get(run.id)?.status).toBe('cancelled');
      expect(count(run.id)).toBe(1);
      if(change!=='owner') expect((await workerPost(runner,'claim',{claim_key:crypto.randomUUID()}).expect(200)).body.task).toBeNull();
    }
  });

  it('holds external work for a human approval bound to the Agent and rejects Agent decisions at the domain boundary',async()=>{
    const f=connection(), runner=await executor(f,['external_action']),wf=await create(f,definition([remote({mode:'external_action',executor_id:runner.executor.id,executor_revision:runner.executor.revision})]));
    const run=await start(f,wf),approvalId=run.pending_approval.approval_id;
    expect(count(run.id)).toBe(0);
    expect(getDb().prepare('SELECT requested_by,requester_type FROM approvals WHERE id=?').get(approvalId))
      .toEqual({requested_by:`agent:${f.connection_id}`,requester_type:'agent'});
    expect(()=>decideApproval('acme',approvalId,authenticateAgentToken(f.access_token),'approved','Agent approval')).toThrow('Agents cannot');
    await post(f,`/api/v1/approvals/${approvalId}/decision`).send({decision:'approved',reason:'Agent approval'}).expect(403);
    await humanPost(f,`/api/v1/approvals/${approvalId}/decision`).send({decision:'approved',reason:'실행기와 외부 변경 입력 확인'}).expect(200);
    closeDb(); recoverRemoteWorkflows(); recoverRemoteWorkflows();
    expect(count(run.id)).toBe(1);
    expect(getDb().prepare('SELECT status FROM approvals WHERE id=?').get(approvalId)?.status).toBe('executed');
  });

  it('rejects local adapters and compensation authority and never broadens a narrow requester to a broader worker',async()=>{
    const f=connection(); let executed=0;
    const unregister=registerStepExecutor('tool:local.authority',()=>{executed++;return {};});
    try {
      for(const steps of [[{id:'local',type:'tool',tool:'local.authority'}],[{id:'wait',type:'wait',until:{duration_seconds:0},compensation:{action:'local.authority'}}]]) {
        const wf=await create(f,definition(steps));
        await post(f,`/api/v1/workflows/${wf.id}/execute`).send({request_key:id('run')}).expect(400);
        expect((await call(f,'workflow.start',{workflow_id:wf.id,request_key:id('run')})).body.error.data.code).toBe('WORKFLOW_AGENT_RUNTIME_UNSUPPORTED');
        expect((await mcp(f,'workflow.readiness',{workflow_id:wf.id})).ready).toBe(false);
      }
      expect(executed).toBe(0);
    } finally {unregister();}
    const worker=connection(f,['knowledge:read','tasks:execute'],['col_product','col_policies']);
    await humanPost(f,'/api/v1/agent-executors').send({connection_id:worker.connection_id,profile:'general',modes:['analysis']}).expect(201);
    const wf=await create(f,definition([remote()])), run=await start(f,wf);
    expect(run.status).toBe('failed'); expect(count(run.id)).toBe(0);
    const withoutTasks=connection(f,['knowledge:read','workflows:execute']);
    await post(withoutTasks,`/api/v1/workflows/${wf.id}/execute`).send({request_key:id('run')}).expect(403);
  });

  it('filters definitions and historical contents after current document scope changes',async()=>{
    const f=connection();
    const document={id:id('document')};
    getDb().prepare(`INSERT INTO documents(id,tenant_id,collection_id,title,source_type,mime_type,content_hash,created_at,updated_at)
      VALUES (?,'acme','col_policies','별도 정책 자료','upload','text/plain',?,?,?)`).run(document.id,id('hash'),nowIso(),nowIso());
    const body=definition(undefined,{description:'권한 안의 자료',inputs_schema:{type:'object'}});
    const wf=(await humanPost(f,'/api/v1/workflows').send({...body,reference:{document_id:document.id}}).expect(201)).body;
    await get(f,`/api/v1/workflows/${wf.id}`).expect(404);
    expect((await mcp(f,'workflow.list',{})).items.some((item:Row)=>item.id===wf.id)).toBe(false);
    await post(f,'/api/v1/workflows').set('Idempotency-Key',id('save')).send({...body,workflow_id:id('wf'),reference:{document_id:document.id}}).expect(404);
    const wide=connection(f,permissions,['col_product','col_policies']);
    const updated=(await request(app).put(`/api/v1/workflows/${wf.id}`).set('Cookie',f.cookie).set('Origin',origin)
      .send({definition:{...body,workflow_id:wf.id,version:'1.0.1'},revision:wf.revision}).expect(200)).body;
    expect((await mcp(f,'workflow.get',{workflow_id:wf.id})).revision).toBe(updated.revision);
    expect((await call(f,'workflow.get',{workflow_id:wf.id,version:'1.0.0'})).body.error.data.status).toBe(404);
    expect((await mcp(wide,'workflow.get',{workflow_id:wf.id,version:'1.0.0'})).reference.document_id).toBe(document.id);
  });
});

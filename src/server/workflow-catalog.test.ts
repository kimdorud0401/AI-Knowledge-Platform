import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import request from 'supertest';
import { createApp } from './app.js';
import { config } from './config.js';
import { getDb, migrateWorkflowRunsForRecovery, migrateWorkflowVersionActors } from './db.js';
import { id, nowIso } from './id.js';
import { createLocalSession } from './local-auth.js';
import { recoverRemoteWorkflows } from './workflows.js';

type Row = Record<string, any>;
const app = createApp(), origin = 'https://workflow-catalog.example';
const previous = { authMode:config.authMode,publicOrigin:config.publicOrigin };
beforeAll(()=>Object.assign(config,{ authMode:'local',publicOrigin:origin }));
afterAll(()=>Object.assign(config,previous));
function account(roles = ['employee','knowledge-curator']) {
  const userId = id('author');
  getDb().prepare(`INSERT INTO local_users (id,tenant_id,username,email,display_name,password_hash,roles_json,collection_ids_json,project_ids_json,
    clearance,status,created_at,updated_at) VALUES (?,'acme',?,?,'담당자','test-only',?,'[]','[]','internal','active',?,?)`)
    .run(userId,userId,`${userId}@example.test`,JSON.stringify(roles),nowIso(),nowIso());
  return { id:userId,cookie:`paikp_session=${createLocalSession(userId).token}` };
}
type Human = ReturnType<typeof account>;
const post = (f:Human,url:string) => request(app).post(url).set('Origin',origin).set('Cookie',f.cookie);
const get = (f:Human,url:string) => request(app).get(url).set('Cookie',f.cookie);
const put = (f:Human,id:string) => request(app).put(`/api/v1/workflows/${id}`).set('Origin',origin).set('Cookie',f.cookie);
const definition = (extra:Row={}) => ({ workflow_id:id('wf'),version:'1.0.0',title:'내 연구 절차',runtime:'durable',steps:[{ id:'wait',type:'wait',until:{duration_seconds:3600} }],...extra });
const create = async (f:Human,body=definition(),key=id('save')) => (await post(f,'/api/v1/workflows').set('Idempotency-Key',key).send(body).expect(201)).body;
const start = async (f:Human,wf:Row) => (await post(f,`/api/v1/workflows/${wf.id}/execute`).send({request_key:id('run')}).expect(201)).body;

describe('workflow authoring and personal catalog',()=>{
  it('keeps immutable versions and pinned runs, guards stale edits, and retries an uncertain save exactly once',async()=>{
    const owner=account(),body=definition(),key=id('save');
    const wf=await create(owner,body,key),run=await start(owner,wf);
    expect(await create(owner,body,key)).toEqual(wf);
    await post(owner,'/api/v1/workflows').set('Idempotency-Key',key).send({...body,title:'different'}).expect(409);
    const update={definition:{...body,version:'1.0.1',title:'수정된 절차'},revision:wf.revision};
    const editKey=id('edit');
    const edited=(await put(owner,wf.id).set('Idempotency-Key',editKey).send(update).expect(200)).body;
    await put(owner,wf.id).send({...update,definition:{...update.definition,version:'1.0.2'}}).expect(409);
    await put(owner,wf.id).send({definition:body,revision:edited.revision}).expect(409);
    const retried=(await put(owner,wf.id).set('Idempotency-Key',editKey).send(update).expect(200)).body;
    expect(retried.revision).toBe(edited.revision);
    const versions=(await get(owner,`/api/v1/workflows/${wf.id}/versions`).expect(200)).body;
    expect(versions.versions.map((v:Row)=>v.version).sort()).toEqual(['1.0.0','1.0.1']);
    expect((await get(owner,`/api/v1/workflows/${wf.id}/versions/1.0.0`).expect(200)).body.title).toBe(body.title);
    expect((await get(owner,`/api/v1/workflow-runs/${run.id}`).expect(200)).body.definition.title).toBe(body.title);
    await post(owner,`/api/v1/workflows/${wf.id}/execute`).send({request_key:id('run'),definition_revision:wf.revision}).expect(409);
  });
  it('hides private definitions, version URIs and runs from other people and denies employee authoring',async()=>{
    const owner=account(),other=account(),employee=account(['employee']),wf=await create(owner),run=await start(owner,wf);
    for(const url of [`/api/v1/workflows/${wf.id}`,`/api/v1/workflows/${wf.id}/versions`,`/api/v1/workflow-runs/${run.id}`]) await get(other,url).expect(404);
    await get(other,`/api/v1/resources/read?uri=${encodeURIComponent(`pkp://workflow/${wf.id}/1.0.0`)}`).expect(404);
    await post(other,`/api/v1/workflows/${wf.id}/plan`).send({}).expect(404);
    await post(other,`/api/v1/workflows/${wf.id}/execute`).send({request_key:id('run')}).expect(404);
    await post(employee,'/api/v1/workflows').send(definition()).expect(403);
    expect((await get(other,'/api/v1/workflows').expect(200)).body.items.some((item:Row)=>item.id===wf.id)).toBe(false);
    expect((await get(other,'/api/v1/workflow-runs').expect(200)).body.items).toEqual([]);
    await request(app).put(`/api/v1/workflows/${wf.id}`).set('Cookie',owner.cookie).send({}).expect(403);
  });
  it('paginates private workflows and requires copying shared templates',async()=>{
    const owner=account();
    const a=await create(owner),b=await create(owner),c=await create(owner);
    const first=(await get(owner,'/api/v1/workflows?limit=2&q=내 연구 절차').expect(200)).body;
    expect(first.items).toHaveLength(2);
    const second=(await get(owner,`/api/v1/workflows?limit=2&q=내 연구 절차&cursor=${first.next_cursor}`).expect(200)).body;
    expect([...first.items,...second.items].map((item:Row)=>item.id).sort()).toEqual([a.id,b.id,c.id].sort());
    getDb().prepare('UPDATE workflows SET created_by=NULL WHERE id=?').run(c.id);
    await put(owner,c.id).send({definition:{...c,version:'1.0.1'},revision:c.revision}).expect(403);
    await get(owner,'/api/v1/workflows?cursor=malformed').expect(400);
  });
  it('shows assigned inputs without exposing the owners run and removes cancelled work from the inbox',async()=>{
    const owner=account(),assignee=account(['employee']);
    const wf=await create(owner,definition({steps:[{id:'answer',type:'manual',assignee_role:'employee',assignee_principal_id:assignee.id,
      form_schema:{type:'object',required:['answer'],properties:{answer:{type:'string'}}}}]}));
    const run=await start(owner,wf);
    expect((await get(owner,'/api/v1/workflow-inputs').expect(200)).body.items).toEqual([]);
    const inbox=(await get(assignee,'/api/v1/workflow-inputs').expect(200)).body;
    expect(inbox.items).toMatchObject([{run_id:run.id,step_id:'answer',received:false}]);
    await get(assignee,`/api/v1/workflow-runs/${run.id}`).expect(404);
    await post(assignee,`/api/v1/workflow-runs/${run.id}/cancel`).send({}).expect(404);
    const cancelled=(await post(owner,`/api/v1/workflow-runs/${run.id}/cancel`).send({}).expect(200)).body;
    expect(cancelled.status).toBe('cancelled');
    recoverRemoteWorkflows();
    expect((await get(assignee,'/api/v1/workflow-inputs').expect(200)).body.items).toEqual([]);
    await post(assignee,`/api/v1/workflow-runs/${run.id}/steps/answer/input`).send({request_key:id('input'),data:{answer:'late'}}).expect(409);
    expect((await post(owner,`/api/v1/workflow-runs/${run.id}/cancel`).send({}).expect(200)).body.status).toBe('cancelled');
  });
  it('accepts the assigned form and exposes the actual completion',async()=>{
    const owner=account();
    const wf=await create(owner,definition({steps:[{id:'answer',type:'manual',assignee_role:'requester',form_schema:{type:'object',required:['answer'],properties:{answer:{type:'string'}}}}]}));
    const run=await start(owner,wf);
    await post(owner,`/api/v1/workflow-runs/${run.id}/steps/answer/input`).send({request_key:id('input'),data:{answer:'확인'}}).expect(202);
    expect((await get(owner,'/api/v1/workflow-inputs').expect(200)).body.items[0].received).toBe(true);
    recoverRemoteWorkflows();
    expect((await get(owner,`/api/v1/workflow-runs/${run.id}`).expect(200)).body).toMatchObject({status:'completed',outputs:{answer:{data:{answer:'확인'}}}});
  });
  it('preserves modern columns, signals, triggers and uniqueness when migrating cancellation support',()=>{
    const db=new DatabaseSync(':memory:');
    try {
      const sql=String(getDb().prepare("SELECT sql FROM sqlite_master WHERE name='workflow_runs'").get()!.sql).replace(", 'cancelled'",'').replace(",'cancelled'",'');
      db.exec(sql);
      db.exec("PRAGMA foreign_keys=ON; CREATE TABLE child (run_id TEXT REFERENCES workflow_runs(id) ON DELETE CASCADE,value TEXT); CREATE INDEX custom_run_index ON workflow_runs(request_hash)");
      db.exec("CREATE TRIGGER custom_run_trigger AFTER UPDATE OF status ON workflow_runs BEGIN UPDATE child SET value=new.status WHERE run_id=new.id; END");
      db.prepare("INSERT INTO workflow_runs(id,tenant_id,workflow_id,workflow_version,created_at,updated_at,execution_snapshot_json,request_key) VALUES ('r','acme','wf','1.0.0','a','a',?,?)")
        .run('{"principal_id":"owner"}','stable-request');
      db.exec("INSERT INTO child VALUES ('r','pending-input')");
      migrateWorkflowRunsForRecovery(db); migrateWorkflowRunsForRecovery(db);
      expect(db.prepare('SELECT value FROM child').get()!.value).toBe('pending-input');
      expect(db.prepare('SELECT request_key FROM workflow_runs').get()!.request_key).toBe('stable-request');
      db.exec("UPDATE workflow_runs SET status='cancelled'");
      expect(db.prepare('SELECT value FROM child').get()!.value).toBe('cancelled');
      expect(db.prepare('PRAGMA foreign_keys').get()!.foreign_keys).toBe(1);
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      expect(db.prepare("SELECT name FROM sqlite_master WHERE name='custom_run_index'").get()).toBeTruthy();
      const insert = db.prepare("INSERT INTO workflow_runs(id,tenant_id,workflow_id,workflow_version,created_at,updated_at,execution_snapshot_json,request_key) VALUES (?,'acme','wf','1.0.0','a','a',?,'stable-request')");
      insert.run('agent-run',JSON.stringify({principal_id:'owner',requester_id:'agent:one'}));
      expect(()=>insert.run('duplicate',JSON.stringify({principal_id:'owner',requester_id:'agent:one'}))).toThrow('UNIQUE');
      expect(()=>insert.run('human-duplicate',JSON.stringify({principal_id:'owner',requester_id:'owner'}))).toThrow('UNIQUE');
    } finally { db.close(); }
  });
  it('migrates human version receipts without colliding with later Agent author receipts',()=>{
    const db=new DatabaseSync(':memory:');
    try {
      db.exec("CREATE TABLE workflow_versions(tenant_id TEXT,workflow_id TEXT,created_by TEXT,request_key TEXT,definition_json TEXT)");
      db.exec("CREATE UNIQUE INDEX idx_workflow_author_request ON workflow_versions(tenant_id,created_by,request_key) WHERE request_key IS NOT NULL");
      db.exec("INSERT INTO workflow_versions VALUES ('acme','original','owner','same-request','{\"title\":\"saved\"}')");
      migrateWorkflowVersionActors(db); migrateWorkflowVersionActors(db);
      expect(db.prepare('SELECT workflow_id,definition_json,actor_id FROM workflow_versions').get())
        .toEqual({workflow_id:'original',definition_json:'{"title":"saved"}',actor_id:null});
      const insert=db.prepare("INSERT INTO workflow_versions(tenant_id,workflow_id,created_by,actor_id,request_key,definition_json) VALUES ('acme',?,'owner',?,'same-request','{}')");
      insert.run('new-one','agent:one'); insert.run('new-two','agent:two');
      expect(()=>insert.run('same-owner','owner')).toThrow('UNIQUE');
      expect(()=>insert.run('same-agent','agent:one')).toThrow('UNIQUE');
    } finally {db.close();}
  });
});

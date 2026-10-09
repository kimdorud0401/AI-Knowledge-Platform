import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from './app.js';
import { createAgentConnection } from './agent-auth.js';
import { config } from './config.js';
import { closeDb, getDb } from './db.js';
import { id, nowIso } from './id.js';
import { createLocalSession, getActiveLocalAccount } from './local-auth.js';
import { ingestDocument } from './ingest.js';
import { recoverRemoteWorkflows, validateWorkflowDefinition } from './workflows.js';
import { resolveWorkflowRoles, saveWorkflowRolePolicy } from './workflow-roles.js';
import { resolveWorkflowValue } from './workflow-bindings.js';

type Row = Record<string, any>;
const app=createApp(),origin='https://workflow-roles.example';
const previous={authMode:config.authMode,publicOrigin:config.publicOrigin};
beforeAll(()=>Object.assign(config,{authMode:'local',publicOrigin:origin}));
afterAll(()=>Object.assign(config,previous));
function account(roles=['employee','knowledge-curator'],tenant='acme') {
  const user=id('role_user');
  getDb().prepare(`INSERT INTO local_users (id,tenant_id,username,email,display_name,password_hash,roles_json,collection_ids_json,project_ids_json,
    clearance,status,created_at,updated_at) VALUES (?,?,?,?,?,'test-only',?,'["col_product","col_policies"]','[]','internal','active',?,?)`)
    .run(user,tenant,user,`${user}@example.test`,'역할 담당자',JSON.stringify(roles),nowIso(),nowIso());
  const principal=getActiveLocalAccount(tenant,user)!;
  return {principal,cookie:`paikp_session=${createLocalSession(user).token}`};
}
type Account=ReturnType<typeof account>;
const post=(owner:Account,url:string)=>request(app).post(url).set('Cookie',owner.cookie).set('Origin',origin);
const get=(owner:Account,url:string)=>request(app).get(url).set('Cookie',owner.cookie);
const put=(owner:Account,name:string)=>request(app).put(`/api/v1/workflow-role-policies/${name}`).set('Cookie',owner.cookie).set('Origin',origin);
const row=(runId:string)=>getDb().prepare('SELECT * FROM workflow_runs WHERE id=?').get(runId) as Row;
const body=(reviewer:Account,extra:Row={})=>({revision:0,title:'검토 담당자',selection:'fixed',principal_id:reviewer.principal.principalId,
  required_role:'employee',exclude_requester:true,enabled:true,reason:'검토 담당자 배정',...extra});
async function fixture() {
  const admin=account(['employee','admin']),owner=account(),reviewer=account(['employee']),name=id('review');
  const policy=(await put(admin,name).send(body(reviewer)).expect(200)).body;
  return {admin,owner,reviewer,policy,roles:{reviewer:{policy:name,distinct_from:['requester']}}};
}
const manual=(role='reviewer',extra:Row={})=>({id:'input',type:'manual',assignee_role:role,form_schema:{type:'object',required:['answer'],properties:{answer:{type:'string'}}},...extra});
const gate=(policy:string,extra:Row={})=>({id:'approve',type:'approval',policy,summary_template:'${roles.reviewer} 검토',inputs:{note:'검토할 내용'},...extra});
async function create(owner:Account,steps:Row[],roles:Row={},extra:Row={}) {
  return (await post(owner,'/api/v1/workflows').send({workflow_id:id('wf'),version:'1.0.0',title:'역할 기반 업무',runtime:'durable',steps,roles,...extra}).expect(201)).body;
}
async function start(owner:Account,wf:Row,extra:Row={}) {
  return (await post(owner,`/api/v1/workflows/${wf.id}/execute`).send({request_key:id('start'),...extra}).expect(201)).body;
}
const decide=(who:Account,approval:string,decision='approved')=>post(who,`/api/v1/approvals/${approval}/decision`).send({decision,reason:'자료와 담당 범위 확인'});
const input=(who:Account,run:string,data:Row,key=id('signal'))=>post(who,`/api/v1/workflow-runs/${run}/steps/input/input`).send({data,request_key:key});

describe('durable workflow role policies and named approvals',()=>{
  it('requires a current human administrator, revision and valid active account without crossing tenants',async()=>{
    const f=await fixture(),other=account(['employee'],'other_roles_tenant');
    await put(f.owner,id('denied')).send(body(f.reviewer)).expect(403);
    await put(f.admin,f.policy.id).send(body(f.reviewer)).expect(409);
    await put(f.admin,id('foreign')).send(body(other)).expect(400);
    await request(app).put(`/api/v1/workflow-role-policies/${f.policy.id}`).set('Cookie',f.admin.cookie).send(body(f.reviewer,{revision:1})).expect(403);
    const connection=createAgentConnection(f.admin.principal,{name:'정책 변경 금지',scopes:['knowledge:read','workflows:write']});
    await request(app).put(`/api/v1/workflow-role-policies/${f.policy.id}`).set('Authorization',`Bearer ${connection.access_token}`).send(body(f.reviewer,{revision:1})).expect(403);
    const updated=(await put(f.admin,f.policy.id).send(body(f.reviewer,{revision:1,enabled:false})).expect(200)).body;
    expect(updated).toMatchObject({revision:2,enabled:false});
    expect((await get(f.owner,'/api/v1/workflow-role-policies').expect(200)).body.can_manage).toBe(false);
    expect(getDb().prepare("SELECT count(*) AS n FROM audit_log WHERE resource_id=? AND action='workflow.role_policy.save'").get(f.policy.id)?.n).toBe(2);
  });

  it('resolves an unambiguous account role and refuses zero or multiple candidates',()=>{
    const tenant=id('role_tenant'),admin=account(['employee','admin'],tenant),reviewer=account(['employee','knowledge-curator'],tenant),name=id('unique');
    saveWorkflowRolePolicy(admin.principal,name,body(reviewer,{selection:'unique_role',principal_id:null,required_role:'knowledge-curator'}));
    const definition={roles:{reviewer:{policy:name}},steps:[manual()]};
    expect(resolveWorkflowRoles(tenant,admin.principal.principalId,definition).reviewer.principal_id).toBe(reviewer.principal.principalId);
    const second=account(['employee','knowledge-curator'],tenant);
    expect(()=>resolveWorkflowRoles(tenant,admin.principal.principalId,definition)).toThrow(/한 명/);
    getDb().prepare("UPDATE local_users SET status='disabled' WHERE id IN (?,?)").run(reviewer.principal.principalId,second.principal.principalId);
    expect(()=>resolveWorkflowRoles(tenant,admin.principal.principalId,definition)).toThrow(/한 명/);
  });

  it('validates named policies, separation and references instead of accepting inert role metadata',async()=>{
    const f=await fixture();
    const definition={version:'1.0.0',title:'검증',runtime:'durable',roles:f.roles,steps:[manual()]};
    expect(validateWorkflowDefinition(definition).valid).toBe(true);
    expect(validateWorkflowDefinition({...definition,runtime:undefined,steps:[{id:'legacy',type:'tool',tool:'knowledge.search'}]}).errors)
      .toContain('/roles require the durable runtime');
    for(const change of [
      {roles:{reviewer:{policy:'missing'}}}, {roles:{reviewer:{}}}, {roles:{requester:{policy:f.policy.id}}},
      {steps:[manual('missing')]}, {steps:[manual('reviewer',{assignee_principal_id:f.owner.principal.principalId})]},
      {steps:[gate('missing')]}, {steps:[manual('reviewer',{inputs:{who:'${roles.missing}'}})]},
      {roles:{reviewer:{policy:f.policy.id,distinct_from:['missing']}}},
    ]) {
      const candidate={...definition,...change,workflow_id:id('wf')};
      await post(f.owner,'/api/v1/workflows').send(candidate).expect(change.roles?.reviewer?.policy==='missing'?409:400);
    }
    await put(f.admin,f.policy.id).send(body(f.owner,{revision:1,exclude_requester:false})).expect(200);
    await post(f.owner,'/api/v1/workflows').send({...definition,workflow_id:id('wf')}).expect(409);
    expect(resolveWorkflowValue('${roles.reviewer}',{}, {},'test',false,undefined,{reviewer:'person_fixed'})).toBe('person_fixed');
  });

  it('routes manual input to the named account and carries pinned role references through conditions and events',async()=>{
    const f=await fixture(),wf=await create(f.owner,[manual('reviewer',{inputs:{requester:'${roles.requester}'}}),
      {id:'check',type:'condition',checks:[{left:'${roles.reviewer}',op:'eq',right:f.reviewer.principal.principalId}],then:['wait']},
      {id:'wait',type:'wait',until:{event_type:'review.done',correlation:'${roles.reviewer}'},depends_on:['check']}],f.roles);
    const run=await start(f.owner,wf);
    expect(run.resolved_roles.reviewer).toMatchObject({principal_id:f.reviewer.principal.principalId,policy_revision:1});
    const inbox=(await get(f.reviewer,'/api/v1/workflow-inputs').expect(200)).body.items.find((item:Row)=>item.run_id===run.id);
    expect(inbox).toMatchObject({assignee_id:f.reviewer.principal.principalId,context:{requester:f.owner.principal.principalId}});
    await input(f.owner,run.id,{answer:'사칭'}).expect(404);
    const key=id('input');
    await input(f.reviewer,run.id,{answer:'검토 완료'},key).expect(202);
    recoverRemoteWorkflows();
    expect(JSON.parse(row(run.id).step_state_json).find((step:Row)=>step.step_id==='wait').correlation).toBe(f.reviewer.principal.principalId);
    await input(f.reviewer,run.id,{answer:'검토 완료'},key).expect(202);
    await post(f.owner,`/api/v1/workflow-runs/${run.id}/steps/wait/events`).send({request_key:id('event'),event_type:'review.done',correlation:f.reviewer.principal.principalId,data:{}}).expect(202);
    recoverRemoteWorkflows();expect(row(run.id).status).toBe('completed');
  });

  it('persists one approval across reopening, hides it from others, and permits only the assigned human',async()=>{
    const f=await fixture(),outsider=account(),wf=await create(f.owner,[gate(f.policy.id),manual('requester')],f.roles),run=await start(f.owner,wf);
    const approval=run.pending_approval.approval_id;
    for(let i=0;i<3;i++)recoverRemoteWorkflows();
    closeDb();recoverRemoteWorkflows();
    expect(JSON.parse(row(run.id).step_state_json)[0].approval_id).toBe(approval);
    expect((await get(outsider,'/api/v1/approvals?status=pending').expect(200)).body.approvals.some((item:Row)=>item.id===approval)).toBe(false);
    expect((await get(f.owner,'/api/v1/approvals?status=pending').expect(200)).body.approvals.find((item:Row)=>item.id===approval).can_decide).toBe(false);
    await decide(f.owner,approval).expect(409);
    await decide(outsider,approval).expect(404);
    await decide(f.reviewer,approval).expect(200);
    recoverRemoteWorkflows();
    expect(JSON.parse(row(run.id).outputs_json).approve).toMatchObject({decision:'approved',decided_by:f.reviewer.principal.principalId});
    expect(getDb().prepare('SELECT status FROM approvals WHERE id=?').get(approval)?.status).toBe('executed');
    expect(JSON.parse(row(run.id).step_state_json)[1].status).toBe('waiting_input');
    await decide(f.reviewer,approval).expect(409);
    await input(f.owner,run.id,{answer:'확인'}).expect(202);
    recoverRemoteWorkflows();expect(row(run.id).status).toBe('completed');
  });

  it('rejects requester-as-reviewer even when an Agent is the requesting principal',async()=>{
    const f=await fixture();
    await put(f.admin,f.policy.id).send(body(f.owner,{revision:1,exclude_requester:false})).expect(200);
    const connection=createAgentConnection(f.owner.principal,{name:'원격 요청자',scopes:['knowledge:read','workflows:write','workflows:execute']});
    await request(app).post('/api/v1/workflows').set('Authorization',`Bearer ${connection.access_token}`).set('Idempotency-Key',id('create'))
      .send({workflow_id:id('wf'),version:'1.0.0',title:'자기 승인 금지',runtime:'durable',roles:{reviewer:{policy:f.policy.id}},steps:[gate(f.policy.id)]}).expect(409);
  });

  it('stops on policy changes and account role loss without reassigning accepted runs',async()=>{
    for(const mode of ['policy','account']) {
      const f=await fixture(),wf=await create(f.owner,[gate(f.policy.id)],f.roles),run=await start(f.owner,wf),approval=run.pending_approval.approval_id;
      await decide(f.reviewer,approval).expect(200);
      if(mode==='policy')await put(f.admin,f.policy.id).send(body(account(['employee']),{revision:1})).expect(200);
      else getDb().prepare("UPDATE local_users SET roles_json='[]' WHERE id=?").run(f.reviewer.principal.principalId);
      recoverRemoteWorkflows();
      expect(row(run.id).status).toBe('failed');
      expect(JSON.parse(row(run.id).outputs_json).approve?.decision).toBeUndefined();
      expect(getDb().prepare('SELECT status FROM approvals WHERE id=?').get(approval)?.status).toBe('expired');
      expect(JSON.parse(row(run.id).execution_snapshot_json).resolved_roles.reviewer.principal_id).toBe(f.reviewer.principal.principalId);
    }
  });

  it('rechecks source ACLs both when deciding and after an approval before advancing',async()=>{
    for(const afterDecision of [false,true]) {
      const f=await fixture(),document=await ingestDocument({tenantId:'acme',principalId:f.owner.principal.principalId,actingPrincipal:f.owner.principal,
        collectionId:'col_product',title:'역할 검사 원문',filename:'role.md',mimeType:'text/markdown',buffer:Buffer.from('배정된 검토자가 읽어야 하는 원문')});
      const wf=await create(f.owner,[gate(f.policy.id,{inputs:{document_id:document.documentId}})],f.roles),run=await start(f.owner,wf),approval=run.pending_approval.approval_id;
      if(afterDecision)await decide(f.reviewer,approval).expect(200);
      getDb().prepare("UPDATE local_users SET collection_ids_json='[]' WHERE id=?").run(f.reviewer.principal.principalId);
      expect((await get(f.reviewer,'/api/v1/approvals?status=pending').expect(200)).body.approvals.some((item:Row)=>item.id===approval)).toBe(false);
      if(!afterDecision)await decide(f.reviewer,approval).expect(404);
      else {recoverRemoteWorkflows();expect(row(run.id).status).toBe('failed');}
    }
  });

  it('never advances rejected, expired or cancelled approval gates',async()=>{
    for(const mode of ['rejected','expired','cancelled']) {
      const f=await fixture(),wf=await create(f.owner,[gate(f.policy.id),manual('requester')],f.roles),run=await start(f.owner,wf),approval=run.pending_approval.approval_id;
      if(mode==='rejected')await decide(f.reviewer,approval,'rejected').expect(200);
      else if(mode==='expired')getDb().prepare("UPDATE approvals SET expires_at='2000-01-01T00:00:00Z' WHERE id=?").run(approval);
      else await post(f.owner,`/api/v1/workflow-runs/${run.id}/cancel`).send({}).expect(200);
      recoverRemoteWorkflows();
      expect(row(run.id).status).toBe(mode==='cancelled'?'cancelled':'failed');
      expect(JSON.parse(row(run.id).step_state_json)[1].status).not.toBe('waiting_input');
      await decide(f.reviewer,approval).expect(409);
    }
  });

  it('uses separate approvals per map item with role assignments fixed for the whole run',async()=>{
    const f=await fixture(),wf=await create(f.owner,[{id:'batch',type:'map',items:['하나','둘'],max_concurrency:2,step:gate(f.policy.id,{inputs:{item:'${item}'}})}],f.roles),run=await start(f.owner,wf);
    const pending=JSON.parse(row(run.id).step_state_json).filter((step:Row)=>step.pending_role);
    expect(pending).toHaveLength(2);expect(new Set(pending.map((step:Row)=>step.approval_id)).size).toBe(2);
    for(const step of pending)await decide(f.reviewer,step.approval_id).expect(200);
    recoverRemoteWorkflows();expect(row(run.id).status).toBe('completed');
    expect(JSON.parse(row(run.id).outputs_json).batch).toHaveLength(2);
  });

  it('exposes policies through MCP and binds remote Agent delegation to the same named reviewer',async()=>{
    const f=await fixture(),connection=createAgentConnection(f.owner.principal,{name:'원격 역할 흐름',scopes:['knowledge:read','tasks:execute','workflows:write','workflows:execute']});
    const auth=`Bearer ${connection.access_token}`;
    const listed=(await request(app).post('/mcp').set('Authorization',auth).send({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'workflow.list_role_policies',arguments:{}}}).expect(200)).body;
    const catalog=listed.result.structuredContent;
    expect(catalog.data.policies).toContainEqual(expect.objectContaining({id:f.policy.id,revision:1}));
    expect(catalog.data.accounts).toBeUndefined();
    const executor=(await post(f.owner,'/api/v1/agent-executors').send({connection_id:connection.connection_id,profile:'role_test',modes:['analysis']}).expect(201)).body;
    const wf=await create(f.owner,[{id:'remote',type:'agent',runtime:'remote',profile:'role_test',mode:'analysis',objective:'승인된 조사',
      executor_id:executor.id,executor_revision:executor.revision,approval_policy:f.policy.id,approver_role:'reviewer'}],f.roles);
    const run=(await request(app).post(`/api/v1/workflows/${wf.id}/execute`).set('Authorization',auth).send({request_key:id('agent_start')}).expect(201)).body;
    const approval=run.pending_approval.approval_id;
    await decide(f.owner,approval).expect(403); // An Agent's owner cannot act as its separately assigned reviewer.
    await decide(f.reviewer,approval).expect(200);
    closeDb();recoverRemoteWorkflows();
    expect(row(run.id).status,row(run.id).error).toBe('running');
    const claimKey=crypto.randomUUID(),job=(await request(app).post(`/api/v1/agent-executors/${executor.id}/claim`).set('Authorization',auth).send({claim_key:claimKey}).expect(200)).body.task;
    expect(job).toBeTruthy();
    await request(app).post(`/api/v1/agent-executors/${executor.id}/complete`).set('Authorization',auth).send({task_id:job.task_id,claim_key:claimKey,
      result:{outcome:'succeeded',summary:'검토 후 실행됨',artifacts:[{name:'조사 결과',media_type:'text/plain',content:'실행 결과'}]}}).expect(200);
    recoverRemoteWorkflows();expect(row(run.id).status).toBe('completed');
    expect(getDb().prepare('SELECT status FROM approvals WHERE id=?').get(approval)?.status).toBe('executed');
  });

  it('enforces approval step deadlines and rolls back request creation if saving its cursor fails',async()=>{
    const f=await fixture(),wf=await create(f.owner,[gate(f.policy.id,{timeout_seconds:2})],f.roles),run=await start(f.owner,wf);
    const states=JSON.parse(row(run.id).step_state_json);states[0].deadline_at='2000-01-01T00:00:00Z';
    getDb().prepare('UPDATE workflow_runs SET step_state_json=? WHERE id=?').run(JSON.stringify(states),run.id);
    await decide(f.reviewer,run.pending_approval.approval_id).expect(403);
    recoverRemoteWorkflows();expect(row(run.id).status).toBe('failed');
    expect(getDb().prepare('SELECT status FROM approvals WHERE id=?').get(run.pending_approval.approval_id)?.status).toBe('expired');
    getDb().exec(`CREATE TEMP TRIGGER reject_role_cursor BEFORE UPDATE OF step_state_json ON workflow_runs
      WHEN instr(NEW.step_state_json,'"pending_role":true')>0 BEGIN SELECT RAISE(ABORT,'test: role cursor failed'); END;`);
    try {
      const failed=await start(f.owner,wf);
      expect(failed.status).toBe('failed');
      expect(getDb().prepare("SELECT count(*) AS n FROM approvals WHERE json_extract(action_json,'$.workflow_role.run_id')=?").get(failed.id)?.n).toBe(0);
    } finally {getDb().exec('DROP TRIGGER reject_role_cursor');}
  });
});

import { expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from './app.js';
import { getDb } from './db.js';
import { id } from './id.js';
import { ingestDocument } from './ingest.js';
import type { Principal } from '../shared/types.js';

const app = createApp();
function owner() {
  const principal: Principal = { tenantId:'acme',principalId:id('research_owner'),displayName:'연구자',roles:['employee','knowledge-curator'],collectionIds:['col_product','col_policies'],projectIds:['prj_atlas','prj_portable'],clearance:'confidential',locale:'ko-KR' };
  return {principal,headers:{'x-principal-id':principal.principalId,'x-roles':principal.roles.join(','),'x-collections':principal.collectionIds.join(','),'x-projects':principal.projectIds.join(','),'x-clearance':principal.clearance}};
}
async function create(user: ReturnType<typeof owner>) {
  return (await request(app).post('/api/v1/research-spaces').set(user.headers).send({title:'장비 운용 연구',scope:{collection_id:'col_product'},request_key:id('create')}).expect(201)).body;
}
async function add(user: ReturnType<typeof owner>,spaceId: string,body: Record<string,unknown>) {
  return (await request(app).post(`/api/v1/research-spaces/${spaceId}/items`).set(user.headers).send({request_key:id('item'),...body}).expect(201)).body;
}
async function done(user: ReturnType<typeof owner>,taskId: string) {
  for (let i=0;i<100;i++) { const task=(await request(app).get(`/api/v1/tasks/${taskId}`).set(user.headers).expect(200)).body;
    if (['succeeded','failed','cancelled'].includes(task.status)) return task; await new Promise(resolve=>setTimeout(resolve,20)); }
  throw new Error('Research did not finish');
}

it('persists scoped notes with optimistic editing, pagination and account isolation', async () => {
  const user=owner(),space=await create(user);
  expect(space).toMatchObject({title:'장비 운용 연구',scope_available:true,scope:{collection_id:'col_product'}});
  expect(space.scope_label).toContain('제품');
  const note=await add(user,space.id,{kind:'note',title:'원문 확인 메모',text:'원문과 비교해서 확인할 사항입니다.'});
  await add(user,space.id,{kind:'note',text:'두 번째 메모'});
  const first=(await request(app).get(`/api/v1/research-spaces/${space.id}/items?limit=1`).set(user.headers).expect(200)).body;
  const second=(await request(app).get(`/api/v1/research-spaces/${space.id}/items`).query({limit:1,cursor:first.cursor}).set(user.headers).expect(200)).body;
  expect(first.items[0].id).not.toBe(second.items[0].id);
  const edited=await request(app).patch(`/api/v1/research-spaces/${space.id}/items/${note.id}`).set(user.headers).send({revision:note.revision,text:'원문 확인을 마쳤습니다.'}).expect(200);
  expect(edited.body.body.text).toBe('원문 확인을 마쳤습니다.');
  await request(app).patch(`/api/v1/research-spaces/${space.id}/items/${note.id}`).set(user.headers).send({revision:note.revision,text:'오래된 편집'}).expect(409);
  const stranger=owner();
  await request(app).get(`/api/v1/research-spaces/${space.id}/items`).set(stranger.headers).expect(404);
  await request(app).patch(`/api/v1/research-spaces/${space.id}`).set(stranger.headers).send({revision:space.revision,title:'다른 사람의 변경'}).expect(404);
  const loaded=(await request(app).get(`/api/v1/research-spaces/${space.id}`).set(user.headers).expect(200)).body;
  expect(loaded.scope).toEqual(space.scope);
});

it('runs a question exactly once, restores its grounded result and uses prior question context only in the same saved scope', async () => {
  const user=owner(),space=await create(user),marker=id('study');
  await ingestDocument({tenantId:'acme',principalId:user.principal.principalId,actingPrincipal:user.principal,collectionId:'col_product',title:marker,filename:'study.md',mimeType:'text/markdown',buffer:Buffer.from(`# ${marker}\n\n${marker} 학습 장비의 검사 주기는 7일이다.\n\n${marker} 검사 담당자는 연구팀이다.`)});
  const unrelated=await ingestDocument({tenantId:'acme',principalId:user.principal.principalId,actingPrincipal:user.principal,collectionId:'col_product',title:'다른 검사 대상',filename:'other.md',mimeType:'text/markdown',buffer:Buffer.from('다른 시설의 검사 담당자는 외주 업체이다.')});
  const input={kind:'question',question:`${marker} 학습 장비 검사 주기`,request_key:id('question')};
  const question=await add(user,space.id,input),repeated=await add(user,space.id,input);
  expect(repeated.id).toBe(question.id); expect(repeated.task_id).toBe(question.task_id);
  expect((await done(user,question.task_id)).status).toBe('succeeded');
  const restored=(await request(app).get(`/api/v1/research-spaces/${space.id}/items`).set(user.headers).expect(200)).body.items[0];
  expect(restored.report.evidence.length).toBeGreaterThan(0);
  const follow=await add(user,space.id,{kind:'question',question:'검사 담당자는 누구인가요?',parent_id:question.id});
  const args=JSON.parse(String(getDb().prepare('SELECT args_json FROM tasks WHERE id=?').get(follow.task_id)!.args_json));
  expect(args.question).toContain(input.question); expect(args.question).toContain('후속 질문: 검사 담당자는 누구인가요?');
  expect(args.scope.collection_id).toBe('col_product'); await done(user,follow.task_id);
  const followResult=(await request(app).get(`/api/v1/research-spaces/${space.id}/items`).set(user.headers).expect(200)).body.items.find((item:any)=>item.id===follow.id);
  expect(followResult.report.sections[0].text).toContain('검사 담당자는 연구팀이다.');
  expect(JSON.stringify(followResult.report)).not.toContain(unrelated.documentId);
  expect(followResult.report.sections[0].text).not.toContain('외주 업체');
  await request(app).patch(`/api/v1/research-spaces/${space.id}`).set(user.headers).send({revision:space.revision,scope:{collection_id:'col_policies'}}).expect(200);
  const denied=await request(app).post(`/api/v1/research-spaces/${space.id}/items`).set(user.headers).send({kind:'question',question:'같은 후속 질문',parent_id:question.id,request_key:id('new')}).expect(409);
  expect(denied.body.code).toBe('FOLLOWUP_SCOPE_CHANGED');
});

it('rechecks source permissions for bookmarks and stored answers without exposing revoked source text', async () => {
  const user=owner(),space=await create(user),marker=id('private_study');
  const doc=await ingestDocument({tenantId:'acme',principalId:user.principal.principalId,actingPrincipal:user.principal,collectionId:'col_product',title:marker,filename:'private.md',mimeType:'text/markdown',buffer:Buffer.from(`# ${marker}\n\n${marker} 장비 점검 주기는 13일이다.`)});
  const evidence=getDb().prepare('SELECT id FROM evidence WHERE document_id=?').get(doc.documentId)!;
  await add(user,space.id,{kind:'bookmark',resource_type:'evidence',resource_id:evidence.id});
  const question=await add(user,space.id,{kind:'question',question:`${marker} 장비 점검 주기`}); await done(user,question.task_id);
  getDb().prepare("UPDATE documents SET security_label='restricted' WHERE id=?").run(doc.documentId);
  const items=(await request(app).get(`/api/v1/research-spaces/${space.id}/items`).set(user.headers).expect(200)).body.items;
  expect(items.find((item:any)=>item.kind==='bookmark')).toMatchObject({resource:null});
  expect(items.find((item:any)=>item.kind==='question')).toMatchObject({unavailable:true,report:null});
  expect(JSON.stringify(items)).not.toContain('주기는 13일이다');
  await request(app).post(`/api/v1/research-spaces/${space.id}/items`).set(user.headers).send({kind:'question',question:'그 장비는?',parent_id:question.id,request_key:id('follow')}).expect(403);
});

it('archives without losing items, restores an item and rejects changed idempotent requests', async () => {
  const user=owner(),key=id('research'),input={title:'보존할 연구',request_key:key};
  const first=(await request(app).post('/api/v1/research-spaces').set(user.headers).send(input).expect(201)).body;
  expect((await request(app).post('/api/v1/research-spaces').set(user.headers).send(input).expect(201)).body.id).toBe(first.id);
  await request(app).post('/api/v1/research-spaces').set(user.headers).send({...input,title:'다른 연구'}).expect(409);
  const note=await add(user,first.id,{kind:'note',text:'보존할 메모'});
  const removed=(await request(app).patch(`/api/v1/research-spaces/${first.id}/items/${note.id}`).set(user.headers).send({revision:note.revision,deleted:true}).expect(200)).body;
  expect((await request(app).get(`/api/v1/research-spaces/${first.id}/items`).set(user.headers).expect(200)).body.items).toHaveLength(0);
  await request(app).patch(`/api/v1/research-spaces/${first.id}/items/${note.id}`).set(user.headers).send({revision:removed.revision,deleted:false}).expect(200);
  const archived=(await request(app).patch(`/api/v1/research-spaces/${first.id}`).set(user.headers).send({revision:first.revision,status:'archived'}).expect(200)).body;
  await request(app).post(`/api/v1/research-spaces/${first.id}/items`).set(user.headers).send({kind:'note',text:'보관 중 추가',request_key:id('item')}).expect(409);
  expect((await request(app).get('/api/v1/research-spaces?status=archived').set(user.headers).expect(200)).body.spaces.some((space:any)=>space.id===first.id)).toBe(true);
  await request(app).patch(`/api/v1/research-spaces/${first.id}`).set(user.headers).send({revision:archived.revision,status:'active'}).expect(200);
  expect((await request(app).get(`/api/v1/research-spaces/${first.id}/items`).set(user.headers).expect(200)).body.items[0].body.text).toBe('보존할 메모');
});

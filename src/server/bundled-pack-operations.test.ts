import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach,expect,it,vi } from 'vitest';
import request from 'supertest';
import { createApp } from './app.js';
import { config } from './config.js';
import { getDb } from './db.js';
import { seedBundledWiki } from './bundled-wiki-seed.js';
import { operateBundledEntry } from './bundled-pack-operations.js';
import { readBundledEntry } from './bundled-pack-review.js';
import { AuthorizationService } from './authz.js';
import { retryIngestJob } from './ingest.js';
import { stableId } from './id.js';
import { recoverInterruptedWork } from './recovery.js';
import { evidenceVisible,evidenceReadableForReview,materializedPageEvidenceAvailable } from './knowledge-visibility.js';
import type { Principal } from '../shared/types.js';

const rootBefore=config.rootDir;
const authBefore=config.authMode;
const temporary:string[]=[];
afterEach(()=>{config.rootDir=rootBefore;config.authMode=authBefore;vi.restoreAllMocks();for(const root of temporary.splice(0))fs.rmSync(root,{recursive:true,force:true});});
async function fixture() {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'paikp-bundled-operation-'));temporary.push(root);config.rootDir=root;
  const key=`ops-${crypto.randomUUID()}`,collectionId=`col_${key}`,folder=path.join(root,'packs',key);fs.mkdirSync(folder,{recursive:true});
  const entries=['baseline','neighbor'].map(name=>({key:name,title:`${name} ${key}`,markdown:`# ${name} ${key}\n\n점검 간격은 7일이다.\n`}));
  const write=()=>fs.writeFileSync(path.join(folder,'document-pack.json'),JSON.stringify({format:'document-pack@1',mode:'import',name:key,collection_id:collectionId,security_label:'public',documents:entries}));
  const seed=()=>seedBundledWiki({key,collectionId,collectionName:key,categoryId:`cat_${key}`,description:'operation fixture',domain:'General',author:'Fixture'});
  write();await seed();entries[0].markdown=entries[0].markdown.replace('7일','14일');entries.push({key:'new-entry',title:`추가 ${key}`,markdown:`# 추가 ${key}\n\n새 자료는 아직 검토하지 않았다.`});write();await seed();
  const principal:Principal={tenantId:config.defaultTenant,principalId:'bundled-operator',displayName:'Operator',roles:['knowledge-curator'],collectionIds:[collectionId],projectIds:[],clearance:'public',locale:'ko-KR'};
  const scope=AuthorizationService.resolveScope(principal),detail=(entry='baseline')=>readBundledEntry(principal,scope,key,entry);
  const doc=(entry='baseline')=>stableId('doc',`${scope.tenantId}:${key}:${entry}`),page=(entry='baseline')=>stableId('page',`${scope.tenantId}:${key}:${entry}`);
  const operation=(action:string,entry='baseline',extra:Record<string,unknown>={})=>({action,revision:detail(entry).revision,reason:'배포 자료와 현재 원문을 비교하여 처리합니다.',request_key:crypto.randomUUID(),...extra});
  return {key,collectionId,entries,write,seed,principal,scope,detail,doc,page,operation};
}

it('records a new source version once, keeps the edited Wiki and leaves source trust unreviewed',async()=>{
  const f=await fixture(),db=getDb();
  db.prepare("UPDATE materialized_pages SET title='사용자 현장 메모',body_json=?,status='draft' WHERE id=?").run(JSON.stringify({sections:['현장 작업자가 편집한 메모입니다.']}),f.page());
  const before=db.prepare('SELECT * FROM materialized_pages WHERE id=?').get(f.page())!;
  const input=f.operation('update_source');
  const [result,replay]=await Promise.all([operateBundledEntry(f.principal,f.key,'baseline',input),operateBundledEntry(f.principal,f.key,'baseline',input)]);
  expect(replay).toEqual(result);expect(result.version).toBe(2);
  expect(await operateBundledEntry(f.principal,f.key,'baseline',input)).toEqual(result);
  await expect(operateBundledEntry(f.principal,f.key,'baseline',{...input,reason:'같은 키로 다른 처리를 요청합니다.'})).rejects.toMatchObject({code:'REQUEST_KEY_CONFLICT'});
  const page=db.prepare('SELECT * FROM materialized_pages WHERE id=?').get(f.page())!;
  expect(page).toMatchObject({title:before.title,body_json:before.body_json,status:'draft',stale:1});
  expect(f.detail().current.normalized_content).toContain('14일');
  expect(db.prepare('SELECT count(*) AS n FROM document_versions WHERE document_id=?').get(f.doc())!.n).toBe(2);
  const provenance=db.prepare('SELECT p.* FROM source_provenance p JOIN document_versions v ON v.id=p.version_id WHERE v.document_id=? AND v.version=2').get(f.doc());
  expect(provenance).toMatchObject({trust_level:'unreviewed',content_origin:'unknown',ingested_by:f.principal.principalId});
  await f.seed();expect(f.detail()).toMatchObject({state:'customized',update_available:false,current_version:2});
  expect(f.detail().history.find((event:any)=>event.action==='update_source').after).toMatchObject({actor_id:f.principal.principalId,reason:input.reason,installed_document_version:2});
});

it('installs later additions as drafts, defers one release only, and explicitly deletes and restores a source',async()=>{
  const f=await fixture(),db=getDb();
  await operateBundledEntry(f.principal,f.key,'baseline',f.operation('keep_current'));
  expect(f.detail()).toMatchObject({update_deferred:true,current_version:1});await f.seed();expect(f.detail().update_deferred).toBe(true);
  f.entries[0].markdown=f.entries[0].markdown.replace('14일','21일');f.write();await f.seed();expect(f.detail().update_deferred).toBe(false);
  await operateBundledEntry(f.principal,f.key,'new-entry',f.operation('install_source','new-entry'));
  expect(db.prepare('SELECT status FROM materialized_pages WHERE id=?').get(f.page('new-entry'))!.status).toBe('draft');
  const sourceEvidence=JSON.parse(db.prepare('SELECT evidence_ids_json FROM materialized_pages WHERE id=?').get(f.page('new-entry'))!.evidence_ids_json as string)[0];
  const remove=f.operation('delete_source','new-entry');
  const removed=await operateBundledEntry(f.principal,f.key,'new-entry',remove);
  await f.seed();recoverInterruptedWork();expect(f.detail('new-entry').source_deleted).toBe(true);
  expect(f.detail('new-entry').page.body.sections.join(' ')).toContain('새 자료는 아직 검토하지 않았다.');
  expect(evidenceVisible(f.scope,sourceEvidence)).toBe(false);expect(evidenceReadableForReview(f.scope,sourceEvidence)).toBe(true);
  expect(materializedPageEvidenceAvailable(f.scope.tenantId,db.prepare('SELECT * FROM materialized_pages WHERE id=?').get(f.page('new-entry'))!)).toBe(false);
  const access=db.prepare('SELECT * FROM deleted_evidence_access WHERE evidence_id=?').get(sourceEvidence)!;
  expect(Object.keys(access)).not.toContain('quote');
  db.prepare("UPDATE documents SET security_label='restricted' WHERE id=?").run(f.doc('new-entry'));
  expect(evidenceReadableForReview(f.scope,sourceEvidence)).toBe(false);
  expect(()=>f.detail('new-entry')).toThrow('기본 자료 항목을 찾을 수 없습니다.');
  db.prepare("UPDATE documents SET security_label='public' WHERE id=?").run(f.doc('new-entry'));
  expect(await operateBundledEntry(f.principal,f.key,'new-entry',remove)).toEqual(removed);
  await expect(operateBundledEntry(f.principal,f.key,'new-entry',f.operation('update_source','new-entry'))).rejects.toMatchObject({code:'BUNDLED_ACTION_CONFLICT'});
  const restored=await operateBundledEntry(f.principal,f.key,'new-entry',f.operation('restore_source','new-entry'));
  expect(restored.version).toBe(2);expect(f.detail('new-entry').source_deleted).toBe(false);
  expect(f.detail('new-entry').page).toMatchObject({status:'draft',stale:true});
  expect(db.prepare('SELECT status FROM materialized_pages WHERE id=?').get(f.page('new-entry'))!.status).toBe('draft');
  expect(db.prepare('SELECT current_version FROM documents WHERE id=?').get(f.doc('neighbor'))!.current_version).toBe(1);
});

it('rejects a Wiki edit during ingestion without committing source or audit state, and prevents generic job retry from bypassing its guard',async()=>{
  const f=await fixture(),db=getDb(),input=f.operation('update_source');
  const pending=operateBundledEntry(f.principal,f.key,'baseline',input);
  db.prepare("UPDATE materialized_pages SET summary='검토 중 추가한 메모' WHERE id=?").run(f.page());
  await expect(pending).rejects.toMatchObject({code:'BUNDLED_REVISION_CONFLICT'});
  expect(f.detail().current_version).toBe(1);
  expect(db.prepare('SELECT count(*) AS n FROM bundled_entry_operations WHERE pack_key=?').get(f.key)!.n).toBe(0);
  const failed=db.prepare("SELECT id FROM jobs WHERE tenant_id=? AND status='failed' AND json_extract(checkpoint_json,'$.input.documentId')=? ORDER BY created_at DESC LIMIT 1").get(f.scope.tenantId,f.doc())!;
  await expect(retryIngestJob(failed.id as string,f.scope.tenantId,f.principal.principalId,f.scope)).rejects.toMatchObject({code:'JOB_CALLER_RETRY_REQUIRED'});
  await operateBundledEntry(f.principal,f.key,'baseline',f.operation('update_source'));
  expect(f.detail().current_version).toBe(2);
});

it('enforces human curator access, current ACL and request shape through REST',async()=>{
  const f=await fixture(),app=createApp(),url=`/api/v1/bundled-packs/${f.key}/entries/baseline/operations`;
  const headers={'x-principal-id':f.principal.principalId,'x-roles':'knowledge-curator','x-collections':f.collectionId,'x-clearance':'public','x-projects':'prj_atlas,prj_portable'};
  await request(app).post(url).set({...headers,'x-roles':'employee'}).set('idempotency-key',crypto.randomUUID()).send(f.operation('update_source')).expect(403);
  await request(app).post(url).set({...headers,'x-collections':'another'}).set('idempotency-key',crypto.randomUUID()).send(f.operation('update_source')).expect(404);
  await request(app).post(url).set(headers).set('idempotency-key',crypto.randomUUID()).send({...f.operation('update_source'),force:true}).expect(400);
  await expect(operateBundledEntry({...f.principal,agent:{connectionId:'fake',ownerId:f.principal.principalId,scopes:['knowledge:propose'],credentialId:'fake'}},f.key,'baseline',f.operation('update_source'))).rejects.toMatchObject({status:403});
  const latest=(await request(app).get(`/api/v1/bundled-packs/${f.key}/entries/baseline`).set(headers).expect(200)).body;
  const applied=await request(app).post(url).set(headers).set('idempotency-key',crypto.randomUUID()).send(f.operation('update_source','baseline',{revision:latest.revision}));
  expect(applied.body).not.toHaveProperty('code');expect(applied.status).toBe(200);
  expect(f.detail().current_version).toBe(2);
});

it('versions a title-only replacement even when its original bytes are unchanged',async()=>{
  const f=await fixture();f.entries[0].markdown=f.entries[0].markdown.replace('14일','7일');f.entries[0].title='검토로 고친 원문 제목';f.write();await f.seed();
  await operateBundledEntry(f.principal,f.key,'baseline',f.operation('update_source'));
  expect(f.detail()).toMatchObject({current_version:2,current:{title:'검토로 고친 원문 제목'}});
});

it('rolls back the source version if recording its compound operation fails',async()=>{
  const f=await fixture(),db=getDb(),before=f.detail(),input=f.operation('update_source');
  db.exec("CREATE TEMP TRIGGER fail_bundled_record BEFORE INSERT ON bundled_entry_operations BEGIN SELECT RAISE(ABORT,'fixture operation record failure'); END");
  try{await expect(operateBundledEntry(f.principal,f.key,'baseline',input)).rejects.toThrow('fixture operation record failure');}
  finally{db.exec('DROP TRIGGER fail_bundled_record');}
  expect(f.detail().current).toEqual(before.current);expect(f.detail().page).toEqual(before.page);
  expect(db.prepare('SELECT count(*) AS n FROM document_versions WHERE document_id=?').get(f.doc())!.n).toBe(1);
  expect(db.prepare('SELECT count(*) AS n FROM bundled_entry_operations WHERE pack_key=?').get(f.key)!.n).toBe(0);
});

it('keeps the original destination for a new entry when existing sources move elsewhere',async()=>{
  const f=await fixture(),db=getDb();
  db.prepare('UPDATE documents SET collection_id=? WHERE collection_id=?').run('col_product',f.collectionId);
  await operateBundledEntry(f.principal,f.key,'new-entry',f.operation('install_source','new-entry'));
  expect(db.prepare('SELECT collection_id FROM documents WHERE id=?').get(f.doc('new-entry'))!.collection_id).toBe(f.collectionId);
});

it('rechecks a local curator account immediately before committing',async()=>{
  const f=await fixture(),db=getDb(),principal={...f.principal,principalId:`operator-${crypto.randomUUID()}`},at=new Date().toISOString();
  db.prepare(`INSERT INTO local_users(id,tenant_id,username,email,display_name,password_hash,roles_json,collection_ids_json,project_ids_json,clearance,status,created_at,updated_at)
    VALUES (?,?,?,?,?,'fixture-no-login',?,?,?,'public','active',?,?)`).run(principal.principalId,principal.tenantId,principal.principalId,`${principal.principalId}@test.invalid`,'Fixture',JSON.stringify(principal.roles),JSON.stringify(principal.collectionIds),'[]',at,at);
  config.authMode='local';
  try {
    const detail=readBundledEntry(principal,AuthorizationService.resolveScope(principal),f.key,'baseline');
    const pending=operateBundledEntry(principal,f.key,'baseline',f.operation('update_source','baseline',{revision:detail.revision}));
    db.prepare("UPDATE local_users SET status='disabled' WHERE id=?").run(principal.principalId);
    await expect(pending).rejects.toMatchObject({code:'ACCOUNT_UNAVAILABLE',status:403});
    expect(f.detail().current_version).toBe(1);
  }finally{db.prepare('DELETE FROM local_users WHERE id=?').run(principal.principalId);}
});

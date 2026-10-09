import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { afterEach, expect, it, vi } from 'vitest';
import { config } from './config.js';
import { getDb, closeDb } from './db.js';
import { seedBundledWiki } from './bundled-wiki-seed.js';
import { previewBundledSourceMerge } from './bundled-source-merge.js';
import { operateBundledEntry } from './bundled-pack-operations.js';
import { readBundledEntry } from './bundled-pack-review.js';
import { AuthorizationService } from './authz.js';
import { ingestDocument, retryIngestJob } from './ingest.js';
import { adapterRegistry } from './adapters.js';
import { createApp } from './app.js';
import { sha256, stableId } from './id.js';
import type { Principal } from '../shared/types.js';

const rootBefore=config.rootDir,temporary:string[]=[];
afterEach(()=>{config.rootDir=rootBefore;vi.restoreAllMocks();for(const root of temporary.splice(0))fs.rmSync(root,{recursive:true,force:true});});
async function fixture() {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'paikp-source-merge-'));temporary.push(root);config.rootDir=root;
  const key=`merge-${crypto.randomUUID()}`,collectionId=`col_${key}`,folder=path.join(root,'packs',key);fs.mkdirSync(folder,{recursive:true});
  const entry={key:'baseline',title:`기준 ${key}`,markdown:`# 기준 ${key}\r\n\r\n점검 간격은 7일이다.\r\n\r\n## 현장 메모\r\n기본 안내입니다.`};
  const seed=async()=>{fs.writeFileSync(path.join(folder,'document-pack.json'),JSON.stringify({format:'document-pack@1',mode:'import',name:key,collection_id:collectionId,security_label:'public',documents:[entry]}));
    await seedBundledWiki({key,collectionId,collectionName:key,categoryId:`cat_${key}`,description:'source merge fixture',domain:'General',author:'Fixture'});};
  await seed();
  const principal:Principal={tenantId:config.defaultTenant,principalId:'merge-operator',displayName:'Operator',roles:['knowledge-curator'],collectionIds:[collectionId],projectIds:[],clearance:'public',locale:'ko-KR'};
  const scope=AuthorizationService.resolveScope(principal),doc=stableId('doc',`${scope.tenantId}:${key}:baseline`),page=stableId('page',`${scope.tenantId}:${key}:baseline`);
  const detail=()=>readBundledEntry(principal,scope,key,'baseline'),preview=()=>previewBundledSourceMerge(principal,scope,key,'baseline');
  const edit=async(markdown:string,title=entry.title)=>ingestDocument({tenantId:scope.tenantId,principalId:scope.principalId,actingPrincipal:principal,accessScope:scope,documentId:doc,
    expectedVersion:detail().current_version,title,filename:'baseline.md',mimeType:'text/markdown',buffer:Buffer.from(markdown),collectionId,securityLabel:'public'});
  const input=(extra:Record<string,unknown>={})=>({action:'merge_source',revision:detail().revision,reason:'이전 배포본과 사용자 수정을 비교해 병합합니다.',request_key:crypto.randomUUID(),resolutions:{},...extra});
  const apply=(value=input())=>operateBundledEntry(principal,key,'baseline',value);
  const headers={'x-principal-id':principal.principalId,'x-roles':'knowledge-curator','x-collections':collectionId,'x-clearance':'public','x-projects':''};
  const url=`/api/v1/bundled-packs/${key}/entries/baseline`;
  return {key,entry,collectionId,seed,principal,scope,doc,page,detail,preview,edit,input,apply,headers,url};
}

it('keeps local source edits over successive releases, replays once after reopening, and preserves Wiki and unreviewed provenance',async()=>{
  const f=await fixture(),initial=f.entry.markdown;
  await f.edit(initial.replace('기본 안내입니다.','개인 현장 기록입니다.'));
  f.entry.markdown=initial.replace('7일','14일');await f.seed();
  const plan=f.preview(),pageBefore=getDb().prepare('SELECT * FROM materialized_pages WHERE id=?').get(f.page)!;
  expect(plan).toMatchObject({conflicts:0,wiki_preserved:true,fact_verified:false});
  expect(plan.fields.markdown.merged).toBe(f.entry.markdown.replace('기본 안내입니다.','개인 현장 기록입니다.'));
  const input=f.input(),[result,replay]=await Promise.all([f.apply(input),f.apply(input)]);
  expect(replay).toEqual(result);expect(result).toMatchObject({version:3,state:'customized',merge:{fact_verified:false}});
  closeDb();expect(await f.apply(input)).toEqual(result);
  expect(getDb().prepare('SELECT * FROM materialized_pages WHERE id=?').get(f.page)).toEqual(pageBefore);
  expect(getDb().prepare('SELECT content_origin,trust_level FROM source_provenance WHERE document_id=? ORDER BY captured_at DESC LIMIT 1').get(f.doc)).toMatchObject({content_origin:'unknown',trust_level:'unreviewed'});
  expect(JSON.parse(String(getDb().prepare('SELECT source_baseline_json FROM bundled_seed_entries WHERE document_id=?').get(f.doc)!.source_baseline_json)).markdown).toBe(f.entry.markdown);
  f.entry.markdown=f.entry.markdown.replace('14일','21일');await f.seed();
  expect(f.preview().fields.markdown.merged).toBe(f.entry.markdown.replace('기본 안내입니다.','개인 현장 기록입니다.'));
  await f.apply();expect(f.detail().current_version).toBe(4);expect(f.detail().current.normalized_content).toContain('개인 현장 기록');
  expect(getDb().prepare('SELECT count(*) AS n FROM bundled_entry_operations WHERE pack_key=?').get(f.key)!.n).toBe(2);
});

it('requires all body/title conflicts, accepts explicit manual text, and binds choices to the reviewed release',async()=>{
  const f=await fixture();await f.edit(f.entry.markdown.replace('7일','10일'),'사용자 제목');
  f.entry.markdown=f.entry.markdown.replace('7일','14일');f.entry.title='새 배포 제목';await f.seed();
  const plan=f.preview();expect(plan.conflicts).toBe(2);
  await expect(f.apply()).rejects.toMatchObject({code:'BUNDLED_MERGE_UNRESOLVED'});
  await expect(f.apply(f.input({resolutions:{'title-1':{choice:'current'},'markdown-1':{choice:'available'},'markdown-2':{choice:'current'}}}))).rejects.toMatchObject({code:'BUNDLED_RESOLUTION_INVALID'});
  const input=f.input({resolutions:{'title-1':{choice:'current'},'markdown-1':{choice:'manual',text:'점검 간격은 현장 조건에 따라 검토한다.\r\n'}}});
  const result=await f.apply(input);expect(result.version).toBe(3);
  expect(f.detail().current).toMatchObject({title:'사용자 제목'});expect(f.detail().current.normalized_content).toContain('현장 조건에 따라');
  await expect(f.apply({...input,reason:'동일 키를 다른 판단 근거로 바꿉니다.'})).rejects.toMatchObject({code:'REQUEST_KEY_CONFLICT'});
  const stale=f.input();f.entry.markdown+='새 단락입니다.\r\n';await f.seed();
  await expect(f.apply(stale)).rejects.toMatchObject({code:'BUNDLED_REVISION_CONFLICT'});
});

it('recovers only a hash-matched legacy release baseline and refuses unavailable or corrupt baselines',async()=>{
  const f=await fixture(),db=getDb(),old=f.entry.markdown;
  db.prepare('UPDATE bundled_seed_entries SET source_baseline_json=NULL WHERE document_id=?').run(f.doc);
  f.entry.markdown=old.replace('7일','14일');await f.seed();
  expect(f.preview().baseline.markdown).toBe(old);
  db.prepare('UPDATE bundled_seed_entries SET source_baseline_json=NULL WHERE document_id=?').run(f.doc);
  expect(()=>f.preview()).toThrow('확인 가능한 이전 배포본');
  await expect(f.apply()).rejects.toMatchObject({code:'BUNDLED_BASELINE_UNAVAILABLE'});
  db.prepare('UPDATE bundled_seed_entries SET source_baseline_json=? WHERE document_id=?').run(JSON.stringify({title:'invented',markdown:old}),f.doc);
  expect(()=>f.preview()).toThrow('확인 가능한 이전 배포본');
  db.prepare('UPDATE bundled_seed_entries SET source_baseline_json=?,available_hash=? WHERE document_id=?').run(JSON.stringify({title:f.entry.title,markdown:old}),'b'.repeat(64),f.doc);
  expect(()=>f.preview()).toThrow('배포 자료의 해시');
  expect(f.detail().current_version).toBe(1);
});

it('rechecks title, Wiki, upstream and fragment access before the compound commit',async()=>{
  for(const mutation of ['title','wiki','upstream','fragment'] as const) {
    const f=await fixture();f.entry.markdown=f.entry.markdown.replace('7일','14일');await f.seed();
    const pending=f.apply();
    if(mutation==='title')getDb().prepare("UPDATE documents SET title='검토 중 제목 수정' WHERE id=?").run(f.doc);
    if(mutation==='wiki')getDb().prepare("UPDATE materialized_pages SET summary='검토 중 메모 수정' WHERE id=?").run(f.page);
    if(mutation==='upstream')getDb().prepare('UPDATE bundled_seed_entries SET available_hash=? WHERE document_id=?').run('f'.repeat(64),f.doc);
    if(mutation==='fragment')getDb().prepare("UPDATE fragments SET security_label='restricted' WHERE document_id=?").run(f.doc);
    await expect(pending).rejects.toMatchObject(mutation==='fragment'?{status:404}:{code:'BUNDLED_REVISION_CONFLICT'});
    expect(getDb().prepare('SELECT current_version FROM documents WHERE id=?').get(f.doc)!.current_version).toBe(1);
    expect(getDb().prepare('SELECT count(*) AS n FROM bundled_entry_operations WHERE pack_key=?').get(f.key)!.n).toBe(0);
  }
});

it('rolls back source, merge baseline and receipt together and requires a fresh guarded caller retry',async()=>{
  const f=await fixture();f.entry.markdown=f.entry.markdown.replace('7일','14일');await f.seed();
  const db=getDb(),before=db.prepare('SELECT * FROM bundled_seed_entries WHERE document_id=?').get(f.doc),input=f.input();
  db.exec("CREATE TEMP TRIGGER fail_source_merge BEFORE INSERT ON bundled_entry_operations BEGIN SELECT RAISE(ABORT,'fixture merge rollback'); END");
  try{await expect(f.apply(input)).rejects.toThrow('fixture merge rollback');}finally{db.exec('DROP TRIGGER fail_source_merge');}
  expect(db.prepare('SELECT * FROM bundled_seed_entries WHERE document_id=?').get(f.doc)).toEqual(before);expect(f.detail().current_version).toBe(1);
  const job=db.prepare("SELECT id FROM jobs WHERE status='failed' AND json_extract(checkpoint_json,'$.input.documentId')=? ORDER BY created_at DESC LIMIT 1").get(f.doc)!;
  await expect(retryIngestJob(String(job.id),f.scope.tenantId,f.scope.principalId,f.scope)).rejects.toMatchObject({code:'JOB_CALLER_RETRY_REQUIRED'});
  expect((await f.apply(input)).version).toBe(2);
});

it('rejects changed original bytes, non-text sources, deleted entries and oversized results',async()=>{
  const f=await fixture(),db=getDb(),store=adapterRegistry.resolve('objectStore'),read=vi.spyOn(store,'read');
  read.mockReturnValue(Buffer.from('changed original'));expect(()=>f.preview()).toThrow('원본 파일의 해시');read.mockRestore();
  db.prepare("UPDATE documents SET mime_type='application/pdf' WHERE id=?").run(f.doc);expect(()=>f.preview()).toThrow('Markdown 또는 일반 텍스트');
  db.prepare("UPDATE documents SET mime_type='text/markdown' WHERE id=?").run(f.doc);
  await f.edit(f.entry.markdown.replace('7일','10일'));f.entry.markdown=f.entry.markdown.replace('7일','14일');await f.seed();
  await expect(f.apply(f.input({resolutions:{'markdown-1':{choice:'manual',text:'x'.repeat(1_000_001)}}}))).rejects.toMatchObject({code:'INVALID_ARGUMENT'});
  db.prepare("UPDATE materialized_pages SET status='deleted' WHERE id=?").run(f.page);
  await expect(f.apply()).rejects.toMatchObject({code:'BUNDLED_ACTION_CONFLICT'});
  expect(f.detail().current_version).toBe(2);
});

it('exposes a read-only REST preview and enforces scope, shape and merge choices through the operation endpoint',async()=>{
  const f=await fixture(),app=createApp();await f.edit(f.entry.markdown.replace('7일','10일'));f.entry.markdown=f.entry.markdown.replace('7일','14일');await f.seed();
  const baseline=f.detail().revision;
  const preview=(await request(app).get(`${f.url}/merge`).set(f.headers).expect(200)).body;
  const spec=JSON.parse(fs.readFileSync(config.openApiPath,'utf8')),ajv=new Ajv2020({strict:false,validateFormats:false});
  const validatePlan=ajv.compile({$ref:'#/components/schemas/BundledSourceMergePlan',components:spec.components});
  expect(validatePlan(preview),JSON.stringify(validatePlan.errors)).toBe(true);
  const validateInput=ajv.compile({...spec.paths['/bundled-packs/{key}/entries/{entryKey}/operations'].post.requestBody.content['application/json'].schema,components:spec.components});
  expect(validateInput(f.input())).toBe(true);
  for(const resolutions of [null,[],{'markdown-1':{choice:'current',text:'ignored'}},{'markdown-1':{choice:'manual'}}])expect(validateInput(f.input({resolutions}))).toBe(false);
  expect(preview.conflicts).toBe(1);expect(f.detail().revision).toBe(baseline);
  await request(app).get(`${f.url}/merge`).set({...f.headers,'x-roles':'employee'}).expect(403);
  await request(app).get(`${f.url}/merge`).set({...f.headers,'x-collections':'another'}).expect(404);
  await request(app).get(`${f.url}/merge?force=true`).set(f.headers).expect(400);
  const post=(body:unknown)=>request(app).post(`${f.url}/operations`).set(f.headers).set('idempotency-key',crypto.randomUUID()).send(body);
  await post(f.input({revision:preview.revision})).expect(409);
  await post(f.input({revision:preview.revision,resolutions:null})).expect(400);
  await post(f.input({revision:preview.revision,resolutions:{'markdown-1':{choice:'current',text:'ignored'}}})).expect(400);
  await post(f.input({revision:preview.revision,resolutions:{'markdown-1':{choice:'available'}},verified:true})).expect(400);
  await post(f.input({revision:preview.revision,resolutions:{'markdown-1':{choice:'available'}}})).expect(200);
  const ledger=getDb().prepare('SELECT source_baseline_json,installed_hash FROM bundled_seed_entries WHERE document_id=?').get(f.doc)!;
  expect(sha256(String(ledger.source_baseline_json))).toBe(ledger.installed_hash);
});

it('keeps manual source text out of receipts and history after current or historical fragment access is revoked',async()=>{
  const f=await fixture(),db=getDb();await f.edit(f.entry.markdown.replace('7일','10일'));f.entry.markdown=f.entry.markdown.replace('7일','14일');await f.seed();
  const text='구역별 조건은 상세 원문에서 확인한다.\r\n',input=f.input({resolutions:{'markdown-1':{choice:'manual',text}}}),result=await f.apply(input);
  expect(result.merge.resolutions['markdown-1']).toEqual({choice:'manual',text_hash:sha256(text),characters:text.length});
  db.prepare("UPDATE fragments SET security_label='restricted' WHERE document_id=? AND version_id=(SELECT id FROM document_versions WHERE document_id=? AND version=3)").run(f.doc,f.doc);
  expect(f.detail().current).toBeNull();expect(JSON.stringify(f.detail())).not.toContain(text.trim());
  expect(JSON.stringify(await f.apply(input))).not.toContain(text.trim());
  expect(String(db.prepare("SELECT after_json FROM bundled_seed_events WHERE pack_key=? AND action='merge_source'").get(f.key)!.after_json)).not.toContain(text.trim());
  db.prepare("UPDATE fragments SET security_label='public' WHERE document_id=?").run(f.doc);
  await f.edit(f.entry.markdown.replace('14일','21일'));
  db.prepare("UPDATE fragments SET security_label='restricted' WHERE document_id=? AND version_id=(SELECT id FROM document_versions WHERE document_id=? AND version=3)").run(f.doc,f.doc);
  expect(f.detail().current).not.toBeNull();expect(()=>f.preview()).toThrow('현재 접근 범위');
});

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import {Ajv2020} from 'ajv/dist/2020.js';
import {afterEach,expect,it,vi} from 'vitest';
import {config} from './config.js';
import {getDb,closeDb} from './db.js';
import {seedBundledWiki} from './bundled-wiki-seed.js';
import {previewBundledWikiMerge} from './bundled-wiki-merge.js';
import {readBundledEntry} from './bundled-pack-review.js';
import {AuthorizationService} from './authz.js';
import {getKnowledgeChange,rollbackKnowledgeChange,submitKnowledgeChange} from './knowledge-changes.js';
import {factVerifier,suggestExactClaims,verifyProposedClaims} from './fact-verifier.js';
import {getSourceProvenance,reviewSourceProvenance} from './source-provenance.js';
import {ingestDocument} from './ingest.js';
import {createAgentConnection,authenticateAgentToken} from './agent-auth.js';
import {createApp} from './app.js';
import {id,nowIso,sha256,stableId} from './id.js';
import type {Principal} from '../shared/types.js';
import {wikiContent,wikiSections} from '../shared/bundled-wiki.js';

const before={root:config.rootDir,mode:config.authMode},temporary:string[]=[];
afterEach(()=>{config.rootDir=before.root;config.authMode=before.mode;vi.restoreAllMocks();for(const root of temporary.splice(0))fs.rmSync(root,{recursive:true,force:true});});
async function fixture() {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'paikp-wiki-merge-'));temporary.push(root);config.rootDir=root;config.authMode='local';
  const key=`wm-${crypto.randomUUID()}`,collectionId=`col_${key}`,folder=path.join(root,'packs',key);fs.mkdirSync(folder,{recursive:true});
  const title=`운영 기준 ${key}`,interval=(n:number)=>`${key} 점검 간격은 ${n}일이다.`,note=`${key} 작업 기록을 현장에 보관한다.`,department=`${key} 담당 부서는 운영팀이다.`;
  const content=(n:number)=>`# ${title}\n\n${interval(n)}\n\n${department}`;
  const entry={key:'equipment',title,markdown:content(7)};
  const seed=async()=>{fs.writeFileSync(path.join(folder,'document-pack.json'),JSON.stringify({format:'document-pack@1',mode:'import',name:key,collection_id:collectionId,security_label:'public',documents:[entry]}));
    await seedBundledWiki({key,collectionId,collectionName:key,categoryId:`cat_${key}`,description:'Wiki merge fixture',domain:'General',author:'Fixture'});};
  await seed();
  const principal:Principal={tenantId:config.defaultTenant,principalId:id('wikicurator'),displayName:'검수자',roles:['employee','knowledge-curator'],collectionIds:[collectionId],projectIds:[],clearance:'public',locale:'ko-KR'};
  getDb().prepare(`INSERT INTO local_users (id,tenant_id,username,email,display_name,password_hash,roles_json,collection_ids_json,project_ids_json,clearance,status,created_at,updated_at)
    VALUES (?,?,?,?,?,'test-only',?,?,'[]','public','active',?,?)`).run(principal.principalId,principal.tenantId,principal.principalId,`${principal.principalId}@example.test`,principal.displayName,JSON.stringify(principal.roles),JSON.stringify(principal.collectionIds),nowIso(),nowIso());
  const scope=AuthorizationService.resolveScope(principal),doc=stableId('doc',`${scope.tenantId}:${key}:equipment`),page=stableId('page',`${scope.tenantId}:${key}:equipment`);
  const current=()=>getDb().prepare('SELECT * FROM materialized_pages WHERE id=?').get(page)!;
  const ledger=()=>getDb().prepare('SELECT * FROM bundled_seed_entries WHERE document_id=?').get(doc)!;
  const edit=(markdown:string,summary=title)=>getDb().prepare("UPDATE materialized_pages SET body_json=?,summary=?,status='draft',source_snapshot=?,updated_at=? WHERE id=?")
    .run(JSON.stringify({sections:[markdown],editor_note:'preserve-format'}),summary,sha256(markdown+summary),nowIso(),page);
  const preview=(resolutions:Record<string,unknown>={})=>previewBundledWikiMerge(principal,scope,key,'equipment',{resolutions});
  const review=()=>reviewSourceProvenance(principal,scope,doc,{revision:getSourceProvenance(scope,doc)!.revision,reason:'수집한 원문과 작성 주체를 직접 확인했습니다.',content_origin:'human',source_class:'primary',trust_level:'verified'});
  const prove=async(markdown:string)=>{const result=await ingestDocument({tenantId:scope.tenantId,principalId:scope.principalId,actingPrincipal:principal,accessScope:scope,documentId:doc,
    expectedVersion:Number(getDb().prepare('SELECT current_version FROM documents WHERE id=?').get(doc)!.current_version),title,filename:'proof.md',mimeType:'text/markdown',buffer:Buffer.from(markdown),collectionId,securityLabel:'public'});review();return result;};
  const release=async(n=14)=>{entry.markdown=content(n);await seed();await prove(`${entry.markdown}\n\n${note}`);};
  const proposal=(plan=preview())=>({target_type:'wiki',target_id:plan.target_id,base_revision:plan.base_revision,claims:plan.claims,request_key:crypto.randomUUID(),
    ...(plan.required_as_of?{as_of:plan.required_as_of}:{}),bundled_update:{pack_key:key,entry_key:'equipment',revision:plan.revision,resolutions:plan.resolutions}});
  const apply=(input=proposal())=>submitKnowledgeChange(principal,scope,input);
  const agent=(write=true)=>{const credentials=createAgentConnection(principal,{name:'Wiki remote agent',scopes:['knowledge:read',...(write?['knowledge:propose']:[])]}),remote=authenticateAgentToken(credentials.access_token);return {...credentials,principal:remote,scope:AuthorizationService.resolveScope(remote)};};
  return {key,title,interval,note,department,content,entry,seed,principal,scope,doc,page,current,ledger,edit,preview,prove,release,proposal,apply,agent};
}

it('publishes a verified merge once, preserves local content and category, and rolls back both Wiki and upstream baseline',async()=>{
  const f=await fixture();f.edit(`${f.content(7)}\n\n${f.note}`);await f.release();
  const plan=f.preview(),old=f.current(),oldLedger=f.ledger(),source=getDb().prepare('SELECT * FROM documents WHERE id=?').get(f.doc);
  expect(plan).toMatchObject({conflicts:0,unmatched_texts:[],fact_verified:false});expect(plan.content!.markdown).toContain(f.note);
  const input=f.proposal(plan),[result,replay]=await Promise.all([f.apply(input),f.apply(input)]);
  expect(result.status,JSON.stringify(result.verification)).toBe('applied');expect(replay).toEqual(result);
  expect(f.current()).toMatchObject({status:'published',stale:0,category_id:old.category_id,generator_version:'verified-change@1.0.0'});
  expect(JSON.parse(String(f.current().body_json))).toEqual({sections:[`${f.content(14)}\n\n${f.note}`],editor_note:'preserve-format'});
  expect(getDb().prepare('SELECT * FROM documents WHERE id=?').get(f.doc)).toEqual(source);
  expect(f.ledger().wiki_baseline_hash).toBe(f.ledger().wiki_available_hash);
  closeDb();expect(await f.apply(input)).toEqual(result);
  expect(getDb().prepare('SELECT count(*) AS n FROM bundled_wiki_changes WHERE change_id=?').get(result.id)!.n).toBe(1);
  const rolled=await rollbackKnowledgeChange(f.principal,f.scope,result.id);expect(rolled.status).toBe('rolled_back');
  expect(f.current().body_json).toBe(old.body_json);expect(f.current().status).toBe('draft');
  expect(f.ledger().wiki_baseline_hash).toBe(oldLedger.wiki_baseline_hash);expect(readBundledEntry(f.principal,f.scope,f.key,'equipment').wiki_update_available).toBe(true);
});

it('keeps the accepted upstream baseline separate from the local Wiki over successive releases',async()=>{
  const f=await fixture();f.edit(`${f.content(7)}\n\n${f.note}`);await f.release();expect((await f.apply()).status).toBe('applied');
  await f.release(21);const plan=f.preview();expect(plan.content!.markdown).toBe(`${f.content(21)}\n\n${f.note}`);
  expect(plan.baseline.markdown).not.toContain(f.note);expect((await f.apply(f.proposal(plan))).status).toBe('applied');
});

it('holds unresolved edits and verifies manual resolutions against the complete merged body',async()=>{
  const f=await fixture();f.edit(`${f.content(10)}\n\n${f.note}`);await f.release();
  const initial=f.preview();expect(initial.conflicts).toBe(1);const old=f.current();
  expect((await f.apply(f.proposal(initial))).verification.hold_reasons).toContain('BUNDLED_MERGE_UNRESOLVED');expect(f.current()).toEqual(old);
  const text=`${f.interval(14)}\n`,plan=f.preview({'markdown-1':{choice:'manual',text}});
  expect(plan.unmatched_texts).toEqual([]);expect((await f.apply(f.proposal(plan))).status).toBe('applied');
  expect(wikiContent(f.current() as any).markdown).toContain(f.note);
  expect(()=>f.preview({'markdown-2':{choice:'current'}})).toThrow('현재 비교에 없는');
});

it('never publishes unclaimed body or summary text, including an empty claim list',async()=>{
  for(const where of ['body','summary','empty'] as const){
    const f=await fixture();await f.release();const unsupported=`${f.key} 안전 검토는 필요하지 않다.`;
    f.edit(where==='body'?`${f.content(7)}\n\n${unsupported}`:f.content(7),where==='summary'?unsupported:f.title);
    const plan=f.preview(),old=f.current(),input=f.proposal(plan);if(where==='empty')input.claims=[];
    const verifier=vi.spyOn(factVerifier,'verify'),result=await f.apply(input);
    expect(result.status).toBe('held');expect(result.verification.hold_reasons).toContain('BUNDLED_WIKI_UNGROUNDED_TEXT');expect(f.current()).toEqual(old);expect(verifier).not.toHaveBeenCalled();verifier.mockRestore();
  }
});

it('holds ungrounded titles and mismatched page time rather than silently replacing editorial metadata',async()=>{
  const f=await fixture();await f.release();f.entry.title='증명되지 않은 변경 제목';await f.seed();
  expect((await f.apply()).verification.hold_reasons).toContain('TITLE_NOT_GROUNDED');
  f.entry.title=f.title;await f.seed();
  expect((await f.apply({...f.proposal(),as_of:'2020-01-01T00:00:00.000Z'})).verification.hold_reasons).toContain('BUNDLED_WIKI_TIME_MISMATCH');
  const page=f.current();getDb().prepare('UPDATE materialized_pages SET body_json=? WHERE id=?').run(JSON.stringify({...JSON.parse(String(page.body_json)),as_of:'2020-01-01T00:00:00.000Z'}),f.page);
  const input=f.proposal();delete input.as_of;
  expect((await f.apply(input)).verification.hold_reasons).toContain('BUNDLED_WIKI_TIME_MISMATCH');
});

it('rechecks page, release, proof and account changes after asynchronous verification',async()=>{
  for(const mutation of ['page','release','proof','account'] as const){
    const f=await fixture();await f.release();const initial=f.ledger().wiki_baseline_hash;
    vi.spyOn(factVerifier,'verify').mockImplementationOnce(async(scope,claims,asOf)=>{const result=verifyProposedClaims(scope,claims,asOf);
      if(mutation==='page')f.edit(f.content(10));
      if(mutation==='release'){f.entry.markdown=f.content(21);await f.seed();}
      if(mutation==='proof')getDb().prepare("UPDATE source_provenance SET trust_level='disputed' WHERE document_id=?").run(f.doc);
      if(mutation==='account')getDb().prepare("UPDATE local_users SET status='disabled' WHERE id=?").run(f.principal.principalId);
      return result;});
    const result=await f.apply();expect(result.status,mutation).toBe('held');expect(f.ledger().wiki_baseline_hash).toBe(initial);
    expect(getDb().prepare('SELECT count(*) AS n FROM bundled_wiki_changes WHERE change_id=?').get(result.id)!.n).toBe(0);vi.restoreAllMocks();
  }
});

it('rolls back all publication writes when recording the merge receipt fails and supports the same-key retry',async()=>{
  const f=await fixture();await f.release();const db=getDb(),old=f.current(),oldLedger=f.ledger(),input=f.proposal();
  db.exec("CREATE TEMP TRIGGER fail_wiki_merge BEFORE INSERT ON bundled_wiki_changes BEGIN SELECT RAISE(ABORT,'fixture atomic wiki'); END");
  try{await expect(f.apply(input)).rejects.toThrow('fixture atomic wiki');}finally{db.exec('DROP TRIGGER fail_wiki_merge');}
  expect(f.current()).toEqual(old);expect(f.ledger()).toEqual(oldLedger);
  expect((await f.apply(input)).status).toBe('applied');
});

it('recovers only an authentic seed revision and skips corrupt historical rows',async()=>{
  const f=await fixture(),db=getDb();f.edit(`${f.content(7)}\n\n${f.note}`);
  db.prepare('UPDATE bundled_seed_entries SET wiki_baseline_json=NULL,wiki_baseline_hash=NULL,wiki_baseline_access_json=NULL WHERE document_id=?').run(f.doc);
  db.prepare('INSERT INTO page_revisions VALUES (?,?,?,?,?,?)').run(id('rev'),f.scope.tenantId,f.page,'malformed',f.scope.principalId,nowIso());
  await f.release();expect(f.preview().baseline.markdown).toBe(f.content(7));
  db.prepare('DELETE FROM page_revisions WHERE page_id=?').run(f.page);
  db.prepare('UPDATE bundled_seed_entries SET wiki_baseline_json=NULL,wiki_baseline_hash=NULL WHERE document_id=?').run(f.doc);
  await f.seed();expect(()=>f.preview()).toThrow('확인 가능한');
});

it('filters untrusted and inaccessible candidate sources and retains historical ACLs for held and applied changes',async()=>{
  const f=await fixture();await f.release();expect(f.preview().claims.length).toBeGreaterThan(0);
  const db=getDb();db.prepare("UPDATE source_provenance SET trust_level='unreviewed' WHERE document_id=?").run(f.doc);expect(f.preview().claims).toEqual([]);
  db.prepare("UPDATE source_provenance SET trust_level='verified',content_origin='ai_generated' WHERE document_id=?").run(f.doc);expect(suggestExactClaims(f.scope,[f.note])).toEqual([]);
  db.prepare("UPDATE source_provenance SET content_origin='human' WHERE document_id=?").run(f.doc);
  f.edit(`${f.content(7)}\n\n${f.key} 사용자가 보존한 미검증 메모.`);const held=await f.apply();expect(held.status).toBe('held');
  f.edit(f.content(7));const applied=await f.apply();expect(applied.status).toBe('applied');
  db.prepare("UPDATE fragments SET security_label='restricted' WHERE document_id=? AND version_id=(SELECT id FROM document_versions WHERE document_id=? AND version=1)").run(f.doc,f.doc);
  for(const change of [held,applied])expect(()=>getKnowledgeChange(f.principal,f.scope,change.id)).toThrow('지식 변경을 찾을 수 없습니다');
  db.prepare("UPDATE fragments SET security_label='restricted' WHERE document_id=?").run(f.doc);expect(suggestExactClaims(f.scope,[f.note])).toEqual([]);expect(()=>f.preview()).toThrow('현재 권한');
});

it('offers the same read-only preview and guarded automatic proposal over remote REST and MCP',async()=>{
  const f=await fixture();await f.release();const app=createApp(),agent=f.agent(),readonly=f.agent(false),auth=`Bearer ${agent.access_token}`,url=`/api/v1/bundled-packs/${f.key}/entries/equipment/wiki-merge/preview`;
  const old=f.current(),plan=(await request(app).post(url).set('Authorization',auth).send({}).expect(200)).body;
  const call=(name:string,args:Record<string,unknown>,token=auth)=>request(app).post('/mcp').set('Authorization',token).send({jsonrpc:'2.0',id:crypto.randomUUID(),method:'tools/call',params:{name,arguments:args}});
  const rpc=(await call('knowledge.preview_bundled_update',{pack_key:f.key,entry_key:'equipment'}).expect(200)).body;
  expect(rpc.result.structuredContent.data).toEqual(plan);expect(f.current()).toEqual(old);
  const spec=JSON.parse(fs.readFileSync(config.openApiPath,'utf8')),ajv=new Ajv2020({strict:false,validateFormats:false});
  const validate=ajv.compile({$ref:'#/components/schemas/BundledWikiMergePlan',components:spec.components});expect(validate(plan),JSON.stringify(validate.errors)).toBe(true);
  const input=f.proposal(plan),validateInput=ajv.compile({$ref:'#/components/schemas/KnowledgeProposal',components:spec.components});
  expect(validateInput(input),JSON.stringify(validateInput.errors)).toBe(true);expect(validateInput({...input,claims:[]})).toBe(true);expect(validateInput({...input,bundled_update:undefined,claims:[]})).toBe(false);
  await request(app).post(url).set('Authorization',`Bearer ${readonly.access_token}`).send({}).expect(403);
  await request(app).post(url).set('Authorization',auth).send({resolutions:null}).expect(400);
  const applied=(await call('knowledge.propose_change',input).expect(200)).body.result.structuredContent.data;expect(applied.status,JSON.stringify(applied.verification)).toBe('applied');
  const replay=(await request(app).post('/api/v1/knowledge-changes').set('Authorization',auth).send(input).expect(201)).body;expect(replay.id).toBe(applied.id);
  await request(app).post('/api/v1/knowledge-changes').set('Authorization',auth).send({...input,claims:[]}).expect(409);
  await request(app).post(`/api/v1/knowledge-changes/${applied.id}/rollback`).set('Authorization',auth).send({}).expect(403);
});

it('splits long Wiki sections without losing text and rejects unsupported single paragraphs',()=>{
  const text=['가'.repeat(19000),'나'.repeat(19000),'다'.repeat(19000)].join('\n\n');expect(wikiSections(text).join('\n\n')).toBe(text);
  expect(()=>wikiSections('가'.repeat(20001))).toThrow('WIKI_PARAGRAPH_TOO_LONG');
});

import {setTimeout as delay} from 'node:timers/promises';
import {getDb} from '../src/server/db.js';
import {AuthorizationService} from '../src/server/authz.js';
import {ingestDocument} from '../src/server/ingest.js';
import {applyOntologyPackImport} from '../src/server/ontology.js';
import {reviewSourceProvenance,getSourceProvenance} from '../src/server/source-provenance.js';
import {submitKnowledgeChange} from '../src/server/knowledge-changes.js';
import {previewEntityRegistrations} from '../src/server/entity-identities.js';
import {saveGroundingRule} from '../src/server/structured-knowledge.js';
import {recoverAutomaticRelationVerifications} from '../src/server/ontology-auto-verification.js';
import {id,nowIso,sha256} from '../src/server/id.js';
import {groundingTemplates,corpus,type RelationCase,type CorpusDocument} from './ontology-dataset.js';
import type {Principal,SecurityLabel} from '../src/shared/types.js';
// Registers the real Task driver. No server listener or external provider is started.
import '../src/server/mcp.js';

type Row=Record<string,any>;
export function createFixture(label:string) {
  const db=getDb(),tenantId=id(`ont_${label}`),at=nowIso(),userId=id('curator');
  const collections={main:id('main'),other:id('other')},packs={main:id('pack'),other:id('pack')};
  db.prepare('INSERT INTO tenants(id,name,created_at,updated_at) VALUES(?,?,?,?)').run(tenantId,label,at,at);
  for(const collectionId of Object.values(collections)) db.prepare('INSERT INTO collections(id,tenant_id,name,updated_at) VALUES(?,?,?,?)').run(collectionId,tenantId,collectionId,at);
  const principal:Principal={tenantId,principalId:userId,displayName:'Synthetic evaluation reviewer',roles:['employee','knowledge-curator','knowledge-admin'],
    collectionIds:Object.values(collections),projectIds:['red','blue'],clearance:'restricted',locale:'en'};
  db.prepare(`INSERT INTO local_users(id,tenant_id,username,email,display_name,password_hash,roles_json,collection_ids_json,project_ids_json,clearance,status,created_at,updated_at)
    VALUES(?,?,?,?,'Synthetic evaluation reviewer','not-a-login',?,?,?,'restricted','active',?,?)`)
    .run(userId,tenantId,userId,userId+'@example.test',JSON.stringify(principal.roles),JSON.stringify(principal.collectionIds),JSON.stringify(principal.projectIds),at,at);
  const scope=AuthorizationService.resolveScope(principal);
  for(const kind of ['main','other'] as const) {
    applyOntologyPackImport(tenantId,userId,packs[kind],collections[kind],{
      classes:[{name:'Machine',label:'Server',aliases:['서버']},{name:'StorageDevice',label:'Storage',aliases:['스토리지']},
        {name:'RecoveryHandbook',label:'Recovery handbook',aliases:['복구 지침서']},
        {name:'RetentionPolicy',label:'Retention policy',aliases:['보존 규칙']},
        {name:'IncidentProcess',label:'Incident process',aliases:['장애 대응']},
        {name:'QuarantineQueue',label:'Quarantine queue',aliases:['검증 대기열']},
        {name:'SnapshotLedger',label:'Snapshot ledger',aliases:['백업 장부']},
        {name:'HandoffGuide',label:'Handoff guide',aliases:['업무 인수인계']}],
      relation_types:[{name:'DEPENDS_ON',label:'depends on',aliases:['depend on','relies on','requires','의존한다'],domain:'Machine',range:'Machine'},
        {name:'USES',label:'uses',aliases:['use','사용한다'],domain:'Machine',range:'StorageDevice'}],
    },true);
    for(const [predicate,templates] of Object.entries(groundingTemplates)) for(const template of templates)
      saveGroundingRule(principal,scope,{target_type:'relation',predicate,template,package_id:packs[kind],cardinality:'many',reason:'Predeclared exact grammar for synthetic evaluation assertions.'});
  }
  const upload=async(text:string,key:string,options:{project?:string;security?:SecurityLabel;collection?:'main'|'other';json?:boolean;title?:string}={})=>
    ingestDocument({tenantId,principalId:userId,actingPrincipal:principal,accessScope:scope,collectionId:collections[options.collection||'main'],
      projectId:options.project,title:options.title??key,filename:key+(options.json?'.json':'.md'),mimeType:options.json?'application/json':'text/markdown',
      securityLabel:options.security||'public',buffer:Buffer.from(text)});
  const review=(documentId:string,extra:Row={})=>reviewSourceProvenance(principal,scope,documentId,{
    revision:getSourceProvenance(scope,documentId)!.revision,trust_level:'verified',source_class:'primary',content_origin:'human',
    reason:'Synthetic primary record: fixture author defines these facts inside the isolated test world; not production attestation.',...extra});
  const anchor=(documentId:string)=>db.prepare(`SELECT e.id AS evidence_id,v.version AS document_version,v.content_hash FROM evidence e
    JOIN fragments f ON f.tenant_id=e.tenant_id AND f.id=e.fragment_id JOIN document_versions v ON v.id=f.version_id
    JOIN documents d ON d.id=e.document_id AND d.current_version=v.version WHERE e.tenant_id=? AND e.document_id=? ORDER BY f.ordinal,e.id LIMIT 1`)
    .get(tenantId,documentId) as Row;
  const register=async(names:string[],documents:Array<{documentId:string;text:string}>,options:{project?:string;security?:SecurityLabel;collection?:'main'|'other';ambiguous?:boolean}={})=>{
    const entries=names.flatMap((name,index)=>{
      const item={namespace:'evaluation',source_id:`instance-${sha256(name).slice(0,20)}`,type:/^(Storage|스토리지)/u.test(name)?'StorageDevice':'Machine',name,properties:{},
        mentions:documents.filter(doc=>doc.text.includes(name)).map(doc=>({document_id:doc.documentId,document_version:1,name}))};
      return options.ambiguous&&index===0?[item,{...item,source_id:`ambiguous-${index}`}]:[item];
    });
    const inventory=await upload(JSON.stringify({entities:entries}),'inventory-'+id('source'),{...options,json:true});review(inventory.documentId);
    const preview=previewEntityRegistrations(scope,inventory.documentId);
    const instances:Row[]=[];
    for(const {mentions:_,...entry} of entries) {
      const prepared=preview.items.find(item=>item.entity.source_id===entry.source_id)!;
      const change=await submitKnowledgeChange(principal,scope,{target_type:'entity',claims:[],request_key:id('register'),entity:{...entry,...anchor(inventory.documentId),
        mention_ids:options.ambiguous?[]:prepared.entity.mention_ids}});
      if(change.status!=='applied') throw new Error('IDENTITY_FIXTURE_FAILED: '+JSON.stringify(change.verification));
      instances.push(change.after);
    }
    return {instances,inventory};
  };
  const candidates=()=>db.prepare('SELECT * FROM ontology_relation_candidates WHERE tenant_id=? ORDER BY relation_id').all(tenantId) as Row[];
  const settle=async()=>{
    const until=Date.now()+30000;
    do {
      recoverAutomaticRelationVerifications(100);
      const pending=candidates().filter(row=>['pending','verifying'].includes(row.state));
      const tasks=db.prepare("SELECT count(*) AS n FROM tasks WHERE tenant_id=? AND status IN ('queued','running')").get(tenantId)!.n;
      if(!pending.length&&!tasks) return;
      await delay(50);
    } while(Date.now()<until);
    throw new Error('ONTOLOGY_FIXTURE_TIMEOUT');
  };
  return {db,tenantId,principal,scope,collections,packs,upload,review,anchor,register,candidates,settle};
}
export type Fixture=ReturnType<typeof createFixture>;

export async function buildRelationFixture(item:RelationCase) {
  // Keep the case ID in the filename, outside the title and body evaluated as evidence.
  // No class label (positive, negative, conditional, identity) should affect a verdict.
  const f=createFixture(item.id),source=await f.upload(item.text,item.id,{title:'source'});
  if(item.setup!=='unreviewed') f.review(source.documentId,item.setup==='expired'?{valid_to:'2000-01-01T00:00:00.000Z'}:{});
  if(item.setup!=='unregistered') await f.register(item.names,[{documentId:source.documentId,text:item.text}],{ambiguous:item.setup==='ambiguous'});
  if(item.setup==='deleted') f.db.prepare("UPDATE documents SET status='deleted' WHERE id=?").run(source.documentId);
  if(item.setup==='old-version') f.db.prepare('UPDATE documents SET current_version=current_version+1 WHERE id=?').run(source.documentId);
  await f.settle();
  return {...f,source};
}

export async function buildSearchFixture() {
  const f=createFixture('search'),documents=new Map<string,{documentId:string;text:string;definition:CorpusDocument}>();
  for(const doc of corpus) {
    const result=await f.upload(doc.text,doc.title,doc);
    if(doc.origin==='synthetic') f.review(result.documentId);
    documents.set(doc.key,{documentId:result.documentId,text:doc.text,definition:doc});
  }
  const groups=new Map<string,Array<{documentId:string;text:string;definition:CorpusDocument}>>();
  for(const doc of documents.values()) {
    if(doc.definition.origin!=='synthetic') continue;
    const key=JSON.stringify([doc.definition.project,doc.definition.security,doc.definition.collection]);
    groups.set(key,[...(groups.get(key)||[]),doc]);
  }
  const identities:Row[]=[];
  for(const group of groups.values()) {
    const names=[...new Set(group.flatMap(doc=>doc.text.match(/Server [A-Za-z]+/gu)||[]))];
    if(names.length) identities.push(...(await f.register(names,group,group[0].definition)).instances);
  }
  await f.settle();
  return {...f,documents,identities};
}

import {expect,it} from 'vitest';
import {getDb} from './db.js';
import {id,nowIso} from './id.js';
import {ingestDocument,deleteDocumentCascade} from './ingest.js';
import {AuthorizationService} from './authz.js';
import {callTool} from './mcp.js';
import {getGraph} from './graph.js';
import {recordAutoRelationCandidate} from './ontology-auto-state.js';
import {structuredState} from './structured-knowledge.js';
import {createApp} from './app.js';
import request from 'supertest';
import type {Principal} from '../shared/types.js';
import {applyOntologyPackImport} from './ontology.js';
import {reconcileDocumentOntologyRelations} from './ontology-relations.js';
import {recoverAutomaticRelationVerifications} from './ontology-auto-verification.js';
import {entityIdentityKind} from '../shared/entity-identity.js';

type Row=Record<string,any>;
async function fixture(text:string) {
 const tenantId=id('identity'),collectionId=id('identity_collection'),at=nowIso(),db=getDb();
 db.prepare('INSERT INTO collections(id,tenant_id,name,updated_at) VALUES(?,?,?,?)').run(collectionId,tenantId,'Identity',at);
 applyOntologyPackImport(tenantId,'reviewer',id('pack'),collectionId,{classes:[{name:'Machine',label:'Server',aliases:['서버']},{name:'Storage',label:'Storage',aliases:['스토리지']}],
  relation_types:[{name:'USES',label:'uses',aliases:['사용한다'],domain:'Machine',range:'Storage'},{name:'LINKS',label:'depends on',domain:'Machine',range:'Machine'}]},true);
 const input={tenantId,principalId:'reviewer',collectionId,title:'Inventory',filename:'inventory.md',mimeType:'text/markdown'};
 const source=await ingestDocument({...input,buffer:Buffer.from(text)});
 const relations=()=>db.prepare("SELECT r.*,s.name AS source_name,t.name AS target_name FROM relations r JOIN entities s ON s.id=r.source_id JOIN entities t ON t.id=r.target_id WHERE r.tenant_id=? AND r.extractor_version LIKE 'ontology-auto@%' AND r.status<>'deprecated' ORDER BY s.name").all(tenantId) as Row[];
 return {tenantId,collectionId,source,input,db,relations};
}

it('keeps A/X and B/Y as distinct unresolved mentions instead of merging their classes',async()=>{
 const f=await fixture('Server A uses Storage X.\nServer B uses Storage Y.');
 expect(f.relations().map(r=>[r.source_name,r.target_name])).toEqual([['Server A','Storage X'],['Server B','Storage Y']]);
 const entities=f.db.prepare("SELECT * FROM entities WHERE tenant_id=? AND external_id LIKE 'ontology-auto-mention:%'").all(f.tenantId);
 expect(entities).toHaveLength(4);expect(entities.every(e=>entityIdentityKind(e)==='unresolved')).toBe(true);
 recoverAutomaticRelationVerifications(100);
 expect(f.db.prepare('SELECT reasons_json FROM ontology_relation_candidates WHERE tenant_id=?').all(f.tenantId))
  .toEqual([expect.objectContaining({reasons_json:'["ENTITY_IDENTITY_UNRESOLVED"]'}),expect.objectContaining({reasons_json:'["ENTITY_IDENTITY_UNRESOLVED"]'})]);
});

it('allows different names of the same class while rejecting a self identity',async()=>{
 const f=await fixture('Server A depends on Server B.\nServer A depends on Server A.');
 expect(f.relations().map(r=>[r.source_name,r.target_name])).toEqual([['Server A','Server B']]);
});

it('preserves Korean named endpoints without their subject and object particles',async()=>{
 const f=await fixture('서버 A는 스토리지 X를 사용한다.\n서버 B는 스토리지 Y를 사용한다.');
 expect(f.relations().map(r=>[r.source_name,r.target_name])).toEqual([['서버 A','스토리지 X'],['서버 B','스토리지 Y']]);
});

it('preserves qualifiers before class words instead of generalizing named resources',async()=>{
 const f=await fixture('Primary Server uses Fast Storage.');
 expect(f.relations().map(r=>[r.source_name,r.target_name])).toEqual([['Primary Server','Fast Storage']]);
 expect(f.db.prepare("SELECT count(*) AS n FROM entities WHERE tenant_id=? AND external_id LIKE 'ontology-auto-mention:%'").get(f.tenantId)!.n).toBe(2);
});

it('preserves generic concepts and keeps unresolved identities scoped to their source document',async()=>{
 const f=await fixture('Server uses Storage.\nServer A uses Storage X.');
 const generic=f.relations().find(r=>r.source_name==='Server')!;
 expect(entityIdentityKind(f.db.prepare('SELECT * FROM entities WHERE id=?').get(generic.source_id)!)).toBe('concept');
 const prior=f.relations().map(r=>r.id);
 reconcileDocumentOntologyRelations({tenantId:f.tenantId,documentId:f.source.documentId});
 expect(f.relations().map(r=>r.id)).toEqual(prior);
 await ingestDocument({...f.input,projectId:'project_b',buffer:Buffer.from('Server A uses Storage X.\nAn independently named resource.')});
 const named=f.relations().filter(r=>r.source_name==='Server A');
 expect(named).toHaveLength(2);expect(new Set(named.map(r=>r.source_id)).size).toBe(2);
});

it('retires old named mentions and their evidence on source replacement',async()=>{
 const f=await fixture('Server A uses Storage X.');const before=f.relations()[0];
 await ingestDocument({...f.input,documentId:f.source.documentId,expectedVersion:1,buffer:Buffer.from('Server B uses Storage Y.')});
 expect(f.relations().map(r=>r.source_name)).toEqual(['Server B']);
 expect(f.db.prepare('SELECT status FROM relations WHERE id=?').get(before.id)).toMatchObject({status:'deprecated'});
 expect(f.db.prepare('SELECT status,evidence_id FROM entities WHERE id=?').get(before.source_id)).toMatchObject({status:'deleted',evidence_id:null});
});

it('removes named mentions after source deletion and exposes identity meaning consistently to REST, MCP and graph clients',async()=>{
 const f=await fixture('Server A uses Storage X.');const before=f.relations()[0];
 const principal:Principal={tenantId:f.tenantId,principalId:'reviewer',displayName:'Reviewer',roles:['employee','knowledge-curator'],collectionIds:[f.collectionId],projectIds:[],clearance:'restricted',locale:'en'};
 const scope=AuthorizationService.resolveScope(principal);
 expect(getGraph(scope,{rootId:before.source_id}).nodes[0]).toMatchObject({identityKind:'unresolved',label:'Server A'});
 const mcp=await callTool('entity.get',{entity_id:before.source_id},principal,scope,id('trc'));
 expect(mcp.data.entity).toMatchObject({identity_kind:'unresolved',name:'Server A'});
 const response=await request(createApp()).get('/api/v1/entities/'+before.source_id).set({'x-tenant-id':f.tenantId,'x-principal-id':'reviewer','x-roles':'employee','x-collections':f.collectionId}).expect(200);
 expect(response.body.identity_kind).toBe('unresolved');
 deleteDocumentCascade({tenantId:f.tenantId,documentId:f.source.documentId,principalId:'reviewer',correlationId:id('trc')});
 expect(f.db.prepare('SELECT status,evidence_id FROM entities WHERE id=?').get(before.source_id)).toMatchObject({status:'deleted',evidence_id:null});
 expect(getGraph(scope,{rootId:before.source_id}).nodes).toEqual([]);
});

it('retires a previously verified class-level edge inferred from named resources',async()=>{
 const f=await fixture('Server A uses Storage X.');const named=f.relations()[0],at=nowIso();
 const ids=[id('legacy_server'),id('legacy_storage')];
 for(const [index,type,name] of [[0,'Machine','Server'],[1,'Storage','Storage']] as const) {
  f.db.prepare("INSERT INTO entities(id,tenant_id,type,name,external_id,evidence_id,status,created_at,updated_at) VALUES(?,?,?,?,?,?,'published',?,?)")
   .run(ids[index],f.tenantId,type,name,'ontology-auto:'+f.collectionId+':tenant:'+type,named.evidence_id,at,at);
 }
 const relationId=id('legacy_relation');
 f.db.prepare("INSERT INTO relations(id,tenant_id,source_id,target_id,type,evidence_id,label,confidence,status,extractor_version,verification_json,created_at) VALUES(?,?,?,?,?,?,'uses',0.92,'published','structured-fact@1.0.0','{}',?)")
  .run(relationId,f.tenantId,ids[0],ids[1],'USES',named.evidence_id,at);
 const relation=f.db.prepare('SELECT * FROM relations WHERE id=?').get(relationId)!;
 const original=f.db.prepare('SELECT * FROM ontology_relation_candidates WHERE relation_id=?').get(named.id) as Row;
 recordAutoRelationCandidate(f.db,{tenantId:f.tenantId,documentId:f.source.documentId,versionId:f.source.versionId,extractorVersion:'ontology-auto@2.0.0',ontologyRevision:original.ontology_revision,sentence:original.sentence,relation});
 expect(structuredState(relation,'relation')).toEqual({stale:true,reason:'AUTO_IDENTITY_REVIEW_REQUIRED'});
 recoverAutomaticRelationVerifications(100);
 expect(f.db.prepare('SELECT status FROM relations WHERE id=?').get(relationId)).toMatchObject({status:'deprecated'});
 expect(f.db.prepare('SELECT state FROM ontology_relation_candidates WHERE relation_id=?').get(relationId)).toMatchObject({state:'retired'});
 expect(f.relations()).toHaveLength(1);expect(f.relations()[0].source_name).toBe('Server A');
});

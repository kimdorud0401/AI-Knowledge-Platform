import {beforeAll,afterAll,expect,it,vi} from 'vitest';
import request from 'supertest';
import {getDb} from './db.js';
import {config} from './config.js';
import {id,nowIso} from './id.js';
import {AuthorizationService} from './authz.js';
import {ingestDocument} from './ingest.js';
import {applyOntologyPackImport} from './ontology.js';
import {getSourceProvenance,reviewSourceProvenance} from './source-provenance.js';
import {submitKnowledgeChange,getKnowledgeChangeTarget} from './knowledge-changes.js';
import {saveGroundingRule} from './structured-knowledge.js';
import {recoverAutomaticRelationVerifications} from './ontology-auto-verification.js';
import {analyzeImpact} from './graph.js';
import {callTool} from './mcp.js';
import {createApp} from './app.js';
import {createLocalSession} from './local-auth.js';
import {createAgentConnection,revokeAgentConnection} from './agent-auth.js';
import type {Principal} from '../shared/types.js';
import fs from 'node:fs';
import {Ajv2020} from 'ajv/dist/2020.js';

type Row=Record<string,any>;
const oldMode=config.authMode;
beforeAll(()=>{config.authMode='local';});afterAll(()=>{config.authMode=oldMode;});
async function fixture(cycle=false) {
 const db=getDb(),tenantId=id('impact'),collectionId=id('collection'),userId=id('reviewer'),at=nowIso();
 db.prepare('INSERT INTO tenants(id,name,created_at,updated_at) VALUES(?,?,?,?)').run(tenantId,tenantId,at,at);
 db.prepare('INSERT INTO collections(id,tenant_id,name,updated_at) VALUES(?,?,?,?)').run(collectionId,tenantId,collectionId,at);
 const principal:Principal={tenantId,principalId:userId,displayName:'Reviewer',roles:['employee','knowledge-curator','knowledge-admin'],collectionIds:[collectionId],projectIds:[],clearance:'restricted',locale:'en'};
 db.prepare(`INSERT INTO local_users(id,tenant_id,username,email,display_name,password_hash,roles_json,collection_ids_json,project_ids_json,clearance,status,created_at,updated_at)
  VALUES(?,?,?,?,'Reviewer','test-only',?,?,'[]','restricted','active',?,?)`).run(userId,tenantId,userId,userId+'@example.test',JSON.stringify(principal.roles),JSON.stringify(principal.collectionIds),at,at);
 const scope=AuthorizationService.resolveScope(principal),packId=id('pack');
 applyOntologyPackImport(tenantId,userId,packId,collectionId,{classes:[{name:'Machine',label:'Server'}],
  relation_types:[{name:'DEPENDS_ON',label:'depends on',domain:'Machine',range:'Machine'}]},true);
 const rule=saveGroundingRule(principal,scope,{target_type:'relation',predicate:'DEPENDS_ON',package_id:packId,template:'{subject} depends on {object}.',cardinality:'many',reason:'Explicit dependency statement.'});
 const input={tenantId,principalId:userId,collectionId,title:'Dependencies',filename:'source.md',mimeType:'text/markdown',actingPrincipal:principal,accessScope:scope,securityLabel:'public' as const};
 const prose=await ingestDocument({...input,buffer:Buffer.from('Server A depends on Server B.\nServer B depends on Server C.'+(cycle?'\nServer C depends on Server A.':''))});
 const review=(documentId:string,edits:Row={})=>reviewSourceProvenance(principal,scope,documentId,{revision:getSourceProvenance(scope,documentId)!.revision,
  reason:'Verified primary inventory',trust_level:'verified',source_class:'primary',content_origin:'human',...edits});
 const anchor=(documentId:string)=>db.prepare(`SELECT e.id AS evidence_id,v.version AS document_version,v.content_hash FROM evidence e
  JOIN fragments f ON f.tenant_id=e.tenant_id AND f.id=e.fragment_id JOIN document_versions v ON v.id=f.version_id
  JOIN documents d ON d.id=e.document_id AND d.current_version=v.version WHERE e.tenant_id=? AND e.document_id=? LIMIT 1`).get(tenantId,documentId) as Row;
 review(prose.documentId);
 const instances:Row[]=[],metadata:string[]=[];
 for(const letter of ['A','B','C']) {
  const name='Server '+letter,mention=db.prepare("SELECT * FROM entities WHERE tenant_id=? AND name=? AND external_id LIKE 'ontology-auto-mention:%'").get(tenantId,name)!;
  expect(mention, name).toBeTruthy();
  const entry={namespace:'inventory',source_id:'server-'+letter,type:'Machine',name,properties:{}};
  const doc=await ingestDocument({...input,title:name,filename:'identity.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify({entities:[{...entry,mentions:[{document_id:prose.documentId,document_version:1,name}]}]}))});
  metadata.push(doc.documentId);review(doc.documentId);
  const change=await submitKnowledgeChange(principal,scope,{target_type:'entity',claims:[],request_key:id('register'),entity:{...entry,...anchor(doc.documentId),mention_ids:[mention.id]}});
  expect(change.status,JSON.stringify(change.verification)).toBe('applied');instances.push(change.after);
 }
 const relations=()=>db.prepare("SELECT * FROM relations WHERE tenant_id=? AND status='published' AND verification_json IS NOT NULL").all(tenantId) as Row[];
 await expect.poll(()=>{recoverAutomaticRelationVerifications(100);return relations().length;},{timeout:10000,interval:100}).toBe(cycle?3:2);
 return {db,tenantId,principal,scope,prose,instances,metadata,review,anchor,relations,rule};
}

it('follows verified dependencies backwards and explains each step with exact source versions',async()=>{
 const f=await fixture(),[a,b,c]=f.instances;
 const result=analyzeImpact(f.scope,c.id,4,{mode:'dependency'})!;
 expect(result).toMatchObject({mode:'dependency',direction:'in',relationTypes:['DEPENDS_ON'],truncated:false,truncationReasons:[]});
 expect(result.impacted.map(n=>n.id)).toEqual([b.id,a.id]);
 expect(result.impacted[1]).toMatchObject({depth:2,path:[c.id,b.id,a.id]});
 expect(result.impacted[1].steps).toMatchObject([
  {source:b.id,target:c.id,from:c.id,to:b.id,direction:'in',type:'DEPENDS_ON'},
  {source:a.id,target:b.id,from:b.id,to:a.id,direction:'in',type:'DEPENDS_ON'},
 ]);
 for(const step of result.impacted[1].steps!)expect(step.evidence).toContainEqual({evidenceId:f.relations().find(r=>r.id===step.relationId)!.evidence_id,documentId:f.prose.documentId,documentVersion:1,contentHash:f.anchor(f.prose.documentId).content_hash});
 expect(analyzeImpact(f.scope,a.id,4,{mode:'dependency'})!.impacted).toEqual([]);
 expect(analyzeImpact(f.scope,a.id)!.impacted.map(n=>n.id)).toEqual([b.id,c.id]);
 expect(analyzeImpact(f.scope,a.id)!.mode).toBe('related');
});

it('reports depth and node bounds, and terminates cycles without reporting the root as affected',async()=>{
 const f=await fixture(true),[a,b,c]=f.instances;
 const result=analyzeImpact(f.scope,c.id,8,{mode:'dependency'})!;
 expect(result.impacted.map(n=>n.id)).toEqual([b.id,a.id]);expect(result.truncated).toBe(false);
 const depth=analyzeImpact(f.scope,c.id,1,{mode:'dependency'})!;
 expect(depth.impacted.map(n=>n.id)).toEqual([b.id]);expect(depth.truncationReasons).toEqual(['depth_limit']);
 const nodes=analyzeImpact(f.scope,c.id,4,{mode:'dependency',maxNodes:2})!;
 expect(nodes.impacted.map(n=>n.id)).toEqual([b.id]);expect(nodes.truncationReasons).toEqual(['node_limit']);
 expect(analyzeImpact(f.scope,c.id,4,{mode:'dependency',maxNodes:1})!.impacted).toEqual([]);
});

it('does not cross a hidden intermediate identity or reveal its source metadata',async()=>{
 const f=await fixture(),[a,b,c]=f.instances;
 f.db.prepare("UPDATE fragments SET security_label='restricted' WHERE document_id=?").run(f.metadata[1]);
 const narrow=AuthorizationService.resolveScope({...f.principal,clearance:'internal'});
 const result=analyzeImpact(narrow,c.id,4,{mode:'dependency'})!;
 expect(result.impacted).toEqual([]);expect(result.edges).toEqual([]);expect(result.truncated).toBe(false);
 expect(JSON.stringify(result)).not.toContain(b.id);expect(JSON.stringify(result)).not.toContain(a.id);
 expect(analyzeImpact(narrow,b.id,4,{mode:'dependency'})).toBeNull();
 expect(analyzeImpact(f.scope,c.id,4,{mode:'dependency'})!.impacted).toHaveLength(2);
});

it('withdraws effects when a dependency or its registered identity loses verification',async()=>{
 const f=await fixture(),[a,b,c]=f.instances;
 f.db.prepare("UPDATE relations SET status='deprecated' WHERE tenant_id=? AND source_id=? AND target_id=?").run(f.tenantId,b.id,c.id);
 expect(analyzeImpact(f.scope,c.id,4,{mode:'dependency'})!.impacted).toEqual([]);
 f.db.prepare("UPDATE relations SET status='published' WHERE tenant_id=? AND source_id=? AND target_id=?").run(f.tenantId,b.id,c.id);
 expect(analyzeImpact(f.scope,c.id,4,{mode:'dependency'})!.impacted).toHaveLength(2);
 f.db.prepare('UPDATE relations SET superseded=1 WHERE tenant_id=? AND source_id=? AND target_id=?').run(f.tenantId,b.id,c.id);
 expect(analyzeImpact(f.scope,c.id,4,{mode:'dependency'})!.impacted).toEqual([]);
 f.db.prepare('UPDATE relations SET superseded=0 WHERE tenant_id=? AND source_id=? AND target_id=?').run(f.tenantId,b.id,c.id);
 f.review(f.metadata[1],{trust_level:'unreviewed'});
 expect(analyzeImpact(f.scope,c.id,4,{mode:'dependency'})!.impacted).toEqual([]);
 expect(analyzeImpact(f.scope,a.id,4,{mode:'dependency'})!.root.id).toBe(a.id);
});

it('does not treat unverified links as dependencies or concepts as registered instances',async()=>{
 const f=await fixture(),[a,b,c]=f.instances;
 f.db.prepare('UPDATE relations SET verification_json=NULL WHERE tenant_id=?').run(f.tenantId);
 expect(analyzeImpact(f.scope,c.id,4,{mode:'dependency'})!.impacted).toEqual([]);
 for(const externalId of ['ontology-auto:concept','ontology-auto-mention:unresolved',null]){
  const entityId=id('noninstance');
  f.db.prepare("INSERT INTO entities(id,tenant_id,type,name,status,security_label,external_id,created_at,updated_at) VALUES(?,?,'Machine','Server','published','public',?,?,?)").run(entityId,f.tenantId,externalId,nowIso(),nowIso());
  const impact=analyzeImpact(f.scope,entityId,4,{mode:'dependency'});
  if(externalId)expect(impact).toBeNull();
  else expect(impact).toMatchObject({eligibilityReason:'REGISTERED_INSTANCE_REQUIRED',impacted:[],edges:[]});
 }
});

it('keeps ownership links in related mode without propagating dependency effects',async()=>{
 const f=await fixture(),[a,,c]=f.instances,owner=id('owner');
 f.db.prepare("INSERT INTO entities(id,tenant_id,type,name,status,security_label,created_at,updated_at) VALUES(?,?,'Person','Owner','published','public',?,?)").run(owner,f.tenantId,nowIso(),nowIso());
 f.db.prepare("INSERT INTO relations(id,tenant_id,source_id,target_id,type,label,confidence,status,extractor_version,security_label,created_at) VALUES(?,?,?,?,'OWNED_BY','owned by',1,'approved','manual','public',?)").run(id('ownership'),f.tenantId,a.id,owner,nowIso());
 expect(analyzeImpact(f.scope,c.id)!.impacted.map(n=>n.id)).toContain(owner);
 expect(analyzeImpact(f.scope,c.id,4,{mode:'dependency'})!.impacted.map(n=>n.id)).not.toContain(owner);
});

it('limits historical facts to their verified instant and does not widen them into current effects',async()=>{
 const f=await fixture(),[a,b,c]=f.instances,at=new Date(Date.now()-60000).toISOString();
 const relation=f.relations().find(r=>r.source_id===b.id)!,target=getKnowledgeChangeTarget(f.principal,f.scope,'relation',relation.id);
 const evidence=f.db.prepare('SELECT e.id,f.content FROM evidence e JOIN fragments f ON f.id=e.fragment_id WHERE e.id=?').get(relation.evidence_id)!;
 const change=await submitKnowledgeChange(f.principal,f.scope,{target_type:'relation',target_id:relation.id,base_revision:target.revision,request_key:id('historical'),as_of:at,
  grounding_rule_id:f.rule.id,grounding_rule_revision:f.rule.revision,relation:{source_id:b.id,target_id:c.id,type:'DEPENDS_ON'},
  claims:[{id:'dependency',text:'Server B depends on Server C.',evidence:[{...f.anchor(f.prose.documentId),evidence_id:evidence.id,quote:evidence.content}]}]});
 expect(change.status,JSON.stringify(change.verification)).toBe('applied');
 const historical=analyzeImpact(f.scope,c.id,4,{mode:'dependency',asOf:at})!;
 expect(historical.impacted.map(n=>n.id)).toEqual([b.id,a.id]);
 expect(historical.impacted[0].steps![0]).toMatchObject({validFrom:at,validTo:at});
 expect(analyzeImpact(f.scope,c.id,4,{mode:'dependency',asOf:new Date(Date.parse(at)+1).toISOString()})!.impacted).toEqual([]);
 expect(analyzeImpact(f.scope,c.id,4,{mode:'dependency'})!.impacted).toEqual([]);
 expect(analyzeImpact(f.scope,c.id,4,{mode:'dependency',asOf:new Date(Date.parse(at)-1).toISOString()})!.impacted).toEqual([]);
});

it('excludes current relations after their source validity expires',async()=>{
 const f=await fixture(),c=f.instances[2],instant=Date.now();
 f.review(f.prose.documentId,{valid_to:new Date(instant+60000).toISOString()});
 // The provenance revision invalidates the old proofs; recovery must verify the new revision.
 await expect.poll(()=>{recoverAutomaticRelationVerifications(100);return analyzeImpact(f.scope,c.id,4,{mode:'dependency'})!.impacted.length;},{timeout:10000,interval:100}).toBe(2);
 vi.useFakeTimers({toFake:['Date']});vi.setSystemTime(instant+120000);
 try{expect(analyzeImpact(f.scope,c.id,4,{mode:'dependency'})!.impacted).toEqual([]);}finally{vi.useRealTimers();}
});

it('keeps REST and MCP results identical and rejects invalid options',async()=>{
 const f=await fixture(),root=f.instances[2].id,asOf=nowIso();
 const expected=analyzeImpact(f.scope,root,4,{mode:'dependency',asOf,maxNodes:50});
 const mcp=await callTool('graph.analyze_impact',{target:{entity_id:root},relation_depth:4,mode:'dependency',as_of:asOf,max_nodes:50},f.principal,f.scope,id('trace'));
 expect(mcp.data).toEqual(expected);
 const app=createApp(),cookie=`paikp_session=${createLocalSession(f.principal.principalId).token}`;
 const response=await request(app).get('/api/v1/impact/'+root).query({mode:'dependency',depth:4,max_nodes:50,as_of:asOf}).set('Cookie',cookie).expect(200);
 expect(response.body).toEqual(expected);
 const grant=createAgentConnection(f.principal,{name:'Impact reader',scopes:['knowledge:read']});
 const remoteHeaders={'Authorization':'Bearer '+grant.access_token};
 try{
  const remote=await request(app).get('/api/v1/impact/'+root).query({mode:'dependency',depth:4,max_nodes:50,as_of:asOf}).set(remoteHeaders).expect(200);
  expect(remote.body).toEqual(expected);
  const rpc=await request(app).post('/mcp').set(remoteHeaders).send({jsonrpc:'2.0',id:id('rpc'),method:'tools/call',params:{name:'graph.analyze_impact',arguments:{target:{entity_id:root},mode:'dependency',relation_depth:4,max_nodes:50,as_of:asOf}}}).expect(200);
  expect(rpc.body.result.structuredContent.data).toEqual(expected);
  await request(app).post('/api/v1/impact/'+root).set(remoteHeaders).send({}).expect(403);
 }finally{revokeAgentConnection(f.principal,grant.connection_id);}
 await request(app).get('/api/v1/impact/'+root).set(remoteHeaders).expect(401);
 const spec=JSON.parse(fs.readFileSync(config.openApiPath,'utf8')),catalog=JSON.parse(fs.readFileSync(config.toolCatalogPath,'utf8'));
 const ajv=new Ajv2020({strict:false,validateFormats:false});
 const validate=ajv.compile(spec.paths['/impact/{id}'].get.responses['200'].content['application/json'].schema);
 expect(validate(response.body),JSON.stringify(validate.errors)).toBe(true);
 const tool=(Array.isArray(catalog)?catalog:catalog.tools).find((tool:Row)=>tool.name==='graph.analyze_impact');
 const validateMcp=ajv.compile(tool.outputSchema);expect(validateMcp(mcp),JSON.stringify(validateMcp.errors)).toBe(true);
 for(const query of [{mode:'all'},{depth:'NaN'},{depth:9},{max_nodes:0},{as_of:'yesterday'},{extra:1}])
  await request(app).get('/api/v1/impact/'+root).query(query).set('Cookie',cookie).expect(400);
 await request(app).get('/api/v1/impact/missing').query({mode:'dependency'}).set('Cookie',cookie).expect(404);
 await expect(callTool('graph.analyze_impact',{target:{entity_id:root},as_of:'yesterday'},f.principal,f.scope,id('trace'))).rejects.toMatchObject({code:'INVALID_ARGUMENT'});
});

it('returns an explicit partial result when an incoming adjacency exceeds the scan budget',async()=>{
 const f=await fixture(),[a,,c]=f.instances,relation=f.relations().find(r=>r.target_id===c.id)!;
 const columns=Object.keys(relation),insert=f.db.prepare(`INSERT INTO relations(${columns.join(',')}) VALUES(${columns.map(()=>'?').join(',')})`);
 f.db.exec('BEGIN');
 try{for(let n=0;n<5001;n++){const row={...relation,id:`budget_${f.tenantId}_${n.toString().padStart(5,'0')}`,source_id:a.id,verification_json:null,extractor_version:'manual'};insert.run(...columns.map(key=>row[key]));}f.db.exec('COMMIT');}catch(error){f.db.exec('ROLLBACK');throw error;}
 const result=analyzeImpact(f.scope,c.id,4,{mode:'dependency'})!;
 expect(result.impacted).toEqual([]);expect(result).toMatchObject({truncated:true,truncationReasons:['relation_scan_limit']});
});

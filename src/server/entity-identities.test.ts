import {beforeAll,afterAll,expect,it} from 'vitest';
import request from 'supertest';
import {getDb} from './db.js';
import {config} from './config.js';
import {id,nowIso} from './id.js';
import {AuthorizationService} from './authz.js';
import {ingestDocument,deleteDocumentCascade} from './ingest.js';
import {applyOntologyPackImport} from './ontology.js';
import {getSourceProvenance,reviewSourceProvenance} from './source-provenance.js';
import {submitKnowledgeChange,getKnowledgeChangeTarget,rollbackKnowledgeChange} from './knowledge-changes.js';
import {registeredEntityCurrent,resolveRegisteredMention,resolveRegisteredMentions,identityEvidenceBound,previewEntityRegistrations} from './entity-identities.js';
import {saveGroundingRule} from './structured-knowledge.js';
import {recoverAutomaticRelationVerifications} from './ontology-auto-verification.js';
import {entityVisible,relationVisible} from './knowledge-visibility.js';
import {callTool} from './mcp.js';
import {createApp} from './app.js';
import {createLocalSession} from './local-auth.js';
import {createAgentConnection,revokeAgentConnection} from './agent-auth.js';
import {getReviewItem,recheckReviewChange} from './review-queue.js';
import fs from 'node:fs';
import {Ajv2020} from 'ajv/dist/2020.js';
import type {Principal} from '../shared/types.js';

type Row=Record<string,any>;
const oldMode=config.authMode;
beforeAll(()=>{config.authMode='local';});afterAll(()=>{config.authMode=oldMode;});
async function fixture(options:{review?:boolean;mapping?:boolean;entries?:Row[]}={}) {
 const db=getDb(),tenantId=id('identity'),collectionId=id('collection'),userId=id('reviewer'),at=nowIso();
 db.prepare('INSERT INTO tenants(id,name,created_at,updated_at) VALUES(?,?,?,?)').run(tenantId,tenantId,at,at);
 db.prepare('INSERT INTO collections(id,tenant_id,name,updated_at) VALUES(?,?,?,?)').run(collectionId,tenantId,collectionId,at);
 const principal:Principal={tenantId,principalId:userId,displayName:'Reviewer',roles:['employee','knowledge-curator','knowledge-admin'],collectionIds:[collectionId],projectIds:[],clearance:'restricted',locale:'en'};
 db.prepare(`INSERT INTO local_users(id,tenant_id,username,email,display_name,password_hash,roles_json,collection_ids_json,project_ids_json,clearance,status,created_at,updated_at)
  VALUES(?,?,?,?,'Reviewer','test-only',?,?,'[]','restricted','active',?,?)`).run(userId,tenantId,userId,userId+'@example.test',JSON.stringify(principal.roles),JSON.stringify(principal.collectionIds),at,at);
 const scope=AuthorizationService.resolveScope(principal),packId=id('pack');
 applyOntologyPackImport(tenantId,userId,packId,collectionId,{classes:[{name:'Machine',label:'Server'},{name:'Storage',label:'Storage'}],
  properties:[{name:'capacity',domain:['Storage'],value_type:'number'}],relation_types:[{name:'USES',label:'uses',domain:'Machine',range:'Storage'}]},true);
 const input={tenantId,principalId:userId,collectionId,title:'Inventory',filename:'source.md',mimeType:'text/markdown',actingPrincipal:principal,accessScope:scope};
 const prose=await ingestDocument({...input,buffer:Buffer.from('Server A uses Storage X.')});
 const mentions=db.prepare("SELECT * FROM entities WHERE tenant_id=? AND external_id LIKE 'ontology-auto-mention:%' ORDER BY name").all(tenantId) as Row[];
 const entries=options.entries||mentions.map((m,i)=>({namespace:'inventory',source_id:i?'storage-x':'server-a',type:m.type,name:m.name,properties:i?{capacity:100}:{},
  ...(options.mapping===false?{}:{mentions:[{document_id:prose.documentId,document_version:1,name:m.name}]})}));
 const metadataInput={...input,title:'Identity registry',filename:'identities.json',mimeType:'application/json'};
 const metadata=await ingestDocument({...metadataInput,buffer:Buffer.from(JSON.stringify({entities:entries}))});
 const review=(documentId:string,edits:Row={})=>reviewSourceProvenance(principal,scope,documentId,{revision:getSourceProvenance(scope,documentId)!.revision,
  reason:'Checked against the primary inventory',trust_level:'verified',source_class:'primary',content_origin:'human',...edits});
 if(options.review!==false)review(metadata.documentId);
 const anchor=(documentId=metadata.documentId)=>db.prepare(`SELECT e.id AS evidence_id,v.version AS document_version,v.content_hash FROM evidence e
  JOIN fragments f ON f.tenant_id=e.tenant_id AND f.id=e.fragment_id JOIN document_versions v ON v.id=f.version_id
  JOIN documents d ON d.id=e.document_id AND d.current_version=v.version WHERE e.tenant_id=? AND e.document_id=? LIMIT 1`).get(tenantId,documentId) as Row;
 const proposal=(index=0,edits:Row={})=>({target_type:'entity',claims:[],request_key:id('registration'),entity:{...entries[index],mentions:undefined,...anchor(),mention_ids:[mentions[index]?.id].filter(Boolean),...edits}});
 // The request contains identity metadata; document/name mapping belongs only to the reviewed source.
 const submit=(index=0,edits:Row={})=>{const p=proposal(index,edits);delete p.entity.mentions;return submitKnowledgeChange(principal,scope,p);};
 return {db,tenantId,collectionId,principal,scope,packId,prose,mentions,metadata,entries,input,metadataInput,review,anchor,proposal,submit};
}

it('registers a reviewed source ID idempotently, keeps typed properties and explicitly maps mentions',async()=>{
 const f=await fixture();const a=await f.submit(),b=await f.submit(1);
 expect(a.verification).toMatchObject({passed:true});expect(a.status).toBe('applied');expect(b.status,b.verification.hold_reasons).toBe('applied');
 expect(JSON.parse(b.after.properties_json)).toEqual({capacity:100});expect(registeredEntityCurrent(a.after)).toBe(true);
 expect(resolveRegisteredMention(f.tenantId,f.mentions[0].id)?.id).toBe(a.target_id);
 const batched=resolveRegisteredMentions(f.tenantId,[...Array.from({length:129},(_,i)=>'missing-'+i),...f.mentions.map(row=>row.id),f.mentions[0].id]);
 expect([...batched.keys()].sort()).toEqual(f.mentions.map(row=>row.id).sort());
 for(const mention of f.mentions)expect(batched.get(mention.id)).toEqual(resolveRegisteredMention(f.tenantId,mention.id));
 expect(resolveRegisteredMentions('another-tenant',f.mentions.map(row=>row.id)).size).toBe(0);
 expect(resolveRegisteredMentions(f.tenantId,[]).size).toBe(0);
 expect(identityEvidenceBound(a.after,[f.anchor(f.prose.documentId).evidence_id])).toBe(true);
 const again=await f.submit();expect(again.target_id).toBe(a.target_id);expect(again.after.updated_at).toBe(a.after.updated_at);
 expect(f.db.prepare('SELECT count(*) AS n FROM entity_identities WHERE tenant_id=?').get(f.tenantId)!.n).toBe(2);
 const mcp=await callTool('entity.get',{entity_id:a.target_id},f.principal,f.scope,id('trace'));expect(mcp.data.entity.identity_kind).toBe('instance');
});

it('holds unreviewed metadata, mismatched source fields and missing explicit mappings',async()=>{
 const f=await fixture({review:false});expect((await f.submit()).verification.hold_reasons).toContain('ENTITY_SOURCE_UNREVIEWED');
 f.review(f.metadata.documentId);
 expect((await f.submit(0,{name:'Invented Server'})).verification.hold_reasons).toContain('ENTITY_METADATA_MISMATCH');
 expect((await f.submit(0,{content_hash:'a'.repeat(64)})).verification.hold_reasons).toContain('ENTITY_SOURCE_UNAVAILABLE');
 expect((await f.submit(0,{document_version:2})).verification.hold_reasons).toContain('ENTITY_SOURCE_UNAVAILABLE');
 const missing=await fixture({mapping:false});expect((await missing.submit()).verification.hold_reasons).toContain('ENTITY_MENTION_MAPPING_UNPROVEN');
 expect((await missing.submit(0,{mention_ids:[]})).status).toBe('applied');
});

it('rejects ambiguous IDs, unknown fields and invalid typed properties',async()=>{
 const entry={namespace:'inventory',source_id:'server-a',type:'Machine',name:'Server A',properties:{}};
 const f=await fixture({entries:[entry,entry]});expect((await f.submit(0,{mention_ids:[]})).verification.hold_reasons).toContain('ENTITY_SOURCE_ID_AMBIGUOUS');
 await expect(f.submit(0,{extra:true})).rejects.toMatchObject({code:'INVALID_ENTITY_REGISTRATION'});
 const invalid=await fixture({entries:[{...entry,type:'Storage',name:'Storage X',properties:{capacity:'huge'}}]});
 expect((await invalid.submit(0,{mention_ids:[]})).status).toBe('held');
});

it('withdraws registered identities and facts immediately when the metadata review is withdrawn',async()=>{
 const f=await fixture();const a=await f.submit();expect(entityVisible(f.scope,f.db.prepare('SELECT * FROM entities WHERE id=?').get(a.target_id)!)).toBe(true);
 f.review(f.metadata.documentId,{trust_level:'unreviewed'});
 expect(registeredEntityCurrent(a.after)).toBe(false);expect(entityVisible(f.scope,f.db.prepare('SELECT * FROM entities WHERE id=?').get(a.target_id)!)).toBe(false);
 expect(resolveRegisteredMention(f.tenantId,f.mentions[0].id)).toBeUndefined();
 f.review(f.metadata.documentId);expect(entityVisible(f.scope,f.db.prepare('SELECT * FROM entities WHERE id=?').get(a.target_id)!)).toBe(false);
 const refreshed=await f.submit();expect(refreshed.target_id).toBe(a.target_id);expect(entityVisible(f.scope,f.db.prepare('SELECT * FROM entities WHERE id=?').get(a.target_id)!)).toBe(true);
});

it('uses revision checks for metadata changes and rolls back a new identity to its unresolved mention',async()=>{
 const f=await fixture();const change=await f.submit();
 const target=getKnowledgeChangeTarget(f.principal,f.scope,'entity',change.target_id);expect(target.revision).toBe(change.applied_revision);
 const rolled=await rollbackKnowledgeChange(f.principal,f.scope,change.id);expect(rolled.status).toBe('rolled_back');
 expect(resolveRegisteredMention(f.tenantId,f.mentions[0].id)).toBeUndefined();expect(entityVisible(f.scope,f.db.prepare('SELECT * FROM entities WHERE id=?').get(change.target_id)!)).toBe(false);
 expect(f.db.prepare("SELECT count(*) AS n FROM relations WHERE tenant_id=? AND source_id=? AND status='draft'").get(f.tenantId,f.mentions[0].id)!.n).toBe(1);
 const restored=await f.submit();expect(restored.status).toBe('applied');expect(restored.target_id).toBe(change.target_id);
 f.db.prepare("UPDATE entities SET name='Another name' WHERE id=?").run(change.target_id);
 await expect(rollbackKnowledgeChange(f.principal,f.scope,restored.id)).rejects.toMatchObject({code:'ROLLBACK_CONFLICT'});
});

it('invalidates a mapping after the prose version changes or is deleted',async()=>{
 const f=await fixture();const change=await f.submit();
 await ingestDocument({...f.input,documentId:f.prose.documentId,expectedVersion:1,buffer:Buffer.from('Server A uses Storage X.\nChanged operating note.')});
 expect(resolveRegisteredMention(f.tenantId,f.mentions[0].id)).toBeUndefined();
 expect(identityEvidenceBound(change.after,[f.anchor(f.prose.documentId).evidence_id])).toBe(false);
 expect((await f.submit()).verification.hold_reasons).toContain('ENTITY_MENTION_MAPPING_UNPROVEN');
 deleteDocumentCascade({tenantId:f.tenantId,documentId:f.metadata.documentId,principalId:f.principal.principalId,correlationId:id('trace')});
 expect(entityVisible(f.scope,f.db.prepare('SELECT * FROM entities WHERE id=?').get(change.target_id)!)).toBe(false);
});

it('publishes a named relation only after both exact identities, source review and grounding rules pass',async()=>{
 const f=await fixture();
 saveGroundingRule(f.principal,f.scope,{target_type:'relation',predicate:'USES',package_id:f.packId,template:'{subject} uses {object}.',cardinality:'many',reason:'Explicit subject and object.'});
 f.review(f.prose.documentId);const a=await f.submit(),b=await f.submit(1);
 expect([a.status,b.status]).toEqual(['applied','applied']);
 const candidate=()=>f.db.prepare("SELECT c.* FROM ontology_relation_candidates c JOIN relations r ON r.id=c.relation_id WHERE c.tenant_id=? AND r.source_id=? AND r.target_id=? AND c.state<>'retired'").get(f.tenantId,a.target_id,b.target_id) as Row;
 await expect.poll(()=>{recoverAutomaticRelationVerifications(100);return candidate()?.state;},{timeout:10000,interval:100}).toBe('applied');
 const relation=f.db.prepare('SELECT * FROM relations WHERE id=?').get(candidate().relation_id) as Row;expect(relationVisible(f.scope,relation)).toBe(true);
 await f.submit();expect(relationVisible(f.scope,relation)).toBe(true);
 f.review(f.metadata.documentId,{trust_level:'unreviewed'});expect(relationVisible(f.scope,relation)).toBe(false);
});

it('uses the same registration contract from MCP and REST and preserves the request key',async()=>{
 const f=await fixture();const proposal=f.proposal();delete proposal.entity.mentions;
 const mcp=await callTool('knowledge.propose_change',proposal,f.principal,f.scope,id('trace'));
 expect(mcp.data.status,JSON.stringify(mcp.data)).toBe('applied');
 const cookie=`paikp_session=${createLocalSession(f.principal.principalId).token}`;
 // Exercise HTTP through a genuine local session instead of trusting demo headers.
 const response=await request(createApp()).post('/api/v1/knowledge-changes').set('Cookie',cookie).set('Origin','http://127.0.0.1').send(proposal);
 expect(response.status,response.body).toBe(201);expect(response.body.id).toBe(mcp.data.id);
});

it('prepares current metadata for human registration and requires a revision for replacing its evidence',async()=>{
 const f=await fixture();const preview=previewEntityRegistrations(f.scope,f.metadata.documentId);
 expect(preview.items).toHaveLength(2);expect(preview.items[0].entity.mention_ids).toEqual([f.mentions[0].id]);
 const first=await f.submit(1),target=getKnowledgeChangeTarget(f.principal,f.scope,'entity',first.target_id);
 f.entries[1].properties.capacity=200;
 await ingestDocument({...f.metadataInput,documentId:f.metadata.documentId,expectedVersion:1,buffer:Buffer.from(JSON.stringify({entities:f.entries}))});
 f.review(f.metadata.documentId);
 expect((await f.submit(1)).verification.hold_reasons).toContain('ENTITY_IDENTITY_CONFLICT');
 const proposal=f.proposal(1);delete proposal.entity.mentions;
 const updated=await submitKnowledgeChange(f.principal,f.scope,{...proposal,target_id:first.target_id,base_revision:target.revision});
 expect(updated.status).toBe('applied');expect(JSON.parse(updated.after.properties_json)).toEqual({capacity:200});
 await expect(submitKnowledgeChange(f.principal,f.scope,{...proposal,request_key:id('stale'),target_id:first.target_id,base_revision:target.revision})).rejects.toMatchObject({code:'TARGET_REVISION_CONFLICT'});
 const rollback=await rollbackKnowledgeChange(f.principal,f.scope,updated.id);expect(rollback.status).toBe('rolled_back');
 expect(registeredEntityCurrent(first.after)).toBe(false); // Restoring old proof never asserts that a replaced source is current.
 const fresh=previewEntityRegistrations(f.scope,f.metadata.documentId);expect(fresh.items[1].target_id).toBe(first.target_id);
});

it('enforces remote Agent grants for registration, target revision reads and source review',async()=>{
 const f=await fixture(),app=createApp();const credentials=createAgentConnection(f.principal,{name:'Identity agent',scopes:['knowledge:read','knowledge:propose']});
 const auth='Bearer '+credentials.access_token,proposal=f.proposal();delete proposal.entity.mentions;
 const rpc=(await request(app).post('/mcp').set('Authorization',auth).send({jsonrpc:'2.0',id:id('rpc'),method:'tools/call',params:{name:'knowledge.propose_change',arguments:proposal}}).expect(200)).body;
 expect(rpc.error).toBeUndefined();const created=rpc.result.structuredContent.data;expect(created.status).toBe('applied');
 const target='/api/v1/knowledge-change-targets/entity/'+created.target_id;
 await request(app).get(target).set('Authorization',auth).expect(200);
 const repeated=(await request(app).post('/api/v1/knowledge-changes').set('Authorization',auth).send(proposal).expect(201)).body;expect(repeated.id).toBe(created.id);
 await request(app).patch('/api/v1/documents/'+f.metadata.documentId+'/source-provenance').set('Authorization',auth).send({}).expect(403);
 await request(app).post('/api/v1/knowledge-changes/'+created.id+'/rollback').set('Authorization',auth).send({}).expect(403);
 const reader=createAgentConnection(f.principal,{name:'Reader',scopes:['knowledge:read']});
 await request(app).post('/api/v1/knowledge-changes').set('Authorization','Bearer '+reader.access_token).send(proposal).expect(403);
 revokeAgentConnection(f.principal,credentials.connection_id);
 await request(app).get(target).set('Authorization',auth).expect(401);
});

it('does not expose identities or historical source records to a narrower collection scope',async()=>{
 const f=await fixture(),change=await f.submit();const narrow=AuthorizationService.resolveScope({...f.principal,collectionIds:[]});
 expect(entityVisible(narrow,change.after)).toBe(false);
 expect(()=>getKnowledgeChangeTarget(f.principal,narrow,'entity',change.target_id)).toThrow();
 expect(()=>previewEntityRegistrations(narrow,f.metadata.documentId)).toThrow();
});

it('requires access to the whole structured source, including fragments beyond the selected anchor',async()=>{
 const f=await fixture();const fragment=f.db.prepare('SELECT * FROM fragments WHERE tenant_id=? AND document_id=? LIMIT 1').get(f.tenantId,f.metadata.documentId) as Row;
 const columns=Object.keys(fragment),other={...fragment,id:id('fragment'),security_label:'restricted'};
 f.db.prepare(`INSERT INTO fragments(${columns.join(',')}) VALUES(${columns.map(()=>'?').join(',')})`).run(...columns.map(k=>other[k]));
 const narrow=AuthorizationService.resolveScope({...f.principal,clearance:'internal'}),p=f.proposal();delete p.entity.mentions;
 const result=await submitKnowledgeChange(f.principal,narrow,p);expect(result.verification.hold_reasons).toContain('ENTITY_SOURCE_UNAVAILABLE');
 const approved=await f.submit();expect(approved.status).toBe('applied');expect(entityVisible(narrow,approved.after)).toBe(false);
});

it('keeps the published OpenAPI registration contract aligned with runtime validation',async()=>{
 const f=await fixture(),proposal=f.proposal();delete proposal.entity.mentions;
 const spec=JSON.parse(fs.readFileSync(config.openApiPath,'utf8'));
 const ajv=new Ajv2020({strict:false,validateFormats:false});
 const validate=ajv.compile({...spec.components.schemas.KnowledgeProposal,components:spec.components});
 expect(validate(proposal),JSON.stringify(validate.errors)).toBe(true);
 expect(validate({...proposal,title:'Unverified title'})).toBe(false);
 expect(validate({...proposal,claims:[{id:'fake'}]})).toBe(false);
 expect(validate({...proposal,entity:{...proposal.entity,extra:true}})).toBe(false);
});

it('resolves a held registration in the review queue only while its rechecked identity remains current',async()=>{
 const f=await fixture({review:false}),held=await f.submit();
 const item=()=>getReviewItem(f.principal,f.scope,'change',held.id);
 expect(item().title).toBe('Server A');f.review(f.metadata.documentId);
 recheckReviewChange(f.principal,f.scope,held.id,{revision:item().revision,request_key:id('recheck')});
 await expect.poll(()=>item().status,{timeout:10000,interval:100}).toBe('resolved');
 expect(item().automatically_resolved).toBe(true);
 f.review(f.metadata.documentId,{trust_level:'unreviewed'});expect(item().status).toBe('open');
});

it('separates the same source ID in different projects and rejects cross-project name mappings',async()=>{
 const f=await fixture(),first=await f.submit();
 const principal={...f.principal,projectIds:['project-b']},scope=AuthorizationService.resolveScope(principal);
 f.db.prepare('UPDATE local_users SET project_ids_json=? WHERE id=?').run(JSON.stringify(principal.projectIds),principal.principalId);
 const entries=[{...f.entries[0],mentions:[]}];
 const other=await ingestDocument({...f.metadataInput,projectId:'project-b',actingPrincipal:principal,accessScope:scope,buffer:Buffer.from(JSON.stringify({entities:entries}))});
 reviewSourceProvenance(principal,scope,other.documentId,{revision:getSourceProvenance(scope,other.documentId)!.revision,reason:'Verified project-specific registry',trust_level:'verified',source_class:'primary',content_origin:'human'});
 const proposal=f.proposal(0,{...f.anchor(other.documentId),mention_ids:[]});delete proposal.entity.mentions;
 const second=await submitKnowledgeChange(principal,scope,proposal);expect(second.status).toBe('applied');expect(second.target_id).not.toBe(first.target_id);
 expect(second.after.project_id).toBe('project-b');
 const wrong=await submitKnowledgeChange(principal,scope,{...proposal,request_key:id('wrong'),entity:{...proposal.entity,mention_ids:[f.mentions[0].id]}});
 expect(wrong.verification.hold_reasons).toContain('ENTITY_MENTION_MISMATCH');
});

it('preserves both current source ID registrations when a curator attempts a generic merge', async () => {
  const f = await fixture();
  const a = await f.submit(), b = await f.submit(1);
  const cookie = 'paikp_session=' + createLocalSession(f.principal.principalId).token;
  const app = createApp();
  const read = (key: string) => request(app).get('/api/v1/entities/' + key).set('Cookie', cookie).expect(200);
  const before = await read(a.target_id);
  await request(app).post('/api/v1/entities/merge').set('Cookie', cookie).set('Origin', 'http://127.0.0.1')
    .set('idempotency-key', crypto.randomUUID()).send({ canonical_id: a.target_id, duplicate_id: b.target_id }).expect(422);
  expect((await read(a.target_id)).body.aliases).toEqual(before.body.aliases);
  expect((await read(b.target_id)).body.identity_kind).toBe('instance');
});

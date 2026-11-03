import {expect,it} from 'vitest';
import {applyOntologyPackImport,validateOntologyPayload,assertOntologyState,ontologyEntityForStorage,proposeOntologyExtension} from './ontology.js';
import {id,nowIso} from './id.js';
import {getDb} from './db.js';
import {exportKnowledgePackage,importKnowledgePackage} from './packages.js';
import {diagnoseOntologyEntities} from './ontology-diagnostics.js';
import {ingestDocument} from './ingest.js';
import {AuthorizationService} from './authz.js';
import type {Principal} from '../shared/types.js';
import {callTool} from './mcp.js';
import request from 'supertest';
import {createApp} from './app.js';

function fixture() {
 const tenant=id('type_tenant'),pack=id('type_pack');
 const properties=[
  {name:'diameter',domain:'Wafer',value_type:'number',schema:{minimum:1,maximum:400}},
  {name:'count',domain:'Wafer',value_type:'integer'},
  {name:'enabled',domain:'Wafer',value_type:'boolean'},
  {name:'code',domain:'Wafer',value_type:'string'},
  {name:'tags',domain:'Wafer',value_type:'string[]'},
  {name:'optional',domain:'Wafer',value_type:'number',nullable:true},
  {name:'required_value',domain:'Wafer',value_type:'string',required:true},
 ];
 applyOntologyPackImport(tenant,'tester',pack,'col_types',{classes:['Wafer'],properties},true);
 const validate=(values:Record<string,unknown>,top:Record<string,unknown>={})=>validateOntologyPayload(tenant,{entity:{name:'W1',type:'Wafer',properties:{required_value:'present',...values},...top}},pack);
 return {tenant,pack,validate};
}

it('applies universal properties and constraints to concrete types and preserves their values',()=>{
 const tenant=id('universal'),pack=id('universal_pack');
 applyOntologyPackImport(tenant,'tester',pack,'col_universal',{properties:[{name:'origin',domain:'Entity',required:true,value_type:'string'}],
  constraints:[{class:'Entity',required_properties:['owner']}],classes:[{name:'Entity',required_properties:['reference']}]},true);
 const validate=(entity:Record<string,unknown>)=>validateOntologyPayload(tenant,{entity:{type:'Document',name:'D',...entity}},pack);
 expect(validate({}).errors.join(' ')).toMatch(/origin/u);
 expect(validate({origin:'source'}).errors.join(' ')).toMatch(/owner/u);
 expect(validate({origin:'source',owner:'team'}).errors.join(' ')).toMatch(/reference/u);
 expect(validate({origin:7,owner:'team',reference:'r'}).valid).toBe(false);
 const stored=ontologyEntityForStorage(tenant,{type:'Document',name:'D',origin:'source',owner:'team',reference:'r'},pack);
 expect(JSON.parse(String(stored.properties_json)).origin).toBe('source');
});

it('requires independent review before adding new typed constraints to an existing class',async()=>{
 const tenant=id('type_review'),app=createApp(),headers={'x-tenant-id':tenant,'x-principal-id':'requester','x-roles':'knowledge-curator','idempotency-key':id('req')};
 const pending=(await request(app).post('/api/v1/ontology/extensions').set(headers).send({scope_type:'tenant',description:'Add typed property',
  properties:[{name:'capacity',domain:'System',value_type:'number'}],change_kind:'addition'}).expect(202)).body;
 expect(pending.approval_id).toBeTruthy();
 expect(validateOntologyPayload(tenant,{entity:{name:'S',type:'System',capacity:'unknown'}}).valid).toBe(true);
 await request(app).post('/api/v1/approvals/'+pending.approval_id+'/decision').set({...headers,'x-principal-id':'reviewer','x-roles':'knowledge-admin','idempotency-key':id('req')})
  .send({decision:'approved',reason:'Existing values and migration impact reviewed.'}).expect(200);
 expect(validateOntologyPayload(tenant,{entity:{name:'S',type:'System',capacity:'unknown'}}).valid).toBe(false);
});

it('validates serialized properties and preserves accepted fields through package export/import',()=>{
 const tenant=id('typed_import'),db=getDb(),entity=id('typed_entity');
 const principal:Principal={tenantId:tenant,principalId:'admin',displayName:'Admin',roles:['admin','knowledge-admin'],collectionIds:['*'],projectIds:['*'],clearance:'restricted',locale:'en'};
 proposeOntologyExtension(tenant,principal,{scope_type:'tenant',description:'Typed capacity',classes:['TypedStorage'],properties:[{name:'capacity',domain:'TypedStorage',value_type:'number'}],change_kind:'addition'},id('trc'));
 const normalized=ontologyEntityForStorage(tenant,{id:entity,name:'Storage',type:'TypedStorage',capacity:300,properties:{enabled:false}});
 db.prepare("INSERT INTO entities(id,tenant_id,type,name,properties_json,created_at,updated_at) VALUES(?,?,'TypedStorage','Storage',?,?,?)").run(entity,tenant,normalized.properties_json as string,nowIso(),nowIso());
 const exportCopy=()=>exportKnowledgePackage({tenantId:tenant,principalId:'admin',correlationId:id('trc')}).package as any;
 const valid=exportCopy();
 expect(valid.sections.knowledge.entities.find((row:any)=>row.id===entity).properties).toEqual({capacity:300,enabled:false});
 db.prepare('DELETE FROM entities WHERE tenant_id=? AND id=?').run(tenant,entity);
 expect(importKnowledgePackage({tenantId:tenant,principal,correlationId:id('trc'),package:valid,mergeStrategy:'skip'}).status).toBe('imported');
 expect(JSON.parse(String(db.prepare('SELECT properties_json FROM entities WHERE id=?').get(entity)!.properties_json))).toEqual({capacity:300,enabled:false});
 db.prepare('UPDATE entities SET properties_json=? WHERE id=?').run('{"capacity":"bad"}',entity);
 const invalid=exportCopy();db.prepare('DELETE FROM entities WHERE tenant_id=? AND id=?').run(tenant,entity);
 expect(()=>importKnowledgePackage({tenantId:tenant,principal,correlationId:id('trc'),package:invalid,mergeStrategy:'skip'})).toThrow(/capacity.*number/u);
 expect(db.prepare('SELECT 1 FROM entities WHERE id=?').get(entity)).toBeUndefined();
 expect(validateOntologyPayload(tenant,{entity:{name:'S',type:'System',properties_json:'{bad'}}).valid).toBe(false);
 expect(validateOntologyPayload(tenant,{entity:{name:'S',type:'System',properties_json:'{"capacity":3}',properties:{capacity:4}}}).valid).toBe(false);
});

it('uses the same strict type validation through the MCP tool and extension HTTP route',async()=>{
 const f=fixture(),principal:Principal={tenantId:f.tenant,principalId:'curator',displayName:'Curator',roles:['employee','knowledge-curator'],collectionIds:['col_types'],projectIds:[],clearance:'internal',locale:'en'};
 const result=await callTool('ontology.validate',{package_id:f.pack,payload:{entity:{type:'Wafer',name:'W',properties:{required_value:'yes',diameter:'unknown'}}}},principal,AuthorizationService.resolveScope(principal),id('trc'));
 expect(result.data).toMatchObject({valid:false,errors:expect.arrayContaining([expect.stringMatching(/diameter.*number/u)])});
 const rejected=await request(createApp()).post('/api/v1/ontology/extensions').set({'x-tenant-id':f.tenant,'x-principal-id':'curator','x-roles':'knowledge-curator','x-collections':'col_types','idempotency-key':id('req')})
  .send({scope_type:'package',package_id:f.pack,description:'Unsupported definition',properties:[{name:'invalid',domain:'Wafer',value_type:'object'}]}).expect(400);
 expect(rejected.body.code).toBe('ONTOLOGY_EXTENSION_SCHEMA_INVALID');
});

it('reports legacy errors without modifying values, respects source scope, and invalidates diagnosis cursors',async()=>{
 const f=fixture(),db=getDb();
 const principal:Principal={tenantId:f.tenant,principalId:'reviewer',displayName:'Reviewer',roles:['employee','knowledge-curator'],collectionIds:['col_types'],projectIds:[],clearance:'internal',locale:'en'};
 const source=await ingestDocument({tenantId:f.tenant,principalId:'reviewer',collectionId:'col_types',title:'Typed evidence',filename:'typed.md',mimeType:'text/markdown',buffer:Buffer.from('A measured wafer diameter requires a number.')});
 const evidence=db.prepare('SELECT id FROM evidence WHERE document_id=?').get(source.documentId)!.id;
 const inserted:string[]=[];
 for(let n=0;n<3;n++) {
  const entity=id('legacy_typed');inserted.push(entity);
  db.prepare("INSERT INTO entities(id,tenant_id,type,name,properties_json,evidence_id,security_label,created_at,updated_at) VALUES(?,?,'Wafer',?,?,?, ?,?,?)")
   .run(entity,f.tenant,'Legacy '+n,JSON.stringify({required_value:'yes',diameter:'wrong'}),evidence,n===2?'restricted':'internal',nowIso(),nowIso());
 }
 const before=db.prepare('SELECT id,properties_json FROM entities WHERE tenant_id=? ORDER BY id').all(f.tenant);
 const scope=AuthorizationService.resolveScope(principal),first=diagnoseOntologyEntities(scope,{packageId:f.pack,limit:1});
 expect(first.items).toHaveLength(1);expect(first.items[0].errors.join(' ')).toContain('diameter');expect(first.cursor).toBeTruthy();
 const second=diagnoseOntologyEntities(scope,{packageId:f.pack,limit:1,cursor:first.cursor!});
 expect(second.items).toHaveLength(1);expect(second.items[0].entity_id).not.toBe(first.items[0].entity_id);
 expect(JSON.stringify([first,second])).not.toContain('Legacy 2');
 expect(db.prepare('SELECT id,properties_json FROM entities WHERE tenant_id=? ORDER BY id').all(f.tenant)).toEqual(before);
 const denied=AuthorizationService.resolveScope({...principal,collectionIds:[]});
 expect(()=>diagnoseOntologyEntities(denied,{packageId:f.pack})).toThrow(/지식팩/u);
 db.prepare('UPDATE entities SET properties_json=? WHERE id=?').run('{"required_value":"yes","diameter":300}',inserted[0]);
 expect(()=>diagnoseOntologyEntities(scope,{packageId:f.pack,cursor:first.cursor!})).toThrow(/바뀌었습니다/u);
 const headers={'x-tenant-id':f.tenant,'x-principal-id':'reviewer','x-roles':'knowledge-curator','x-collections':'col_types','x-clearance':'internal'};
 const app=createApp();
 await request(app).get('/api/v1/ontology/entity-diagnostics').set(headers).query({package_id:f.pack}).expect(200);
 await request(app).get('/api/v1/ontology/entity-diagnostics').set({...headers,'x-roles':'employee'}).expect(403);
 await request(app).get('/api/v1/ontology/entity-diagnostics').set(headers).query({limit:101}).expect(400);
 await request(app).get('/api/v1/ontology/entity-diagnostics').set(headers).query({cursor:'bad'}).expect(400);
});

it('keeps domain and schema constraints conjunctive, including global declarations and explicit null restrictions',()=>{
 const f=fixture();
 applyOntologyPackImport(f.tenant,'tester',f.pack,'col_types',{properties:[
  {name:'global_flag',value_type:'boolean'},
  {name:'mode',domain:'Wafer',value_type:'string',schema:{enum:['A','B']},json_schema:{minLength:1}},
  {name:'nullable_with_schema',domain:'Wafer',value_type:'number',nullable:true,schema:{type:'number',minimum:0}},
 ]},true);
 expect(f.validate({mode:'C'}).valid).toBe(false);expect(f.validate({mode:'A',global_flag:true}).valid).toBe(true);
 expect(f.validate({global_flag:'true'}).valid).toBe(false);
 expect(f.validate({nullable_with_schema:null}).valid).toBe(false);
 expect(validateOntologyPayload(f.tenant,{entity:{type:'System',name:'S',properties:{diameter:'not for System'}}},f.pack).valid).toBe(true);
});
it('enforces primitive and existing string-array types without coercion',()=>{
 const f=fixture();
 expect(f.validate({diameter:300,count:3,enabled:false,code:'A',tags:['a','b']}).valid).toBe(true);
 for(const [key,value,type] of [['diameter','300','number'],['count',1.5,'integer'],['enabled','false','boolean'],['code',5,'string'],['tags',['a',5],'string[]']]) {
  const result=f.validate({[String(key)]:value});expect(result.valid).toBe(false);expect(result.errors.join(' ')).toContain(key);expect(result.errors.join(' ')).toContain(type);
 }
 expect(f.validate({diameter:NaN}).valid).toBe(false);expect(f.validate({diameter:Infinity}).valid).toBe(false);
});
it('separates absence, null and required declarations and combines JSON Schema rules',()=>{
 const f=fixture();
 expect(f.validate({}).valid).toBe(true);
 expect(f.validate({optional:null}).valid).toBe(true);
 expect(f.validate({diameter:null}).valid).toBe(false);
 expect(f.validate({diameter:500}).valid).toBe(false);
 expect(validateOntologyPayload(f.tenant,{entity:{name:'W1',type:'Wafer'}},f.pack).valid).toBe(false);
 expect(f.validate({required_value:null}).valid).toBe(false);
});
it('checks both property locations and rejects conflicting representations',()=>{
 const f=fixture();
 expect(f.validate({diameter:300},{diameter:300}).valid).toBe(true);
 expect(f.validate({diameter:300},{diameter:200}).errors.join(' ')).toMatch(/diameter.*conflict/i);
 expect(f.validate({custom:'one'},{custom:'two'}).valid).toBe(false);
 expect(f.validate({},{diameter:'unknown'}).valid).toBe(false);
 expect(f.validate({},{properties:[]}).valid).toBe(false);
});
it('rejects unsupported declarations and invalid schemas at definition save time',()=>{
 const state={classes:['Wafer'],properties:[],relation_types:[],constraints:[],tool_aliases:{}};
 for(const property of [{name:'x',domain:'Wafer',value_type:'date'},{name:'x',domain:'Wafer',value_type:'array'},
  {name:'x',domain:'Wafer',value_type:'number',nullable:'true'},{name:'x',domain:'Wafer',schema:{type:'not-a-type'}}]) {
  expect(()=>assertOntologyState({...state,properties:[property]})).toThrow();
 }
});

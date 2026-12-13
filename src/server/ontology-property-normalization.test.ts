import {readFileSync} from 'node:fs';
import {expect, it} from 'vitest';
import type {Principal} from '../shared/types.js';
import {AuthorizationService} from './authz.js';
import {id, nowIso} from './id.js';
import {getDb} from './db.js';
import {ingestDocument} from './ingest.js';
import {diagnoseOntologyEntities} from './ontology-diagnostics.js';
import {exportKnowledgePackage, importKnowledgePackage} from './packages.js';
import {callTool} from './mcp.js';
import {applyOntologyPackImport, ontologyEntityForStorage} from './ontology.js';

const semiconductor = JSON.parse(readFileSync('packs/semiconductor-8-processes/ontology-pack.json','utf8'));
const stage = {type:'ProcessStage',name:'Etch'};

function fixture(state = semiconductor.state) {
  const tenant = id('tenant'), pack = id('pack'), collection = id('collection');
  applyOntologyPackImport(tenant, 'curator', pack, collection, state, true);
  const principal: Principal = {tenantId:tenant, principalId:'curator', displayName:'Curator', roles:['employee','knowledge-curator'],
    collectionIds:[collection], projectIds:[], clearance:'internal', locale:'en'};
  const scope = AuthorizationService.resolveScope(principal);
  const validate = (entity: Record<string,unknown>) => callTool('ontology.validate', {package_id:pack,payload:{entity}}, principal, scope, id('trc'));
  return {tenant,pack,collection,scope,principal,validate};
}

it('checks the semiconductor pack stage bounds in every MCP property representation', async () => {
  const {validate} = fixture();
  for (const [value,valid] of [[0,false],[1,true],[8,true],[9,false],['8',false],[null,false],[undefined,true]] as const) {
    const properties = value === undefined ? {} : {stage_order:value};
    for (const fields of [properties, {properties}, {properties_json:JSON.stringify(properties)}]) {
      expect((await validate({...stage,...fields})).data, JSON.stringify(fields)).toMatchObject({valid});
    }
  }
  expect((await validate({...stage,stage_order:1,properties:{stage_order:8}})).data).toMatchObject({valid:false,errors:[expect.stringMatching(/conflict/u)]});
});

it('applies legacy top-level class schemas to nested and stored properties', async () => {
  const {validate} = fixture({
    classes:[{name:'ProcessStage',json_schema:{required:['stage_order'],properties:{stage_order:{maximum:4}}}}],
    properties:[{name:'stage_order',domain:'ProcessStage',value_type:'integer'}],
  });
  for (const [stage_order,valid] of [[4,true],[5,false]] as const) {
    const properties = {stage_order};
    for (const fields of [properties,{properties},{properties_json:JSON.stringify(properties)}]) {
      expect((await validate({...stage,...fields})).data, JSON.stringify(fields)).toMatchObject({valid});
    }
  }
});

it('checks declared summary in every representation without trusting nested identity or access fields', async () => {
  const {tenant,pack,validate} = fixture({
    classes:[{name:'ProcessStage',schema:{properties:{properties:{properties:{summary:{minLength:3}}}}}}],
    properties:[{name:'summary',domain:'ProcessStage',value_type:'string'},'tenant_id','security_label','id'],
  });
  for (const fields of [{summary:'x'},{properties:{summary:'x'}},{properties_json:'{"summary":"x"}'}]) {
    expect((await validate({...stage,...fields})).data, JSON.stringify(fields)).toMatchObject({valid:false});
  }
  for (const fields of [{summary:'Etch'},{properties:{summary:'Etch'}}]) {
    const stored = ontologyEntityForStorage(tenant,{...stage,...fields},pack);
    expect(JSON.parse(String(stored.properties_json))).toEqual({summary:'Etch'});
    expect((await validate(stored)).data).toEqual({valid:true,errors:[]});
  }
  const nested = {tenant_id:'other',security_label:'public',id:'forged'};
  const stored = ontologyEntityForStorage(tenant,{...stage,properties:nested},pack);
  for (const key of Object.keys(nested)) expect(stored).not.toHaveProperty(key);
});

it('stores mixed input as one property bag and accepts the returned entity unchanged', async () => {
  const {tenant,pack,validate} = fixture();
  const entity = {...stage, stage_order:1, properties:{process_family:'Etch'}};
  const stored = ontologyEntityForStorage(tenant, entity, pack);
  expect(JSON.parse(String(stored.properties_json))).toEqual({stage_order:1,process_family:'Etch'});
  expect((await validate(stored)).data).toEqual({valid:true,errors:[]});
  expect(entity.properties).toEqual({process_family:'Etch'});
});

it('warns about undeclared and out-of-domain properties without rejecting or discarding them', async () => {
  const {tenant,pack,validate} = fixture();
  const properties = {stage_order:9,stage_oder:'unregistered'};
  for (const fields of [properties,{properties},{properties_json:JSON.stringify(properties)}]) {
    const person = {name:'Sam',type:'Person',...fields};
    const result = await validate(person);
    expect(result.data).toMatchObject({valid:true,errors:[]});
    expect(result.warnings).toEqual(expect.arrayContaining([
      expect.stringMatching(/Person\.stage_order.*domain.*ProcessStage/u),
      expect.stringMatching(/Person\.stage_oder.*not declared/u),
    ]));
    const stored = ontologyEntityForStorage(tenant,person,pack);
    expect(JSON.parse(String(stored.properties_json))).toEqual(properties);
  }
});

async function legacySource(tenant:string, collection:string) {
  await ingestDocument({tenantId:tenant, principalId:'curator', collectionId:collection, title:'Etch', filename:'etch.md',
    mimeType:'text/markdown', buffer:Buffer.from('Process stage records')});
  const snapshot = () => exportKnowledgePackage({tenantId:tenant,principalId:'curator',correlationId:id('trc')}).package as
    {sections:{knowledge:{provenance:{evidence:{id:string}[]},entities:{id:string,properties:unknown}[]}}};
  const evidence = snapshot().sections.knowledge.provenance.evidence[0].id;
  return {snapshot,evidence};
}

it('diagnoses stored stage numbers and open metadata without changing the exported entities', async () => {
  const {tenant,pack,scope,collection} = fixture();
  const {snapshot,evidence} = await legacySource(tenant,collection);
  const insert = getDb().prepare('INSERT INTO entities(id,tenant_id,type,name,properties_json,evidence_id,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)');
  const examples = [
    ['lower',{stage_order:0}], ['first',{stage_order:1}], ['last',{stage_order:8}], ['upper',{stage_order:9}],
    ['string',{stage_order:'8'}], ['null',{stage_order:null}], ['missing',{}], ['typo',{stage_oder:7}],
  ] as const;
  for (const [name,properties] of examples) {
    insert.run(id('legacy'),tenant,stage.type,name,JSON.stringify(properties),evidence,nowIso(),nowIso());
  }
  const before = snapshot().sections.knowledge.entities;
  const page = diagnoseOntologyEntities(scope,{packageId:pack});
  const rows = page.items.filter(row => row.type === stage.type);
  expect(rows.filter(row => row.errors.length).map(row => row.name).sort()).toEqual(['lower','null','string','upper']);
  expect(rows.find(row => row.name === 'typo')).toMatchObject({errors:[],warnings:[expect.stringContaining('stage_oder')]});
  expect(page.read_only).toBe(true);
  expect(snapshot().sections.knowledge.entities).toEqual(before);
});

it('satisfies closed flat and nested entity schemas without adding extra property aliases', async () => {
  const flat = {stage_order:{type:'integer',minimum:1}};
  const nested = {properties:{type:'object',additionalProperties:false,properties:flat}};
  const schema = (fields:object) => ({
    type:'object',additionalProperties:false,properties:{type:{},name:{},id:{pattern:'^stage_'},...fields},required:Object.keys(fields),
  });
  const {validate,tenant,pack,scope,collection} = fixture({
    classes:[{name:'ProcessStage',schema:schema(flat)}],
    properties:[{name:'stage_order',domain:'ProcessStage',value_type:'integer'}],
    constraints:[{entity_type:'ProcessStage',schema:schema(nested)}],
  });
  for (const fields of [{stage_order:1},{properties:{stage_order:1}},{properties_json:'{"stage_order":1}'}]) {
    expect((await validate({...stage,...fields})).data).toEqual({valid:true,errors:[]});
  }
  const {evidence} = await legacySource(tenant,collection);
  const stored = ontologyEntityForStorage(tenant,{...stage,stage_order:1},pack);
  const entityId = id('stage');
  getDb().prepare('INSERT INTO entities(id,tenant_id,type,name,properties_json,evidence_id,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)')
    .run(entityId,tenant,stage.type,stage.name,String(stored.properties_json),evidence,nowIso(),nowIso());
  const page = diagnoseOntologyEntities(scope,{packageId:pack});
  expect(page.checked).toBeGreaterThan(0);
  expect(page.items.filter(row => row.entity_id === entityId)).toEqual([]);
  expect((await validate({...stage,properties:{stage_order:0}})).data).toMatchObject({valid:false});
  expect((await validate({...stage,stage_order:1,id:'invalid'})).data).toMatchObject({valid:false,errors:expect.arrayContaining([expect.stringContaining('/id')])});
  expect((await validate({...stage,stage_order:1,extra:true})).data).toMatchObject({valid:false});
});

it('retains inherited stage_order across package import and warns only about the typo', async () => {
  const type = 'EtchStage';
  const {tenant,collection,principal,pack,scope} = fixture({
    ...semiconductor.state, classes:[...semiconductor.state.classes,{name:type,subClassOf:stage.type}],
  });
  const {snapshot,evidence} = await legacySource(tenant,collection);
  const entityId = id('legacy');
  const properties = {stage_order:8,stage_oder:'preserved'};
  const stored = ontologyEntityForStorage(tenant,{type,name:stage.name,...properties},pack);
  getDb().prepare('INSERT INTO entities(id,tenant_id,type,name,properties_json,evidence_id,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)')
    .run(entityId,tenant,type,stage.name,String(stored.properties_json),evidence,nowIso(),nowIso());
  const document = snapshot();
  getDb().prepare('DELETE FROM entities WHERE id=?').run(entityId);
  const imported = importKnowledgePackage({tenantId:tenant, principal:{...principal,roles:['admin','knowledge-admin']},
    correlationId:id('trc'), package:document, mergeStrategy:'skip'});
  expect(imported.status).toBe('imported');
  const diagnosis = diagnoseOntologyEntities(scope,{packageId:pack}).items.find(row=>row.entity_id===entityId);
  expect(diagnosis).toMatchObject({type,errors:[]});
  expect(diagnosis?.warnings).toEqual([expect.stringContaining('EtchStage.stage_oder')]);
  expect(snapshot().sections.knowledge.entities.find(row=>row.id===entityId)?.properties).toEqual(properties);
});

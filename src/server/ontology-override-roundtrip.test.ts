import {expect,it} from 'vitest';
import request from 'supertest';
import {createApp} from './app.js';
import {getEffectiveOntology} from './ontology.js';
import {id} from './id.js';

it('requires approval for a core overlay and removes it using a different letter case',async()=>{
 const tenant=id('case_roundtrip'),app=createApp();
 const headers={'x-tenant-id':tenant,'x-principal-id':'author','x-roles':'knowledge-curator'};
 const original=getEffectiveOntology(tenant);
 const approve=async(body:Record<string,unknown>)=>{
  const pending=await request(app).post('/api/v1/ontology/extensions').set({...headers,'idempotency-key':id('request')}).send(body).expect(202);
  expect(pending.body.approval_id).toBeTruthy();
  await request(app).post(`/api/v1/approvals/${pending.body.approval_id}/decision`)
   .set({...headers,'x-principal-id':'reviewer','x-roles':'knowledge-admin','idempotency-key':id('decision')})
   .send({decision:'approved',reason:'Reviewed relation scope and compatibility.'}).expect(200);
 };
 await approve({scope_type:'tenant',description:'Restrict core usage',change_kind:'addition',relation_types:[{name:'uses',domain:['Person'],range:['System']}]});
 expect(getEffectiveOntology(tenant).relation_types.filter(item=>typeof item==='object'&&String(item.name).toUpperCase()==='USES'))
  .toEqual([{name:'uses',domain:['Person'],range:['System']}]);
 await approve({scope_type:'tenant',description:'Remove usage override',change_kind:'removal',relation_types:['USES']});
 expect(getEffectiveOntology(tenant).extension_state).toEqual(original.extension_state);
 expect(getEffectiveOntology(tenant).relation_types).toEqual(original.relation_types);
});

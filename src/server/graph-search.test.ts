import {expect,it,vi} from 'vitest';
import request from 'supertest';
import {createApp} from './app.js';
import {getDb,transaction} from './db.js';
import {id,nowIso,sha256} from './id.js';
import {adapterRegistry} from './adapters.js';
import {AuthorizationService} from './authz.js';
import {ingestDocument} from './ingest.js';
import {answerQuestion,searchKnowledge,visibleFragmentRows,buildQueryPlan} from './search.js';
import type {Principal} from '../shared/types.js';
import {buildContextPack} from './context-pack.js';
import {createFixture} from '../../eval/ontology-fixture.js';
import {config} from './config.js';

type Row = Record<string,any>;
it('searches an empty tenant before its lazy ontology baseline exists',()=>{
  const tenantId=id('empty_search');
  const scope=AuthorizationService.resolveScope({tenantId,principalId:'reader',displayName:'Reader',roles:['employee'],collectionIds:[],projectIds:[],clearance:'internal',locale:'en'});
  expect(getDb().prepare('SELECT 1 FROM ontology_versions WHERE tenant_id=?').get(tenantId)).toBeUndefined();
  expect(searchKnowledge('new knowledge',scope).results).toEqual([]);
  expect(getDb().prepare('SELECT 1 FROM ontology_versions WHERE tenant_id=?').get(tenantId)).toBeTruthy();
});

async function fixture() {
  const tenantId=id('graph_tenant'),collectionId=id('graph_collection'),alias='GJQXZ',db=getDb();
  const principal:Principal={tenantId,principalId:'reader',displayName:'Reader',roles:['employee','knowledge-curator'],collectionIds:[collectionId],projectIds:[],clearance:'internal',locale:'en-US'};
  const scope=AuthorizationService.resolveScope(principal), input={tenantId,principalId:'reader',collectionId,filename:'source.md',mimeType:'text/markdown',securityLabel:'internal' as const};
  const source=await ingestDocument({...input,title:'Evidence record',buffer:Buffer.from('The measured operating interval is seven days.')});
  const proof=db.prepare('SELECT * FROM evidence WHERE tenant_id=? AND document_id=? ORDER BY id LIMIT 1').get(tenantId,source.documentId) as Row;
  const root=id('ent'),target=id('ent');
  for (const entityId of [root,target]) db.prepare(`INSERT INTO entities(id,tenant_id,type,name,aliases_json,status,security_label,evidence_id,created_at,updated_at)
    VALUES(?,?,'System',?,'[]','published','internal',?,?,?)`).run(entityId,tenantId,entityId===root?'QZXVK':'WQJXZ',entityId===target?proof.id:null,nowIso(),nowIso());
  db.prepare('INSERT INTO entity_aliases(tenant_id,entity_id,alias,normalized_alias) VALUES(?,?,?,?)').run(tenantId,root,alias,alias.toLowerCase());
  const edge=id('rel');
  db.prepare(`INSERT INTO relations(id,tenant_id,source_id,target_id,type,label,confidence,status,extractor_version,security_label,created_at)
    VALUES(?,?,?,?,'USES','uses',1,'approved','reviewed-test@1','internal',?)`).run(edge,tenantId,root,target,nowIso());
  return {db,tenantId,collectionId,alias,principal,scope,input,source,proof,root,target,edge};
}
function noise(f:Awaited<ReturnType<typeof fixture>>,count:number) {
  // A full independent document/version/fragment/anchor per newer irrelevant record.
  const tables=['documents','document_versions','fragments','evidence'];
  const original=tables.map(table => f.db.prepare(`SELECT * FROM ${table} WHERE tenant_id=? AND ${table==='documents'?'id':'document_id'}=? LIMIT 1`).get(f.tenantId,f.source.documentId) as Row);
  transaction(db => {
    for(let n=0;n<count;n++) {
      const doc=id('noise_doc'),version=id('noise_version'),fragment=id('noise_fragment'),evidence=id('noise_evidence');
      const content=`Unrelated material ${n}.`,contentHash=sha256(content),objectPath=`graph-fixtures/${f.tenantId}/${doc}.md`;
      adapterRegistry.resolve('objectStore').write(objectPath,Buffer.from(content));
      const at=new Date(Date.now()+n+1000).toISOString();
      const changes=[{id:doc,title:`Irrelevant ${n}`,content_hash:contentHash,created_at:at,updated_at:at},
        {id:version,document_id:doc,content_hash:contentHash,object_path:objectPath,normalized_content:content,created_at:at},
        {id:fragment,document_id:doc,version_id:version,content:`Unrelated material ${n}.`,vector_json:'[]',created_at:at},
        {id:evidence,document_id:doc,fragment_id:fragment,quote:`Unrelated material ${n}.`,created_at:at}];
      for(let index=0;index<tables.length;index++) {
        const row={...original[index],...changes[index]};
        db.prepare(`INSERT INTO ${tables[index]}(${Object.keys(row).join(',')}) VALUES(${Object.keys(row).map(()=>'?').join(',')})`).run(...Object.values(row));
      }
    }
  });
}

it('retrieves a graph-only source after 245 newer unrelated documents push it outside the recent window',async () => {
  const f=await fixture();
  expect(searchKnowledge(f.alias,f.scope,{type:'fragment',noCache:true}).results.some(row=>row.documentId===f.source.documentId&&row.matchedBy.includes('graph'))).toBe(true);
  noise(f,245);
  expect(visibleFragmentRows(f.scope,{}).some(row=>row.document_id===f.source.documentId)).toBe(false);
  const result=searchKnowledge(f.alias,f.scope,{type:'fragment',noCache:true});
  expect(result.results.some(row=>row.documentId===f.source.documentId&&row.matchedBy.includes('graph'))).toBe(true);
});

it('retrieves the relation own evidence even when neither endpoint uses that document as its representative evidence',async () => {
  const f=await fixture();
  const source=await ingestDocument({...f.input,title:'Relation authority',buffer:Buffer.from('This independent record establishes the observed connection.')});
  const proof=f.db.prepare('SELECT * FROM evidence WHERE tenant_id=? AND document_id=? LIMIT 1').get(f.tenantId,source.documentId) as Row;
  f.db.prepare('UPDATE relations SET evidence_id=? WHERE id=?').run(proof.id,f.edge);
  const result=searchKnowledge(f.alias,f.scope,{type:'fragment',noCache:true});
  expect(result.results.find(row=>row.documentId===source.documentId)).toMatchObject({matchedBy:expect.arrayContaining(['graph']),evidence:{evidenceId:proof.id}});
});

it('keeps direct evidence first and ranks visible endpoint evidence by entity ID after access changes',async()=>{
  const f=await fixture(), earlier='a_'+id('endpoint');
  const uploadAnchor=async(title:string)=>{
    const doc=await ingestDocument({...f.input,title,buffer:Buffer.from(title+' inspection record.')});
    return String(f.db.prepare('SELECT id FROM evidence WHERE document_id=?').get(doc.documentId)!.id);
  };
  const direct=await uploadAnchor('Direct'),representative=await uploadAnchor('Earlier endpoint');
  f.db.prepare(`INSERT INTO entities(id,tenant_id,type,name,status,security_label,evidence_id,created_at,updated_at)
    VALUES(?,?,'System','Earlier','published','internal',?,?,?)`).run(earlier,f.tenantId,representative,nowIso(),nowIso());
  f.db.prepare(`INSERT INTO relations(id,tenant_id,source_id,target_id,type,label,confidence,status,extractor_version,evidence_id,security_label,created_at)
    VALUES(?,?,?,?,'USES','uses',1,'approved','reviewed-test@1',?,'internal',?)`).run(id('rel'),f.tenantId,f.root,earlier,direct,nowIso());
  const ranked=()=>searchKnowledge(f.alias,f.scope,{type:'fragment',vectorIds:[],noCache:true,diagnostics:true}).results
    .map(row=>[row.evidence?.evidenceId,row.diagnostics?.rrfRankInputs.find(input=>input.route==='graph')?.rank]);
  expect(ranked()).toEqual([[direct,1],[representative,2],[f.proof.id,3]]);
  f.db.prepare("UPDATE entities SET security_label='restricted' WHERE id=?").run(earlier);
  expect(ranked()).toEqual([[f.proof.id,1]]);
});

it('keeps separate named roots in comparisons while ignoring an alias nested inside a longer name',async()=>{
  const f=await fixture();
  for(const [entityId,alias] of [[f.root,'North Bridge'],[f.target,'Bridge'],[f.target,'South']])
    f.db.prepare('INSERT INTO entity_aliases(tenant_id,entity_id,alias,normalized_alias) VALUES(?,?,?,?)').run(f.tenantId,entityId,alias,alias.toLowerCase().replace(/\s/gu,''));
  const fullName = buildQueryPlan('North Bridge System', f.scope);
  expect(fullName.entityIds).toEqual([f.root]);
  expect(fullName.expandedTerms).not.toContain('WQJXZ');
  expect(buildQueryPlan('North Bridge는 System',f.scope).entityIds).toEqual([f.root]);
  expect(new Set(buildQueryPlan('Compare North Bridge and South System',f.scope).entityIds)).toEqual(new Set([f.root,f.target]));
  expect(new Set(buildQueryPlan('North Bridge and Bridge System',f.scope).entityIds)).toEqual(new Set([f.root,f.target]));
});

it('collects two-hop evidence for an explicit alias without mixing unrelated class instances or crossing a hidden middle',async()=>{
  const f=await fixture(),end=id('end'),otherRoot=id('other'),otherEnd=id('other');
  for(const entityId of [end,otherRoot,otherEnd]) f.db.prepare(`INSERT INTO entities(id,tenant_id,type,name,aliases_json,status,security_label,created_at,updated_at)
    VALUES(?,?,'System',?,'[]','published','internal',?,?)`).run(entityId,f.tenantId,entityId,nowIso(),nowIso());
  const second=await ingestDocument({...f.input,title:'Second connection',buffer:Buffer.from('A separate inspection establishes the upstream connection.')});
  const unrelated=await ingestDocument({...f.input,title:'Unrelated connection',buffer:Buffer.from('This inspection belongs to a different topology.')});
  const anchor=(documentId:string)=>String(f.db.prepare('SELECT id FROM evidence WHERE tenant_id=? AND document_id=? LIMIT 1').get(f.tenantId,documentId)!.id);
  for(const [source,target,evidence] of [[f.target,end,anchor(second.documentId)],[otherRoot,otherEnd,anchor(unrelated.documentId)]])
    f.db.prepare(`INSERT INTO relations(id,tenant_id,source_id,target_id,type,label,confidence,status,extractor_version,evidence_id,security_label,created_at)
      VALUES(?,?,?,?,'USES','reviewed connection',1,'approved','reviewed-test@1',?,'internal',?)`).run(id('rel'),f.tenantId,source,target,evidence,nowIso());
  noise(f,245);
  const run=()=>searchKnowledge(f.alias+' System',f.scope,{type:'fragment',noCache:true});
  const result=run();
  expect(result.plan.entityIds).toEqual([f.root]);
  const graphDocs=result.results.filter(row=>row.matchedBy.includes('graph')).map(row=>row.documentId);
  expect(graphDocs).toContain(second.documentId);expect(graphDocs).not.toContain(unrelated.documentId);
  f.db.prepare("UPDATE entities SET security_label='restricted' WHERE id=?").run(f.target);
  expect(run().results.filter(row=>row.matchedBy.includes('graph')).map(row=>row.documentId)).not.toContain(second.documentId);
});

it('returns the actual relation anchor rather than a different anchor from the same fragment',async () => {
  const f=await fixture(), evidenceId=id('relation_anchor');
  f.db.prepare(`INSERT INTO evidence SELECT ?,tenant_id,document_id,fragment_id,'Exact relation passage',location,confidence,source_authority,security_label,created_at FROM evidence WHERE id=?`)
    .run(evidenceId,f.proof.id);
  f.db.prepare('UPDATE relations SET evidence_id=? WHERE id=?').run(evidenceId,f.edge);
  const result=searchKnowledge(f.alias,f.scope,{type:'fragment'});
  expect(result.results.find(row=>row.documentId===f.source.documentId)?.evidence).toMatchObject({evidenceId,quote:'Exact relation passage'});
});

it('does not let thousands of inaccessible relation anchors consume the visible relation window',async () => {
  const f=await fixture(), hidden=id('hidden_anchor');
  f.db.prepare(`INSERT INTO evidence SELECT ?,tenant_id,document_id,fragment_id,quote,location,confidence,source_authority,'restricted',created_at FROM evidence WHERE id=?`).run(hidden,f.proof.id);
  transaction(db=>{
    for(let n=0;n<2050;n++) db.prepare(`INSERT INTO relations(id,tenant_id,source_id,target_id,type,label,confidence,status,extractor_version,evidence_id,security_label,created_at)
      VALUES(?,?,?,?,'USES','hidden relation',1,'approved','reviewed-test@1',?,'internal',?)`)
      .run(`aaa_hidden_${f.tenantId}_${n}`,f.tenantId,f.root,f.target,hidden,nowIso());
  });
  const result=searchKnowledge(f.alias,f.scope,{type:'fragment'});
  expect(result.results.find(row=>row.documentId===f.source.documentId)?.matchedBy).toContain('graph');
  expect(result.plan.retrievalWarnings).toBeUndefined();
  expect(result.results.every(row=>row.evidence?.evidenceId!==hidden)).toBe(true);
});

it('keeps document ACLs, current versions and scan warnings consistent at the whole-graph limit',async()=>{
  const f=await fixture(),hidden=await ingestDocument({...f.input,title:'Private relation authority',buffer:Buffer.from('This connection is visible only to another account.')});
  f.db.prepare("UPDATE relations SET verification_json='' WHERE id=?").run(f.edge);
  const anchor=f.db.prepare('SELECT id FROM evidence WHERE document_id=? LIMIT 1').get(hidden.documentId)!.id;
  const managed=(documentId:string)=>f.db.prepare("INSERT INTO connector_items VALUES (?,?,?, ?,NULL,1,'now','now')")
    .run(f.tenantId,'graph-private',documentId,documentId);
  managed(hidden.documentId);
  const addHidden=()=>f.db.prepare(`INSERT INTO relations(id,tenant_id,source_id,target_id,type,label,confidence,status,extractor_version,evidence_id,security_label,created_at)
    VALUES(?,?,?,?,'USES','private connection',1,'approved','reviewed-test@1',?,'internal',?)`)
    .run(id('hidden_relation'),f.tenantId,f.root,f.target,anchor,nowIso());
  transaction(()=>{for(let n=0;n<2047;n++)addHidden();});
  const run=()=>searchKnowledge(f.alias,f.scope,{type:'fragment',vectorIds:[],noCache:true});
  for(const fits of [true,false]) {
    if(!fits)addHidden();
    const visible=run();
    expect(visible.results.map(row=>row.documentId)).toEqual([f.source.documentId]);
    expect(visible.plan.retrievalWarnings).toBeUndefined();
    managed(f.source.documentId);
    expect(run().results).toEqual([]);
    f.db.prepare('DELETE FROM connector_items WHERE tenant_id=? AND document_id=?').run(f.tenantId,f.source.documentId);
    f.db.prepare('UPDATE documents SET current_version=2 WHERE id=?').run(f.source.documentId);
    expect(run().results).toEqual([]);
    f.db.prepare('UPDATE documents SET current_version=1 WHERE id=?').run(f.source.documentId);
    expect(run().results.map(row=>row.documentId)).toEqual([f.source.documentId]);
  }
});

it('checks current proof and source access before traversing bounded registered edges',async()=>{
  const previous=config.authMode;config.authMode='local';
  try {
    const f=createFixture('bounded-registered-graph'), docs: Array<{documentId: string; text: string}> = [];
    for(const [a,b] of [['A','B'],['B','C']]) {
      const text=`Server ${a} depends on Server ${b}.`,source=await f.upload(text,a+'-'+b,{title:'source'});
      f.review(source.documentId);docs.push({documentId:source.documentId,text});
    }
    const registered=await f.register(['Server A','Server B','Server C'],docs);await f.settle();
    const edge=f.db.prepare("SELECT * FROM relations WHERE tenant_id=? AND evidence_id IN (SELECT id FROM evidence WHERE document_id=?) AND status='published'")
      .get(f.tenantId,docs[1].documentId)!;
    const reachable=()=>searchKnowledge('Server A dependency relationship',f.scope,{collectionId:f.collections.main,noCache:true,limit:20})
      .results.some(row=>row.documentId===docs[1].documentId&&row.matchedBy.includes('graph'));
    expect(reachable()).toBe(true);
    f.db.prepare("UPDATE relations SET verification_json='{}' WHERE id=?").run(edge.id);
    expect(reachable()).toBe(false);
    f.db.prepare('UPDATE relations SET verification_json=? WHERE id=?').run(edge.verification_json,edge.id);
    expect(reachable()).toBe(true);
    f.db.prepare('UPDATE documents SET current_version=2 WHERE id=?').run(docs[1].documentId);
    expect(reachable()).toBe(false);
    f.db.prepare('UPDATE documents SET current_version=1 WHERE id=?').run(docs[1].documentId);
    expect(reachable()).toBe(true);
    f.db.prepare("INSERT INTO connector_items VALUES (?,?,?, ?,NULL,1,'now','now')")
      .run(f.tenantId,'private-registry',registered.inventory.documentId,registered.inventory.documentId);
    expect(reachable()).toBe(false);
    f.db.prepare('DELETE FROM connector_items WHERE tenant_id=?').run(f.tenantId);
    expect(reachable()).toBe(true);
  }finally {config.authMode=previous;}
});

it('preserves the lexical anchor when a narrower graph passage would remove the question subject',async () => {
  const f=await fixture(),narrow=id('narrow_anchor');
  f.db.prepare('INSERT INTO entity_aliases(tenant_id,entity_id,alias,normalized_alias) VALUES(?,?,?,?)').run(f.tenantId,f.root,'measured','measured');
  f.db.prepare(`INSERT INTO evidence SELECT ?,tenant_id,document_id,fragment_id,'seven days',location,confidence,source_authority,security_label,created_at FROM evidence WHERE id=?`).run(narrow,f.proof.id);
  f.db.prepare('UPDATE relations SET evidence_id=? WHERE id=?').run(narrow,f.edge);
  const result=searchKnowledge('measured',f.scope,{type:'fragment'}).results.find(row=>row.documentId===f.source.documentId)!;
  expect(result.matchedBy).toEqual(expect.arrayContaining(['keyword','graph']));
  expect(result.evidence?.evidenceId).toBe(f.proof.id);
  expect(answerQuestion('measured',f.scope).answerStatus).not.toBe('insufficient');
  expect(searchKnowledge(f.alias,f.scope,{type:'fragment'}).results.find(row=>row.documentId===f.source.documentId)?.evidence?.evidenceId).toBe(narrow);
});

it('invalidates cached graph results and cursor pages after a relation is withdrawn, without an explicit cache clear',async () => {
  const f=await fixture();noise(f,3);
  const extra=f.db.prepare('SELECT id FROM evidence WHERE tenant_id=? AND id<>? ORDER BY id LIMIT 1').get(f.tenantId,f.proof.id)!;
  f.db.prepare('UPDATE relations SET evidence_id=? WHERE id=?').run(extra.id,f.edge);
  const first=searchKnowledge(f.alias,f.scope,{type:'fragment',limit:1,vectorIds:[]});
  expect(first.total).toBe(2);expect(first.cursor).toBeTruthy();
  const next=searchKnowledge(f.alias,f.scope,{type:'fragment',limit:1,vectorIds:[],cursor:first.cursor});
  expect(next.results[0].id).not.toBe(first.results[0].id);expect(next.cursor).toBeUndefined();
  f.db.prepare("UPDATE relations SET status='deprecated' WHERE id=?").run(f.edge);
  expect(()=>searchKnowledge(f.alias,f.scope,{type:'fragment',limit:1,vectorIds:[],cursor:first.cursor})).toThrow(/커서/u);
  expect(searchKnowledge(f.alias,f.scope,{type:'fragment',vectorIds:[]}).results).toEqual([]);
});

it('keeps collection, document, project and security filters on directly loaded graph evidence',async () => {
  const f=await fixture();
  for(const preloaded of [true,false]) {
    if(!preloaded)noise(f,245);
    expect(visibleFragmentRows(f.scope,{}).some(row=>row.document_id===f.source.documentId)).toBe(preloaded);
    for(const options of [{collectionId:id('other')},{documentIds:[]},{documentIds:[id('other')]},{projectId:id('other')},{securityLabel:'public'}]) {
      expect(searchKnowledge(f.alias,f.scope,{type:'fragment',vectorIds:[],...options}).results).toEqual([]);
    }
    expect(searchKnowledge(f.alias,f.scope,{type:'fragment',documentIds:[f.source.documentId]}).results).toHaveLength(1);
  }
});

it('withdraws expired graph paths from cached results at the time boundary',async () => {
  const f=await fixture(), start=Date.now();
  f.db.prepare('UPDATE relations SET valid_to=? WHERE id=?').run(new Date(start+2000).toISOString(),f.edge);
  vi.useFakeTimers();vi.setSystemTime(start);
  try {
    expect(searchKnowledge(f.alias,f.scope,{type:'fragment',vectorIds:[]}).results).toHaveLength(1);
    vi.setSystemTime(start+3000);
    expect(searchKnowledge(f.alias,f.scope,{type:'fragment',vectorIds:[]}).results).toEqual([]);
  } finally {vi.useRealTimers();}
});

it('shares directly retrieved graph evidence between REST, MCP and Context Packs',async () => {
  const f=await fixture();noise(f,245);const app=createApp();
  const headers={'x-tenant-id':f.tenantId,'x-principal-id':'reader','x-roles':'employee,knowledge-curator','x-collections':f.collectionId,'x-clearance':'internal'};
  const rest=(await request(app).get('/api/v1/search').set(headers).query({q:f.alias,type:'fragment',collection:f.collectionId}).expect(200)).body;
  const rpc=(await request(app).post('/mcp').set(headers).send({jsonrpc:'2.0',id:'graph-search',method:'tools/call',params:{name:'knowledge.search',arguments:{query:f.alias,filters:{type:'fragment',collection_id:f.collectionId}}}}).expect(200)).body;
  expect(rpc.error).toBeUndefined();
  expect(rpc.result.structuredContent.data.results.map((row:Row)=>row.id)).toEqual(rest.results.map((row:Row)=>row.id));
  expect(rest.results.find((row:Row)=>row.documentId===f.source.documentId)?.matchedBy).toContain('graph');
  const pack=buildContextPack(f.scope,{objective:f.alias,query:f.alias,collectionId:f.collectionId,tokenBudget:4000});
  expect((pack.evidence as Row[]).some(row=>row.evidence_id===f.proof.id)).toBe(true);
});

it('marks bounded graph retrieval separately from result pagination and keeps the warning in Context Packs',async () => {
  const f=await fixture();noise(f,245);
  const anchors=f.db.prepare('SELECT id FROM evidence WHERE tenant_id=? AND id<>? ORDER BY id').all(f.tenantId,f.proof.id) as Row[];
  transaction(db=>{
    for(const anchor of anchors) db.prepare(`INSERT INTO relations(id,tenant_id,source_id,target_id,type,label,confidence,status,extractor_version,evidence_id,security_label,created_at)
      VALUES(?,?,?,?,'USES','reviewed connection',1,'approved','reviewed-test@1',?,'internal',?)`).run(id('rel'),f.tenantId,f.root,f.target,anchor.id,nowIso());
  });
  const seen=new Set<string>();let cursor:string|undefined;
  do {
    const page=searchKnowledge(f.alias,f.scope,{type:'fragment',vectorIds:[],limit:100,cursor});
    expect(page.plan.retrievalWarnings).toEqual(['GRAPH_RETRIEVAL_LIMIT']);
    for(const row of page.results) {expect(seen.has(row.id)).toBe(false);seen.add(row.id);}
    cursor=page.cursor;
  } while(cursor);
  expect(seen.size).toBe(240);
  const pack=buildContextPack(f.scope,{objective:f.alias,query:f.alias,collectionId:f.collectionId,tokenBudget:4000});
  expect((pack.policy_context as Row).risk_notes.join(' ')).toContain('그래프 검색 한도');
});

it('does not use old version evidence or a deleted source even when timestamps and explicit cache clearing are omitted',async () => {
  const f=await fixture();
  expect(searchKnowledge(f.alias,f.scope,{type:'fragment',vectorIds:[]}).results).toHaveLength(1);
  const version=f.db.prepare('SELECT * FROM document_versions WHERE tenant_id=? AND document_id=?').get(f.tenantId,f.source.documentId) as Row;
  const next={...version,id:id('version'),version:2,normalized_content:'Revised unrelated content.'};
  f.db.prepare(`INSERT INTO document_versions(${Object.keys(next).join(',')}) VALUES(${Object.keys(next).map(()=>'?').join(',')})`).run(...Object.values(next));
  f.db.prepare('UPDATE documents SET current_version=2 WHERE id=?').run(f.source.documentId);
  expect(searchKnowledge(f.alias,f.scope,{type:'fragment',vectorIds:[]}).results).toEqual([]);
  f.db.prepare("UPDATE documents SET current_version=1,status='deleted' WHERE id=?").run(f.source.documentId);
  expect(searchKnowledge(f.alias,f.scope,{type:'fragment',vectorIds:[]}).results).toEqual([]);
});

it('does not activate ontology or graph retrieval for partial words and short queries', async () => {
  const {scope} = await fixture();
  for (const query of ['what causes downtime', '사용자 권한', '관리자 연락처', 'reprocessing queue',
    'identity provider login', 'a', '리', '_', '%']) {
    const plan = buildQueryPlan(query, scope);
    expect.soft(plan.ontologyMatches, query).toEqual([]);
    expect.soft(plan.routes, query).not.toContain('graph');
  }
  const result = searchKnowledge('what causes downtime', scope, {type: 'fragment', noCache: true});
  expect(result.results.some(row => row.matchedBy.includes('graph'))).toBe(false);
  expect(buildQueryPlan('사용을 확인', scope).ontologyRelationTypes).toContain('USES');
  expect(buildQueryPlan('DEPENDS_ON?', scope).ontologyRelationTypes).toContain('DEPENDS_ON');
});

it('matches literal aliases at phrase boundaries without joining adjacent words', async () => {
  const f = await fixture();
  for (const alias of ['tabas', '보존소', 'a_b', 'c%d']) {
    f.db.prepare('INSERT INTO entity_aliases(tenant_id,entity_id,alias,normalized_alias) VALUES(?,?,?,?)')
      .run(f.tenantId, f.root, alias, alias);
  }
  for (const query of ['data base tuning', 'tabasco', 'tab', '보존소장', 'axb', 'card', 'GJ_XZ']) {
    const plan = buildQueryPlan(query, f.scope);
    expect.soft(plan.entityIds, query).toEqual([]);
    expect.soft(plan.expandedTerms, query).not.toContain('QZXVK');
    expect.soft(plan.routes, query).not.toContain('graph');
  }
  for (const query of ['TABAS?', '보존소에서는', 'a_b', 'c%d']) {
    expect(buildQueryPlan(query, f.scope).entityIds, query).toEqual([f.root]);
  }
});

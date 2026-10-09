import {afterEach,expect,it,vi} from 'vitest';
import {searchEvaluationMode,withSearchEvaluationMode} from './search-evaluation.js';
import {getDb} from './db.js';
import {AuthorizationService} from './authz.js';
import {applyOntologyPackImport} from './ontology.js';
import {ingestDocument} from './ingest.js';
import {searchKnowledge} from './search.js';
import {id,nowIso} from './id.js';
import type {Principal} from '../shared/types.js';

afterEach(()=>vi.unstubAllEnvs());
it('confines ablations to tests and restores independent nested async contexts',async()=>{
  expect(searchEvaluationMode()).toBe('C');
  const result=await Promise.all(['A','B'].map(mode=>withSearchEvaluationMode(mode as 'A'|'B',async()=>{
    await Promise.resolve();expect(searchEvaluationMode()).toBe(mode);
    withSearchEvaluationMode('C',()=>expect(searchEvaluationMode()).toBe('C'));
    return searchEvaluationMode();
  })));
  expect(result).toEqual(['A','B']);expect(searchEvaluationMode()).toBe('C');
  vi.stubEnv('NODE_ENV','production');
  expect(()=>withSearchEvaluationMode('A',()=>null)).toThrow('SEARCH_EVALUATION_TEST_ONLY');
});

it('compares one unchanged corpus, separates caches and cursors, and keeps default graph retrieval',async()=>{
  const db=getDb(),tenantId=id('ablation'),collectionId=id('col'),at=nowIso(),pack=id('pack');
  db.prepare('INSERT INTO tenants(id,name,created_at) VALUES(?,?,?)').run(tenantId,tenantId,at);
  db.prepare('INSERT INTO collections(id,tenant_id,name,updated_at) VALUES(?,?,?,?)').run(collectionId,tenantId,collectionId,at);
  const principal:Principal={tenantId,principalId:id('curator'),displayName:'Curator',roles:['employee','knowledge-curator'],collectionIds:[collectionId],projectIds:[],clearance:'internal',locale:'en'};
  const scope=AuthorizationService.resolveScope(principal);
  applyOntologyPackImport(tenantId,principal.principalId,pack,collectionId,{classes:[{name:'OpticalTopic',label:'Optical topic',aliases:['광학별칭']}],
    relation_types:[]},true);
  const sourceId=id('entity');
  db.prepare(`INSERT INTO entities(id,tenant_id,type,name,aliases_json,status,summary,security_label,created_at,updated_at)
    VALUES(?,?,'OpticalTopic','Optical topic','[]','published','','public',?,?)`).run(sourceId,tenantId,at,at);
  for(let n=0;n<3;n++) {
    const doc=await ingestDocument({tenantId,principalId:principal.principalId,collectionId,title:'Optical topic '+n,filename:'note.md',mimeType:'text/markdown',
      buffer:Buffer.from('Optical topic '+n+' describes a unique projection component.'),securityLabel:'public'});
    const target=db.prepare("SELECT id FROM entities WHERE tenant_id=? AND type='Document' AND external_id=?").get(tenantId,doc.documentId)!;
    db.prepare(`INSERT INTO relations(id,tenant_id,source_id,target_id,type,label,confidence,status,extractor_version,security_label,created_at)
      VALUES(?,?,?,?,'USES','uses',1,'approved','manual@fixture','public',?)`).run(id('rel'),tenantId,sourceId,target.id,at);
  }
  const snapshot=()=>JSON.stringify(db.prepare('SELECT * FROM relations WHERE tenant_id=? ORDER BY id').all(tenantId));
  const before=snapshot(),run=(mode:'A'|'B'|'C',cursor?:string)=>withSearchEvaluationMode(mode,()=>searchKnowledge('광학별칭',scope,{collectionId,limit:1,cursor}));
  const a=run('A'),b=run('B'),c=run('C');
  expect(a.plan.ontologyMatches).toEqual([]);expect(a.plan.routes).not.toContain('graph');
  expect(b.plan.ontologyMatches).toContainEqual({kind:'class',name:'OpticalTopic'});expect(b.plan.routes).not.toContain('graph');
  expect(c.results.some(row=>row.matchedBy.includes('graph'))).toBe(true);
  expect([a.cache,b.cache,c.cache]).toEqual(['miss','miss','miss']);expect(run('B').cache).toBe('hit');
  expect(c.cursor).toBeTruthy();expect(()=>run('B',c.cursor)).toThrow(/커서/);
  expect(searchKnowledge('광학별칭',scope,{collectionId,limit:1}).results).toEqual(c.results);
  expect(snapshot()).toBe(before);expect(db.prepare('SELECT status FROM ontology_packs WHERE id=?').get(pack)!.status).toBe('active');
});

import {afterEach,expect,it,vi} from 'vitest';
import {DatabaseSync} from 'node:sqlite';
import {memoKnowledgeRead,memoKnowledgeProof,withKnowledgeRead,withKnowledgeSnapshot} from './knowledge-read.js';
import {getDb,closeDb,prepareRead} from './db.js';
import {config} from './config.js';
import {ingestDocument} from './ingest.js';
import {id} from './id.js';
import {AuthorizationService} from './authz.js';
import {evidenceVisible,relationVisible,entityVisible,prefetchEvidenceVisibility} from './knowledge-visibility.js';
import {prefetchRelationVisibility} from './structured-knowledge.js';
import {createFixture} from '../../eval/ontology-fixture.js';
import {resolveRegisteredMentions} from './entity-identities.js';

afterEach(()=>vi.useRealTimers());
it('upgrades the legacy candidate trigger once while retaining all graph revision triggers',()=>{
  const trigger='trg_graph_search_ontology_relation_candidates_update';
  const sql=String(getDb().prepare("SELECT sql FROM sqlite_master WHERE name=?").get(trigger)!.sql);
  getDb().exec(`DROP TRIGGER ${trigger}`);
  getDb().exec(sql.replace(/ WHEN [\s\S]*?\s+BEGIN/,' BEGIN'));
  closeDb();
  const migrated=String(getDb().prepare("SELECT sql FROM sqlite_master WHERE name=?").get(trigger)!.sql);
  expect(migrated).toContain('WHEN OLD.relation_id IS NOT NEW.relation_id');
  expect(migrated).not.toContain('OLD.checked_at');
  expect(getDb().prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='trigger' AND name LIKE 'trg_graph_search_%'").get()!.n).toBe(42);
  closeDb();
  expect(getDb().prepare("SELECT sql FROM sqlite_master WHERE name=?").get(trigger)!.sql).toBe(migrated);
});

it('bounds retained proof payloads and evicts least recently used entries',()=>{
  const tenantId=id('proof_bytes'),calls=new Map<string,number>();
  const read=(key:string,size:number)=>withKnowledgeSnapshot(tenantId,()=>memoKnowledgeProof(tenantId,'payload-size',key,()=>{
    calls.set(key,(calls.get(key)||0)+1);return new Map([[key,'x'.repeat(size)]]);
  }),()=>{});
  read('small',8);read('small',8);expect(calls.get('small')).toBe(1);
  read('oversized',9*1024*1024);read('oversized',9*1024*1024);expect(calls.get('oversized')).toBe(2);
  read('first',5*1024*1024);read('second',5*1024*1024);read('first',5*1024*1024);
  expect(calls.get('first')).toBe(2);
  const parent=()=>withKnowledgeSnapshot(tenantId,()=>memoKnowledgeProof(tenantId,'payload-size','parent',()=>{
    read('child',5*1024*1024);return new Map([['parent','x'.repeat(5*1024*1024)]]);
  }),()=>{});
  parent();
  getDb().prepare('INSERT INTO graph_search_revisions VALUES (?,1) ON CONFLICT(tenant_id) DO UPDATE SET revision=revision+1').run(tenantId);
  parent();read('child',5*1024*1024);expect(calls.get('child')).toBe(3);
});

it('keeps many mentions of one registration distinct when bindings and source trust change',async()=>{
  const oldMode=config.authMode;config.authMode='local';
  const external=new DatabaseSync(config.databasePath);
  try {
    const f=createFixture('shared-registration'),docs=[];
    for(const name of ['Server A','Server B']) {
      const text=`${name} depends on Server Hub.`,source=await f.upload(text,name,{title:'source'});
      f.review(source.documentId);docs.push({documentId:source.documentId,text});
    }
    const registration=await f.register(['Server A','Server B','Server Hub'],docs);await f.settle();
    const hub=registration.instances.find(row=>row.name==='Server Hub')!;
    const mentions=f.db.prepare('SELECT mention_id FROM entity_mention_bindings WHERE tenant_id=? AND entity_id=?').all(f.tenantId,hub.id).map(row=>String(row.mention_id));
    expect(mentions).toHaveLength(2);
    let bindingReads=0;
    const prototype=Object.getPrototypeOf(f.db.prepare('SELECT 1')),all=prototype.all;
    const spy=vi.spyOn(prototype,'all').mockImplementation(function(this:{sourceSQL:string},...args:unknown[]){
      if(this.sourceSQL.includes('json_group_array(b.mention_id)'))bindingReads++;
      return all.apply(this,args);
    });
    const snapshot=()=>withKnowledgeSnapshot(f.tenantId,()=>{
      const mapped=resolveRegisteredMentions(f.tenantId,mentions);
      return {mapped,visible:[...mapped.values()].every(row=>entityVisible(f.scope,row))};
    },()=>{});
    try {
      expect(snapshot().visible).toBe(true);const reads=bindingReads;
      expect(reads).toBeGreaterThan(0);
      const saved=snapshot();expect(saved.visible).toBe(true);expect(bindingReads).toBe(reads);
      saved.mapped.get(mentions[0])!.name='Caller edit';
      expect(snapshot().mapped.get(mentions[0])!.name).toBe('Server Hub');
      external.prepare("INSERT INTO connector_items VALUES (?,?,?, ?,NULL,1,'now','now')")
        .run(f.tenantId,'test-connector','test-item',registration.inventory.documentId);
      expect(snapshot().visible).toBe(false);expect(bindingReads).toBe(reads);
      external.prepare('DELETE FROM connector_items WHERE tenant_id=?').run(f.tenantId);
      expect(snapshot().visible).toBe(true);
      const binding=f.db.prepare('SELECT * FROM entity_mention_bindings WHERE tenant_id=? AND mention_id=?').get(f.tenantId,mentions[0])!;
      external.prepare('DELETE FROM entity_mention_bindings WHERE tenant_id=? AND mention_id=?').run(f.tenantId,mentions[0]);
      expect([...snapshot().mapped.keys()]).toEqual([mentions[1]]);expect(bindingReads).toBeGreaterThan(reads);
      external.prepare(`INSERT INTO entity_mention_bindings(${Object.keys(binding).join(',')}) VALUES(${Object.keys(binding).map(()=>'?').join(',')})`).run(...Object.values(binding));
      expect(snapshot().mapped.size).toBe(2);
      external.prepare("UPDATE source_provenance SET trust_level='unreviewed' WHERE tenant_id=? AND document_id=?").run(f.tenantId,registration.inventory.documentId);
      expect(snapshot().mapped.size).toBe(0);
      external.prepare("UPDATE source_provenance SET trust_level='verified' WHERE tenant_id=? AND document_id=?").run(f.tenantId,registration.inventory.documentId);
      expect(snapshot().mapped.size).toBe(2);
    }finally{spy.mockRestore();}
    withKnowledgeRead(f.tenantId,()=>{
      expect([...resolveRegisteredMentions(f.tenantId,mentions).values()].map(row=>row.id)).toEqual([hub.id,hub.id]);
      external.prepare('DELETE FROM entity_mention_bindings WHERE tenant_id=? AND mention_id=?').run(f.tenantId,mentions[0]);
      expect([...resolveRegisteredMentions(f.tenantId,mentions).keys()]).toEqual([mentions[1]]);
      external.prepare("UPDATE source_provenance SET trust_level='unreviewed' WHERE tenant_id=? AND document_id=?").run(f.tenantId,registration.inventory.documentId);
      expect(resolveRegisteredMentions(f.tenantId,mentions).size).toBe(0);
    });
  }finally {external.close();config.authMode=oldMode;}
});

it('retries bulk evidence reads when document access changes between loading and checking rows',async()=>{
  const tenantId=id('bulk_read'),collectionId=id('collection');
  const scope=AuthorizationService.resolveScope({tenantId,principalId:'reader',displayName:'Reader',roles:['employee'],collectionIds:[collectionId],projectIds:[],clearance:'internal',locale:'en'});
  const source=await ingestDocument({tenantId,principalId:'reader',collectionId,title:'Bulk access fixture',filename:'source.md',mimeType:'text/markdown',securityLabel:'internal',buffer:Buffer.from('A source whose access changes during bulk retrieval.')});
  const evidence=String(getDb().prepare('SELECT id FROM evidence WHERE document_id=? LIMIT 1').get(source.documentId)!.id);
  const external=new DatabaseSync(config.databasePath),statement=prepareRead('SELECT * FROM documents WHERE tenant_id=? AND id IN (?)'),read=statement.all.bind(statement);
  let calls=0;
  const spy=vi.spyOn(statement,'all').mockImplementation((...args)=>{
    const rows=read(...args);
    if(++calls===1)external.prepare("UPDATE documents SET security_label='restricted' WHERE id=?").run(source.documentId);
    return rows;
  });
  try {
    withKnowledgeRead(tenantId,()=>{
      prefetchEvidenceVisibility(scope,[...Array.from({length:129},(_,n)=>'missing-'+n),evidence,evidence]);
      expect(evidenceVisible(scope,evidence)).toBe(false);
    });
    expect(calls).toBe(2);
  }finally{spy.mockRestore();external.close();}
});

it('rechecks repeated document authorization after scope, connector grants and tenant status change',async()=>{
  const f=createFixture('authorization-read'),doc=await f.upload('A document with changing connector access.','Access fixture');
  const resource={tenantId:f.tenantId,collectionId:f.collections.main,securityLabel:'public',resourceType:'document',resourceId:doc.documentId};
  const read=(scope=f.scope)=>AuthorizationService.canRead(scope,resource);
  const external=new DatabaseSync(config.databasePath);
  try {
    withKnowledgeRead(f.tenantId,()=>{
      expect(read()).toBe(true);expect(read()).toBe(true);
      expect(read({...f.scope,pushdown:{...f.scope.pushdown,collectionIds:[]}})).toBe(false);
      expect(AuthorizationService.canRead(f.scope,{...resource,tenantId:'other'})).toBe(false);
      f.db.prepare("INSERT INTO connector_items VALUES (?,?,?, ?,NULL,1,'now','now')")
        .run(f.tenantId,'test-connector','test-item',doc.documentId);
      expect(read()).toBe(false);
      external.prepare("INSERT INTO resource_acl VALUES (?,'document',?,?,? ,?,'read','now','now')")
        .run(f.tenantId,doc.documentId,f.scope.principalId,'test-account','test-connector');
      expect(read()).toBe(true);
      external.prepare('DELETE FROM resource_acl WHERE tenant_id=?').run(f.tenantId);
      expect(read()).toBe(false);
    });
    external.prepare('DELETE FROM connector_items WHERE tenant_id=?').run(f.tenantId);
    const snapshot=()=>withKnowledgeSnapshot(f.tenantId,read,()=>{});
    expect(snapshot()).toBe(true);
    external.prepare("UPDATE tenants SET status='deleted' WHERE id=?").run(f.tenantId);
    expect(snapshot()).toBe(false);
    external.prepare("UPDATE tenants SET status='active' WHERE id=?").run(f.tenantId);
    let attempts=0;
    expect(withKnowledgeSnapshot(f.tenantId,()=>{
      const allowed=read();
      if(++attempts===1)external.prepare("UPDATE tenants SET status='deleted' WHERE id=?").run(f.tenantId);
      return allowed;
    },()=>{})).toBe(false);
    expect(attempts).toBe(2);
  }finally {external.close();}
});

it('invalidates retained attestations across requests while enforcing current tenant and collection access',async()=>{
  const oldMode=config.authMode;config.authMode='local';
  const external=new DatabaseSync(config.databasePath);
  try {
    const f=createFixture('retained-proof'),text='Server A depends on Server B.',source=await f.upload(text,'Dependency',{title:'source'});
    f.review(source.documentId);await f.register(['Server A','Server B'],[{documentId:source.documentId,text}]);await f.settle();
    const row=()=>f.db.prepare("SELECT * FROM relations WHERE tenant_id=? AND status='published'").get(f.tenantId)!;
    const run=(scope=f.scope)=>withKnowledgeSnapshot(f.tenantId,()=>relationVisible(scope,row()),()=>{});
    let calls=0;
    const probe=()=>withKnowledgeSnapshot(f.tenantId,()=>memoKnowledgeProof(f.tenantId,'test-proof',[],()=>++calls),()=>{});
    expect(probe()).toBe(1);expect(probe()).toBe(1);expect(run()).toBe(true);expect(run()).toBe(true);
    expect(run({...f.scope,pushdown:{...f.scope.pushdown,collectionIds:[]}})).toBe(false);
    external.prepare("UPDATE tenants SET status='deleted' WHERE id=?").run(f.tenantId);
    expect(probe()).toBe(1);expect(run()).toBe(false);
    external.prepare("UPDATE tenants SET status='active' WHERE id=?").run(f.tenantId);
    expect(run()).toBe(true);
    const rule=JSON.parse(String(row().verification_json)).rule.id;
    external.prepare('UPDATE knowledge_grounding_rules SET enabled=0 WHERE id=?').run(rule);
    expect(probe()).toBe(2);expect(run()).toBe(false);
    external.prepare('UPDATE knowledge_grounding_rules SET enabled=1 WHERE id=?').run(rule);
    expect(run()).toBe(true);
    external.prepare("UPDATE ontology_packs SET status='paused' WHERE id=?").run(f.packs.main);
    expect(run()).toBe(false);
    external.prepare("UPDATE ontology_packs SET status='active' WHERE id=?").run(f.packs.main);
    expect(run()).toBe(true);
    const version=f.db.prepare('SELECT id,version FROM ontology_versions WHERE tenant_id=? AND is_current=1').get(f.tenantId)!;
    external.prepare("UPDATE ontology_versions SET version='changed' WHERE id=?").run(version.id);
    expect(run()).toBe(false);
    external.prepare('UPDATE ontology_versions SET version=? WHERE id=?').run(version.version,version.id);
    expect(run()).toBe(true);
    const candidate=f.db.prepare('SELECT relation_id,extractor_version FROM ontology_relation_candidates WHERE relation_id=?').get(row().id)!;
    external.prepare("UPDATE ontology_relation_candidates SET extractor_version='ontology-auto@0' WHERE relation_id=?").run(candidate.relation_id);
    expect(run()).toBe(false);
    external.prepare('UPDATE ontology_relation_candidates SET extractor_version=? WHERE relation_id=?').run(candidate.extractor_version,candidate.relation_id);
    expect(run()).toBe(true);
    const binding=f.db.prepare('SELECT * FROM entity_mention_bindings WHERE tenant_id=? LIMIT 1').get(f.tenantId)!;
    external.prepare('DELETE FROM entity_mention_bindings WHERE tenant_id=? AND mention_id=?').run(f.tenantId,binding.mention_id);
    expect(run()).toBe(false);
    external.prepare(`INSERT INTO entity_mention_bindings(${Object.keys(binding).join(',')}) VALUES(${Object.keys(binding).map(()=>'?').join(',')})`).run(...Object.values(binding));
    expect(run()).toBe(true);
    const table=id('schema_probe');external.exec(`CREATE TABLE ${table}(value TEXT)`);
    expect(probe()).toBe(3);external.exec(`DROP TABLE ${table}`);
    external.prepare("UPDATE source_provenance SET trust_level='unreviewed' WHERE document_id=?").run(source.documentId);
    expect(run()).toBe(false);
  }finally{external.close();config.authMode=oldMode;}
});

it('keeps verified relation scope, endpoints, status and rule revocation effective within one read',async()=>{
  const oldMode=config.authMode;config.authMode='local';
  try {
    const f=createFixture('read-verdict'),text='Server A depends on Server B.',source=await f.upload(text,'Dependency',{title:'source'});
    f.review(source.documentId);await f.register(['Server A','Server B'],[{documentId:source.documentId,text}]);await f.settle();
    const relation=f.db.prepare("SELECT * FROM relations WHERE tenant_id=? AND status='published'").get(f.tenantId)!;
    const rule=JSON.parse(String(relation.verification_json)).rule.id;
    for(let repeat=0;repeat<2;repeat++)withKnowledgeSnapshot(f.tenantId,()=>{
      expect(relationVisible(f.scope,relation)).toBe(true);
      expect(relationVisible(f.scope,{...relation,label:'different assertion'})).toBe(false);
      expect(relationVisible(f.scope,{...relation,verification_json:'{}'})).toBe(false);
      expect(relationVisible(f.scope,{...relation,source_id:relation.target_id})).toBe(false);
      expect(relationVisible(f.scope,relation)).toBe(true);
    },()=>{});
    withKnowledgeRead(f.tenantId,()=>{
      prefetchRelationVisibility(f.scope,[relation,relation]);
      expect(relationVisible(f.scope,relation)).toBe(true);
      expect(relationVisible(f.scope,{...relation,status:'deprecated'})).toBe(false);
      expect(relationVisible(f.scope,{...relation,target_id:null})).toBe(false);
      expect(relationVisible({...f.scope,tenantId:'other'},relation)).toBe(false);
      expect(relationVisible({...f.scope,pushdown:{...f.scope.pushdown,collectionIds:[]}},relation)).toBe(false);
      const label=f.db.prepare('SELECT security_label FROM entities WHERE id=?').get(relation.target_id)!.security_label;
      f.db.prepare("UPDATE entities SET security_label='restricted' WHERE id=?").run(relation.target_id);
      expect(relationVisible(f.scope,relation)).toBe(false);
      f.db.prepare('UPDATE entities SET security_label=? WHERE id=?').run(label,relation.target_id);
      expect(relationVisible(f.scope,relation)).toBe(true);
      f.db.prepare('UPDATE knowledge_grounding_rules SET enabled=0 WHERE id=?').run(rule);
      expect(relationVisible(f.scope,relation)).toBe(false);
    });
  }finally{config.authMode=oldMode;}
});

it('retries a read-only snapshot after an external commit and restores transaction settings after failure',()=>{
  const db=getDb(),table=id('snapshot_test'),external=new DatabaseSync(config.databasePath);
  const sql=`SELECT value FROM ${table}`;
  try {
    db.exec(`CREATE TABLE ${table}(value TEXT); INSERT INTO ${table} VALUES('old')`);
    let calls=0,retries=0;
    const result=withKnowledgeSnapshot('snapshot',()=>{
      const value=memoKnowledgeRead('snapshot','value',[],()=>prepareRead(sql).get()!.value);
      if(++calls===1)external.exec(`UPDATE ${table} SET value='new'`);
      return value;
    },()=>retries++);
    expect(result).toBe('new');expect(calls).toBe(2);expect(retries).toBe(1);
    expect(()=>withKnowledgeSnapshot('snapshot',()=>db.exec(`DELETE FROM ${table}`),()=>{})).toThrow(/readonly/iu);
    expect(db.isTransaction).toBe(false);expect(db.prepare('PRAGMA query_only').get()!.query_only).toBe(0);
    expect(()=>withKnowledgeSnapshot('snapshot',()=>{
      prepareRead(sql).get();external.exec(`UPDATE ${table} SET value=value||'!'`);
    },()=>{})).toThrow('KNOWLEDGE_READ_CHANGED');
    expect(db.isTransaction).toBe(false);expect(db.prepare('PRAGMA query_only').get()!.query_only).toBe(0);
    db.exec(`UPDATE ${table} SET value='restored'`);
    expect(prepareRead(sql).get()!.value).toBe('restored');
  }finally{external.close();db.exec(`DROP TABLE IF EXISTS ${table}`);}
});

it('reuses compiled SELECTs while reading fresh values, schema changes and a reopened connection',()=>{
  const table=id('prepared_test'),sql=`SELECT * FROM ${table} WHERE id=?`;
  try {
    getDb().exec(`CREATE TABLE ${table}(id TEXT PRIMARY KEY,value TEXT); INSERT INTO ${table} VALUES('a','first'),('b','other')`);
    const statement=prepareRead(sql);expect(prepareRead(sql)).toBe(statement);
    expect(statement.get('a')!.value).toBe('first');expect(statement.get('b')!.value).toBe('other');
    getDb().exec(`UPDATE ${table} SET value='changed' WHERE id='a'; ALTER TABLE ${table} ADD COLUMN extra TEXT DEFAULT 'new'`);
    expect(statement.get('a')).toMatchObject({value:'changed',extra:'new'});
    closeDb();expect(prepareRead(sql)===statement).toBe(false);expect(prepareRead(sql).get('a')!.value).toBe('changed');
    expect(()=>prepareRead(`DELETE FROM ${table}`)).toThrow('PREPARED_READ_REQUIRES_SELECT');
  }finally{getDb().exec(`DROP TABLE IF EXISTS ${table}`);}
});

it('invalidates same-read visibility for narrower scopes, local changes and another SQLite connection',async()=>{
  const tenantId=id('memo'),collectionId=id('collection');
  const scope=AuthorizationService.resolveScope({tenantId,principalId:'reader',displayName:'Reader',roles:['employee'],collectionIds:[collectionId],projectIds:[],clearance:'internal',locale:'en'});
  const source=await ingestDocument({tenantId,principalId:'reader',collectionId,title:'Private fixture',filename:'source.md',mimeType:'text/markdown',securityLabel:'internal',buffer:Buffer.from('A reviewed visibility fixture.')});
  const db=getDb(),evidence=String(db.prepare('SELECT id FROM evidence WHERE document_id=? LIMIT 1').get(source.documentId)!.id);
  const external=new DatabaseSync(config.databasePath);
  try {
    withKnowledgeRead(tenantId,()=>{
      const entity={id:'same-id',tenant_id:tenantId,type:'System',name:'Example',status:'published',security_label:'internal'};
      expect(entityVisible(scope,entity)).toBe(true);
      expect(entityVisible(scope,{...entity,tenant_id:'another-tenant'})).toBe(false);
      expect(evidenceVisible(scope,evidence)).toBe(true);
      let attempts=0;
      const validated=memoKnowledgeRead(tenantId,'concurrent-nested-read',[],()=>{
        attempts++;
        const visible=evidenceVisible(scope,evidence);
        if(attempts===1)external.prepare("UPDATE fragments SET security_label='restricted' WHERE document_id=?").run(source.documentId);
        return visible;
      });
      expect(validated).toBe(false);expect(attempts).toBe(2);
      external.prepare("UPDATE fragments SET security_label='internal' WHERE document_id=?").run(source.documentId);
      expect(evidenceVisible({...scope,pushdown:{...scope.pushdown,securityLabelMax:'public'}},evidence)).toBe(false);
      db.prepare("UPDATE fragments SET security_label='restricted' WHERE document_id=?").run(source.documentId);
      expect(evidenceVisible(scope,evidence)).toBe(false);
      external.prepare("UPDATE fragments SET security_label='internal' WHERE document_id=?").run(source.documentId);
      expect(evidenceVisible(scope,evidence)).toBe(true);
      external.prepare("UPDATE documents SET status='deleted' WHERE id=?").run(source.documentId);
      expect(evidenceVisible(scope,evidence)).toBe(false);
    });
  }finally{external.close();}
});

it('shares pure reads only within the synchronous call, copies objects, and bypasses savepoints',()=>{
  const db=getDb(),tenant=id('memo');let calls=0;
  const read=()=>memoKnowledgeRead(tenant,'probe',[],()=>({value:++calls}));
  withKnowledgeRead(tenant,()=>{
    const one=read();one.value=999;expect(read()).toEqual({value:1});
    const nested=()=>memoKnowledgeRead(tenant,'nested',[],()=>({array:[{value:1}]}));
    nested().array[0].value=999;expect(nested()).toEqual({array:[{value:1}]});
    db.exec('SAVEPOINT memo_test');
    try {expect(read()).toEqual({value:2});db.exec('ROLLBACK TO memo_test');expect(read()).toEqual({value:3});}
    finally{db.exec('RELEASE memo_test');}
  });
  expect(withKnowledgeRead(tenant,read)).toEqual({value:4});
  expect(()=>withKnowledgeRead(tenant,()=>Promise.resolve(1))).toThrow('KNOWLEDGE_READ_MUST_BE_SYNCHRONOUS');
  expect(read()).toEqual({value:5});
  const oldMode=config.authMode;
  try {
    withKnowledgeRead(tenant,()=>{
      expect(read()).toEqual({value:6});config.authMode=oldMode==='local'?'oidc':'local';expect(read()).toEqual({value:7});
    });
  }finally{config.authMode=oldMode;}
});

it('expires a cached verified relation at its source boundary even within one read',async()=>{
  const oldMode=config.authMode;config.authMode='local';
  try {
    const f=createFixture('read-expiration'),text='Server A depends on Server B.',source=await f.upload(text,'Timed dependency',{title:'source'}),boundary=Date.now()+60000;
    f.review(source.documentId,{valid_to:new Date(boundary).toISOString()});
    await f.register(['Server A','Server B'],[{documentId:source.documentId,text}]);await f.settle();
    const relation=f.db.prepare("SELECT * FROM relations WHERE tenant_id=? AND status='published'").get(f.tenantId)!;
    expect(relation).toBeTruthy();
    vi.useFakeTimers({toFake:['Date']});vi.setSystemTime(boundary-1000);
    const snapshot=()=>withKnowledgeSnapshot(f.tenantId,()=>relationVisible(f.scope,relation),()=>{});
    expect(snapshot()).toBe(true);expect(snapshot()).toBe(true);
    vi.setSystemTime(boundary+1);expect(snapshot()).toBe(false);
    vi.setSystemTime(boundary-1000);expect(snapshot()).toBe(true);
    withKnowledgeRead(f.tenantId,()=>{
      expect(relationVisible(f.scope,relation)).toBe(true);
      vi.setSystemTime(boundary+1);expect(relationVisible(f.scope,relation)).toBe(false);
      vi.setSystemTime(boundary-1000);expect(relationVisible(f.scope,relation)).toBe(true);
    });
    let attempts=0;
    expect(withKnowledgeSnapshot(f.tenantId,()=>{
      const visible=relationVisible(f.scope,relation);
      if(++attempts===1)vi.setSystemTime(boundary+1);
      return visible;
    },()=>{})).toBe(false);
    expect(attempts).toBe(2);
  }finally{config.authMode=oldMode;}
});

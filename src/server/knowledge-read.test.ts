import {afterEach,expect,it,vi} from 'vitest';
import {DatabaseSync} from 'node:sqlite';
import {memoKnowledgeRead,withKnowledgeRead,withKnowledgeSnapshot} from './knowledge-read.js';
import {getDb,closeDb,prepareRead} from './db.js';
import {config} from './config.js';
import {ingestDocument} from './ingest.js';
import {id} from './id.js';
import {AuthorizationService} from './authz.js';
import {evidenceVisible,relationVisible,entityVisible} from './knowledge-visibility.js';
import {createFixture} from '../../eval/ontology-fixture.js';

afterEach(()=>vi.useRealTimers());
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
    const f=createFixture('read-expiration'),text='Server A depends on Server B.',source=await f.upload(text,'Timed dependency'),boundary=Date.now()+60000;
    f.review(source.documentId,{valid_to:new Date(boundary).toISOString()});
    await f.register(['Server A','Server B'],[{documentId:source.documentId,text}]);await f.settle();
    const relation=f.db.prepare("SELECT * FROM relations WHERE tenant_id=? AND status='published'").get(f.tenantId)!;
    expect(relation).toBeTruthy();
    vi.useFakeTimers({toFake:['Date']});vi.setSystemTime(boundary-1000);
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

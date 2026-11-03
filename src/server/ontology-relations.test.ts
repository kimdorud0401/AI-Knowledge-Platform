import {expect,it} from 'vitest';
import {getDb} from './db.js';
import {id,nowIso} from './id.js';
import {applyOntologyPackImport} from './ontology.js';
import {ingestDocument} from './ingest.js';
import {reconcileDocumentOntologyRelations} from './ontology-relations.js';

it('preserves existing relations when reprocessing exceeds the candidate limit',async()=>{
 const db=getDb(),tenant=id('limit'),collection=id('collection'),at=nowIso();
 db.prepare('INSERT INTO collections(id,tenant_id,name,updated_at) VALUES(?,?,?,?)').run(collection,tenant,collection,at);
 applyOntologyPackImport(tenant,'fixture',id('pack'),collection,{classes:[{name:'Machine',label:'Server'}]},true);
 const source=await ingestDocument({tenantId:tenant,principalId:'fixture',collectionId:collection,title:'Dependency',filename:'dependency.md',mimeType:'text/markdown',buffer:Buffer.from('Server A depends on Server B.')});
 db.prepare("UPDATE relations SET status='approved' WHERE tenant_id=?").run(tenant);
 const before=db.prepare('SELECT * FROM relations WHERE tenant_id=?').all(tenant);
 const candidates=db.prepare('SELECT * FROM ontology_relation_candidates WHERE tenant_id=?').all(tenant);
 const content=Array.from({length:501},(_,n)=>`Server A${n} depends on Server B${n}.`).join('\n');
 db.prepare('UPDATE document_versions SET normalized_content=? WHERE document_id=?').run(content,source.documentId);
 db.prepare('UPDATE fragments SET content=? WHERE document_id=?').run(content,source.documentId);
 expect(()=>reconcileDocumentOntologyRelations({tenantId:tenant,documentId:source.documentId})).toThrow(/exceeds 500/u);
 expect(db.prepare('SELECT * FROM relations WHERE tenant_id=?').all(tenant)).toEqual(before);
 expect(db.prepare('SELECT * FROM ontology_relation_candidates WHERE tenant_id=?').all(tenant)).toEqual(candidates);
});

it.each([false,true])('extracts universal core candidates when no concrete predicate applies (mismatch=%s)',async(mismatch)=>{
 const db=getDb(),tenant=id('universal'),collection=id('collection'),at=nowIso();
 db.prepare('INSERT INTO tenants(id,name,created_at) VALUES(?,?,?)').run(tenant,tenant,at);
 db.prepare('INSERT INTO collections(id,tenant_id,name,updated_at) VALUES(?,?,?,?)').run(collection,tenant,collection,at);
 applyOntologyPackImport(tenant,'fixture',id('pack'),collection,{classes:[{name:'Machine',label:'Server'},{name:'Disk',label:'Disk'}],
  ...(mismatch?{relation_types:[{name:'LINKS',label:'depends on',domain:'Machine',range:'Disk'}]}:{})},true);
 await ingestDocument({tenantId:tenant,principalId:'fixture',collectionId:collection,title:'Dependency',filename:'dependency.md',mimeType:'text/markdown',buffer:Buffer.from('Server A depends on Server B.'),securityLabel:'public'});
 expect(db.prepare("SELECT status FROM relations WHERE tenant_id=? AND type='DEPENDS_ON'").all(tenant)).toEqual([{status:'draft'}]);
});

it.each([
  ['서버 A는 서버 B에 의존한다.','서버 A','서버 B'],
  ['서버 B는 서버 A에 의존한다.','서버 B','서버 A'],
  ['Server A depends on Server B.','Server A','Server B'],
])('extracts distinct named endpoints with preserved direction: %s',async(sentence,source,target)=>{
  const db=getDb(),tenant=id('sov'),collection=id('collection'),at=nowIso();
  db.prepare('INSERT INTO tenants(id,name,created_at) VALUES(?,?,?)').run(tenant,tenant,at);
  db.prepare('INSERT INTO collections(id,tenant_id,name,updated_at) VALUES(?,?,?,?)').run(collection,tenant,collection,at);
  applyOntologyPackImport(tenant,'fixture',id('pack'),collection,{classes:[{name:'Machine',label:'Server',aliases:['서버']}],
    relation_types:[{name:'DEPENDS_ON',label:'depends on',aliases:['의존한다'],domain:'Machine',range:'Machine'}]},true);
  await ingestDocument({tenantId:tenant,principalId:'fixture',collectionId:collection,title:'Named dependency',filename:'dependency.md',mimeType:'text/markdown',buffer:Buffer.from(sentence),securityLabel:'public'});
  const rows=db.prepare(`SELECT r.status,s.name AS source,t.name AS target FROM relations r JOIN entities s ON s.id=r.source_id JOIN entities t ON t.id=r.target_id
    WHERE r.tenant_id=? AND r.type='DEPENDS_ON'`).all(tenant);
  expect(rows).toEqual([{status:'draft',source,target}]);
});

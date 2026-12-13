import {getDb} from './db.js';
import {getEffectiveOntology,getOntologyPack,OntologyError,validateOntologyPayload} from './ontology.js';
import {entityVisible} from './knowledge-visibility.js';
import {AuthorizationService} from './authz.js';
import {decryptTenantSecret,encryptTenantSecret} from './enterprise.js';
import {sha256} from './id.js';
import type {OntologyEntityDiagnostic, OntologyEntityDiagnosticsPage} from '../shared/ontology-diagnostics.js';
import type {EffectiveScope} from '../shared/types.js';

type Row=Record<string,any>;
export function diagnoseOntologyEntities(scope:EffectiveScope,options:{packageId?:string;limit?:number;cursor?:string}={}): OntologyEntityDiagnosticsPage {
 const limit=options.limit??20;
 if(!Number.isSafeInteger(limit)||limit<1||limit>100) throw new OntologyError(400,'INVALID_ARGUMENT','진단 조회 개수는 1~100이어야 합니다.');
 const pack=options.packageId?getOntologyPack(scope.tenantId,options.packageId):undefined;
 if(options.packageId && (!pack || pack.collection_id && !AuthorizationService.canRead(scope,{tenantId:scope.tenantId,collectionId:String(pack.collection_id),securityLabel:scope.pushdown.securityLabelMax})))
  throw new OntologyError(404,'ONTOLOGY_PACK_NOT_FOUND','현재 범위에서 지식팩을 찾을 수 없습니다.');
 const ontology=getEffectiveOntology(scope.tenantId,options.packageId),db=getDb();
 const revision=db.prepare('SELECT revision FROM graph_search_revisions WHERE tenant_id=?').get(scope.tenantId)?.revision||0;
 const fingerprint=sha256(JSON.stringify([scope.tenantId,scope.principalId,scope.aclFingerprint,ontology.version,pack?.updated_at,revision]));
 let after='';
 if(options.cursor) {
  try {
   if(options.cursor.length>2048) throw new Error();
   const cursor=JSON.parse(decryptTenantSecret(scope.tenantId,options.cursor)!);
   if(cursor.purpose!=='ontology-entity-diagnostics'||cursor.fingerprint!==fingerprint||typeof cursor.id!=='string') throw new Error();
   after=cursor.id;
  } catch {throw new OntologyError(400,'CURSOR_INVALID','진단 범위나 자료가 바뀌었습니다. 처음부터 조회하세요.');}
 }
 const rows=db.prepare('SELECT * FROM entities WHERE tenant_id=? AND id>? ORDER BY id LIMIT 501').all(scope.tenantId,after) as Row[];
 const items:OntologyEntityDiagnostic[]=[];let checked=0,scanned=0,last='';
 for(const row of rows.slice(0,500)) {
  last=row.id;scanned++;
  if(!entityVisible(scope,row)) continue;
  if(pack?.collection_id) {
   const source=db.prepare(`SELECT d.id,d.collection_id FROM documents d WHERE d.tenant_id=? AND
     (d.id=(SELECT document_id FROM evidence WHERE tenant_id=? AND id=?) OR (?='Document' AND d.id=?)) LIMIT 1`)
     .get(scope.tenantId,scope.tenantId,row.evidence_id||'',row.type,row.external_id||'') as Row|undefined;
   if(!source || source.collection_id!==pack.collection_id) continue;
  }
  checked++;
  const result=validateOntologyPayload(scope.tenantId,{entity:row},options.packageId);
  if(!result.valid || result.warnings?.length) items.push({entity_id:row.id,name:row.name,type:row.type,errors:result.errors,warnings:result.warnings || []});
  if(items.length>=limit) break;
 }
 return {items,checked,ontology_version:String(ontology.version),read_only:true,
  cursor:rows.length>scanned && last ? encryptTenantSecret(scope.tenantId,JSON.stringify({purpose:'ontology-entity-diagnostics',fingerprint,id:last})).ciphertext:null};
}

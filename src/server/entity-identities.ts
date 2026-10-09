import {isDeepStrictEqual} from 'node:util';
import {getDb, prepareRead } from './db.js';
import {sha256,stableId,nowIso} from './id.js';
import {AuthorizationService} from './authz.js';
import {evidenceVisible,evidenceReadableForReview} from './knowledge-visibility.js';
import {activeOntologyPackForCollection,getEffectiveOntology,ontologyEntityForStorage} from './ontology.js';
import {entityIdentityKind} from '../shared/entity-identity.js';
import type {EffectiveScope} from '../shared/types.js';
import {memoKnowledgeRead,memoKnowledgeProof} from './knowledge-read.js';

type Row=Record<string,any>;
export class EntityIdentityError extends Error {constructor(public code:string,message=code){super(message);}}
function fail(code:string):never {throw new EntityIdentityError(code);}
const object=(value:unknown):value is Row=>!!value&&typeof value==='object'&&!Array.isArray(value);
const hash=(value:unknown)=>sha256(JSON.stringify(value));
export const identityPayloadRevision=(row:Row)=>hash([row.id,row.type,row.name,row.aliases_json,row.properties_json,row.external_id,row.project_id,row.security_label,row.status,row.evidence_id]);

export interface EntityRegistration {
 namespace:string; source_id:string; type:string; name:string; properties:Row;
 evidence_id:string; document_version:number; content_hash:string; mention_ids:string[];
}
export function parseEntityRegistration(input:unknown):EntityRegistration {
 if(!object(input)||Object.keys(input).some(k=>!['namespace','source_id','type','name','properties','evidence_id','document_version','content_hash','mention_ids'].includes(k))) fail('INVALID_ENTITY_REGISTRATION');
 for(const key of ['namespace','source_id','type','name','evidence_id']) if(typeof input[key]!=='string'||!input[key].trim()||input[key]!==input[key].trim()||input[key].length>150||/[\r\n]/u.test(input[key]))fail('INVALID_ENTITY_REGISTRATION');
 if(!Number.isSafeInteger(input.document_version)||input.document_version<1||typeof input.content_hash!=='string'||!/^[a-f0-9]{64}$/u.test(input.content_hash)
  ||input.properties!==undefined&&!object(input.properties)||input.mention_ids!==undefined&&(!Array.isArray(input.mention_ids)||input.mention_ids.length>100||input.mention_ids.some((v:unknown)=>typeof v!=='string'||!v||v.length>150)))fail('INVALID_ENTITY_REGISTRATION');
 return {...input,properties:input.properties||{},mention_ids:[...new Set(input.mention_ids||[])]} as EntityRegistration;
}

function sourceRow(tenantId:string,evidenceId:string):Row|undefined {
 return memoKnowledgeRead(tenantId,'identity-source',evidenceId,()=>sourceRowUncached(tenantId,evidenceId));
}
function sourceRowUncached(tenantId:string,evidenceId:string):Row|undefined {
 return prepareRead(`SELECT e.id AS evidence_id,e.security_label AS evidence_label,f.security_label AS fragment_label,f.version_id,
  d.id AS document_id,d.collection_id,d.project_id,d.security_label,d.status,d.current_version,
  v.version,v.content_hash,v.normalized_content,v.parser_id
  FROM evidence e JOIN fragments f ON f.tenant_id=e.tenant_id AND f.id=e.fragment_id
  JOIN document_versions v ON v.tenant_id=f.tenant_id AND v.id=f.version_id
  JOIN documents d ON d.tenant_id=e.tenant_id AND d.id=e.document_id AND v.document_id=d.id WHERE e.tenant_id=? AND e.id=?`).get(tenantId,evidenceId) as Row|undefined;
}
function provenance(tenantId:string,versionId:string):Row|undefined {
 return memoKnowledgeRead(tenantId,'identity-provenance',versionId,()=>
  prepareRead('SELECT * FROM source_provenance WHERE tenant_id=? AND version_id=?').get(tenantId,versionId) as Row|undefined);
}
function trusted(row:Row|undefined):boolean {
 const now=nowIso();return !!row&&row.trust_level==='verified'&&row.source_class==='primary'&&row.content_origin==='human'
  &&JSON.parse(row.derived_from_json||'[]').length===0&&(!row.published_at||row.published_at<=now)&&(!row.valid_from||row.valid_from<=now)&&(!row.valid_to||row.valid_to>now);
}
function currentSource(row:Row|undefined):row is Row {return !!row&&['published','approved','validated'].includes(row.status)&&row.current_version===row.version;}

/** Identity records are read from the complete JSON source, so its entire version must be accessible. */
function sourceReadable(scope:EffectiveScope,evidenceId:string,review=false):boolean {
 return memoKnowledgeRead(scope.tenantId,'identity-source-readable',[scope,evidenceId,review],()=>sourceReadableUncached(scope,evidenceId,review));
}
function sourceReadableUncached(scope:EffectiveScope,evidenceId:string,review:boolean):boolean {
 const source=sourceRow(scope.tenantId,evidenceId);
 if(!source&&review) {
  const deleted=prepareRead('SELECT version_id FROM deleted_evidence_access WHERE tenant_id=? AND evidence_id=?').get(scope.tenantId,evidenceId);
  return !!deleted&&evidenceReadableForReview(scope,evidenceId)&&prepareRead('SELECT evidence_id FROM deleted_evidence_access WHERE tenant_id=? AND version_id=?')
   .all(scope.tenantId,deleted.version_id).every(row=>evidenceReadableForReview(scope,String(row.evidence_id)));
 }
 if(!source||!(review?evidenceReadableForReview(scope,evidenceId):evidenceVisible(scope,evidenceId)))return false;
 return prepareRead('SELECT security_label FROM fragments WHERE tenant_id=? AND version_id=?').all(scope.tenantId,source.version_id)
  .every(fragment=>AuthorizationService.canRead(scope,{tenantId:scope.tenantId,projectId:source.project_id,securityLabel:String(fragment.security_label)},0,review));
}
export function registeredEntityReadable(scope:EffectiveScope,entity:Row):boolean {
 if(entityIdentityKind(entity)!=='instance')return true;
 return memoKnowledgeRead(scope.tenantId,'registered-readable',[scope,identityPayloadRevision(entity)],()=>
  entityIdentityKind(entity)!=='instance'||sourceReadable(scope,String(entity.evidence_id)));
}

/** Registration is meaningful only while its exact reviewed source, ontology and entity payload remain current. */
export function registeredEntityCurrent(entity:Row):boolean {
 if(entityIdentityKind(entity)!=='instance')return true;
 return memoKnowledgeProof(String(entity.tenant_id),'registered-current',identityPayloadRevision(entity),()=>registeredEntityCurrentUncached(entity));
}
function currentSourceAttestation(tenantId:string,evidenceId:string):Row|undefined {
 return memoKnowledgeRead(tenantId,'identity-source-attestation',evidenceId,()=>{
  const source=sourceRow(tenantId,evidenceId),review=source&&provenance(tenantId,source.version_id);
  if(!currentSource(source)||!trusted(review))return;
  const packageId=activeOntologyPackForCollection(tenantId,source.collection_id);
  return {version_id:source.version_id,content_hash:source.content_hash,normalized_hash:hash(source.normalized_content),
   collection_id:source.collection_id,project_id:source.project_id||'',provenance_revision:hash(review),
   ontology_revision:memoKnowledgeRead(tenantId,'identity-ontology-revision',packageId,()=>hash(getEffectiveOntology(tenantId,packageId)))};
 });
}
function registeredEntityCurrentUncached(entity:Row):boolean {
 if(entityIdentityKind(entity)!=='instance')return true;
 const registration=prepareRead('SELECT * FROM entity_identities WHERE tenant_id=? AND entity_id=?').get(entity.tenant_id,entity.id) as Row|undefined;
 if(!registration||registration.payload_revision!==identityPayloadRevision(entity))return false;
 try {
  const proof=JSON.parse(registration.proof_json),source=currentSourceAttestation(entity.tenant_id,registration.evidence_id);
  return !!source&&source.version_id===proof.version_id&&source.content_hash===proof.content_hash&&source.normalized_hash===proof.normalized_hash
   &&source.collection_id===registration.collection_id&&source.project_id===registration.project_id&&source.provenance_revision===proof.provenance_revision
   &&source.ontology_revision===proof.ontology_revision;
 }catch{return false;}
}

export function identitySnapshot(tenantId:string,entityId:string):Row|null {
 const row=prepareRead('SELECT * FROM entities WHERE tenant_id=? AND id=?').get(tenantId,entityId) as Row|undefined;
 if(!row||entityIdentityKind(row)!=='instance')return null;
 return {...row,identity_registration:prepareRead('SELECT * FROM entity_identities WHERE tenant_id=? AND entity_id=?').get(tenantId,entityId)||null,
  mention_bindings:prepareRead('SELECT * FROM entity_mention_bindings WHERE tenant_id=? AND entity_id=? ORDER BY mention_id').all(tenantId,entityId)};
}
export function identitySnapshotReadable(scope:EffectiveScope,snapshot:Row):boolean {
 return snapshot.tenant_id===scope.tenantId&&AuthorizationService.canRead(scope,{tenantId:scope.tenantId,projectId:snapshot.project_id,securityLabel:snapshot.security_label},0,true)
  &&(!snapshot.evidence_id||evidenceReadableForReview(scope,snapshot.evidence_id))
  &&(!snapshot.identity_registration||sourceReadable(scope,snapshot.identity_registration.evidence_id,true))
  &&(snapshot.mention_bindings||[]).every((b:Row)=>{
    const document=prepareRead('SELECT * FROM documents WHERE tenant_id=? AND id=?').get(scope.tenantId,b.document_id) as Row|undefined;
    return document&&AuthorizationService.canRead(scope,{tenantId:scope.tenantId,collectionId:document.collection_id,projectId:document.project_id,
      securityLabel:document.security_label,resourceId:document.id,resourceType:'document'},0,true);
  });
}

export function prepareEntityRegistration(scope:EffectiveScope,input:EntityRegistration) {
 const source=sourceRow(scope.tenantId,input.evidence_id);
 if(!currentSource(source)||!sourceReadable(scope,input.evidence_id)||source.version!==input.document_version||source.content_hash!==input.content_hash)fail('ENTITY_SOURCE_UNAVAILABLE');
 const review=provenance(scope.tenantId,source.version_id);if(!trusted(review))fail('ENTITY_SOURCE_UNREVIEWED');
 if(source.parser_id!=='json@native')fail('ENTITY_STRUCTURED_SOURCE_REQUIRED');
 let data:Row;try {data=JSON.parse(source.normalized_content);}catch{fail('ENTITY_STRUCTURED_SOURCE_REQUIRED');}
 if(!object(data)||!Array.isArray(data.entities)||data.entities.length>1000)fail('ENTITY_STRUCTURED_SOURCE_REQUIRED');
 const matches=data.entities.filter((v:unknown)=>object(v)&&v.namespace===input.namespace&&v.source_id===input.source_id);
 if(matches.length!==1)fail('ENTITY_SOURCE_ID_AMBIGUOUS');
 const record=matches[0];
 if(record.type!==input.type||record.name!==input.name||record.properties!==undefined&&!object(record.properties)||!isDeepStrictEqual(record.properties||{},input.properties))fail('ENTITY_METADATA_MISMATCH');
 const packageId=activeOntologyPackForCollection(scope.tenantId,source.collection_id);
 const normalized=ontologyEntityForStorage(scope.tenantId,{name:input.name,type:input.type,properties:input.properties},packageId);
 const key=hash([scope.tenantId,source.collection_id,source.project_id||'',input.namespace,input.source_id]);
 const entityId=stableId('ent','ontology-instance:'+key);
 const bindings=input.mention_ids.map(mentionId=>{
  const mention=prepareRead('SELECT * FROM entities WHERE tenant_id=? AND id=?').get(scope.tenantId,mentionId) as Row|undefined;
  const mentionSource=mention&&sourceRow(scope.tenantId,mention.evidence_id);
  if(!mention||entityIdentityKind(mention)!=='unresolved'||mention.type!==input.type||mention.name!==input.name||!currentSource(mentionSource)
   ||!evidenceVisible(scope,mention.evidence_id)||mentionSource.collection_id!==source.collection_id||(mentionSource.project_id||'')!==(source.project_id||''))fail('ENTITY_MENTION_MISMATCH');
  if(!Array.isArray(record.mentions)||!record.mentions.some((m:Row)=>m.document_id===mentionSource.document_id&&m.document_version===mentionSource.version&&m.name===mention.name))fail('ENTITY_MENTION_MAPPING_UNPROVEN');
  const previous=prepareRead('SELECT entity_id FROM entity_mention_bindings WHERE tenant_id=? AND mention_id=?').get(scope.tenantId,mentionId);
  if(previous&&previous.entity_id!==entityId)fail('ENTITY_MENTION_CONFLICT');
  return {tenant_id:scope.tenantId,mention_id:mentionId,entity_id:entityId,document_id:mentionSource.document_id,version_id:mentionSource.version_id,name:mention.name};
 });
 const labels=['public','internal','confidential','restricted'];
 const fragmentLabels=prepareRead('SELECT security_label FROM fragments WHERE tenant_id=? AND version_id=?').all(scope.tenantId,source.version_id).map(r=>r.security_label);
 const securityLabel=labels[Math.max(...[source.security_label,source.evidence_label,source.fragment_label,...fragmentLabels].map(v=>labels.indexOf(String(v))))];
 const proof={version_id:source.version_id,content_hash:source.content_hash,normalized_hash:hash(source.normalized_content),provenance_revision:hash(review),ontology_revision:hash(getEffectiveOntology(scope.tenantId,packageId)),record};
 return {entityId,key,source,normalized,bindings,securityLabel,proof};
}

/** Caller owns the authorization/idempotency/change transaction. */
export function applyEntityRegistration(scope:EffectiveScope,input:EntityRegistration,prepared:ReturnType<typeof prepareEntityRegistration>,allowUpdate:boolean):Row {
 const db=getDb(),before=identitySnapshot(scope.tenantId,prepared.entityId),at=nowIso();
 if(before&&!identitySnapshotReadable(scope,before))fail('ENTITY_TARGET_UNAVAILABLE');
 if(before&&!allowUpdate&&(before.name!==input.name||before.type!==input.type||before.evidence_id!==input.evidence_id||!isDeepStrictEqual(JSON.parse(before.properties_json),input.properties)))fail('ENTITY_IDENTITY_CONFLICT');
 const existing=prepareRead('SELECT id FROM entities WHERE id=?').get(prepared.entityId);if(existing&&!before)fail('ENTITY_IDENTITY_CONFLICT');
 // Every supplied binding is rechecked; existing bindings remain only if declared by this current metadata record.
 for(const old of (before?.mention_bindings||[])) if(!prepared.bindings.some(b=>b.mention_id===old.mention_id)) {
  const evidence=prepareRead('SELECT e.id FROM evidence e JOIN fragments f ON f.tenant_id=e.tenant_id AND f.id=e.fragment_id WHERE e.tenant_id=? AND e.document_id=? AND f.version_id=? LIMIT 1').get(scope.tenantId,old.document_id,old.version_id);
  const oldSource=evidence&&sourceRow(scope.tenantId,String(evidence.id));
  const oldMention=prepareRead('SELECT * FROM entities WHERE tenant_id=? AND id=?').get(scope.tenantId,old.mention_id) as Row|undefined;
  if(currentSource(oldSource)&&oldMention?.status==='published'&&oldMention.name===input.name&&oldMention.type===input.type&&old.name===input.name
   &&oldSource.collection_id===prepared.source.collection_id&&(oldSource.project_id||'')===(prepared.source.project_id||'')
   &&Array.isArray(prepared.proof.record.mentions)&&prepared.proof.record.mentions.some((m:Row)=>m.document_id===old.document_id&&m.document_version===oldSource.version&&m.name===old.name))prepared.bindings.push(old);
 }
 db.prepare(`INSERT INTO entities(id,tenant_id,type,name,aliases_json,properties_json,external_id,status,summary,project_id,security_label,evidence_id,created_at,updated_at)
  VALUES(?,?,?,?,'[]',?,?,'published','Registered source identity',?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET type=excluded.type,name=excluded.name,
  properties_json=excluded.properties_json,status='published',security_label=excluded.security_label,evidence_id=excluded.evidence_id,updated_at=excluded.updated_at
  WHERE entities.type<>excluded.type OR entities.name<>excluded.name OR entities.properties_json<>excluded.properties_json OR entities.status<>'published'
   OR entities.security_label<>excluded.security_label OR entities.evidence_id IS NOT excluded.evidence_id`)
  .run(prepared.entityId,scope.tenantId,input.type,input.name,String(prepared.normalized.properties_json),'ontology-instance:'+prepared.key,prepared.source.project_id||null,prepared.securityLabel,input.evidence_id,before?.created_at||at,at);
 const entity=prepareRead('SELECT * FROM entities WHERE id=?').get(prepared.entityId)!;
 db.prepare(`INSERT INTO entity_identities(tenant_id,entity_id,namespace,source_id,collection_id,project_id,evidence_id,proof_json,payload_revision)
  VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(tenant_id,entity_id) DO UPDATE SET evidence_id=excluded.evidence_id,proof_json=excluded.proof_json,payload_revision=excluded.payload_revision`)
  .run(scope.tenantId,prepared.entityId,input.namespace,input.source_id,prepared.source.collection_id,prepared.source.project_id||'',input.evidence_id,JSON.stringify(prepared.proof),identityPayloadRevision(entity));
 db.prepare('DELETE FROM entity_mention_bindings WHERE tenant_id=? AND entity_id=?').run(scope.tenantId,prepared.entityId);
 for(const b of prepared.bindings)db.prepare('INSERT INTO entity_mention_bindings(tenant_id,mention_id,entity_id,document_id,version_id,name) VALUES(?,?,?,?,?,?)')
  .run(scope.tenantId,b.mention_id,b.entity_id,b.document_id,b.version_id,b.name);
 return identitySnapshot(scope.tenantId,prepared.entityId)!;
}

export function resolveRegisteredMention(tenantId:string,mentionId:string):Row|undefined {
 return memoKnowledgeRead(tenantId,'registered-mention',mentionId,()=>registeredMentionRows(tenantId,[mentionId]).get(mentionId));
}
export function resolveRegisteredMentions(tenantId:string,mentionIds:string[]):Map<string,Row> {
 const ids=[...new Set(mentionIds)];
 return memoKnowledgeRead(tenantId,'registered-mentions',ids,()=>{
  const resolved=new Map<string,Row>();
  for(let offset=0;offset<ids.length;offset+=128)for(const [mentionId,entity] of registeredMentionRows(tenantId,ids.slice(offset,offset+128))) {
   const current=memoKnowledgeRead(tenantId,'registered-mention',mentionId,()=>entity);
   if(current)resolved.set(mentionId,current);
  }
  return resolved;
 });
}
function registeredMentionRows(tenantId:string,mentionIds:string[]):Map<string,Row> {
 const rows=memoKnowledgeProof(tenantId,'registered-mention-bindings',mentionIds,()=>registeredMentionRowsUncached(tenantId,mentionIds));
 return new Map(rows.flatMap(({resolved_mention_ids,...entity})=>
  (JSON.parse(resolved_mention_ids) as string[]).map(mentionId=>[mentionId,{...entity}] as const)));
}
function registeredMentionRowsUncached(tenantId:string,mentionIds:string[]):Row[] {
 // Read the binding, mention and current source together. These are the same
 // identity constraints used at registration; the attested payload is still
 // checked separately against the current ontology and source provenance.
 const rows=prepareRead(`SELECT json_group_array(b.mention_id) AS resolved_mention_ids,e.* FROM entity_mention_bindings b
  JOIN entities m ON m.tenant_id=b.tenant_id AND m.id=b.mention_id
  JOIN entities e ON e.tenant_id=b.tenant_id AND e.id=b.entity_id
  JOIN entity_identities i ON i.tenant_id=e.tenant_id AND i.entity_id=e.id
  JOIN evidence a ON a.tenant_id=m.tenant_id AND a.id=m.evidence_id
  JOIN fragments f ON f.tenant_id=a.tenant_id AND f.id=a.fragment_id
  JOIN document_versions v ON v.tenant_id=f.tenant_id AND v.id=f.version_id
  JOIN documents d ON d.tenant_id=a.tenant_id AND d.id=a.document_id AND v.document_id=d.id
  WHERE b.tenant_id=? AND b.mention_id IN (${mentionIds.map(()=>'?').join(',')}) AND d.status IN ('published','approved','validated') AND d.current_version=v.version
   AND f.version_id=b.version_id AND d.id=b.document_id AND m.name=b.name AND m.name=e.name AND m.type=e.type AND m.status='published'
   AND COALESCE(m.project_id,'')=COALESCE(e.project_id,'') AND i.collection_id=d.collection_id AND i.project_id=COALESCE(d.project_id,'')
  GROUP BY e.id`)
  .all(tenantId,...mentionIds) as Row[];
 // Retain each attested payload once; callers receive separate rows per binding.
 return rows.filter(entity=>registeredEntityCurrent(entity));
}

export function identityEvidenceBound(entity:Row,evidenceIds:string[]):boolean {
 if(entityIdentityKind(entity)!=='instance')return true;
 return registeredEntityCurrent(entity)&&evidenceIds.every(evidenceId=>{
  const source=sourceRow(entity.tenant_id,evidenceId);if(!currentSource(source))return false;
  const bindings=prepareRead('SELECT mention_id FROM entity_mention_bindings WHERE tenant_id=? AND entity_id=? AND document_id=? AND version_id=?')
   .all(entity.tenant_id,entity.id,source.document_id,source.version_id);
  return bindings.some(b=>resolveRegisteredMention(entity.tenant_id,String(b.mention_id))?.id===entity.id);
 });
}

/** Read-only preparation for the human registration form. Submission repeats every check. */
export function previewEntityRegistrations(scope:EffectiveScope,documentId:string) {
 const anchor=prepareRead(`SELECT e.id FROM evidence e JOIN fragments f ON f.tenant_id=e.tenant_id AND f.id=e.fragment_id
  JOIN document_versions v ON v.tenant_id=f.tenant_id AND v.id=f.version_id JOIN documents d ON d.tenant_id=v.tenant_id AND d.id=v.document_id
  WHERE e.tenant_id=? AND e.document_id=? AND d.current_version=v.version ORDER BY e.id LIMIT 1`).get(scope.tenantId,documentId);
 const source=anchor&&sourceRow(scope.tenantId,String(anchor.id));
 if(!currentSource(source)||!sourceReadable(scope,source.evidence_id,true))fail('ENTITY_SOURCE_UNAVAILABLE');
 if(source.parser_id!=='json@native')fail('ENTITY_STRUCTURED_SOURCE_REQUIRED');
 const data=JSON.parse(source.normalized_content);
 if(!object(data)||!Array.isArray(data.entities)||data.entities.length>1000)fail('ENTITY_STRUCTURED_SOURCE_REQUIRED');
 const items=data.entities.map((record:Row)=>{
  if(!object(record))fail('INVALID_ENTITY_REGISTRATION');
  const mentions=prepareRead("SELECT * FROM entities WHERE tenant_id=? AND type=? AND name=? AND external_id LIKE 'ontology-auto-mention:%' AND status='published'")
   .all(scope.tenantId,String(record.type),String(record.name)) as Row[];
  const matched=mentions.filter(mention=>{
   const candidate=sourceRow(scope.tenantId,mention.evidence_id);
   return currentSource(candidate)&&candidate.collection_id===source.collection_id&&(candidate.project_id||'')===(source.project_id||'')
    &&evidenceVisible(scope,mention.evidence_id)&&Array.isArray(record.mentions)&&record.mentions.some((m:Row)=>m&&m.document_id===candidate.document_id&&m.document_version===candidate.version&&m.name===mention.name);
  });
  const entity=parseEntityRegistration({namespace:record.namespace,source_id:record.source_id,type:record.type,name:record.name,properties:record.properties||{},
   evidence_id:source.evidence_id,document_version:source.version,content_hash:source.content_hash,mention_ids:matched.slice(0,100).map(m=>m.id)});
  const prepared=prepareEntityRegistration(scope,entity),before=identitySnapshot(scope.tenantId,prepared.entityId);
  if(before&&!identitySnapshotReadable(scope,before))fail('ENTITY_TARGET_UNAVAILABLE');
  return {entity,...(before?{target_id:before.id,base_revision:hash(before)}:{}),mention_count:matched.length};
 });
 return {document_id:documentId,document_version:source.version,items};
}

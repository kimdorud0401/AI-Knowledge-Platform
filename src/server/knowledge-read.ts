import {getDb, searchReadWorker} from './db.js';
import type {DatabaseSync,StatementSync} from 'node:sqlite';
import {config} from './config.js';
import {sha256} from './id.js';
import {serialize} from 'node:v8';

interface ReadContext {
  tenantId:string; db:DatabaseSync; entries:Map<string,unknown>; generation:number; depth:number;
  snapshot:boolean;
  proofRevision?:unknown;
  changeQuery:StatementSync; versionQuery:StatementSync; boundaryQuery:StatementSync;
  changes:unknown; version:unknown; realm:string; checkedAt:number; expiresAt:number;
}
// Only a synchronous read owns this context. It never survives an await or a
// request boundary, and contains no application-wide authorization cache.
let context:ReadContext|undefined;
type ProofRecord={revision:unknown;createdAt:number;expiresAt:number;realm:string;value:unknown;bytes:number};
const proofCaches=new WeakMap<DatabaseSync,{records:Map<string,ProofRecord>;bytes:number}>();
const proofByteLimit=8*1024*1024;
const copy=<T>(value:T):T=>{
  if(value===null||typeof value!=='object')return value;
  const prototype=Object.getPrototypeOf(value);
  // SQLite rows contain scalar values. Copy those cheaply; nested application
  // objects still require a deep copy so callers cannot mutate a saved result.
  if((prototype===Object.prototype||prototype===null)&&Object.values(value).every(item=>item===null||typeof item!=='object'))return {...value};
  return structuredClone(value);
};

function refresh(state:ReadContext):void {
  const changes=state.snapshot?0:state.changeQuery.get()!.value,version=state.snapshot?0:state.versionQuery.get()!.data_version,now=Date.now();
  const realm=JSON.stringify([config.authMode,config.oidcIssuer,config.oidcAudience]);
  if(changes!==state.changes||version!==state.version||realm!==state.realm||now>=state.expiresAt||now<state.checkedAt) {
    state.entries.clear();state.generation++;state.changes=changes;state.version=version;
    state.realm=realm;
    const at=new Date(now).toISOString();
    const boundary=state.boundaryQuery.get(state.tenantId,at,state.tenantId,at,state.tenantId,at)?.value;
    const parsed=boundary?Date.parse(String(boundary)):Number.POSITIVE_INFINITY;
    state.expiresAt=Number.isNaN(parsed)?now:parsed;
  }
  state.checkedAt=now;
}

function readEntry<T>(state:ReadContext,key:string,read:()=>T):T {
  if(state.entries.has(key))return copy(state.entries.get(key)) as T;
  const result=read();
  if(state.entries.size<8192)state.entries.set(key,copy(result));
  return result;
}

function readKey(namespace:string,inputs:unknown):string {
  return namespace+'\0'+JSON.stringify(inputs);
}

/** Only an owned, read-only snapshot can skip loading rows already checked in this request. */
export function snapshotReadAllowed(tenantId:string,namespace:string,inputs:unknown):boolean {
  return !!context?.snapshot && context.tenantId===tenantId && context.entries.get(readKey(namespace,inputs))===true;
}

/** Reuse a pure read only while the DB, scope/inputs and source time window agree. */
export function memoKnowledgeRead<T>(tenantId:string,namespace:string,inputs:unknown,read:()=>T):T {
  const state=context;
  // A savepoint rollback does not change total_changes(); never memoize inside
  // a write transaction, including nested savepoints owned by other services.
  if(!state||state.tenantId!==tenantId||state.db.isTransaction&&!state.snapshot)return read();
  const key=readKey(namespace,inputs);
  // A nested pure computation shares the outer checkpoint. A concurrent write
  // or source expiry invalidates the entire computation before its result can
  // escape, then retries against fresh data. Continuous changes fail closed.
  // Owned read-only snapshots validate the whole result on exit, including expiry
  // and external commits, so individual entries need no duplicate checkpoints.
  if(state.snapshot||state.depth)return readEntry(state,key,read);
  for(let attempt=0;attempt<3;attempt++) {
    refresh(state);const generation=state.generation;
    state.depth++;
    let result:T;
    try{result=readEntry(state,key,read);}finally{state.depth--;}
    refresh(state);
    if(state.generation===generation)return result;
  }
  throw new Error('KNOWLEDGE_READ_CHANGED');
}

/** Scope-independent attestation validity only; caller must separately enforce current ACLs. */
export function memoKnowledgeProof<T>(tenantId:string,namespace:string,inputs:unknown,read:()=>T):T {
  if(!context||context.tenantId!==tenantId||context.db.isTransaction&&!context.snapshot)return read();
  const inputHash=sha256(JSON.stringify(inputs));
  return memoKnowledgeRead(tenantId,'proof:'+namespace,inputHash,()=>{
    const state=context;
    if(!state?.snapshot||state.tenantId!==tenantId)return read();
    state.proofRevision??=JSON.stringify([
      state.db.prepare('SELECT revision FROM graph_search_revisions WHERE tenant_id=?').get(tenantId)?.revision??0,
      state.db.prepare('PRAGMA schema_version').get()!.schema_version]);
    let cache=proofCaches.get(state.db);
    if(!cache){cache={records:new Map(),bytes:0};proofCaches.set(state.db,cache);}
    const key=JSON.stringify([tenantId,namespace,inputHash]),saved=cache.records.get(key),now=Date.now();
    if(saved&&saved.revision===state.proofRevision&&saved.realm===state.realm&&now>=saved.createdAt&&now<saved.expiresAt) {
      cache.records.delete(key);cache.records.set(key,saved);return copy(saved.value) as T;
    }
    const value=read();
    const previous=cache.records.get(key);
    if(previous){cache.records.delete(key);cache.bytes-=previous.bytes;}
    const bytes=Buffer.byteLength(key)+serialize(value).byteLength;
    if(bytes<=proofByteLimit) {
      cache.records.set(key,{revision:state.proofRevision,createdAt:now,expiresAt:state.expiresAt,realm:state.realm,value:copy(value),bytes});
      cache.bytes+=bytes;
      while(cache.records.size>1024||cache.bytes>proofByteLimit) {
        const oldest=cache.records.keys().next().value!;
        cache.bytes-=cache.records.get(oldest)!.bytes;cache.records.delete(oldest);
      }
    }
    return value;
  });
}

/** Nested scopes keep their own keys; local/external writes invalidate all saved reads. */
export function withKnowledgeRead<T>(tenantId:string,read:()=>T):T {
  return readContext(tenantId,read,false);
}
function readContext<T>(tenantId:string,read:()=>T,snapshot:boolean):T {
  if(context?.tenantId===tenantId)return read();
  const previous=context,db=getDb();
  context={tenantId,db,snapshot,entries:new Map(),generation:0,depth:0,changes:undefined,version:undefined,realm:'',checkedAt:Date.now(),expiresAt:0,
    changeQuery:db.prepare('SELECT total_changes() AS value'),versionQuery:db.prepare('PRAGMA data_version'),
    boundaryQuery:db.prepare(`SELECT min(boundary) AS value FROM (
      SELECT min(published_at) AS boundary FROM source_provenance WHERE tenant_id=? AND published_at>?
      UNION ALL SELECT min(valid_from) FROM source_provenance WHERE tenant_id=? AND valid_from>?
      UNION ALL SELECT min(valid_to) FROM source_provenance WHERE tenant_id=? AND valid_to>?)`)};
  try {
    if(snapshot)refresh(context);
    const result=read();
    if(result&&typeof(result as {then?:unknown}).then==='function')throw new Error('KNOWLEDGE_READ_MUST_BE_SYNCHRONOUS');
    if(snapshot){refresh(context);if(context.generation!==1)throw new Error('KNOWLEDGE_READ_CHANGED');}
    return result;
  }finally {context=previous;}
}

/** One coherent read-only SQLite snapshot; recheck external commits before returning. */
export function withKnowledgeSnapshot<T>(tenantId:string,read:()=>T,onRetry:()=>void):T {
  const db=getDb();
  if(db.isTransaction||context)return withKnowledgeRead(tenantId,read);
  const version=db.prepare('PRAGMA data_version'),queryOnly=Number(db.prepare('PRAGMA query_only').get()!.query_only);
  try {
    db.exec('PRAGMA query_only=ON');
    for(let attempt=0;attempt<3;attempt++) {
      const before=version.get()!.data_version;
      db.exec('BEGIN');
      let result:T;
      try {result=readContext(tenantId,read,true);db.exec('COMMIT');}
      catch(error) {
        if(db.isTransaction)db.exec('ROLLBACK');
        if(error instanceof Error&&error.message==='KNOWLEDGE_READ_CHANGED'){onRetry();continue;}
        throw error;
      }
      // The parent checks the durable knowledge revision before releasing worker results.
      // Audit/usage commits on that parent must not invalidate a read-only worker snapshot.
      if(searchReadWorker||version.get()!.data_version===before)return result;
      onRetry();
    }
    throw new Error('KNOWLEDGE_READ_CHANGED');
  } finally {db.exec(queryOnly?'PRAGMA query_only=ON':'PRAGMA query_only=OFF');}
}

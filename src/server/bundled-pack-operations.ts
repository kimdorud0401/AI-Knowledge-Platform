import type { EffectiveScope, Principal } from '../shared/types.js';
import { getDb, transaction } from './db.js';
import { config } from './config.js';
import { AuthorizationService } from './authz.js';
import { appendAudit } from './audit.js';
import { id, nowIso, sha256 } from './id.js';
import { deleteDocumentCascade, ingestDocument, type IngestResult } from './ingest.js';
import { bundledPageHash } from './bundled-seed-state.js';
import { getBundledEntryContext, BundledPackReviewError } from './bundled-pack-review.js';
import { syncCollectionKnowledgePack } from './automatic-knowledge.js';
import { invalidateSearchCache } from './search.js';
import { quotaService } from './quota.js';
import { parseMergeResolutions, previewBundledSourceMerge, resolveBundledSourceMerge } from './bundled-source-merge.js';
import type { MergeResolution } from '../shared/three-way-merge.js';
import { wikiContent, wikiSections } from '../shared/bundled-wiki.js';

type Row=Record<string,any>;
type Action='install_source'|'update_source'|'merge_source'|'restore_source'|'keep_current'|'delete_source';
interface Operation { action:Action; revision:string; reason:string; request_key:string; resolutions?:Record<string,MergeResolution> }
const pending=new Map<string,{hash:string;promise:Promise<Row>}>();
function fail(code:string,message:string,status=409):never {throw new BundledPackReviewError(code,message,status);}
function parse(value:unknown):Operation {
  const input=value as Row;
  if(!input||Array.isArray(input)||Object.keys(input).some(key=>!['action','revision','reason','request_key',...(input.action==='merge_source'?['resolutions']:[])].includes(key))
    || !['install_source','update_source','merge_source','restore_source','keep_current','delete_source'].includes(input.action)
    || typeof input.revision!=='string'||!/^[a-f0-9]{64}$/u.test(input.revision)
    || typeof input.request_key!=='string'||!/^[\w.:-]{8,128}$/u.test(input.request_key)
    || typeof input.reason!=='string'||input.reason.trim().length<5||input.reason.length>2000) fail('INVALID_ARGUMENT','변경 종류·기준 버전·요청 키와 5~2,000자의 판단 근거가 필요합니다.',400);
  return {action:input.action,revision:input.revision,reason:input.reason.trim(),request_key:input.request_key,
    ...(input.action==='merge_source'?{resolutions:parseMergeResolutions(input.resolutions===undefined?{}:input.resolutions)}:{})};
}
export function resolveBundledManager(original:Principal):{principal:Principal;scope:EffectiveScope} {
  if(original.agent)fail('CURATOR_REQUIRED','기본 자료 관리는 지식 관리자가 수행해야 합니다.',403);
  let principal=original;
  if(config.authMode==='local') {
    const row=getDb().prepare('SELECT * FROM local_users WHERE tenant_id=? AND id=?').get(original.tenantId,original.principalId) as Row|undefined;
    if(!row||row.status!=='active')fail('ACCOUNT_UNAVAILABLE','계정이 비활성화되어 변경을 중단했습니다.',403);
    const roles=JSON.parse(row.roles_json);
    principal={...original,roles,collectionIds:roles.includes('admin')?['*']:JSON.parse(row.collection_ids_json),
      projectIds:roles.includes('admin')?['*']:JSON.parse(row.project_ids_json),clearance:row.clearance};
  }
  if(!principal.roles.some(role=>['knowledge-curator','knowledge-admin','admin','platform-admin'].includes(role)))fail('CURATOR_REQUIRED','지식 관리 권한이 필요합니다.',403);
  return {principal,scope:AuthorizationService.resolveScope(principal)};
}

/** Source import is explicit. It never upgrades provenance trust or overwrites an existing Wiki. */
export async function operateBundledEntry(original:Principal,packKey:string,entryKey:string,value:unknown):Promise<Row> {
  const input=parse(value),{principal,scope}=resolveBundledManager(original);
  const initial=getBundledEntryContext(principal,scope,packKey,entryKey);
  const requestHash=sha256(JSON.stringify([packKey,entryKey,input]));
  const requestId=JSON.stringify([scope.tenantId,scope.principalId,input.request_key]);
  const completed=():Row|undefined=>{
    const old=getDb().prepare('SELECT * FROM bundled_entry_operations WHERE tenant_id=? AND principal_id=? AND request_key=?').get(scope.tenantId,scope.principalId,input.request_key) as Row|undefined;
    if(old&&old.request_hash!==requestHash)fail('REQUEST_KEY_CONFLICT','같은 요청 키에 다른 변경 내용을 보낼 수 없습니다.');
    return old?JSON.parse(old.result_json):undefined;
  };
  const prior=completed();if(prior)return prior;
  const active=pending.get(requestId);
  if(active){if(active.hash!==requestHash)fail('REQUEST_KEY_CONFLICT','이미 처리 중인 요청 키입니다.');return active.promise;}
  const check=()=>{
    const currentAuth=resolveBundledManager(original);
    const current=getBundledEntryContext(currentAuth.principal,currentAuth.scope,packKey,entryKey);
    if(completed())fail('OPERATION_ALREADY_COMPLETED','이미 처리한 변경입니다.');
    if(current.view.revision!==input.revision)fail('BUNDLED_REVISION_CONFLICT','원문·Wiki·배포 자료 또는 권한이 변경되었습니다. 최신 비교 내용을 확인하세요.');
    const hasSource=Boolean(current.document&&current.document.status!=='deleted');
    if(input.action==='install_source'&&current.document || ['update_source','merge_source'].includes(input.action)&&!hasSource
      || input.action==='restore_source'&&current.document?.status!=='deleted' || input.action==='delete_source'&&!hasSource) {
      fail('BUNDLED_ACTION_CONFLICT','현재 설치 상태에 맞는 작업을 선택하세요.');
    }
    if(input.action==='merge_source') {
      // Recheck version ACLs and original bytes at commit, including fragment/provenance restrictions.
      const plan=previewBundledSourceMerge(currentAuth.principal,currentAuth.scope,packKey,entryKey);
      if(plan.revision!==input.revision)fail('BUNDLED_REVISION_CONFLICT','병합 기준이 변경되었습니다. 최신 비교 내용을 확인하세요.');
      resolveBundledSourceMerge(plan,input.resolutions!);
    }
    return current;
  };
  check();
  const merged=input.action==='merge_source'?resolveBundledSourceMerge(previewBundledSourceMerge(principal,scope,packKey,entryKey),input.resolutions!):undefined;
  const operationId=id('bop'),at=nowIso();
  let outcome:Row|undefined;
  const record=(result?:IngestResult)=>{
    const db=getDb(),row=initial.row;
    let state=initial.view.state;
    if(result) {
      const document=db.prepare('SELECT * FROM documents WHERE tenant_id=? AND id=?').get(scope.tenantId,row.document_id) as Row;
      let page=db.prepare('SELECT * FROM materialized_pages WHERE tenant_id=? AND id=?').get(scope.tenantId,row.page_id) as Row|undefined;
      if(!page) {
        const source=JSON.parse(row.wiki_available_json||row.available_json),sections=row.wiki_available_json?wikiSections(source.markdown):(source.markdown.match(/[\s\S]{1,19000}/gu)||[]);
        const evidence=(db.prepare(`SELECT e.id FROM evidence e JOIN fragments f ON f.tenant_id=e.tenant_id AND f.id=e.fragment_id
          WHERE e.tenant_id=? AND e.document_id=? AND f.version_id=? ORDER BY f.ordinal,e.id LIMIT 100`).all(scope.tenantId,row.document_id,result.versionId) as Row[]).map(item=>item.id);
        db.prepare(`INSERT INTO materialized_pages(id,tenant_id,page_type,slug,title,summary,body_json,evidence_ids_json,generator_version,source_snapshot,stale,status,security_label,created_at,updated_at)
          VALUES (?,?,'wiki',?,?,?,?,?,'bundled-import@1',?,0,'draft',?,?,?)`).run(row.page_id,scope.tenantId,`${packKey}-${entryKey}`,source.title,source.summary||source.title,
          JSON.stringify({sections}),JSON.stringify(evidence),sha256(row.available_json),document.security_label,at,at);
        page=db.prepare('SELECT * FROM materialized_pages WHERE id=?').get(row.page_id) as Row;
        db.prepare('INSERT INTO page_revisions VALUES (?,?,?,?,?,?)').run(id('rev'),scope.tenantId,row.page_id,JSON.stringify(page),scope.principalId,at);
        const baseline=JSON.stringify(wikiContent(page as {title:string;summary:string;body_json:string}));
        db.prepare('UPDATE bundled_seed_entries SET wiki_baseline_json=?,wiki_baseline_hash=?,wiki_baseline_access_json=? WHERE tenant_id=? AND pack_key=? AND entry_key=?')
          .run(baseline,sha256(baseline),JSON.stringify({security_label:page.security_label,evidence_ids:evidence}),scope.tenantId,packKey,entryKey);
      }
      state=initial.view.state==='customized'||merged&&JSON.stringify(merged)!==row.available_json?'customized':'installed';
      db.prepare(`UPDATE bundled_seed_entries SET installed_hash=available_hash,source_baseline_json=available_json,installed_document_version=?,installed_page_hash=?,reviewed_hash=NULL,state=?,updated_at=?
        WHERE tenant_id=? AND pack_key=? AND entry_key=?`).run(document.current_version,state==='customized'?row.installed_page_hash:bundledPageHash(page),state,at,scope.tenantId,packKey,entryKey);
      syncCollectionKnowledgePack(scope.tenantId,document.collection_id);
    }else if(input.action==='delete_source') {
      state='deleted';db.prepare("UPDATE bundled_seed_entries SET state='deleted',updated_at=? WHERE tenant_id=? AND pack_key=? AND entry_key=?").run(at,scope.tenantId,packKey,entryKey);
    }else {
      db.prepare('UPDATE bundled_seed_entries SET reviewed_hash=available_hash,updated_at=? WHERE tenant_id=? AND pack_key=? AND entry_key=?').run(at,scope.tenantId,packKey,entryKey);
    }
    const version=result?Number(db.prepare('SELECT current_version FROM documents WHERE id=?').get(row.document_id)!.current_version):initial.document?.current_version??null;
    outcome={operation_id:operationId,action:input.action,pack_key:packKey,entry_key:entryKey,document_id:row.document_id,version,state,wiki_preserved:Boolean(initial.page),created_at:at};
    // History/receipts can remain readable after a fragment is restricted. Keep raw
    // manual text only in the ACL-checked source version, not in these metadata views.
    if(merged)outcome.merge={algorithm:'bounded-line-merge@1',baseline_hash:initial.row.installed_hash,available_hash:initial.row.available_hash,
      resolutions:Object.fromEntries(Object.entries(input.resolutions!).map(([key,value])=>[key,value.choice==='manual'
        ?{choice:'manual',text_hash:sha256(value.text),characters:value.text.length}:{choice:value.choice}])),
      result_hash:sha256(JSON.stringify(merged)),fact_verified:false};
    db.prepare('INSERT INTO bundled_entry_operations VALUES (?,?,?,?,?,?,?,?)').run(scope.tenantId,scope.principalId,input.request_key,requestHash,packKey,entryKey,JSON.stringify(outcome),at);
    const after={state,installed_document_version:version,actor_id:scope.principalId,reason:input.reason,available_hash:row.available_hash,operation_id:operationId,...(merged?{merge:outcome.merge}:{})};
    db.prepare('INSERT INTO bundled_seed_events VALUES (?,?,?,?,?,?,?,?)').run(id('bse'),scope.tenantId,packKey,entryKey,input.action,JSON.stringify(initial.view),JSON.stringify(after),at);
    appendAudit({tenantId:scope.tenantId,principalId:scope.principalId,action:`bundled.${input.action}`,resourceType:'bundled_entry',resourceId:row.document_id,correlationId:operationId,details:{...after,pack_key:packKey,entry_key:entryKey}});
  };
  const run=async()=>{
    try {
      if(['keep_current','delete_source'].includes(input.action))transaction(()=>{
        check();
        if(input.action==='delete_source')deleteDocumentCascade({tenantId:scope.tenantId,principalId:scope.principalId,documentId:initial.row.document_id,correlationId:operationId});
        record();
      });
      else {
        const available=merged||JSON.parse(initial.row.available_json);
        quotaService.enforceStorage(scope.tenantId,Buffer.byteLength(available.markdown)*2);
        await ingestDocument({tenantId:scope.tenantId,principalId:scope.principalId,actingPrincipal:principal,accessScope:scope,
          documentId:initial.row.document_id,expectedVersion:initial.document?.current_version,
          title:available.title,filename:`${entryKey}.md`,mimeType:'text/markdown',buffer:Buffer.from(available.markdown),
          collectionId:initial.destination.collection_id,projectId:initial.destination.project_id||undefined,
          securityLabel:initial.document?.security_label||'public',allowRestore:input.action==='restore_source',
          provenance:{actorKind:'human',contentOrigin:'unknown'},commit:{check,record}});
      }
      invalidateSearchCache();return outcome!;
    }catch(error){if(error instanceof BundledPackReviewError&&error.code==='OPERATION_ALREADY_COMPLETED')return completed()!;throw error;}
  };
  const promise=run();pending.set(requestId,{hash:requestHash,promise});
  try{return await promise;}finally{pending.delete(requestId);}
}

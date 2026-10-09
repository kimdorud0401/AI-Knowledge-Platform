import type { EffectiveScope, Principal } from '../shared/types.js';
import { wikiContent, wikiSections, type BundledWikiContent } from '../shared/bundled-wiki.js';
import { threeWayMerge, resolveTextMerge, type MergeResolution } from '../shared/three-way-merge.js';
import { AuthorizationService } from './authz.js';
import { assertAgentActive } from './agent-auth.js';
import { config } from './config.js';
import { getActiveLocalAccount } from './local-auth.js';
import { getDb } from './db.js';
import { getBundledEntryContext, BundledPackReviewError } from './bundled-pack-review.js';
import { parseMergeResolutions } from './bundled-source-merge.js';
import { evidenceReadableForReview } from './knowledge-visibility.js';
import { suggestExactClaims, type ProposedClaim } from './fact-verifier.js';
import { appendAudit } from './audit.js';
import { id, nowIso, sha256 } from './id.js';
import { readDocumentVersion } from './document-comparison.js';

type Row=Record<string,any>;
export interface BundledWikiReference { pack_key:string; entry_key:string; revision:string; resolutions:Record<string,MergeResolution> }
function fail(code:string,message:string,status=409):never {throw new BundledPackReviewError(code,message,status);}
function access(principal:Principal,scope:EffectiveScope):void {
  assertAgentActive(principal);
  if(!principal.agent&&config.authMode==='local'){
    const current=getActiveLocalAccount(principal.tenantId,principal.principalId);
    if(!current||AuthorizationService.resolveScope(current).aclFingerprint!==scope.aclFingerprint)fail('KNOWLEDGE_AUTHORIZATION_CHANGED','계정 또는 자료 접근 권한이 변경되었습니다.',403);
  }
}
function readableSnapshot(scope:EffectiveScope,security:string,evidence:string[]):boolean {
  return typeof security==='string'&&Array.isArray(evidence)&&evidence.length>0
    &&AuthorizationService.canRead(scope,{tenantId:scope.tenantId,securityLabel:security as any})&&evidence.every(item=>typeof item==='string'&&evidenceReadableForReview(scope,item));
}
export function parseBundledWikiReference(value:unknown):BundledWikiReference {
  const input=value as Row;
  if(!input||Array.isArray(input)||Object.keys(input).some(key=>!['pack_key','entry_key','revision','resolutions'].includes(key))
    || !['pack_key','entry_key'].every(key=>typeof input[key]==='string'&&/^[\w.-]{1,150}$/u.test(input[key]))
    ||typeof input.revision!=='string'||!/^[a-f0-9]{64}$/u.test(input.revision))fail('INVALID_BUNDLED_WIKI_REFERENCE','Wiki 배포 항목과 비교 버전을 확인하세요.',400);
  return {pack_key:input.pack_key,entry_key:input.entry_key,revision:input.revision,resolutions:parseMergeResolutions(input.resolutions===undefined?{}:input.resolutions,['title','summary','markdown'])};
}
function context(principal:Principal,scope:EffectiveScope,packKey:string,entryKey:string) {
  access(principal,scope);
  const value=getBundledEntryContext(principal,scope,packKey,entryKey,true),{row,page}=value;
  if(!page||value.view.state==='deleted'||value.document?.status==='deleted')fail('BUNDLED_WIKI_UNAVAILABLE','삭제되지 않은 설치된 Wiki만 갱신할 수 있습니다.');
  try{readDocumentVersion(scope,{document_id:row.document_id,version:value.document!.current_version});}
  catch{fail('RESOURCE_NOT_FOUND','현재 권한으로 원문의 전체 내용을 읽을 수 없습니다.',404);}
  if(!readableSnapshot(scope,page.security_label,JSON.parse(page.evidence_ids_json)))fail('RESOURCE_NOT_FOUND','현재 권한으로 Wiki와 근거를 읽을 수 없습니다.',404);
  if(!row.wiki_baseline_json||sha256(row.wiki_baseline_json)!==row.wiki_baseline_hash||!row.wiki_baseline_access_json
    ||!row.wiki_available_json||sha256(row.wiki_available_json)!==row.wiki_available_hash)fail('BUNDLED_WIKI_BASELINE_UNAVAILABLE','확인 가능한 Wiki 배포 기준이 없습니다. 사용자 편집을 기준으로 추정하지 않습니다.');
  const baselineAccess=JSON.parse(row.wiki_baseline_access_json);
  if(!readableSnapshot(scope,baselineAccess.security_label,baselineAccess.evidence_ids))fail('RESOURCE_NOT_FOUND','현재 권한으로 이전 Wiki 배포본의 근거를 읽을 수 없습니다.',404);
  return value as typeof value&{page:Row};
}
const textKey=(text:string)=>text.normalize('NFKC').replace(/\s+/gu,' ').trim();
export function bundledWikiRequiredTexts(content:BundledWikiContent):string[] {
  return [...new Map([...(content.summary===content.title?[]:content.summary.split(/\r?\n/u)),...content.markdown.split(/\r?\n/u)]
    .map(text=>text.trim()).filter(Boolean).map(text=>[textKey(text),text])).values()];
}
function planFrom(principal:Principal,scope:EffectiveScope,packKey:string,entryKey:string,resolutions:Record<string,MergeResolution>) {
  const value=context(principal,scope,packKey,entryKey),row=value.row;
  let current:BundledWikiContent;
  try{current=wikiContent(value.page as any);}catch{fail('BUNDLED_WIKI_LAYOUT_UNSUPPORTED','이 Wiki의 문단 형식은 자동 병합할 수 없습니다.');}
  const baseline=JSON.parse(row.wiki_baseline_json) as BundledWikiContent,available=JSON.parse(row.wiki_available_json) as BundledWikiContent;
  for(const content of [baseline,current,available])if(typeof content.title!=='string'||typeof content.summary!=='string'||typeof content.markdown!=='string'
    ||content.markdown.length>1_000_000)fail('BUNDLED_WIKI_LAYOUT_UNSUPPORTED','Wiki 제목·요약·100만 자 이하 본문이 필요합니다.');
  const fields={title:threeWayMerge(baseline.title,current.title,available.title,'title'),summary:threeWayMerge(baseline.summary,current.summary,available.summary,'summary'),markdown:threeWayMerge(baseline.markdown,current.markdown,available.markdown,'markdown')};
  const ids=new Set(Object.values(fields).flatMap(field=>field.chunks.filter(chunk=>chunk.kind==='conflict').map(chunk=>chunk.id!)));
  if(Object.keys(resolutions).some(key=>!ids.has(key)))fail('BUNDLED_RESOLUTION_INVALID','현재 비교에 없는 충돌 선택입니다.',400);
  const title=resolveTextMerge(fields.title,resolutions),summary=resolveTextMerge(fields.summary,resolutions),markdown=resolveTextMerge(fields.markdown,resolutions);
  const content=title!==undefined&&summary!==undefined&&markdown!==undefined?{title,summary,markdown}:null;
  return {value,plan:{pack_key:packKey,entry_key:entryKey,revision:value.view.revision,target_id:value.page.id,base_revision:sha256(JSON.stringify(value.page)),
    baseline_hash:row.wiki_baseline_hash,available_hash:row.wiki_available_hash,baseline,current,available,fields,content,
    conflicts:ids.size,unresolved:[...ids].filter(key=>!resolutions[key]),coarse:Object.values(fields).some(field=>field.coarse),
    required_as_of:JSON.parse(value.page.body_json).as_of||null}};
}
export function previewBundledWikiMerge(principal:Principal,scope:EffectiveScope,packKey:string,entryKey:string,value:unknown={}) {
  const input=value as Row;
  if(!input||Array.isArray(input)||Object.keys(input).some(key=>key!=='resolutions'))fail('INVALID_ARGUMENT','Wiki 충돌 선택을 확인하세요.',400);
  const resolutions=parseMergeResolutions(input.resolutions===undefined?{}:input.resolutions,['title','summary','markdown']);
  const {plan}=planFrom(principal,scope,packKey,entryKey,resolutions);
  const texts=plan.content?bundledWikiRequiredTexts(plan.content):[],claims=suggestExactClaims(scope,texts);
  const keys=new Set(claims.map(claim=>textKey(claim.text)));
  return {...plan,resolutions,claims,unmatched_texts:texts.filter(text=>!keys.has(textKey(text))),fact_verified:false};
}
export function prepareBundledWikiChange(principal:Principal,scope:EffectiveScope,reference:BundledWikiReference,claims:ProposedClaim[]) {
  const {plan,value}=planFrom(principal,scope,reference.pack_key,reference.entry_key,reference.resolutions);
  if(plan.revision!==reference.revision)fail('BUNDLED_REVISION_CONFLICT','Wiki·원문·배포 기준·접근 권한이 변경되었습니다.');
  if(!plan.content)fail('BUNDLED_MERGE_UNRESOLVED','Wiki의 겹친 수정을 모두 해결해야 합니다.');
  const content=plan.content;
  if(!content.title.trim()||content.title.length>300||/[\r\n]/u.test(content.title)||!content.summary.trim()||content.summary.length>1000||!content.markdown.trim())fail('BUNDLED_WIKI_LAYOUT_UNSUPPORTED','제목은 300자 이하 한 줄, 요약은 1~1,000자, 본문은 비어 있지 않아야 합니다.');
  let sections:string[];try{sections=wikiSections(content.markdown);}catch{fail('BUNDLED_WIKI_LAYOUT_UNSUPPORTED','본문은 문단당 20,000자, 100문단 이하여야 합니다.');}
  const keys=new Set(claims.map(claim=>textKey(claim.text))),missing=bundledWikiRequiredTexts(content).filter(text=>!keys.has(textKey(text)));
  return {plan,value,content,body:{...JSON.parse(value.page.body_json),sections},coverage:{passed:claims.length>0&&!missing.length,missing_texts:missing}};
}
export function bundledWikiChangeReadable(principal:Principal,scope:EffectiveScope,reference:BundledWikiReference,changeId:string):boolean {
  try{
    context(principal,scope,reference.pack_key,reference.entry_key);
    const review=getDb().prepare('SELECT * FROM bundled_wiki_reviews WHERE tenant_id=? AND change_id=?').get(scope.tenantId,changeId) as Row|undefined;
    return !review||readableSnapshot(scope,review.security_label,JSON.parse(review.evidence_ids_json));
  }catch{return false;}
}
/** Preserve the original comparison's access requirements even after later merges. */
export function recordBundledWikiReview(scope:EffectiveScope,changeId:string,prepared:ReturnType<typeof prepareBundledWikiChange>):void {
  const baseline=JSON.parse(prepared.value.row.wiki_baseline_access_json),page=prepared.value.page;
  const labels=['public','internal','confidential','restricted'];
  const security=labels[Math.max(labels.indexOf(baseline.security_label),labels.indexOf(page.security_label))];
  const evidence=[...new Set([...baseline.evidence_ids,...JSON.parse(page.evidence_ids_json)])];
  getDb().prepare('INSERT OR IGNORE INTO bundled_wiki_reviews VALUES (?,?,?,?)').run(changeId,scope.tenantId,security,JSON.stringify(evidence));
}
export function recordBundledWikiChange(principal:Principal,scope:EffectiveScope,changeId:string,prepared:ReturnType<typeof prepareBundledWikiChange>,page:Row):void {
  const db=getDb(),row=prepared.value.row,at=nowIso(),baseline=JSON.stringify(prepared.plan.available);
  db.prepare('INSERT INTO bundled_wiki_changes VALUES (?,?,?,?,?,?,?)').run(changeId,scope.tenantId,row.pack_key,row.entry_key,
    JSON.stringify({wiki_baseline_json:row.wiki_baseline_json,wiki_baseline_hash:row.wiki_baseline_hash,wiki_baseline_access_json:row.wiki_baseline_access_json,wiki_last_change_id:row.wiki_last_change_id}),sha256(baseline),at);
  db.prepare('UPDATE bundled_seed_entries SET wiki_baseline_json=?,wiki_baseline_hash=?,wiki_baseline_access_json=?,wiki_last_change_id=?,updated_at=? WHERE tenant_id=? AND pack_key=? AND entry_key=?')
    .run(baseline,sha256(baseline),JSON.stringify({security_label:page.security_label,evidence_ids:JSON.parse(page.evidence_ids_json)}),changeId,at,scope.tenantId,row.pack_key,row.entry_key);
  const after={state:'customized',change_id:changeId,page_id:page.id,wiki_baseline_hash:sha256(baseline),actor_id:scope.principalId};
  db.prepare('INSERT INTO bundled_seed_events VALUES (?,?,?,?,?,?,?,?)').run(id('bse'),scope.tenantId,row.pack_key,row.entry_key,'wiki_auto_apply',null,JSON.stringify(after),at);
  appendAudit({tenantId:scope.tenantId,principalId:scope.principalId,action:'bundled.wiki.auto_apply',resourceType:'page',resourceId:page.id,correlationId:changeId,details:after});
}
export function rollbackBundledWikiChange(scope:EffectiveScope,changeId:string):void {
  const db=getDb(),record=db.prepare('SELECT * FROM bundled_wiki_changes WHERE tenant_id=? AND change_id=?').get(scope.tenantId,changeId) as Row|undefined;
  if(!record)return;
  const row=db.prepare('SELECT * FROM bundled_seed_entries WHERE tenant_id=? AND pack_key=? AND entry_key=?').get(scope.tenantId,record.pack_key,record.entry_key) as Row|undefined;
  if(!row||row.wiki_last_change_id!==changeId||row.wiki_baseline_hash!==record.applied_hash)fail('BUNDLED_ROLLBACK_CONFLICT','이후 Wiki 갱신이 있어 이전 배포 기준을 복구할 수 없습니다.');
  const before=JSON.parse(record.before_json),at=nowIso();
  db.prepare('UPDATE bundled_seed_entries SET wiki_baseline_json=?,wiki_baseline_hash=?,wiki_baseline_access_json=?,wiki_last_change_id=?,updated_at=? WHERE tenant_id=? AND pack_key=? AND entry_key=?')
    .run(before.wiki_baseline_json,before.wiki_baseline_hash,before.wiki_baseline_access_json,before.wiki_last_change_id,at,scope.tenantId,record.pack_key,record.entry_key);
  db.prepare('INSERT INTO bundled_seed_events VALUES (?,?,?,?,?,?,?,?)').run(id('bse'),scope.tenantId,record.pack_key,record.entry_key,'wiki_rollback',null,JSON.stringify({state:'customized',change_id:changeId,actor_id:scope.principalId}),at);
}

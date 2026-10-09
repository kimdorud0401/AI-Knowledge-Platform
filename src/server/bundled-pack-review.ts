import { getDb } from './db.js';
import { AuthorizationService } from './authz.js';
import { bundledPageHash } from './bundled-seed-state.js';
import { readDocumentVersion, DocumentComparisonError } from './document-comparison.js';
import { evidenceReadableForReview } from './knowledge-visibility.js';
import { sha256 } from './id.js';
import type { Principal, EffectiveScope } from '../shared/types.js';

type Row = Record<string, any>;
export class BundledPackReviewError extends Error {
  constructor(public readonly code: string, message: string, public readonly status = 400) { super(message); }
}
function manager(principal: Principal,knowledgeChange=false): void {
  if (principal.agent && (!knowledgeChange||!principal.agent.scopes.includes('knowledge:propose')) || !principal.roles.some(role=>['knowledge-curator','knowledge-admin','admin','platform-admin'].includes(role))) {
    throw new BundledPackReviewError('CURATOR_REQUIRED','기본 자료 검토에는 지식 관리 권한이 필요합니다.',403);
  }
}
function readRows(scope: EffectiveScope, packKey?: string): Row[] {
  return getDb().prepare(`SELECT * FROM bundled_seed_entries WHERE tenant_id=? ${packKey === undefined ? '' : 'AND pack_key=?'} ORDER BY pack_key,entry_key`)
    .all(scope.tenantId,...(packKey === undefined ? [] : [packKey])) as Row[];
}
function inspect(scope: EffectiveScope, row: Row): { view: Row; document?: Row; page?: Row; destination: Row } | undefined {
  const db = getDb();
  const document = db.prepare('SELECT * FROM documents WHERE tenant_id=? AND id=?').get(scope.tenantId,row.document_id) as Row | undefined;
  const destination = document || db.prepare(`SELECT collection_id,NULL AS project_id FROM bundled_pack_installations WHERE tenant_id=? AND pack_key=? AND collection_id IS NOT NULL`).get(scope.tenantId,row.pack_key) as Row|undefined
    || db.prepare(`SELECT d.collection_id,d.project_id FROM bundled_seed_entries l JOIN documents d ON d.tenant_id=l.tenant_id AND d.id=l.document_id
    WHERE l.tenant_id=? AND l.pack_key=? ORDER BY d.created_at,d.id LIMIT 1`).get(scope.tenantId,row.pack_key) as Row | undefined;
  if (!destination || !AuthorizationService.canRead(scope,{tenantId:scope.tenantId,collectionId:destination.collection_id,
    projectId:destination.project_id,securityLabel:document?.security_label || 'public',
    ...(document ? {resourceType:'document',resourceId:document.id} : {})})) return;
  const page = db.prepare('SELECT * FROM materialized_pages WHERE tenant_id=? AND id=?').get(scope.tenantId,row.page_id) as Row | undefined;
  if (page && !AuthorizationService.canRead(scope,{tenantId:scope.tenantId,securityLabel:page.security_label})) return;
  let state = row.state;
  if (document?.status === 'deleted' || page?.status === 'deleted' || row.installed_document_version && (!document || !page)) state = 'deleted';
  else if (row.installed_document_version && (document?.current_version !== row.installed_document_version || page && bundledPageHash(page) !== row.installed_page_hash)) state = 'customized';
  const available = JSON.parse(row.available_json);
  return {document,page,destination,view:{pack_key:row.pack_key,entry_key:row.entry_key,title:available.title,state,
    installed_version:row.installed_document_version,current_version:document?.current_version ?? null,
    update_available:row.installed_hash !== row.available_hash,update_deferred:row.reviewed_hash === row.available_hash,new_entry:!row.installed_document_version,
    wiki_update_available:Boolean(row.wiki_available_hash&&row.wiki_baseline_hash!==row.wiki_available_hash),
    source_deleted:document?.status === 'deleted',
    revision:sha256(JSON.stringify([scope.aclFingerprint,row.installed_hash,row.available_hash,row.reviewed_hash,row.state,row.installed_document_version,row.installed_page_hash,
      row.source_baseline_json,row.wiki_available_hash,row.wiki_baseline_hash,row.wiki_baseline_access_json,row.wiki_last_change_id,
      document?.title,document?.mime_type,document?.current_version,document?.status,document?.content_hash,destination.collection_id,destination.project_id,document?.security_label,page&&bundledPageHash(page)]))}};
}
/** Internal context for the same ACL-checked entry shown in the review screen. */
export function getBundledEntryContext(principal: Principal,scope: EffectiveScope,packKey:string,entryKey:string,knowledgeChange=false) {
  manager(principal,knowledgeChange);
  const row=getDb().prepare('SELECT * FROM bundled_seed_entries WHERE tenant_id=? AND pack_key=? AND entry_key=?').get(scope.tenantId,packKey,entryKey) as Row|undefined;
  const current=row&&inspect(scope,row);
  if(!row||!current)throw new BundledPackReviewError('RESOURCE_NOT_FOUND','기본 자료 항목을 찾을 수 없습니다.',404);
  return {row,...current};
}
export function listBundledPacks(principal: Principal, scope: EffectiveScope): Row {
  manager(principal);
  const groups = new Map<string,Row>();
  for (const row of readRows(scope)) {
    const current = inspect(scope,row); if (!current) continue;
    if (!groups.has(row.pack_key)) groups.set(row.pack_key,{key:row.pack_key,total:0,updates:0,customized:0,deleted:0});
    const group = groups.get(row.pack_key)!;
    group.total++; if (current.view.update_available && !current.view.update_deferred || current.view.wiki_update_available) group.updates++;
    if (current.view.state === 'customized') group.customized++;
    if (current.view.state === 'deleted') group.deleted++;
  }
  return {packs:[...groups.values()]};
}
export function listBundledEntries(principal: Principal, scope: EffectiveScope, packKey: string, options: Row = {}): Row {
  manager(principal);
  const state = options.state || 'all', limit = options.limit === undefined ? 50 : Number(options.limit);
  if (Object.keys(options).some(key=>!['state','limit','cursor'].includes(key)) || !['all','installed','installing','update_available','customized','deleted'].includes(state)
    || !Number.isInteger(limit) || limit<1 || limit>100) throw new BundledPackReviewError('INVALID_ARGUMENT','기본 자료 조회 조건을 확인하세요.');
  const fingerprint = sha256(JSON.stringify([scope.aclFingerprint,packKey,state]));
  let after = '';
  if (options.cursor) {
    try {
      if (typeof options.cursor !== 'string' || options.cursor.length > 1024) throw new Error();
      const parsed = JSON.parse(Buffer.from(options.cursor,'base64url').toString());
      if (parsed.fingerprint !== fingerprint || typeof parsed.key !== 'string') throw new Error();
      after = parsed.key;
    } catch { throw new BundledPackReviewError('CURSOR_INVALID','조회 범위가 바뀌었습니다. 첫 페이지부터 조회하세요.'); }
  }
  const accessible = readRows(scope,packKey).map(row=>inspect(scope,row)?.view).filter((row): row is Row=>Boolean(row));
  if (!accessible.length) throw new BundledPackReviewError('RESOURCE_NOT_FOUND','기본 자료 팩을 찾을 수 없습니다.',404);
  const matches = accessible.filter(row=>row.entry_key>after && (state==='all' || (state==='update_available' ? row.update_available&&!row.update_deferred||row.wiki_update_available : row.state===state)));
  const entries = matches.slice(0,limit), last = entries.at(-1);
  return {entries,cursor:matches.length>limit ? Buffer.from(JSON.stringify({fingerprint,key:last!.entry_key})).toString('base64url') : null};
}
export function readBundledEntry(principal: Principal, scope: EffectiveScope, packKey: string, entryKey: string): Row {
  const current=getBundledEntryContext(principal,scope,packKey,entryKey),row=current.row;
  const version = (number: number | null) => {
    if (!number || current.document?.status === 'deleted') return null;
    try { return readDocumentVersion(scope,{document_id:row.document_id,version:number}); }
    catch (error) { if (error instanceof DocumentComparisonError && error.status===404) return null; throw error; }
  };
  const pageReadable = current.page && current.page.status!=='deleted' && (JSON.parse(current.page.evidence_ids_json) as string[]).every(id=>evidenceReadableForReview(scope,id));
  const history = getDb().prepare('SELECT action,before_json,after_json,created_at FROM bundled_seed_events WHERE tenant_id=? AND pack_key=? AND entry_key=? ORDER BY created_at DESC,id DESC LIMIT 30')
    .all(scope.tenantId,packKey,entryKey) as Row[];
  return {...current.view,available:JSON.parse(row.available_json),installed:version(row.installed_document_version),current:version(current.document?.current_version),
    document_id:row.document_id,
    page:pageReadable ? {id:current.page!.id,title:current.page!.title,status:current.page!.status,stale:Boolean(current.page!.stale),body:JSON.parse(current.page!.body_json)} : null,
    history:history.map(event=>({action:event.action,before:event.before_json?JSON.parse(event.before_json):null,after:JSON.parse(event.after_json),created_at:event.created_at}))};
}

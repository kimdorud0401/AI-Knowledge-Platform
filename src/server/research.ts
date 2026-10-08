import { getDb, transaction } from './db.js';
import { appendAudit } from './audit.js';
import { id, nowIso, sha256 } from './id.js';
import { resolveKnowledgeSelection } from './knowledge-selection.js';
import { documentVisible, entityVisible, evidenceVisible, materializedPageVisible } from './knowledge-visibility.js';
import { createTask, getTaskRecord, taskResult, taskView } from './task-runtime.js';
import { TaskRuntimeError } from './task-control.js';
import { getToolCatalog } from './mcp.js';
import { sanitizeToolCallResult } from './secrets.js';
import { buildTaskReport } from '../shared/task-report.js';
import type { EffectiveScope, Principal } from '../shared/types.js';

type Row = Record<string, any>;
export class ResearchError extends Error {
  constructor(public readonly code: string, message: string, public readonly status = 400) { super(message); }
}
const hash = (value: unknown) => sha256(JSON.stringify(value));
function object(input: unknown, keys: string[]): Row {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some((key) => !keys.includes(key))) throw new ResearchError('INVALID_ARGUMENT', '연구 공간 입력 항목을 확인하세요.');
  return input as Row;
}
function text(value: unknown, name: string, max: number, min = 1): string {
  if (typeof value !== 'string' || value.trim().length < min || value.length > max) throw new ResearchError('INVALID_ARGUMENT', `${name}: ${min}~${max}자로 입력하세요.`);
  return value.trim();
}
function requestKey(value: unknown): string {
  if (typeof value !== 'string' || !/^[\w.:-]{8,128}$/u.test(value)) throw new ResearchError('INVALID_ARGUMENT', '요청 키는 8~128자의 영문·숫자·밑줄·점·콜론·하이픈을 사용하세요.');
  return value;
}
function selection(scope: EffectiveScope, input: unknown): Row {
  const resolved = resolveKnowledgeSelection(scope, input);
  return { ...(resolved.collectionId ? { collection_id: resolved.collectionId } : {}), ...(resolved.ontologyPackageId ? { ontology_package_id: resolved.ontologyPackageId } : {}) };
}
function audit(scope: EffectiveScope, action: string, resourceId: string, details: Row = {}) {
  appendAudit({ tenantId: scope.tenantId, principalId: scope.principalId, action, resourceType: 'research', resourceId, correlationId: resourceId, details });
}
function readSpace(scope: EffectiveScope, spaceId: string): Row {
  const row = getDb().prepare('SELECT * FROM research_spaces WHERE tenant_id=? AND principal_id=? AND id=?').get(scope.tenantId, scope.principalId, spaceId) as Row | undefined;
  if (!row) throw new ResearchError('RESOURCE_NOT_FOUND', '연구 공간을 찾을 수 없습니다.', 404);
  return row;
}
function spaceView(scope: EffectiveScope, row: Row): Row {
  const saved = JSON.parse(row.selection_json);
  let available = true;
  try { selection(scope, saved); } catch { available = false; }
  const pack = available && saved.ontology_package_id ? getDb().prepare('SELECT name FROM ontology_packs WHERE tenant_id=? AND id=?').get(scope.tenantId, saved.ontology_package_id) : undefined;
  const collection = available && saved.collection_id ? getDb().prepare('SELECT name FROM collections WHERE tenant_id=? AND id=?').get(scope.tenantId, saved.collection_id) : undefined;
  return { id: row.id, title: row.title, description: row.description, status: row.status, scope: saved, scope_available: available,
    scope_label: !available ? '현재 접근할 수 없는 범위' : pack?.name || collection?.name || '접근 가능한 전체', revision: hash(row), created_at: row.created_at, updated_at: row.updated_at };
}
export function getResearchSpace(scope: EffectiveScope, spaceId: string): Row { return spaceView(scope, readSpace(scope, spaceId)); }
export function listResearchSpaces(scope: EffectiveScope, options: Row = {}): Row {
  object(options, ['status','q','limit','cursor']);
  const status = options.status || 'active', limit = options.limit === undefined ? 20 : Number(options.limit), query = String(options.q || '').trim();
  if (!['active','archived'].includes(status) || !Number.isInteger(limit) || limit < 1 || limit > 100 || query.length > 200) throw new ResearchError('INVALID_ARGUMENT', '연구 공간 조회 조건을 확인하세요.');
  const fingerprint = hash([scope.aclFingerprint,status,query]), after = decodeCursor(options.cursor, fingerprint);
  const params: any[] = [scope.tenantId,scope.principalId,status];
  let where = 'tenant_id=? AND principal_id=? AND status=?';
  if (query) { where += ' AND instr(lower(title),lower(?))>0'; params.push(query); }
  if (after) { where += ' AND (created_at<? OR (created_at=? AND id<?))'; params.push(after.at,after.at,after.id); }
  const rows = getDb().prepare(`SELECT * FROM research_spaces WHERE ${where} ORDER BY created_at DESC,id DESC LIMIT ?`).all(...params,limit + 1) as Row[];
  const page = rows.slice(0,limit);
  return { spaces: page.map((row) => spaceView(scope,row)), cursor: encodeCursor(rows.length > limit ? page.at(-1) : undefined, fingerprint) };
}
function decodeCursor(input: unknown, fingerprint: string): Row | undefined {
  if (!input) return;
  try {
    if (typeof input !== 'string' || input.length > 1024) throw new Error();
    const value = JSON.parse(Buffer.from(input,'base64url').toString());
    if (value.fingerprint !== fingerprint || typeof value.at !== 'string' || typeof value.id !== 'string') throw new Error();
    return value;
  } catch { throw new ResearchError('CURSOR_INVALID', '연구 공간 조회 범위가 바뀌었습니다. 처음부터 조회하세요.'); }
}
const encodeCursor = (row: Row | undefined, fingerprint: string) => row ? Buffer.from(JSON.stringify({ at: row.created_at, id: row.id, fingerprint })).toString('base64url') : null;
export function createResearchSpace(scope: EffectiveScope, input: unknown): Row {
  const body = object(input,['title','description','scope','request_key']);
  const normalized = { title: text(body.title,'주제',200), description: text(body.description ?? '', '설명',10000,0), scope: selection(scope,body.scope ?? {}) };
  const key = requestKey(body.request_key), requestHash = hash(normalized);
  return transaction((db) => {
    const old = db.prepare('SELECT * FROM research_spaces WHERE tenant_id=? AND principal_id=? AND request_key=?').get(scope.tenantId,scope.principalId,key) as Row | undefined;
    if (old) { if (old.request_hash !== requestHash) throw new ResearchError('IDEMPOTENCY_CONFLICT','같은 요청 키로 다른 연구 공간을 만들 수 없습니다.',409); return spaceView(scope,old); }
    if (Number(db.prepare("SELECT count(*) AS n FROM research_spaces WHERE tenant_id=? AND principal_id=? AND status='active'").get(scope.tenantId,scope.principalId)?.n) >= 200) throw new ResearchError('RESEARCH_SPACE_LIMIT','활성 연구 공간은 200개까지 만들 수 있습니다.',429);
    const spaceId = id('research'), now = nowIso();
    db.prepare('INSERT INTO research_spaces (id,tenant_id,principal_id,title,description,selection_json,request_key,request_hash,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
      .run(spaceId,scope.tenantId,scope.principalId,normalized.title,normalized.description,JSON.stringify(normalized.scope),key,requestHash,now,now);
    audit(scope,'research.create',spaceId); return getResearchSpace(scope,spaceId);
  });
}
export function updateResearchSpace(scope: EffectiveScope, spaceId: string, input: unknown): Row {
  const body = object(input,['revision','title','description','scope','status']);
  return transaction((db) => {
    const row = readSpace(scope,spaceId);
    if (body.revision !== hash(row)) throw new ResearchError('REVISION_CONFLICT','연구 공간이 변경되었습니다. 최신 내용을 확인하세요.',409);
    if (body.status !== undefined && !['active','archived'].includes(body.status)) throw new ResearchError('INVALID_ARGUMENT','연구 공간 상태를 확인하세요.');
    if (row.status === 'archived' && body.status === 'active' && Number(db.prepare("SELECT count(*) AS n FROM research_spaces WHERE tenant_id=? AND principal_id=? AND status='active'").get(scope.tenantId,scope.principalId)?.n) >= 200) throw new ResearchError('RESEARCH_SPACE_LIMIT','활성 연구 공간은 200개까지 만들 수 있습니다.',429);
    db.prepare('UPDATE research_spaces SET title=?,description=?,selection_json=?,status=?,updated_at=? WHERE tenant_id=? AND id=?')
      .run(body.title === undefined ? row.title : text(body.title,'주제',200),body.description === undefined ? row.description : text(body.description,'설명',10000,0),
        body.scope === undefined ? row.selection_json : JSON.stringify(selection(scope,body.scope)),body.status || row.status,nowIso(),scope.tenantId,spaceId);
    audit(scope,'research.update',spaceId,{ previous_revision:body.revision, status:body.status || row.status }); return getResearchSpace(scope,spaceId);
  });
}
function resource(scope: EffectiveScope, type: string, resourceId: string): Row | undefined {
  const db = getDb();
  if (type === 'evidence') {
    if (!evidenceVisible(scope,resourceId)) return;
    const evidence = db.prepare(`SELECT e.id,e.quote,e.document_id,e.fragment_id,d.title,v.version,d.current_version FROM evidence e
      JOIN fragments f ON f.tenant_id=e.tenant_id AND f.id=e.fragment_id JOIN document_versions v ON v.tenant_id=f.tenant_id AND v.id=f.version_id
      JOIN documents d ON d.tenant_id=e.tenant_id AND d.id=e.document_id WHERE e.tenant_id=? AND e.id=?`).get(scope.tenantId,resourceId) as Row;
    return { ...evidence, type:'document', id:evidence.document_id, evidence_id:resourceId, uri:`pkp://document/${evidence.document_id}/fragment/${evidence.fragment_id}`, stale:evidence.version !== evidence.current_version };
  }
  const table = type === 'document' ? 'documents' : type === 'entity' ? 'entities' : ['wiki','faq'].includes(type) ? 'materialized_pages' : null;
  if (!table) return;
  const row = db.prepare(`SELECT * FROM ${table} WHERE tenant_id=? AND id=?`).get(scope.tenantId,resourceId) as Row | undefined;
  if (!row || !(type === 'document' ? documentVisible(scope,resourceId) : type === 'entity' ? entityVisible(scope,row) : row.page_type === type && materializedPageVisible(scope,row))) return;
  return { type, id:row.id, title:row.title || row.name, uri:`pkp://${type}/${row.id}`, version:row.current_version, quote:'' };
}
function itemView(principal: Principal, scope: EffectiveScope, row: Row): Row {
  const body = JSON.parse(row.body_json);
  const output: Row = { id:row.id, kind:row.kind, body, parent_id:row.parent_id, task_id:row.task_id, deleted:Boolean(row.deleted), revision:hash(row), created_at:row.created_at, updated_at:row.updated_at };
  if (row.kind === 'bookmark') {
    output.resource = resource(scope,body.resource_type,body.resource_id) || null;
    if (!output.resource) output.body = { note:body.note, resource_type:body.resource_type };
  }
  if (row.task_id) {
    try {
      const task = getTaskRecord(principal,scope,row.task_id); output.task = taskView(task);
      if (!['queued','running'].includes(task.status)) {
        const result = sanitizeToolCallResult(scope.tenantId,taskResult(principal,scope,row.task_id)) as Row;
        output.report = buildTaskReport(result);
      }
    } catch (error) {
      if (!(error instanceof TaskRuntimeError) || ![403,404].includes(error.status)) throw error;
      output.unavailable = true; output.report = null;
    }
  }
  return output;
}
export function listResearchItems(principal: Principal, scope: EffectiveScope, spaceId: string, options: Row = {}): Row {
  readSpace(scope,spaceId); object(options,['limit','cursor']);
  const limit = options.limit === undefined ? 20 : Number(options.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new ResearchError('INVALID_ARGUMENT','조회 개수는 1~100이어야 합니다.');
  const fingerprint = hash([scope.aclFingerprint,spaceId]), after = decodeCursor(options.cursor,fingerprint);
  const rows = getDb().prepare(`SELECT * FROM research_items WHERE tenant_id=? AND space_id=? AND deleted=0
    ${after ? 'AND (created_at<? OR (created_at=? AND id<?))' : ''} ORDER BY created_at DESC,id DESC LIMIT ?`)
    .all(scope.tenantId,spaceId,...(after ? [after.at,after.at,after.id] : []),limit + 1) as Row[];
  const page = rows.slice(0,limit);
  return { items:page.map((row) => itemView(principal,scope,row)), cursor:encodeCursor(rows.length > limit ? page.at(-1) : undefined,fingerprint) };
}
export function addResearchItem(principal: Principal, scope: EffectiveScope, spaceId: string, input: unknown): Row {
  const body = object(input,['kind','text','title','question','parent_id','resource_type','resource_id','note','task_id','request_key']);
  if (!['note','bookmark','question','task'].includes(body.kind)) throw new ResearchError('INVALID_ARGUMENT','저장할 항목 유형을 확인하세요.');
  const allowed: Record<string,string[]> = { note:['title','text'], bookmark:['resource_type','resource_id','note'], question:['question','parent_id'], task:['task_id','title'] };
  if (Object.keys(body).some((key) => !['kind','request_key',...allowed[body.kind]].includes(key))) throw new ResearchError('INVALID_ARGUMENT','항목 유형에 맞는 입력을 사용하세요.');
  const key = requestKey(body.request_key), requestHash = hash(Object.fromEntries(Object.keys(body).sort().map((key) => [key,body[key]])));
  return transaction((db) => {
    const space = readSpace(scope,spaceId);
    if (space.status !== 'active') throw new ResearchError('RESEARCH_ARCHIVED','보관한 연구 공간을 다시 열고 추가하세요.',409);
    const existing = db.prepare('SELECT * FROM research_items WHERE tenant_id=? AND space_id=? AND request_key=?').get(scope.tenantId,spaceId,key) as Row | undefined;
    if (existing) { if (existing.request_hash !== requestHash) throw new ResearchError('IDEMPOTENCY_CONFLICT','같은 요청 키로 다른 항목을 저장할 수 없습니다.',409); return itemView(principal,scope,existing); }
    const count = Number(db.prepare('SELECT count(*) AS n FROM research_items WHERE tenant_id=? AND space_id=? AND deleted=0').get(scope.tenantId,spaceId)?.n);
    if (count >= 5000) throw new ResearchError('RESEARCH_ITEM_LIMIT','연구 공간당 5,000개 항목까지 저장할 수 있습니다.',429);
    let content: Row = {}, taskId: string | null = null, parentId: string | null = null;
    if (body.kind === 'note') content = { title:text(body.title ?? '연구 메모','메모 제목',200), text:text(body.text,'메모',50000) };
    if (body.kind === 'bookmark') {
      if (typeof body.resource_type !== 'string' || typeof body.resource_id !== 'string' || !resource(scope,body.resource_type,body.resource_id)) throw new ResearchError('RESOURCE_NOT_FOUND','저장할 자료를 찾을 수 없습니다.',404);
      content = { resource_type:body.resource_type, resource_id:body.resource_id, note:text(body.note ?? '','자료 메모',5000,0) };
    }
    if (body.kind === 'task') {
      const task = getTaskRecord(principal,scope,text(body.task_id,'작업',150)); taskId = task.id; content = { title:text(body.title ?? taskView(task).label,'결과 제목',200) };
    }
    if (body.kind === 'question') {
      if (!getToolCatalog(principal).some((tool) => tool.name === 'knowledge.ask')) throw new ResearchError('TOOL_NOT_VISIBLE','현재 권한으로 조사 작업을 시작할 수 없습니다.',403);
      const selected = selection(scope,JSON.parse(space.selection_json)), question = text(body.question,'질문',2000);
      let resolved = question;
      if (body.parent_id !== undefined) {
        const parent = db.prepare("SELECT * FROM research_items WHERE tenant_id=? AND space_id=? AND id=? AND kind='question' AND deleted=0").get(scope.tenantId,spaceId,text(body.parent_id,'이전 질문',150)) as Row | undefined;
        if (!parent) throw new ResearchError('RESOURCE_NOT_FOUND','이전 질문을 찾을 수 없습니다.',404);
        const parentBody = JSON.parse(parent.body_json);
        if (hash(parentBody.scope) !== hash(selected)) throw new ResearchError('FOLLOWUP_SCOPE_CHANGED','자료 범위가 바뀌었습니다. 새 질문으로 시작하세요.',409);
        if (taskResult(principal,scope,parent.task_id).status !== 'succeeded') throw new ResearchError('TASK_NOT_FINISHED','완료한 질문에서 후속 질문을 시작하세요.',409);
        resolved = `${parentBody.resolved_question}\n후속 질문: ${question}`;
        if (resolved.length > 4000) throw new ResearchError('CONTEXT_TOO_LONG','후속 질문 맥락이 길어졌습니다. 필요한 내용을 정리해 새 질문으로 시작하세요.');
        parentId = parent.id;
      }
      const task = createTask(principal,scope,{ tool:'knowledge.ask', args:{question:resolved,scope:selected}, sessionId:null,
        requestKey:`research:${sha256(`${spaceId}:${key}`).slice(0,64)}`, replayPolicy:'read' });
      taskId = task.task_id; content = { question, resolved_question:resolved, scope:selected };
    }
    const itemId = id('rsi'), now = nowIso();
    db.prepare('INSERT INTO research_items (id,tenant_id,space_id,kind,body_json,task_id,parent_id,request_key,request_hash,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
      .run(itemId,scope.tenantId,spaceId,body.kind,JSON.stringify(content),taskId,parentId,key,requestHash,now,now);
    audit(scope,'research.item.add',itemId,{ space_id:spaceId,kind:body.kind,task_id:taskId,parent_id:parentId });
    return itemView(principal,scope,db.prepare('SELECT * FROM research_items WHERE id=?').get(itemId) as Row);
  });
}
export function updateResearchItem(principal: Principal, scope: EffectiveScope, spaceId: string, itemId: string, input: unknown): Row {
  const body = object(input,['revision','text','title','note','deleted']);
  return transaction((db) => {
    readSpace(scope,spaceId);
    const row = db.prepare('SELECT * FROM research_items WHERE tenant_id=? AND space_id=? AND id=?').get(scope.tenantId,spaceId,itemId) as Row | undefined;
    if (!row) throw new ResearchError('RESOURCE_NOT_FOUND','항목을 찾을 수 없습니다.',404);
    if (body.revision !== hash(row)) throw new ResearchError('REVISION_CONFLICT','항목이 변경되었습니다. 최신 내용을 확인하세요.',409);
    const content = JSON.parse(row.body_json);
    if (body.deleted !== undefined && typeof body.deleted !== 'boolean') throw new ResearchError('INVALID_ARGUMENT','삭제 상태를 확인하세요.');
    if (body.text !== undefined) { if (row.kind !== 'note') throw new ResearchError('IMMUTABLE_RESULT','저장된 조사 결과는 수정할 수 없습니다. 별도 메모를 남기세요.'); content.text = text(body.text,'메모',50000); }
    if (body.title !== undefined) { if (!['note','task'].includes(row.kind)) throw new ResearchError('INVALID_ARGUMENT','이 항목의 제목은 수정할 수 없습니다.'); content.title = text(body.title,'제목',200); }
    if (body.note !== undefined) { if (row.kind !== 'bookmark') throw new ResearchError('INVALID_ARGUMENT','자료 메모만 수정할 수 있습니다.'); content.note = text(body.note,'자료 메모',5000,0); }
    db.prepare('UPDATE research_items SET body_json=?,deleted=?,updated_at=? WHERE id=?').run(JSON.stringify(content),body.deleted === undefined ? row.deleted : Number(body.deleted),nowIso(),itemId);
    audit(scope,'research.item.update',itemId,{space_id:spaceId,deleted:body.deleted});
    return itemView(principal,scope,db.prepare('SELECT * FROM research_items WHERE id=?').get(itemId) as Row);
  });
}

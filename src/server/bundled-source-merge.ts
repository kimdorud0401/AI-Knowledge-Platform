import type { EffectiveScope, Principal } from '../shared/types.js';
import { threeWayMerge, resolveTextMerge, type MergeResolution } from '../shared/three-way-merge.js';
import { adapterRegistry } from './adapters.js';
import { getDb } from './db.js';
import { sha256 } from './id.js';
import { readDocumentVersion } from './document-comparison.js';
import { BundledPackReviewError, getBundledEntryContext } from './bundled-pack-review.js';

const MAX_CHARS = 1_000_000;
function fail(code: string, message: string, status = 409): never { throw new BundledPackReviewError(code,message,status); }
function source(value: string) {
  let data;
  try { data = JSON.parse(value); } catch { fail('BUNDLED_BASELINE_UNAVAILABLE','병합 기준 배포본을 확인할 수 없습니다.'); }
  if (!data || typeof data.title !== 'string' || typeof data.markdown !== 'string') fail('BUNDLED_BASELINE_UNAVAILABLE','병합 기준 배포본을 확인할 수 없습니다.');
  if (data.title.length > 500 || data.markdown.length > MAX_CHARS) fail('BUNDLED_MERGE_TOO_LARGE','100만 자 이하의 원문과 500자 이하의 제목을 병합할 수 있습니다.',413);
  return { title: data.title as string, markdown: data.markdown as string };
}

/** Pure review: reads the immutable original bytes, never a lossy parser projection. */
export function previewBundledSourceMerge(principal: Principal, scope: EffectiveScope, packKey: string, entryKey: string) {
  const context = getBundledEntryContext(principal,scope,packKey,entryKey), { row, document } = context;
  if (!document || context.view.state === 'deleted' || !row.installed_document_version) fail('BUNDLED_ACTION_CONFLICT','설치되어 있고 삭제되지 않은 원문만 병합할 수 있습니다.');
  if (!['text/markdown','text/plain'].includes(document.mime_type)) fail('BUNDLED_MERGE_UNSUPPORTED','현재 원문이 Markdown 또는 일반 텍스트일 때 병합할 수 있습니다.');
  // Do not expose historical text through the ledger when that source version is restricted.
  readDocumentVersion(scope,{ document_id: row.document_id, version: row.installed_document_version });
  const version = readDocumentVersion(scope,{ document_id: row.document_id, version: document.current_version });
  const baselineJson = row.source_baseline_json || (row.installed_hash === sha256(row.available_json) ? row.available_json : null);
  if (!baselineJson || sha256(baselineJson) !== row.installed_hash) fail('BUNDLED_BASELINE_UNAVAILABLE','이 자료에는 확인 가능한 이전 배포본이 없습니다. 현재 내용을 병합 기준으로 추정하지 않습니다.');
  if (sha256(row.available_json) !== row.available_hash) fail('BUNDLED_RELEASE_HASH_MISMATCH','배포 자료의 해시가 달라 병합을 중단했습니다.');
  const baseline = source(baselineJson), available = source(row.available_json);
  const object = getDb().prepare('SELECT object_path FROM document_versions WHERE tenant_id=? AND id=?').get(scope.tenantId,version.version_id)!;
  let buffer: Buffer;
  try { buffer = adapterRegistry.resolve('objectStore').read(String(object.object_path)); }
  catch { fail('BUNDLED_SOURCE_UNAVAILABLE','현재 원문의 원본 파일을 읽을 수 없습니다.'); }
  if (buffer.length > MAX_CHARS * 4) fail('BUNDLED_MERGE_TOO_LARGE','병합할 원문의 크기가 허용 범위를 넘었습니다.',413);
  if (sha256(buffer) !== version.content_hash) fail('BUNDLED_SOURCE_HASH_MISMATCH','보관된 원본 파일의 해시가 달라 병합을 중단했습니다.');
  let markdown: string;
  try { markdown = new TextDecoder('utf-8',{ fatal: true, ignoreBOM: true }).decode(buffer); }
  catch { fail('BUNDLED_MERGE_UNSUPPORTED','UTF-8 텍스트 원문만 병합할 수 있습니다.'); }
  const current = source(JSON.stringify({title:document.title,markdown}));
  const fields = { title: threeWayMerge(baseline.title,current.title,available.title,'title'), markdown: threeWayMerge(baseline.markdown,current.markdown,available.markdown,'markdown') };
  return { revision:context.view.revision, baseline_hash:row.installed_hash, available_hash:row.available_hash,
    algorithm:'bounded-line-merge@1', baseline, current, available, fields,
    conflicts:fields.title.conflicts+fields.markdown.conflicts, coarse:fields.title.coarse||fields.markdown.coarse,
    wiki_preserved:true, fact_verified:false };
}

export function parseMergeResolutions(value: unknown,fields:readonly string[]=['title','markdown']): Record<string,MergeResolution> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length > 1000) fail('INVALID_ARGUMENT','병합 충돌별 선택을 확인하세요.',400);
  const result: Record<string,MergeResolution> = Object.create(null);
  for (const [key,item] of Object.entries(value)) {
    if (!/^[a-z]+-[1-9]\d{0,5}$/u.test(key) || !fields.includes(key.split('-')[0]) || !item || typeof item !== 'object' || Array.isArray(item)
      || !['current','available','manual'].includes(item.choice) || Object.keys(item).some(field=>!['choice',...(item.choice==='manual'?['text']:[])].includes(field))
      || item.choice==='manual' && (typeof item.text!=='string' || item.text.length>MAX_CHARS)) fail('INVALID_ARGUMENT','현재 내용·배포 내용·직접 입력 중 충돌 해결 방법을 선택하세요.',400);
    result[key] = item.choice==='manual' ? {choice:'manual',text:item.text} : {choice:item.choice};
  }
  return result;
}

export function resolveBundledSourceMerge(plan: ReturnType<typeof previewBundledSourceMerge>, resolutions: Record<string,MergeResolution>) {
  const conflicts = new Set([...plan.fields.title.chunks,...plan.fields.markdown.chunks].filter(chunk=>chunk.kind==='conflict').map(chunk=>chunk.id));
  if (Object.keys(resolutions).some(key=>!conflicts.has(key))) fail('BUNDLED_RESOLUTION_INVALID','현재 비교에 없는 충돌을 선택했습니다. 최신 병합 내용을 확인하세요.',400);
  const title = resolveTextMerge(plan.fields.title,resolutions), markdown = resolveTextMerge(plan.fields.markdown,resolutions);
  if (title === undefined || markdown === undefined) fail('BUNDLED_MERGE_UNRESOLVED','겹친 수정 사항을 모두 선택한 뒤 병합하세요.');
  if (!title.trim() || title.length>500 || /[\r\n]/u.test(title) || !markdown.trim() || markdown.length>MAX_CHARS) fail('INVALID_ARGUMENT','병합된 제목은 1~500자의 한 줄, 원문은 1~100만 자여야 합니다.',400);
  return {title,markdown};
}

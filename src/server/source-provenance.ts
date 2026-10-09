import type { EffectiveScope, Principal } from '../shared/types.js';
import { appendAudit } from './audit.js';
import { getDb, transaction } from './db.js';
import { documentVisible } from './knowledge-visibility.js';
import { id, nowIso, sha256 } from './id.js';
import { readDocumentVersion } from './document-comparison.js';
import { invalidateSearchCache } from './search.js';
import { invalidateVerifiedSources } from './source-lineage.js';

type Row = Record<string, any>;
export class SourceProvenanceError extends Error {
  constructor(public readonly code: string, message: string, public readonly status = 400) { super(message); }
}
export interface ProvenanceInput {
  tenantId: string; documentId: string; versionId: string; principalId: string;
  actorKind: 'human' | 'agent' | 'connector' | 'system';
  contentOrigin?: 'unknown' | 'human' | 'ai_generated';
  originalUrl?: string; derivedFrom?: string[];
}
function sourceUrl(value: unknown): string | null {
  if (!value || typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return null;
    // Signed download links and session keys must not become permanent provenance.
    for (const key of [...url.searchParams.keys()]) if (/(?:token|secret|signature|credential|password|api.?key|^sig$)/iu.test(key)) url.searchParams.delete(key);
    url.hash = '';
    return url.href;
  } catch { return null; }
}
/** An ingest records provenance, never upgrades source trust on the caller's assertion. */
export function recordSourceProvenance(input: ProvenanceInput): void {
  const db = getDb();
  const version = db.prepare('SELECT content_hash FROM document_versions WHERE tenant_id = ? AND document_id = ? AND id = ?')
    .get(input.tenantId, input.documentId, input.versionId) as { content_hash: string } | undefined;
  if (!version) throw new SourceProvenanceError('SOURCE_VERSION_MISSING', '원문 버전을 찾을 수 없습니다.', 404);
  const now = nowIso();
  db.prepare(`INSERT OR IGNORE INTO source_provenance
    (version_id, tenant_id, document_id, original_hash, original_url, ingested_by, actor_kind, content_origin, derived_from_json,
     source_class, trust_level, origin_group, captured_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'unknown', 'unreviewed', ?, ?, ?)`)
    .run(input.versionId, input.tenantId, input.documentId, version.content_hash, sourceUrl(input.originalUrl),
      input.principalId, input.actorKind, input.contentOrigin || 'unknown', JSON.stringify(input.derivedFrom || []),
      `content:${version.content_hash}`, now, now);
}
export function provenanceRevision(row: Row): string { return sha256(JSON.stringify(row)); }
export function getSourceProvenance(scope: EffectiveScope, documentId: string, version?: number): Row | null {
  if (!documentVisible(scope, documentId)) throw new SourceProvenanceError('RESOURCE_NOT_FOUND', '원문을 찾을 수 없습니다.', 404);
  readDocumentVersion(scope, { document_id: documentId, ...(version === undefined ? {} : { version }) });
  const row = getDb().prepare(`SELECT p.* FROM source_provenance p JOIN document_versions v ON v.id = p.version_id AND v.tenant_id = p.tenant_id
    JOIN documents d ON d.id = v.document_id AND d.tenant_id = v.tenant_id
    WHERE p.tenant_id = ? AND p.document_id = ? AND v.version = COALESCE(?, d.current_version)`)
    .get(scope.tenantId, documentId, version ?? null) as Row | undefined;
  if (!row) return null;
  const reviews = getDb().prepare('SELECT id,reviewer_id,reason,created_at FROM source_reviews WHERE tenant_id=? AND version_id=? ORDER BY created_at DESC,id DESC LIMIT 20')
    .all(scope.tenantId, row.version_id);
  const imports = (getDb().prepare(`SELECT source_tenant_id,package_id,package_sha256,snapshot_json,imported_by,imported_at FROM source_imports
    WHERE tenant_id=? AND version_id=? ORDER BY imported_at DESC,package_sha256 LIMIT 20`).all(scope.tenantId, row.version_id) as Row[])
    .map(({snapshot_json, ...receipt}) => ({...receipt, snapshot: JSON.parse(snapshot_json)}));
  return { ...row, derived_from: JSON.parse(row.derived_from_json), revision: provenanceRevision(row), reviews, imports };
}
function date(value: unknown, name: string): string | null {
  if (value === null || value === '') return null;
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\d(?:T.*)?$/u.test(value) || !Number.isFinite(Date.parse(value))) {
    throw new SourceProvenanceError('INVALID_ARGUMENT', `${name} 날짜를 확인하세요.`);
  }
  const [year, month, day] = value.slice(0, 10).split('-').map(Number);
  if (month < 1 || month > 12 || day < 1 || day > new Date(Date.UTC(year, month, 0)).getUTCDate()) throw new SourceProvenanceError('INVALID_ARGUMENT', `${name} 날짜를 확인하세요.`);
  return new Date(value).toISOString();
}
export function reviewSourceProvenance(principal: Principal, scope: EffectiveScope, documentId: string, input: Row) {
  if (principal.agent || !principal.roles.some((role) => ['knowledge-curator', 'knowledge-admin', 'admin', 'platform-admin'].includes(role))) {
    throw new SourceProvenanceError('SOURCE_REVIEWER_REQUIRED', '출처 신뢰 설정은 지식 관리자가 검토해야 합니다.', 403);
  }
  const allowed = ['revision', 'reason', 'trust_level', 'source_class', 'content_origin', 'origin_group', 'original_url', 'published_at', 'valid_from', 'valid_to'];
  if (Object.keys(input).some((key) => !allowed.includes(key)) || typeof input.reason !== 'string' || input.reason.trim().length < 5 || input.reason.length > 2000) {
    throw new SourceProvenanceError('INVALID_ARGUMENT', '출처 판단 근거를 5~2,000자로 기록하세요.');
  }
  return transaction((db) => {
    const old = getSourceProvenance(scope, documentId);
    if (!old) throw new SourceProvenanceError('SOURCE_PROVENANCE_MISSING', '출처 기록이 없는 이전 자료입니다. 원문 버전을 다시 수집하세요.', 409);
    if (input.revision !== old.revision) throw new SourceProvenanceError('SOURCE_REVISION_CONFLICT', '출처 기록이 변경되었습니다. 다시 확인하세요.', 409);
    const trust = input.trust_level ?? old.trust_level;
    const sourceClass = input.source_class ?? old.source_class;
    const contentOrigin = input.content_origin ?? old.content_origin;
    if (!['unreviewed', 'verified', 'disputed'].includes(trust) || !['unknown', 'primary', 'secondary', 'personal_note'].includes(sourceClass)
      || !['unknown', 'human', 'ai_generated'].includes(contentOrigin)) throw new SourceProvenanceError('INVALID_ARGUMENT', '출처 분류를 확인하세요.');
    // Generated pages cannot become independent evidence by editing their metadata.
    if (old.content_origin === 'ai_generated' && contentOrigin !== 'ai_generated' || old.derived_from.length && contentOrigin !== 'ai_generated') {
      throw new SourceProvenanceError('DERIVED_SOURCE_IMMUTABLE', '생성된 자료의 근거 계보는 원문으로 변경할 수 없습니다.', 409);
    }
    const originGroup = input.origin_group ?? old.origin_group;
    if (typeof originGroup !== 'string' || !originGroup.trim() || originGroup.length > 300) throw new SourceProvenanceError('INVALID_ARGUMENT', '독립 출처 식별자를 확인하세요.');
    const originalUrl = input.original_url === undefined ? old.original_url : input.original_url;
    if (originalUrl) {
      try { const url = new URL(originalUrl); if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) throw new Error(); }
      catch { throw new SourceProvenanceError('INVALID_ARGUMENT', '원문 주소는 인증 정보가 없는 HTTP(S) 주소여야 합니다.'); }
    }
    const publishedAt = input.published_at === undefined ? old.published_at : date(input.published_at, '발행');
    const validFrom = input.valid_from === undefined ? old.valid_from : date(input.valid_from, '유효 시작');
    const validTo = input.valid_to === undefined ? old.valid_to : date(input.valid_to, '유효 종료');
    if (validFrom && validTo && validFrom >= validTo) throw new SourceProvenanceError('INVALID_ARGUMENT', '유효 종료는 시작 이후여야 합니다.');
    if (publishedAt && publishedAt > nowIso()) throw new SourceProvenanceError('INVALID_ARGUMENT', '미래 발행일은 검증할 수 없습니다.');
    const now = nowIso();
    db.prepare(`UPDATE source_provenance SET trust_level = ?, source_class = ?, content_origin = ?, origin_group = ?, original_url = ?,
      published_at = ?, valid_from = ?, valid_to = ?, reviewed_by = ?, reviewed_at = ?, updated_at = ? WHERE tenant_id = ? AND version_id = ?`)
      .run(trust, sourceClass, contentOrigin, originGroup.trim(), sourceUrl(originalUrl), publishedAt, validFrom, validTo, principal.principalId, now, now, scope.tenantId, old.version_id);
    const updated = getSourceProvenance(scope, documentId)!;
    invalidateVerifiedSources(scope.tenantId, documentId, 'SOURCE_TRUST_CHANGED');
    db.prepare(`INSERT INTO source_reviews (id,tenant_id,version_id,reviewer_id,before_json,after_json,reason,created_at) VALUES (?,?,?,?,?,?,?,?)`)
      .run(id('srcrev'), scope.tenantId, old.version_id, principal.principalId, JSON.stringify(old), JSON.stringify(updated), input.reason.trim(), now);
    appendAudit({ tenantId: scope.tenantId, principalId: principal.principalId, action: 'source.review', resourceType: 'document_version',
      resourceId: old.version_id, correlationId: id('trc'), details: { trust_level: trust, source_class: sourceClass, revision: updated.revision, reason: input.reason.trim() } });
    db.prepare(`UPDATE materialized_pages SET stale = 1, updated_at = ? WHERE tenant_id = ? AND generator_version = 'verified-change@1.0.0'
      AND EXISTS (SELECT 1 FROM json_each(materialized_pages.evidence_ids_json) j JOIN evidence e ON e.id = j.value AND e.tenant_id = materialized_pages.tenant_id
      JOIN fragments f ON f.id = e.fragment_id AND f.tenant_id = e.tenant_id WHERE f.version_id = ?)`)
      .run(now, scope.tenantId, old.version_id);
    invalidateSearchCache();
    return updated;
  });
}

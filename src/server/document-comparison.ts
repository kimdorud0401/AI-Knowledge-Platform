import { getDb } from './db.js';
import { documentVisible } from './knowledge-visibility.js';
import { AuthorizationService } from './authz.js';
import { verifiedSourceVersionReadable } from './source-lineage.js';
import type { EffectiveScope } from '../shared/types.js';

export class DocumentComparisonError extends Error {
  constructor(readonly code: string, message: string, readonly status = 400) { super(message); }
}
export interface DocumentVersionReference { document_id: string; version?: number }

export function readDocumentVersion(scope: EffectiveScope, input: unknown) {
  const ref = input as DocumentVersionReference | null;
  if (!ref || typeof ref !== 'object' || Array.isArray(ref) || typeof ref.document_id !== 'string' || !ref.document_id.trim()
    || Object.keys(ref).some((key) => !['document_id', 'version'].includes(key))
    || ref.version !== undefined && (!Number.isSafeInteger(ref.version) || ref.version < 1)) {
    throw new DocumentComparisonError('INVALID_ARGUMENT', '문서 참조에는 document_id와 선택적인 양의 정수 version을 지정하세요.');
  }
  const unavailable = () => new DocumentComparisonError('RESOURCE_NOT_FOUND', '지정한 문서 버전을 현재 접근 범위에서 찾을 수 없습니다.', 404);
  if (!documentVisible(scope, ref.document_id)) throw unavailable();
  const row = getDb().prepare(`SELECT d.id AS document_id,d.title,d.collection_id,d.project_id,d.security_label,
      v.id AS version_id,v.version,v.content_hash,v.normalized_content,v.created_at
    FROM documents d JOIN document_versions v ON v.tenant_id=d.tenant_id AND v.document_id=d.id
    WHERE d.tenant_id=? AND d.id=? AND v.version=COALESCE(?,d.current_version)`)
    .get(scope.tenantId, ref.document_id, ref.version ?? null) as {
      document_id: string; title: string; collection_id: string; project_id: string | null; security_label: string;
      version_id: string; version: number; content_hash: string; normalized_content: string; created_at: string;
    } | undefined;
  if (!row || !verifiedSourceVersionReadable(scope, row.version_id, 0, true)) throw unavailable();
  const fragments = getDb().prepare('SELECT security_label FROM fragments WHERE tenant_id=? AND version_id=?').all(scope.tenantId, row.version_id);
  if (fragments.some((fragment) => !AuthorizationService.canRead(scope, { tenantId: scope.tenantId,
    collectionId: row.collection_id, projectId: row.project_id, securityLabel: String(fragment.security_label) }))) throw unavailable();
  return { ...row, resource_uri: `pkp://document/${row.document_id}/version/${row.version}` };
}

/** Deterministic line comparison of the requested sources; never retrieves unrelated documents. */
export function compareDocumentVersions(scope: EffectiveScope, left: unknown, right: unknown) {
  const before = readDocumentVersion(scope, left);
  const after = readDocumentVersion(scope, right);
  const a = before.normalized_content.split(/\r?\n/u), b = after.normalized_content.split(/\r?\n/u);
  let prefix = 0, suffix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;
  while (suffix < a.length - prefix && suffix < b.length - prefix && a[a.length - suffix - 1] === b[b.length - suffix - 1]) suffix++;
  const removed = a.slice(prefix, a.length - suffix), added = b.slice(prefix, b.length - suffix);
  return {
    left: before, right: after,
    identical: before.normalized_content === after.normalized_content,
    diff: { algorithm: 'common-prefix-suffix@1', start_line: prefix + 1, removed, added,
      unchanged_prefix_lines: prefix, unchanged_suffix_lines: suffix },
    // Version hashes and immutable IDs remain usable even if the current document changes later.
    sources: [before, after].map(({ document_id, version_id, version, content_hash, resource_uri }) =>
      ({ document_id, version_id, version, content_hash, resource_uri })),
  };
}

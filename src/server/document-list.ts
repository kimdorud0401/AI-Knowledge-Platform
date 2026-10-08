import { getDb } from './db.js';
import { AuthorizationService } from './authz.js';
import { sha256 } from './id.js';
import { KnowledgeSelectionError, resolveKnowledgeSelection } from './knowledge-selection.js';
import type { EffectiveScope } from '../shared/types.js';

export function listDocumentPage(scope: EffectiveScope, options: { collectionId?: string; query?: string; status?: string; limit?: number; cursor?: string } = {}) {
  const limit = options.limit ?? 50;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw new KnowledgeSelectionError('INVALID_ARGUMENT', 'limit must be an integer between 1 and 200.');
  if (options.status && !scope.pushdown.statuses.includes(options.status)) throw new KnowledgeSelectionError('INVALID_ARGUMENT', 'Unsupported document status.');
  if (options.collectionId) resolveKnowledgeSelection(scope, { collection_id: options.collectionId });
  const acl = AuthorizationService.documentPushdown(scope, 'd');
  const clauses = [acl.clause], params = acl.params as Array<string | number | null>;
  if (options.collectionId) { clauses.push('d.collection_id=?'); params.push(options.collectionId); }
  if (options.status) { clauses.push('d.status=?'); params.push(options.status); }
  if (options.query?.trim()) { clauses.push('instr(lower(d.title),lower(?))>0'); params.push(options.query.trim()); }
  const fingerprint = sha256(JSON.stringify([scope.aclFingerprint, options.collectionId || '', options.query?.trim() || '', options.status || '']));
  const total = Number(getDb().prepare(`SELECT count(*) AS n FROM documents d WHERE ${clauses.join(' AND ')}`).get(...params)?.n || 0);
  if (options.cursor) {
    try {
      if (options.cursor.length > 1024) throw new Error();
      const cursor = JSON.parse(Buffer.from(options.cursor, 'base64url').toString('utf8'));
      if (cursor.fingerprint !== fingerprint || typeof cursor.at !== 'string' || typeof cursor.id !== 'string') throw new Error();
      clauses.push('(d.updated_at < ? OR (d.updated_at = ? AND d.id < ?))'); params.push(cursor.at, cursor.at, cursor.id);
    } catch { throw new KnowledgeSelectionError('CURSOR_INVALID', '목록 범위가 바뀌었거나 커서가 올바르지 않습니다. 첫 페이지부터 조회하세요.'); }
  }
  const rows = getDb().prepare(`SELECT d.* FROM documents d WHERE ${clauses.join(' AND ')} ORDER BY d.updated_at DESC,d.id DESC LIMIT ?`)
    .all(...params, limit + 1);
  const truncated = rows.length > limit;
  const documents = rows.slice(0, limit).map((row) => ({ ...row, document_id: row.id, version: row.current_version, resource_uri: `pkp://document/${row.id}` }));
  const last = rows[Math.min(rows.length, limit) - 1];
  const cursor = truncated && last ? Buffer.from(JSON.stringify({ fingerprint, at: last.updated_at, id: last.id })).toString('base64url') : null;
  return { total, documents, cursor, truncated, limit };
}

import type { Express } from 'express';
import type { DocumentPackEntry, DocumentPackManifest } from '../shared/document-packs.js';
import { documentPackExample, documentPackPrompt } from '../shared/document-packs.js';
import type { EffectiveScope, Principal, SecurityLabel } from '../shared/types.js';
import { resolveTenantAdapter, tenantAdapterName } from './adapters.js';
import { appendAudit } from './audit.js';
import { AuthorizationService } from './authz.js';
import { config } from './config.js';
import { getDb, transaction } from './db.js';
import { context } from './http/context.js';
import { id, nowIso, sha256, stableId } from './id.js';
import { ingestDocument } from './ingest.js';
import { documentVisible, evidenceVisible, materializedPageVisible } from './knowledge-visibility.js';
import { acquireJobLane, quotaService, resolveActiveModelId } from './quota.js';
import { assertModelCredentialsUsable } from './security-ops.js';
import { invalidateSearchCache } from './search.js';
import { AUTOMATIC_KNOWLEDGE_OWNER, syncKnowledgePacksForEvidence } from './automatic-knowledge.js';

type Row = Record<string, any>;
type PackItem = DocumentPackEntry & { status: 'pending' | 'running' | 'completed' | 'failed';
  error?: string; page_id?: string; document_id?: string; evidence_ids?: string[]; engine?: string };
const labels: SecurityLabel[] = ['public', 'internal', 'confidential', 'restricted'];
const baselinePackOwners = ['system:world-classics', 'system:world-history', AUTOMATIC_KNOWLEDGE_OWNER] as const;
const jobs = new Map<string, Promise<void>>();
class PackError extends Error {
  constructor(message: string, public status = 422) { super(message); }
}
function manager(principal: Principal): boolean {
  return principal.roles.some((role) => ['knowledge-curator', 'knowledge-admin', 'admin', 'platform-admin'].includes(role));
}
function string(value: unknown, max: number, label: string): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new PackError(`${label}: 1~${max.toLocaleString()}자의 문자열을 입력하세요.`);
  return value.trim();
}
export function validateDocumentPack(value: unknown): DocumentPackManifest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new PackError('문서 팩 JSON 객체가 필요합니다.');
  const input = value as Row;
  if (input.format !== 'document-pack@1' || !['import', 'generate'].includes(input.mode)) throw new PackError('format은 document-pack@1, mode는 import 또는 generate여야 합니다.');
  const limit = input.mode === 'generate' ? 20 : 100;
  if (!Array.isArray(input.documents) || !input.documents.length || input.documents.length > limit) throw new PackError(`문서는 1~${limit}개를 지정하세요.`);
  if (!labels.includes(input.security_label)) throw new PackError('보안 등급을 선택하세요.');
  const keys = new Set<string>();
  const documents = input.documents.map((entry: unknown): DocumentPackEntry => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new PackError('각 문서는 JSON 객체여야 합니다.');
    const doc = entry as Row;
    const key = string(doc.key, 80, '문서 key');
    if (!/^[A-Za-z0-9_-]+$/.test(key) || keys.has(key)) throw new PackError(`문서 key가 중복되었거나 형식이 잘못되었습니다: ${key}`);
    keys.add(key);
    const title = string(doc.title, 300, `${key} 제목`);
    if (input.mode === 'generate' && doc.markdown !== undefined) throw new PackError('generate 모드에는 본문 대신 목차의 제목만 지정하세요.');
    return { key, title, ...(input.mode === 'import' ? { markdown: string(doc.markdown, 100_000, `${key} 본문`) } : {}) };
  });
  const manifest: DocumentPackManifest = {
    format: 'document-pack@1', name: string(input.name, 200, '팩 이름'), mode: input.mode,
    collection_id: string(input.collection_id, 100, '컬렉션'),
    category_id: input.category_id == null || input.category_id === '' ? null : string(input.category_id, 100, '카테고리'),
    security_label: input.security_label,
    ...(input.mode === 'generate' ? { topic: string(input.topic, 4000, '생성 주제') } : {}), documents,
  };
  if (Buffer.byteLength(JSON.stringify(manifest)) > 8_000_000) throw new PackError('팩 전체는 UTF-8 기준 8MB 이내여야 합니다.', 413);
  return manifest;
}
function assertDestination(scope: EffectiveScope, manifest: DocumentPackManifest): void {
  const collection = getDb().prepare('SELECT 1 FROM collections WHERE tenant_id = ? AND id = ?').get(scope.tenantId, manifest.collection_id);
  if (!collection || !AuthorizationService.canRead(scope, { tenantId: scope.tenantId, collectionId: manifest.collection_id, securityLabel: manifest.security_label })) {
    throw new PackError('이 컬렉션 또는 보안 등급으로 문서를 등록할 권한이 없습니다.', 403);
  }
  if (manifest.category_id && !getDb().prepare('SELECT 1 FROM wiki_categories WHERE tenant_id = ? AND id = ?').get(scope.tenantId, manifest.category_id)) throw new PackError('선택한 Wiki 카테고리가 없습니다.');
}
// A background operation must not keep a disabled account's old privileges.
function liveScope(original: Principal): EffectiveScope {
  let principal = original;
  if (config.authMode === 'local') {
    const row = getDb().prepare(`SELECT id, tenant_id, display_name, roles_json, collection_ids_json, project_ids_json, clearance, status
      FROM local_users WHERE tenant_id = ? AND id = ?`).get(original.tenantId, original.principalId) as Row | undefined;
    if (!row || row.status !== 'active') throw new PackError('계정이 비활성화되어 작업을 중단했습니다.', 403);
    const roles = JSON.parse(row.roles_json) as string[];
    principal = { ...original, roles, clearance: row.clearance,
      collectionIds: roles.includes('admin') ? ['*'] : JSON.parse(row.collection_ids_json),
      projectIds: roles.includes('admin') ? ['*'] : JSON.parse(row.project_ids_json) };
  }
  if (!manager(principal)) throw new PackError('지식 관리 권한이 없어 작업을 중단했습니다.', 403);
  return AuthorizationService.resolveScope(principal);
}
function readPack(scope: EffectiveScope, packId: string): Row {
  const row = getDb().prepare('SELECT * FROM document_packs WHERE tenant_id = ? AND id = ? AND (created_by = ? OR created_by IN (?, ?, ?))')
    .get(scope.tenantId, packId, scope.principalId, ...baselinePackOwners) as Row | undefined;
  if (!row || !AuthorizationService.canRead(scope, { tenantId: scope.tenantId, collectionId: row.collection_id, securityLabel: row.security_label })) throw new PackError('문서 팩을 찾을 수 없습니다.', 404);
  if (JSON.parse(row.manifest_json).automatic && serialize(scope, row).total === 0) throw new PackError('문서 팩을 찾을 수 없습니다.', 404);
  return row;
}
function serialize(scope: EffectiveScope, row: Row): Row {
  const manifest = JSON.parse(row.manifest_json);
  const visibleItems = (JSON.parse(row.items_json) as PackItem[]).filter((item) => !manifest.automatic
    || Boolean(item.document_id && documentVisible(scope, item.document_id)));
  const items = visibleItems.map((item) => {
    if (item.evidence_ids?.some((eid) => !evidenceVisible(scope, eid)) || item.document_id && !documentVisible(scope, item.document_id)) {
      return { key: item.key, title: item.title, status: item.status, unavailable: true };
    }
    const { markdown: _markdown, ...result } = item;
    if (manifest.automatic && result.page_id) {
      const page = getDb().prepare('SELECT * FROM materialized_pages WHERE tenant_id = ? AND id = ?')
        .get(scope.tenantId, result.page_id) as Row | undefined;
      // Curators can open drafts, but the linked page and all its sources
      // still need their own authorization check.
      if (!page || !['draft', 'rework', 'pending_approval', 'published', 'approved', 'validated'].includes(page.status)
        || !materializedPageVisible(scope, { ...page, status: undefined })) delete result.page_id;
    }
    return result;
  });
  const name = manifest.automatic ? String(row.name).replace(/\(\d+(편|개 주제)\)/u, `(${items.length}$1)`) : row.name;
  return { id: row.id, name, status: row.status, collection_id: row.collection_id, created_at: row.created_at,
    updated_at: row.updated_at, mode: manifest.mode, automatic: Boolean(manifest.automatic), items,
    total: items.length, completed: items.filter((item) => item.status === 'completed').length,
    failed: items.filter((item) => item.status === 'failed').length };
}
export function createDocumentPack(principal: Principal, input: unknown, correlationId: string): Row {
  const scope = liveScope(principal); const manifest = validateDocumentPack(input); assertDestination(scope, manifest);
  const manifestJson = JSON.stringify(manifest);
  const packId = stableId('dpack', `${scope.tenantId}:${scope.principalId}:${sha256(manifestJson)}`);
  const existing = getDb().prepare('SELECT * FROM document_packs WHERE id = ?').get(packId) as Row | undefined;
  if (existing) return serialize(scope, existing);
  quotaService.enforceStorage(scope.tenantId, Buffer.byteLength(manifestJson) * 2);
  const timestamp = nowIso();
  transaction((db) => {
    db.prepare(`INSERT INTO document_packs (id, tenant_id, created_by, collection_id, security_label, name, status, manifest_json, items_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?)`)
      .run(packId, scope.tenantId, scope.principalId, manifest.collection_id, manifest.security_label, manifest.name, manifestJson,
        JSON.stringify(manifest.documents.map((doc) => ({ ...doc, status: 'pending' }))), timestamp, timestamp);
    appendAudit({ tenantId: scope.tenantId, principalId: scope.principalId, action: 'document_pack.create', resourceType: 'document_pack', resourceId: packId, correlationId,
      details: { mode: manifest.mode, total: manifest.documents.length, collectionId: manifest.collection_id } });
  });
  return serialize(scope, readPack(scope, packId));
}
function storeItems(packId: string, items: PackItem[], status?: string): void {
  getDb().prepare(`UPDATE document_packs SET items_json = ?, status = COALESCE(?, status), updated_at = ? WHERE id = ?`)
    .run(JSON.stringify(items), status || null, nowIso(), packId);
}
function savePage(scope: EffectiveScope, manifest: DocumentPackManifest, item: PackItem, sections: string[], evidenceIds: string[], packId: string): string {
  if (!sections.length || sections.length > 100 || sections.some((section) => !section.trim() || section.length > 20000)
    || !evidenceIds.length || evidenceIds.length > 100 || evidenceIds.some((eid) => !evidenceVisible(scope, eid))) throw new PackError('접근 가능한 원문 근거와 유효한 본문이 필요합니다.');
  const evidenceLabels = evidenceIds.map((eid) => (getDb().prepare('SELECT security_label FROM evidence WHERE tenant_id = ? AND id = ?').get(scope.tenantId, eid) as Row).security_label);
  const security = labels[Math.max(labels.indexOf(manifest.security_label), ...evidenceLabels.map((label) => labels.indexOf(label)))];
  const pageId = stableId('page', item.document_id
    ? `${scope.tenantId}:document-pack-import:${item.document_id}:${manifest.category_id || ''}` : `${packId}:${item.key}`);
  if (getDb().prepare('SELECT 1 FROM materialized_pages WHERE tenant_id = ? AND id = ?').get(scope.tenantId, pageId)) return pageId;
  const timestamp = nowIso(); const body = JSON.stringify({ sections }); const summary = sections[0].slice(0, 10000);
  getDb().prepare(`INSERT INTO materialized_pages (id, tenant_id, page_type, slug, title, summary, body_json, evidence_ids_json,
    generator_version, source_snapshot, stale, status, security_label, category_id, created_at, updated_at)
    VALUES (?, ?, 'wiki', ?, ?, ?, ?, ?, ?, ?, 0, 'draft', ?, ?, ?, ?)`)
    .run(pageId, scope.tenantId, pageId, item.title, summary, body, JSON.stringify(evidenceIds), `document-pack-${manifest.mode}@1`,
      sha256(JSON.stringify({ body, evidenceIds })), security, manifest.category_id || null, timestamp, timestamp);
  const snapshot = getDb().prepare('SELECT * FROM materialized_pages WHERE tenant_id = ? AND id = ?').get(scope.tenantId, pageId);
  getDb().prepare('INSERT INTO page_revisions VALUES (?, ?, ?, ?, ?, ?)').run(id('rev'), scope.tenantId, pageId, JSON.stringify(snapshot), scope.principalId, timestamp);
  return pageId;
}
async function executePack(principal: Principal, packId: string, correlationId: string): Promise<void> {
  const release = await acquireJobLane('batch');
  const row = getDb().prepare('SELECT * FROM document_packs WHERE id = ?').get(packId) as Row;
  const manifest = JSON.parse(row.manifest_json) as DocumentPackManifest;
  const items = JSON.parse(row.items_json) as PackItem[];
  try {
    for (const item of items) {
      if (item.status === 'completed') continue;
      if ((getDb().prepare('SELECT status FROM document_packs WHERE id = ?').get(packId) as Row)?.status !== 'running') break;
      item.status = 'running'; delete item.error; storeItems(packId, items);
      let reservation: string | undefined;
      try {
        let scope = liveScope(principal); assertDestination(scope, manifest);
        // Query only this collection and never use evidence above the requested label.
        scope = { ...scope, pushdown: { ...scope.pushdown, collectionIds: [manifest.collection_id], securityLabelMax: manifest.security_label } };
        let sections: string[]; let evidenceIds: string[];
        if (manifest.mode === 'generate') {
          const modelIds = [resolveActiveModelId(scope.tenantId, 'llm'), resolveActiveModelId(scope.tenantId, 'embedding')];
          assertModelCredentialsUsable(scope.tenantId, modelIds);
          modelIds.forEach((modelId) => quotaService.enforceBudgets({ tenantId: scope.tenantId, modelId }));
          quotaService.checkAndIncrement({ tenantId: scope.tenantId, principalId: scope.principalId, tool: 'wiki.generate_draft', modelIds });
          const query = `${manifest.topic}\n${item.title}`;
          item.engine = tenantAdapterName(scope.tenantId, 'model');
          const answer = await resolveTenantAdapter('model', scope).answer(query, scope, { collectionId: manifest.collection_id });
          const payload = JSON.stringify(answer);
          modelIds.forEach((modelId, index) => quotaService.recordUsage({ tenantId: scope.tenantId, principalId: scope.principalId,
            tool: 'wiki.generate_draft', operationType: index ? 'embedding' : 'model', modelId, calls: 1,
            characters: query.length + payload.length, tokens: Math.ceil((query.length + payload.length) / 4), bytes: Buffer.byteLength(payload) }));
          if (answer.answerStatus !== 'supported' || !answer.sentences.length) throw new PackError('원문 근거가 부족합니다. 관련 문서를 먼저 업로드하거나 주제를 좁힌 뒤 재시도하세요.');
          const allowed = new Set(answer.evidence.map((e) => e.evidenceId));
          if (answer.sentences.some((sentence) => !sentence.evidenceIds.length || sentence.evidenceIds.some((eid) => !allowed.has(eid)))) throw new PackError('생성 문장과 원문 인용이 일치하지 않습니다.');
          sections = answer.sentences.map((sentence) => sentence.text);
          evidenceIds = [...new Set(answer.sentences.flatMap((sentence) => sentence.evidenceIds))];
          reservation = quotaService.reserveStorage(scope.tenantId, Buffer.byteLength(payload));
        } else {
          const buffer = Buffer.from(item.markdown!, 'utf8');
          reservation = quotaService.reserveStorage(scope.tenantId, buffer.length * 2);
          const document = await ingestDocument({ tenantId: scope.tenantId, principalId: scope.principalId, accessScope: scope,
            title: item.title, filename: `${item.key}.md`, mimeType: 'text/markdown', buffer, collectionId: manifest.collection_id,
            securityLabel: manifest.security_label, author: principal.displayName, bulk: true, batchLeaseHeld: true });
          item.document_id = document.documentId;
          // Keep the original Markdown, split at Unicode characters rather than surrogate halves.
          sections = []; let part = '';
          for (const char of item.markdown!) { if (part.length + char.length > 20000) { sections.push(part); part = ''; } part += char; }
          if (part) sections.push(part);
          evidenceIds = (getDb().prepare(`SELECT e.id FROM evidence e JOIN fragments f ON f.id = e.fragment_id AND f.tenant_id = e.tenant_id
            WHERE e.tenant_id = ? AND e.document_id = ? AND f.version_id = ? ORDER BY f.ordinal, e.id LIMIT 100`)
            .all(scope.tenantId, document.documentId, document.versionId) as { id: string }[]).map((e) => e.id);
        }
        scope = liveScope(principal); assertDestination(scope, manifest);
        // Revalidate source scope after model I/O; never promote generated text to source evidence.
        if (evidenceIds.some((eid) => {
          const source = getDb().prepare(`SELECT d.collection_id, d.security_label FROM evidence e JOIN documents d ON d.id = e.document_id AND d.tenant_id = e.tenant_id
            WHERE e.tenant_id = ? AND e.id = ?`).get(scope.tenantId, eid) as Row | undefined;
          return !source || source.collection_id !== manifest.collection_id || labels.indexOf(source.security_label) > labels.indexOf(manifest.security_label) || !evidenceVisible(scope, eid);
        })) throw new PackError('원문 접근 권한이나 보안 등급이 변경되어 저장하지 않았습니다.');
        transaction(() => {
          item.page_id = savePage(scope, manifest, item, sections, evidenceIds, packId);
          item.evidence_ids = evidenceIds; item.status = 'completed'; storeItems(packId, items);
          syncKnowledgePacksForEvidence(scope.tenantId, evidenceIds);
          appendAudit({ tenantId: scope.tenantId, principalId: scope.principalId, action: 'document_pack.item_complete', resourceType: 'page', resourceId: item.page_id, correlationId,
            details: { packId, key: item.key, documentId: item.document_id || null, mode: manifest.mode } });
        });
        invalidateSearchCache();
      } catch (error) {
        item.status = 'failed'; item.error = error instanceof Error ? error.message.slice(0, 500) : '문서 처리에 실패했습니다.';
        storeItems(packId, items);
      } finally { if (reservation) quotaService.releaseStorageReservation(principal.tenantId, reservation); }
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    const stopped = (getDb().prepare('SELECT status FROM document_packs WHERE id = ?').get(packId) as Row).status === 'paused';
    const status = stopped ? 'paused' : items.every((item) => item.status === 'completed') ? 'completed' : items.some((item) => item.status === 'completed') ? 'partial' : 'failed';
    storeItems(packId, items, status);
  } finally { release(); }
}
export function startDocumentPack(principal: Principal, packId: string, correlationId: string): Row {
  const scope = liveScope(principal); const row = readPack(scope, packId);
  if (JSON.parse(row.manifest_json).automatic) return serialize(scope, row);
  assertDestination(scope, JSON.parse(row.manifest_json));
  if (row.status === 'completed' || jobs.has(packId) || row.status === 'running') return serialize(scope, row);
  getDb().prepare("UPDATE document_packs SET status = 'running', updated_at = ? WHERE id = ?").run(nowIso(), packId);
  const work = executePack(principal, packId, correlationId).catch((error: unknown) => {
    const stored = getDb().prepare('SELECT items_json FROM document_packs WHERE id = ?').get(packId) as Row;
    const items = (JSON.parse(stored.items_json) as PackItem[]).map((item) => item.status === 'completed' ? item
      : { ...item, status: 'failed' as const, error: error instanceof Error ? error.message.slice(0, 500) : '작업을 시작하지 못했습니다.' });
    storeItems(packId, items, items.some((item) => item.status === 'completed') ? 'partial' : 'failed');
  }).finally(() => { jobs.delete(packId); });
  jobs.set(packId, work);
  return serialize(scope, readPack(scope, packId));
}
/** Tests and shutdown tooling may await the same job; API clients poll the persisted state. */
export async function waitForDocumentPack(packId: string): Promise<void> { await jobs.get(packId); }
export function recoverDocumentPackJobs(): void {
  const rows = getDb().prepare("SELECT id, items_json FROM document_packs WHERE status IN ('running', 'paused')").all() as Row[];
  for (const row of rows) {
    const items = (JSON.parse(row.items_json) as PackItem[]).map((item) => item.status === 'running'
      ? { ...item, status: 'failed' as const, error: '서버 재시작으로 중단되었습니다. 완료된 항목을 제외하고 재시도하세요.' } : item);
    storeItems(row.id, items, 'paused');
  }
}
export function registerDocumentPackRoutes(app: Express): void {
  app.use('/api/v1/document-packs', (_req, res, next) => {
    if (!manager(context(res).principal)) { res.status(403).json({ detail: '지식 검수자 또는 관리자 권한이 필요합니다.' }); return; }
    next();
  });
  app.get('/api/v1/document-packs', (_req, res) => {
    const { scope } = context(res);
    const rows = getDb().prepare(`SELECT * FROM document_packs WHERE tenant_id = ? AND (created_by = ? OR created_by IN (?, ?, ?))
      ORDER BY updated_at DESC LIMIT 100`).all(scope.tenantId, scope.principalId, ...baselinePackOwners) as Row[];
    res.json({ engine: tenantAdapterName(scope.tenantId, 'model'), packs: rows.filter((row) => AuthorizationService.canRead(scope,
      { tenantId: scope.tenantId, collectionId: row.collection_id, securityLabel: row.security_label }))
      .map((row) => serialize(scope, row)).filter((pack) => !pack.automatic || pack.total > 0) });
  });
  app.get('/api/v1/document-packs/template', (_req, res) => res.json({ example: documentPackExample, prompt: documentPackPrompt }));
  app.post('/api/v1/document-packs/preview', (req, res, next) => {
    try { const manifest = validateDocumentPack(req.body); assertDestination(context(res).scope, manifest);
      res.json({ manifest, total: manifest.documents.length, characters: manifest.documents.reduce((sum, doc) => sum + (doc.markdown?.length || 0), 0) });
    } catch (error) { next(error); }
  });
  app.post('/api/v1/document-packs', (req, res, next) => {
    try { const { principal, correlationId } = context(res); res.status(201).json(createDocumentPack(principal, req.body, correlationId)); }
    catch (error) { next(error); }
  });
  app.get('/api/v1/document-packs/:id', (req, res, next) => {
    try { res.json(serialize(context(res).scope, readPack(context(res).scope, String(req.params.id)))); } catch (error) { next(error); }
  });
  app.post('/api/v1/document-packs/:id/start', (req, res, next) => {
    try { const { principal, correlationId } = context(res); res.status(202).json(startDocumentPack(principal, String(req.params.id), correlationId)); }
    catch (error) { next(error); }
  });
  app.post('/api/v1/document-packs/:id/pause', (req, res, next) => {
    try { const { scope } = context(res); const row = readPack(scope, String(req.params.id));
      getDb().prepare("UPDATE document_packs SET status = 'paused', updated_at = ? WHERE id = ? AND status = 'running'").run(nowIso(), row.id);
      res.json(serialize(scope, readPack(scope, row.id)));
    } catch (error) { next(error); }
  });
  app.use('/api/v1/document-packs', (error: unknown, _req: unknown, res: any, next: (error: unknown) => void) => {
    if (error instanceof PackError) { res.status(error.status).json({ code: 'DOCUMENT_PACK_INVALID', detail: error.message }); return; }
    next(error);
  });
}

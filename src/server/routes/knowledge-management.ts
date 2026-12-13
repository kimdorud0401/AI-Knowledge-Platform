import type { Express, Request, RequestHandler } from 'express';
import path from 'node:path';
import { PathLimitError } from '../graph.js';
import { context } from '../http/context.js';
import { getDb, transaction } from '../db.js';
import { id, nowIso, sha256 } from '../id.js';
import { AuthorizationService } from '../authz.js';
import { authenticate, AuthenticationError } from '../authn.js';
import { evidenceVisible, evidenceReadableForReview, entityReadableForReview, entityVisible } from '../knowledge-visibility.js';
import { structuredSnapshotReadable, structuredState } from '../structured-knowledge.js';
import { adapterRegistry, resolveTenantAdapter } from '../adapters.js';
import { createApproval } from '../approvals.js';
import { activeOntologyPackForCollection, assertOntologyRelation, getEffectiveOntology, getOntologyPack, relationName } from '../ontology.js';
import { GraphifyError, graphifyInput, knowledgePackGraphifyInput, renderOntologyGraph } from '../ontology-graphify.js';
import { buildKnowledgePackGraph } from '../knowledge-pack-graph.js';
import { appendAudit } from '../audit.js';
import { quotaService, resolveActiveModelId } from '../quota.js';
import { assertModelCredentialsUsable } from '../security-ops.js';
import { invalidateSearchCache } from '../search.js';
import { ingestDocument } from '../ingest.js';
import { syncKnowledgePacksForEvidence } from '../automatic-knowledge.js';
import type { EffectiveScope, Principal } from '../../shared/types.js';

type Row = Record<string, any>;
const ranks: Record<string, number> = { public: 0, internal: 1, confidential: 2, restricted: 3 };
const wikiImportExtensions = new Set([
  '.pdf', '.doc', '.docx', '.pptx', '.xlsx', '.html', '.htm', '.md', '.markdown', '.txt', '.eml', '.json', '.csv',
]);

function readableOntologyPack(scope: EffectiveScope, principal: Principal, packageId: string) {
  const pack = getOntologyPack(scope.tenantId, packageId);
  const curator = principal.roles.some(role => ['knowledge-curator', 'knowledge-admin', 'admin', 'platform-admin'].includes(role));
  if (!pack || (!curator && pack.status !== 'active')
    || (pack.collection_id && !AuthorizationService.canRead(scope, { tenantId: scope.tenantId, collectionId: String(pack.collection_id), securityLabel: scope.pushdown.securityLabelMax }))) return undefined;
  return pack;
}

async function refreshGraphAccess(req: Request, original: EffectiveScope) {
  const principal = await authenticate(req), scope = AuthorizationService.resolveScope(principal);
  if (scope.tenantId !== original.tenantId || scope.principalId !== original.principalId || scope.aclFingerprint !== original.aclFingerprint)
    throw new AuthenticationError('GRAPH_ACCESS_CHANGED', '그리는 동안 접근 권한이 변경됐습니다. 다시 로그인해 확인하세요.');
  return { principal, scope };
}

function splitWikiSections(content: string): string[] {
  const sections: string[] = [];
  let sectionParts: string[] = [];
  let sectionLength = 0;
  for (const character of content) {
    if (sectionLength + character.length > 20000) {
      sections.push(sectionParts.join(''));
      sectionParts = [];
      sectionLength = 0;
    }
    sectionParts.push(character);
    sectionLength += character.length;
  }
  if (sectionParts.length) sections.push(sectionParts.join(''));
  return sections;
}

function filenameTitle(filename: string): string {
  const portableName = filename.replaceAll('\\', '/').split('/').at(-1) || filename;
  return path.basename(portableName, path.extname(portableName)).slice(0, 300).trim() || 'Untitled Wiki';
}

function wikiSummary(content: string, title: string): string {
  const summaryText = content.split(/\r?\n\s*\r?\n/u).map((part) => part.trim())
    .find((part) => part && !/^#{1,6}\s/u.test(part)) || title;
  return summaryText.replace(/^\s*>\s?/gmu, '').slice(0, 10000);
}

function visible(scope: EffectiveScope, row: Row, review=false): boolean {
  return AuthorizationService.canRead(scope, { tenantId: row.tenant_id, securityLabel: row.security_label })
    && (JSON.parse(row.evidence_ids_json || '[]') as string[]).every((eid) => review?evidenceReadableForReview(scope,eid):evidenceVisible(scope, eid));
}
function relationEvidence(scope: EffectiveScope, evidenceId: unknown) {
  if (typeof evidenceId !== 'string' || !evidenceVisible(scope, evidenceId)) return undefined;
  const evidence = getDb().prepare(`SELECT e.security_label, d.collection_id FROM evidence e
    JOIN documents d ON d.tenant_id = e.tenant_id AND d.id = e.document_id
    WHERE e.tenant_id = ? AND e.id = ?`).get(scope.tenantId, evidenceId) as { security_label: string; collection_id: string } | undefined;
  if (!evidence) return undefined;
  return { security_label: evidence.security_label, packageId: activeOntologyPackForCollection(scope.tenantId, evidence.collection_id) };
}
function relationReadOnlyReason(row: Row): string | undefined {
  // Publication replaces the extractor with structured-fact, but the candidate still owns the proof.
  if (String(row.extractor_version).startsWith('ontology-auto@') || row.verification_json && getDb().prepare(
    'SELECT 1 FROM ontology_relation_candidates WHERE tenant_id=? AND relation_id=?'
  ).get(row.tenant_id, row.id)) {
    return '자동 추출한 관계는 직접 편집하거나 승인할 수 없습니다. 온톨로지의 자동 관계 검증에서 원문과 검증 상태를 확인하세요.';
  }
}
function canManageKnowledge(principal: { roles: string[] }): boolean {
  return principal.roles.some((role) => ['knowledge-curator', 'knowledge-admin', 'admin', 'platform-admin'].includes(role));
}
function normalizeCategoryName(name: string): string {
  return name.normalize('NFKC').trim().replace(/\s+/gu, ' ');
}
function categoryNameKey(name: string): string {
  return normalizeCategoryName(name).toLocaleLowerCase('ko-KR');
}
function validateWikiCategory(scope: EffectiveScope, value: unknown, pageType = 'wiki'): string | null | undefined {
  if (value === undefined || value === null || value === '') return null;
  if (pageType !== 'wiki') return undefined;
  if (typeof value !== 'string' || value.length > 100) return undefined;
  const category = getDb().prepare('SELECT id FROM wiki_categories WHERE tenant_id = ? AND id = ?').get(scope.tenantId, value);
  return category ? value : undefined;
}
function serialize(row: Row): Row {
  return { ...row, body: JSON.parse(row.body_json), evidence_ids: JSON.parse(row.evidence_ids_json), revision: sha256(JSON.stringify(row)) };
}
function snapshot(scope: EffectiveScope, row: Row) {
  getDb().prepare('INSERT INTO page_revisions VALUES (?, ?, ?, ?, ?, ?)').run(id('rev'), scope.tenantId, row.id, JSON.stringify(row), scope.principalId, nowIso());
}
export function registerKnowledgeManagement(app: Express, documentUpload: RequestHandler): void {
  app.get('/api/v1/graph/path', (req, res) => {
    const { scope } = context(res);
    const source = String(req.query.source || ''); const target = String(req.query.target || '');
    const depth = Number(req.query.depth || 5);
    if (!source || !target || !Number.isInteger(depth) || depth < 1 || depth > 64) { res.status(400).json({ detail: '시작·대상 항목과 1~64 사이 탐색 깊이가 필요합니다.' }); return; }
    const asOf = req.query.as_of;
    const maxRelations = req.query.max_relations === undefined ? undefined : Number(req.query.max_relations);
    const maxNodes = req.query.max_nodes === undefined ? undefined : Number(req.query.max_nodes);
    if (asOf !== undefined && typeof asOf !== 'string') { res.status(400).json({ detail: '기준 시점을 확인하세요.' }); return; }
    try {
      const path = adapterRegistry.resolve('graphStore').findPath(scope, source, target, depth, { asOf, maxNodes, maxRelations });
      res.json({ path, max_depth: depth, complete_within_depth: true });
    } catch (error) {
      if (error instanceof PathLimitError) {
        res.json({ path: null, max_depth: depth, complete_within_depth: false, truncation_reasons: [error.reason] });
        return;
      }
      if (!(error instanceof RangeError)) throw error;
      res.status(400).json({ code: 'INVALID_ARGUMENT', detail: error.message });
    }
  });
  app.get('/api/v1/ontology', (req, res) => {
    const { scope, principal } = context(res);
    const packageId = req.query.package_id ? String(req.query.package_id) : undefined;
    if (packageId) {
      if (!readableOntologyPack(scope, principal, packageId)) {
        res.status(404).json({ detail: 'The ontology pack is unavailable in the current access scope.' });
        return;
      }
    }
    res.json(getEffectiveOntology(scope.tenantId, packageId));
  });
  app.get('/api/v1/ontology/pack-graph', (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (Object.keys(req.query).length) { res.status(400).json({ code: 'PACK_GRAPH_QUERY_INVALID', detail: '전체 지식팩 그래프는 별도 조회 조건 없이 요청하세요.' }); return; }
    try { res.json(buildKnowledgePackGraph(context(res).scope)); }
    catch (error) {
      if (error instanceof GraphifyError) res.status(error.status).json({ code: error.code, detail: error.message });
      else next(error);
    }
  });
  app.get('/api/v1/ontology/pack-graph/graphify', async (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (Object.keys(req.query).length) { res.status(400).json({ code: 'PACK_GRAPH_QUERY_INVALID', detail: '전체 지식팩 그래프는 별도 조회 조건 없이 요청하세요.' }); return; }
    const { scope, correlationId } = context(res);
    const abort = new AbortController(), cancel = () => abort.abort();
    res.once('close', cancel);
    try {
      const graph = buildKnowledgePackGraph(scope), snapshot = JSON.stringify(graph);
      const result = await renderOntologyGraph(knowledgePackGraphifyInput(graph), abort.signal);
      const current = await refreshGraphAccess(req, scope);
      if (abort.signal.aborted) return;
      if (JSON.stringify(buildKnowledgePackGraph(current.scope)) !== snapshot) {
        res.status(409).json({ code: 'PACK_GRAPH_CHANGED', detail: '그리는 동안 지식팩 또는 접근 가능한 근거가 변경됐습니다. 다시 그려주세요.' }); return;
      }
      appendAudit({ tenantId: scope.tenantId, principalId: scope.principalId, action: 'ontology.pack-graph', resourceType: 'ontology_pack',
        resourceId: 'all', correlationId, details: { nodes: graph.packs.length, connections: graph.connections.length, version: result.version } });
      res.json(result);
    } catch (error) {
      if (abort.signal.aborted) return;
      if (error instanceof GraphifyError) res.status(error.status).json({ code: error.code, detail: error.message });
      else next(error);
    } finally { res.off('close', cancel); }
  });
  app.get('/api/v1/ontology/graphify', async (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    const { scope, principal, correlationId } = context(res);
    const packageId = req.query.package_id;
    if (typeof packageId !== 'string' || !packageId || packageId.length > 128 || Object.keys(req.query).some(key => key !== 'package_id')) {
      res.status(400).json({ code: 'GRAPHIFY_PACKAGE_REQUIRED', detail: '그릴 온톨로지 자료팩을 선택하세요.' }); return;
    }
    const pack = readableOntologyPack(scope, principal, packageId);
    if (!pack) { res.status(404).json({ code: 'ONTOLOGY_PACK_NOT_FOUND', detail: '접근 가능한 온톨로지 자료팩이 없습니다.' }); return; }
    const abort = new AbortController();
    const cancel = () => abort.abort();
    res.once('close', cancel);
    try {
      const vocabulary = getEffectiveOntology(scope.tenantId, packageId);
      const snapshot = JSON.stringify(vocabulary);
      const result = await renderOntologyGraph(graphifyInput(vocabulary, { id: String(pack.id), name: String(pack.name), version: String(pack.version) }), abort.signal);
      const current = await refreshGraphAccess(req, scope);
      if (abort.signal.aborted) return;
      if (!readableOntologyPack(current.scope, current.principal, packageId)) {
        res.status(404).json({ code: 'ONTOLOGY_PACK_NOT_FOUND', detail: '접근 가능한 온톨로지 자료팩이 없습니다.' }); return;
      }
      if (JSON.stringify(getEffectiveOntology(scope.tenantId, packageId)) !== snapshot) {
        res.status(409).json({ code: 'ONTOLOGY_CHANGED', detail: '그리는 동안 온톨로지가 변경됐습니다. 새로고침 후 다시 그려주세요.' }); return;
      }
      appendAudit({ tenantId: scope.tenantId, principalId: scope.principalId, action: 'ontology.graphify', resourceType: 'ontology_pack', resourceId: packageId,
        correlationId, details: { nodes: result.graph.nodes.length, links: result.graph.links.length, version: result.version } });
      res.json(result);
    } catch (error) {
      if (abort.signal.aborted) return;
      if (error instanceof GraphifyError) res.status(error.status).json({ code: error.code, detail: error.message });
      else next(error);
    } finally { res.off('close', cancel); }
  });
  app.get('/api/v1/wiki-categories', (_req, res) => {
    const { scope, principal } = context(res);
    const curator = canManageKnowledge(principal);
    const pages = (getDb().prepare("SELECT * FROM materialized_pages WHERE tenant_id = ? AND page_type = 'wiki'").all(scope.tenantId) as Row[])
      .filter((row) => visible(scope, row,curator) && (curator || (['published', 'approved'].includes(row.status) && !row.stale)));
    const counts = new Map<string, number>();
    let uncategorizedCount = 0;
    for (const page of pages) {
      if (page.category_id) counts.set(String(page.category_id), (counts.get(String(page.category_id)) || 0) + 1);
      else uncategorizedCount += 1;
    }
    const categories = (getDb().prepare('SELECT * FROM wiki_categories WHERE tenant_id = ? ORDER BY name COLLATE NOCASE, id').all(scope.tenantId) as Row[])
      .filter((category) => curator || counts.has(String(category.id)))
      .map((category) => ({ id: category.id, name: category.name, description: category.description,
        page_count: counts.get(String(category.id)) || 0, created_at: category.created_at, updated_at: category.updated_at }));
    res.json({ categories, uncategorized_count: uncategorizedCount });
  });
  app.post('/api/v1/wiki-categories', (req, res) => {
    const { scope, principal, correlationId } = context(res);
    if (!canManageKnowledge(principal)) { res.status(403).json({ detail: '지식 검수자 또는 관리자 권한이 필요합니다.' }); return; }
    const name = typeof req.body.name === 'string' ? normalizeCategoryName(req.body.name) : '';
    const description = typeof req.body.description === 'string' ? req.body.description.trim() : '';
    if (!name || name.length > 80 || description.length > 2000) {
      res.status(422).json({ detail: '카테고리 이름은 1~80자, 설명은 2,000자 이내로 입력하세요.' }); return;
    }
    const categoryId = id('wcat'); const timestamp = nowIso();
    try {
      getDb().prepare(`INSERT INTO wiki_categories (id, tenant_id, name, name_key, description, created_by, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(categoryId, scope.tenantId, name, categoryNameKey(name), description, scope.principalId, timestamp, timestamp);
    } catch (error) {
      if (String(error).includes('UNIQUE constraint failed')) { res.status(409).json({ detail: '같은 이름의 카테고리가 이미 있습니다.' }); return; }
      throw error;
    }
    const category = getDb().prepare('SELECT * FROM wiki_categories WHERE tenant_id = ? AND id = ?').get(scope.tenantId, categoryId) as Row;
    appendAudit({ tenantId: scope.tenantId, principalId: scope.principalId, action: 'wiki_category.create', resourceType: 'wiki_category', resourceId: categoryId, correlationId });
    invalidateSearchCache(); res.status(201).json(category);
  });
  app.patch('/api/v1/wiki-categories/:id', (req, res) => {
    const { scope, principal, correlationId } = context(res);
    if (!canManageKnowledge(principal)) { res.status(403).json({ detail: '지식 검수자 또는 관리자 권한이 필요합니다.' }); return; }
    const db = getDb();
    const old = db.prepare('SELECT * FROM wiki_categories WHERE tenant_id = ? AND id = ?').get(scope.tenantId, req.params.id) as Row | undefined;
    if (!old) { res.status(404).json({ detail: '카테고리를 찾을 수 없습니다.' }); return; }
    const name = req.body.name === undefined ? String(old.name) : typeof req.body.name === 'string' ? normalizeCategoryName(req.body.name) : '';
    const description = req.body.description === undefined ? String(old.description) : typeof req.body.description === 'string' ? req.body.description.trim() : '';
    if (!name || name.length > 80 || description.length > 2000) {
      res.status(422).json({ detail: '카테고리 이름은 1~80자, 설명은 2,000자 이내로 입력하세요.' }); return;
    }
    try {
      db.prepare('UPDATE wiki_categories SET name = ?, name_key = ?, description = ?, updated_at = ? WHERE tenant_id = ? AND id = ?')
        .run(name, categoryNameKey(name), description, nowIso(), scope.tenantId, old.id);
    } catch (error) {
      if (String(error).includes('UNIQUE constraint failed')) { res.status(409).json({ detail: '같은 이름의 카테고리가 이미 있습니다.' }); return; }
      throw error;
    }
    const category = db.prepare('SELECT * FROM wiki_categories WHERE tenant_id = ? AND id = ?').get(scope.tenantId, old.id) as Row;
    appendAudit({ tenantId: scope.tenantId, principalId: scope.principalId, action: 'wiki_category.edit', resourceType: 'wiki_category', resourceId: String(old.id), correlationId,
      details: { before: { name: old.name, description: old.description }, after: { name, description } } });
    invalidateSearchCache(); res.json(category);
  });
  app.delete('/api/v1/wiki-categories/:id', (req, res) => {
    const { scope, principal, correlationId } = context(res);
    if (!canManageKnowledge(principal)) { res.status(403).json({ detail: '지식 검수자 또는 관리자 권한이 필요합니다.' }); return; }
    const db = getDb();
    const old = db.prepare('SELECT * FROM wiki_categories WHERE tenant_id = ? AND id = ?').get(scope.tenantId, req.params.id) as Row | undefined;
    if (!old) { res.status(404).json({ detail: '카테고리를 찾을 수 없습니다.' }); return; }
    const assignedCount = Number((db.prepare('SELECT count(*) AS count FROM materialized_pages WHERE tenant_id = ? AND category_id = ?').get(scope.tenantId, old.id) as Row).count);
    if (assignedCount) { res.status(409).json({ detail: '이 카테고리를 사용하는 Wiki가 있습니다. 먼저 문서 카테고리를 변경하세요.' }); return; }
    db.prepare('DELETE FROM wiki_categories WHERE tenant_id = ? AND id = ?').run(scope.tenantId, old.id);
    appendAudit({ tenantId: scope.tenantId, principalId: scope.principalId, action: 'wiki_category.delete', resourceType: 'wiki_category', resourceId: String(old.id), correlationId,
      details: { name: old.name } });
    invalidateSearchCache(); res.json({ id: old.id, deleted: true });
  });
  app.use(['/api/v1/page-management', '/api/v1/relation-management'], (_req, res, next) => {
    if (!canManageKnowledge(context(res).principal)) {
      res.status(403).json({ detail: '지식 검수자 또는 관리자 권한이 필요합니다.' }); return;
    }
    next();
  });
  app.get('/api/v1/page-management', (_req, res) => {
    const { scope } = context(res);
    const rows = getDb().prepare('SELECT * FROM materialized_pages WHERE tenant_id = ? ORDER BY updated_at DESC').all(scope.tenantId) as Row[];
    res.json({ pages: rows.filter((row) => visible(scope, row,true)).map(serialize) });
  });
  app.post('/api/v1/page-management', async (req, res) => {
    const { scope, correlationId } = context(res);
    let { title, summary, sections, evidence_ids: evidenceIds } = req.body;
    const pageType = req.body.page_type || 'wiki';
    if (!['wiki', 'faq'].includes(pageType)) { res.status(400).json({ detail: 'Wiki 또는 FAQ 유형을 선택하세요.' }); return; }
    const categoryId = validateWikiCategory(scope, req.body.category_id, pageType);
    if (categoryId === undefined) { res.status(422).json({ detail: '선택한 Wiki 카테고리가 없거나 사용할 수 없습니다.' }); return; }
    if (req.body.topic) {
      if (typeof req.body.topic !== 'string' || req.body.topic.length > 10000) { res.status(422).json({ detail: '주제는 10,000자 이내의 문자열이어야 합니다.' }); return; }
      const modelIds = [resolveActiveModelId(scope.tenantId, 'llm'), resolveActiveModelId(scope.tenantId, 'embedding')];
      assertModelCredentialsUsable(scope.tenantId, modelIds);
      for (const modelId of modelIds) quotaService.enforceBudgets({ tenantId: scope.tenantId, modelId });
      quotaService.checkAndIncrement({ tenantId: scope.tenantId, principalId: scope.principalId, tool: 'wiki.generate_draft', modelIds });
      const answer = await resolveTenantAdapter('model', scope).answer(req.body.topic, scope);
      const payload = JSON.stringify(answer);
      modelIds.forEach((modelId, index) => quotaService.recordUsage({ tenantId: scope.tenantId, principalId: scope.principalId,
        tool: 'wiki.generate_draft', operationType: index ? 'embedding' : 'model', modelId, calls: 1,
        characters: req.body.topic.length + payload.length, tokens: Math.ceil((req.body.topic.length + payload.length) / 4), bytes: Buffer.byteLength(payload) }));
      title = title || String(req.body.topic); summary = answer.summary;
      sections = answer.sentences.map((s) => s.text); evidenceIds = answer.evidence.map((e) => e.evidenceId);
    }
    const value = validatePage(scope, { title, summary, sections, evidenceIds });
    if (typeof value === 'string') { res.status(422).json({ detail: value }); return; }
    const pageId = id('page'); const timestamp = nowIso();
    getDb().prepare(`INSERT INTO materialized_pages (id, tenant_id, page_type, slug, title, summary, body_json, evidence_ids_json, generator_version, source_snapshot, stale, status, security_label, category_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'portal@1.2', ?, 0, 'draft', ?, ?, ?, ?)`)
      .run(pageId, scope.tenantId, pageType, pageId, value.title, value.summary, JSON.stringify({ sections: value.sections }), JSON.stringify(value.evidenceIds), sha256(JSON.stringify(value)), value.security, categoryId, timestamp, timestamp);
    const row = getDb().prepare('SELECT * FROM materialized_pages WHERE id = ?').get(pageId) as Row;
    snapshot(scope, row);
    transaction(() => syncKnowledgePacksForEvidence(scope.tenantId, value.evidenceIds));
    appendAudit({ tenantId: scope.tenantId, principalId: scope.principalId, action: 'page.create', resourceType: 'page', resourceId: pageId, correlationId,
      details: { pageType, categoryId } });
    invalidateSearchCache(); res.status(201).json(serialize(row));
  });
  app.post(['/api/v1/page-management/import-documents', '/api/v1/page-management/import-markdown'], documentUpload, async (req, res, next) => {
    try {
      const { scope, principal, correlationId } = context(res);
      const files = (req.files || []) as Express.Multer.File[];
      if (!files.length) { res.status(400).json({ detail: '가져올 문서 파일을 선택하세요.' }); return; }
      if (files.some((file) => !wikiImportExtensions.has(path.extname(file.originalname).toLowerCase()))) {
        res.status(415).json({ detail: 'PDF, DOC, DOCX, PPTX, XLSX, Markdown, HTML, TXT, EML, JSON, CSV 문서만 가져올 수 있습니다.' }); return;
      }
      const collectionId = String(req.body.collection_id || principal.collectionIds[0] || '');
      const securityLabel = String(req.body.security_label || 'internal');
      const categoryId = validateWikiCategory(scope, req.body.category_id, 'wiki');
      if (categoryId === undefined) { res.status(422).json({ detail: '선택한 Wiki 카테고리가 없습니다.' }); return; }
      const collectionExists = Boolean(getDb().prepare('SELECT 1 FROM collections WHERE tenant_id = ? AND id = ?').get(scope.tenantId, collectionId));
      if (!['public', 'internal', 'confidential', 'restricted'].includes(securityLabel)
        || !collectionExists || !AuthorizationService.canRead(scope, { tenantId: scope.tenantId, collectionId, securityLabel })) {
        res.status(403).json({ detail: '선택한 Collection 또는 보안 등급에 가져올 권한이 없습니다.' }); return;
      }
      const reservationId = quotaService.reserveStorage(scope.tenantId, files.reduce((total, file) => total + file.size, 0));
      try {
        const results: Row[] = [];
        for (const [index, file] of files.entries()) {
          let documentId: string | undefined;
          try {
            const extension = path.extname(file.originalname).toLowerCase();
            const isMarkdown = extension === '.md' || extension === '.markdown';
            const markdown = isMarkdown ? file.buffer.toString('utf8').replace(/^\uFEFF/u, '').trim() : '';
            if (isMarkdown && !markdown) throw new Error('빈 Markdown 파일은 가져올 수 없습니다.');
            if (markdown.length > 2_000_000) throw new Error('Wiki 본문은 최대 2,000,000자까지 가져올 수 있습니다.');
            const heading = isMarkdown ? markdown.match(/^\s*#\s+(.+?)\s*#*\s*$/mu)?.[1]?.trim() : undefined;
            const title = (heading || filenameTitle(file.originalname)).slice(0, 300).trim() || 'Untitled Wiki';
            const document = await ingestDocument({
              tenantId: scope.tenantId, principalId: scope.principalId, accessScope: scope,
              allowRestore: canManageKnowledge(principal),
              title, filename: file.originalname, mimeType: file.mimetype || 'application/octet-stream', buffer: file.buffer,
              collectionId, securityLabel: securityLabel as 'public' | 'internal' | 'confidential' | 'restricted',
              author: principal.displayName, bulk: true,
            });
            documentId = document.documentId;
            const version = getDb().prepare(`SELECT normalized_content FROM document_versions
              WHERE tenant_id = ? AND document_id = ? AND id = ?`).get(scope.tenantId, document.documentId, document.versionId) as { normalized_content: string } | undefined;
            const content = isMarkdown ? markdown : (version?.normalized_content || '').trim();
            if (!content) throw new Error('문서에서 Wiki 초안으로 만들 수 있는 본문 텍스트를 추출하지 못했습니다.');
            if (content.length > 2_000_000) throw new Error('Wiki 본문은 최대 2,000,000자까지 가져올 수 있습니다.');
            const summary = wikiSummary(content, title);
            const sections = splitWikiSections(content);
            if (sections.length > 100) throw new Error('Wiki 본문은 최대 2,000,000자까지 가져올 수 있습니다.');
            appendAudit({ tenantId: scope.tenantId, principalId: scope.principalId, action: 'document.ingest',
              resourceType: 'document', resourceId: document.documentId, correlationId,
              details: { status: document.status, contentHash: document.contentHash, fragmentCount: document.fragmentCount, source: 'wiki_document_import' } });
            const evidenceRows = getDb().prepare(`SELECT e.id FROM evidence e
              JOIN fragments f ON f.tenant_id = e.tenant_id AND f.id = e.fragment_id
              WHERE e.tenant_id = ? AND e.document_id = ? AND f.version_id = ? ORDER BY f.ordinal,e.created_at,e.id LIMIT 100`)
              .all(scope.tenantId, document.documentId, document.versionId) as Array<{ id: string }>;
            const evidenceIds = evidenceRows.map((row) => row.id);
            if (!evidenceIds.length) throw new Error('색인된 원문에서 Wiki 근거를 만들지 못했습니다.');

            const existingPages = getDb().prepare("SELECT * FROM materialized_pages WHERE tenant_id = ? AND page_type = 'wiki' AND title = ?")
              .all(scope.tenantId, title) as Row[];
            const existing = existingPages.find((row) => {
              try {
                const storedIds = JSON.parse(row.evidence_ids_json) as string[];
                return storedIds.length === evidenceIds.length && storedIds.every((eid) => evidenceIds.includes(eid));
              } catch { return false; }
            });
            if (existing) {
              results.push({ filename: file.originalname, status: 'duplicate', document_id: document.documentId,
                document_status: document.status, page_id: existing.id, title });
              continue;
            }

            const value = validatePage(scope, { title, summary, sections, evidenceIds });
            if (typeof value === 'string') throw new Error(value);

            const pageId = id('page'); const timestamp = nowIso();
            const row = transaction((db) => {
              db.prepare(`INSERT INTO materialized_pages (id, tenant_id, page_type, slug, title, summary, body_json, evidence_ids_json, generator_version, source_snapshot, stale, status, security_label, category_id, created_at, updated_at)
                VALUES (?, ?, 'wiki', ?, ?, ?, ?, ?, 'document-import@1.0', ?, 0, 'draft', ?, ?, ?, ?)`)
                .run(pageId, scope.tenantId, pageId, value.title, value.summary, JSON.stringify({ sections: value.sections }),
                  JSON.stringify(value.evidenceIds), sha256(JSON.stringify(value)), value.security, categoryId, timestamp, timestamp);
              const created = db.prepare('SELECT * FROM materialized_pages WHERE id = ?').get(pageId) as Row;
              snapshot(scope, created);
              syncKnowledgePacksForEvidence(scope.tenantId, value.evidenceIds);
              return created;
            });
            appendAudit({ tenantId: scope.tenantId, principalId: scope.principalId, action: 'page.document_import',
              resourceType: 'page', resourceId: pageId, correlationId,
              details: { documentId: document.documentId, filename: file.originalname, evidenceCount: evidenceIds.length, categoryId } });
            results.push({ filename: file.originalname, status: 'imported', document_id: document.documentId,
              document_status: document.status, page_id: pageId, title: row.title });
          } catch (error) {
            results.push({ filename: file.originalname, status: 'failed', ...(documentId ? { document_id: documentId } : {}),
              error: error instanceof Error ? error.message : String(error) });
          }
          if ((index + 1) % 10 === 0) await new Promise<void>((resolve) => setImmediate(resolve));
        }
        const created = results.filter((result) => result.status === 'imported').length;
        const duplicates = results.filter((result) => result.status === 'duplicate').length;
        const failed = results.filter((result) => result.status === 'failed').length;
        appendAudit({ tenantId: scope.tenantId, principalId: scope.principalId, action: 'page.document_bulk_import',
          resourceType: 'job', correlationId, details: { total: files.length, created, duplicates, failed } });
        if (created) invalidateSearchCache();
        res.status(202).json({ total: files.length, created, duplicates, failed, results });
      } finally {
        quotaService.releaseStorageReservation(scope.tenantId, reservationId);
      }
    } catch (error) { next(error); }
  });
  app.get('/api/v1/page-management/:id/revisions', (req, res) => {
    const { scope } = context(res);
    const row = getDb().prepare('SELECT * FROM materialized_pages WHERE tenant_id = ? AND id = ?').get(scope.tenantId, req.params.id) as Row | undefined;
    if (!row || !visible(scope, row,true)) { res.status(404).json({ detail: '페이지를 찾을 수 없습니다.' }); return; }
    const revisions = (getDb().prepare('SELECT * FROM page_revisions WHERE tenant_id = ? AND page_id = ? ORDER BY rowid DESC').all(scope.tenantId, row.id) as Row[])
      .map((rev): Row => ({ ...rev, page: JSON.parse(rev.snapshot_json) })).filter((rev) => visible(scope, rev.page,true))
      .map((rev) => ({ id: rev.id, created_at: rev.created_at, created_by: rev.created_by, page: serialize(rev.page) }));
    res.json({ revisions });
  });
  app.patch('/api/v1/page-management/:id', (req, res) => {
    const { scope, correlationId } = context(res);
    const row = getDb().prepare('SELECT * FROM materialized_pages WHERE tenant_id = ? AND id = ?').get(scope.tenantId, req.params.id) as Row | undefined;
    if (!row || !visible(scope, row,true)) { res.status(404).json({ detail: '페이지를 찾을 수 없습니다.' }); return; }
    if (req.body.revision !== serialize(row).revision) { res.status(409).json({ detail: '다른 사용자가 변경했습니다. 새로고침 후 다시 편집하세요.' }); return; }
    if (row.status === 'pending_approval') { res.status(409).json({ detail: '검토 중인 페이지는 편집할 수 없습니다. 승인 또는 반려 후 수정하세요.' }); return; }
    const categoryId = req.body.category_id === undefined ? (row.category_id ? String(row.category_id) : null)
      : validateWikiCategory(scope, req.body.category_id, String(row.page_type));
    if (categoryId === undefined) { res.status(422).json({ detail: '선택한 Wiki 카테고리가 없습니다.' }); return; }
    const value = validatePage(scope, { title: req.body.title, summary: req.body.summary, sections: req.body.sections, evidenceIds: req.body.evidence_ids });
    if (typeof value === 'string') { res.status(422).json({ detail: value }); return; }
    const next = transaction((db) => {
      snapshot(scope, row);
      db.prepare("UPDATE materialized_pages SET title = ?, summary = ?, body_json = ?, evidence_ids_json = ?, security_label = ?, category_id = ?, stale = 0, status = 'draft', source_snapshot = ?, updated_at = ? WHERE tenant_id = ? AND id = ?")
        .run(value.title, value.summary, JSON.stringify({ sections: value.sections }), JSON.stringify(value.evidenceIds), value.security, categoryId, sha256(JSON.stringify(value)), nowIso(), scope.tenantId, row.id);
      const updated = db.prepare('SELECT * FROM materialized_pages WHERE id = ?').get(row.id) as Row;
      snapshot(scope, updated);
      syncKnowledgePacksForEvidence(scope.tenantId, [...JSON.parse(row.evidence_ids_json), ...value.evidenceIds]);
      return updated;
    });
    appendAudit({ tenantId: scope.tenantId, principalId: scope.principalId, action: 'page.edit', resourceType: 'page', resourceId: row.id, correlationId,
      details: { previousCategoryId: row.category_id || null, categoryId } });
    invalidateSearchCache(); res.json(serialize(next));
  });
  app.post('/api/v1/page-management/:id/publish', (req, res) => {
    const { scope, principal, correlationId } = context(res);
    const row = getDb().prepare('SELECT * FROM materialized_pages WHERE tenant_id = ? AND id = ?').get(scope.tenantId, req.params.id) as Row | undefined;
    if (!row || !visible(scope, row,true)) { res.status(404).json({ detail: '페이지를 찾을 수 없습니다.' }); return; }
    if (req.body.revision !== serialize(row).revision) { res.status(409).json({ detail: '페이지가 변경되었습니다. 내용을 다시 검토하세요.' }); return; }
    const approval = createApproval({ tenantId: scope.tenantId, requestedBy: principal, requestType: 'page_publish', riskLevel: 'R3',
      summary: `${row.title} 게시 검토`, action: { pageId: row.id, pageType: row.page_type }, preview: serialize(row),
      diff: { status: { from: row.status, to: 'published' } }, correlationId });
    invalidateSearchCache(); res.status(202).json(approval);
  });
  app.get('/api/v1/relation-management/types', (req, res) => {
    const { scope } = context(res);
    const evidenceId = req.query.evidence_id;
    const evidence = relationEvidence(scope, evidenceId);
    if (evidenceId !== undefined && !evidence) { res.status(404).json({ detail: '원문 근거를 찾을 수 없습니다.' }); return; }
    const ontology = getEffectiveOntology(scope.tenantId, evidence?.packageId);
    res.json({ relation_types: ontology.relation_types.map(relationName) });
  });
  app.get('/api/v1/relation-management', (_req, res) => {
    const { scope } = context(res);
    const entities = (getDb().prepare('SELECT * FROM entities WHERE tenant_id = ?').all(scope.tenantId) as Row[]).filter((r) => entityReadableForReview(scope, r));
    const ids = new Set(entities.map((e) => e.id));
    const relations = (getDb().prepare('SELECT * FROM relations WHERE tenant_id = ? ORDER BY created_at DESC').all(scope.tenantId) as Row[])
      .filter((r) => ids.has(r.source_id) && ids.has(r.target_id) && structuredSnapshotReadable(scope, r, 'relation', true))
      .map((r) => ({ ...r, verification_state: structuredState(r, 'relation'), read_only_reason: relationReadOnlyReason(r),
        revision: sha256(JSON.stringify(r)) }));
    res.json({ entities, relations });
  });
  const writeRelation = (req: any, res: any) => {
    const { scope, correlationId } = context(res);
    const db = getDb();
    const old = req.params.id ? db.prepare('SELECT * FROM relations WHERE tenant_id = ? AND id = ?').get(scope.tenantId, req.params.id) as Row | undefined : undefined;
    if (old?.verification_json && !structuredSnapshotReadable(scope, old, 'relation', true)) {res.status(404).json({detail: '관계를 찾을 수 없습니다.'}); return;}
    if (req.params.id && (!old || ![old.source_id, old.target_id].every((eid) => {
      const entity = db.prepare('SELECT * FROM entities WHERE tenant_id = ? AND id = ?').get(scope.tenantId, eid) as Row | undefined;
      return entity && entityReadableForReview(scope, entity);
    }) || (old.evidence_id && !evidenceVisible(scope, old.evidence_id)) || !AuthorizationService.canRead(scope, { tenantId: scope.tenantId, securityLabel: old.security_label }))) { res.status(404).json({ detail: '관계를 찾을 수 없습니다.' }); return; }
    if (old && req.body.revision !== sha256(JSON.stringify(old))) { res.status(409).json({ detail: '관계가 변경되었습니다. 새로고침 후 다시 시도하세요.' }); return; }
    const readOnlyReason = old && relationReadOnlyReason(old);
    if (readOnlyReason) { res.status(409).json({ detail: readOnlyReason }); return; }
    const value = { ...old, ...req.body, type: String(req.body.type || old?.type || '').toUpperCase() };
    const endpoints = [value.source_id, value.target_id].map((eid) => db.prepare('SELECT * FROM entities WHERE tenant_id = ? AND id = ?').get(scope.tenantId, String(eid)) as Row | undefined);
    const evidence = relationEvidence(scope, value.evidence_id);
    if (!endpoints.every((row) => row && entityReadableForReview(scope, row)) || !evidence) { res.status(422).json({ detail: '접근 가능한 두 항목과 원문 근거를 선택하세요.' }); return; }
    if (!['candidate', 'approved', 'deprecated'].includes(value.status || 'candidate') || !String(value.label || '').trim()) { res.status(422).json({ detail: '관계 이름과 유효한 상태가 필요합니다.' }); return; }
    if (value.status === 'approved' && !endpoints.every((row) => row && entityVisible(scope, row))) {
      res.status(422).json({ detail: '공개 가능한 개체 사이의 관계만 승인할 수 있습니다. 미확정 이름은 원천 ID 등록을 거치고 자동 추출 개념은 유효한 검증 근거를 확인하세요.' });
      return;
    }
    assertOntologyRelation(scope.tenantId, value, evidence.packageId);
    const security = [...endpoints.map((e) => e!.security_label), evidence.security_label].sort((a, b) => ranks[b] - ranks[a])[0];
    const relationId = old?.id || id('rel');
    if (old) db.prepare('UPDATE relations SET source_id = ?, target_id = ?, type = ?, label = ?, evidence_id = ?, status = ?, security_label = ? WHERE tenant_id = ? AND id = ?')
      .run(value.source_id, value.target_id, value.type, value.label, value.evidence_id, value.status || 'candidate', security, scope.tenantId, relationId);
    else db.prepare("INSERT INTO relations (id, tenant_id, source_id, target_id, type, label, confidence, status, extractor_version, evidence_id, security_label, created_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, 'manual@1.2', ?, ?, ?)")
      .run(relationId, scope.tenantId, value.source_id, value.target_id, value.type, value.label, value.status || 'candidate', value.evidence_id, security, nowIso());
    appendAudit({ tenantId: scope.tenantId, principalId: scope.principalId, action: old ? 'relation.edit' : 'relation.create', resourceType: 'relation', resourceId: relationId, correlationId, details: { before: old || null, after: value } });
    invalidateSearchCache(); res.status(old ? 200 : 201).json({ id: relationId });
  };
  app.post('/api/v1/relation-management', writeRelation);
  app.patch('/api/v1/relation-management/:id', writeRelation);
}
function validatePage(scope: EffectiveScope, input: Row): Row | string {
  if (typeof input.title !== 'string' || !input.title.trim() || input.title.length > 300 || typeof input.summary !== 'string' || input.summary.length > 10000
    || !Array.isArray(input.sections) || !input.sections.length || input.sections.length > 100 || input.sections.some((s: unknown) => typeof s !== 'string' || !s.trim() || s.length > 20000)) return '제목·요약·본문을 입력하세요. 제목은 300자, 본문은 단락당 20,000자까지 가능합니다.';
  if (!Array.isArray(input.evidenceIds) || !input.evidenceIds.length || input.evidenceIds.length > 100 || input.evidenceIds.some((eid: unknown) => typeof eid !== 'string' || !evidenceVisible(scope, eid))) return '현재 접근 가능한 원문 근거를 하나 이상 연결하세요.';
  const evidenceIds = [...new Set<string>(input.evidenceIds)];
  const labels = evidenceIds.map((eid) => (getDb().prepare('SELECT security_label FROM evidence WHERE tenant_id = ? AND id = ?').get(scope.tenantId, eid) as Row).security_label as string);
  return { title: input.title.trim(), summary: input.summary.trim(), sections: input.sections, evidenceIds, security: labels.sort((a, b) => ranks[b] - ranks[a])[0] };
}

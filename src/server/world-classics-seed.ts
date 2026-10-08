import fs from 'node:fs';
import path from 'node:path';
import type { DocumentPackManifest } from '../shared/document-packs.js';
import { config } from './config.js';
import { getDb, transaction } from './db.js';
import { id, nowIso, sha256, stableId } from './id.js';
import { ingestDocument } from './ingest.js';
import { invalidateSearchCache } from './search.js';
import { ensureAutomaticOntology, syncCollectionKnowledgePack, WORLD_CLASSICS_COLLECTION_ID } from './automatic-knowledge.js';
import { beginBundledEntry, completeBundledEntry } from './bundled-seed-state.js';

type SeedPack = Omit<DocumentPackManifest, 'documents'> & { documents: Array<{ key: string; title: string; markdown: string }> };
type SeedItem = { key: string; title: string; status: 'completed'; document_id: string; page_id: string; evidence_ids: string[] };

const ownerId = 'system:world-classics';
const collectionId = WORLD_CLASSICS_COLLECTION_ID;
const categoryId = 'cat_world_classics';
const categoryName = '세계 고전 문학';
const categoryKey = categoryName.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLocaleLowerCase('ko-KR');

function markdownSections(markdown: string): string[] {
  const sections: string[] = [];
  let section = '';
  for (const character of markdown) {
    if (section.length + character.length > 20_000) { sections.push(section); section = ''; }
    section += character;
  }
  if (section) sections.push(section);
  return sections;
}

/** Loads the checked-in public-domain literature guide into a fresh or upgraded database. */
export async function seedWorldClassics(): Promise<void> {
  const file = path.resolve(config.rootDir, 'packs/world-classics/document-pack.json');
  if (!fs.existsSync(file)) throw new Error(`기본 세계 고전 문서 팩을 찾을 수 없습니다: ${file}`);
  const source = JSON.parse(fs.readFileSync(file, 'utf8')) as SeedPack;
  const db = getDb();
  const tenantId = config.defaultTenant;
  const timestamp = nowIso();

  db.prepare('INSERT OR IGNORE INTO tenants (id, name, created_at) VALUES (?, ?, ?)')
    .run(tenantId, tenantId === 'acme' ? 'Acme Knowledge Lab' : tenantId, timestamp);
  const tenant = db.prepare('SELECT status FROM tenants WHERE id = ?').get(tenantId) as { status: string } | undefined;
  if (!tenant || tenant.status !== 'active') return;
  db.prepare(`INSERT OR IGNORE INTO collections (id, tenant_id, name, description, updated_at)
    VALUES (?, ?, '세계 고전 문학', '고전문학 작품·저자·주제와 원문 근거를 연결한 지식', ?)`)
    .run(collectionId, tenantId, timestamp);
  db.prepare(`INSERT OR IGNORE INTO collection_policies
    (tenant_id, collection_id, domain, project_id, source_json, processing_policy_json, updated_at)
    VALUES (?, ?, 'World Classics', NULL, '{"type":"bundled-document-pack"}',
      '{"parser_profile":"standard","malware_scan":true,"publish":"curated"}', ?)`)
    .run(tenantId, collectionId, timestamp);
  moveLegacyWorldClassicsCollection(tenantId);
  transaction(() => ensureAutomaticOntology(tenantId, collectionId));

  const existingCategory = db.prepare('SELECT id FROM wiki_categories WHERE tenant_id = ? AND (id = ? OR name_key = ?) ORDER BY id = ? DESC LIMIT 1')
    .get(tenantId, categoryId, categoryKey, categoryId) as { id: string } | undefined;
  const resolvedCategoryId = existingCategory?.id || categoryId;
  db.prepare(`INSERT OR IGNORE INTO wiki_categories
    (id, tenant_id, name, name_key, description, created_by, created_at, updated_at)
    VALUES (?, ?, ?, ?, '세계 문학 고전의 작품·저자·줄거리를 정리한 기본 Wiki', ?, ?, ?)`)
    .run(resolvedCategoryId, tenantId, categoryName, categoryKey, ownerId, timestamp, timestamp);

  const documentIds = new Map(source.documents.map((entry) =>
    [entry.key, stableId('doc', `${tenantId}:world-classics:${entry.key}`)] as const));
  const manifest: SeedPack = {
    ...source,
    collection_id: collectionId,
    category_id: resolvedCategoryId,
    documents: source.documents.map((entry) => ({
      ...entry,
      markdown: entry.markdown.replace(/\]\(\.\/([a-z0-9-]+)\.md\)/gu, (link, key: string) => {
        const targetId = documentIds.get(key);
        return targetId ? `](pkp://document/${targetId})` : link;
      }),
    })),
  };
  const packId = stableId('dpack', `${tenantId}:world-classics:document-pack@1`);
  const packItems: SeedItem[] = [];
  const packTimestamp = nowIso();

  for (const entry of manifest.documents) {
    const documentId = documentIds.get(entry.key)!;
    const bundledEntry = { tenantId, packKey: 'world-classics', ...entry, documentId,
      pageId: stableId('page', `${tenantId}:world-classics:${entry.key}`) };
    if (!beginBundledEntry(bundledEntry)) continue;
    const ingest = await ingestDocument({
      tenantId, principalId: ownerId, documentId, allowRestore: false,
      title: entry.title, filename: `${entry.key}.md`, mimeType: 'text/markdown',
      buffer: Buffer.from(entry.markdown, 'utf8'), collectionId,
      securityLabel: 'public', author: 'PAIKP 문헌 편집팀', language: 'ko', bulk: true, deferKnowledgePackSync: true,
    });
    const evidenceIds = (db.prepare(`SELECT e.id FROM evidence e
      JOIN fragments f ON f.tenant_id = e.tenant_id AND f.id = e.fragment_id
      JOIN document_versions dv ON dv.tenant_id = f.tenant_id AND dv.id = f.version_id
      JOIN documents d ON d.tenant_id = dv.tenant_id AND d.id = dv.document_id AND d.current_version = dv.version
      WHERE e.tenant_id = ? AND e.document_id = ? ORDER BY f.ordinal, e.id LIMIT 100`)
      .all(tenantId, ingest.documentId) as Array<{ id: string }>).map((row) => row.id);
    if (!evidenceIds.length) throw new Error(`기본 고전 자료의 근거 색인 생성에 실패했습니다: ${entry.key}`);
    const pageId = stableId('page', `${tenantId}:world-classics:${entry.key}`);
    const sections = markdownSections(entry.markdown);
    const bodyJson = JSON.stringify({ sections });
    const evidenceJson = JSON.stringify(evidenceIds);
    const snapshot = sha256(JSON.stringify({ bodyJson, evidenceJson, categoryId: resolvedCategoryId }));
    const oldPage = db.prepare('SELECT * FROM materialized_pages WHERE tenant_id = ? AND id = ?').get(tenantId, pageId) as Record<string, any> | undefined;
    if (!oldPage || oldPage.source_snapshot !== snapshot || oldPage.status !== 'published' || oldPage.stale) {
      const savedAt = nowIso();
      if (oldPage) db.prepare('INSERT INTO page_revisions VALUES (?, ?, ?, ?, ?, ?)')
        .run(id('rev'), tenantId, pageId, JSON.stringify(oldPage), ownerId, savedAt);
      db.prepare(`INSERT INTO materialized_pages
        (id, tenant_id, page_type, slug, title, summary, body_json, evidence_ids_json, generator_version, source_snapshot,
         stale, status, security_label, category_id, created_at, updated_at)
        VALUES (?, ?, 'wiki', ?, ?, ?, ?, ?, 'world-classics-pack@1', ?, 0, 'published', 'public', ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET title = excluded.title, summary = excluded.summary, body_json = excluded.body_json,
          evidence_ids_json = excluded.evidence_ids_json, generator_version = excluded.generator_version,
          source_snapshot = excluded.source_snapshot, stale = 0, status = 'published', security_label = 'public',
          category_id = excluded.category_id, updated_at = excluded.updated_at`)
        .run(pageId, tenantId, entry.key, entry.title, sections[0].slice(0, 10_000), bodyJson, evidenceJson,
          snapshot, resolvedCategoryId, oldPage?.created_at || savedAt, savedAt);
      const savedPage = db.prepare('SELECT * FROM materialized_pages WHERE tenant_id = ? AND id = ?').get(tenantId, pageId);
      db.prepare('INSERT INTO page_revisions VALUES (?, ?, ?, ?, ?, ?)')
        .run(id('rev'), tenantId, pageId, JSON.stringify(savedPage), ownerId, savedAt);
    }
    packItems.push({ key: entry.key, title: entry.title, status: 'completed', document_id: ingest.documentId, page_id: pageId, evidence_ids: evidenceIds });
    completeBundledEntry(bundledEntry);
  }

  const manifestJson = JSON.stringify(manifest);
  db.prepare(`INSERT INTO document_packs
    (id, tenant_id, created_by, collection_id, security_label, name, status, manifest_json, items_json, created_at, updated_at)
    VALUES (?, ?, ?, ?, 'public', ?, 'completed', ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET collection_id = excluded.collection_id, security_label = 'public', name = excluded.name,
      status = 'completed', manifest_json = excluded.manifest_json, items_json = excluded.items_json, updated_at = excluded.updated_at`)
    .run(packId, tenantId, ownerId, collectionId, manifest.name, manifestJson, JSON.stringify(packItems), packTimestamp, packTimestamp);
  transaction(() => syncCollectionKnowledgePack(tenantId, collectionId));
  invalidateSearchCache();
}

/** Upgrade the earlier corpus without losing document identities, Wiki links or search indexes. */
export function moveLegacyWorldClassicsCollection(tenantId: string): void {
  transaction((db) => {
    const oldCollections = (db.prepare(`SELECT DISTINCT collection_id FROM documents
      WHERE tenant_id = ? AND author = 'PAIKP 문헌 편집팀' AND collection_id <> ?`)
      .all(tenantId, collectionId) as Array<{ collection_id: string }>).map((row) => row.collection_id);
    if (!oldCollections.length) return;
    db.prepare(`UPDATE documents SET collection_id = ?, updated_at = ?
      WHERE tenant_id = ? AND author = 'PAIKP 문헌 편집팀'`).run(collectionId, nowIso(), tenantId);
    db.prepare(`UPDATE fragments SET collection_id = ? WHERE tenant_id = ? AND document_id IN
      (SELECT id FROM documents WHERE tenant_id = ? AND author = 'PAIKP 문헌 편집팀')`)
      .run(collectionId, tenantId, tenantId);
    for (const table of ['fragment_fts_morph', 'fragment_fts_ngram']) {
      db.prepare(`UPDATE ${table} SET collection_id = ? WHERE tenant_id = ? AND fragment_id IN
        (SELECT f.id FROM fragments f JOIN documents d ON d.tenant_id = f.tenant_id AND d.id = f.document_id
          WHERE d.tenant_id = ? AND d.author = 'PAIKP 문헌 편집팀')`).run(collectionId, tenantId, tenantId);
    }
    db.prepare('UPDATE document_packs SET collection_id = ? WHERE tenant_id = ? AND created_by = ?')
      .run(collectionId, tenantId, ownerId);
    for (const targetId of [collectionId, ...oldCollections]) {
      db.prepare(`UPDATE collections SET document_count = (SELECT count(*) FROM documents
        WHERE tenant_id = ? AND collection_id = ? AND status <> 'deleted'), updated_at = ?
        WHERE tenant_id = ? AND id = ?`).run(tenantId, targetId, nowIso(), tenantId, targetId);
    }
    for (const oldCollectionId of oldCollections) syncCollectionKnowledgePack(tenantId, oldCollectionId);
  });
}

import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { getDb, transaction } from './db.js';
import { id, nowIso, sha256, stableId } from './id.js';
import { ingestDocument } from './ingest.js';
import { AUTOMATIC_KNOWLEDGE_OWNER, ensureAutomaticOntology, syncCollectionKnowledgePack } from './automatic-knowledge.js';
import { invalidateSearchCache } from './search.js';
import { validateDocumentPack } from './document-packs.js';
import { beginBundledEntry, completeBundledEntry, beginBundledPack, completeBundledPack } from './bundled-seed-state.js';
import { referencePacks } from '../shared/reference-packs.js';

/** Publish reviewed, checked-in reference material with the same ingest and automatic graph path as uploads. */
export async function seedBundledWiki(input: {
  key: string; collectionId: string; collectionName: string; categoryId: string;
  description: string; domain: string; author: string;
}): Promise<void> {
  const file = path.resolve(config.rootDir, 'packs', input.key, 'document-pack.json');
  const source = validateDocumentPack(JSON.parse(fs.readFileSync(file, 'utf8')));
  if (source.mode !== 'import') throw new Error('Bundled Wiki material must contain reviewed source text.');
  const db = getDb();
  const tenantId = config.defaultTenant;
  const timestamp = nowIso();
  db.prepare('INSERT OR IGNORE INTO tenants (id,name,created_at) VALUES (?,?,?)').run(tenantId, tenantId, timestamp);
  if (db.prepare('SELECT status FROM tenants WHERE id = ?').get(tenantId)?.status !== 'active') return;
  if (!beginBundledPack(tenantId,input.key,input.collectionId)) return;
  db.prepare(`INSERT OR IGNORE INTO collections (id,tenant_id,name,description,updated_at) VALUES (?,?,?,?,?)`)
    .run(input.collectionId, tenantId, input.collectionName, input.description, timestamp);
  db.prepare(`INSERT OR IGNORE INTO collection_policies
    (tenant_id,collection_id,domain,source_json,processing_policy_json,updated_at)
    VALUES (?,?,?,'{"type":"bundled-document-pack"}','{"parser_profile":"standard","publish":"curated"}',?)`)
    .run(tenantId, input.collectionId, input.domain, timestamp);
  transaction(() => ensureAutomaticOntology(tenantId, input.collectionId));
  const categoryKey = input.collectionName.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLocaleLowerCase('ko-KR');
  const category = db.prepare('SELECT id FROM wiki_categories WHERE tenant_id = ? AND (id = ? OR name_key = ?) LIMIT 1')
    .get(tenantId, input.categoryId, categoryKey) as { id: string } | undefined;
  const categoryId = category?.id || input.categoryId;
  db.prepare(`INSERT OR IGNORE INTO wiki_categories
    (id,tenant_id,name,name_key,description,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)`)
    .run(categoryId, tenantId, input.collectionName, categoryKey, input.description, AUTOMATIC_KNOWLEDGE_OWNER, timestamp, timestamp);
  const documentIds = new Map(source.documents.map((doc) => [doc.key, stableId('doc', `${tenantId}:${input.key}:${doc.key}`)]));
  const wikiIds = new Map(source.documents.map((doc) => [doc.key, stableId('page', `${tenantId}:${input.key}:${doc.key}`)]));
  const linkedPacks = new Map([[input.key, new Set(source.documents.map(doc => doc.key))]]);
  const rewriteLinks = (markdown: string, kind: 'document' | 'wiki') => markdown.replace(
    /\]\((?:\.\/|\.\.\/([a-z0-9-]+)\/)([a-z0-9-]+)\.md\)/gu, (_link, crossPack: string | undefined, key: string) => {
      const packKey = crossPack || input.key;
      if (!linkedPacks.has(packKey)) {
        if (!referencePacks.some(pack => pack.key === packKey)) throw new Error(`Unknown internal Wiki pack: ${packKey}`);
        const pack = validateDocumentPack(JSON.parse(fs.readFileSync(path.resolve(config.rootDir, 'packs', packKey, 'document-pack.json'), 'utf8')));
        linkedPacks.set(packKey, new Set(pack.documents.map(doc => doc.key)));
      }
      if (!linkedPacks.get(packKey)!.has(key)) throw new Error(`Unknown internal Wiki reference: ${packKey}/${key}`);
      return `](pkp://${kind}/${stableId(kind === 'wiki' ? 'page' : 'doc', `${tenantId}:${packKey}:${key}`)})`;
    });
  for (const entry of source.documents) {
    const markdown = rewriteLinks(entry.markdown!, 'document');
    const bundledEntry = { tenantId, packKey: input.key, key: entry.key, documentId: documentIds.get(entry.key)!,
      pageId: wikiIds.get(entry.key)!, title: entry.title, markdown,
      wiki:{title:entry.title,summary:markdown.match(/## 개요\s*\n\n([^\n]+)/u)?.[1]||entry.title,markdown:''} };
    const wikiMarkdown = rewriteLinks(entry.markdown!, 'wiki');
    const sections: string[] = [];
    for (let offset = 0; offset < wikiMarkdown.length; offset += 19_000) sections.push(wikiMarkdown.slice(offset, offset + 19_000));
    bundledEntry.wiki.markdown=sections.join('\n\n');
    if (!beginBundledEntry(bundledEntry)) continue;
    const result = await ingestDocument({ tenantId, principalId: AUTOMATIC_KNOWLEDGE_OWNER, allowRestore: false,
      documentId: documentIds.get(entry.key), title: entry.title, filename: `${entry.key}.md`, mimeType: 'text/markdown',
      buffer: Buffer.from(markdown), collectionId: input.collectionId, securityLabel: 'public',
      author: input.author, language: 'ko', bulk: true, deferKnowledgePackSync: true });
    const evidenceIds = (db.prepare(`SELECT e.id FROM evidence e
      JOIN fragments f ON f.tenant_id=e.tenant_id AND f.id=e.fragment_id
      WHERE e.tenant_id=? AND e.document_id=? AND f.version_id=? ORDER BY f.ordinal,e.id LIMIT 100`)
      .all(tenantId, result.documentId, result.versionId) as Array<{ id: string }>).map((row) => row.id);
    if (!evidenceIds.length) throw new Error(`Missing source evidence for ${entry.key}`);
    const summary = bundledEntry.wiki.summary;
    const bodyJson = JSON.stringify({ sections });
    const evidenceJson = JSON.stringify(evidenceIds);
    const snapshot = sha256(JSON.stringify({ bodyJson, evidenceJson, categoryId }));
    const pageId = stableId('page', `${tenantId}:${input.key}:${entry.key}`);
    const old = db.prepare('SELECT * FROM materialized_pages WHERE tenant_id=? AND id=?').get(tenantId, pageId) as Record<string, unknown> | undefined;
    if (old?.source_snapshot === snapshot && old.status === 'published' && !old.stale) continue;
    transaction((tx) => {
      if (old) tx.prepare('INSERT INTO page_revisions VALUES (?,?,?,?,?,?)')
        .run(id('rev'), tenantId, pageId, JSON.stringify(old), AUTOMATIC_KNOWLEDGE_OWNER, timestamp);
      tx.prepare(`INSERT INTO materialized_pages
        (id,tenant_id,page_type,slug,title,summary,body_json,evidence_ids_json,generator_version,source_snapshot,
          stale,status,security_label,category_id,created_at,updated_at)
        VALUES (?,?,'wiki',?,?,?,?,?,?,?,0,'published','public',?,?,?)
        ON CONFLICT(id) DO UPDATE SET title=excluded.title,summary=excluded.summary,body_json=excluded.body_json,
          evidence_ids_json=excluded.evidence_ids_json,source_snapshot=excluded.source_snapshot,stale=0,
          status='published',category_id=excluded.category_id,updated_at=excluded.updated_at`)
        .run(pageId, tenantId, `${input.key}-${entry.key}`, entry.title, summary, bodyJson, evidenceJson,
          `${input.key}-pack@1`, snapshot, categoryId, String(old?.created_at || timestamp), timestamp);
      const page = tx.prepare('SELECT * FROM materialized_pages WHERE tenant_id=? AND id=?').get(tenantId, pageId);
      tx.prepare('INSERT INTO page_revisions VALUES (?,?,?,?,?,?)')
        .run(id('rev'), tenantId, pageId, JSON.stringify(page), AUTOMATIC_KNOWLEDGE_OWNER, timestamp);
      completeBundledEntry(bundledEntry);
    });
  }
  transaction(() => syncCollectionKnowledgePack(tenantId, input.collectionId));
  completeBundledPack(tenantId,input.key);
  invalidateSearchCache();
}

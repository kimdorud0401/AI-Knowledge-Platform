import { getDb, transaction } from './db.js';
import { id, nowIso, sha256 } from './id.js';
import { wikiContent, type BundledWikiContent } from '../shared/bundled-wiki.js';

interface BundledEntry {
  tenantId: string;
  packKey: string;
  key: string;
  documentId: string;
  pageId: string;
  title: string;
  markdown: string;
  wiki?: BundledWikiContent;
}
type Row = Record<string, any>;

/** A completed pack never treats newly shipped entries as a fresh installation. */
export function beginBundledPack(tenantId: string, packKey: string, collectionId?:string): boolean {
  return transaction((db) => {
    const existing = db.prepare('SELECT * FROM bundled_pack_installations WHERE tenant_id=? AND pack_key=?').get(tenantId,packKey);
    if (existing) {
      if(collectionId&&!existing.collection_id)db.prepare('UPDATE bundled_pack_installations SET collection_id=? WHERE tenant_id=? AND pack_key=?').run(collectionId,tenantId,packKey);
      return Boolean(existing.enabled);
    }
    const prior = db.prepare(`SELECT 1 FROM materialized_pages WHERE tenant_id=? AND generator_version=? LIMIT 1`).get(tenantId,`${packKey}-pack@1`);
    const at = nowIso();
    db.prepare('INSERT INTO bundled_pack_installations(tenant_id,pack_key,enabled,started_at,completed_at,collection_id) VALUES (?,?,1,?,?,?)').run(tenantId,packKey,at,prior ? at : null,collectionId||null);
    return true;
  });
}
export function completeBundledPack(tenantId: string, packKey: string): void {
  getDb().prepare('UPDATE bundled_pack_installations SET completed_at=COALESCE(completed_at,?) WHERE tenant_id=? AND pack_key=?').run(nowIso(),tenantId,packKey);
}

/** Initialize the collection's display record once. Its live membership is maintained by automatic-knowledge. */
export function saveBundledPackRecord(input: {
  tenantId: string; packKey: string; packId: string; ownerId: string; collectionId: string;
  manifest: { name: string; documents: Array<{ key: string; title: string }> }; items: Row[];
}): void {
  transaction((db) => {
    const old = db.prepare('SELECT * FROM document_packs WHERE tenant_id=? AND id=?').get(input.tenantId,input.packId) as Row | undefined;
    if (old) return;
    const manifest = input.manifest, at = nowIso();
    db.prepare(`INSERT INTO document_packs
      (id,tenant_id,created_by,collection_id,security_label,name,status,manifest_json,items_json,created_at,updated_at)
      VALUES (?,?,?,?,'public',?,'completed',?,?,?,?)`).run(input.packId,input.tenantId,input.ownerId,input.collectionId,manifest.name,JSON.stringify(manifest),JSON.stringify(input.items),at,at);
  });
}
function entryEvent(tenantId: string, packKey: string, entryKey: string, action: string, before: Row | undefined, after: Row): void {
  const snapshot = (row: Row) => ({ state:row.state,installed_hash:row.installed_hash,available_hash:row.available_hash,installed_document_version:row.installed_document_version });
  const previous = before ? JSON.stringify(snapshot(before)) : null, next = JSON.stringify(snapshot(after));
  if (previous === next) return;
  getDb().prepare('INSERT INTO bundled_seed_events VALUES (?,?,?,?,?,?,?,?)')
    .run(id('bse'),tenantId,packKey,entryKey,action,previous,next,nowIso());
}

export function bundledPageHash(page: Row): string {
  // Include editorial status and ACL, not only body/evidence. Startup must not publish a user's draft.
  return sha256(JSON.stringify([page.title, page.summary, page.body_json, page.evidence_ids_json,
    page.source_snapshot, page.category_id, page.status, page.security_label, page.stale]));
}

/** Startup installs new entries only. Updates are recorded for the explicit verification/apply path. */
export function beginBundledEntry(entry: BundledEntry): boolean {
  return transaction((db) => {
    const key = [entry.tenantId, entry.packKey, entry.key];
    const ledger = db.prepare('SELECT * FROM bundled_seed_entries WHERE tenant_id=? AND pack_key=? AND entry_key=?').get(...key) as Row | undefined;
    // Retain the last accepted upstream bytes, separately from a locally merged version.
    // Legacy rows can recover this baseline only while their recorded release still matches.
    if (ledger && !ledger.source_baseline_json && ledger.installed_hash === sha256(ledger.available_json)) {
      db.prepare('UPDATE bundled_seed_entries SET source_baseline_json=? WHERE tenant_id=? AND pack_key=? AND entry_key=?').run(ledger.available_json,...key);
    }
    if(ledger&&!ledger.wiki_baseline_json) {
      // A curator edit uses a different snapshot formula. Recover only an actual
      // seeded revision, never infer a baseline from the current edited page.
      const revisions=db.prepare('SELECT snapshot_json FROM page_revisions WHERE tenant_id=? AND page_id=? ORDER BY rowid DESC LIMIT 500').all(entry.tenantId,entry.pageId);
      for(const revision of revisions) {
        let baseline:string,access:string;
        try {
          const page=JSON.parse(String(revision.snapshot_json));
          if(page.generator_version!==`${entry.packKey}-pack@1`||page.status!=='published'||page.stale
            ||page.source_snapshot!==sha256(JSON.stringify({bodyJson:page.body_json,evidenceJson:page.evidence_ids_json,categoryId:page.category_id})))continue;
          baseline=JSON.stringify(wikiContent(page));
          access=JSON.stringify({security_label:page.security_label,evidence_ids:JSON.parse(page.evidence_ids_json)});
        } catch { continue; /* A damaged historical snapshot cannot establish a merge baseline. */ }
        db.prepare('UPDATE bundled_seed_entries SET wiki_baseline_json=?,wiki_baseline_hash=?,wiki_baseline_access_json=? WHERE tenant_id=? AND pack_key=? AND entry_key=?')
          .run(baseline,sha256(baseline),access,...key);
        break;
      }
    }
    const document = db.prepare('SELECT * FROM documents WHERE tenant_id=? AND id=?').get(entry.tenantId, entry.documentId) as Row | undefined;
    const page = db.prepare('SELECT * FROM materialized_pages WHERE tenant_id=? AND id=?').get(entry.tenantId, entry.pageId) as Row | undefined;
    const availableJson = JSON.stringify({ title: entry.title, markdown: entry.markdown });
    const availableHash = sha256(availableJson);
    const sourceMatches = document?.content_hash === sha256(Buffer.from(entry.markdown)) && document?.title === entry.title;
    // Resume an interrupted FIRST install only. An explicit deletion always wins.
    const installation = db.prepare('SELECT completed_at FROM bundled_pack_installations WHERE tenant_id=? AND pack_key=?').get(entry.tenantId,entry.packKey);
    const installing = !ledger && !document && !page && !installation?.completed_at || ledger?.state === 'installing' &&
      ledger.available_hash === availableHash && !page && (!document || document.status === 'published' && sourceMatches);
    let state: string;
    if (document?.status === 'deleted' || page?.status === 'deleted' || ledger?.installed_document_version && !installing && (!document || !page)) state = 'deleted';
    else if (installing) state = 'installing';
    else if (!document && !page) state = 'update_available';
    // A legacy customized page has no trusted pre-edit baseline. Keep the conflict
    // until an explicit reconciliation records a new baseline.
    else if (ledger?.state === 'customized') state = 'customized';
    else if (ledger && (document?.current_version !== ledger.installed_document_version || !page || bundledPageHash(page) !== ledger.installed_page_hash)) state = 'customized';
    else if (!ledger) state = 'customized'; // Existing data without an install baseline cannot be assumed unchanged.
    else state = (ledger ? ledger.installed_hash === availableHash : sourceMatches) ? 'installed' : 'update_available';
    db.prepare(`INSERT INTO bundled_seed_entries
      (tenant_id,pack_key,entry_key,document_id,page_id,installed_hash,installed_document_version,installed_page_hash,
       available_hash,available_json,state,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(tenant_id,pack_key,entry_key) DO UPDATE SET
        available_hash=excluded.available_hash,available_json=excluded.available_json,state=excluded.state,updated_at=excluded.updated_at`)
      .run(...key, entry.documentId, entry.pageId, ledger?.installed_hash ?? (sourceMatches ? availableHash : null),
        ledger?.installed_document_version ?? document?.current_version ?? null,
        ledger?.installed_page_hash ?? (page ? bundledPageHash(page) : null), availableHash, availableJson, state, nowIso());
    if(entry.wiki){const json=JSON.stringify(entry.wiki);db.prepare('UPDATE bundled_seed_entries SET wiki_available_json=?,wiki_available_hash=? WHERE tenant_id=? AND pack_key=? AND entry_key=?').run(json,sha256(json),...key);}
    entryEvent(entry.tenantId,entry.packKey,entry.key,'discovered',ledger,
      db.prepare('SELECT * FROM bundled_seed_entries WHERE tenant_id=? AND pack_key=? AND entry_key=?').get(...key) as Row);
    return state === 'installing';
  });
}

export function completeBundledEntry(entry: BundledEntry): void {
  const db = getDb();
  const before = db.prepare('SELECT * FROM bundled_seed_entries WHERE tenant_id=? AND pack_key=? AND entry_key=?').get(entry.tenantId,entry.packKey,entry.key) as Row | undefined;
  const document = db.prepare('SELECT current_version FROM documents WHERE tenant_id=? AND id=?').get(entry.tenantId, entry.documentId);
  const page = db.prepare('SELECT * FROM materialized_pages WHERE tenant_id=? AND id=?').get(entry.tenantId, entry.pageId) as Row | undefined;
  if (!document || !page) throw new Error(`Incomplete bundled entry: ${entry.packKey}/${entry.key}`);
  db.prepare(`UPDATE bundled_seed_entries SET installed_hash=available_hash,source_baseline_json=available_json,installed_document_version=?,installed_page_hash=?,state='installed',updated_at=?
    WHERE tenant_id=? AND pack_key=? AND entry_key=? AND state='installing'`)
    .run(document.current_version, bundledPageHash(page), nowIso(), entry.tenantId, entry.packKey, entry.key);
  if(before?.state==='installing'&&entry.wiki){const json=JSON.stringify(entry.wiki);db.prepare('UPDATE bundled_seed_entries SET wiki_baseline_json=?,wiki_baseline_hash=?,wiki_baseline_access_json=? WHERE tenant_id=? AND pack_key=? AND entry_key=?')
    .run(json,sha256(json),JSON.stringify({security_label:page.security_label,evidence_ids:JSON.parse(page.evidence_ids_json)}),entry.tenantId,entry.packKey,entry.key);}
  entryEvent(entry.tenantId,entry.packKey,entry.key,'installed',before,
    db.prepare('SELECT * FROM bundled_seed_entries WHERE tenant_id=? AND pack_key=? AND entry_key=?').get(entry.tenantId,entry.packKey,entry.key) as Row);
}

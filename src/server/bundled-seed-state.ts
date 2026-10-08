import { getDb, transaction } from './db.js';
import { nowIso, sha256 } from './id.js';

interface BundledEntry {
  tenantId: string;
  packKey: string;
  key: string;
  documentId: string;
  pageId: string;
  title: string;
  markdown: string;
}
type Row = Record<string, any>;

function pageHash(page: Row): string {
  // Include editorial status and ACL, not only body/evidence. Startup must not publish a user's draft.
  return sha256(JSON.stringify([page.title, page.summary, page.body_json, page.evidence_ids_json,
    page.source_snapshot, page.category_id, page.status, page.security_label, page.stale]));
}

/** Startup installs new entries only. Updates are recorded for the explicit verification/apply path. */
export function beginBundledEntry(entry: BundledEntry): boolean {
  return transaction((db) => {
    const key = [entry.tenantId, entry.packKey, entry.key];
    const ledger = db.prepare('SELECT * FROM bundled_seed_entries WHERE tenant_id=? AND pack_key=? AND entry_key=?').get(...key) as Row | undefined;
    const document = db.prepare('SELECT * FROM documents WHERE tenant_id=? AND id=?').get(entry.tenantId, entry.documentId) as Row | undefined;
    const page = db.prepare('SELECT * FROM materialized_pages WHERE tenant_id=? AND id=?').get(entry.tenantId, entry.pageId) as Row | undefined;
    const availableJson = JSON.stringify({ title: entry.title, markdown: entry.markdown });
    const availableHash = sha256(availableJson);
    const sourceMatches = document?.content_hash === sha256(Buffer.from(entry.markdown)) && document?.title === entry.title;
    // Resume an interrupted FIRST install only. An explicit deletion always wins.
    const installing = !ledger && !document && !page || ledger?.state === 'installing' &&
      ledger.available_hash === availableHash && !page && (!document || document.status === 'published' && sourceMatches);
    let state: string;
    if (document?.status === 'deleted' || page?.status === 'deleted' || ledger && !installing && (!document || !page)) state = 'deleted';
    else if (installing) state = 'installing';
    else if (ledger && (document?.current_version !== ledger.installed_document_version || !page || pageHash(page) !== ledger.installed_page_hash)) state = 'customized';
    else if (!ledger && (!page || page.status !== 'published' || page.stale || page.generator_version !== `${entry.packKey}-pack@1`)) state = 'customized';
    else state = (ledger ? ledger.installed_hash === availableHash : sourceMatches) ? 'installed' : 'update_available';
    db.prepare(`INSERT INTO bundled_seed_entries
      (tenant_id,pack_key,entry_key,document_id,page_id,installed_hash,installed_document_version,installed_page_hash,
       available_hash,available_json,state,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(tenant_id,pack_key,entry_key) DO UPDATE SET
        available_hash=excluded.available_hash,available_json=excluded.available_json,state=excluded.state,updated_at=excluded.updated_at`)
      .run(...key, entry.documentId, entry.pageId, ledger?.installed_hash ?? (sourceMatches ? availableHash : null),
        ledger?.installed_document_version ?? document?.current_version ?? null,
        ledger?.installed_page_hash ?? (page ? pageHash(page) : null), availableHash, availableJson, state, nowIso());
    return state === 'installing';
  });
}

export function completeBundledEntry(entry: BundledEntry): void {
  const db = getDb();
  const document = db.prepare('SELECT current_version FROM documents WHERE tenant_id=? AND id=?').get(entry.tenantId, entry.documentId);
  const page = db.prepare('SELECT * FROM materialized_pages WHERE tenant_id=? AND id=?').get(entry.tenantId, entry.pageId) as Row | undefined;
  if (!document || !page) throw new Error(`Incomplete bundled entry: ${entry.packKey}/${entry.key}`);
  db.prepare(`UPDATE bundled_seed_entries SET installed_hash=available_hash,installed_document_version=?,installed_page_hash=?,state='installed',updated_at=?
    WHERE tenant_id=? AND pack_key=? AND entry_key=? AND state='installing'`)
    .run(document.current_version, pageHash(page), nowIso(), entry.tenantId, entry.packKey, entry.key);
}

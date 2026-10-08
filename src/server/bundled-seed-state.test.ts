import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { config } from './config.js';
import { createApp } from './app.js';
import { getDb } from './db.js';
import { seedBundledWiki } from './bundled-wiki-seed.js';
import { stableId } from './id.js';

describe('bundled material lifecycle', () => {
  it('preserves edits, deletions, and original versions while recording available updates', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'paikp-pack-lifecycle-'));
    const originalRoot = config.rootDir;
    const key = `lifecycle-${crypto.randomUUID()}`;
    const collectionId = `col_${key}`;
    const folder = path.join(root, 'packs', key);
    fs.mkdirSync(folder, { recursive: true });
    const entries = ['edited', 'deleted', 'upstream'].map((name) => ({ key: name, title: `${name} ${key}`,
      markdown: `# ${name} ${key}\n\n## 개요\n\n점검 간격은 7일이다.\n` }));
    const writePack = () => fs.writeFileSync(path.join(folder, 'document-pack.json'), JSON.stringify({ format: 'document-pack@1',
      name: key, mode: 'import', collection_id: collectionId, security_label: 'public', documents: entries }));
    const seed = () => seedBundledWiki({ key, collectionId, collectionName: key, categoryId: `cat_${key}`,
      description: 'lifecycle fixture', domain: 'General', author: 'Lifecycle fixture' });
    const documentId = (name: string) => stableId('doc', `${config.defaultTenant}:${key}:${name}`);
    const pageId = (name: string) => stableId('page', `${config.defaultTenant}:${key}:${name}`);
    const headers = { 'x-principal-id': 'lifecycle-reviewer', 'x-clearance': 'public', 'x-collections': collectionId, 'x-roles': 'knowledge-curator' };
    const db = getDb();
    try {
      config.rootDir = root; writePack(); await seed();
      const app = createApp();
      const current = (await request(app).get('/api/v1/page-management').set(headers).expect(200)).body.pages.find((page: { id: string }) => page.id === pageId('edited'));
      await request(app).patch(`/api/v1/page-management/${pageId('edited')}`).set(headers).set('idempotency-key', crypto.randomUUID()).send({
        revision: current.revision, title: '사용자 편집', summary: '사용자 메모', sections: ['수정한 내용'], evidence_ids: current.evidence_ids,
      }).expect(200);
      await request(app).delete(`/api/v1/documents/${documentId('deleted')}`).set(headers).set('idempotency-key', crypto.randomUUID()).expect(200);
      entries[2].markdown = entries[2].markdown.replace('7일', '14일');
      entries.push({key:'new-topic',title:'추가 배포된 새 주제',markdown:'# 새 주제\n\n새 문서의 주장은 아직 검증하지 않았다.'});
      writePack();
      const snapshot = () => ({ pages: db.prepare('SELECT * FROM materialized_pages WHERE category_id=? ORDER BY id').all(`cat_${key}`),
        documents: db.prepare('SELECT * FROM documents WHERE collection_id=? ORDER BY id').all(collectionId) });
      const before = snapshot();
      await seed();
      const eventCount = () => Number(db.prepare('SELECT count(*) AS n FROM bundled_seed_events WHERE pack_key=?').get(key)!.n);
      const afterDiscovery = eventCount();
      await seed();
      expect(eventCount()).toBe(afterDiscovery);
      expect(snapshot()).toEqual(before);
      const states = db.prepare('SELECT entry_key,state FROM bundled_seed_entries WHERE pack_key=? ORDER BY entry_key').all(key);
      expect(states).toEqual([
        expect.objectContaining({ entry_key: 'deleted', state: 'deleted' }),
        expect.objectContaining({ entry_key: 'edited', state: 'customized' }),
        expect.objectContaining({ entry_key: 'new-topic', state: 'update_available' }),
        expect.objectContaining({ entry_key: 'upstream', state: 'update_available' }),
      ]);
      expect(db.prepare('SELECT id FROM documents WHERE id=?').get(documentId('new-topic'))).toBeUndefined();
      const packs=(await request(app).get('/api/v1/bundled-packs').set(headers).expect(200)).body.packs;
      expect(packs.find((pack:any)=>pack.key===key)).toMatchObject({total:4,updates:2,customized:1,deleted:1});
      const first=(await request(app).get(`/api/v1/bundled-packs/${key}/entries`).query({state:'update_available',limit:1}).set(headers).expect(200)).body;
      const second=(await request(app).get(`/api/v1/bundled-packs/${key}/entries`).query({state:'update_available',limit:1,cursor:first.cursor}).set(headers).expect(200)).body;
      expect(first.entries[0].entry_key).not.toBe(second.entries[0].entry_key);
      await request(app).get(`/api/v1/bundled-packs/${key}/entries`).query({state:'all',cursor:first.cursor}).set(headers).expect(400);
      const details=(await request(app).get(`/api/v1/bundled-packs/${key}/entries/upstream`).set(headers).expect(200)).body;
      expect(details.installed.normalized_content).toContain('7일');
      expect(details.current.normalized_content).toContain('7일');
      expect(details.available.markdown).toContain('14일');
      expect(details.history.length).toBeGreaterThan(1);
      const edited=(await request(app).get(`/api/v1/bundled-packs/${key}/entries/edited`).set(headers).expect(200)).body;
      expect(edited.page.status).toBe('draft'); expect(JSON.stringify(edited.page.body)).toContain('수정한 내용');
      await request(app).get('/api/v1/bundled-packs').set({...headers,'x-roles':'employee'}).expect(403);
      db.prepare("UPDATE documents SET security_label='restricted' WHERE id=?").run(documentId('upstream'));
      await request(app).get(`/api/v1/bundled-packs/${key}/entries/upstream`).set(headers).expect(404);
      db.prepare("UPDATE documents SET security_label='public' WHERE id=?").run(documentId('upstream'));
      // Upgrade an old installation without a ledger: existing edits must still survive.
      db.prepare('DELETE FROM bundled_seed_entries WHERE pack_key=?').run(key);
      await seed(); await seed();
      expect(snapshot()).toEqual(before);
      expect(db.prepare('SELECT state FROM bundled_seed_entries WHERE pack_key=? AND entry_key=?').get(key,'edited')!.state).toBe('customized');
    } finally { config.rootDir = originalRoot; }
  });
});

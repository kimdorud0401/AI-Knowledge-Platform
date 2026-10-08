import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, expect, it } from 'vitest';
import request from 'supertest';
import { config } from './config.js';
import { getDb, closeDb } from './db.js';
import { createApp } from './app.js';
import { seedBundledWiki } from './bundled-wiki-seed.js';
import { stableId } from './id.js';
import { previewBundledBatch, createBundledBatch, readBundledBatch, runBundledBatch, listBundledBatches } from './bundled-pack-batches.js';
import type { Principal } from '../shared/types.js';

const originalRoot = config.rootDir, folders: string[] = [];
afterEach(() => { config.rootDir = originalRoot; for (const folder of folders.splice(0)) fs.rmSync(folder, {recursive: true, force: true}); });
async function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'paikp-pack-batch-')); folders.push(root); config.rootDir = root;
  const key = `batch-${crypto.randomUUID()}`, collectionId = `col_${key}`, folder = path.join(root, 'packs', key);
  fs.mkdirSync(folder, {recursive: true});
  const entries = ['alpha', 'beta', 'gamma'].map(name => ({key: name, title: `${name} ${key}`, markdown: `# ${name} ${key}\n\n점검 간격은 7일이다.`}));
  const write = () => fs.writeFileSync(path.join(folder, 'document-pack.json'), JSON.stringify({format: 'document-pack@1', mode: 'import', name: key, collection_id: collectionId, security_label: 'public', documents: entries}));
  const seed = () => seedBundledWiki({key, collectionId, collectionName: key, categoryId: `cat_${key}`, description: 'Isolated batch fixture', domain: 'General', author: 'Fixture'});
  write(); await seed();
  entries.forEach(entry => {entry.markdown = entry.markdown.replace('7일', '14일');}); write(); await seed();
  const principal: Principal = {tenantId: config.defaultTenant, principalId: `reviewer-${crypto.randomUUID()}`, displayName: 'Reviewer', roles: ['knowledge-curator'], collectionIds: [collectionId], projectIds: [], clearance: 'public', locale: 'ko-KR'};
  const preview = (action = 'update_available', include_customized = false) => previewBundledBatch(principal, key, {action, include_customized});
  const make = (action = 'update_available', include_customized = false) => {
    const plan = preview(action, include_customized), input = {action, include_customized, revision: plan.revision, reason: '현재 자료와 배포 자료를 확인했습니다.', request_key: crypto.randomUUID()};
    return {input, batch: createBundledBatch(principal, key, input)};
  };
  const doc = (name: string) => stableId('doc', `${principal.tenantId}:${key}:${name}`), page = (name: string) => stableId('page', `${principal.tenantId}:${key}:${name}`);
  return {key, collectionId, entries, write, seed, principal, preview, make, doc, page};
}

it('binds preview contents and current permissions, preserving customized and deferred entries', async () => {
  const f = await fixture(), db = getDb(), before = f.preview();
  db.prepare("UPDATE materialized_pages SET summary='사용자가 수정한 메모' WHERE id=?").run(f.page('alpha'));
  db.prepare("UPDATE bundled_seed_entries SET reviewed_hash=available_hash WHERE pack_key=? AND entry_key='beta'").run(f.key);
  const plan = f.preview();
  expect(plan.items.map(item => [item.entry_key, item.action])).toEqual([['alpha', null], ['beta', null], ['gamma', 'update_source']]);
  expect(() => createBundledBatch(f.principal, f.key, {...f.make().input, request_key: crypto.randomUUID(), revision: before.revision})).toThrow('미리보기 이후');
  expect(() => previewBundledBatch({...f.principal, agent: {connectionId: 'x', credentialId: 'x', ownerId: 'x', scopes: ['knowledge:propose']}}, f.key, {action: 'update_available'})).toThrow('지식 관리자');
  const {batch, input} = f.make();
  expect(createBundledBatch(f.principal, f.key, input).id).toBe(batch.id);
  expect(() => createBundledBatch(f.principal, f.key, {...input, reason: '다른 처리 이유로 변경합니다.'})).toThrow('같은 요청 키');
  const result = await runBundledBatch(f.principal, f.key, batch.id);
  expect(result.counts).toEqual({applied: 1, skipped: 2, failed: 0, pending: 0});
  expect(db.prepare('SELECT current_version FROM documents WHERE id=?').get(f.doc('alpha'))!.current_version).toBe(1);
});

it('recovers the exact entry after a crash between its commit and saving batch progress, then resumes from disk', async () => {
  const f = await fixture(), {batch} = f.make(), db = getDb();
  db.exec("CREATE TEMP TRIGGER fail_batch_progress BEFORE UPDATE ON bundled_pack_batches BEGIN SELECT RAISE(ABORT,'interrupted progress save'); END");
  try {await expect(runBundledBatch(f.principal, f.key, batch.id, {limit: 1})).rejects.toThrow('interrupted progress save');}
  finally {db.exec('DROP TRIGGER fail_batch_progress');}
  expect(readBundledBatch(f.principal, f.key, batch.id).counts.pending).toBe(3);
  expect(db.prepare('SELECT current_version FROM documents WHERE id=?').get(f.doc('alpha'))!.current_version).toBe(2);
  const [first, repeated] = await Promise.all([runBundledBatch(f.principal, f.key, batch.id, {limit: 1}), runBundledBatch(f.principal, f.key, batch.id, {limit: 1})]);
  expect(first.counts.applied).toBe(1); expect(repeated).toEqual(first);
  closeDb();
  const resumed = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
    import {readBundledBatch, runBundledBatch} from './src/server/bundled-pack-batches.ts';
    import {closeDb} from './src/server/db.ts';
    const {principal, packKey, batchId} = JSON.parse(process.env.PAIKP_BATCH_TEST_REQUEST);
    const before = readBundledBatch(principal, packKey, batchId);
    const after = await runBundledBatch(principal, packKey, batchId);
    console.log(JSON.stringify({before: before.counts, after}));
    closeDb();
  `], {cwd: originalRoot, env: {...process.env, PAIKP_BATCH_TEST_REQUEST: JSON.stringify({principal: f.principal, packKey: f.key, batchId: batch.id})}, encoding: 'utf8', timeout: 15000, windowsHide: true});
  expect(resumed.status, resumed.stderr).toBe(0);
  const result = JSON.parse(resumed.stdout);
  expect(result.before.pending).toBe(2);
  const done = readBundledBatch(f.principal, f.key, batch.id);
  expect(done).toEqual(result.after);
  expect(done).toMatchObject({status: 'completed', counts: {applied: 3, pending: 0}});
  expect(getDb().prepare('SELECT count(*) AS n FROM document_versions WHERE document_id=?').get(f.doc('alpha'))!.n).toBe(2);
  expect(await runBundledBatch(f.principal, f.key, batch.id)).toEqual(done);
});

it('records a later edit as a failed item without overwriting it or hiding successful neighboring entries', async () => {
  const f = await fixture(), {batch} = f.make(), db = getDb();
  await runBundledBatch(f.principal, f.key, batch.id, {limit: 1});
  db.prepare("UPDATE materialized_pages SET body_json=?,status='draft' WHERE id=?").run(JSON.stringify({sections: ['사용자 조사 중 메모']}), f.page('beta'));
  const result = await runBundledBatch(f.principal, f.key, batch.id);
  expect(result).toMatchObject({status: 'needs_review', counts: {applied: 2, failed: 1, pending: 0}});
  expect(result.items.find(item => item.entry_key === 'beta')).toMatchObject({status: 'failed', error: {code: 'BUNDLED_REVISION_CONFLICT'}});
  expect(db.prepare('SELECT current_version FROM documents WHERE id=?').get(f.doc('beta'))!.current_version).toBe(1);
  expect(db.prepare('SELECT body_json FROM materialized_pages WHERE id=?').get(f.page('beta'))!.body_json).toContain('사용자 조사 중 메모');
});

it('installs new entries as drafts, deletes explicitly included edits and restores sources without publishing the preserved Wiki', async () => {
  const f = await fixture(), db = getDb();
  f.entries.push({key: 'later', title: '추가 학습 주제', markdown: '# 새 주제\n\n자료 검토는 별도로 수행한다.'}); f.write(); await f.seed();
  const install = f.make('install_missing'); await runBundledBatch(f.principal, f.key, install.batch.id);
  expect(db.prepare('SELECT status FROM materialized_pages WHERE id=?').get(f.page('later'))!.status).toBe('draft');
  db.prepare("UPDATE materialized_pages SET body_json=?,status='draft' WHERE id=?").run(JSON.stringify({sections: ['보존할 개인 메모']}), f.page('alpha'));
  expect(f.preview('delete_sources').items.find(item => item.entry_key === 'alpha')!.action).toBe(null);
  const deletion = f.make('delete_sources', true); expect((await runBundledBatch(f.principal, f.key, deletion.batch.id)).counts.applied).toBe(4);
  await f.seed();
  expect(db.prepare('SELECT status FROM documents WHERE id=?').get(f.doc('alpha'))!.status).toBe('deleted');
  expect(f.preview('update_available').items.every(item => !item.action)).toBe(true);
  const restore = f.make('restore_deleted'); expect((await runBundledBatch(f.principal, f.key, restore.batch.id)).counts.applied).toBe(4);
  expect(db.prepare('SELECT status,body_json,stale FROM materialized_pages WHERE id=?').get(f.page('alpha'))).toMatchObject({status: 'draft', stale: 1, body_json: JSON.stringify({sections: ['보존할 개인 메모']})});
});

it('hides stored batch titles from other owners and revoked scopes and rechecks access before resume', async () => {
  const f = await fixture(), {batch} = f.make(), other = {...f.principal, principalId: 'another-owner'};
  expect(() => readBundledBatch(other, f.key, batch.id)).toThrow('기록');
  expect(listBundledBatches(other, f.key).batches).toEqual([]);
  const restricted = {...f.principal, collectionIds: ['unrelated']};
  expect(() => readBundledBatch(restricted, f.key, batch.id)).toThrow('찾을 수 없습니다');
  expect(listBundledBatches(restricted, f.key).batches).toEqual([]);
  await expect(runBundledBatch(restricted, f.key, batch.id)).rejects.toMatchObject({status: 404});
  expect(readBundledBatch(f.principal, f.key, batch.id).counts.pending).toBe(3);
  const db = getDb(); db.prepare("UPDATE documents SET security_label='restricted' WHERE id=?").run(f.doc('alpha'));
  expect(f.preview().items.map(item => item.entry_key)).toEqual(['beta', 'gamma']);
});

it('validates the complete REST preview, create, read and bounded resume contract', async () => {
  const f = await fixture(), app = createApp(), base = `/api/v1/bundled-packs/${f.key}/batches`;
  const headers = {'x-principal-id': f.principal.principalId, 'x-roles': 'knowledge-curator', 'x-collections': f.collectionId, 'x-clearance': 'public'};
  await request(app).post(`${base}/preview`).set({...headers, 'x-roles': 'employee'}).send({action: 'delete_sources'}).expect(403);
  await request(app).post(`${base}/preview`).set(headers).send({action: 'update_available', include_customized: true}).expect(400);
  const plan = (await request(app).post(`${base}/preview`).set(headers).send({action: 'update_available'}).expect(200)).body;
  const body = {action: 'update_available', revision: plan.revision, reason: '원문 비교와 처리 대상을 확인했습니다.', request_key: crypto.randomUUID()};
  const batch = (await request(app).post(base).set(headers).send(body).expect(201)).body;
  await request(app).post(`${base}/${batch.id}/run`).set(headers).send({limit: 100}).expect(400);
  const progress = (await request(app).post(`${base}/${batch.id}/run`).set(headers).send({limit: 1}).expect(200)).body;
  expect(progress.counts).toMatchObject({applied: 1, pending: 2});
  expect((await request(app).get(`${base}/${batch.id}`).set(headers).expect(200)).body).toEqual(progress);
  expect((await request(app).get(base).set(headers).expect(200)).body.batches[0].id).toBe(batch.id);
});

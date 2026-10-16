import {afterEach, expect, it, vi} from 'vitest';
import {EventEmitter} from 'node:events';
import {config} from './config.js';
import {getDb} from './db.js';
import {id} from './id.js';
import {AuthorizationService} from './authz.js';
import {appendAudit} from './audit.js';
import {searchKnowledgeAsync, closeSearchWorkers} from './search-service.js';

const state = vi.hoisted(() => ({workers: [] as any[]}));
vi.mock('node:child_process', async importOriginal => ({...await importOriginal<typeof import('node:child_process')>(),
  fork: () => new class extends EventEmitter {
    input: unknown;
    constructor() {super(); state.workers.push(this);}
    send(input: unknown) {this.input = input;}
    referenced = true;
    ref() {this.referenced = true;} unref() {this.referenced = false;}
    kill() {this.emit('exit', 0); return true;}
  },
}));
const original = config.searchWorkers;
afterEach(async () => {await closeSearchWorkers(); state.workers.length = 0; config.searchWorkers = original; vi.useRealTimers();});
function scope() {
  config.searchWorkers = 1;
  return AuthorizationService.resolveScope({tenantId: id('tenant'), principalId: 'reader', displayName: 'Reader',
    roles: ['employee'], collectionIds: ['collection'], projectIds: [], clearance: 'internal', locale: 'ko-KR'});
}
const response = {results: [], total: 0};
it('bounds parallelism and permits unrelated audit writes while a read is running', async () => {
  const access = scope(), first = searchKnowledgeAsync('one', access), second = searchKnowledgeAsync('two', access);
  expect(state.workers).toHaveLength(1); expect(state.workers[0].input.query).toBe('one');
  appendAudit({tenantId: access.tenantId, principalId: 'reader', action: 'search', resourceType: 'query', correlationId: 'trace', details: {}});
  state.workers[0].emit('message', {response}); await expect(first).resolves.toEqual(response);
  expect(state.workers[0].input.query).toBe('two'); state.workers[0].emit('message', {response}); await expect(second).resolves.toEqual(response);
});
it('withholds in-flight results after an ACL revision or source validity deadline', async () => {
  const access = scope(), pending = searchKnowledgeAsync('policy', access);
  getDb().prepare("INSERT INTO resource_acl(tenant_id,resource_type,resource_id,principal_id,source_account,connector_id,permission,created_at,updated_at) VALUES(?,'document','doc','reader','source','connector','read','2026-01-01',?)")
    .run(access.tenantId, new Date().toISOString());
  state.workers[0].emit('message', {response}); await expect(pending).rejects.toMatchObject({code: 'SEARCH_REVISION_CHANGED'});
  const expired = searchKnowledgeAsync('policy', access);
  state.workers[0].emit('message', {response, expiresAt: Date.now() - 1}); await expect(expired).rejects.toMatchObject({code: 'SEARCH_REVISION_CHANGED'});
});
it('recovers from a worker failure and enforces a deadline for queued requests', async () => {
  vi.useFakeTimers(); const access = scope(), failed = searchKnowledgeAsync('one', access), next = searchKnowledgeAsync('two', access);
  state.workers[0].emit('error', new Error('worker failed')); await expect(failed).rejects.toMatchObject({code: 'SEARCH_UNAVAILABLE'});
  expect(state.workers).toHaveLength(2);
  const checked = expect(next).rejects.toMatchObject({code: 'SEARCH_TIMEOUT'});
  await vi.advanceTimersByTimeAsync(15000); await checked;
});
it('limits the queue and rejects a stale pagination error without a synchronous fallback', async () => {
  const access = scope(), first = searchKnowledgeAsync('policy', access, {cursor: 'old'});
  state.workers[0].emit('message', {error: {code: 'CURSOR_INVALID', status: 400}});
  await expect(first).rejects.toMatchObject({code: 'CURSOR_INVALID', status: 400});
  const pending = Array.from({length: 200}, () => searchKnowledgeAsync('policy', access).catch(error => error.code));
  await expect(searchKnowledgeAsync('overflow', access)).rejects.toMatchObject({code: 'SEARCH_BUSY', status: 429});
  await closeSearchWorkers(); expect(await Promise.all(pending)).toEqual(Array(200).fill('SEARCH_UNAVAILABLE'));
});
it('keeps an idle worker referenced until its shutdown completes', async () => {
  const pending = searchKnowledgeAsync('policy', scope());
  const worker = state.workers[0];
  worker.emit('message', {response}); await pending; expect(worker.referenced).toBe(false);
  worker.kill = () => {expect(worker.referenced).toBe(true); queueMicrotask(() => worker.emit('exit', 0)); return true;};
  await closeSearchWorkers();
});

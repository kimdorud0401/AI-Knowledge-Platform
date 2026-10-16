import {fork, type ChildProcess} from 'node:child_process';
import {config} from './config.js';
import {getDb} from './db.js';
import {ensureOntologyBaseline} from './ontology.js';
import {KnowledgeSelectionError} from './knowledge-selection.js';
import {assertTenantActive} from './tenant-access.js';
import {getActiveLocalAccount} from './local-auth.js';
import {agentConnectionPrincipal} from './agent-auth.js';
import {AuthorizationService} from './authz.js';
import type {EffectiveScope, SearchResponse} from '../shared/types.js';
import type {SearchAdapterOptions} from './adapters.js';

type Job = {input: {query: string; scope: EffectiveScope; options: SearchAdapterOptions};
  resolve: (value: SearchResponse) => void; reject: (error: Error) => void; revision: string; timer: NodeJS.Timeout};
type Slot = {worker: ChildProcess; job?: Job; peakRss?: number};
const slots: Slot[] = [], queue: Job[] = [];
const failure = (code = 'SEARCH_UNAVAILABLE', status = 503) => new KnowledgeSelectionError(code, '검색 처리 중 자료·권한이 변경되었거나 요청이 많습니다. 잠시 후 다시 검색하세요.', status);
const revision = (scope: EffectiveScope) => {
  assertTenantActive(scope.tenantId);
  if (config.authMode === 'local') {
    const principal = scope.aclPrincipalId && scope.principalId.startsWith('agent:')
      ? agentConnectionPrincipal(scope.tenantId, scope.principalId.slice(6)) : getActiveLocalAccount(scope.tenantId, scope.principalId);
    if (!principal || AuthorizationService.resolveScope(principal).aclFingerprint !== scope.aclFingerprint) throw failure('SEARCH_SCOPE_CHANGED', 403);
  }
  return JSON.stringify([getDb().prepare('SELECT revision FROM graph_search_revisions WHERE tenant_id=?').get(scope.tenantId)?.revision || 0,
    getDb().prepare('SELECT revision FROM search_read_revisions WHERE tenant_id=?').get(scope.tenantId)?.revision || 0,
    config.authMode, config.oidcIssuer, config.oidcAudience]);
};
function remove(slot: Slot) {
  const at = slots.indexOf(slot); if (at >= 0) slots.splice(at, 1);
  slot.worker.kill();
}
function dispatch() {
  while (queue.length) {
    let slot = slots.find(value => !value.job);
    if (!slot && slots.length < config.searchWorkers) {
      const source = import.meta.url.endsWith('.ts');
      // Separate processes avoid SQLite's shared allocator contention between JavaScript threads.
      slot = {worker: fork(new URL(source ? './search-worker.ts' : './search-worker.js', import.meta.url), [], {
        env: {...process.env, PAIKP_SEARCH_CHILD: '1'}, stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
        execArgv: [...(process.platform === 'win32' ? ['--no-maglev'] : []), ...(source ? ['--import', 'tsx'] : [])],
      })};
      const current = slot; slots.push(current);
      current.worker.on('message', message => {
        const {response, expiresAt, error, rss} = message as {response?: SearchResponse; expiresAt?: number; rss?: number; error?: {code: string; status: number}};
        current.peakRss = Math.max(current.peakRss || 0, rss || 0);
        const job = current.job; if (!job) return;
        current.job = undefined; clearTimeout(job.timer); current.worker.unref(); current.worker.channel?.unref();
        try {
          if (error) throw failure(error.code, error.status);
          if (!response) throw failure();
          if (revision(job.input.scope) !== job.revision || expiresAt != null && Date.now() >= expiresAt) throw failure('SEARCH_REVISION_CHANGED', 409);
          job.resolve(response);
        } catch (cause) {job.reject(cause instanceof Error ? cause : failure());}
        dispatch();
      });
      const stopped = () => {
        if (!slots.includes(current)) return;
        if (current.job) {clearTimeout(current.job.timer); current.job.reject(failure()); current.job = undefined;}
        remove(current); dispatch();
      };
      current.worker.on('error', stopped); current.worker.on('exit', stopped);
    }
    if (!slot) return;
    slot.job = queue.shift()!; slot.worker.ref(); slot.worker.channel?.ref(); slot.worker.send(slot.job.input);
  }
}
export async function searchKnowledgeAsync(query: string, scope: EffectiveScope, options: SearchAdapterOptions = {}): Promise<SearchResponse> {
  ensureOntologyBaseline(scope.tenantId);
  if (!config.searchWorkers || queue.length + slots.filter(slot => slot.job).length >= 200) throw failure('SEARCH_BUSY', 429);
  return new Promise((resolve, reject) => {
    const job: Job = {input: {query, scope, options}, resolve, reject, revision: revision(scope), timer: setTimeout(() => {
      const waiting = queue.indexOf(job); if (waiting >= 0) queue.splice(waiting, 1);
      const slot = slots.find(value => value.job === job); if (slot) {slot.job = undefined; remove(slot);}
      reject(failure('SEARCH_TIMEOUT')); dispatch();
    }, 15000)};
    queue.push(job); dispatch();
  });
}
export async function closeSearchWorkers() {
  for (const job of [...queue.splice(0), ...slots.flatMap(slot => slot.job ? [slot.job] : [])]) {clearTimeout(job.timer); job.reject(failure());}
  const workers = slots.splice(0).map(slot => slot.worker);
  await Promise.all(workers.map(worker => new Promise<void>(resolve => {
    worker.ref(); worker.channel?.ref();
    worker.once('exit', () => resolve()); if (!worker.kill()) resolve();
  })));
}
export const searchWorkerMemory = () => slots.reduce((sum, slot) => sum + (slot.peakRss || 0), 0);

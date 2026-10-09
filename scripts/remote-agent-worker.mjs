#!/usr/bin/env node
// A pull worker for a user-configured Agent adapter. Task input never selects a command.
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function readJson(filename, missing = null) {
  try { return JSON.parse(await fs.readFile(filename, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT' && missing !== null) return missing; throw error; }
}
async function saveJson(filename, value) {
  await fs.mkdir(path.dirname(filename), { recursive: true });
  const temp = `${filename}.${randomUUID()}.tmp`;
  try {
    const file = await fs.open(temp, 'wx', 0o600);
    try { await file.writeFile(JSON.stringify(value)); await file.sync(); } finally { await file.close(); }
    await fs.rename(temp, filename);
    if (process.platform !== 'win32') { const directory = await fs.open(path.dirname(filename), 'r'); try { await directory.sync(); } finally { await directory.close(); } }
  }
  finally { await fs.unlink(temp).catch((error) => { if (error.code !== 'ENOENT') throw error; }); }
}
async function lock(filename) {
  await fs.mkdir(path.dirname(filename), { recursive: true });
  try { await fs.writeFile(filename, JSON.stringify({ pid: process.pid }), { flag: 'wx', mode: 0o600 }); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const saved = await readJson(filename);
    if (!Number.isSafeInteger(saved.pid) || saved.pid < 1) throw new Error('Invalid worker lock. Inspect the state and lock files before restarting.');
    try { process.kill(saved.pid, 0); throw new Error('Another worker is using this state file.'); }
    catch (probe) { if (probe.code !== 'ESRCH') throw probe; }
    // Do not race other restarting processes to unlink and take over a stale lock.
    throw new Error('Worker lock is stale. Confirm that the old worker has stopped, then remove only its .lock file. Keep the journal.');
  }
}
function stopChild(child) {
  if (!child.pid || child.exitCode !== null) return;
  if (process.platform === 'win32') {
    const kill = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    kill.on('error', () => child.kill());
  } else { try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); } }
}
function runAdapter(command, input, cwd, signal, environment) {
  if (signal.aborted) return Promise.reject(new Error('Delegation stopped before the adapter started.'));
  return new Promise((resolve, reject) => {
    const child = spawn(command[0], command.slice(1), { cwd, shell: false, windowsHide: true, detached: process.platform !== 'win32',
      stdio: ['pipe','pipe','pipe'], env: { ...process.env, ...environment } });
    const chunks = []; let size = 0, failure;
    const stop = () => { failure = new Error('Delegation stopped; external effects, if any, require review.'); stopChild(child); };
    signal.addEventListener('abort', stop, { once: true });
    if (signal.aborted) stop();
    child.stdout.on('data', (chunk) => {
      size += chunk.length;
      if (size > 1_000_000) { failure = new Error('Adapter result exceeds 1 MB.'); stopChild(child); }
      else chunks.push(chunk);
    });
    // Agent stderr may contain credentials or source content; never forward it to logs or task results.
    child.stderr.resume();
    child.stdin.on('error', () => {});
    child.on('error', () => { failure = new Error('Cannot start the configured Agent adapter.'); });
    child.on('close', (code) => {
      signal.removeEventListener('abort', stop);
      if (failure) reject(failure);
      else if (code !== 0) reject(new Error(`Agent adapter exited with code ${code}. External effects require review.`));
      else { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(new Error('Agent adapter must return exactly one JSON result.')); } }
    });
    child.stdin.end(JSON.stringify(input));
  });
}

export async function runWorker(configPath, { once = false, signal = new AbortController().signal } = {}) {
  const filename = path.resolve(configPath), base = path.dirname(filename), configuration = await readJson(filename);
  const url = new URL(configuration.server_url);
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/' || !['https:','http:'].includes(url.protocol)
    || url.protocol === 'http:' && !['127.0.0.1','localhost','[::1]'].includes(url.hostname)) throw new Error('server_url must be an HTTPS origin (HTTP is allowed only on loopback for local testing).');
  if (!/^exec_[A-Za-z0-9_-]+$/u.test(configuration.executor_id || '')) throw new Error('executor_id is required.');
  if (!Array.isArray(configuration.command) || !configuration.command.length || configuration.command.some((part) => typeof part !== 'string' || !part)) throw new Error('command must be a fixed executable and argument array.');
  if (typeof configuration.credentials_file !== 'string' || !configuration.credentials_file || typeof configuration.state_file !== 'string' || !configuration.state_file) throw new Error('credentials_file and state_file are required.');
  const credentialPath = path.resolve(base, configuration.credentials_file), statePath = path.resolve(base, configuration.state_file);
  const paths = [filename, credentialPath, statePath, `${statePath}.lock`, `${statePath}.last-result`].map(value => process.platform === 'win32' ? value.toLowerCase() : value);
  if (new Set(paths).size !== paths.length) throw new Error('Configuration, credential, journal, lock and receipt paths must be distinct.');
  const identity = { server_url: url.origin, executor_id: configuration.executor_id };
  await lock(`${statePath}.lock`);
  try {
    let credentials = await readJson(credentialPath), refreshing;
    async function refresh() {
      if (!credentials.refresh_token) throw new Error('The access token has expired. Replace the credential file.');
      const response = await fetch(`${url.origin}/auth/agent/token`, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ grant_type: 'refresh_token', refresh_token: credentials.refresh_token }), redirect: 'error', signal: AbortSignal.timeout(10000) });
      if (!response.ok) throw new Error('Credential refresh failed; issue a new Agent connection.');
      const next = await response.json();
      if (!next.access_token || !next.refresh_token) throw new Error('Invalid credential refresh response.');
      // Refresh tokens are single-use. Do not retry an uncertain refresh response.
      await saveJson(credentialPath, next); credentials = next;
    }
    async function post(action, body) {
      if (!credentials.access_token) throw new Error('The credential file has no access_token.');
      if (credentials.access_expires_at && Date.parse(credentials.access_expires_at) < Date.now() + 30000) {
        if (!refreshing) refreshing = refresh().finally(() => { refreshing = undefined; });
        await refreshing;
      }
      const response = await fetch(`${url.origin}/api/v1/agent-executors/${identity.executor_id}/${action}`, { method: 'POST', redirect: 'error',
        headers: { authorization: `Bearer ${credentials.access_token}`, 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(10000) });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) { const error = new Error(`Worker request failed (${response.status}, ${result.code || 'HTTP_ERROR'}).`); error.status = response.status; error.code = result.code; throw error; }
      return result;
    }
    let state = await readJson(statePath, { ...identity, phase: 'idle' });
    if (state.server_url !== identity.server_url || state.executor_id !== identity.executor_id) throw new Error('State file belongs to a different server or executor.');
    do {
      if (signal.aborted) break;
      if (state.phase === 'idle') {
        state = { ...identity, phase: 'claiming', claim_key: randomUUID() }; await saveJson(statePath, state);
      }
      if (state.phase === 'claiming') {
        // A network error preserves this claim key for the next process invocation.
        const response = await post('claim', { claim_key: state.claim_key });
        if (!response.task) {
          state = { ...identity, phase: 'idle' }; await saveJson(statePath, state);
          if (once) return { status: 'idle' };
          await delay(5000); continue;
        }
        if (response.task.status !== 'running') {
          state = { ...identity, phase: 'idle' }; await saveJson(statePath, state);
          if (once) return { status: response.task.status };
          continue;
        }
        state = { ...state, phase: 'assigned', task: response.task }; await saveJson(statePath, state);
      }
      if (state.phase === 'executing') {
        state = { ...state, phase: 'completed', result: { outcome: 'failed', summary: 'Worker process was interrupted. Inspect external effects before submitting a new job.', artifacts: [] } };
        await saveJson(statePath, state);
      }
      if (state.phase === 'assigned') {
        const fields = { task_id: state.task.task_id, claim_key: state.claim_key };
        await post('heartbeat', fields);
        // Persist BEFORE starting a command; a crash never causes an automatic second execution.
        state = { ...state, phase: 'executing' }; await saveJson(statePath, state);
        const controller = new AbortController(), stop = () => controller.abort();
        signal.addEventListener('abort', stop, { once: true });
        if (signal.aborted) controller.abort();
        let stopped = false, heartbeat;
        const timer = setInterval(() => {
          if (heartbeat || stopped) return;
          heartbeat = post('heartbeat', fields).catch(() => { stopped = true; controller.abort(); }).finally(() => { heartbeat = undefined; });
        }, 15000);
        let result;
        try {
          result = await runAdapter(configuration.command, { ...state.task, server_url: url.origin }, configuration.cwd ? path.resolve(base, configuration.cwd) : base, controller.signal,
            { PAIKP_AGENT_CREDENTIALS_FILE: credentialPath, PAIKP_AGENT_SERVER_URL: url.origin });
        } catch (error) { result = { outcome: 'failed', summary: error.message, artifacts: [] }; }
        finally { clearInterval(timer); signal.removeEventListener('abort', stop); if (heartbeat) await heartbeat; }
        state = { ...state, phase: 'completed', result }; await saveJson(statePath, state);
      }
      if (state.phase !== 'completed') throw new Error('Unknown worker journal state. Inspect the state file.');
      const body = { task_id: state.task.task_id, claim_key: state.claim_key, result: state.result };
      let response;
      try { response = await post('complete', body); }
      catch (error) {
        // An expired/cancelled lease is final. Keep a local receipt for inspection; never run the adapter again.
        if (error.status !== 409 || error.code !== 'DELEGATION_STOPPED') throw error;
        response = { status: 'stopped', task_id: state.task.task_id };
      }
      await saveJson(`${statePath}.last-result`, { ...identity, ...body, response });
      state = { ...identity, phase: 'idle' }; await saveJson(statePath, state);
      if (once) return response;
    } while (!signal.aborted);
    return { status: 'stopped' };
  } finally { await fs.unlink(`${statePath}.lock`); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2), index = argv.indexOf('--config');
  if (index < 0 || !argv[index + 1]) { process.stderr.write('Usage: node scripts/remote-agent-worker.mjs --config worker.json [--once]\n'); process.exitCode = 1; }
  else {
    const controller = new AbortController();
    process.on('SIGINT', () => controller.abort()); process.on('SIGTERM', () => controller.abort());
    runWorker(argv[index + 1], { once: argv.includes('--once'), signal: controller.signal })
      .then((result) => { process.stdout.write(`${JSON.stringify(result)}\n`); })
      .catch(() => { process.stderr.write('Worker stopped. Check credentials, executor status and the local state file before restarting. No job was automatically replayed.\n'); process.exitCode = 1; });
  }
}

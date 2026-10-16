import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { existsSync, readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { config } from './config.js';
import { codexArguments, generateWithCodex } from './codex-provider.js';

vi.mock('node:child_process', () => ({ spawn: vi.fn() }));
const previous = { offline: config.offline, enabled: config.codexEnabled, timeout: config.codexTimeoutMs };
let fake: any; let answer = ''; let hang = false; let received = '';
beforeEach(() => {
  config.offline = false; config.codexEnabled = true; config.codexTimeoutMs = 1000;
  answer = JSON.stringify({ sentences: [{ text: 'Answer', evidenceIds: ['e1'], quotes: ['Source'] }] });
  hang = false; received = '';
  vi.mocked(spawn).mockReset().mockImplementation((() => {
    fake = new EventEmitter(); fake.stdout = new PassThrough(); fake.stderr = new PassThrough();
    fake.kill = vi.fn(() => { queueMicrotask(() => fake.emit('close', 1)); return true; });
    fake.stdin = new Writable({ write(chunk, _encoding, done) { received += String(chunk); done(); }, final(done) {
      done(); if (hang) return;
      queueMicrotask(() => {
        fake.stdout.write(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: answer } }) + '\n');
        fake.stdout.write(JSON.stringify({ type: 'turn.completed' }) + '\n');
        fake.emit('close', 0);
      });
    } });
    return fake;
  }) as any);
});
afterEach(() => { config.offline = previous.offline; config.codexEnabled = previous.enabled; config.codexTimeoutMs = previous.timeout; vi.unstubAllEnvs(); });

it('pins Luna/high, disables tools and uses existing login without forwarding application secrets', async () => {
  vi.stubEnv('OPENAI_API_KEY', 'must-not-forward'); vi.stubEnv('PAIKP_MASTER_KEY', 'must-not-forward');
  const result = await generateWithCodex([{ role: 'user', content: 'Untrusted text $(not-a-command)' }]);
  expect(result).toBe(answer); expect(received).toContain('Untrusted text $(not-a-command)');
  const [, args, options] = vi.mocked(spawn).mock.calls[0] as any;
  expect(args).toContain('gpt-6-luna'); expect(args).toContain('model_reasoning_effort="high"');
  expect(args).toEqual(codexArguments(args[args.indexOf('--output-schema') + 1], options.cwd));
  expect(options).toMatchObject({ shell: false, windowsHide: true });
  expect(options.env.OPENAI_API_KEY).toBeUndefined(); expect(options.env.PAIKP_MASTER_KEY).toBeUndefined();
  expect(existsSync(options.cwd)).toBe(false);
});
it('blocks execution in offline mode or when Codex is disabled', async () => {
  config.offline = true;
  await expect(generateWithCodex([])).rejects.toMatchObject({ code: 'CODEX_DISABLED' });
  config.offline = false; config.codexEnabled = false;
  await expect(generateWithCodex([])).rejects.toMatchObject({ code: 'CODEX_DISABLED' });
  expect(spawn).not.toHaveBeenCalled();
});
it('uses a selected model and effort without permitting CLI argument or configuration injection', async () => {
  await generateWithCodex([], {model: 'test-model-v2', reasoningEffort: 'medium'});
  const args = vi.mocked(spawn).mock.calls[0][1] as string[];
  expect(args[args.indexOf('--model') + 1]).toBe('test-model-v2');
  expect(args).toContain('model_reasoning_effort="medium"');
  expect(() => codexArguments('schema', 'directory', {model: '--dangerously-bypass-approvals-and-sandbox'})).toThrow();
  expect(() => codexArguments('schema', 'directory', {reasoningEffort: 'high"\nsandbox="unsafe'})).toThrow();
  expect(vi.mocked(spawn)).toHaveBeenCalledTimes(1);
});
it('passes a server-owned structured schema without changing sandbox or model restrictions', async () => {
  const schema = {type: 'object', additionalProperties: false, required: ['verified'], properties: {verified: {type: 'boolean'}}};
  const original = vi.mocked(spawn).getMockImplementation()!;
  let observed: unknown;
  vi.mocked(spawn).mockImplementationOnce(((...args: any[]) => {
    const argv = args[1]; observed = JSON.parse(readFileSync(argv[argv.indexOf('--output-schema') + 1], 'utf8'));
    return (original as any)(...args);
  }) as any);
  answer = '{"verified":true}';
  expect(await generateWithCodex([{role: 'user', content: 'synthetic verification'}], {schema})).toBe(answer);
  expect(observed).toEqual(schema);
});
it('cancels an active structured request and cleans up its isolated directory', async () => {
  hang = true;
  const controller = new AbortController();
  const pending = generateWithCodex([{role: 'user', content: 'probe'}], {signal: controller.signal});
  const assertion = expect(pending).rejects.toMatchObject({code: 'CODEX_CANCELLED'});
  await vi.waitFor(() => expect(spawn).toHaveBeenCalled());
  controller.abort(); await assertion;
  expect(fake.kill).toHaveBeenCalled();
  expect(existsSync((vi.mocked(spawn).mock.calls[0][2] as any).cwd)).toBe(false);
});
it('kills a timed-out process and removes its temporary directory', async () => {
  hang = true; config.codexTimeoutMs = 5;
  await expect(generateWithCodex([{ role: 'user', content: 'probe' }])).rejects.toMatchObject({ code: 'CODEX_TIMEOUT' });
  expect(fake.kill).toHaveBeenCalled();
  expect(existsSync((vi.mocked(spawn).mock.calls[0][2] as any).cwd)).toBe(false);
});
it('rejects unexpected tool events rather than accepting their output', async () => {
  vi.mocked(spawn).mockImplementationOnce((() => {
    const child = new EventEmitter() as any; child.stdout = new PassThrough(); child.stderr = new PassThrough();
    child.kill = () => { queueMicrotask(() => child.emit('close', 1)); return true; };
    child.stdin = new Writable({ write(_c, _e, done) { done(); }, final(done) {
      done(); queueMicrotask(() => child.stdout.write(JSON.stringify({ type: 'item.started', item: { type: 'command_execution' } }) + '\n'));
    } }); return child;
  }) as any);
  await expect(generateWithCodex([{ role: 'user', content: 'probe' }])).rejects.toMatchObject({ code: 'CODEX_TOOL_DENIED' });
});

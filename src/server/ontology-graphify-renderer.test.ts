import { beforeEach, expect, it, vi } from 'vitest';
import { graphifyInput, renderOntologyGraph } from './ontology-graphify.js';

const run = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', () => ({ execFile: run }));
const callbacks: Array<(error: Error | null, output: string) => void> = [];
const input = graphifyInput({ classes: ['A'] }, { id: 'pack', name: '한글', version: '1' });
const output = JSON.stringify({ html: '<!DOCTYPE html><p>graph</p>', graph: input, version: '0.9.92', unlinked_relations: 0 });
beforeEach(() => {
  callbacks.length = 0;
  run.mockReset().mockImplementation((_file, _args, _options, callback) => {
    callbacks.push(callback);
    return { stdin: { on: vi.fn(), end: vi.fn() } };
  });
});

it('bounds concurrent renders and releases slots after failure', async () => {
  const first = renderOntologyGraph(input), second = renderOntologyGraph(input);
  const failure = expect(first).rejects.toMatchObject({ status: 503, code: 'GRAPHIFY_UNAVAILABLE' });
  await expect(renderOntologyGraph(input)).rejects.toMatchObject({ status: 429 });
  callbacks[0](new Error('sensitive child diagnostic'), '');
  callbacks[1](null, output);
  await failure; await second;
  const next = renderOntologyGraph(input);
  callbacks[2](null, output);
  expect((await next).graph.nodes).toHaveLength(1);
});
it('does not pass service secrets and rejects inconsistent child output', async () => {
  vi.stubEnv('PAIKP_MASTER_KEY', 'never-pass-this');
  try {
    const rendering = renderOntologyGraph(input);
    const failure = expect(rendering).rejects.toMatchObject({ status: 502 });
    const options = run.mock.calls[0][2];
    expect(options.env).not.toHaveProperty('PAIKP_MASTER_KEY');
    expect(options).toMatchObject({ windowsHide: true, timeout: 20000, maxBuffer: 12 * 1024 * 1024 });
    expect(run.mock.calls[0][1][0]).toBe('-I');
    callbacks[0](null, JSON.stringify({ html: '<!DOCTYPE html>', version: '0.9.92', graph: { nodes: [], links: [] } }));
    await failure;
  } finally { vi.unstubAllEnvs(); }
});
it('does not start cancelled or oversized work', async () => {
  const abort = new AbortController(); abort.abort();
  await expect(renderOntologyGraph(input, abort.signal)).rejects.toMatchObject({ code: 'GRAPHIFY_CANCELLED' });
  const large = { ...input, nodes: [{ ...input.nodes[0], description: 'x'.repeat(2 * 1024 * 1024) }] };
  await expect(renderOntologyGraph(large)).rejects.toMatchObject({ status: 422 });
  expect(run).not.toHaveBeenCalled();
});

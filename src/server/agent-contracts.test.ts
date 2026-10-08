import { beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from './app.js';
import { getDb } from './db.js';
import { seedIfEmpty } from './seed.js';
import { ingestDocument } from './ingest.js';
import { adapterRegistry } from './adapters.js';
import { buildContextPackAsync, estimateContextTokens } from './context-pack.js';
import { AuthorizationService } from './authz.js';
import { answerQuestion } from './search.js';

const app = createApp();
const headers = { 'x-principal-id': 'contract-reviewer', 'x-clearance': 'confidential',
  'x-collections': 'col_product,col_policies', 'x-roles': 'employee,knowledge-curator' };
const principal = { tenantId: 'acme', principalId: headers['x-principal-id'], displayName: 'Reviewer', roles: ['employee'],
  collectionIds: ['col_product', 'col_policies'], projectIds: ['prj_atlas', 'prj_portable'], clearance: 'confidential' as const, locale: 'ko-KR' };
const currentScope = () => AuthorizationService.resolveScope(principal);
async function rpc(name: string, args: Record<string, unknown>, overrides = {}) {
  return (await request(app).post('/mcp').set({ ...headers, ...overrides }).send({ jsonrpc: '2.0', id: crypto.randomUUID(),
    method: 'tools/call', params: { name, arguments: args } }).expect(200)).body;
}
function data(response: any) { expect(response.error, JSON.stringify(response.error)).toBeUndefined(); return response.result.structuredContent.data; }
beforeAll(seedIfEmpty);

describe('Agent contracts from the feature review', () => {
  it('compares exactly the requested versions through MCP and REST, and can read the historical source', async () => {
    const title = `Version comparison ${crypto.randomUUID()}`;
    const input = { tenantId: 'acme', principalId: principal.principalId, collectionId: 'col_product',
      filename: 'versions.md', mimeType: 'text/markdown', title, securityLabel: 'internal' as const };
    const first = await ingestDocument({ ...input, buffer: Buffer.from(`# ${title}\n\n점검 간격은 7일이다.\n\n끝.`) });
    await ingestDocument({ ...input, documentId: first.documentId, buffer: Buffer.from(`# ${title}\n\n점검 간격은 14일이다.\n\n끝.`) });
    const args = { left: { document_id: first.documentId, version: 1 }, right: { document_id: first.documentId, version: 2 } };
    const comparison = data(await rpc('document.compare_versions', args));
    expect(comparison.left).toMatchObject({ document_id: first.documentId, version: 1 });
    expect(comparison.right).toMatchObject({ document_id: first.documentId, version: 2 });
    expect(comparison.diff.removed.join('\n')).toContain('7일');
    expect(comparison.diff.added.join('\n')).toContain('14일');
    expect(comparison).not.toHaveProperty('answer');
    const rest = await request(app).post('/api/v1/documents/compare').set(headers).send(args).expect(200);
    expect(rest.body).toEqual(comparison);
    const resource = await request(app).post('/mcp').set(headers).send({ jsonrpc: '2.0', id: 1,
      method: 'resources/read', params: { uri: comparison.sources[0].resource_uri } }).expect(200);
    expect(JSON.parse(resource.body.result.contents[0].text).normalized_content).toContain('7일');
    const missing = await rpc('document.compare_versions', { ...args, right: { document_id: first.documentId, version: 99 } });
    expect(missing.error.data).toMatchObject({ code: 'RESOURCE_NOT_FOUND', status: 404 });
    const denied = await rpc('document.compare_versions', args, { 'x-collections': 'col_policies' });
    expect(denied.error.data).toMatchObject({ code: 'RESOURCE_NOT_FOUND', status: 404 });
    expect((await rpc('document.compare_versions', { left: 'bad', right: args.right })).error.data.code).toBe('INVALID_ARGUMENT');
  });

  it('persists honest compacted packs, preserves the original, and rejects budgets that cannot fit', async () => {
    const original = data(await rpc('agent.build_context_pack', { objective: '개인정보 보존', token_budget: 8000 }));
    const compact = data(await rpc('agent.compact_context_pack', { context_pack_id: original.context_pack_id, token_budget: 1600 }));
    expect(compact.context_pack_id).not.toBe(original.context_pack_id);
    expect(compact.provenance.refreshed_from).toBe(original.context_pack_id);
    expect(compact.token_budget.used).toBe(estimateContextTokens(compact));
    expect(compact.token_budget.used).toBeLessThanOrEqual(1600);
    const saved = await request(app).get(`/api/v1/context-packs/${compact.context_pack_id}`).set(headers).expect(200);
    expect(saved.body).toEqual(compact);
    const old = await request(app).get(`/api/v1/context-packs/${original.context_pack_id}`).set(headers).expect(200);
    expect(old.body).toEqual(original);
    const evidence = new Set(compact.evidence.map((item: any) => item.evidence_id));
    for (const name of ['facts', 'claims', 'decisions', 'hypotheses', 'rules', 'relationships']) {
      expect(compact[name].every((item: any) => item.evidence_ids.every((ref: string) => evidence.has(ref)))).toBe(true);
      expect(compact.sections[name].included).toBe(compact[name].length);
    }
    const tooSmall = await rpc('agent.compact_context_pack', { context_pack_id: original.context_pack_id, token_budget: 400 });
    expect(tooSmall.error.data).toMatchObject({ code: 'CONTEXT_BUDGET_TOO_SMALL', status: 422 });
    expect((await rpc('agent.build_context_pack', { objective: '검사', token_budget: 32000 })).error.data.code).toBe('INVALID_ARGUMENT');
  });

  it('enforces collection scope even when a model returns evidence and entities outside that scope', async () => {
    const marker = `scopeproof${crypto.randomUUID().replaceAll('-', '')}`;
    await ingestDocument({ tenantId: 'acme', principalId: principal.principalId, collectionId: 'col_policies', title: marker,
      filename: 'scope.md', mimeType: 'text/markdown', buffer: Buffer.from(`# ${marker}\n\n이 정책의 점검 간격은 7일이다.`), securityLabel: 'internal' });
    const wrong = answerQuestion(marker, currentScope());
    expect(wrong.evidence.length).toBeGreaterThan(0);
    const restore = adapterRegistry.override('model', 'mis-scoped-fixture', { answer: async () => wrong });
    try {
      const pack = data(await rpc('agent.build_context_pack', { objective: '개인정보 보존 기간', token_budget: 5000,
        scope: { collection_id: 'col_product' } }));
      expect(pack.scope.collection_id).toBe('col_product');
      for (const evidence of pack.evidence) expect(getDb().prepare('SELECT collection_id FROM documents WHERE id=?').get(evidence.document_id)?.collection_id).toBe('col_product');
      for (const entity of Object.values(pack.entities).flat() as any[]) {
        const found = getDb().prepare(`SELECT d.collection_id FROM entities n JOIN evidence e ON e.id=n.evidence_id JOIN documents d ON d.id=e.document_id WHERE n.id=?`).get(entity.entity_id);
        expect(found?.collection_id).toBe('col_product');
      }
      const unknown = await rpc('agent.build_context_pack', { objective: '검사', scope: { ignored_filter: 'col_policies' } });
      expect(unknown.error.data.code).toBe('INVALID_ARGUMENT');
    } finally { restore(); }
  });

  it('validates budgets before making a model call', async () => {
    let calls = 0;
    const restore = adapterRegistry.override('model', 'budget-fixture', { answer: async () => { calls++; throw new Error('must not call'); } });
    try {
      await expect(buildContextPackAsync(currentScope(), { objective: '검사', tokenBudget: 32000 })).rejects.toMatchObject({ code: 'CONTEXT_BUDGET_INVALID' });
      expect(calls).toBe(0);
    } finally { restore(); }
  });
});

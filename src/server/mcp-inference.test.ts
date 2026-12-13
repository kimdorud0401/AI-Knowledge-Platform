import { expect, it } from 'vitest';
import type { Principal } from '../shared/types.js';
import { AuthorizationService } from './authz.js';
import { getDb } from './db.js';
import { id, nowIso } from './id.js';
import { ingestDocument } from './ingest.js';
import { callTool } from './mcp.js';
import { applyOntologyPackImport } from './ontology.js';

const tool = 'graph.get_neighborhood';

async function fixture() {
  const tenantId = id('tenant'), collectionId = id('collection'), package_id = id('pack');
  const principal: Principal = { tenantId, principalId: 'reader', displayName: 'Reader', roles: ['platform-admin'],
    collectionIds: [collectionId], projectIds: [], clearance: 'internal', locale: 'ko-KR' };
  const db = getDb();
  applyOntologyPackImport(tenantId, 'reader', package_id, collectionId, {
    relation_types: [{ name: 'LINK', label: '연결', transitive: true, conflictsWith: 'BLOCK' }, { name: 'BLOCK' }],
  }, true);
  async function source(text: string) {
    const doc = await ingestDocument({ tenantId, principalId: 'reader', collectionId,
      title: text, filename: 'facts.md', mimeType: 'text/markdown', buffer: Buffer.from(text + ' 자료'.repeat(200)) });
    return String(db.prepare('SELECT id FROM evidence WHERE document_id=?').get(doc.documentId)!.id);
  }
  const first = await source('첫 연결'), second = await source('두 번째 연결');
  const root = id('entity'), middle = id('entity'), end = id('entity');
  for (const key of [root, middle, end]) {
    db.prepare(`INSERT INTO entities(id,tenant_id,name,type,evidence_id,created_at,updated_at)
      VALUES(?,?,?,'System',?,?,?)`).run(key, tenantId, key, first, nowIso(), nowIso());
  }
  function edge(from: string, to: string, type: string, anchor: string) {
    const key = id('edge');
    db.prepare(`INSERT INTO relations(id,tenant_id,source_id,target_id,type,label,confidence,status,extractor_version,evidence_id,created_at)
      VALUES(?,?,?,?,?, 'test',1,'approved','manual',?,?)`).run(key, tenantId, from, to, type, anchor, nowIso());
    return key;
  }
  const a = edge(root, middle, 'LINK', first), b = edge(middle, end, 'LINK', second);
  const call = (name: string, args: object) => callTool(name, { ...args }, principal, AuthorizationService.resolveScope(principal));
  const inspect = (args = {}) => call(tool, { entity_id: root, package_id, include_inference: true, ...args });
  return { root, end, first, second, a, b, db, edge, call, inspect, package_id };
}

it('adds direct and transitive proofs to the unchanged graph only on request', async () => {
  const f = await fixture();
  const graph = (await f.call(tool, { entity_id: f.root })).data;
  expect(graph).not.toHaveProperty('inference');
  const response = await f.inspect();
  expect(response.data).toMatchObject(graph as object);
  expect(response.data).toMatchObject({ inference: { ontology_version: expect.stringContaining(f.package_id),
    items: [{ rule: 'direct', explanation: expect.stringContaining('직접') },
      { rule: 'transitive', explanation: expect.stringContaining('추이'), target_id: f.end, valid_to: null,
        premises: [{ id: f.a, evidence_ids: [f.first] }, { id: f.b, evidence_ids: [f.second] }] }] } });
});

it('returns only bounded evidence citations for displayed proofs and honors include_evidence', async () => {
  const f = await fixture();
  const response = await f.inspect({ max_results: 1 });
  expect(response.evidence).toMatchObject([{ evidence_id: f.first, quote: expect.stringContaining('첫 연결'),
    resource_uri: expect.stringMatching(/^pkp:/) }]);
  const [citation] = response.evidence as Record<string, string>[];
  expect(citation.quote.length).toBeLessThanOrEqual(240);
  expect(citation).not.toHaveProperty('content');
  expect(citation).not.toHaveProperty('tenant_id');
  expect(response.data).toMatchObject({ inference: { truncated: true, items: [{ rule: 'direct' }] } });
  expect(response.warnings).toContainEqual(expect.stringContaining('한도'));
  const omitted = await f.inspect({ include_evidence: false });
  expect(omitted.evidence).toEqual([]);
  expect(JSON.stringify(omitted)).not.toContain('첫 연결');
});

it('marks conflicting conclusions and explains missing evidence as unknown after withdrawal', async () => {
  const f = await fixture();
  f.edge(f.root, f.end, 'BLOCK', f.second);
  expect((await f.inspect()).data).toMatchObject({ inference: { items: expect.arrayContaining([
    expect.objectContaining({ target_id: f.end, conflict: true, explanation: expect.stringContaining('상충') }),
  ]) } });
  f.db.prepare("UPDATE evidence SET security_label='restricted' WHERE id=?").run(f.second);
  const scoped = await f.inspect();
  expect(JSON.stringify(scoped)).not.toContain(f.second);
  expect(JSON.stringify(scoped)).not.toContain(f.end);
  f.db.prepare("UPDATE relations SET superseded=1 WHERE id=?").run(f.a);
  expect(await f.inspect()).toMatchObject({ data: { inference: { items: [] } },
    warnings: expect.arrayContaining([expect.stringContaining('미확인')]), evidence: [] });
});

it('withholds stored explanations from run history when a premise or the pack is withdrawn', async () => {
  const f = await fixture();
  const { run_id } = (await f.call('run.start', {})).data as { run_id: string };
  const history = async () => JSON.stringify(await f.call('run.status', { run_id }));
  await f.inspect({ run_id });
  expect(await history()).toContain(f.end);
  f.db.prepare('UPDATE relations SET superseded=1 WHERE id=?').run(f.b);
  expect(await history()).not.toContain(f.end);
  f.db.prepare('UPDATE relations SET superseded=0 WHERE id=?').run(f.b);
  f.db.prepare("UPDATE ontology_packs SET status='paused' WHERE id=?").run(f.package_id);
  expect(await history()).not.toContain(f.end);
  await expect(f.inspect()).rejects.toMatchObject({ code: 'ONTOLOGY_PACK_NOT_FOUND', status: 404 });
});

it('cites each visible source once and hides alternate proofs beyond the requested depth', async () => {
  const f = await fixture();
  f.edge(f.root, f.end, 'LINK', f.first);
  const full = await f.inspect();
  expect(full.data).toMatchObject({ inference: { truncated: false, items: expect.arrayContaining([
    expect.objectContaining({ target_id: f.end, rule: 'direct', alternative_proofs: [
      expect.objectContaining({ rule: 'transitive', premises: [expect.objectContaining({ id: f.a }),
        expect.objectContaining({ id: f.b })], evidence_ids: [f.first, f.second] }),
    ] }),
  ]) } });
  expect(full.evidence).toMatchObject([{ evidence_id: f.first }, { evidence_id: f.second }]);

  const shallow = await f.inspect({ max_depth: 1 });
  expect(shallow.data).toMatchObject({ inference: { truncated: true, items: expect.arrayContaining([
    expect.objectContaining({ target_id: f.end, rule: 'direct' }),
  ]) } });
  const { inference } = shallow.data as { inference: unknown };
  expect(JSON.stringify(inference)).not.toContain('alternative_proofs');
  expect(JSON.stringify(inference)).not.toContain(f.second);
  expect(shallow.evidence).toMatchObject([{ evidence_id: f.first }]);
});

it('hides saved alternate proofs after access changes while keeping the current direct conclusion', async () => {
  const f = await fixture();
  f.edge(f.root, f.end, 'LINK', f.first);
  const { run_id } = (await f.call('run.start', {})).data as { run_id: string };
  const history = async () => JSON.stringify(await f.call('run.status', { run_id }));
  await f.inspect({ run_id, include_evidence: false });
  expect(await history()).toContain('alternative_proofs');

  f.db.prepare("UPDATE evidence SET security_label='restricted' WHERE id=?").run(f.second);
  expect(await history()).not.toContain(f.end);
  const current = await f.inspect();
  expect(current.data).toMatchObject({ inference: { items: expect.arrayContaining([
    expect.objectContaining({ target_id: f.end, rule: 'direct' }),
  ]) } });
  expect(JSON.stringify(current)).not.toContain(f.second);
});

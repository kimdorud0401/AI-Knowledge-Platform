import request from 'supertest';
import { expect, it } from 'vitest';
import { createApp } from './app.js';
import { AuthorizationService } from './authz.js';
import { callTool } from './mcp.js';
import { getDb } from './db.js';
import { id, nowIso } from './id.js';

const app = createApp();
const start = '2020-01-01T00:00:00.000Z';
const end = '2021-01-01T00:00:00.000Z';

function fixture() {
  const db = getDb(), tenant = id('tenant');
  const headers = { 'x-tenant-id': tenant, 'x-principal-id': 'reader', 'x-roles': 'employee', 'x-clearance': 'internal' };
  function node() {
    const key = id('entity');
    db.prepare(`INSERT INTO entities(id,tenant_id,name,type,security_label,created_at,updated_at)
      VALUES(?,?,?,'System','internal',?,?)`).run(key, tenant, key, nowIso(), nowIso());
    return key;
  }
  const source = node(), target = node();
  function edge(from: string, to: string, key = id('edge')) {
    db.prepare(`INSERT INTO relations(id,tenant_id,source_id,target_id,type,label,confidence,status,extractor_version,security_label,created_at)
      VALUES(?,?,?,?,'LINK','test',1,'approved','manual','internal',?)`).run(key, tenant, from, to, nowIso());
    return key;
  }
  const principal = { tenantId: tenant, principalId: 'reader', displayName: 'Reader', roles: ['employee'], collectionIds: [], projectIds: [], clearance: 'internal' as const, locale: 'ko' };
  const mcp = (options: object) => callTool('graph.find_path', { from_entity_id: source, to_entity_id: target, ...options }, principal, AuthorizationService.resolveScope(principal), id('trace'));
  const path = (options: object) => request(app).get('/api/v1/graph/path').set(headers).query({ source, target, ...options });
  return { db, headers, source, target, node, edge, path, mcp };
}

it('includes the start and excludes the end of the validity interval in related impact', async () => {
  const { db, headers, source, target, edge } = fixture();
  db.prepare('UPDATE relations SET valid_from=?, valid_to=? WHERE id=?').run(start, end, edge(source, target));
  const impact = async (as_of: string) =>
    (await request(app).get('/api/v1/impact/' + source).set(headers).query({ as_of }).expect(200)).body;
  expect(await impact(start)).toMatchObject({ impacted: [{ id: target }] });
  expect(await impact(end)).toMatchObject({ impacted: [], edges: [] });
});

it('excludes superseded relations even with an explicit as_of inside their validity interval', async () => {
  const { db, headers, source, target, edge } = fixture();
  db.prepare('UPDATE relations SET superseded=1, valid_to=? WHERE id=?').run(end, edge(source, target));
  const impact = await request(app).get('/api/v1/impact/' + source).set(headers).query({ as_of: start }).expect(200);
  expect(impact.body).toMatchObject({ impacted: [], edges: [] });
});

it('allows explicit reads only before known supersession, even when validity is open-ended', async () => {
  const { db, headers, source, target, edge, path } = fixture();
  const relation = edge(source, target);
  const supersede = db.prepare('UPDATE relations SET superseded=1, superseded_at=? WHERE id=?');
  const impact = async (as_of?: string) =>
    (await request(app).get('/api/v1/impact/' + source).set(headers).query({ as_of }).expect(200)).body;
  const before = '2020-12-31T23:59:59.999Z';
  supersede.run(end, relation);
  expect(await impact(before)).toMatchObject({ impacted: [{ id: target }] });
  expect(await impact(end)).toMatchObject({ impacted: [], edges: [] });
  expect((await path({ as_of: before }).expect(200)).body.path.edges).toMatchObject([{ id: relation }]);
  expect((await path({ as_of: end }).expect(200)).body.path).toBeNull();

  supersede.run('invalid', relation);
  expect(await impact(before)).toMatchObject({ impacted: [], edges: [] });
  supersede.run('2099-01-01T00:00:00.000Z', relation);
  expect(await impact()).toMatchObject({ impacted: [], edges: [] });
  expect((await path({}).expect(200)).body.path).toBeNull();
});

it('uses the same relation window at every hop of HTTP and MCP path searches', async () => {
  const { db, source, target, node, edge, path, mcp } = fixture();
  const middle = node();
  edge(source, middle);
  db.prepare('UPDATE relations SET valid_from=?, valid_to=? WHERE id=?').run(start, end, edge(target, middle));
  const found = { nodes: [{ id: source }, { id: middle }, { id: target }] };
  expect((await path({ as_of: start }).expect(200)).body).toMatchObject({ path: found, complete_within_depth: true });
  expect((await path({ as_of: end }).expect(200)).body).toMatchObject({ path: null, complete_within_depth: true });
  await path({ as_of: 'bad date' }).expect(400);
  expect(await mcp({ as_of: start })).toMatchObject({ data: found });
  expect(await mcp({ as_of: end })).toMatchObject({ data: null });
  await expect(mcp({ as_of: 'bad date' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
});

it('distinguishes budget exhaustion from no path on HTTP and MCP and includes the source in the cap', async () => {
  const { source, target, node, edge, path, mcp } = fixture();
  const middle = node();
  edge(source, middle);
  edge(middle, target);
  expect((await path({ max_nodes: 2 }).expect(200)).body).toMatchObject({
    path: null, complete_within_depth: false, truncation_reasons: ['node_limit'],
  });
  expect(await mcp({ max_nodes: 2 })).toMatchObject({ data: null, warnings: ['node_limit'] });
  expect((await path({ max_nodes: 3 }).expect(200)).body.path.nodes).toHaveLength(3);
  expect((await path({ max_nodes: 2, depth: 1 }).expect(200)).body).toMatchObject({ path: null, complete_within_depth: true });
  await path({ max_nodes: 1025 }).expect(400);
  await expect(mcp({ max_nodes: 0 })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
});

it('limits readable relation inspections even for duplicate edges and skips inaccessible links', async () => {
  const { db, source, target, node, edge, path, mcp } = fixture();
  const other = node();
  const first = edge(source, other, id('a'));
  edge(source, other, id('b'));
  edge(source, target, id('c'));
  expect((await path({ max_relations: 2 }).expect(200)).body).toMatchObject({
    path: null, complete_within_depth: false, truncation_reasons: ['relation_scan_limit'],
  });
  expect(await mcp({ max_relations: 2 })).toMatchObject({ data: null, warnings: ['relation_scan_limit'] });
  db.prepare("UPDATE relations SET security_label='restricted' WHERE id=?").run(first);
  expect((await path({ max_relations: 2 }).expect(200)).body.path.nodes).toHaveLength(2);
  await path({ max_relations: 5001 }).expect(400);
});

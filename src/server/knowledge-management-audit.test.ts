import { beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from './app.js';
import { decideApproval } from './approvals.js';
import { AuthorizationService } from './authz.js';
import { getDb } from './db.js';
import { getGraph } from './graph.js';
import { id, nowIso } from './id.js';
import { callTool, readResource, ToolError } from './mcp.js';
import { seedIfEmpty } from './seed.js';
import { searchKnowledge } from './search.js';
import { getEffectiveOntology, proposeOntologyExtension } from './ontology.js';
import type { Principal } from '../shared/types.js';

const app = createApp();
const token = crypto.randomUUID().replaceAll('-', '').slice(0, 12);

function principal(principalId: string, roles: string[], collections: string[], clearance: Principal['clearance']): Principal {
  return { tenantId: 'acme', principalId, displayName: principalId, roles, collectionIds: collections,
    projectIds: ['prj_atlas', 'prj_portable'], clearance, locale: 'ko-KR' };
}

function headers(value: Principal): Record<string, string> {
  return { 'x-tenant-id': value.tenantId, 'x-principal-id': value.principalId,
    'x-roles': value.roles.join(','), 'x-collections': value.collectionIds.join(','),
    'x-projects': value.projectIds.join(','), 'x-clearance': value.clearance };
}

beforeAll(async () => { await seedIfEmpty(); });

describe('LLM Wiki and graph management audit', () => {
  it('never returns stored model credentials and validates control-plane fields', async () => {
    const admin = principal(`model_admin_${token}`, ['employee', 'knowledge-admin'], ['col_product'], 'restricted');
    const modelId = `mdl_audit_${token}`;
    await request(app).post('/api/v1/models').set(headers(admin)).set('idempotency-key', `model-${token}`).send({
      id: modelId, name: `Audit model ${token}`, kind: 'llm', endpoint: 'https://models.example.test/v1',
      credential_ref: `secret-${token}`, data_policy: 'no-training', health: 'healthy', status: 'active',
    }).expect(201);
    const listed = await request(app).get('/api/v1/models').set(headers(admin)).expect(200);
    const model = listed.body.models.find((item: { id: string }) => item.id === modelId);
    expect(model).toMatchObject({ credential_configured: true, kind: 'llm', status: 'active' });
    expect(model).not.toHaveProperty('credential_ref');
    expect(model).not.toHaveProperty('credential_key_version');
    await request(app).patch(`/api/v1/models/${modelId}`).set(headers(admin))
      .send({ status: 'disabled' }).expect(400);
    const disabled = await request(app).patch(`/api/v1/models/${modelId}`).set(headers(admin))
      .set('idempotency-key', `disable-${token}`).send({ status: 'disabled' }).expect(200);
    expect(disabled.body).toMatchObject({ id: modelId, health: 'healthy', status: 'disabled' });
    await request(app).patch(`/api/v1/models/${modelId}`).set(headers(admin))
      .set('idempotency-key', `disable-${token}`).send({ status: 'disabled' })
      .expect('idempotency-replayed', 'true').expect(200);
    await request(app).post('/api/v1/models').set(headers(admin)).set('idempotency-key', `invalid-${token}`).send({
      name: 'Invalid model', kind: 'chat', endpoint: 'https://models.example.test/v1',
    }).expect(400);
  });

  it('binds generated Wiki visibility to live evidence scope and invalidates deleted evidence', async () => {
    const curator = principal(`wiki_curator_${token}`, ['employee', 'knowledge-curator'], ['col_security'], 'restricted');
    const reviewer = principal(`wiki_reviewer_${token}`, ['employee'], ['col_security'], 'restricted');
    const outsider = principal(`wiki_outsider_${token}`, ['employee'], ['col_product'], 'restricted');
    const marker = `restrictedWiki${token}`;
    const uploaded = await request(app).post('/api/v1/documents').set(headers(curator))
      .field('collection_id', 'col_security').field('security_label', 'restricted').field('title', marker)
      .attach('file', Buffer.from(`# ${marker}\n\n${marker} is the approved operational control with traceable evidence.`), `${marker}.md`)
      .expect(201);
    const curatorScope = AuthorizationService.resolveScope(curator);
    const draft = await callTool('wiki.generate_draft', { objective: marker }, curator, curatorScope);
    const pageId = String((draft.data as Record<string, unknown>).page_id);
    const stored = getDb().prepare('SELECT security_label, status FROM materialized_pages WHERE id = ?').get(pageId) as Record<string, unknown>;
    expect(stored).toMatchObject({ security_label: 'restricted', status: 'draft' });
    const publish = await callTool('wiki.publish', { draft_id: pageId }, curator, curatorScope);
    const approvalId = String((publish.data as Record<string, unknown>).approval_id);
    decideApproval('acme', approvalId, reviewer, 'approved', 'Evidence and access scope reviewed', id('trc'));
    expect(readResource(curatorScope, `pkp://wiki/${pageId}`)).toMatchObject({ id: pageId, status: 'published' });

    const outsiderScope = AuthorizationService.resolveScope(outsider);
    const search = await callTool('wiki.search', { query: marker }, outsider, outsiderScope);
    expect(search.data).toEqual([]);
    expect(readResource(outsiderScope, `pkp://wiki/${pageId}`)).toBeNull();
    const pages = await request(app).get('/api/v1/pages').set(headers(outsider)).expect(200);
    expect(pages.body.pages.some((page: { id: string }) => page.id === pageId)).toBe(false);
    expect(searchKnowledge(marker, outsiderScope, { type: 'wiki' }).results).toEqual([]);
    expect(searchKnowledge(marker, curatorScope, { type: 'wiki' }).results.map((item) => item.id)).toContain(pageId);
    const evidenceId = String((draft.data as Record<string, unknown>).evidence_ids &&
      ((draft.data as Record<string, unknown>).evidence_ids as string[])[0]);
    await request(app).get(`/api/v1/evidence/${evidenceId}`).set(headers(outsider)).expect(404);
    await request(app).get(`/api/v1/evidence/${evidenceId}`).set(headers(curator)).expect(200);
    const derivedId = id('ent'), alias = `protectedalias${token}`, timestamp = nowIso();
    getDb().prepare(`INSERT INTO entities
      (id, tenant_id, type, name, aliases_json, status, summary, security_label, evidence_id, created_at, updated_at)
      VALUES (?, 'acme', 'Project', ?, ?, 'published', '', 'internal', ?, ?, ?)`)
      .run(derivedId, marker, JSON.stringify([alias]), evidenceId, timestamp, timestamp);
    getDb().prepare('INSERT INTO entity_aliases (tenant_id, entity_id, alias, normalized_alias) VALUES (?, ?, ?, ?)')
      .run('acme', derivedId, alias, alias.toLocaleLowerCase());
    const hiddenSearch = searchKnowledge(alias, outsiderScope);
    expect(hiddenSearch.plan.entityIds).not.toContain(derivedId);
    expect(hiddenSearch.plan.expandedTerms).not.toContain(marker);
    expect(hiddenSearch.results.some((item) => item.id === derivedId)).toBe(false);
    await request(app).get(`/api/v1/entities/${derivedId}`).set(headers(outsider)).expect(404);
    const hiddenEntities = await callTool('entity.search', { query: marker }, outsider, outsiderScope);
    expect(JSON.stringify(hiddenEntities.data)).not.toContain(derivedId);
    // A page status change must invalidate a warm search result even without a document update.
    getDb().prepare("UPDATE materialized_pages SET status = 'rework' WHERE id = ?").run(pageId);
    expect(searchKnowledge(marker, curatorScope, { type: 'wiki' }).results).toEqual([]);
    getDb().prepare("UPDATE materialized_pages SET status = 'published' WHERE id = ?").run(pageId);

    await request(app).delete(`/api/v1/documents/${uploaded.body.documentId}`).set(headers(curator)).expect(200);
    expect(readResource(curatorScope, `pkp://wiki/${pageId}`)).toBeNull();
    const staleSearch = await callTool('wiki.search', { query: marker }, curator, curatorScope);
    expect((staleSearch.data as Array<{ id: string }>).some((page) => page.id === pageId)).toBe(false);
  });

  it('rejects a mismatched ontology change before applying the approved proposal', async () => {
    const admin = principal(`binding_admin_${token}`, ['platform-admin'], ['col_product'], 'restricted');
    const reviewer = principal(`binding_reviewer_${token}`, ['knowledge-admin'], ['col_product'], 'restricted');
    const className = `ReviewBinding${token}`;
    proposeOntologyExtension('acme', admin, { description: 'Test binding class', classes: [className] }, id('trc'));
    const proposal = proposeOntologyExtension('acme', admin, {
      description: 'Remove binding class', classes: [className], change_kind: 'removal',
    }, id('trc'));
    const approvalId = String(proposal.approval_id);
    decideApproval('acme', approvalId, reviewer, 'approved', 'Reviewed removal', id('trc'));
    const version = getEffectiveOntology('acme').version;
    await expect(callTool('ontology.apply_change', { change_id: 'wrong-change', approval_id: approvalId },
      admin, AuthorizationService.resolveScope(admin))).rejects.toMatchObject({ code: 'ONTOLOGY_APPROVAL_BINDING_MISMATCH' });
    expect(getEffectiveOntology('acme').version).toBe(version);
    expect(getDb().prepare('SELECT status FROM approvals WHERE id = ?').get(approvalId)?.status).toBe('approved');
  });

  it('refuses evidence-free drafts and excludes candidate relations from the readable graph', async () => {
    const curator = principal(`graph_curator_${token}`, ['employee', 'knowledge-curator'], ['col_product'], 'restricted');
    const scope = AuthorizationService.resolveScope(curator);
    await expect(callTool('wiki.generate_draft', { objective: `missing-${crypto.randomUUID()}` }, curator, scope))
      .rejects.toMatchObject<ToolError>({ code: 'PAGE_EVIDENCE_REQUIRED' });

    const sourceId = id('ent'), targetId = id('ent'), timestamp = nowIso();
    for (const [entityId, name] of [[sourceId, 'Candidate source'], [targetId, 'Candidate target']]) {
      getDb().prepare(`INSERT INTO entities
        (id, tenant_id, type, name, aliases_json, status, summary, security_label, created_at, updated_at)
        VALUES (?, 'acme', 'Project', ?, '[]', 'published', '', 'internal', ?, ?)`)
        .run(entityId, `${name} ${token}`, timestamp, timestamp);
    }
    const relationId = id('rel');
    getDb().prepare(`INSERT INTO relations
      (id, tenant_id, source_id, target_id, type, label, confidence, status, extractor_version, security_label, created_at)
      VALUES (?, 'acme', ?, ?, 'USES', 'uses', 0.5, 'candidate', 'audit@1', 'internal', ?)`)
      .run(relationId, sourceId, targetId, timestamp);
    expect(getGraph(scope, { rootId: sourceId }).edges).toEqual([]);
    getDb().prepare("UPDATE relations SET status = 'approved' WHERE id = ?").run(relationId);
    expect(getGraph(scope, { rootId: sourceId }).edges.map((edge) => edge.id)).toContain(relationId);
    const outward = await callTool('graph.traverse', {
      start_entity_ids: [sourceId], relation_types: ['USES'], direction: 'out', max_depth: 2,
    }, curator, scope);
    expect((outward.data as { nodes: Array<{ id: string }> }).nodes.map((node) => node.id))
      .toEqual(expect.arrayContaining([sourceId, targetId]));
    const inward = await callTool('graph.traverse', {
      start_entity_ids: [sourceId], relation_types: ['USES'], direction: 'in', max_depth: 2,
    }, curator, scope);
    expect((inward.data as { nodes: Array<{ id: string }> }).nodes.map((node) => node.id)).toEqual([sourceId]);
  });
});

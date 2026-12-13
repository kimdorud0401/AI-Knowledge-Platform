import { beforeAll, describe, expect, it } from 'vitest';
import { AuthorizationService } from './authz.js';
import { decideApproval, getApproval } from './approvals.js';
import { getDb } from './db.js';
import { id, nowIso } from './id.js';
import { ingestDocument } from './ingest.js';
import { recordStatement } from './knowledge.js';
import { callTool, getToolCatalog } from './mcp.js';
import {
  applyOntologyPackImport, assertOntologyEntity, assertOntologyRelation, createOntologyPack, expandQueryWithOntology,
  getEffectiveOntology, listOntologyPacks, proposeOntologyExtension,
  validateOntologyPayload,
} from './ontology.js';
import { buildQueryPlan, invalidateSearchCache, searchKnowledge } from './search.js';
import type { Principal } from '../shared/types.js';

const token = crypto.randomUUID().replaceAll('-', '').slice(0, 12);
const tenantId = `test_ontology_search_${token}`;
const collectionId = `col_ontology_search_${token}`;
const principal: Principal = {
  tenantId, principalId: `curator_${token}`, displayName: 'Ontology curator',
  roles: ['employee', 'knowledge-curator'], collectionIds: [collectionId], projectIds: [],
  clearance: 'restricted', locale: 'ko-KR',
};

beforeAll(() => {
  const timestamp = nowIso();
  getDb().prepare('INSERT OR IGNORE INTO tenants (id, name, created_at) VALUES (?, ?, ?)')
    .run(tenantId, tenantId, timestamp);
  getDb().prepare(`INSERT OR IGNORE INTO collections (id, tenant_id, name, description, updated_at)
    VALUES (?, ?, ?, '', ?)`).run(collectionId, tenantId, collectionId, timestamp);
});

describe('ontology-driven retrieval and write enforcement', () => {
  it('honors case-insensitive relation overlays and approved ownership domains', () => {
    const pack = id('override_pack');
    applyOntologyPackImport(tenantId,'fixture',pack,id('override_collection'),{relation_types:[
      {name:'uses',domain:['Person'],range:['System']},
      {name:'OWNED_BY',domain:['Product'],range:['Person']},
      {name:'part_of',domain:['Entity'],range:['Entity']},
    ]},true);
    const ontology=getEffectiveOntology(tenantId,pack);
    expect(ontology.relation_types.filter(item=>typeof item==='object' && String(item.name).toUpperCase()==='USES')).toHaveLength(1);
    expect(expandQueryWithOntology(tenantId,'사용',pack).relationTypes).toContain('USES');
    const ids = Object.fromEntries(['Person','System','Product'].map(type=>{
      const entity=id('override_entity');
      getDb().prepare('INSERT INTO entities(id,tenant_id,type,name,created_at,updated_at) VALUES(?,?,?,?,?,?)').run(entity,tenantId,type,type,nowIso(),nowIso());
      return [type,entity];
    }));
    const valid=(type:string,source:string,target:string)=>validateOntologyPayload(tenantId,{relation:{type,source_id:ids[source],target_id:ids[target]}},pack).valid;
    expect(valid('USES','Person','System')).toBe(true);
    expect(valid('USES','Product','System')).toBe(false);
    expect(valid('OWNED_BY','Product','Person')).toBe(true);
    expect(valid('PART_OF','Product','Product')).toBe(false);
    expect(validateOntologyPayload(tenantId,{relation:{type:'OWNED_BY',source_id:ids.Product,target_id:ids.Person}}).valid).toBe(false);
  });
  it('does not interpret explanatory negations as relation aliases', () => {
    const expansion = expandQueryWithOntology(tenantId, '참조');
    expect(expansion.relationTypes).toContain('REFERENCES');
    expect(expansion.relationTypes).not.toContain('DEPENDS_ON');
    expect(expansion.terms.some(term => term.includes('만으로'))).toBe(false);
    expect(expandQueryWithOntology(tenantId, 'depends on').relationTypes).toContain('DEPENDS_ON');
  });
  it('uses approved class and relation vocabulary to build the query plan', () => {
    const className = `ServiceCapability${token}`;
    const relationName = `SUPPORTED_BY_${token.toLocaleUpperCase()}`;
    const applied = proposeOntologyExtension(tenantId, principal, {
      scope_type: 'tenant', description: '검색에 사용하는 서비스 역량 어휘', change_kind: 'addition',
      classes: [{ name: className, label: '서비스 역량', aliases: ['역량 카탈로그'] }],
      relation_types: [{ name: relationName, label: '지원 관계', aliases: ['지원 연결'], domain: [className], range: ['System'] }],
    }, id('trc'));
    const entityId = id('ent');
    assertOntologyEntity(tenantId, { type: className, name: '검색 서비스 역량' });
    getDb().prepare(`INSERT INTO entities
      (id, tenant_id, type, name, aliases_json, status, summary, security_label, created_at, updated_at)
      VALUES (?, ?, ?, '검색 서비스 역량', '[]', 'published', '', 'internal', ?, ?)`)
      .run(entityId, tenantId, className, nowIso(), nowIso());
    const scope = AuthorizationService.resolveScope(principal);
    const classPlan = buildQueryPlan('서비스 역량을 찾아줘', scope);
    expect(classPlan.ontologyVersion).toBe(applied.current_version);
    expect(classPlan.ontologyMatches).toContainEqual({ kind: 'class', name: className });
    expect(classPlan.expandedTerms).toEqual(expect.arrayContaining([className, '역량 카탈로그']));
    expect(classPlan.entityIds).toContain(entityId);
    expect(classPlan.routes).toContain('graph');
    const relationPlan = buildQueryPlan('지원 연결을 설명해줘', scope);
    expect(relationPlan.ontologyRelationTypes).toContain(relationName);
    expect(expandQueryWithOntology(tenantId, '지원 관계').relationTypes).toContain(relationName);
  });

  it('isolates pack versions, scopes query expansion to the linked collection, and reports runtime health', async () => {
    const className = `PackOnlyCapability${token}`;
    const tenantVersion = String(getEffectiveOntology(tenantId).version);
    const createdPack = createOntologyPack(tenantId, principal, {
      name: '지원 업무', description: '지원 절차와 담당 관계', collection_id: collectionId,
    }, id('trc'));
    const packageId = String(createdPack.id);
    const extension = proposeOntologyExtension(tenantId, principal, {
      scope_type: 'package', package_id: packageId, description: '지원 역량 클래스',
      classes: [{ name: className, label: '지원 역량', aliases: ['고객 지원 역량'] }], change_kind: 'addition',
    }, id('trc'));
    expect(extension.current_version).toBe('0.1.0');
    expect(getEffectiveOntology(tenantId).version).toBe(tenantVersion);
    expect(expandQueryWithOntology(tenantId, '고객 지원 역량').classNames).not.toContain(className);
    expect(expandQueryWithOntology(tenantId, '고객 지원 역량', packageId).classNames).toContain(className);
    const plan = buildQueryPlan('고객 지원 역량', AuthorizationService.resolveScope(principal), { collectionId });
    expect(plan.ontologyMatches).toContainEqual({ kind: 'class', name: className });
    expect(plan.ontologyVersion).toContain(`${packageId}@0.1.0`);

    const imported = await ingestDocument({
      tenantId, principalId: principal.principalId, title: `Pack health ${token}`, filename: `pack-health-${token}.md`,
      mimeType: 'text/markdown', buffer: Buffer.from(`# Pack health\nA document used to verify ontology pack monitoring ${token}.`),
      collectionId, securityLabel: 'internal',
    });
    expect(imported.fragmentCount).toBeGreaterThan(0);
    const catalog = listOntologyPacks(tenantId);
    const pack = catalog.packs.find((item) => item.id === packageId) as Record<string, any>;
    expect(pack.metrics).toMatchObject({ documents: 1, applied_extensions: 1, definitions: 1 });
    expect(pack.metrics.chunks).toBeGreaterThan(0);
    expect(pack.health).toBe('healthy');

    const importedPackageId = `portable_${token}`;
    applyOntologyPackImport(tenantId, principal.principalId, importedPackageId, collectionId,
      { classes: [{ name: `PortablePackConcept${token}`, label: 'Portable pack concept' }] }, false);
    expect(getEffectiveOntology(tenantId).classes).not.toContainEqual(expect.objectContaining({ name: `PortablePackConcept${token}` }));
    expect(getEffectiveOntology(tenantId, importedPackageId).classes)
      .toContainEqual(expect.objectContaining({ name: `PortablePackConcept${token}` }));

    getDb().prepare("UPDATE ontology_packs SET status = 'paused' WHERE tenant_id = ? AND id = ?").run(tenantId, packageId);
    const unscopedPlan = buildQueryPlan('고객 지원 역량', AuthorizationService.resolveScope(principal), { collectionId });
    expect(unscopedPlan.ontologyMatches).not.toContainEqual({ kind: 'class', name: className });
  });

  it('exposes working MCP proposal and simulation tools to curators', async () => {
    const names = getToolCatalog(principal).map((tool) => tool.name);
    expect(names).toEqual(expect.arrayContaining(['ontology.propose_change', 'ontology.simulate_change']));
    const className = `McpCapability${token}`;
    const args = {
      objective: 'MCP 검색 역량 클래스 추가',
      changes: [{ kind: 'class', definition: { name: className, label: 'MCP 역량' } }],
    };
    const scope = AuthorizationService.resolveScope(principal);
    const simulation = await callTool('ontology.simulate_change', {
      payload: { description: args.objective, classes: [{ name: className, label: 'MCP 역량' }], change_kind: 'addition' },
    }, principal, scope);
    expect((simulation.data as Record<string, unknown>).compatibility_grade).toBe('minor');
    const proposal = await callTool('ontology.propose_change', args, principal, scope);
    expect((proposal.data as Record<string, unknown>).current_version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(expandQueryWithOntology(tenantId, 'MCP 역량').classNames).toContain(className);
  });

  it('uses only current valid relations for graph-assisted search', async () => {
    const scope = AuthorizationService.resolveScope(principal);
    const target = await ingestDocument({
      tenantId, principalId: principal.principalId, title: `Target ${token}`, filename: `target-${token}.md`,
      mimeType: 'text/markdown', buffer: Buffer.from(`# Target\nGraph-only evidence ${token}`),
      collectionId, securityLabel: 'internal',
    });
    const targetEntity = getDb().prepare("SELECT id FROM entities WHERE tenant_id = ? AND type = 'Document' AND external_id = ?")
      .get(tenantId, target.documentId) as { id: string };
    const sourceId = id('ent');
    const alias = `uniquealias${token}`;
    assertOntologyEntity(tenantId, { type: 'Project', name: 'Graph source' });
    getDb().prepare(`INSERT INTO entities
      (id, tenant_id, type, name, aliases_json, status, summary, security_label, created_at, updated_at)
      VALUES (?, ?, 'Project', 'Graph source', ?, 'published', '', 'internal', ?, ?)`)
      .run(sourceId, tenantId, JSON.stringify([alias]), nowIso(), nowIso());
    getDb().prepare('INSERT INTO entity_aliases (tenant_id, entity_id, alias, normalized_alias) VALUES (?, ?, ?, ?)')
      .run(tenantId, sourceId, alias, alias);
    assertOntologyRelation(tenantId, { source_id: sourceId, target_id: targetEntity.id, type: 'USES' });
    const relationId = id('rel');
    getDb().prepare(`INSERT INTO relations
      (id, tenant_id, source_id, target_id, type, label, confidence, status, extractor_version, security_label, created_at)
      VALUES (?, ?, ?, ?, 'USES', 'uses', 1, 'approved', 'test@1', 'internal', ?)`)
      .run(relationId, tenantId, sourceId, targetEntity.id, nowIso());
    invalidateSearchCache();
    const active = searchKnowledge(alias, scope, { noCache: true });
    expect(active.results.some((result) => result.documentId === target.documentId && result.matchedBy.includes('graph'))).toBe(true);
    getDb().prepare("UPDATE relations SET status = 'deprecated' WHERE id = ?").run(relationId);
    invalidateSearchCache();
    const deprecated = searchKnowledge(alias, scope, { noCache: true });
    expect(deprecated.results.some((result) => result.documentId === target.documentId && result.matchedBy.includes('graph'))).toBe(false);
  });

  it('rejects undeclared entities, invalid relations, and ungrounded statements before storage', () => {
    expect(() => assertOntologyEntity(tenantId, { type: 'UndeclaredConcept', name: 'Invalid' }))
      .toThrow(/not declared/i);
    const sourceId = id('ent'), targetId = id('ent');
    const timestamp = nowIso();
    for (const entityId of [sourceId, targetId]) getDb().prepare(`INSERT INTO entities
      (id, tenant_id, type, name, aliases_json, status, summary, security_label, created_at, updated_at)
      VALUES (?, ?, 'Project', ?, '[]', 'published', '', 'internal', ?, ?)`)
      .run(entityId, tenantId, entityId, timestamp, timestamp);
    expect(() => assertOntologyRelation(tenantId, { source_id: sourceId, target_id: targetId, type: 'UNDECLARED' }))
      .toThrow(/not declared/i);
    expect(() => recordStatement({
      tenantId, subjectId: sourceId, predicate: 'status', objectText: 'Unsupported observation',
      knowledgeType: 'Fact', knowledgeStatus: 'candidate', confidence: 1, evidenceIds: [], securityLabel: 'internal',
    })).toThrow(/Evidence|artifact/i);
  });

  it('requires an independently approved, argument-bound MCP rollback', async () => {
    const administrator: Principal = {
      ...principal, principalId: `ontology_admin_${token}`, roles: ['employee', 'platform-admin'],
    };
    const reviewer: Principal = {
      ...principal, principalId: `ontology_reviewer_${token}`, roles: ['employee', 'platform-admin'],
    };
    const versions = getDb().prepare(`SELECT version FROM ontology_versions
      WHERE tenant_id = ? ORDER BY rowid DESC`).all(tenantId) as Array<{ version: string }>;
    expect(versions.length).toBeGreaterThan(1);
    const targetVersion = versions[1].version;
    const scope = AuthorizationService.resolveScope(administrator);
    const pending = await callTool('ontology.rollback', { target_version: targetVersion }, administrator, scope);
    expect(pending).toMatchObject({ status: 'approval_required' });
    const approvalId = String((pending.data as Record<string, unknown>).approval_id);
    expect(() => decideApproval(tenantId, approvalId, principal, 'approved', 'Rollback reviewed', id('trc')))
      .toThrow(expect.objectContaining({ status: 403, code: 'DUAL_CONTROL_ADMIN_REQUIRED' }));
    expect(getApproval(tenantId, approvalId)).toMatchObject({ status: 'pending', dual_control: true });
    decideApproval(tenantId, approvalId, reviewer, 'approved', 'Ontology rollback reviewed', id('trc'));
    const executed = await callTool('ontology.rollback', {
      target_version: targetVersion, approval_id: approvalId,
    }, administrator, scope);
    expect(executed.status).toBe('succeeded');
    expect((executed.data as Record<string, unknown>).rollback_to_version).toBe(targetVersion);
    expect(getApproval(tenantId, approvalId)?.status).toBe('executed');
  });
});

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createApp } from './app.js';
import { authenticateAgentToken, createAgentConnection } from './agent-auth.js';
import { AuthorizationService } from './authz.js';
import { config } from './config.js';
import { getDb } from './db.js';
import { factVerifier, parseProposedClaims, verifyProposedClaims } from './fact-verifier.js';
import { id, nowIso } from './id.js';
import { ingestDocument } from './ingest.js';
import { getKnowledgeChange, knowledgeRevision, listKnowledgeChanges, rollbackKnowledgeChange, submitKnowledgeChange } from './knowledge-changes.js';
import { createLocalSession } from './local-auth.js';
import { getSourceProvenance, reviewSourceProvenance } from './source-provenance.js';
import type { Principal } from '../shared/types.js';
import { isTenantEncryptedField } from './crypto.js';
import { encryptTenantSecret } from './enterprise.js';

const previousMode = config.authMode;
const app = createApp();
beforeAll(() => { config.authMode = 'local'; });
afterAll(() => { config.authMode = previousMode; });
async function fixture() {
  const userId = id('fact_owner');
  const principal: Principal = { tenantId: 'acme', principalId: userId, displayName: '검수자', roles: ['employee','knowledge-curator'],
    collectionIds: [id('fact_collection')], projectIds: [], clearance: 'confidential', locale: 'ko-KR' };
  const scope = AuthorizationService.resolveScope(principal);
  getDb().prepare(`INSERT INTO local_users (id,tenant_id,username,email,display_name,password_hash,roles_json,collection_ids_json,project_ids_json,
    clearance,status,created_at,updated_at) VALUES (?,'acme',?,?,'검수자','test-only',?,?,'[]','confidential','active',?,?)`)
    .run(userId, userId, `${userId}@example.test`, JSON.stringify(principal.roles), JSON.stringify(principal.collectionIds), nowIso(), nowIso());
  const cookie = `paikp_session=${createLocalSession(userId).token}`;
  const input = { tenantId: principal.tenantId, principalId: userId, collectionId: principal.collectionIds[0], title: '점검 지침',
    filename: 'source.md', mimeType: 'text/markdown', actingPrincipal: principal, accessScope: scope, securityLabel: 'internal' as const };
  const first = await ingestDocument({ ...input, buffer: Buffer.from(`# 점검 지침\n\n정기 점검 간격은 7일이다.\n\n담당 부서는 운영팀이다.\n\n기록 식별자 ${userId}.`) });
  const evidence = getDb().prepare('SELECT e.id,f.content FROM evidence e JOIN fragments f ON f.id=e.fragment_id WHERE e.document_id=?').get(first.documentId)!;
  const anchor = { evidence_id: evidence.id, document_version: 1, content_hash: first.contentHash, quote: evidence.content };
  const claims = parseProposedClaims([{ id: 'interval', text: '정기 점검 간격은 7일이다.', evidence: [anchor] }]);
  const review = (changes: Record<string, unknown> = {}) => reviewSourceProvenance(principal, scope, first.documentId, {
    revision: getSourceProvenance(scope, first.documentId)!.revision, reason: '원문 발행 지침과 수집된 내용을 직접 대조했습니다.',
    trust_level: 'verified', source_class: 'primary', content_origin: 'human', ...changes });
  review();
  const propose = (edits: Record<string, unknown> = {}) => ({ target_type: 'wiki', claims, request_key: id('proposal'), ...edits });
  const agent = (write = true) => {
    const credentials = createAgentConnection(principal, { name: '원격 검증 Agent', scopes: ['knowledge:read', ...(write ? ['knowledge:propose'] : [])] });
    const remote = authenticateAgentToken(credentials.access_token);
    return { ...credentials, principal: remote, scope: AuthorizationService.resolveScope(remote) };
  };
  return { principal, scope, cookie, input, first, anchor, claims, review, propose, agent };
}

describe('verified knowledge changes', () => {
  it('checks one complete passage once even when more than 5,000 evidence anchors reference it', async () => {
    const f = await fixture(), db = getDb();
    const original = db.prepare('SELECT * FROM evidence WHERE id=?').get(f.anchor.evidence_id)!;
    const columns = Object.keys(original), insert = db.prepare(`INSERT INTO evidence(${columns.join(',')}) VALUES(${columns.map(() => '?').join(',')})`);
    db.exec('BEGIN');
    try {
      for (let n = 0; n < 5005; n++) insert.run(...columns.map(column => column === 'id' ? id('extra_anchor') : original[column]));
      db.exec('COMMIT');
    } catch (error) {db.exec('ROLLBACK'); throw error;}
    expect(verifyProposedClaims(f.scope, f.claims)).toMatchObject({passed: true, conflict_scan_complete: true});
  });
  it('provides an ACL-checked current revision through REST and MCP for updating existing knowledge', async () => {
    const f = await fixture(), remote = f.agent(), readonly = f.agent(false), auth = `Bearer ${remote.access_token}`;
    const created = (await request(app).post('/api/v1/knowledge-changes').set('Authorization', auth).send(f.propose({target_type: 'faq'})).expect(201)).body;
    const targetUrl = `/api/v1/knowledge-change-targets/faq/${created.target_id}`;
    const target = (await request(app).get(targetUrl).set('Authorization', auth).expect(200)).body;
    const rpc = (await request(app).post('/mcp').set('Authorization', auth).send({jsonrpc: '2.0', id: id('rpc'), method: 'tools/call', params: {
      name: 'knowledge.get_change_target', arguments: {target_type: 'faq', target_id: created.target_id},
    }}).expect(200)).body;
    expect(rpc.error).toBeUndefined(); expect(rpc.result.structuredContent.data).toEqual(target);
    expect(target).toMatchObject({target_type: 'faq', target_id: created.target_id, revision: created.applied_revision, snapshot: {title: '점검 지침'}});
    await request(app).get(targetUrl).set('Authorization', `Bearer ${readonly.access_token}`).expect(403);
    await request(app).get(`/api/v1/knowledge-change-targets/wiki/${created.target_id}`).set('Authorization', auth).expect(404);
    const updated = await request(app).post('/api/v1/knowledge-changes').set('Authorization', auth).send(f.propose({target_type: 'faq', target_id: target.target_id, base_revision: target.revision,
      claims: [...f.claims, {id: 'department', text: '담당 부서는 운영팀이다.', evidence: [f.anchor]}]})).expect(201);
    expect(updated.body.after.body_json).toContain('담당 부서는 운영팀이다.');
    await request(app).post('/api/v1/knowledge-changes').set('Authorization', auth).send(f.propose({target_type: 'faq', target_id: target.target_id, base_revision: target.revision})).expect(409);
    getDb().prepare("UPDATE local_users SET collection_ids_json='[]' WHERE id=?").run(f.principal.principalId);
    await request(app).get(targetUrl).set('Authorization', auth).expect(404);
  });

  it('holds publication after a local user is disabled, loses their role, or loses source scope during verification', async () => {
    for (const update of ["status='disabled'", "roles_json='[\"employee\"]'", "collection_ids_json='[]'"]) {
      const f = await fixture();
      const mock = vi.spyOn(factVerifier, 'verify').mockImplementationOnce(async (scope, claims, asOf) => {
        const result = verifyProposedClaims(scope, claims, asOf);
        getDb().prepare(`UPDATE local_users SET ${update} WHERE id=?`).run(f.principal.principalId);
        return result;
      });
      try {
        const result = await submitKnowledgeChange(f.principal, f.scope, f.propose());
        expect(result.status).toBe('held'); expect(result.target_id).toBeNull();
        expect(result.verification.hold_reasons).toContain('AUTHORIZATION_CHANGED');
        expect(getDb().prepare("SELECT count(*) AS n FROM audit_log WHERE resource_id=? AND action='knowledge.change.auto_apply'").get(result.id)!.n).toBe(0);
        await expect(submitKnowledgeChange(f.principal, f.scope, f.propose())).rejects.toMatchObject({code: 'KNOWLEDGE_AUTHORIZATION_CHANGED', status: 403});
      } finally {mock.mockRestore();}
    }
  });

  it('rejects rollback through a previously authorized local principal after its curator role is removed', async () => {
    const f = await fixture(), applied = await submitKnowledgeChange(f.principal, f.scope, f.propose());
    getDb().prepare("UPDATE local_users SET roles_json='[\"employee\"]' WHERE id=?").run(f.principal.principalId);
    await expect(rollbackKnowledgeChange(f.principal, f.scope, applied.id)).rejects.toThrow('계정이나 자료 접근 권한이 변경');
    expect(getDb().prepare('SELECT status FROM knowledge_changes WHERE id=?').get(applied.id)!.status).toBe('applied');
  });

  it('applies verified claims once, records source hashes and actor, and rejects a reused key with different content', async () => {
    const f = await fixture(); const remote = f.agent(); const proposal = f.propose();
    const [one, two] = await Promise.all([submitKnowledgeChange(remote.principal, remote.scope, proposal), submitKnowledgeChange(remote.principal, remote.scope, proposal)]);
    expect(one.id).toBe(two.id); expect(one.status).toBe('applied');
    const page = getDb().prepare('SELECT * FROM materialized_pages WHERE id=?').get(one.target_id)!;
    expect(page).toMatchObject({ status: 'published', summary: f.claims[0].text, stale: 0, generator_version: 'verified-change@1.0.0' });
    expect(one.verification.sources[0]).toMatchObject({ content_hash: f.first.contentHash, version: 1 });
    const audit = getDb().prepare("SELECT principal_id FROM audit_log WHERE resource_id=? AND action='knowledge.change.auto_apply'").all(one.id);
    expect(audit).toEqual([{ principal_id: remote.principal.principalId }]);
    await expect(submitKnowledgeChange(remote.principal, remote.scope, { ...proposal, title: '다른 내용' })).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT', status: 409 });
    expect(getKnowledgeChange(f.principal, f.scope, one.id).id).toBe(one.id);
    await expect(rollbackKnowledgeChange(remote.principal, remote.scope, one.id)).rejects.toThrow('지식 관리 화면');
  });

  it('holds distorted, ungrounded and unreviewed proposals without writing their target pages', async () => {
    const f = await fixture();
    const wrong = structuredClone(f.claims); wrong[0].text = '정기 점검 간격은 70일이다.';
    const held = await submitKnowledgeChange(f.principal, f.scope, f.propose({ claims: wrong }));
    expect(held.status).toBe('held'); expect(held.target_id).toBeNull();
    expect(held.verification.claims[0].reasons).toContain('NUMBER_DATE_OR_UNIT_MISMATCH');
    const title = await submitKnowledgeChange(f.principal, f.scope, f.propose({ title: '점검 간격은 70일' }));
    expect(title.verification.hold_reasons).toContain('TITLE_NOT_GROUNDED');
    f.review({ trust_level: 'unreviewed' });
    const unreviewed = await submitKnowledgeChange(f.principal, f.scope, f.propose());
    expect(unreviewed.status).toBe('held'); expect(unreviewed.verification.claims[0].reasons).toContain('SOURCE_NOT_VERIFIED');
  });

  it('rechecks the source version and reviewed trust inside the write transaction', async () => {
    const f = await fixture();
    let mock = vi.spyOn(factVerifier, 'verify').mockImplementationOnce(async (scope, claims, asOf) => {
      const verified = verifyProposedClaims(scope, claims, asOf);
      f.review({ trust_level: 'disputed' });
      return verified;
    });
    try {
      const result = await submitKnowledgeChange(f.principal, f.scope, f.propose());
      expect(result.status).toBe('held'); expect(result.verification.hold_reasons).toContain('SOURCE_CHANGED_DURING_VERIFICATION');
    } finally { mock.mockRestore(); }
    f.review();
    mock = vi.spyOn(factVerifier, 'verify').mockImplementationOnce(async (scope, claims, asOf) => {
      const verified = verifyProposedClaims(scope, claims, asOf);
      await ingestDocument({ ...f.input, documentId: f.first.documentId, expectedVersion: 1, buffer: Buffer.from('# 점검 지침\n\n정기 점검 간격은 14일이다.') });
      return verified;
    });
    try {
      const result = await submitKnowledgeChange(f.principal, f.scope, f.propose());
      expect(result.status).toBe('held'); expect(result.verification.hold_reasons).toContain('SOURCE_CHANGED_DURING_VERIFICATION');
    } finally { mock.mockRestore(); }
  });

  it.each(['wiki', 'faq'])('rechecks current evidence expiry before committing %s, while preserving an explicit historical date', async (targetType) => {
    const f = await fixture(), start = Date.now();
    f.review({valid_from: new Date(start - 60_000).toISOString(), valid_to: new Date(start + 1_000).toISOString()});
    vi.useFakeTimers({toFake: ['Date']});
    vi.setSystemTime(start);
    const mock = vi.spyOn(factVerifier, 'verify').mockImplementation(async (scope, claims, asOf) => {
      const result = verifyProposedClaims(scope, claims, asOf);
      vi.setSystemTime(start + 2_000);
      return result;
    });
    try {
      const held = await submitKnowledgeChange(f.principal, f.scope, f.propose({target_type: targetType}));
      expect(held.status).toBe('held');
      expect(held.target_id).toBeNull();
      expect(held.verification.hold_reasons).toContain('SOURCE_CHANGED_DURING_VERIFICATION');
      expect(getDb().prepare("SELECT count(*) AS n FROM audit_log WHERE resource_id=? AND action='knowledge.change.auto_apply'").get(held.id)!.n).toBe(0);
      const historical = await submitKnowledgeChange(f.principal, f.scope, f.propose({target_type: targetType, as_of: new Date(start).toISOString()}));
      expect(historical.status).toBe('applied');
      expect(JSON.parse(historical.after.body_json).as_of).toBe(new Date(start).toISOString());
    } finally {mock.mockRestore(); vi.useRealTimers();}
  });

  it('does not publish after an Agent connection is revoked during verification', async () => {
    const f = await fixture(); const remote = f.agent();
    const mock = vi.spyOn(factVerifier, 'verify').mockImplementationOnce(async (scope, claims, asOf) => {
      const result = verifyProposedClaims(scope, claims, asOf);
      getDb().prepare('UPDATE agent_connections SET revoked_at=? WHERE id=?').run(nowIso(), remote.connection_id);
      return result;
    });
    try {
      const result = await submitKnowledgeChange(remote.principal, remote.scope, f.propose());
      expect(result.status).toBe('held'); expect(result.verification.hold_reasons).toContain('AUTHORIZATION_CHANGED');
    } finally { mock.mockRestore(); }
  });

  it('preserves concurrent page edits and restores an applied change only while its revision still matches', async () => {
    const f = await fixture();
    const first = await submitKnowledgeChange(f.principal, f.scope, f.propose());
    const update = () => f.propose({ target_id: first.target_id, base_revision: knowledgeRevision(getDb().prepare('SELECT * FROM materialized_pages WHERE id=?').get(first.target_id)!),
      claims: parseProposedClaims([{ id: 'owner', text: '담당 부서는 운영팀이다.', evidence: [f.anchor] }]) });
    const second = await submitKnowledgeChange(f.principal, f.scope, update());
    expect(second.status).toBe('applied');
    expect((await rollbackKnowledgeChange(f.principal, f.scope, second.id)).status).toBe('rolled_back');
    expect(getDb().prepare('SELECT summary FROM materialized_pages WHERE id=?').get(first.target_id)?.summary).toBe(f.claims[0].text);
    const third = await submitKnowledgeChange(f.principal, f.scope, update());
    getDb().prepare('UPDATE materialized_pages SET summary=? WHERE id=?').run('후속 편집', first.target_id);
    await expect(rollbackKnowledgeChange(f.principal, f.scope, third.id)).rejects.toThrow('반영 후 다른 편집');
    const mock = vi.spyOn(factVerifier, 'verify').mockImplementationOnce(async (scope, claims, asOf) => {
      const verified = verifyProposedClaims(scope, claims, asOf);
      getDb().prepare('UPDATE materialized_pages SET summary=? WHERE id=?').run('검증 중 편집', first.target_id);
      return verified;
    });
    try {
      const held = await submitKnowledgeChange(f.principal, f.scope, update());
      expect(held.verification.hold_reasons).toContain('TARGET_REVISION_CHANGED');
      expect(getDb().prepare('SELECT summary FROM materialized_pages WHERE id=?').get(first.target_id)?.summary).toBe('검증 중 편집');
    } finally { mock.mockRestore(); }
    const fresh = await submitKnowledgeChange(f.principal, f.scope, f.propose({ target_type: 'faq' }));
    expect((await rollbackKnowledgeChange(f.principal, f.scope, fresh.id)).status).toBe('rolled_back');
    expect(getDb().prepare('SELECT status FROM materialized_pages WHERE id=?').get(fresh.target_id)?.status).toBe('deleted');
  });

  it('keeps restrictive fragment labels on output and invalidates published knowledge after its source review changes', async () => {
    const f = await fixture();
    getDb().prepare("UPDATE fragments SET security_label='confidential' WHERE version_id=?").run(f.first.versionId);
    const result = await submitKnowledgeChange(f.principal, f.scope, f.propose());
    expect(result.status).toBe('applied'); expect(result.after.security_label).toBe('confidential');
    const narrow = AuthorizationService.resolveScope({ ...f.principal, clearance: 'internal' });
    expect(() => getKnowledgeChange(f.principal, narrow, result.id)).toThrow('찾을 수 없습니다');
    expect(() => getSourceProvenance(narrow, f.first.documentId)).toThrow('찾을 수 없습니다');
    f.review({ trust_level: 'disputed' });
    expect(getDb().prepare('SELECT stale FROM materialized_pages WHERE id=?').get(result.target_id)?.stale).toBe(1);
  });

  it('provides matching REST and MCP outcomes, restricted tool discovery, and ACL-bound history pagination', async () => {
    const f = await fixture(); const remote = f.agent(); const readonly = f.agent(false);
    const auth = `Bearer ${remote.access_token}`; const readAuth = `Bearer ${readonly.access_token}`;
    const proposal = f.propose();
    const rest = await request(app).post('/api/v1/knowledge-changes').set('Authorization', auth).send(proposal).expect(201);
    const rpc = async (name: string, args: Record<string, unknown>, authorization = auth) => (await request(app).post('/mcp').set('Authorization', authorization)
      .send({ jsonrpc: '2.0', id: id('rpc'), method: 'tools/call', params: { name, arguments: args } }).expect(200)).body;
    const mcp = await rpc('knowledge.propose_change', proposal);
    expect(mcp.error, JSON.stringify(mcp.error)).toBeUndefined();
    expect(mcp.result.structuredContent.data).toEqual(rest.body);
    const source = await rpc('document.get_source', { document_id: f.first.documentId });
    expect(source.result.structuredContent.data.source.original_hash).toBe(f.first.contentHash);
    await request(app).post('/api/v1/knowledge-changes').set('Authorization', readAuth).send(f.propose()).expect(403);
    expect((await rpc('knowledge.propose_change', f.propose(), readAuth)).error.data.status).toBe(403);
    await request(app).patch(`/api/v1/documents/${f.first.documentId}/source-provenance`).set('Authorization', auth).send({}).expect(403);
    await request(app).post(`/api/v1/knowledge-changes/${rest.body.id}/rollback`).set('Authorization', auth).send({}).expect(403);
    const second = await submitKnowledgeChange(remote.principal, remote.scope, f.propose({ target_type: 'faq' }));
    const pageOne = listKnowledgeChanges(remote.principal, remote.scope, { limit: 1 });
    expect(isTenantEncryptedField(pageOne.cursor!)).toBe(true);
    const pageTwo = listKnowledgeChanges(remote.principal, remote.scope, { limit: 1, cursor: pageOne.cursor! });
    expect(new Set([pageOne.changes[0].id, pageTwo.changes[0].id])).toEqual(new Set([rest.body.id, second.id]));
    expect(() => listKnowledgeChanges(f.principal, f.scope, { cursor: pageOne.cursor! })).toThrow('조회 범위');
    expect(() => listKnowledgeChanges(remote.principal, remote.scope, { cursor: `${pageOne.cursor!.slice(0,-2)}xx` })).toThrow('조회 범위');
    const wrongPurpose = encryptTenantSecret(remote.scope.tenantId, JSON.stringify({ purpose: 'review-queue-cursor' })).ciphertext;
    expect(() => listKnowledgeChanges(remote.principal, remote.scope, { cursor: wrongPurpose })).toThrow('조회 범위');
    const list = await request(app).get('/api/v1/knowledge-changes?limit=1&status=applied').set('Cookie', f.cookie).expect(200);
    expect(list.body.changes).toHaveLength(1); expect(list.body.cursor).toBeTruthy();
    await request(app).get('/api/v1/knowledge-changes?ignored=1').set('Authorization', auth).expect(400);
  });

  it('does not disclose skipped inaccessible change IDs when the history scan reaches its bound', async () => {
    const f = await fixture(), remote = f.agent();
    const privateOwner = id('other_owner'), ids: string[] = [];
    const statement = getDb().prepare(`INSERT INTO knowledge_changes
      (id,tenant_id,requested_by,request_key,request_hash,target_type,proposal_json,status,created_at,updated_at)
      VALUES (?,'acme',?,?,?,'wiki',?,'held',?,?)`);
    try {
      getDb().exec('BEGIN');
      for (let index = 0; index < 2001; index++) {
        const hiddenId = id('hidden_change'); ids.push(hiddenId);
        statement.run(hiddenId, privateOwner, hiddenId, 'fixture', JSON.stringify(f.propose()), nowIso(), nowIso());
      }
      getDb().exec('COMMIT');
      const page = listKnowledgeChanges(remote.principal, remote.scope, { limit: 1, status: 'held' });
      expect(page.changes).toEqual([]); expect(page.cursor).toBeTruthy();
      expect(isTenantEncryptedField(page.cursor!)).toBe(true);
      expect(ids.some(hiddenId => page.cursor!.includes(hiddenId))).toBe(false);
      expect(() => JSON.parse(Buffer.from(page.cursor!, 'base64url').toString('utf8'))).toThrow();
      const next = listKnowledgeChanges(remote.principal, remote.scope, { limit: 1, status: 'held', cursor: page.cursor! });
      expect(next.changes).toEqual([]); expect(next.cursor).toBeNull();
    } finally {
      if (getDb().isTransaction) getDb().exec('ROLLBACK');
      getDb().prepare("DELETE FROM knowledge_changes WHERE tenant_id='acme' AND requested_by=?").run(privateOwner);
    }
  });
});

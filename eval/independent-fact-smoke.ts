import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
// Explicit live-provider smoke check. Only synthetic sources in a new temporary
// database are sent to Codex; the user's configured data directory is ignored.
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'paikp-independent-verifier-'));
Object.assign(process.env, {NODE_ENV: 'test', PAIKP_DATA_DIR: dataDir, PAIKP_DEFAULT_TENANT: 'acme', PAIKP_AUTH_MODE: 'local',
  PAIKP_SEED_DEMO: 'true', PAIKP_SEED_WORLD_HISTORY: 'false', PAIKP_SEED_WORLD_CLASSICS: 'false', PAIKP_SEED_ANCIENT_PHILOSOPHY: 'false',
  PAIKP_MODEL_ADAPTER: 'builtin', PAIKP_CODEX_ENABLED: 'true', PAIKP_OFFLINE: 'false', PAIKP_OBJECT_STORE_ADAPTER: 'builtin'});
const {seedIfEmpty} = await import('../src/server/seed.js');
const {getDb, closeDb} = await import('../src/server/db.js');
try {
  await seedIfEmpty();
  const {createBootstrapAdmin, getActiveLocalAccount} = await import('../src/server/local-auth.js');
  const {AuthorizationService} = await import('../src/server/authz.js');
  const {ensureProjectModel} = await import('../src/server/project-model.js');
  const {saveFactVerifierSettings} = await import('../src/server/fact-verifier-settings.js');
  const {adapterRegistry} = await import('../src/server/adapters.js');
  const {ingestDocument} = await import('../src/server/ingest.js');
  const {getSourceProvenance, reviewSourceProvenance} = await import('../src/server/source-provenance.js');
  const {submitKnowledgeChange} = await import('../src/server/knowledge-changes.js');
  const {id} = await import('../src/server/id.js');
  await createBootstrapAdmin('verifier-eval@example.test', 'Local-QA-verifier-2026!');
  const ownerId = String(getDb().prepare("SELECT id FROM local_users WHERE username='admin'").get()!.id);
  getDb().prepare('UPDATE local_users SET must_change_password=0 WHERE id=?').run(ownerId);
  let owner = getActiveLocalAccount('acme', ownerId)!;
  const modelId = ensureProjectModel('acme');
  saveFactVerifierSettings(owner, AuthorizationService.resolveScope(owner), {revision: 0, mode: 'model', model_id: modelId, reason: '합성 자료로 독립된 검증 모델 연결을 평가합니다.'});
  assert.equal(adapterRegistry.selectedName('model'), 'builtin');
  const results = [];
  for (const conflicting of [false, true]) {
    const collectionId = id('real_fact_collection');
    getDb().prepare('UPDATE local_users SET collection_ids_json=?,roles_json=? WHERE id=?').run(JSON.stringify([collectionId]), JSON.stringify(['employee','knowledge-admin']), ownerId);
    owner = getActiveLocalAccount('acme', ownerId)!; const scope = AuthorizationService.resolveScope(owner);
    const upload = (text: string, title: string) => ingestDocument({tenantId: 'acme', principalId: ownerId, actingPrincipal: owner, accessScope: scope,
      collectionId, title, filename: 'synthetic.md', mimeType: 'text/markdown', securityLabel: 'internal', buffer: Buffer.from(`# ${title}\n\n${text}`)});
    const source = await upload('정기 점검 간격은 7일이다.', `합성 운영 지침 ${collectionId}`);
    reviewSourceProvenance(owner, scope, source.documentId, {revision: getSourceProvenance(scope, source.documentId)!.revision,
      reason: '합성 평가 원문과 인용 내용을 대조했습니다.', content_origin: 'human', trust_level: 'verified', source_class: 'primary'});
    if (conflicting) await upload('정기 점검은 매달 한 번 시행한다.', `합성 현장 지침 ${collectionId}`);
    const evidence = getDb().prepare('SELECT e.id,f.content FROM evidence e JOIN fragments f ON f.id=e.fragment_id WHERE e.document_id=? ORDER BY f.ordinal').get(source.documentId)!;
    const result = await submitKnowledgeChange(owner, scope, {target_type: 'wiki', request_key: id('real_fact_request'), claims: [{id: 'interval',
      text: '정기 점검은 7일 간격으로 실시한다.', evidence: [{evidence_id: String(evidence.id), document_version: 1, content_hash: source.contentHash, quote: String(evidence.content)}]}]});
    const check = result.verification.claims[0], expected = conflicting ? 'held' : 'applied';
    results.push({case: conflicting ? 'current-conflict' : 'faithful-paraphrase', expected, actual: result.status,
      reasons: check.reasons, semantic: result.verification.semantic, comparisons: check.conflict_comparisons || []});
    process.stdout.write(`${results.at(-1)!.case}: ${result.status}\n`);
    assert.equal(result.status, expected);
    assert.equal(result.verification.semantic.model.model_id, modelId);
    assert.equal(result.verification.semantic.selection.mode, 'model');
    if (!conflicting) assert.equal(result.verification.semantic.rounds.length, 2);
    else {assert.ok(check.reasons.includes('SEMANTIC_SOURCE_CONFLICT')); assert.ok(check.conflict_comparisons.length > 0);}
  }
  const usage = getDb().prepare('SELECT model_id,sum(calls) AS calls FROM usage_events WHERE operation_type=? GROUP BY model_id').all('model');
  fs.mkdirSync('output', {recursive: true});
  fs.writeFileSync('output/verifier-independent-real.json', JSON.stringify({evaluated_at: new Date().toISOString(), synthetic_sources: true,
    answer_adapter: adapterRegistry.selectedName('model'), verifier_model_id: modelId, usage, results}, null, 2));
} finally {
  closeDb();
  const resolved = fs.realpathSync(dataDir), parent = fs.realpathSync(os.tmpdir());
  if (path.dirname(resolved) !== parent || !path.basename(resolved).startsWith('paikp-independent-verifier-')) throw new Error('Refusing unsafe temporary cleanup');
  fs.rmSync(resolved, {recursive: true, force: true});
}

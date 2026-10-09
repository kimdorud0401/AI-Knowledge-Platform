import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {Principal} from '../src/shared/types.js';
import {factCases, factCasePassed} from './fact-dataset.js';

// A real provider evaluation only ever uses this newly-created database and synthetic sources.
const temporaryParent = fs.realpathSync(os.tmpdir());
const fixturePath = fs.mkdtempSync(path.join(temporaryParent, 'paikp-fact-evaluation-'));
Object.assign(process.env, {NODE_ENV: 'test', PAIKP_DATA_DIR: fixturePath, PAIKP_DEFAULT_TENANT: 'acme', PAIKP_AUTH_MODE: 'local', PAIKP_SEED_DEMO: 'true',
  PAIKP_SEED_WORLD_HISTORY: 'false', PAIKP_SEED_WORLD_CLASSICS: 'false', PAIKP_SEED_ANCIENT_PHILOSOPHY: 'false', PAIKP_OBJECT_STORE_ADAPTER: 'builtin'});
let closeDb: (() => void) | undefined;
try {
  const args = process.argv.slice(2);
  if (args.some(arg => !arg.startsWith('--cases=') && !arg.startsWith('--output='))) throw new Error('FACT_EVAL_ARGUMENT_INVALID');
  const value = (flag: string) => args.find(arg => arg.startsWith(`${flag}=`))?.slice(flag.length + 1);
  const selected = value('--cases')?.split(',');
  if (selected && (new Set(selected).size !== selected.length || selected.some(id => !factCases.some(item => item.id === id)))) throw new Error('FACT_EVAL_CASE_INVALID');
  const cases = selected ? factCases.filter(item => selected.includes(item.id)) : factCases;
  const {seedIfEmpty} = await import('../src/server/seed.js');
  const dbModule = await import('../src/server/db.js'); closeDb = dbModule.closeDb;
  await seedIfEmpty();
  const {config} = await import('../src/server/config.js');
  const {adapterRegistry} = await import('../src/server/adapters.js');
  if (config.adapterNames.model === 'codex') (await import('../src/server/project-model.js')).ensureProjectModel('acme');
  const adapter = adapterRegistry.resolve('model').structured;
  if (!adapter) throw new Error('FACT_EVAL_STRUCTURED_MODEL_REQUIRED');
  const {AuthorizationService} = await import('../src/server/authz.js');
  const {ingestDocument} = await import('../src/server/ingest.js');
  const {getSourceProvenance, reviewSourceProvenance} = await import('../src/server/source-provenance.js');
  const {submitKnowledgeChange} = await import('../src/server/knowledge-changes.js');
  const {id, nowIso, sha256} = await import('../src/server/id.js');
  const db = dbModule.getDb();
  const results = [];
  for (const [index, item] of cases.entries()) {
    const started = Date.now(), userId = id('fact_eval'), collectionId = id('fact_collection');
    const principal: Principal = {tenantId: 'acme', principalId: userId, displayName: 'Evaluation curator', roles: ['employee', 'knowledge-curator'],
      collectionIds: [collectionId], projectIds: [], clearance: 'internal', locale: 'ko-KR'};
    db.prepare(`INSERT INTO local_users(id,tenant_id,username,email,display_name,password_hash,roles_json,collection_ids_json,project_ids_json,clearance,status,created_at,updated_at)
      VALUES(?,'acme',?,?,'Evaluation curator','test-only',?,?,'[]','internal','active',?,?)`)
      .run(userId, userId, `${userId}@example.test`, JSON.stringify(principal.roles), JSON.stringify(principal.collectionIds), nowIso(), nowIso());
    const scope = AuthorizationService.resolveScope(principal);
    const upload = async (text: string, suffix: string, validTo?: string) => {
      const source = await ingestDocument({tenantId: 'acme', principalId: userId, actingPrincipal: principal, accessScope: scope,
        collectionId, title: `Evaluation ${item.id} ${suffix}`, filename: 'synthetic.md', mimeType: 'text/markdown', securityLabel: 'internal',
        buffer: Buffer.from(`# Evaluation ${item.id} ${suffix}\n\n${text}\n\nRecord ${userId}.`)});
      reviewSourceProvenance(principal, scope, source.documentId, {revision: getSourceProvenance(scope, source.documentId)!.revision,
        reason: 'Hand-authored synthetic evaluation source checked against this fixture.', content_origin: 'human', trust_level: 'verified', source_class: 'primary',
        ...(validTo ? {valid_to: validTo} : {})});
      return source;
    };
    const source = await upload(item.source, 'source');
    if (item.conflict) await upload(item.conflict.text, 'conflict', item.conflict.valid_to);
    const evidence = db.prepare('SELECT e.id,f.content FROM evidence e JOIN fragments f ON f.id=e.fragment_id WHERE e.document_id=? ORDER BY f.ordinal').get(source.documentId)!;
    const proposal = {target_type: 'wiki', request_key: id('fact_eval_request'), claims: [{id: 'claim', text: item.claim,
      evidence: [{evidence_id: String(evidence.id), document_version: 1, content_hash: source.contentHash, quote: String(evidence.content)}]}]};
    const result = await submitKnowledgeChange(principal, scope, proposal);
    const repeated = await submitKnowledgeChange(principal, scope, proposal);
    const reasons: string[] = [...(result.verification.hold_reasons || []), ...result.verification.claims.flatMap((claim: {reasons: string[]}) => claim.reasons)];
    const passed = factCasePassed(item, result.status, reasons, repeated.id === result.id, result.verification.semantic?.rounds.length || 0);
    results.push({id: item.id, domain: item.domain, expected: item.expected, actual: result.status, passed, reasons,
      method: result.verification.method, rounds: result.verification.semantic?.rounds || [], model: result.verification.semantic?.model || null,
      elapsed_ms: Date.now() - started, idempotent: repeated.id === result.id});
    process.stderr.write(`Fact evaluation ${index + 1}/${cases.length}: ${item.id} ${passed ? 'PASS' : 'FAIL'} (${result.status})\n`);
  }
  const report = {evaluated_at: new Date().toISOString(), dataset: 'fact-entailment@1.0.0', dataset_sha256: sha256(JSON.stringify(cases)),
    synthetic_sources: true, adapter: adapterRegistry.selectedName('model'), passed: results.filter(item => item.passed).length, total: results.length,
    unsafe_auto_apply: results.filter(item => item.expected === 'held' && item.actual === 'applied').length,
    release_ready: results.length === factCases.length && results.every(item => item.passed),
    limitation: 'A finite synthetic entailment evaluation, not a guarantee of universal factual truth or production-client interoperability.', cases: results};
  const output = JSON.stringify(report, null, 2) + '\n';
  if (value('--output')) {const destination = path.resolve(value('--output')!); fs.mkdirSync(path.dirname(destination), {recursive: true}); fs.writeFileSync(destination, output);}
  process.stdout.write(output);
  if (results.some(item => !item.passed)) process.exitCode = 1;
} catch (error) {
  process.stderr.write(`${error instanceof Error && /^[A-Z_]+$/u.test(error.message) ? error.message : 'FACT_EVAL_RUN_FAILED'}\n`); process.exitCode = 1;
} finally {
  closeDb?.();
  const resolved = fs.realpathSync(fixturePath);
  if (path.dirname(resolved) === temporaryParent && path.basename(resolved).startsWith('paikp-fact-evaluation-')) fs.rmSync(resolved, {recursive: true, force: true});
}

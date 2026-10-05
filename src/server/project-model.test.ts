import { expect, it } from 'vitest';
import { resolveProjectAi } from '../shared/project-ai.js';
import { config } from './config.js';
import { getDb } from './db.js';
import { ensureProjectModel } from './project-model.js';
import { resolveActiveModelId } from './quota.js';
import { codexExecutable } from './codex-provider.js';

it('uses the project Luna preset without a machine-local profile and honors explicit offline settings', () => {
  expect(resolveProjectAi({})).toEqual({ adapter: 'codex', codexEnabled: true, offline: false });
  expect(resolveProjectAi({ PAIKP_OFFLINE: 'true' })).toEqual({ adapter: 'builtin', codexEnabled: false, offline: true });
  expect(resolveProjectAi({ PAIKP_MODEL_ADAPTER: 'codex', PAIKP_OFFLINE: 'true' }).offline).toBe(true);
  expect(resolveProjectAi({ PAIKP_MODEL_ADAPTER: 'http', PAIKP_CODEX_ENABLED: 'false' }).codexEnabled).toBe(false);
});
it('resolves the project-installed native Codex executable', () => {
  const previous = config.codexExecutable;
  try { config.codexExecutable = ''; expect(codexExecutable().replaceAll('\\', '/')).toContain('/node_modules/@openai/codex-'); }
  finally { config.codexExecutable = previous; }
});
it('registers a fresh tenant model once, pins selection and preserves disabled status on restart', () => {
  const db = getDb(); const tenantId = `luna_${crypto.randomUUID()}`; const stamp = new Date().toISOString();
  db.prepare('INSERT INTO tenants (id, name, created_at) VALUES (?, ?, ?)').run(tenantId, 'Luna test', stamp);
  const modelId = ensureProjectModel(tenantId);
  expect(db.prepare('SELECT name, health, status FROM model_registry WHERE id = ?').get(modelId))
    .toMatchObject({ name: 'Codex · GPT-6 Luna · high', health: 'unknown', status: 'active' });
  const previous = config.adapterNames.model;
  try {
    config.adapterNames.model = 'codex';
    db.prepare(`INSERT INTO model_registry (id, tenant_id, name, kind, endpoint, capabilities_json, data_policy, health, status, updated_at)
      VALUES (?, ?, 'Other model', 'llm', 'local://other', '{}', 'local', 'healthy', 'active', ?)`).run(`${tenantId}_other`, tenantId, stamp);
    expect(resolveActiveModelId(tenantId, 'llm')).toBe(modelId);
    db.prepare("UPDATE model_registry SET status = 'disabled' WHERE id = ?").run(modelId);
    expect(ensureProjectModel(tenantId)).toBe(modelId);
    expect(db.prepare('SELECT status FROM model_registry WHERE id = ?').get(modelId)).toMatchObject({ status: 'disabled' });
    expect((db.prepare('SELECT count(*) AS n FROM model_registry WHERE tenant_id = ? AND endpoint = ?').get(tenantId, 'codex://local') as any).n).toBe(1);
  } finally { config.adapterNames.model = previous; }
});

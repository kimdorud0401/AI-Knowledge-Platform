import { config } from './config.js';
import { verifyCodexConnection } from './codex-provider.js';
import { getDb, transaction } from './db.js';
import { nowIso } from './id.js';
import { seedIfEmpty } from './seed.js';
import { appendAudit } from './audit.js';
import { ensureProjectModel } from './project-model.js';
import { projectAiPreset } from '../shared/project-ai.js';

try {
  config.codexEnabled = true; config.offline = false;
  console.log('Checking existing Codex login with GPT-6 Luna / high...');
  await verifyCodexConnection();
  await seedIfEmpty();
  const tenantId = config.defaultTenant;
  if (!getDb().prepare('SELECT 1 FROM tenants WHERE id = ?').get(tenantId)) throw new Error('Initialize the target tenant first.');
  const modelId = ensureProjectModel(tenantId);
  transaction((db) => {
    db.prepare(`UPDATE model_registry SET endpoint = ?, capabilities_json = ?, data_policy = 'external_allowed', health = 'healthy', status = 'active', updated_at = ? WHERE id = ? AND tenant_id = ?`)
      .run(projectAiPreset.endpoint, JSON.stringify({ model: projectAiPreset.model, reasoning_effort: projectAiPreset.reasoningEffort, transport: 'codex-cli', answer: true, citation: true }), nowIso(), modelId, tenantId);
    appendAudit({ tenantId, principalId: 'operator:codex-setup', action: 'model.codex.configure', resourceType: 'model', resourceId: modelId, correlationId: modelId,
      details: { model: 'gpt-6-luna', reasoningEffort: 'high', authentication: 'existing-cli-login', probe: 'passed' } });
  });
  console.log(`Verified ${modelId} for tenant ${tenantId}. Luna/high is the project default. No credentials were copied.`);
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Codex setup failed.'); process.exitCode = 1;
}

import { projectAiPreset } from '../shared/project-ai.js';
import { getDb } from './db.js';
import { stableId, nowIso } from './id.js';

/** Register the project's default model without undoing an administrator's existing settings. */
export function ensureProjectModel(tenantId: string): string {
  const modelId = stableId('mdl', `${tenantId}:codex:${projectAiPreset.model}:${projectAiPreset.reasoningEffort}`);
  if (!getDb().prepare('SELECT 1 FROM tenants WHERE id = ?').get(tenantId)) return modelId;
  getDb().prepare(`INSERT OR IGNORE INTO model_registry
    (id, tenant_id, name, kind, endpoint, capabilities_json, data_policy, health, status, updated_at)
    VALUES (?, ?, ?, 'llm', ?, ?, 'external_allowed', 'unknown', 'active', ?)`)
    .run(modelId, tenantId, projectAiPreset.label, projectAiPreset.endpoint,
      JSON.stringify({ model: projectAiPreset.model, reasoning_effort: projectAiPreset.reasoningEffort, transport: 'codex-cli', answer: true, citation: true }), nowIso());
  return modelId;
}

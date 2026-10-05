/** Project-owned AI preset. Credentials belong to the runtime account, never this file. */
export const projectAiPreset = {
  adapter: 'codex',
  model: 'gpt-6-luna',
  reasoningEffort: 'high',
  label: 'Codex · GPT-6 Luna · high',
  endpoint: 'codex://local',
} as const;

export function resolveProjectAi(env: Record<string, string | undefined>) {
  const adapter = env.PAIKP_MODEL_ADAPTER || (env.PAIKP_OFFLINE === 'true' ? 'builtin' : projectAiPreset.adapter);
  const enabled = env.PAIKP_CODEX_ENABLED;
  const offline = env.PAIKP_OFFLINE;
  return {
    adapter,
    codexEnabled: enabled == null || enabled === '' ? adapter === 'codex' : ['1', 'true', 'yes', 'on'].includes(enabled.trim().toLowerCase()),
    offline: offline == null || offline === '' ? adapter !== 'codex' : offline !== 'false',
  };
}

import {adapterRegistry, tenantAdapterName, type StructuredModelAdapter} from './adapters.js';
import {appendAudit} from './audit.js';
import {AuthorizationService} from './authz.js';
import {config} from './config.js';
import {getDb, transaction} from './db.js';
import {nowIso, sha256} from './id.js';
import {getActiveLocalAccount} from './local-auth.js';
import {assertTenantActive} from './tenant-access.js';
import type {EffectiveScope, Principal} from '../shared/types.js';

type Mode = 'follow_answer' | 'model' | 'disabled';
interface Settings {mode: Mode; model_id: string | null; fallback_model_id: string | null; revision: number; updated_by: string | null; updated_at: string | null}
export interface SemanticModelSelection {
  adapter?: StructuredModelAdapter; adapterName: string; modelId?: string; mode: Mode; revision: number; fallbackModelId?: string; fallback?: boolean; fallbackReason?: string; primaryModelId?: string;
}
export class FactVerifierSettingsError extends Error {
  constructor(public readonly code: string, message: string, public readonly status = 400) {super(message);}
}
const canManage = (principal: Principal) => !principal.agent
  && principal.roles.some(role => ['knowledge-admin', 'admin', 'platform-admin'].includes(role));
function settings(tenantId: string): Settings {
  return getDb().prepare('SELECT mode,model_id,fallback_model_id,revision,updated_by,updated_at FROM fact_verifier_settings WHERE tenant_id=?').get(tenantId) as unknown as Settings
    || {mode: 'follow_answer', model_id: null, fallback_model_id: null, revision: 0, updated_by: null, updated_at: null};
}
function select(scope: EffectiveScope, value: Settings, fallback = false): SemanticModelSelection {
  if (value.mode === 'disabled') return {adapterName: '', mode: value.mode, revision: value.revision};
  if (fallback && (value.mode !== 'model' || !value.fallback_model_id)) throw new FactVerifierSettingsError('VERIFIER_FALLBACK_UNAVAILABLE', '예비 검증 모델이 설정되지 않았습니다.', 503);
  const modelId = fallback ? value.fallback_model_id : value.model_id;
  let adapterName = tenantAdapterName(scope.tenantId, 'model');
  if (value.mode === 'model') {
    const model = getDb().prepare("SELECT endpoint,capabilities_json FROM model_registry WHERE tenant_id=? AND id=? AND kind='llm' AND status='active' AND health<>'unhealthy'")
      .get(scope.tenantId, modelId!);
    if (!model) throw new FactVerifierSettingsError('VERIFIER_MODEL_UNAVAILABLE', '선택한 사실 검증 모델을 사용할 수 없습니다. 모델 상태와 설정을 확인하세요.', 503);
    if (fallback && (model.endpoint !== 'https://api.openai.com/v1' || JSON.parse(String(model.capabilities_json)).api !== 'responses')) {
      throw new FactVerifierSettingsError('VERIFIER_FALLBACK_INVALID', '예비 모델은 OpenAI Responses API 연결이어야 합니다.');
    }
    adapterName = model.endpoint === 'codex://local' ? 'codex' : 'http';
  }
  const adapter = adapterRegistry.resolve('model', adapterName).structured;
  if (value.mode === 'model' && !adapter) throw new FactVerifierSettingsError('VERIFIER_MODEL_UNAVAILABLE', '선택한 연결은 구조화된 사실 검증을 지원하지 않습니다.', 503);
  return {adapter, adapterName, ...(modelId ? {modelId} : {}), mode: value.mode, revision: value.revision,
    ...(value.fallback_model_id ? {fallbackModelId: value.fallback_model_id} : {}), ...(fallback ? {fallback: true, primaryModelId: value.model_id!} : {})};
}
export function resolveSemanticModel(scope: EffectiveScope, fallback = false): SemanticModelSelection {
  assertTenantActive(scope.tenantId);
  return select(scope, settings(scope.tenantId), fallback);
}
/** Include both routes so automatic held work is retried after either provider is repaired. */
export function semanticModelFingerprint(scope: EffectiveScope): string {
  assertTenantActive(scope.tenantId);
  const value = settings(scope.tenantId);
  const models = [value.model_id, value.fallback_model_id].filter(Boolean).map(id =>
    getDb().prepare('SELECT * FROM model_registry WHERE tenant_id=? AND id=?').get(scope.tenantId, id!));
  let inherited: unknown;
  if (value.mode === 'follow_answer') {
    try {const selected = select(scope, value); inherited = [selected.adapterName, selected.adapter?.binding(scope)];}
    catch {inherited = 'unavailable';}
  }
  return sha256(JSON.stringify([value, models, inherited, config.offline, config.codexEnabled, config.codexExecutable, config.providerOrigins]));
}
export function getFactVerifierSettings(principal: Principal, scope: EffectiveScope) {
  assertTenantActive(scope.tenantId);
  const value = settings(scope.tenantId);
  let readiness: 'ready' | 'disabled' | 'extractive_only' | 'unavailable' = 'unavailable', error: string | null = null, modelId: string | null = null;
  try {
    const selection = select(scope, value);
    readiness = value.mode === 'disabled' ? 'disabled' : selection.adapter ? 'ready' : 'extractive_only';
    if (selection.adapter) modelId = selection.adapter.binding(scope, selection.modelId).model_id;
  } catch (cause) {readiness = 'unavailable'; error = cause instanceof Error ? cause.message : '모델 설정을 확인하세요.';}
  let fallbackReadiness: 'ready' | 'unavailable' | 'not_configured' = 'not_configured';
  if (value.fallback_model_id && value.mode === 'model') {
    try {const fallback = select(scope, value, true); fallback.adapter!.binding(scope, fallback.modelId); fallbackReadiness = 'ready';}
    catch {fallbackReadiness = 'unavailable';}
  }
  // Keep provider addresses, credentials and administrator identities out of the reader response.
  return {settings: {...value, updated_by: canManage(principal) ? value.updated_by : undefined}, can_manage: canManage(principal),
    readiness, fallback_readiness: fallbackReadiness, message: error, effective_model_id: modelId,
    models: canManage(principal) ? getDb().prepare("SELECT id,name,health,status,(endpoint='https://api.openai.com/v1' AND json_extract(capabilities_json,'$.api')='responses') AS supports_fallback FROM model_registry WHERE tenant_id=? AND kind='llm' ORDER BY name,id").all(scope.tenantId) : []};
}
export function saveFactVerifierSettings(principal: Principal, scope: EffectiveScope, input: unknown) {
  assertTenantActive(scope.tenantId);
  if (!canManage(principal) || principal.tenantId !== scope.tenantId || principal.principalId !== scope.principalId) {
    throw new FactVerifierSettingsError('VERIFIER_ADMIN_REQUIRED', '사실 검증 설정은 관리자 사용자 계정에서 변경하세요.', 403);
  }
  if (config.authMode === 'local') {
    const current = getActiveLocalAccount(scope.tenantId, principal.principalId);
    if (!current || !canManage(current) || AuthorizationService.resolveScope(current).aclFingerprint !== scope.aclFingerprint) {
      throw new FactVerifierSettingsError('VERIFIER_ADMIN_REQUIRED', '관리자 권한이 변경되었습니다. 다시 로그인하세요.', 403);
    }
  }
  const value = input as Record<string, unknown>;
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !['revision','mode','model_id','fallback_model_id','reason'].includes(key))
    || !Number.isSafeInteger(value.revision) || Number(value.revision) < 0 || typeof value.mode !== 'string' || !['follow_answer','model','disabled'].includes(value.mode)
    || typeof value.reason !== 'string' || value.reason.trim().length < 5 || value.reason.length > 2000
    || (value.fallback_model_id != null && (value.mode !== 'model' || typeof value.fallback_model_id !== 'string' || !value.fallback_model_id || value.fallback_model_id.length > 150 || value.fallback_model_id === value.model_id))
    || (value.mode === 'model' ? typeof value.model_id !== 'string' || !value.model_id || value.model_id.length > 150 : value.model_id != null)) {
    throw new FactVerifierSettingsError('INVALID_ARGUMENT', '설정 버전, 검증 방식, 모델과 변경 이유(5~2,000자)를 확인하세요.');
  }
  return transaction(db => {
    const before = settings(scope.tenantId);
    if (value.revision !== before.revision) throw new FactVerifierSettingsError('VERIFIER_REVISION_CONFLICT', '사실 검증 설정이 변경되었습니다. 최신 설정을 다시 불러오세요.', 409);
    const after: Settings = {mode: value.mode as Mode, model_id: value.mode === 'model' ? value.model_id as string : null,
      fallback_model_id: value.mode === 'model' ? value.fallback_model_id as string || null : null,
      revision: before.revision + 1, updated_by: principal.principalId, updated_at: nowIso()};
    // Configuration validation only: saving a setting never sends source text to a provider.
    if (after.mode === 'model') {
      const selection = select(scope, after), binding = selection.adapter!.binding(scope, selection.modelId);
      if (binding.model_id !== after.model_id) throw new FactVerifierSettingsError('VERIFIER_MODEL_UNAVAILABLE', '연결이 선택한 검증 모델을 사용하지 않습니다.', 409);
    }
    if (after.fallback_model_id) {
      const fallback = select(scope, after, true); fallback.adapter!.binding(scope, fallback.modelId);
    }
    db.prepare(`INSERT INTO fact_verifier_settings(tenant_id,mode,model_id,fallback_model_id,revision,updated_by,updated_at) VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(tenant_id) DO UPDATE SET mode=excluded.mode,model_id=excluded.model_id,fallback_model_id=excluded.fallback_model_id,revision=excluded.revision,updated_by=excluded.updated_by,updated_at=excluded.updated_at`)
      .run(scope.tenantId, after.mode, after.model_id, after.fallback_model_id, after.revision, after.updated_by, after.updated_at);
    appendAudit({tenantId: scope.tenantId, principalId: principal.principalId, action: 'knowledge.fact_verifier.configure', resourceType: 'fact_verifier',
      resourceId: scope.tenantId, correlationId: `fact-verifier:${after.revision}`, details: {before, after, reason: String(value.reason).trim()}});
    return getFactVerifierSettings(principal, scope);
  });
}

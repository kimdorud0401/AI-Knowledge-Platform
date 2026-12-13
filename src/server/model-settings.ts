import { adapterRegistry, tenantAdapterName } from './adapters.js';
import { appendAudit } from './audit.js';
import { AuthorizationService } from './authz.js';
import { config } from './config.js';
import { getDb, transaction } from './db.js';
import { id, nowIso } from './id.js';
import { getActiveLocalAccount } from './local-auth.js';
import { modelSelection, type ModelKind, type ModelSelection } from './model-selection.js';
import { discoverLocalModels, localProviderEndpoint, localProviderOrigins, validLocalModel, checkProviderModelConfiguration, probeProviderConnection, providerIndexStatus } from './providers.js';
import { assertTenantActive } from './tenant-access.js';
import type { EffectiveScope, Principal } from '../shared/types.js';

export class ModelSettingsError extends Error {
  constructor(public code: string, message: string, public status = 400) { super(message); }
}
const canManage = (p: Principal) => !p.agent && p.roles.some(role => ['knowledge-admin', 'platform-admin', 'admin'].includes(role));
const canRegister = (p: Principal) => !p.agent && p.roles.includes('knowledge-admin');
function assertRegistration(principal: Principal) {
  if (!canRegister(principal)) throw new ModelSettingsError('ADMIN_REQUIRED', '로컬 모델 등록에는 knowledge-admin 역할이 필요합니다.', 403);
}

export async function listLocalModels(principal: Principal, scope: EffectiveScope, input: unknown) {
  assertModelAdmin(principal, scope);
  assertRegistration(principal);
  if (!input || typeof input !== 'object' || Object.keys(input).length !== 1 || !('origin' in input)) {
    throw new ModelSettingsError('INVALID_ARGUMENT', '모델 서버 주소를 선택하세요.');
  }
  const models = await discoverLocalModels(input.origin);
  assertModelAdmin(principal, scope);
  return {models};
}

// Register and pin in the same transaction so a stale form cannot change the active provider.
function registerLocalModel(principal: Principal, kind: string, local: unknown, correlationId: string) {
  assertRegistration(principal);
  if (!local || typeof local !== 'object' || Object.keys(local).length !== 2 || !('model' in local)
    || !('origin' in local) || !validLocalModel(local.model)) {
    throw new ModelSettingsError('INVALID_ARGUMENT', '모델 서버와 모델 ID를 확인하세요.');
  }
  const endpoint = localProviderEndpoint(local.origin), tenantId = principal.tenantId;
  const name = `${local.model} · ${local.origin}`, capabilities = JSON.stringify({model: local.model});
  const db = getDb();
  const existing = db.prepare('SELECT * FROM model_registry WHERE tenant_id=? AND kind=? AND name=?').get(tenantId, kind, name);
  if (existing) {
    if (existing.endpoint !== endpoint || existing.data_policy !== 'local-only' || existing.credential_ref || existing.capabilities_json !== capabilities) {
      throw new ModelSettingsError('MODEL_NAME_CONFLICT', '같은 이름으로 다른 모델이 등록되어 있습니다. 등록 모델을 확인하세요.', 409);
    }
    return String(existing.id);
  }
  const modelId = id('mdl');
  db.prepare(`INSERT INTO model_registry (id,tenant_id,name,kind,endpoint,capabilities_json,data_policy,updated_at)
    VALUES(?,?,?,?,?,?,'local-only',?)`).run(modelId, tenantId, name, kind, endpoint, capabilities, nowIso());
  appendAudit({ tenantId, principalId: principal.principalId, action: 'model.register', resourceType: 'model', resourceId: modelId,
    correlationId, details: {kind, dataPolicy: 'local-only'} });
  return modelId;
}

export function getModelSettings(principal: Principal, scope: EffectiveScope) {
  assertTenantActive(scope.tenantId);
  const components = (['llm', 'embedding'] as ModelKind[]).map(kind => {
    const selection = modelSelection(scope.tenantId, kind);
    const adapterKind = kind === 'llm' ? 'model' : 'vectorIndex';
    const adapter = tenantAdapterName(scope.tenantId, adapterKind);
    let readiness = 'unavailable', modelId: string | null = null, message: string | null = null, index: ReturnType<typeof providerIndexStatus> | undefined;
    try {
      adapterRegistry.resolve(adapterKind, adapter);
      if (adapter === 'builtin') readiness = 'builtin';
      else if (adapter === 'http' || adapter === 'codex') {
        modelId = checkProviderModelConfiguration(scope, kind).model_id;
        readiness = 'configured';
        if (kind === 'embedding') index = providerIndexStatus(scope);
      } else { readiness = 'configured'; message = '사용자 정의 연결의 실제 실행 상태는 해당 실행 결과에서 확인하세요.'; }
    } catch (error) { readiness = 'unavailable'; message = error instanceof Error ? error.message : '모델 설정을 확인하세요.'; }
    return { kind, settings: { ...selection, updated_by: canManage(principal) ? selection.updated_by : undefined },
      adapter, readiness, effective_model_id: modelId, message, connection_checked: false, ...(index ? {index} : {}) };
  });
  return { can_manage: canManage(principal), components,
    local_origins: canRegister(principal) ? localProviderOrigins() : undefined,
    models: canManage(principal) ? getDb().prepare("SELECT id,name,kind,health,status FROM model_registry WHERE tenant_id=? AND kind IN ('llm','embedding') ORDER BY kind,name,id").all(scope.tenantId) : [] };
}
function assertModelAdmin(principal: Principal, scope: EffectiveScope) {
  assertTenantActive(scope.tenantId);
  if (!canManage(principal) || principal.tenantId !== scope.tenantId || principal.principalId !== scope.principalId) {
    throw new ModelSettingsError('MODEL_ADMIN_REQUIRED', '모델 설정은 관리자 사용자 계정에서 변경하세요.', 403);
  }
  if (config.authMode === 'local') {
    const current = getActiveLocalAccount(scope.tenantId, principal.principalId);
    if (!current || !canManage(current) || AuthorizationService.resolveScope(current).aclFingerprint !== scope.aclFingerprint) {
      throw new ModelSettingsError('MODEL_ADMIN_REQUIRED', '관리자 권한이 변경되었습니다. 다시 로그인하세요.', 403);
    }
  }
}

export async function testModelConnection(principal: Principal, scope: EffectiveScope, kind: string, input: unknown, correlationId: string) {
  assertModelAdmin(principal, scope);
  const value = input as Record<string, unknown>;
  if (!['llm', 'embedding'].includes(kind) || !value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some(key => key !== 'revision') || !Number.isSafeInteger(value.revision) || Number(value.revision) < 0) {
    throw new ModelSettingsError('INVALID_ARGUMENT', '모델 종류와 현재 설정 버전을 확인하세요.');
  }
  const selection = modelSelection(scope.tenantId, kind as ModelKind);
  if (selection.revision !== value.revision) throw new ModelSettingsError('MODEL_SELECTION_CONFLICT', '모델 설정이 변경되었습니다. 새로고침 후 검사하세요.', 409);
  const adapter = tenantAdapterName(scope.tenantId, kind === 'llm' ? 'model' : 'vectorIndex');
  if (!['http', 'codex'].includes(adapter)) throw new ModelSettingsError('MODEL_PROBE_UNSUPPORTED', '이 연결에는 외부 모델 연결 검사가 필요하지 않거나 지원되지 않습니다.');
  const result = await probeProviderConnection(scope, kind as ModelKind);
  assertModelAdmin(principal, scope);
  if (modelSelection(scope.tenantId, kind as ModelKind).revision !== selection.revision) throw new ModelSettingsError('MODEL_SELECTION_CONFLICT', '검사 중 모델 설정이 변경되었습니다.', 409);
  appendAudit({tenantId: scope.tenantId, principalId: scope.principalId, action: 'model.connection.test', resourceType: 'model',
    resourceId: result.model_id, correlationId, details: {kind, revision: selection.revision, elapsed_ms: result.elapsed_ms}});
  return result;
}

export function saveModelSettings(principal: Principal, scope: EffectiveScope, kind: string, input: unknown, correlationId: string) {
  assertModelAdmin(principal, scope);
  const value = input as Record<string, unknown>;
  if (!['llm','embedding'].includes(kind) || !value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some(key => !['revision','mode','model_id','reason'].includes(key) && !(value.mode === 'local' && key === 'local'))
    || !Number.isSafeInteger(value.revision) || Number(value.revision) < 0 || typeof value.mode !== 'string' || !['server','builtin','model','local'].includes(value.mode)
    || typeof value.reason !== 'string' || value.reason.trim().length < 5 || value.reason.length > 2000
    || (value.mode === 'model' ? typeof value.model_id !== 'string' || !value.model_id || value.model_id.length > 150 : value.model_id != null)) {
    throw new ModelSettingsError('INVALID_ARGUMENT', '모델 종류, 설정 버전, 선택 방식, 모델과 변경 이유(5~2,000자)를 확인하세요.');
  }
  return transaction(db => {
    const before = modelSelection(scope.tenantId, kind as ModelKind);
    if (value.revision !== before.revision) throw new ModelSettingsError('MODEL_SELECTION_CONFLICT', '모델 설정이 변경되었습니다. 최신 설정을 다시 불러오세요.', 409);
    const localId = value.mode === 'local' ? registerLocalModel(principal, kind, value.local, correlationId) : null;
    const after: ModelSelection = { mode: localId ? 'model' : value.mode as ModelSelection['mode'],
      model_id: localId ?? (value.mode === 'model' ? String(value.model_id) : null),
      revision: before.revision + 1, updated_by: principal.principalId, updated_at: nowIso() };
    if (after.mode === 'model') checkProviderModelConfiguration(scope, kind as ModelKind, after.model_id!);
    db.prepare(`INSERT INTO model_selections(tenant_id,kind,mode,model_id,revision,updated_by,updated_at) VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(tenant_id,kind) DO UPDATE SET mode=excluded.mode,model_id=excluded.model_id,revision=excluded.revision,updated_by=excluded.updated_by,updated_at=excluded.updated_at`)
      .run(scope.tenantId, kind, after.mode, after.model_id, after.revision, after.updated_by, after.updated_at);
    appendAudit({ tenantId: scope.tenantId, principalId: principal.principalId, action: 'model.selection.configure', resourceType: 'model_selection',
      resourceId: kind, correlationId, details: { before, after, reason: String(value.reason).trim() } });
    return getModelSettings(principal, scope);
  });
}

import {useEffect, useState} from 'react';
import {api} from '../api';
import {useResource} from '../use-resource';
import {ErrorNotice, Loading, RefreshButton, SuccessNotice} from './ui';
import type {Json} from '../types';
import './fact-verifier-settings.css';

const loadSettings = (signal: AbortSignal) => api<Json>('/api/v1/fact-verifier/settings', {signal});
function SettingsForm() {
  const {data, error: loadError, loading, reload} = useResource(loadSettings);
  const [mode, setMode] = useState('follow_answer'), [modelId, setModelId] = useState(''), [reason, setReason] = useState('');
  const [fallbackId, setFallbackId] = useState('');
  const [saving, setSaving] = useState(false), [error, setError] = useState(''), [notice, setNotice] = useState('');
  useEffect(() => {if (data) {setMode(data.settings.mode); setModelId(data.settings.model_id || ''); setFallbackId(data.settings.fallback_model_id || '');}}, [data]);
  if (!data) return loading ? <Loading label="사실 검증 설정을 불러오고 있습니다" /> : <ErrorNotice message={loadError} onRetry={reload} />;
  const save = async (event: React.FormEvent) => {
    event.preventDefault(); if (saving) return; setSaving(true); setError(''); setNotice('');
    try {
      await api('/api/v1/fact-verifier/settings', {method: 'PATCH', body: JSON.stringify({revision: data.settings.revision, mode,
        model_id: mode === 'model' ? modelId : null, fallback_model_id: mode === 'model' ? fallbackId || null : null, reason: reason.trim()})});
      setReason(''); await reload(); setNotice('사실 검증 설정을 저장했습니다. 다음 검증부터 적용됩니다.');
    } catch (value) {setError(value instanceof Error ? value.message : '설정을 저장하지 못했습니다.');}
    finally {setSaving(false);}
  };
  const readiness: Record<string, string> = {ready: '모델 설정 확인됨', disabled: '의미 검토 꺼짐', extractive_only: '원문 일치 검사 사용', unavailable: '모델 설정 확인 필요'};
  return <div className="fact-verifier-form">
    <p role="status">현재 상태: {readiness[data.readiness] || '확인 필요'}{data.effective_model_id && ` · ${data.effective_model_id}`}</p>
    {data.readiness === 'ready' && <p>연결 응답과 판단 결과는 실제 검증을 실행할 때 확인합니다.</p>}
    {data.settings.fallback_model_id && <p>예비 모델: {data.fallback_readiness === 'ready' ? '설정 확인됨' : '연결 설정 확인 필요'}</p>}
    {data.message && <p>{data.message}</p>}
    {(error || loadError) && <ErrorNotice message={error || loadError} />}{notice && <SuccessNotice message={notice} />}
    {data.can_manage ? <form onSubmit={save}>
      <label>검증 모델 선택 방식<select aria-label="검증 모델 선택 방식" value={mode} disabled={saving} onChange={event => setMode(event.target.value)}>
        <option value="follow_answer">답변용 모델 설정 따르기</option><option value="model">검증용 모델 별도 지정</option><option value="disabled">의미 검토 끄기</option>
      </select></label>
      {mode === 'model' && <label>사실 검증 모델<select aria-label="사실 검증 모델" value={modelId} disabled={saving} required onChange={event => setModelId(event.target.value)}>
        <option value="">등록된 언어 모델 선택</option>{data.models.map((model: Json) => <option key={model.id} value={model.id} disabled={model.status !== 'active' || model.health === 'unhealthy'}>{model.name}{model.status !== 'active' || model.health === 'unhealthy' ? ' · 사용 불가' : ''}</option>)}
      </select></label>}
      {mode === 'model' && <label>연결 실패 시 예비 모델<select aria-label="연결 실패 시 예비 모델" value={fallbackId} disabled={saving} onChange={event => setFallbackId(event.target.value)}>
        <option value="">사용하지 않음</option>{data.models.filter((model: Json) => model.supports_fallback && model.id !== modelId).map((model: Json) =>
          <option key={model.id} value={model.id} disabled={model.status !== 'active' || model.health === 'unhealthy'}>{model.name}</option>)}
      </select></label>}
      {mode === 'model' && fallbackId && <p>연결 실패·시간 초과 때 OpenAI API로 두 단계 검증을 다시 수행합니다. 근거 부족·모순 판정과 권한·사용량 제한은 예비 모델로 우회하지 않습니다.</p>}
      <p>{mode === 'model' ? '답변 모델을 바꾸어도 선택한 검증 모델은 유지됩니다. 주 모델과 설정한 예비 모델을 모두 사용할 수 없으면 자동 반영을 보류합니다.' : mode === 'disabled'
        ? '원문과 정확히 일치하는 주장은 출처 검사를 거쳐 자동 반영될 수 있습니다. 재서술·번역은 의미 검토가 필요하므로 보류합니다.'
        : '답변용 연결이 의미 검토를 지원하면 같은 모델로 검증합니다. 지원하지 않으면 원문 일치 검사만 수행합니다.'}</p>
      <label>설정 변경 이유<textarea aria-label="사실 검증 설정 변경 이유" value={reason} disabled={saving} minLength={5} maxLength={2000} required onChange={event => setReason(event.target.value)} /></label>
      <div className="fact-verifier-actions"><button className="primary-button" disabled={saving || reason.trim().length < 5 || mode === 'model' && !modelId}>{saving ? '저장 중…' : '사실 검증 설정 저장'}</button>
        <RefreshButton onClick={reload} loading={loading} disabled={saving} /></div>
    </form> : <p>모델 선택은 관리자 사용자 계정에서 변경할 수 있습니다.</p>}
    <p>모든 방식에서 출처 신뢰·원문 버전·권한·수치·부정 표현 검사는 유지됩니다. 검증 중 설정이 바뀌면 최신 설정으로 다시 검증해야 합니다.</p>
  </div>;
}
export function FactVerifierSettings() {
  const [open, setOpen] = useState(false);
  return <section className="panel fact-verifier-settings" aria-label="사실 검증 모델 설정"><div className="panel-head"><div><h2>사실 검증 모델</h2><p>지식 자동 반영에 사용할 모델을 답변용 모델과 별도로 선택할 수 있습니다.</p></div>
    <button type="button" className="outline-button" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? '설정 닫기' : '검증 모델 설정'}</button></div>{open && <SettingsForm />}</section>;
}

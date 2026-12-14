import { useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { useResource } from '../use-resource';
import { ErrorNotice, Loading, RefreshButton, SuccessNotice } from './ui';
import type { Json } from '../types';
import './model-settings.css';

const loadSettings = (signal: AbortSignal) => api<Json>('/api/v1/model-settings', { signal });
const names: Record<string, string> = { llm: '답변 모델', embedding: '임베딩 모델' };

function EmbeddingIndex({ component }: { component: Json }) {
  const [running, setRunning] = useState(false), [done, setDone] = useState(false), [count, setCount] = useState(0), [error, setError] = useState('');
  const cursor = useRef<string | undefined>(undefined), stop = useRef(false), mounted = useRef(true), active = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; stop.current = true; }; }, []);
  const run = async () => {
    if (active.current) return;
    active.current = true; stop.current = false; setRunning(true); setDone(false); setError('');
    try {
      while (!stop.current) {
        const result = await api<Json>('/api/v1/models/embeddings/index', { method: 'POST', body: JSON.stringify({
          after: cursor.current, limit: 128, model_id: component.effective_model_id, selection_revision: component.settings.revision,
        }) });
        if (result.next_cursor && result.next_cursor === cursor.current) throw new Error('색인 진행 위치가 갱신되지 않았습니다. 설정을 새로고침하세요.');
        cursor.current = result.next_cursor || undefined;
        if (mounted.current) setCount(value => value + result.processed);
        if (!result.next_cursor) { if (mounted.current) setDone(true); break; }
      }
    } catch (value) { if (mounted.current) setError(value instanceof Error ? value.message : '색인하지 못했습니다.'); }
    finally { active.current = false; if (mounted.current) setRunning(false); }
  };
  return <div className="embedding-index">
    <p>새 모델은 원문 색인이 필요합니다. 현재 읽을 수 있는 자료를 선택한 모델로 전송하며, 모델의 전송 정책·사용량 제한을 적용합니다.</p>
    <p role="status">{done ? '색인 페이지 확인 완료' : running ? '색인 중' : count ? '색인 일시 중단' : '색인 실행 전'} · 확인한 원문 조각 {count}개</p>
    <p>처리 중 변경되거나 접근이 회수된 원문은 건너뜁니다. 새 자료를 추가하거나 원문을 바꾸면 다시 색인하세요.</p>
    {error && <ErrorNotice message={error} />}
    <div className="model-settings-actions"><button type="button" className="outline-button" disabled={running} onClick={() => { if (done) { cursor.current = undefined; setCount(0); } void run(); }}>{done ? '처음부터 다시 색인' : cursor.current ? '색인 계속' : '원문 색인 시작'}</button>
      {running && <button type="button" className="outline-button" onClick={() => { stop.current = true; }}>현재 요청 후 중단</button>}</div>
  </div>;
}

function LocalModelPicker({ name, origins, value, onChange, saving }: {
  name: string; origins: string[]; value: LocalChoice; onChange: (next: LocalChoice) => void; saving: boolean;
}) {
  const [models, setModels] = useState<string[]>([]);
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  async function discover() {
    setBusy(true); setError(''); setModels([]); onChange({...value, model:''});
    try {
      const result = await api<{models: string[]}>('/api/v1/model-settings/local-models', {method:'POST', body: JSON.stringify({origin:value.origin})});
      setModels(result.models);
      if (!result.models.length) setError('실행 중인 서버에 모델이 없습니다. 모델을 설치하거나 로드한 뒤 다시 시도하세요.');
    } catch (e) { setError(e instanceof Error ? e.message : '모델 목록을 가져오지 못했습니다.'); }
    finally { setBusy(false); }
  }
  if (!origins.length) return <p>서버의 PAIKP_PROVIDER_ORIGINS에 로컬 모델 주소를 추가하고 서버를 다시 시작하세요. Ollama 예시 <code>http://127.0.0.1:11434</code></p>;
  return <>
    <p>지식 서버에서 접근 가능한 OpenAI 호환 주소입니다. 저장하면 선택한 모델을 등록하고 이 조직에 적용합니다.</p>
    <label>로컬 서버<select aria-label={name + ' 로컬 서버'} disabled={saving || busy} value={value.origin} onChange={e => {
      setModels([]); setError(''); onChange({origin:e.target.value, model:''});
    }}>{origins.map(origin => <option key={origin} value={origin}>{origin}/v1</option>)}</select></label>
    <button type="button" className="outline-button" onClick={discover} disabled={saving || busy}>{busy ? '목록 확인 중…' : '모델 목록 불러오기'}</button>
    {error && <ErrorNotice message={error} />}
    {models.length > 0 && <label>로컬 모델 ID<select required aria-label={name + ' 로컬 ID'} value={value.model} disabled={saving}
      onChange={e => onChange({...value, model:e.target.value})}>
      <option value="">모델 선택</option>{models.map(model => <option key={model} value={model}>{model}</option>)}
    </select></label>}
    <p>{name === names.llm ? 'JSON 스키마 출력을 지원하는 대화 모델' : '임베딩 전용 모델'}을 선택하세요. 저장 후 연결 검사로 응답 형식을 확인하세요.</p>
  </>;
}
type LocalChoice = {origin: string; model: string};

function ComponentSettings({ component, models, canManage, saved, origins }: { origins?: string[]; component: Json; models: Json[]; canManage: boolean; saved: (name: string) => Promise<void> }) {
  const name = names[component.kind], setting = component.settings;
  const [local, setLocal] = useState({origin: origins?.[0] || '', model:''});
  const [mode, setMode] = useState(setting.mode), [modelId, setModelId] = useState(setting.model_id || ''), [reason, setReason] = useState('');
  const [saving, setSaving] = useState(false), [error, setError] = useState('');
  const [testing, setTesting] = useState(false), [probe, setProbe] = useState<Json | null>(null);
  const available = models.filter(model => model.kind === component.kind);
  const status = { builtin: '내장 기능 사용', configured: '모델 설정 확인됨', unavailable: '설정 확인 필요' }[String(component.readiness)] || '설정 확인 필요';
  const save = async (event: React.FormEvent) => {
    event.preventDefault(); if (saving) return; setSaving(true); setError('');
    try {
      await api(`/api/v1/model-settings/${component.kind}`, { method: 'PATCH', body: JSON.stringify({
        revision: setting.revision, mode, reason: reason.trim(),
        ...(mode === 'local' ? {local} : {model_id: mode === 'model' ? modelId : null}),
      }) });
      await saved(name);
    } catch (value) { setError(value instanceof Error ? value.message : '설정을 저장하지 못했습니다.'); }
    finally { setSaving(false); }
  };
  const test = async () => {
    if (testing || saving) return;
    setTesting(true); setProbe(null); setError('');
    try {setProbe(await api<Json>(`/api/v1/model-settings/${component.kind}/test`, {method: 'POST', body: JSON.stringify({revision: setting.revision})}));}
    catch (value) {setError(value instanceof Error ? value.message : '연결을 확인하지 못했습니다.');}
    finally {setTesting(false);}
  };
  return <section className="model-component" aria-label={`${name} 선택`}>
    <h3>{name}</h3><p role="status">{status}{component.effective_model_id && ` · ${available.find(model => model.id === component.effective_model_id)?.name || component.effective_model_id}`}</p>
    {component.message && <p>{component.message}</p>}
    {component.readiness === 'configured' && !probe && <p>실제 연결 응답과 처리 품질은 아직 확인하지 않았습니다.</p>}
    {component.index && <p role="status">현재 권한 범위의 원문 {component.index.checked}개 중 의미 검색 색인 {component.index.indexed}개 · 대기 {component.index.pending}개{component.index.truncated ? ' · 검사 한도 초과: 문서 모음별로 확인하세요.' : ''}</p>}
    {canManage && component.readiness === 'configured' && ['http', 'codex'].includes(component.adapter) && <div>
      <p>연결 검사는 합성 문장만 전송하며 모델 사용량이 발생할 수 있습니다. 저장된 설정을 검사합니다.</p>
      <button type="button" className="outline-button" disabled={testing || saving} onClick={test}>{testing ? '연결 확인 중…' : `${name} 연결 검사`}</button>
      {probe && <p role="status">응답 형식 확인 완료 · {probe.elapsed_ms}ms · {new Date(probe.checked_at).toLocaleString()} (답변 품질 검수는 별도)</p>}
    </div>}
    {error && <ErrorNotice message={error} />}
    {canManage ? <form onSubmit={save}>
      <label>{name} 선택 방식<select aria-label={`${name} 선택 방식`} value={mode} disabled={saving} onChange={event => { setMode(event.target.value); setLocal({origin: origins?.[0] || '', model:''}); }}>
        <option value="server">서버 기본 설정 따르기</option><option value="builtin">내장 기능 사용</option><option value="model">등록 모델 지정</option>
        {origins && <option value="local">로컬 모델 연결</option>}
      </select></label>
      {mode === 'local' && origins && <LocalModelPicker origins={origins} name={name} saving={saving} value={local} onChange={setLocal} />}
      {mode === 'model' && <label>{name}<select aria-label={name} value={modelId} required disabled={saving} onChange={event => setModelId(event.target.value)}>
        <option value="">모델 선택</option>{modelId && !available.some(model => model.id === modelId) && <option value={modelId} disabled>{modelId} · 등록 정보 없음</option>}
        {available.map(model => <option key={model.id} value={model.id} disabled={model.status !== 'active' || model.health === 'unhealthy'}>{model.name}{model.status !== 'active' || model.health === 'unhealthy' ? ' · 사용 불가' : ''}</option>)}
      </select></label>}
      <p>{mode === 'server' ? '서버의 연결 설정과 기존 활성 모델 선택 규칙을 따릅니다.' : mode === 'builtin'
        ? component.kind === 'llm' ? '생성 모델을 호출하지 않고 검색된 원문에서 근거 문장을 선택합니다. 임베딩 설정은 별도로 적용됩니다.' : '학습된 임베딩 대신 내장 토큰 특징으로 검색합니다.'
        : '이 모델을 사용할 수 없으면 처리를 중단합니다. 다른 모델로 자동 전환하지 않습니다.'}</p>
      <label>변경 이유<textarea aria-label={`${name} 변경 이유`} value={reason} disabled={saving} required minLength={5} maxLength={2000} onChange={event => setReason(event.target.value)} /></label>
      <button className="primary-button" disabled={saving || testing || reason.trim().length < 5 || mode === 'model' && !modelId || mode === 'local' && (!local.model || !origins?.includes(local.origin))}>{saving ? '저장 중…' : `${name} 저장`}</button>
    </form> : <p>모델 선택은 관리자 사용자 계정에서 변경할 수 있습니다.</p>}
    {canManage && component.kind === 'embedding' && component.adapter === 'http' && component.readiness === 'configured' && <EmbeddingIndex component={component} />}
  </section>;
}

function SettingsForm() {
  const { data, error, loading, reload } = useResource(loadSettings);
  const [notice, setNotice] = useState('');
  if (!data) return loading ? <Loading label="모델 설정을 불러오고 있습니다" /> : <ErrorNotice message={error} onRetry={reload} />;
  const saved = async (name: string) => { await reload(); setNotice(`${name} 설정을 저장했습니다. 다음 요청부터 적용됩니다.`); };
  return <div className="model-settings-body">{notice && <SuccessNotice message={notice} />}{error && <ErrorNotice message={error} onRetry={reload} />}
    <div className="model-settings-actions"><RefreshButton onClick={reload} loading={loading} /></div>
    <div className="model-settings-grid">{data.components.map((component: Json) => <ComponentSettings key={`${component.kind}:${component.settings.revision}`} component={component} models={data.models} canManage={data.can_manage} origins={data.local_origins} saved={saved} />)}</div>
    <p>기존 지식과 이전 모델의 색인을 보존합니다. 사실 검증 모델을 별도로 지정했다면 해당 선택도 유지됩니다. 외부 Agent의 연결 설정은 영향을 받지 않습니다.</p>
  </div>;
}
export function ModelSettings() {
  const [open, setOpen] = useState(false);
  return <section className="panel model-settings" aria-label="답변과 검색 모델 설정"><div className="panel-head"><div><h2>답변과 검색 모델</h2><p>답변 생성과 의미 검색에 사용할 모델을 각각 선택합니다.</p></div>
    <button type="button" className="outline-button" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? '모델 설정 닫기' : '모델 선택 설정'}</button></div>{open && <SettingsForm />}</section>;
}

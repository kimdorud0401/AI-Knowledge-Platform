import {useRef, useState} from 'react';
import {api, formatBytes, formatDate} from '../api';
import {useResource} from '../use-resource';
import {ErrorNotice, Loading, SuccessNotice} from './ui';
import type {Json} from '../types';
import './package-transfer.css';

type Choice = {decision: '' | 'map' | 'deny'; principalId: string};
type Choices = Record<string, Choice>;
const administrator = (identity: Json) => !identity.principal?.agent && identity.principal?.roles?.some((role: string) => ['admin','knowledge-admin','platform-admin'].includes(role));
const load = async (signal: AbortSignal): Promise<Json> => {
  const identity = await api<Json>('/api/v1/me', {signal});
  if (!administrator(identity)) return {allowed: false};
  const [access, collections] = await Promise.all([api<Json>('/api/v1/packages/access', {signal}), api<Json>('/api/v1/collections', {signal})]);
  return {...access, collections: collections.collections || [], allowed: true};
};
const complete = (sources: string[], choices: Choices) => sources.every(source => choices[source]?.decision === 'deny' || choices[source]?.decision === 'map' && Boolean(choices[source].principalId.trim()));
const mappings = (sources: string[], choices: Choices) => sources.map(source => ({source_principal_id: source,
  destination_principal_id: choices[source].decision === 'deny' ? null : choices[source].principalId.trim()}));
const messages: Record<string, string> = {
  PACKAGE_EXPORT_SCOPE_DENIED: '읽을 수 없는 자료가 포함되어 있습니다. 접근 권한을 확인하거나 읽을 수 있는 컬렉션을 선택하세요.',
  PACKAGE_SOURCE_ACL_UNMAPPED: '모든 원래 계정을 현재 계정에 연결하거나 접근을 허용하지 않도록 선택하세요.',
  PACKAGE_DESTINATION_IDENTITY_INVALID: '대상 계정이 비활성 상태이거나 이 공간의 계정이 아닙니다. 활성 계정을 다시 선택하세요.',
  PACKAGE_SOURCE_ACL_CONFLICT: '기존 문서의 출처 또는 접근 제한이 다릅니다. 새 환경으로 옮기거나, 같은 출처에서 이전에 가져온 문서는 덮어쓰기를 선택해 검토하세요.',
  PACKAGE_SOURCE_ACL_REVISION_CONFLICT: '다른 변경으로 접근 계정이 바뀌었습니다. 설정을 닫았다 다시 열어 현재 상태를 확인하세요.',
  PACKAGE_PROVENANCE_SCOPE_INCOMPLETE: '연결된 근거가 다른 컬렉션에 있습니다. 필요한 근거를 포함한 전체 공간을 내보내세요.',
  PACKAGE_STRUCTURED_SCOPE_INCOMPLETE: '사실·관계의 근거가 선택 범위 밖에 있습니다. 전체 공간을 내보내세요.',
};
const errorMessage = (value: unknown) => messages[(value as {code?: string})?.code || ''] || (value as Error)?.message || '요청을 처리하지 못했습니다.';

function IdentityChoices({sources, choices, onChange, options, disabled}: {sources: string[]; choices: Choices; onChange: (choices: Choices) => void; options: Json; disabled: boolean}) {
  return <div className="package-identity-list">{sources.map(source => {
    const choice = choices[source] || {decision: '', principalId: ''};
    return <fieldset key={source} disabled={disabled}><legend>원래 계정: <code>{source}</code></legend>
      <label>이 계정의 자료 접근<select aria-label={`${source} 접근 처리`} value={choice.decision} onChange={event => onChange({...choices, [source]: {...choice, decision: event.target.value as Choice['decision']}})}>
        <option value="">선택하세요</option><option value="map">이 환경의 계정에 연결</option><option value="deny">접근 허용하지 않음</option>
      </select></label>
      {choice.decision === 'map' && <label>이 환경의 계정{options.auth_mode === 'local'
        ? <select aria-label={`${source} 대상 계정`} value={choice.principalId} onChange={event => onChange({...choices, [source]: {...choice, principalId: event.target.value}})}>
          <option value="">활성 계정 선택</option>{(options.destination_accounts || []).map((account: Json) => <option key={account.id} value={account.id}>{account.display_name} ({account.id})</option>)}
        </select>
        : <input aria-label={`${source} 대상 계정`} value={choice.principalId} maxLength={512} placeholder={options.auth_mode === 'oidc' ? '대상 사용자의 정확한 sub 값' : '대상 사용자 ID'} onChange={event => onChange({...choices, [source]: {...choice, principalId: event.target.value}})} />}</label>}
    </fieldset>;
  })}</div>;
}

function AccessEditor({entry, options, onSaved}: {entry: Json; options: Json; onSaved: () => void}) {
  const sources: string[] = entry.source_access.principals;
  const [choices, setChoices] = useState<Choices>(() => Object.fromEntries(entry.identity_mappings.map((mapping: Json) => [mapping.source_principal_id,
    {decision: mapping.destination_principal_id === null ? 'deny' : 'map', principalId: mapping.destination_principal_id || ''}])));
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const pending = useRef(false), request = useRef<{signature: string; key: string} | null>(null);
  const save = async (event: React.FormEvent) => {
    event.preventDefault(); if (pending.current || !complete(sources, choices)) return;
    pending.current = true; setBusy(true); setError('');
    const body = JSON.stringify({revision: entry.revision, identity_mappings: mappings(sources, choices)});
    if (request.current?.signature !== body) request.current = {signature: body, key: crypto.randomUUID()};
    try {
      await api(`/api/v1/packages/access/${encodeURIComponent(entry.document_id)}`, {method: 'PATCH', body, headers: {'idempotency-key': request.current.key}});
      onSaved();
    } catch (value) {setError(errorMessage(value));} finally {pending.current = false; setBusy(false);}
  };
  return <details className="package-access-entry"><summary><span>문서 <code>{entry.document_id}</code></span><span>허용 계정 {entry.destination_principals.length}개</span></summary>
    <p>이관 패키지: <code>{entry.package_id}</code> · 변경 시각: {formatDate(entry.updated_at, true)}</p>
    {!entry.identity_realm_matches && <p role="status">로그인 환경이 바뀌어 접근이 차단되어 있습니다. 현재 계정에 다시 연결하세요.</p>}
    <form onSubmit={event => void save(event)}>
      <IdentityChoices sources={sources} choices={choices} onChange={setChoices} options={options} disabled={busy} />
      {!sources.length && <p>원래 허용된 계정이 없는 문서입니다. 모든 계정의 접근을 차단합니다.</p>}
      {error && <ErrorNotice message={error} />}
      <button className="outline-button" disabled={busy || !complete(sources, choices)}>접근 계정 저장</button>
    </form>
  </details>;
}

export function PackageTransfer() {
  const [open, setOpen] = useState(false);
  return <section className="panel package-transfer"><div className="panel-head"><div><h2>지식 패키지 이관</h2><p>출처와 접근 제한을 함께 옮기고, 이 환경의 사용자에 연결합니다.</p></div>
    <button type="button" className="outline-button" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? '이관 설정 닫기' : '이관 설정 열기'}</button></div>
    {open && <TransferSettings />}</section>;
}
function TransferSettings() {
  const {data, loading, error: loadError, reload} = useResource(load);
  const [collectionId, setCollectionId] = useState(''), [strategy, setStrategy] = useState('skip');
  const [bundle, setBundle] = useState<Json | null>(null), [preview, setPreview] = useState<Json | null>(null), [choices, setChoices] = useState<Choices>({});
  const [filename, setFilename] = useState(''), [busy, setBusy] = useState(false), [finished, setFinished] = useState(false);
  const [error, setError] = useState(''), [notice, setNotice] = useState('');
  const pending = useRef(false), request = useRef<{signature: string; key: string} | null>(null);
  const act = async (work: () => Promise<void>) => {
    if (pending.current) return;
    pending.current = true; setBusy(true); setError(''); setNotice('');
    try {await work();} catch (value) {setError(errorMessage(value));} finally {pending.current = false; setBusy(false);}
  };
  const inspect = (file: File) => act(async () => {
    setPreview(null); setBundle(null); setChoices({}); setFinished(false); setFilename(file.name); request.current = null;
    if (file.size > 20 * 1024 * 1024) throw new Error('이 화면에서는 20MB 이하의 패키지 파일을 선택하세요. 더 큰 패키지는 API로 이관할 수 있습니다.');
    let document: Json; try {document = JSON.parse(await file.text());} catch {throw new Error('JSON 패키지 파일을 읽을 수 없습니다. 내보낸 원본 파일을 선택하세요.');}
    const result = await api<Json>('/api/v1/packages/import/preview', {method: 'POST', body: JSON.stringify({package: document, merge_strategy: strategy})});
    setBundle(document); setPreview(result);
  });
  const changeStrategy = (value: string) => act(async () => {
    setFinished(false); setPreview(null); setStrategy(value);
    if (bundle) setPreview(await api<Json>('/api/v1/packages/import/preview', {method: 'POST', body: JSON.stringify({package: bundle, merge_strategy: value})}));
  });
  const sources: string[] = (preview?.required_identities || []).map((row: Json) => row.source_principal_id);
  const importPackage = () => act(async () => {
    if (!preview || !bundle || !complete(sources, choices) || finished) return;
    const body = JSON.stringify({package: bundle, merge_strategy: strategy, identity_mappings: mappings(sources, choices)});
    if (request.current?.signature !== body) request.current = {signature: body, key: crypto.randomUUID()};
    const result = await api<Json>('/api/v1/packages/import', {method: 'POST', body, headers: {'idempotency-key': request.current.key}});
    setFinished(true);
    setNotice(result.status === 'approval_required' ? `승인 요청 ${result.approval_id}을 등록했습니다. 검토함에서 다른 관리자가 현재 변경 내용을 확인하면 반영합니다.`
      : '지식 패키지를 가져왔습니다. 출처 신뢰도와 사실 판정은 이 환경에서 다시 검증합니다.');
    void reload();
  });
  const exportPackage = () => act(async () => {
    const result = await api<Json>('/api/v1/packages/export', {method: 'POST', body: JSON.stringify(collectionId ? {scope_type: 'collection', collection_id: collectionId} : {scope_type: 'tenant'})});
    const url = URL.createObjectURL(new Blob([JSON.stringify(result.package, null, 2)], {type: 'application/json'})), link = document.createElement('a');
    link.href = url; link.download = `${result.package_id}.json`; link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
    setNotice('접근 가능한 자료의 출처와 권한을 담은 패키지를 내보냈습니다.');
  });
  if (!data) return loading ? <Loading label="이관 설정을 불러옵니다" /> : <ErrorNotice message={loadError} onRetry={reload} />;
  if (!data.allowed) return <p>지식 패키지 이관과 접근 계정 관리는 관리자 계정에서 사용할 수 있습니다.</p>;
  return <div className="package-transfer-body">
    {(error || loadError) && <ErrorNotice message={error || loadError} />}{notice && <SuccessNotice message={notice} />}
    <div className="package-transfer-grid"><section><h3>패키지 내보내기</h3>
      <label>자료 범위<select aria-label="내보낼 자료 범위" value={collectionId} disabled={busy} onChange={event => setCollectionId(event.target.value)}>
        <option value="">전체 공간</option>{data.collections.map((item: Json) => <option key={item.id} value={item.id}>{item.name}</option>)}
      </select></label><p>범위 내 모든 원문을 읽을 수 있어야 합니다. 연결기의 비밀번호와 실행 설정은 포함하지 않습니다.</p>
      <button type="button" className="outline-button" disabled={busy} onClick={() => void exportPackage()}>JSON 패키지 내보내기</button>
    </section><section><h3>패키지 가져오기</h3>
      <label>기존 항목 처리<select aria-label="기존 항목 처리" value={strategy} disabled={busy} onChange={event => void changeStrategy(event.target.value)}>
        <option value="skip">기존 항목과 접근 계정 유지</option><option value="overwrite">덮어쓰기 · 다른 관리자 승인 필요</option>
      </select></label>
      <label>패키지 파일<input type="file" aria-label="패키지 파일" accept=".json,application/json" disabled={busy} onChange={event => {const file = event.target.files?.[0]; if (file) void inspect(file); event.currentTarget.value = '';}} /></label>
      {filename && <p className="package-filename">선택한 파일: {filename}</p>}
    </section></div>
    {preview && <section className="package-import-preview" aria-label="패키지 가져오기 미리보기"><h3>가져오기 미리보기</h3>
      <p>{formatBytes(preview.size_bytes)} · 접근 제한 문서 {preview.restricted_documents}개 · 기존 지식 충돌 {preview.conflicts.length}개</p>
      {preview.retained_access_documents.length > 0 && <p>이미 이관한 문서 {preview.retained_access_documents.length}개의 현재 접근 계정은 그대로 유지합니다.</p>}
      {sources.length > 0 && <p>각 원래 계정을 현재 환경의 계정에 연결하거나 접근을 허용하지 않도록 선택하세요. 같은 ID도 자동 연결하지 않습니다.</p>}
      {preview.auth_mode === 'oidc' && <p>사용자 식별자(sub)는 {preview.oidc_issuer}에서 확인한 값을 입력하세요.</p>}
      <IdentityChoices sources={sources} choices={choices} onChange={value => {setChoices(value); setFinished(false);}} options={preview} disabled={busy || finished} />
      <p>접근 계정을 연결해도 컬렉션·프로젝트·보안 등급 제한은 계속 적용됩니다. 이관한 사실 판정은 과거 이력으로 보관합니다.</p>
      <button type="button" className="primary-button" disabled={busy || finished || !complete(sources, choices)} onClick={() => void importPackage()}>
        {finished ? '가져오기 요청 완료' : preview.approval_required ? '가져오기 승인 요청' : '지식 패키지 가져오기'}</button>
    </section>}
    <section><h3>이관한 문서의 접근 계정</h3><p>계정 연결을 바꾸거나 접근을 회수할 수 있습니다. 회수한 계정과 그 계정의 Agent에는 다음 조회부터 제한이 적용됩니다.</p>
      {!data.documents.length && <p>이관한 접근 제한 문서가 없습니다.</p>}
      {data.documents.map((entry: Json) => <AccessEditor key={`${entry.document_id}:${entry.revision}`} entry={entry} options={data} onSaved={() => {setNotice('이관 문서의 접근 계정을 변경했습니다.'); void reload();}} />)}
    </section>
  </div>;
}

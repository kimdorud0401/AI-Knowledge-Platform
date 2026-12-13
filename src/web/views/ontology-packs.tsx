import React, { useEffect, useRef, useState } from 'react';
import { api, ApiError } from '../api';
import { ErrorNotice, Loading, PageHeading, RefreshButton, SuccessNotice } from '../components/ui';
import { OntologyEditor } from '../components/ontology-editor';
import { OntologyImport } from '../components/ontology-import';
import { OntologyExport } from '../components/ontology-export';
import { OwlAnalysis } from '../components/owl-analysis';
import { OntologyRelationCandidates } from '../components/ontology-relation-candidates';
import {OntologyEntityDiagnostics} from '../components/ontology-entity-diagnostics';
import { deletionDependencies, draftDefinition, draftError, type EditorDraft, type Vocabulary } from '../ontology-editor-model';

type Pack = {
  id: string; name: string; description: string; collection_id: string | null; version: string;
  status: 'draft' | 'active' | 'paused' | 'archived'; health?: string;
  metrics?: { documents: number; chunks: number; nodes: number; edges: number; definitions: number; extensions: number; applied_extensions: number; pending_extensions: number; versions: number };
  checks?: Array<{ code: string; severity: string; message: string }>;
};
type Collection = { id: string; name: string };
type Extension = { id: string; description: string; status: string; change_kind: string; created_at: string; applied_at?: string };
type Version = { id: string; version: string; change_kind: string; compatibility_grade: string; created_at: string; is_current: boolean; changelog: Array<{ summary?: string }> };
type OntologyItem = string | Record<string, unknown>;
type OntologyState = {
  classes?: OntologyItem[]; properties?: OntologyItem[]; relation_types?: OntologyItem[]; constraints?: OntologyItem[];
  tool_aliases?: Record<string, unknown>;
};
type PackDetails = { extensions: Extension[]; versions: Version[]; current_version: string; state?: OntologyState };
const statusNames: Record<string, string> = { draft: '초안', active: '사용 중', paused: '일시중지', archived: '보관', applied: '적용 완료', pending_review: '승인 대기', rejected: '반려', removed: '삭제됨' };
const changeNames: Record<string, string> = { addition: '추가', removal: '삭제', narrowing: '범위 축소', description: '설명 변경', rollback: '복원' };
const emptyChange = { description: '', classes: '[]', properties: '[]', relation_types: '[]', constraints: '[]' };
function editError(value: unknown): string {
  if (value instanceof ApiError) {
    if (value.code === 'ONTOLOGY_IMPORT_CONFLICT') return '팩이 변경되었거나 정의가 충돌합니다. 다시 미리보기를 실행해 변경 사항을 확인하세요.';
    if (value.code === 'ONTOLOGY_STATE_INVALID') return '다른 정의가 이 항목을 사용하거나 연결 대상이 올바르지 않습니다. 연결된 종류와 규칙을 확인한 뒤 다시 시도하세요.';
    if (value.code === 'ONTOLOGY_PACK_ARCHIVED') return '보관된 지식 묶음입니다. 상태를 변경한 뒤 편집하세요.';
    if (value.status === 403) return '변경 권한이 없습니다. 지식 검수자 또는 관리자 권한을 확인하세요.';
  }
  return value instanceof Error ? value.message : '변경을 저장하지 못했습니다. 입력 내용은 유지됩니다. 다시 시도하세요.';
}

function itemName(item: OntologyItem, index: number): string {
  if (typeof item === 'string') return item;
  return String(item.name ?? item.id ?? item.relation_type ?? item.property ?? item.type ?? `정의 ${index + 1}`);
}

function itemDescription(item: OntologyItem): string {
  if (typeof item === 'string') return '';
  return String(item.description ?? item.comment ?? item.label ?? '');
}

export function OntologyPacksView() {
  const [packs, setPacks] = useState<Pack[]>([]);
  const [collections, setCollections] = useState<Collection[]>([]);
  const [selectedId, setSelectedId] = useState('');
  const [details, setDetails] = useState<PackDetails>({ extensions: [], versions: [], current_version: '0.0.0', state: {} });
  const [effective, setEffective] = useState<Vocabulary>({});
  const [drafts, setDrafts] = useState<Record<string, EditorDraft | null>>({});
  const draft = drafts[selectedId] || null;
  const setDraft = (value: EditorDraft | null) => setDrafts((previous) => ({ ...previous, [selectedId]: value }));
  const [newPack, setNewPack] = useState({ name: '', description: '', collection_id: '' });
  const [editPack, setEditPack] = useState({ name: '', description: '', collection_id: '', status: 'active' });
  const [changes, setChanges] = useState<Record<string, typeof emptyChange>>({});
  const change = changes[selectedId] || emptyChange;
  const setChange = (value: typeof emptyChange) => setChanges((previous) => ({ ...previous, [selectedId]: value }));
  const loadSequence = useRef(0);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const selected = packs.find((pack) => pack.id === selectedId);
  const vocabulary: Array<{ label: string; items: OntologyItem[] }> = [
    { label: '클래스', items: details.state?.classes || [] },
    { label: '속성', items: details.state?.properties || [] },
    { label: '관계 유형', items: details.state?.relation_types || [] },
    { label: '제약', items: details.state?.constraints || [] },
    { label: '도구 별칭', items: Object.entries(details.state?.tool_aliases || {}).map(([name, target]) => ({ name, target })) },
  ];

  const load = async (preferredId = selectedId) => {
    const sequence = ++loadSequence.current;
    setLoading(true); setError('');
    try {
      const [catalog, overview] = await Promise.all([
        api<{ packs: Pack[] }>('/api/v1/ontology/packs'), api<{ collections: Collection[] }>('/api/v1/overview'),
      ]);
      const nextPacks = catalog.packs || [];
      const nextId = nextPacks.some((pack) => pack.id === preferredId) ? preferredId : nextPacks[0]?.id || '';
      const [history, vocabulary] = nextId ? await Promise.all([
        api<PackDetails>(`/api/v1/ontology/extensions?scope_type=package&package_id=${encodeURIComponent(nextId)}`),
        api<Vocabulary>(`/api/v1/ontology?package_id=${encodeURIComponent(nextId)}`),
      ]) : [{ extensions: [], versions: [], current_version: '0.0.0', state: {} }, {}];
      if (sequence !== loadSequence.current) return false;
      setPacks(nextPacks); setCollections(overview.collections || []); setSelectedId(nextId); setDetails(history);
      setEffective(vocabulary);
      if (nextId) {
        const pack = nextPacks.find((item) => item.id === nextId)!;
        setEditPack({ name: pack.name, description: pack.description || '', collection_id: pack.collection_id || '', status: pack.status });
      }
      return true;
    } catch (value) {
      if (sequence === loadSequence.current) { setSelectedId(''); setError((value as Error).message); }
      return false;
    }
    finally { if (sequence === loadSequence.current) setLoading(false); }
  };
  useEffect(() => { void load(''); return () => { loadSequence.current += 1; }; }, []);

  const perform = async (action: () => Promise<string | void>, message: string) => {
    setBusy(true); setError(''); setNotice('');
    try {
      const resultMessage = await action();
      const refreshed = await load(selectedId);
      setNotice(refreshed ? resultMessage || message : '요청은 처리했지만 최신 상태를 불러오지 못했습니다. 새로고침으로 결과를 확인하세요.');
    }
    catch (value) { setError(editError(value)); }
    finally { setBusy(false); }
  };
  const createPack = async () => {
    setBusy(true); setError(''); setNotice('');
    try {
      const created = await api<Pack>('/api/v1/ontology/packs', { method: 'POST', body: JSON.stringify({ ...newPack, status: 'draft' }) });
      setNewPack({ name: '', description: '', collection_id: '' });
      const refreshed = await load(created.id);
      setNotice(refreshed ? '지식 묶음을 초안으로 만들었습니다. 정의를 추가한 뒤 팩 설정에서 사용 중으로 전환하세요.' : '팩은 만들었지만 최신 상태를 불러오지 못했습니다. 새로고침으로 확인하세요.');
    } catch (value) { setError(editError(value)); }
    finally { setBusy(false); }
  };
  const savePack = () => selected && perform(async () => {
    await api(`/api/v1/ontology/packs/${encodeURIComponent(selected.id)}`, {
      method: 'PATCH', body: JSON.stringify({ ...editPack, collection_id: editPack.collection_id || null }),
    });
  }, '팩 설정을 저장했습니다.');
  const submitDefinition = (value: EditorDraft) => perform(async () => {
    const validation = draftError(value, effective);
    if (validation) throw new Error(validation);
    if (value.removing && deletionDependencies(value, effective).length) throw new Error('이 항목을 사용하는 정의를 먼저 수정하거나 삭제하세요.');
    const result = await api<{ extension?: { status?: string }; approval_id?: string }>('/api/v1/ontology/extensions', {
      method: 'POST', body: JSON.stringify({ scope_type: 'package', package_id: selectedId, description: value.reason.trim(),
        change_kind: value.removing ? 'removal' : value.original || value.kind === 'constraints' || (value.kind === 'properties' && value.required) ? 'narrowing' : 'addition',
        [value.kind]: [value.removing ? value.original : draftDefinition(value)],
      }),
    });
    setDraft(null);
    return result.extension?.status === 'pending_review' || result.approval_id
      ? '변경이 승인 대기 상태입니다. 승인 메뉴에서 요청을 검토할 수 있습니다.'
      : '정의를 저장하고 새 버전을 기록했습니다.';
  }, '정의를 저장했습니다.');
  const applyImport = (document: unknown, previewId: string) => perform(async () => {
    const result = await api<{ extension: { status: string }; approval_id?: string }>('/api/v1/ontology/import', {
      method: 'POST', body: JSON.stringify({ package_id: selectedId, document, preview_id: previewId }),
    });
    if (result.extension.status === 'pending_review' || result.approval_id) {
      return '가져온 정의가 승인 대기 상태입니다. 승인 메뉴에서 검토하세요.';
    }
  }, '가져온 정의를 팩에 적용하고 새 버전을 기록했습니다.');
  const proposeChange = () => selected && perform(async () => {
    const parseList = (value: string, label: string) => {
      let parsed: unknown;
      try { parsed = JSON.parse(value || '[]'); }
      catch { throw new Error(`${label}의 JSON 형식을 확인하세요. 예: ["Customer"]`); }
      if (!Array.isArray(parsed)) throw new Error(`${label}는 JSON 배열이어야 합니다.`);
      return parsed;
    };
    const classes = parseList(change.classes, '클래스');
    const properties = parseList(change.properties, '속성');
    const relation_types = parseList(change.relation_types, '관계 유형');
    const constraints = parseList(change.constraints, '제약');
    const result = await api<{ extension?: { status?: string }; approval_id?: string }>('/api/v1/ontology/extensions', { method: 'POST', body: JSON.stringify({
      scope_type: 'package', package_id: selected.id, description: change.description,
      classes, properties, relation_types, constraints, change_kind: 'addition',
    }) });
    setChange(emptyChange);
    return result.extension?.status === 'pending_review' || result.approval_id
      ? '변경이 승인 대기 상태입니다. 승인 메뉴에서 요청을 검토할 수 있습니다.'
      : '변경을 팩에 적용하고 새 버전을 기록했습니다.';
  }, '팩 변경을 적용하고 새 버전을 기록했습니다.');

  const heading = <PageHeading eyebrow="Ontology governance" title="온톨로지 관리" description="업무에서 쓰는 지식 종류와 연결 규칙을 정합니다. 먼저 지식 묶음을 선택한 뒤 정의를 추가하세요." actions={<RefreshButton onClick={() => load()} loading={loading} disabled={busy} />} />;
  if (loading) return <div className="page">{heading}<Loading label="온톨로지 팩과 모니터링 지표를 불러옵니다" /></div>;
  return <div className="page ontology-page">
    {heading}
    <div className="ontology-packs">
    {error && <ErrorNotice message={error} />}{notice && <SuccessNotice message={notice} />}
    <OntologyRelationCandidates packageId={selectedId || undefined}/>
    {selectedId && <OntologyEntityDiagnostics key={`${selectedId}:${details.current_version}`} packageId={selectedId}/>}
    <OntologyExport key={selectedId} pack={selected?.status === 'active' ? selected : undefined} disabled={busy} />
    <OwlAnalysis key={`owl:${selectedId}`} pack={selected?.status === 'active' ? selected : undefined} disabled={busy} />
    <section className="panel ontology-pack-create">
      <div><h2>새 지식 묶음 만들기</h2><p>문서를 수집하면 문서 모음별 기본 팩이 자동 구성됩니다. 이곳에서 용어와 규칙을 관리하거나 새 업무 팩을 만들 수 있습니다.</p></div>
      <div className="management-actions">
        <label>팩 이름<input disabled={busy} aria-label="새 온톨로지 팩 이름" maxLength={160} value={newPack.name} onChange={(event) => setNewPack({ ...newPack, name: event.target.value })} placeholder="예: 고객 지원" /></label>
        <label>연결 컬렉션<select disabled={busy} aria-label="팩 연결 컬렉션" value={newPack.collection_id} onChange={(event) => setNewPack({ ...newPack, collection_id: event.target.value })}><option value="">전체 지식</option>{collections.map((collection) => <option key={collection.id} value={collection.id}>{collection.name}</option>)}</select></label>
        <label className="ontology-pack-description">설명<input disabled={busy} aria-label="새 온톨로지 팩 설명" value={newPack.description} onChange={(event) => setNewPack({ ...newPack, description: event.target.value })} placeholder="이 팩이 다루는 업무 범위" /></label>
        <button className="primary-button" disabled={busy || !newPack.name.trim()} onClick={() => void createPack()}>팩 만들기</button>
      </div>
    </section>

    <div className="ontology-pack-layout">
      <section className="panel ontology-pack-list"><h2>팩 목록 <span>{packs.length}</span></h2>
        {packs.length === 0 && <p>등록된 팩이 없습니다. 업무 영역별 온톨로지를 팩으로 시작해 보세요.</p>}
        {packs.map((pack) => <button type="button" key={pack.id} disabled={busy} className={`ontology-pack-item ${selectedId === pack.id ? 'selected' : ''}`} aria-pressed={selectedId === pack.id} onClick={() => { setNotice(''); void load(pack.id); }}>
          <span className={`pack-health ${pack.health || 'healthy'}`} aria-label={pack.health === 'warning' ? '점검 필요' : '정상'} />
          <span><b>{pack.name}</b><small>v{pack.version} · {statusNames[pack.status] || pack.status}</small></span>
          <span className="pack-doc-count">{pack.metrics?.documents ?? 0} 문서</span>
        </button>)}
      </section>

      {selected ? <section className="ontology-pack-detail">
        <section className="panel ontology-pack-summary">
          <div className="ontology-pack-heading"><div><span className="eyebrow">Ontology pack</span><h2>{selected.name} <small>v{selected.version}</small></h2><p>{selected.description || '설명이 등록되지 않았습니다.'}</p></div><span className={`pack-status status-${selected.status}`}>{statusNames[selected.status]}</span></div>
          <div className="ontology-pack-metrics">{[
            ['문서', selected.metrics?.documents], ['청크', selected.metrics?.chunks], ['그래프 노드', selected.metrics?.nodes],
            ['관계', selected.metrics?.edges], ['정의', selected.metrics?.definitions], ['버전', selected.metrics?.versions],
          ].map(([label, value]) => <div key={String(label)}><small>{label}</small><b>{Number(value || 0).toLocaleString()}</b></div>)}</div>
          <div className="ontology-pack-checks"><b>운영 상태</b>{selected.checks?.length ? selected.checks.map((check) => <p key={check.code} className={`pack-check ${check.severity}`}><span>{check.severity === 'warning' ? '점검' : '안내'}</span>{check.message}</p>) : <p className="pack-check healthy"><span>정상</span>확인할 문제가 없습니다.</p>}</div>
        </section>

        {selected.status === 'archived' && <p role="status">보관된 팩입니다. 변경하려면 팩 설정에서 상태를 먼저 바꾸세요.</p>}
        {selected.status === 'active' && <OntologyImport key={`import:${selected.id}:${selected.version}`} pack={selected} disabled={busy} onApply={applyImport} />}
        <OntologyEditor key={selected.id} state={details.state || {}} effective={effective} draft={draft} onDraft={setDraft}
          onSubmit={submitDefinition} disabled={busy || selected.status === 'archived'} packName={selected.name} active={selected.status === 'active'} />
        {details.extensions.some((extension) => extension.status === 'pending_review') && <p className="ontology-pending-notice" role="status">승인 대기 중인 변경이 있습니다. 승인 전에는 현재 정의가 유지됩니다. <a href="#/approvals">승인 메뉴 열기</a></p>}
        <details className="panel ontology-pack-vocabulary">
          <summary>고급 정보 · 전체 정의와 내부 조건</summary>
          <div className="ontology-vocabulary-heading"><div><h3>현재 온톨로지 정의</h3><p>이 팩에 저장된 클래스, 속성, 관계 유형과 규칙입니다.</p></div><span>v{details.current_version || selected.version}</span></div>
          <div className="ontology-vocabulary-grid">{vocabulary.map(({ label, items }) => <section key={label}>
            <h4>{label}<span>{items.length}</span></h4>
            {items.length === 0 ? <p>등록된 정의가 없습니다.</p> : <ul>{items.map((item, index) => <li key={`${label}:${itemName(item, index)}:${index}`}>
              <b>{itemName(item, index)}</b>
              {itemDescription(item) && <p>{itemDescription(item)}</p>}
              {typeof item !== 'string' && <details><summary>조건과 연결 정보</summary><pre>{JSON.stringify(item, null, 2)}</pre></details>}
            </li>)}</ul>}
          </section>)}</div>
        </details>

        <section className="panel ontology-pack-settings"><h3>팩 설정</h3><div className="management-actions">
          <label>이름<input disabled={busy} aria-label="팩 이름 수정" value={editPack.name} maxLength={160} onChange={(event) => setEditPack({ ...editPack, name: event.target.value })} /></label>
          <label>컬렉션<select disabled={busy} value={editPack.collection_id} onChange={(event) => setEditPack({ ...editPack, collection_id: event.target.value })}><option value="">전체 지식</option>{collections.map((collection) => <option key={collection.id} value={collection.id}>{collection.name}</option>)}</select></label>
          <label>상태<select disabled={busy} value={editPack.status} onChange={(event) => setEditPack({ ...editPack, status: event.target.value })}><option value="draft">초안</option><option value="active">사용 중</option><option value="paused">일시중지</option><option value="archived">보관</option></select></label>
          <label className="ontology-pack-description">설명<input disabled={busy} aria-label="팩 설명 수정" value={editPack.description} onChange={(event) => setEditPack({ ...editPack, description: event.target.value })} /></label>
          <button className="outline-button" disabled={busy || !editPack.name.trim()} onClick={() => void savePack()}>설정 저장</button>
        </div></section>

        <details className="panel ontology-pack-changes"><summary>고급 편집 · JSON으로 여러 정의 추가·교체</summary><p>복잡한 조건이나 여러 정의를 한 번에 입력할 때 사용합니다. 기존 정의를 교체하면 승인 검토를 거칩니다. 내부 식별자와 기존 조건을 유지하세요.</p>
          {selected.status === 'archived' && <p role="status">보관된 팩입니다. 변경하려면 팩 설정에서 상태를 먼저 바꾸세요.</p>}
          <label>변경 설명<input disabled={busy} aria-label="온톨로지 팩 변경 설명" value={change.description} onChange={(event) => setChange({ ...change, description: event.target.value })} placeholder="예: 고객 지원 문의 유형과 담당 관계 추가" /></label>
          <div className="ontology-json-fields">{(['classes', 'properties', 'relation_types', 'constraints'] as const).map((key) => <label key={key}>{({ classes: '클래스', properties: '속성', relation_types: '관계 유형', constraints: '제약' })[key]}<textarea disabled={busy} rows={4} spellCheck={false} value={change[key]} onChange={(event) => setChange({ ...change, [key]: event.target.value })} /></label>)}</div>
          <button className="primary-button" disabled={busy || Boolean(draft) || selected.status === 'archived' || !change.description.trim() || [change.classes, change.properties, change.relation_types, change.constraints].every((value) => !value.trim() || value.trim() === '[]')} onClick={() => void proposeChange()}>팩 변경 적용</button>
        </details>

        <section className="panel ontology-pack-history"><h3>버전 및 변경 이력</h3>
          {details.versions.length === 0 && <p>아직 버전 이력이 없습니다.</p>}
          <div className="pack-history-list">{details.versions.map((version) => <article key={version.id}>
            <span className="pack-history-version">v{version.version}{version.is_current && <b>현재</b>}</span>
            <span>{changeNames[version.change_kind] || version.change_kind} · {version.compatibility_grade}</span>
            <small>{version.changelog?.[0]?.summary || new Date(version.created_at).toLocaleString()}</small>
          </article>)}</div>
          {details.extensions.length > 0 && <div className="pack-extension-history"><b>변경 목록</b>{details.extensions.map((extension) => <div key={extension.id}><span>{extension.description || changeNames[extension.change_kind] || '온톨로지 변경'}</span><small>{statusNames[extension.status] || extension.status} · {new Date(extension.created_at).toLocaleString()}</small></div>)}</div>}
        </section>
      </section> : <section className="panel ontology-pack-empty"><h2>팩을 선택하세요</h2><p>팩의 문서·그래프 지표와 버전 이력을 확인할 수 있습니다.</p></section>}
    </div>
    </div>
  </div>;
}

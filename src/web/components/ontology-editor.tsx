import { useRef, useState } from 'react';
import {ontologyPropertyTypes,ontologyPropertyTypeLabels} from '../../shared/ontology-property-types';
import { blockedParents, definitionLabel, definitionName, deletionDependencies, directParents, draftDefinition, draftError, kindLabels, listValue, newDraft, relationKey, supportsRequiredFields,
  type Definition, type DefinitionKind, type EditorDraft, type Vocabulary } from '../ontology-editor-model';

export function OntologyEditor({ state, effective, draft, onDraft, onSubmit, disabled, packName, active }: {
  state: Vocabulary; effective: Vocabulary; draft: EditorDraft | null; onDraft: (draft: EditorDraft | null) => void;
  onSubmit: (draft: EditorDraft) => Promise<void>; disabled: boolean; packName: string; active: boolean;
}) {
  const [kind, setKind] = useState<DefinitionKind>('classes');
  const [query, setQuery] = useState('');
  const [error, setError] = useState('');
  const editor = useRef<HTMLDivElement>(null);
  const classes = effective.classes || [];
  const relations = effective.relation_types || [];
  const relationByName = new Map(relations.map(item => [relationKey(item), item]));
  const relationLabel = (name: string) => definitionLabel(relationByName.get(relationKey(name)) || name);
  const relationRules = (value: EditorDraft) => [
    value.minCount ? `최소 ${value.minCount}개` : '최소 제한 없음',
    value.maxCount ? `최대 ${value.maxCount}개` : '최대 제한 없음',
    value.acyclic ? '순환 금지' : '순환 금지 미선택',
    `동시에 성립할 수 없는 관계: ${value.conflictsWith.map(relationLabel).join(', ') || '없음'}`,
    `역관계: ${value.inverseOf ? relationLabel(value.inverseOf) : '없음'}`,
    value.symmetric ? '대칭 관계' : '대칭 미선택',
    value.transitive ? '전이 관계' : '전이 미선택',
    `관계 조합: ${value.propertyChain.every(Boolean) ? value.propertyChain.map(relationLabel).join(' → ') : '없음'}`,
  ].join(' · ');
  const classByName = new Map(classes.map((item) => [definitionName(item), item]));
  const labelFor = (name: string) => definitionLabel(classByName.get(name) || name);
  const parentLabels = (parents: string[]) => parents.map(labelFor).join(' · ') || '없음';
  const start = (next: EditorDraft) => { setError(''); onDraft(next); window.setTimeout(() => editor.current?.querySelector<HTMLInputElement>('input:not(:disabled)')?.focus(), 0); };
  const update = (value: Partial<EditorDraft>) => { if (draft) { setError(''); onDraft({ ...draft, ...value, preview: false }); } };
  const blocked = draft?.kind === 'classes' ? blockedParents(draft.name, classes) : undefined;
  const options = (title: string, field: 'parents' | 'disjointWith' | 'conflictsWith' | 'sources' | 'targets', choices = classes) => <fieldset className="ontology-choice-list"><legend>{title}</legend>{choices.map((item) => {
    const name = definitionName(item);
    const selected = draft?.[field] || [];
    const matches = (id: string) => field === 'conflictsWith' ? relationKey(id) === relationKey(name) : id === name;
    const checked = selected.some(matches);
    return <label key={name}><input aria-label={`${title}: ${definitionLabel(item)}`} type="checkbox" checked={checked}
      disabled={!checked && ((field === 'parents' && blocked?.has(name)) ||
        (field === 'conflictsWith' && draft && matches(draft.name)) ||
        (field === 'disjointWith' && (blocked?.has(name) || name === 'Entity' || draft?.parents.includes(name))))}
      onChange={(event) => update({ [field]: event.target.checked ? [...selected, name] : selected.filter(id => !matches(id)) })} />{definitionLabel(item)}</label>;
  })}</fieldset>;
  const relationSelect = (title: string, value: string, select: (name: string) => void, exclude?: string) =>
    <label>{title}<select aria-label={title} value={definitionName(relationByName.get(relationKey(value)) ?? value)} onChange={event => select(event.target.value)}>
      <option value="">없음</option>
      {value && !relationByName.has(relationKey(value)) && <option value={value}>미등록 관계 · {value}</option>}
      {relations.map(item => {
        const name = definitionName(item);
        return <option key={name} value={name} disabled={exclude !== undefined && relationKey(name) === relationKey(exclude)}>{definitionLabel(item)}</option>;
      })}
    </select></label>;
  const items = (state[kind] || []).filter((item) => `${definitionLabel(item)} ${typeof item === 'object' ? item.description || '' : ''}`.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
  const dependencies = draft?.removing ? deletionDependencies(draft, effective) : [];
  const needsApproval = Boolean(draft?.original || draft?.kind === 'constraints' || (draft?.kind === 'properties' && (draft.required || draft.valueType)));
  return <section className="panel ontology-editor" aria-label="쉬운 온톨로지 편집">
    <div className="ontology-vocabulary-heading"><div><h3>업무 지식의 구조</h3><p>지식 종류를 만들고, 설명 항목과 관계를 연결하세요. 예: 사람 → 담당한다 → 프로젝트</p></div></div>
    <div className="ontology-kind-switch" aria-label="정의 유형">{(Object.keys(kindLabels) as DefinitionKind[]).map((key) => <button type="button" key={key} aria-pressed={kind === key} onClick={() => { setKind(key); setQuery(''); }}>{kindLabels[key]} <span>{state[key]?.length || 0}</span></button>)}</div>
    <div className="ontology-editor-toolbar"><label>정의 찾기<input aria-label="정의 찾기" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="이름이나 설명으로 찾기" /></label><button type="button" className="primary-button" disabled={disabled || Boolean(draft)} onClick={() => start(newDraft(kind))}>{kindLabels[kind]} 추가</button></div>
    <p className="muted">{({ classes: '사람·프로젝트처럼 정보를 묶는 종류입니다. 개별 사람이나 프로젝트 이름은 넣지 않습니다.', properties: '연락처·담당 부서처럼 각 지식에 기록할 설명 항목입니다.', relation_types: '어떤 종류가 어떤 종류와 연결되는지 정합니다. 시작과 도착의 순서가 중요합니다.', constraints: '지식을 등록할 때 빠뜨리면 안 되는 필수 항목을 정합니다.' })[kind]}</p>
    <div className="ontology-definition-list">{!items.length ? <p>{query ? '검색 결과가 없습니다.' : `이 묶음에 등록된 ${kindLabels[kind]}가 없습니다. 위의 추가 버튼으로 시작하세요.`}</p> : items.map((item) => <article key={definitionName(item)}>
      <div><strong>{definitionLabel(item)}</strong>{typeof item === 'object' && <p>{String(item.description || '설명을 추가하면 다른 담당자가 이해하기 쉽습니다.')}</p>}
        {kind === 'classes' && typeof item === 'object' && directParents(item).length > 0 &&
          <p>상위 지식 종류: {parentLabels(directParents(item))}</p>}
        {kind==='properties' && typeof item==='object' && <p>값 형식: {String(item.value_type || '제한 없음')} · {item.required===true?'필수':'선택'} · null {item.nullable===true?'허용':'불가'}</p>}
        {kind === 'relation_types' && typeof item === 'object' && <p className="ontology-relation-sentence">{listValue(item.domain ?? item.source_types ?? item.source_type).map(labelFor).join(' · ') || '시작 종류 미지정'} → {definitionLabel(item)} → {listValue(item.range ?? item.target_types ?? item.target_type).map(labelFor).join(' · ') || '도착 종류 미지정'}</p>}</div>
      <div className="ontology-row-actions"><button type="button" className="outline-button" disabled={disabled || Boolean(draft)} onClick={() => start(newDraft(kind, item))} aria-label={`${definitionLabel(item)} 수정`}>수정</button><button type="button" className="outline-button" disabled={disabled || Boolean(draft)} onClick={() => start({ ...newDraft(kind, item), removing: true })} aria-label={`${definitionLabel(item)} 삭제`}>삭제</button></div>
    </article>)}</div>
    {draft && <div ref={editor} className="ontology-definition-form">
      <h3>{kindLabels[draft.kind]} {draft.removing ? '삭제 검토' : draft.original ? '수정' : '추가'}</h3>
      <p>적용 대상: <b>{packName}</b> · {active ? '사용 중인 지식 묶음' : '현재 검색에 사용하지 않는 지식 묶음'}</p>
      <fieldset disabled={disabled || draft.preview} className="ontology-form-fields">
        <label>표시 이름<input aria-label="정의 표시 이름" maxLength={160} value={draft.label} disabled={draft.removing} onChange={(event) => update({ label: event.target.value })} placeholder={draft.kind === 'classes' ? '예: 고객 문의' : draft.kind === 'relation_types' ? '예: 처리한다' : '예: 담당 부서'} /></label>
        {!draft.removing && <><label>설명<textarea aria-label="정의 설명" rows={2} value={draft.description} onChange={(event) => update({ description: event.target.value })} placeholder="언제 사용하는지 짧게 설명하세요." /></label><label>다른 이름<input aria-label="정의의 다른 이름" value={draft.aliases} onChange={(event) => update({ aliases: event.target.value })} placeholder="예: 고객 질문, 지원 요청 (쉼표로 구분)" /></label>
          {draft.kind === 'classes' && <>
            {options('상위 지식 종류', 'parents', [...classes, ...draft.parents.filter((name) => !classByName.has(name))])}
            <p className="muted">선택한 모든 상위 종류의 설명 항목과 규칙을 물려받습니다. 공통 종류 Entity의 규칙은 항상 적용됩니다. 자기 자신과 하위 종류는 선택할 수 없습니다.</p>
            {options('함께 분류할 수 없는 종류', 'disjointWith', [...classes, ...draft.disjointWith.filter(name => !classByName.has(name))])}
            <p className="muted">같은 개체에 함께 지정할 수 없는 종류를 선택하세요. 하위 종류에도 적용됩니다.</p>
          </>}
          {['properties', 'relation_types'].includes(draft.kind) && options(draft.kind === 'relation_types' ? '시작 지식 종류' : '적용할 지식 종류', 'sources')}
          {draft.kind === 'relation_types' && <>{options('도착 지식 종류', 'targets')}<p className="ontology-relation-sentence" aria-live="polite">{draft.sources.map(labelFor).join(' · ') || '시작 선택'} → {draft.label || '관계 이름'} → {draft.targets.map(labelFor).join(' · ') || '도착 선택'}</p>
            <p className="muted">도착 개체 수와 순환 금지는 일관성 진단에서만 확인하며 관계 저장을 막지 않습니다. 대칭·역관계로 연결된 도착 개체도 한 번씩 셉니다. 개수 제한이 없으면 비워 두세요.</p>
            <label>최소 도착 개체 수<input type="number" min="0" step="1" aria-label="최소 도착 개체 수" value={draft.minCount} onChange={event => update({ minCount: event.target.value })} /></label>
            <label>최대 도착 개체 수<input type="number" min="0" step="1" aria-label="최대 도착 개체 수" value={draft.maxCount} onChange={event => update({ maxCount: event.target.value })} /></label>
            <label className="ontology-checkbox"><input type="checkbox" aria-label="순환 금지" checked={draft.acyclic} onChange={event => update({ acyclic: event.target.checked })} />순환 금지 · 같은 관계를 따라 시작 개체로 돌아오는 경로를 찾습니다.</label>
            {options('동시에 성립할 수 없는 관계', 'conflictsWith', [...relations, ...draft.conflictsWith.filter(name => !relationByName.has(relationKey(name)))])}
            <p className="muted">같은 시작 개체와 도착 개체 사이에 함께 성립할 수 없는 관계를 고르세요.</p>
            <p className="muted">직접 확인된 관계에서 추론할 규칙만 선택하세요. 별도 설정이 없으면 추론하지 않습니다.</p>
            {relationSelect('역관계', draft.inverseOf, inverseOf => update({ inverseOf }), draft.name)}
            <label className="ontology-checkbox"><input type="checkbox" aria-label="대칭 관계" checked={draft.symmetric}
              onChange={event => update({ symmetric: event.target.checked })} />대칭 관계 · 방향을 바꿔도 같은 관계가 성립합니다.</label>
            <label className="ontology-checkbox"><input type="checkbox" aria-label="전이 관계" checked={draft.transitive}
              onChange={event => update({ transitive: event.target.checked })} />전이 관계 · 같은 관계가 이어지면 처음과 끝에도 성립합니다.</label>
            <p className="muted">관계 조합 · 다음 두 관계가 순서대로 이어지면 처음과 끝 사이에 이 관계가 성립합니다. 해제하려면 둘 다 비우세요.</p>
            {relationSelect('첫 번째 관계', draft.propertyChain[0], first => update({ propertyChain: [first, draft.propertyChain[1]] }))}
            {relationSelect('두 번째 관계', draft.propertyChain[1], second => update({ propertyChain: [draft.propertyChain[0], second] }))}

          </>}
          {draft.kind === 'properties' && <><label>값 형식<select aria-label="설명 항목 값 형식" value={draft.valueType} onChange={event=>update({valueType:event.target.value})}><option value="">타입 제한 없음</option>{ontologyPropertyTypes.map(type=><option key={type} value={type}>{ontologyPropertyTypeLabels[type]}</option>)}{draft.valueType && !(ontologyPropertyTypes as readonly string[]).includes(draft.valueType) && <option value={draft.valueType}>미지원 형식: {draft.valueType}</option>}</select></label>
            <label className="ontology-checkbox"><input aria-label="null 값 허용" type="checkbox" checked={draft.nullable} onChange={event=>update({nullable:event.target.checked})}/>null 값을 허용합니다</label>
            <label className="ontology-checkbox"><input aria-label="필수 입력 여부" type="checkbox" checked={draft.required} onChange={(event) => update({ required: event.target.checked })} />등록할 때 반드시 입력해야 합니다</label><p className="muted">선택 항목은 생략할 수 있습니다. 입력한 값은 지정한 형식과 고급 JSON Schema를 모두 만족해야 합니다. 숫자 문자열을 숫자로 자동 변환하지 않습니다.</p></>}
          {draft.kind === 'constraints' && supportsRequiredFields(draft.original) && <><label>규칙을 적용할 지식 종류<select aria-label="규칙 대상" value={draft.sources[0] || ''} onChange={(event) => update({ sources: event.target.value ? [event.target.value] : [], requiredFields: [] })}><option value="">종류 선택</option>{classes.map((item) => <option key={definitionName(item)} value={definitionName(item)}>{definitionLabel(item)}</option>)}</select></label><fieldset className="ontology-choice-list"><legend>필수 설명 항목</legend>{(effective.properties || []).filter((item) => typeof item === 'object' && listValue(item.domain ?? item.entity_types ?? item.entity_type).includes(draft.sources[0])).map((item) => <label key={definitionName(item)}><input aria-label={`필수 설명 항목: ${definitionLabel(item)}`} type="checkbox" checked={draft.requiredFields.includes(definitionName(item))} onChange={(event) => update({ requiredFields: event.target.checked ? [...draft.requiredFields, definitionName(item)] : draft.requiredFields.filter((id) => id !== definitionName(item)) })} />{definitionLabel(item)}</label>)}<small>항목이 없으면 먼저 해당 종류의 설명 항목을 추가하세요.</small></fieldset></>}
          {draft.kind === 'constraints' && !supportsRequiredFields(draft.original) && <p>이 규칙에는 고급 조건이 있습니다. 조건을 보존하며 이름·설명을 수정합니다. 조건 자체를 바꾸려면 아래 고급 편집을 사용하세요.</p>}
        </>}
        <label>변경 이유<input aria-label="쉬운 편집 변경 이유" maxLength={1000} value={draft.reason} onChange={(event) => update({ reason: event.target.value })} placeholder="예: 고객 지원팀의 문의 분류 기준 반영" /></label>
      </fieldset>
      {dependencies.length > 0 && <p role="alert">이 항목을 사용하는 정의가 있습니다: {dependencies.join(', ')}. 먼저 해당 정의의 연결을 수정하거나 삭제한 뒤 다시 시도하세요.</p>}
      {error && <p role="alert">{error}</p>}
      {draft.preview && <div className="ontology-change-review" role="status"><h4>변경 내용을 확인하세요</h4><p><b>{draft.label}</b> · {draft.removing ? '삭제 요청' : draft.original ? '기존 정의 수정' : '새 정의 추가'}</p><p>{draft.reason}</p>
        {draft.kind === 'classes' && !draft.removing && <p>상위 지식 종류: {draft.original &&
          <>{parentLabels(directParents(draft.original))} → </>}{parentLabels(draft.parents)}</p>}
        {draft.kind === 'classes' && !draft.removing && <p>함께 분류할 수 없는 종류: {draft.original &&
          <>{parentLabels(newDraft('classes', draft.original).disjointWith)} → </>}{parentLabels(draft.disjointWith)}</p>}
        {draft.kind === 'relation_types' && !draft.removing && <p>관계 규칙: {draft.original &&
          <>{relationRules(newDraft('relation_types', draft.original))} → </>}{relationRules(draft)}</p>}
        {draft.kind==='properties' && !draft.removing && <p>값 형식: {draft.valueType || '제한 없음'} · {draft.required?'필수':'선택'} · null {draft.nullable?'허용':'불가'}</p>}
        {draft.original && !draft.removing && <p>기존 이름: {definitionLabel(draft.original)} → 변경 이름: {draft.label}<br />기존 설명: {typeof draft.original === 'object' ? String(draft.original.description || '없음') : '없음'}<br />변경 설명: {draft.description || '없음'}</p>}
        <p>{needsApproval ? '기존 데이터에 영향을 줄 수 있어 승인 검토를 거칩니다. 승인 전에는 현재 정의를 유지합니다.' : '저장하면 새 버전으로 기록됩니다. 서버에서 기존 정의에 영향을 주는 변경으로 판단하면 승인 대기로 전환됩니다.'}</p>
        <p>{active ? '적용 후 연결된 문서의 자동 관계를 다시 계산합니다. 검색 결과와 그래프 연결이 달라지고 관련 위키는 재검토가 필요할 수 있습니다.' : '이 묶음을 사용 중으로 전환하면 검색과 자동 관계 생성에 반영됩니다.'}</p>
        {draft.removing && <p>연결된 원문 문서를 삭제하는 작업은 아닙니다.</p>}
      </div>}
      <div className="ontology-row-actions"><button type="button" className="outline-button" disabled={disabled} onClick={() => { onDraft(null); setError(''); }}>편집 취소</button>{draft.preview ? <><button type="button" className="outline-button" disabled={disabled} onClick={() => update({})}>내용 수정</button><button type="button" className="primary-button" disabled={disabled || dependencies.length > 0} onClick={() => void onSubmit(draft)}>{disabled ? '처리 중…' : needsApproval ? '승인 요청' : '정의 저장'}</button></> : <button type="button" className="primary-button" disabled={disabled || dependencies.length > 0} onClick={() => { const message = draftError(draft, effective); setError(message); if (!message) onDraft({ ...draft, preview: true }); }}>변경 내용 확인</button>}</div>
      <details><summary>고급 정보 · 내부 식별자와 저장 형식</summary><pre>{JSON.stringify(draft.removing ? draft.original : draftDefinition(draft), null, 2)}</pre></details>
    </div>}
    <details className="ontology-shared-definitions"><summary>공통 지식 종류 보기 · 이 묶음에서도 사용할 수 있습니다</summary><p>{classes.filter((item) => !(state.classes || []).some((own) => definitionName(own) === definitionName(item))).map(definitionLabel).join(' · ') || '별도의 공통 종류가 없습니다.'}</p><small>공통 정의는 이 화면에서 수정하지 않습니다.</small></details>
  </section>;
}

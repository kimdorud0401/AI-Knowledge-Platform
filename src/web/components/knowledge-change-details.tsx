import type { Json } from '../types';
import { formatDate } from '../api';
import './knowledge-changes.css';
import './fact-verifier-settings.css';

const reasonNames: Record<string, string> = {
  EVIDENCE_UNAVAILABLE: '근거를 찾을 수 없거나 접근할 수 없습니다.', SOURCE_VERSION_CHANGED: '제안 이후 원문 버전이나 해시가 바뀌었습니다.',
  QUOTE_NOT_IN_SOURCE: '인용문이 원문과 일치하지 않습니다.', INCOMPLETE_QUOTE_CONTEXT: '주변 맥락이 빠진 인용입니다.', SEMANTIC_REVIEW_REQUIRED: '원문의 제목·주변 문맥과 주장 사이의 의미를 추가로 검토해야 합니다. 의미 검증기가 없으면 보류됩니다.',
  NUMBER_DATE_OR_UNIT_MISMATCH: '숫자·날짜·단위가 원문과 다릅니다.', NEGATION_MISMATCH: '긍정·부정 표현이 원문과 다릅니다.',
  QUALIFIED_OR_AMBIGUOUS_SOURCE: '가정·예시·불확실한 표현을 포함한 원문입니다.', DERIVED_OR_CIRCULAR_SOURCE: 'AI 생성·파생 자료를 원문 근거로 사용할 수 없습니다.',
  SOURCE_NOT_VERIFIED: '출처와 작성 주체를 먼저 검토해야 합니다.', SOURCE_TIME_MISMATCH: '주장의 기준 시점과 근거의 유효 기간이 다릅니다.',
  SOURCE_PROVENANCE_MISSING: '원문 출처나 해시 기록이 불완전합니다.', INDEPENDENT_SOURCE_REQUIRED: '검토된 1차 자료 또는 독립적인 두 출처가 필요합니다.',
  UNRESOLVED_SOURCE_CONFLICT: '다른 원문에 상충하는 주장이 있습니다.', CONFLICT_SCAN_INCOMPLETE: '조회 가능한 자료가 검사 한도를 넘어 충돌 검사를 완료하지 못했습니다.',
  SOURCE_CHECK_BUDGET_EXCEEDED: '원문 분량이 검사 한도를 초과했습니다. 제안을 나누어 주세요.', VERIFIER_UNAVAILABLE: '검증을 완료하지 못했습니다. 다시 시도하세요.',
  SEMANTIC_NOT_ENTAILED: '원문만으로 재서술한 주장 전체를 뒷받침할 수 없습니다.', SEMANTIC_CONTRADICTION: '주장의 의미가 원문과 반대이거나 모순됩니다.',
  SEMANTIC_DIMENSION_MISMATCH: '대상·수치·조건·부정·시점·인용 주체 중 일치하지 않는 내용이 있습니다.', SEMANTIC_SOURCE_CONFLICT: '같은 시점에 적용되는 다른 자료와 의미가 충돌합니다.',
  SEMANTIC_VERIFIER_UNAVAILABLE: '의미 검토를 완료하지 못했습니다. 모델 연결·응답 형식·사용 한도를 확인한 뒤 다시 검증하세요.',
  SEMANTIC_CONTEXT_CHANGED: '검토 중 자료·접근 범위 또는 모델 설정이 변경되었습니다. 현재 자료로 다시 검증하세요.',
  SEMANTIC_ATTESTATION_INVALID: '완료된 의미 검토 기록을 확인하지 못했습니다. 다시 검증하세요.',
  SEMANTIC_REVIEW_INCOMPLETE: '함께 제출한 주장이 보류되어 전체 의미 검토를 마치지 못했습니다.',
  SEMANTIC_SOURCE_CONTEXT_INCOMPLETE: '원문의 일부 문단을 읽을 수 없어 전체 맥락을 검토하지 못했습니다.',
  SEMANTIC_SCAN_BUDGET_EXCEEDED: '의미 검토 분량이 한도를 넘었습니다. 주장 수나 자료 접근 범위를 줄여 다시 검증하세요.',
  RATE_LIMITED: '검증 호출 한도에 도달했습니다. 잠시 후 다시 시도하세요.', QUOTA_EXCEEDED: '모델 사용 예산을 확인한 뒤 다시 검증하세요.',
  AUTHORIZATION_CHANGED: '검증 중 계정 또는 Agent 권한이 변경되거나 회수되었습니다.', TARGET_UNAVAILABLE: '변경 대상을 더 이상 조회할 수 없습니다.', TARGET_REVISION_CHANGED: '검증 중 대상 지식이 편집되었습니다.',
  SOURCE_CHANGED_DURING_VERIFICATION: '검증 중 원문이나 출처 신뢰가 변경되었습니다.', TITLE_NOT_GROUNDED: '제목이 원문이나 검증된 주장에 근거하지 않습니다.',
  TASK_CANCELLED: '검증 중 작업이 취소되어 반영하지 않았습니다.',
  BUNDLED_WIKI_UNGROUNDED_TEXT: '병합한 요약·본문에 근거가 연결되지 않은 내용이 있습니다.',
  BUNDLED_REVISION_CONFLICT: 'Wiki·원문·배포 기준이 변경되었습니다. 최신 내용으로 다시 비교하세요.',
  BUNDLED_MERGE_UNRESOLVED: '겹친 수정의 해결 방법을 모두 선택해야 합니다.',
  BUNDLED_WIKI_TIME_MISMATCH: 'Wiki에 기록된 기준 시점과 검증 시점이 다릅니다.',
  BUNDLED_WIKI_TARGET_MISMATCH: '배포 항목과 변경할 Wiki가 다릅니다.',
  BUNDLED_WIKI_UNAVAILABLE: '삭제되었거나 사용할 수 없는 Wiki입니다.',
  BUNDLED_WIKI_BASELINE_UNAVAILABLE: '병합에 필요한 이전 배포본을 확인할 수 없습니다.',
  BUNDLED_WIKI_LAYOUT_UNSUPPORTED: 'Wiki 문단 형식이나 길이를 자동 처리할 수 없습니다.',
  TARGET_MANAGED_BY_CONNECTOR: '외부 연결기가 관리하는 원문입니다. 원래 서비스에서 변경해야 합니다.', SELF_REFERENTIAL_SOURCE: '변경할 원문 자신을 독립된 근거로 사용할 수 없습니다.',
  SOURCE_WRITE_FAILED: '검증 이후 원문 저장을 완료하지 못했습니다. 저장 상태를 확인하고 다시 제안하세요.', DOCUMENT_CONTENT_CONFLICT: '같은 내용의 다른 원문이 있습니다. 기존 문서를 확인하세요.',
  GROUNDING_RULE_UNAVAILABLE: '사용할 문장 대응 규칙이 없거나 버전이 변경되었습니다.', STRUCTURED_ENTITY_UNAVAILABLE: '문장에 연결할 항목을 조회할 수 없습니다.',
  STRUCTURED_ENTITY_AMBIGUOUS: '동일한 이름의 항목이 있어 대상을 확정할 수 없습니다.', STRUCTURED_BINDING_AMBIGUOUS: '대상이나 값에 추가 문장·조건이 있어 대응을 확정할 수 없습니다.',
  ENTITY_IDENTITY_UNRESOLVED:'원문에 등장한 이름의 실제 대상이 아직 확인되지 않았습니다.',
  ENTITY_SOURCE_UNAVAILABLE:'등록 근거의 버전·해시 또는 접근 권한이 바뀌었습니다.',
  ENTITY_SOURCE_UNREVIEWED:'원천 ID를 확인한 사람이 작성한 1차 자료로 검수해야 합니다.',
  ENTITY_STRUCTURED_SOURCE_REQUIRED:'개체 목록을 담은 JSON 원문이 필요합니다.',
  ENTITY_SOURCE_ID_AMBIGUOUS:'원천 ID에 해당하는 항목이 없거나 여러 개입니다.',
  ENTITY_METADATA_MISMATCH:'이름·유형·속성이 등록 근거와 다릅니다.',
  ENTITY_MENTION_MISMATCH:'연결할 이름 후보의 유형·이름·문서 범위가 다릅니다.',
  ENTITY_MENTION_MAPPING_UNPROVEN:'원문에 해당 문서·버전·이름의 대응이 명시되어 있지 않습니다.',
  ENTITY_MENTION_CONFLICT:'이 이름 후보는 다른 원천 ID에 연결되어 있습니다.',
  ENTITY_IDENTITY_CONFLICT:'같은 원천 ID의 등록 내용이 다릅니다. 현재 개체의 기준 버전으로 변경을 제안하세요.',
  ENTITY_TARGET_IDENTITY_CHANGED:'기존 개체의 원천 ID나 저장 범위는 바꿀 수 없습니다.',
  ENTITY_TARGET_UNAVAILABLE:'기존 개체의 등록 근거를 조회할 수 없습니다.',
  ENTITY_REGISTRATION_UNAVAILABLE:'개체 등록을 완료하지 못했습니다. 원문과 등록 상태를 확인하세요.',
  AUTO_IDENTITY_REVIEW_REQUIRED:'이전 자동 추출 관계의 대상 식별을 다시 검사해야 합니다.',
  RELATION_CONTEXT_REVIEW_REQUIRED:'이전에 반영된 관계의 원문 문맥을 다시 검토해야 합니다. 검토 전에는 확정 관계로 사용하지 않습니다.',
  SOURCE_CONTEXT_CHANGED:'원문의 제목이나 문맥이 변경되어 기존 검증을 다시 확인해야 합니다.',
  STRUCTURED_MEANING_MISMATCH: '관계의 방향·대상·값이 근거 문장과 일치하지 않습니다.', STRUCTURED_ONTOLOGY_INVALID: '현재 온톨로지의 속성·관계 조건과 맞지 않습니다.',
  STRUCTURED_FACT_EXISTS: '동일한 사실이 있습니다. 현재 항목의 변경으로 다시 제안하세요.', STRUCTURED_FACT_CONFLICT: '현재 사실과 값이 다릅니다. 양쪽 근거를 검토해야 합니다.',
  STRUCTURED_CONTEXT_CHANGED: '검증 중 대상 항목이나 문장 대응 규칙·온톨로지가 변경되었습니다.', STRUCTURED_TARGET_IDENTITY_CHANGED: '기존 항목의 주체나 서술어를 바꿀 수 없습니다. 별도 사실로 제안하세요.',
};
export const explainKnowledgeChangeReason = (reason: string) => reasonNames[reason] || `추가 검토가 필요합니다 (${reason}).`;
const explain = explainKnowledgeChangeReason;
const snapshotText = (snapshot: Json | null) => {
  if (!snapshot) return '(새 지식)';
  if (typeof snapshot.normalized_content === 'string') return snapshot.normalized_content;
  if(snapshot.identity_registration) return `${snapshot.name} · ${snapshot.type}\n원천 ID: ${snapshot.identity_registration.namespace} / ${snapshot.identity_registration.source_id}\n속성: ${snapshot.properties_json}\n연결된 이름 후보: ${(snapshot.mention_bindings||[]).length}개`;
  if (snapshot.predicate) return `주체: ${snapshot.subject_id}\n속성: ${snapshot.predicate}\n값: ${snapshot.object_text}`;
  if (snapshot.source_id && snapshot.target_id) return `${snapshot.label}\n\n${snapshot.source_id} → ${snapshot.type} → ${snapshot.target_id}`;
  let sections: unknown[] = [];
  try { const body = JSON.parse(snapshot.body_json || '{}'); if (Array.isArray(body.sections)) sections = body.sections; } catch { /* Legacy snapshot without structured body. */ }
  return [...new Set([snapshot.title, snapshot.summary, ...sections.map((section) => typeof section === 'string' ? section : JSON.stringify(section))].filter(Boolean))].join('\n\n');
};

export function KnowledgeChangeDetails({ change }: { change: Json }) {
  return <div className="change-detail"><p>{change.connection_id ? '원격 Agent 요청' : '사용자 요청'} · {{source:'원문',wiki:'Wiki',faq:'FAQ',statement:'사실',relation:'관계',entity:'원천 ID 등록'}[change.target_type as string]}{change.target_type!=='entity'&&` · ${change.proposal.claims.length}개 주장`}</p>
        {change.proposal.entity&&<blockquote><p>{change.proposal.entity.name} · {change.proposal.entity.type}</p><p>원천 ID: {change.proposal.entity.namespace} / {change.proposal.entity.source_id}</p><footer>등록 근거 v{change.proposal.entity.document_version} · {change.proposal.entity.evidence_id}<br/><small>해시 {change.proposal.entity.content_hash}</small></footer></blockquote>}
        {change.identity_review&&!change.identity_review.current&&<p className="verification-policy">등록 근거나 개체 정보가 변경되었습니다. 최신 원문으로 다시 등록하기 전까지 현재 지식에서 제외됩니다.</p>}
        {change.proposal.as_of && <p>사실 기준 시점: {formatDate(change.proposal.as_of, true)}</p>}
        {change.source_review?.stale && <p className="verification-policy">이 반영 버전의 근거가 변경되었거나 유효기간이 지났습니다. {change.source_review.is_current ? '현재 검색과 답변에서 제외됩니다. 최신 근거로 변경안을 다시 제출하세요.' : '과거 반영 이력이므로 현재 문서의 상태는 최신 버전에서 확인하세요.'}</p>}
        {change.structured_review?.stale && <p className="verification-policy">이 사실·관계의 근거 또는 대응 규칙이 변경되었습니다. {change.structured_review.is_current ? '현재 사실과 그래프에서 제외됩니다. 최신 자료로 다시 검증하세요.' : '과거 반영 이력입니다. 현재 항목의 상태를 확인하세요.'}</p>}
        {change.verification.semantic && <p>의미 검토: {change.verification.semantic.rounds?.length || 0}회 완료 · 모델 {change.verification.semantic.model?.model_id} · {change.verification.semantic.prompt_version}</p>}
        {change.verification.grounding && <p>문장 대응 검사: {change.verification.grounding.passed ? '통과' : '검토 필요'}{change.verification.grounding.rendered && ` · ${change.verification.grounding.rendered}`}</p>}
        {change.verification.hold_reasons?.length > 0 && <ul>{change.verification.hold_reasons.map((reason: string) => <li key={reason}>{explain(reason)}</li>)}</ul>}
        <ol className="claim-checks">{change.proposal.claims.map((claim: Json) => {
          const check = change.verification.claims?.find((item: Json) => item.claim_id === claim.id);
          return <li key={claim.id}><b>{claim.text}</b><span>{check?.supported ? change.verification.semantic ? '원문 대조·의미 검토 통과' : '원문 일치 검사 통과' : '검토 필요'}</span>
            {check?.reasons?.length > 0 && <ul>{check.reasons.map((reason: string) => <li key={reason}>{explain(reason)}</li>)}</ul>}
            <details><summary>근거 {claim.evidence.length}개 확인</summary>{claim.evidence.map((anchor: Json, index: number) => <blockquote key={`${anchor.evidence_id}-${index}`}><p>{anchor.quote}</p><footer>원문 v{anchor.document_version} · {anchor.evidence_id}<br /><small>해시 {anchor.content_hash}</small></footer></blockquote>)}</details>
            {check?.conflict_comparisons?.length > 0 && <details><summary>충돌 근거 비교</summary>
              <p>검증 당시 상충 후보로 판단한 자료입니다. 적용 시점·조건·출처를 확인한 뒤 최신 근거로 다시 검증하세요.</p>
              <div className="fact-conflict-grid"><div><h3>제안과 인용 근거</h3><p>{claim.text}</p>{claim.evidence.map((anchor: Json, index: number) => <blockquote key={index}><p>{anchor.quote}</p><small>원문 v{anchor.document_version}</small></blockquote>)}</div>
                <div><h3>상충 후보 자료</h3>{check.conflict_comparisons.map((conflict: Json, index: number) => conflict.state === 'unavailable'
                  ? <p key={index}>현재 권한 또는 보존 상태로 확인할 수 없는 자료가 있습니다.</p>
                  : <blockquote key={index}><b>{conflict.title}</b><p>{({current: '검증 당시 원문과 동일', superseded: '이후 새 버전이 등록된 과거 원문', deleted: '삭제 상태의 과거 원문', changed: '원문이 달라져 당시 인용문을 표시할 수 없음', provenance_changed: '이후 출처 검토 정보가 변경됨'} as Record<string, string>)[conflict.state]}</p>
                    {conflict.text && <p>{conflict.text}</p>}<footer>검증 당시 v{conflict.document_version} · 현재 v{conflict.current_version}<br /><small>해시 {conflict.content_hash}</small></footer></blockquote>)}</div></div>
              {check.conflicts_truncated && <p>충돌 근거는 최대 32개를 표시합니다. 추가 상충 후보가 있어 반영을 보류했습니다.</p>}
            </details>}
          </li>;
        })}</ol>
        {change.after && <div className="change-diff" aria-label="지식 변경 전후"><div><h3>반영 전</h3><pre>{snapshotText(change.before)}</pre></div><div><h3>반영 후</h3><pre>{snapshotText(change.after)}</pre></div></div>}
</div>;
}

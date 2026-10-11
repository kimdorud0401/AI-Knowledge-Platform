// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { api } from './api';
import { SourceProvenance } from './components/source-provenance';
import { KnowledgeChangeHistory } from './components/knowledge-change-history';
import { KnowledgeGroundingRules } from './components/knowledge-grounding-rules';
import {FactVerifierSettings} from './components/fact-verifier-settings';
import {EntityRegistration} from './components/entity-registration';

vi.mock('./api', async (original) => ({ ...await original<typeof import('./api')>(), api: vi.fn() }));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root; let host: HTMLDivElement;
beforeEach(() => { vi.mocked(api).mockReset(); host = document.createElement('div'); document.body.append(host); root = createRoot(host); });
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });
const button = (text: string) => [...host.querySelectorAll('button')].find((item) => item.textContent?.trim() === text)!;
const source = { revision: 'source-r1', trust_level: 'unreviewed', source_class: 'unknown', content_origin: 'unknown', origin_group: 'content:hash',
  actor_kind: 'agent', original_hash: 'a'.repeat(64), captured_at: '2026-01-01', derived_from: [] };
const claim = { id: 'interval', text: '점검 간격은 7일이다.', evidence: [{ evidence_id: 'evidence-1', document_version: 1, content_hash: 'a'.repeat(64), quote: '점검 간격은 7일이다.' }] };
const change = { id: 'change-1', status: 'applied', connection_id: 'remote-1', target_type: 'wiki', created_at: '2026-01-01', before: null,
  after: { title: '점검 기준', summary: claim.text, body_json: JSON.stringify({ sections: [claim.text, '담당은 운영팀이다.'] }) },
  proposal: { target_type: 'wiki', request_key: 'original-key', claims: [claim] }, verification: { claims: [{ claim_id: 'interval', supported: true, reasons: [] }] } };
async function field(label: string, value: string) {
  const node = host.querySelector<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(`[aria-label="${label}"]`)!;
  await act(async () => {
    const prototype = node instanceof HTMLSelectElement ? HTMLSelectElement.prototype : node instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(node, value);
    node.dispatchEvent(new Event(node instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
  });
}

it('previews source identities, submits exact revisions and reuses a request key after an uncertain response',async()=>{
 const entity={namespace:'inventory',source_id:'server-a',type:'Machine',name:'Server A',properties:{},evidence_id:'ev-1',document_version:2,content_hash:'a'.repeat(64),mention_ids:['mention-a']};
 const applied={...change,target_type:'entity',proposal:{entity,claims:[]},after:{name:'Server A',type:'Machine',properties_json:'{}',identity_registration:{namespace:'inventory',source_id:'server-a'},mention_bindings:[{}]},identity_review:{current:true},verification:{claims:[]}};
 let posts=0;vi.mocked(api).mockImplementation(async(_url,options)=>{
  if(options?.method==='POST'){if(!posts++)throw new Error('응답을 확인하지 못했습니다.');return applied;}
  return {items:[{entity,target_id:'entity-a',base_revision:'b'.repeat(64),mention_count:1}]};
 });
 const onApplied=vi.fn();await act(async()=>root.render(React.createElement(EntityRegistration,{onApplied})));
 await field('등록 근거 문서 ID','document-a');await act(async()=>host.querySelector('form')!.dispatchEvent(new Event('submit',{bubbles:true,cancelable:true})));
 expect(host.textContent).toContain('연결할 이름 후보 1개');
 await act(async()=>button('현재 등록 정보 갱신').click());expect(host.textContent).toContain('응답을 확인하지 못했습니다.');
 await act(async()=>button('현재 등록 정보 갱신').click());
 const sent=vi.mocked(api).mock.calls.filter(([,options])=>options?.method==='POST').map(([,options])=>JSON.parse(String(options?.body)));
 expect(sent).toHaveLength(2);expect(sent[0]).toEqual(sent[1]);expect(sent[0]).toMatchObject({target_type:'entity',entity,claims:[],target_id:'entity-a',base_revision:'b'.repeat(64)});
 expect(onApplied).toHaveBeenCalledOnce();expect(host.textContent).toContain('원천 ID: inventory / server-a');expect(host.textContent).toContain('개체를 등록했습니다.');
});

it('requires a reason and sends the source revision without silently asserting trust', async () => {
  vi.mocked(api).mockResolvedValue({ source });
  await act(async () => root.render(React.createElement(SourceProvenance, { document: { id: 'document-1', current_version: 1, can_update: true } })));
  expect(button('출처 검토 저장').disabled).toBe(true);
  await field('출처 검토 판단 근거', '원문 발행 기관을 확인했습니다.');
  await field('출처 신뢰 상태', 'verified'); await field('출처 자료 구분', 'primary'); await field('원문 작성 주체', 'human');
  await act(async () => host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
  const sent = vi.mocked(api).mock.calls.find(([, options]) => options?.method === 'PATCH')!;
  expect(JSON.parse(String(sent[1]?.body))).toMatchObject({ revision: 'source-r1', trust_level: 'verified', source_class: 'primary', content_origin: 'human', reason: '원문 발행 기관을 확인했습니다.' });
  expect(host.textContent).toContain('출처 검토를 저장했습니다');
});

it('prevents generated-source relabeling and keeps a conflicting review draft available for correction', async () => {
  vi.mocked(api).mockImplementation(async (_url, options) => {
    if (options?.method === 'PATCH') throw new Error('출처 기록이 변경되었습니다. 다시 확인하세요.');
    return { source: { ...source, content_origin: 'ai_generated', derived_from: ['evidence-1'] } };
  });
  await act(async () => root.render(React.createElement(SourceProvenance, { document: { id: 'document-1', current_version: 1, can_update: true } })));
  expect(host.querySelector<HTMLSelectElement>('[aria-label="원문 작성 주체"]')!.disabled).toBe(true);
  await field('출처 검토 판단 근거', '유지되어야 할 검토 내용입니다.');
  await act(async () => host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
  expect(host.querySelector('[role="alert"]')!.textContent).toContain('출처 기록이 변경');
  expect(host.querySelector<HTMLTextAreaElement>('textarea')!.value).toBe('유지되어야 할 검토 내용입니다.');
});

it('distinguishes imported historical verification from the current unreviewed source', async () => {
  vi.mocked(api).mockResolvedValue({source: {...source, imports: [{source_tenant_id: 'previous-workspace', package_id: 'pkg_transfer',
    package_sha256: 'b'.repeat(64), imported_at: '2026-10-09', snapshot: {provenance: {trust_level: 'verified'},
      reviews: [{id: 'old-review', reason: '이전 환경에서 원문을 확인했습니다.', reviewer_id: 'previous-reviewer'}]}}]}});
  await act(async () => root.render(React.createElement(SourceProvenance, {document: {id: 'document-1', current_version: 1, can_update: true}})));
  expect(host.querySelector('.source-status')!.textContent).toContain('미검토');
  expect(host.querySelector<HTMLSelectElement>('[aria-label="출처 신뢰 상태"]')!.value).toBe('unreviewed');
  expect(host.textContent).toContain('현재 환경의 출처 신뢰 상태는 별도로 검토합니다.');
  expect(host.textContent).toContain('이전 환경에서 원문을 확인했습니다.');
  expect(vi.mocked(api).mock.calls.filter(([, options]) => options?.method === 'PATCH')).toHaveLength(0);
});

it('shows every proposed paragraph and requires an explicit rollback action before sending it', async () => {
  vi.mocked(api).mockResolvedValue({ changes: [change], cursor: null, can_manage: true });
  await act(async () => root.render(React.createElement(KnowledgeChangeHistory)));
  expect(host.querySelector('.change-diff')!.textContent).toContain('담당은 운영팀이다.');
  await act(async () => button('자동 반영 복구').click());
  expect(vi.mocked(api).mock.calls.filter(([, options]) => options?.method === 'POST')).toHaveLength(0);
  await act(async () => button('복구 실행').click());
  expect(vi.mocked(api).mock.calls.filter(([url, options]) => url === '/api/v1/knowledge-changes/change-1/rollback' && options?.method === 'POST')).toHaveLength(1);
  expect(host.textContent).toContain('자동 반영을 복구하고 이력을 보존했습니다.');
});

it('explains a held claim and retries with a fresh key while retaining the original target and evidence', async () => {
  const held = { ...change, status: 'held', after: null, proposal: { ...change.proposal, target_id: 'page-1', base_revision: 'b'.repeat(64) },
    verification: { claims: [{ claim_id: 'interval', supported: false, reasons: ['NUMBER_DATE_OR_UNIT_MISMATCH'] }] } };
  vi.mocked(api).mockImplementation(async (_url, options) => options?.method === 'POST' ? { status: 'held' } : { changes: [held], can_manage: true, cursor: null });
  await act(async () => root.render(React.createElement(KnowledgeChangeHistory)));
  expect(host.textContent).toContain('숫자·날짜·단위가 원문과 다릅니다.');
  await act(async () => button('같은 제안 다시 검증').click());
  const sent = JSON.parse(String(vi.mocked(api).mock.calls.find(([, options]) => options?.method === 'POST')![1]?.body));
  expect(sent.request_key).not.toBe('original-key');
  expect(sent).toMatchObject({ target_id: 'page-1', base_revision: 'b'.repeat(64), claims: [claim] });
});

it('distinguishes semantic review evidence from exact matching and explains model uncertainty', async () => {
  vi.mocked(api).mockResolvedValue({changes: [{...change, verification: {...change.verification, semantic: {
    prompt_version: 'semantic-fact@1.0.0', model: {model_id: 'review-model'}, rounds: [{kind: 'entailment'}, {kind: 'challenge'}]}}},
  {...change, id: 'held-semantic', status: 'held', verification: {claims: [{claim_id: 'interval', supported: false, reasons: ['SEMANTIC_NOT_ENTAILED']}]} }], cursor: null, can_manage: true});
  await act(async () => root.render(React.createElement(KnowledgeChangeHistory)));
  expect(host.textContent).toContain('원문 대조·의미 검토 통과'); expect(host.textContent).toContain('의미 검토: 2회 완료');
  expect(host.textContent).toContain('원문만으로 재서술한 주장 전체를 뒷받침할 수 없습니다.');
});

it('compares pinned conflict passages and labels changed or inaccessible sources without inventing original text', async () => {
  vi.mocked(api).mockResolvedValue({changes: [{...change, status: 'held', verification: {claims: [{claim_id: 'interval', supported: false,
    reasons: ['SEMANTIC_SOURCE_CONFLICT'], conflict_comparisons: [
      {state: 'current', title: '별도 지침', text: '정기 점검은 매달 한 번 시행한다.', document_version: 1, current_version: 1, content_hash: 'b'.repeat(64)},
      {state: 'superseded', title: '이전 지침', text: '과거 적용 문구', document_version: 1, current_version: 2, content_hash: 'c'.repeat(64)},
      {state: 'changed', title: '수정 지침', document_version: 2, current_version: 3, content_hash: 'd'.repeat(64)}, {state: 'unavailable'},
    ]}]}}], cursor: null, can_manage: true});
  await act(async () => root.render(React.createElement(KnowledgeChangeHistory)));
  const comparison = host.querySelector('.fact-conflict-grid')!;
  expect(comparison.textContent).toContain('점검 간격은 7일이다.');
  expect(comparison.textContent).toContain('정기 점검은 매달 한 번 시행한다.');
  expect(comparison.textContent).toContain('이후 새 버전이 등록된 과거 원문');
  expect(comparison.textContent).toContain('당시 인용문을 표시할 수 없음');
  expect(comparison.textContent).toContain('현재 권한 또는 보존 상태로 확인할 수 없는 자료');
});

it('saves an independent verifier with the viewed revision and a reason, and keeps failed edits available', async () => {
  const initial = {settings: {mode: 'follow_answer', model_id: null, revision: 3}, can_manage: true, readiness: 'extractive_only',
    models: [{id: 'verifier-model', name: '검증 모델', health: 'healthy', status: 'active'}]};
  vi.mocked(api).mockImplementation(async (_url, options) => {if (options?.method === 'PATCH') throw new Error('최신 설정을 다시 불러오세요.'); return initial;});
  await act(async () => root.render(React.createElement(FactVerifierSettings)));
  expect(api).not.toHaveBeenCalled();
  await act(async () => button('검증 모델 설정').click());
  await field('검증 모델 선택 방식', 'model');
  expect(button('사실 검증 설정 저장').disabled).toBe(true);
  await field('사실 검증 모델', 'verifier-model'); await field('사실 검증 설정 변경 이유', '사실 검증 모델을 별도로 사용합니다.');
  await act(async () => button('사실 검증 설정 저장').click());
  const call = vi.mocked(api).mock.calls.find(([, options]) => options?.method === 'PATCH')!;
  expect(call[0]).toBe('/api/v1/fact-verifier/settings');
  expect(JSON.parse(String(call[1]?.body))).toEqual({revision: 3, mode: 'model', model_id: 'verifier-model', fallback_model_id: null, reason: '사실 검증 모델을 별도로 사용합니다.'});
  expect(host.textContent).toContain('최신 설정을 다시 불러오세요.');
  expect((host.querySelector('[aria-label="사실 검증 모델"]') as HTMLSelectElement).value).toBe('verifier-model');
});

it('shows verifier status to a reader without exposing a settings form', async () => {
  vi.mocked(api).mockResolvedValue({settings: {mode: 'model', model_id: 'verifier-model', revision: 4}, can_manage: false, readiness: 'unavailable', models: [], message: '검증 모델을 사용할 수 없습니다.'});
  await act(async () => root.render(React.createElement(FactVerifierSettings)));
  await act(async () => button('검증 모델 설정').click());
  expect(host.textContent).toContain('검증 모델을 사용할 수 없습니다.');
  expect(host.querySelector('form')).toBeNull();
});

it('shows full source snapshots and distinguishes a stale historical attestation from the current document', async () => {
  vi.mocked(api).mockResolvedValue({changes: [{...change, target_type: 'source',
    before: {normalized_content: '변경 전 원문 전체'}, after: {...change.after, normalized_content: '변경 후 원문 전체'},
    source_review: {stale: true, is_current: false}}], cursor: null, can_manage: true});
  await act(async () => root.render(React.createElement(KnowledgeChangeHistory)));
  expect(host.querySelector('.change-diff')!.textContent).toContain('변경 전 원문 전체');
  expect(host.querySelector('.change-diff')!.textContent).toContain('변경 후 원문 전체');
  expect(host.textContent).toContain('현재 문서의 상태는 최신 버전에서 확인');
  expect(host.textContent).not.toContain('현재 검색과 답변에서 제외됩니다');
});

it('shows structured values, direction checks, and withdrawn verification in history', async () => {
  vi.mocked(api).mockResolvedValue({changes:[{...change,target_type:'statement',after:{subject_id:'system-1',predicate:'inspection_interval',object_text:'7 days'},
    structured_review:{stale:true,is_current:true},verification:{...change.verification,grounding:{passed:false},hold_reasons:['STRUCTURED_MEANING_MISMATCH']}}],can_manage:true});
  await act(async()=>root.render(React.createElement(KnowledgeChangeHistory)));
  expect(host.querySelector('.change-diff')!.textContent).toContain('7 days');
  expect(host.textContent).toContain('관계의 방향·대상·값이 근거 문장과 일치하지 않습니다.');
  expect(host.textContent).toContain('현재 사실과 그래프에서 제외됩니다.');
  expect(host.textContent).toContain('문장 대응 검사: 검토 필요');
});

it('reviews a grammar with a declared property and preserves a draft after a rejected save', async () => {
  vi.mocked(api).mockImplementation(async(url,options)=>{
    if(options?.method==='POST') throw new Error('현재 계정 권한으로 다시 요청하세요.');
    return url==='/api/v1/ontology'?{properties:['inspection_interval'],relation_types:['USES']}:{rules:[]};
  });
  await act(async()=>root.render(React.createElement(KnowledgeGroundingRules,{canManage:true})));
  expect(button('문장 규칙 저장').disabled).toBe(true);
  await field('규칙 속성 관계','inspection_interval'); await field('규칙 문장 형식','{subject}의 점검 간격은 {object}이다.');
  await field('문장 규칙 검토 근거','주어와 값의 방향 및 단위를 확인했습니다.');
  await act(async()=>host.querySelector('form')!.dispatchEvent(new Event('submit',{bubbles:true,cancelable:true})));
  const sent=JSON.parse(String(vi.mocked(api).mock.calls.find(([,options])=>options?.method==='POST')![1]?.body));
  expect(sent).toMatchObject({target_type:'statement',predicate:'inspection_interval',cardinality:'one',template:'{subject}의 점검 간격은 {object}이다.'});
  expect(host.querySelector<HTMLInputElement>('[aria-label="규칙 문장 형식"]')!.value).toContain('{subject}');
  expect(host.textContent).toContain('현재 계정 권한으로 다시 요청하세요.');
});

it('shows grounding rules to readers without offering a rule-authority mutation', async () => {
  vi.mocked(api).mockResolvedValue({rules:[{id:'core:USES:1',target_type:'relation',predicate:'USES',template:'{subject} uses {object}.',enabled:true,builtin:true}],properties:[],relation_types:[]});
  await act(async()=>root.render(React.createElement(KnowledgeGroundingRules,{canManage:false})));
  expect(host.textContent).toContain('{subject} uses {object}.'); expect(host.querySelector('form')).toBeNull();
  expect(vi.mocked(api).mock.calls.every(([,options])=>!options?.method)).toBe(true);
});

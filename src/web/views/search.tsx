import React, { useEffect, useRef, useState } from 'react';
import type { AnswerResponse, QueryPlan, SearchResponse, SearchResult } from '../../shared/types';
import { api, formatDate } from '../api';
import { ArrowRight, Check, ChevronRight, CircleHelp, FileSearch, FileText, Filter, Fingerprint, Gauge, Hash, Link2, LoaderCircle, LockKeyhole, MessageSquareWarning, PanelRight, Search, Send, ShieldCheck, Sparkles, X } from '../components/icons';
import { Badge, Empty, ErrorNotice, handleTabKey, IconButton, Loading, PageHeading } from '../components/ui';
import { statusLabels, typeLabels } from '../labels';
import { ResourceDrawer, type ResourceTarget } from '../resource-drawer';
import { SubscriptionButton } from '../components/subscription-button';

export function SearchView({ seed, onSeedConsumed, ontologyPacks = [], wikiCategories = [] }: {
  seed: string; onSeedConsumed: () => void;
  ontologyPacks?: Array<{ id: string; name: string; version: string; collection_id?: string | null }>;
  wikiCategories?: Array<{ id: string; name: string; page_count?: number }>;
}) {
  const [query, setQuery] = useState(seed || '개인정보 보존 기간과 파기 절차는 어떻게 되나요?');
  const [mode, setMode] = useState<'ask' | 'search'>('ask');
  const [answer, setAnswer] = useState<AnswerResponse | null>(null);
  const [results, setResults] = useState<SearchResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [selectedEvidence, setSelectedEvidence] = useState<number>(0);
  const [showPlan, setShowPlan] = useState(false);
  const [typeFilter, setTypeFilter] = useState('');
  const [wikiCategoryId, setWikiCategoryId] = useState('');
  const [ontologyPackId, setOntologyPackId] = useState('');
  const [loadingMore, setLoadingMore] = useState(false);
  const [resource, setResource] = useState<ResourceTarget | null>(null);
  const requestRef = useRef<AbortController | null>(null);
  const lastRequest = useRef<{ query: string; mode: 'ask' | 'search'; type: string; cursor?: string; ontologyPackId: string; wikiCategoryId: string } | null>(null);
  useEffect(() => () => requestRef.current?.abort(), []);

  const run = async (override?: string, nextMode = mode, nextType = typeFilter, cursor?: string, nextPackId = ontologyPackId, nextWikiCategoryId = wikiCategoryId) => {
    const value = (override ?? query).trim();
    if (!value) return;
    requestRef.current?.abort();
    const request = new AbortController();
    requestRef.current = request;
    lastRequest.current = { query: value, mode: nextMode, type: nextType, cursor, ontologyPackId: nextPackId, wikiCategoryId: nextWikiCategoryId };
    setError(''); setLoading(!cursor); setLoadingMore(Boolean(cursor));
    if (!cursor) { setAnswer(null); setResults(null); setSelectedEvidence(0); setResource(null); }
    try {
      if (nextMode === 'ask') {
        const data = await api<AnswerResponse>('/api/v1/ask', { method: 'POST', body: JSON.stringify({ question: value, ...(nextPackId ? { ontology_package_id: nextPackId } : {}) }), signal: request.signal });
        if (!request.signal.aborted) setAnswer(data);
      } else {
        const params = new URLSearchParams({ q: value, type: nextType });
        if (cursor) params.set('cursor', cursor);
        if (nextPackId) params.set('ontology_package_id', nextPackId);
        if (nextType === 'wiki' && nextWikiCategoryId) params.set('wiki_category_id', nextWikiCategoryId);
        const data = await api<SearchResponse>(`/api/v1/search?${params}`, { signal: request.signal });
        if (!request.signal.aborted) setResults((previous) => {
          if (!cursor || !previous) return data;
          const seen = new Set(previous.results.map((item) => `${item.type}:${item.id}`));
          return { ...data, results: [...previous.results, ...data.results.filter((item) => !seen.has(`${item.type}:${item.id}`))] };
        });
      }
    } catch (value: any) { if (!request.signal.aborted) setError(value.message); }
    finally { if (!request.signal.aborted) { setLoading(false); setLoadingMore(false); } }
  };
  const changeMode = (next: 'ask' | 'search') => {
    if (next === mode) return;
    requestRef.current?.abort();
    setMode(next); setAnswer(null); setResults(null); setError(''); setLoading(false); setLoadingMore(false); setResource(null);
    lastRequest.current = null;
  };
  const changeType = (next: string) => {
    if (next === typeFilter) return;
    setTypeFilter(next);
    if (query.trim()) void run(undefined, 'search', next);
    else {
      requestRef.current?.abort();
      setResults(null); setError(''); setLoading(false); setLoadingMore(false); setResource(null);
      lastRequest.current = null;
    }
  };
  const retry = () => {
    const previous = lastRequest.current;
    if (previous) void run(previous.query, previous.mode, previous.type, previous.cursor, previous.ontologyPackId, previous.wikiCategoryId);
  };
  const changeWikiCategory = (next: string) => {
    setWikiCategoryId(next);
    if (query.trim()) void run(undefined, 'search', 'wiki', undefined, ontologyPackId, next);
    else {
      setTypeFilter('wiki'); requestRef.current?.abort(); setResults(null); setError(''); setLoading(false); setLoadingMore(false);
      lastRequest.current = null;
    }
  };
  const changeOntologyPack = (next: string) => {
    setOntologyPackId(next);
    requestRef.current?.abort(); setAnswer(null); setResults(null); setResource(null); setError('');
    setLoading(false); setLoadingMore(false); lastRequest.current = null;
    if (query.trim()) void run(undefined, mode, typeFilter, undefined, next, wikiCategoryId);
  };
  useEffect(() => { if (seed) { setQuery(seed); setMode('ask'); run(seed, 'ask'); onSeedConsumed(); } }, [seed]);
  const current = answer || results;
  const stages = current?.stages || [];
  return <div className="page search-page">
    <PageHeading eyebrow="Evidence retrieval" title="검색과 질문" description="하나의 질문을 키워드·의미·Graph로 찾고, ACL을 다시 확인한 뒤 답합니다." actions={<button className={`outline-button ${showPlan ? 'active' : ''}`} onClick={() => setShowPlan(!showPlan)}><PanelRight size={16} /> Query plan</button>} />
    <section className="query-console">
      <div className="mode-tabs" role="tablist" aria-label="검색 방식"><button id="search-mode-ask" type="button" role="tab" aria-selected={mode === 'ask'} aria-controls="search-mode-panel" tabIndex={mode === 'ask' ? 0 : -1} className={mode === 'ask' ? 'active' : ''} onKeyDown={handleTabKey} onClick={() => changeMode('ask')}><Sparkles size={15} /> AI 질문</button><button id="search-mode-search" type="button" role="tab" aria-selected={mode === 'search'} aria-controls="search-mode-panel" tabIndex={mode === 'search' ? 0 : -1} className={mode === 'search' ? 'active' : ''} onKeyDown={handleTabKey} onClick={() => changeMode('search')}><Search size={15} /> 통합 검색</button></div>
      <div id="search-mode-panel" role="tabpanel" aria-labelledby={mode === 'ask' ? 'search-mode-ask' : 'search-mode-search'}>
        <form onSubmit={(event) => { event.preventDefault(); run(); }}>
          <Search size={20} /><input aria-label={mode === 'ask' ? '업무 질문' : '통합 검색어'} value={query} onChange={(event) => setQuery(event.target.value)} placeholder={mode === 'ask' ? '업무 질문을 자연어로 입력하세요' : '문서, Entity, 결정, 사람 검색'} /><button disabled={loading || !query.trim()}>{loading ? <LoaderCircle className="spin" size={18} /> : <Send size={17} />}{mode === 'ask' ? '근거로 답변' : '검색'}</button>
        </form>
        {mode === 'search' && <div className="filter-row"><Filter size={14} /><span>유형</span>{[['', '전체'], ['fragment', '문서 근거'], ['entity', 'Entity'], ['project', '프로젝트'], ['person', '사람'], ['wiki', 'Wiki'], ['faq', 'FAQ']].map(([value, label]) => <button type="button" aria-pressed={typeFilter === value} className={typeFilter === value ? 'active' : ''} onClick={() => changeType(value)} key={value}>{label}</button>)}</div>}
        {mode === 'search' && typeFilter === 'wiki' && <div className="filter-row wiki-search-category-filter"><label>Wiki 카테고리<select aria-label="검색할 Wiki 카테고리" value={wikiCategoryId} onChange={(event) => changeWikiCategory(event.target.value)}><option value="">모든 카테고리</option><option value="uncategorized">미분류</option>{wikiCategories.map((category) => <option key={String(category.id)} value={String(category.id)}>{String(category.name)} · {Number(category.page_count || 0)}</option>)}</select></label></div>}
        {ontologyPacks.length > 0 && <div className="filter-row ontology-pack-filter"><Filter size={14} /><label>검색 지식 영역<select aria-label="검색 지식 영역과 온톨로지 팩" value={ontologyPackId} onChange={(event) => changeOntologyPack(event.target.value)}><option value="">기본 검색 범위</option>{ontologyPacks.map((pack) => <option key={pack.id} value={pack.id}>{pack.name} · v{pack.version}</option>)}</select></label><span>선택한 팩의 컬렉션과 어휘를 검색에 함께 적용합니다.</span></div>}
      </div>
    </section>
    {current && query.trim().length <= 200 && <SubscriptionButton key={lastRequest.current?.query} type="topic" keyword={lastRequest.current?.query || query.trim()} />}
    {error && <ErrorNotice message={error} onRetry={retry} />}
    {loading && <div className="search-loading"><div className="scan-line" aria-hidden="true" /><Loading label="권한 범위 안에서 네 경로를 병렬 검색하고 있습니다" /><div className="loading-stages"><span>형태소</span><span>n-gram</span><span>Vector</span><span>Graph</span></div></div>}
    {!loading && !error && !answer && !results && <Empty icon={Search} title={mode === 'ask' ? '질문을 시작하세요' : '검색어를 입력하세요'} body="근거가 부족하거나 상충하면 추측하지 않고 그 상태를 그대로 알려드립니다." />}
    {current && <RetrievalWarnings plan={current.plan} />}
    {answer && <AnswerPanel answer={answer} selectedEvidence={selectedEvidence} onSelectEvidence={setSelectedEvidence} onOpenResource={setResource} />}
    {results && <><ResultsPanel response={results} onOpenResource={setResource} />{results.truncated && results.cursor && <div className="results-pagination"><span role="status">{results.total}개 중 {results.results.length}개 표시</span><button className="outline-button" disabled={loadingMore} onClick={() => run(results.query, 'search', typeFilter, results.cursor, ontologyPackId, wikiCategoryId)}>{loadingMore ? '더 불러오는 중…' : '결과 더 보기'}</button></div>}</>}
    {current && <section className="pipeline-bar"><div className="pipeline-label"><Gauge size={17} /><div><b>검색 파이프라인</b><small>총 {stages.reduce((sum, stage) => sum + stage.elapsedMs, 0).toFixed(0)}ms · P95 예산 2,000ms</small></div></div><div className="pipeline-stages">{stages.map((stage) => <div key={stage.stage} title={`${stage.elapsedMs}ms / ${stage.budgetMs}ms`}><span aria-hidden="true" style={{ width: `${Math.max(8, Math.min(100, (stage.elapsedMs / stage.budgetMs) * 100))}%` }} /><small>{stage.stage.replaceAll('_', ' ')}</small><b>{stage.elapsedMs}ms</b></div>)}</div></section>}
    {showPlan && current && <QueryPlanDrawer data={current} onClose={() => setShowPlan(false)} />}
    {resource && <ResourceDrawer key={`${resource.type}:${resource.id}`} target={resource} onClose={() => setResource(null)} />}
  </div>;
}

function RetrievalWarnings({plan}: {plan: QueryPlan}) {
  return <>
    {plan.retrievalWarnings?.includes('GRAPH_RETRIEVAL_LIMIT') && <p role="status">그래프 검색 한도에 도달해 일부 근거가 생략됐습니다. 문서 모음이나 검색어로 범위를 좁혀 다시 조회하세요. 아래 결과 수는 수집된 후보의 수입니다.</p>}
    {plan.retrievalWarnings?.includes('EMBEDDING_INDEX_INCOMPLETE') && <p role="status">일부 자료의 의미 검색 색인을 준비 중입니다. 해당 자료는 키워드로 검색할 수 있으며, 관리자가 모델 설정에서 색인을 갱신할 수 있습니다.</p>}
    {plan.retrievalWarnings?.includes('ANSWER_VERIFICATION_FAILED') && <p role="status">생성한 답변을 원문과 대조해 확인하지 못했습니다. 관련 자료를 확인하거나 질문 범위를 좁혀 주세요.</p>}
    {plan.retrievalWarnings?.includes('VECTOR_RETRIEVAL_LIMIT') && <p role="status">의미 검색 범위가 처리 한도를 넘었습니다. 문서 모음으로 범위를 좁혀 다시 조회하세요. 현재 결과가 모든 관련 자료를 포함하지 않을 수 있습니다.</p>}
  </>;
}

function AnswerPanel({ answer, selectedEvidence, onSelectEvidence, onOpenResource }: { answer: AnswerResponse; selectedEvidence: number; onSelectEvidence: (index: number) => void; onOpenResource: (target: ResourceTarget) => void }) {
  const statusTone = answer.answerStatus === 'supported' ? 'green' : answer.answerStatus === 'insufficient' ? 'amber' : 'blue';
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  const [feedbackComment, setFeedbackComment] = useState('');
  const [feedbackState, setFeedbackState] = useState<'idle' | 'sending' | 'sent'>('idle');
  const [feedbackError, setFeedbackError] = useState('');
  useEffect(() => {
    setFeedbackOpen(false);
    setFeedbackComment('');
    setFeedbackState('idle');
    setFeedbackError('');
  }, [answer.correlationId]);
  const sendFeedback = async (event: React.FormEvent) => {
    event.preventDefault();
    const comment = feedbackComment.trim();
    if (!comment || feedbackState === 'sending') return;
    setFeedbackState('sending');
    setFeedbackError('');
    try {
      await api('/api/v1/feedback', {
        method: 'POST',
        body: JSON.stringify({
          target_type: 'answer',
          target_id: answer.correlationId,
          category: 'wrong-answer',
          comment,
        }),
      });
      setFeedbackState('sent');
      setFeedbackOpen(false);
    } catch (value: any) {
      setFeedbackState('idle');
      setFeedbackError(value.message);
    }
  };
  return <section className="answer-layout">
    <article className="answer-card">
      <div className="answer-head"><Badge tone={statusTone}>{statusLabels[answer.answerStatus]}</Badge><span>Evidence {answer.evidence.length}개 · {answer.plan.locale}</span><button className={`answer-feedback-trigger ${feedbackState === 'sent' ? 'sent' : ''}`} disabled={feedbackState === 'sent'} onClick={() => setFeedbackOpen((open) => !open)}><MessageSquareWarning size={13} /> {feedbackState === 'sent' ? '신고 완료' : '답변 오류 신고'}</button></div>
      <h2>{answer.summary}</h2>
      {feedbackOpen && <form className="answer-feedback-form" onSubmit={sendFeedback}>
        <label htmlFor={`feedback-${answer.correlationId}`}>어떤 내용이 잘못됐나요?</label>
        <textarea id={`feedback-${answer.correlationId}`} value={feedbackComment} onChange={(event) => setFeedbackComment(event.target.value)} rows={3} maxLength={2000} autoFocus placeholder="사실과 다른 부분이나 빠진 맥락을 알려주세요." />
        <div><span className={feedbackError ? 'feedback-error' : ''}>{feedbackError || '담당 큐레이터가 근거와 함께 검토합니다.'}</span><button type="button" onClick={() => { setFeedbackOpen(false); setFeedbackError(''); }}>취소</button><button type="submit" disabled={!feedbackComment.trim() || feedbackState === 'sending'}>{feedbackState === 'sending' ? '전송 중' : '오류 보내기'}</button></div>
      </form>}
      {answer.sentences.length > 0 ? <div className="evidence-spine">
        {answer.sentences.map((sentence, index) => <div className="answer-sentence" key={`${sentence.text}-${index}`}>
          <span className="spine-node">{index + 1}</span><p>{sentence.text}</p><div className="sentence-cites">{sentence.evidenceIds.map((evidenceId) => { const evidenceIndex = answer.evidence.findIndex((item) => item.evidenceId === evidenceId); return <button key={evidenceId} onClick={() => onSelectEvidence(Math.max(0, evidenceIndex))}><Link2 size={12} /> E{evidenceIndex + 1}</button>; })}</div>
        </div>)}
      </div> : <div className="abstention"><CircleHelp size={28} /><div><strong>추측 대신 답변을 보류했습니다</strong><p>현재 Scope에서 검증 가능한 근거가 없습니다.</p></div></div>}
      {answer.gap && <div className="gap-card"><div><Hash size={16} /><b>Knowledge gap으로 기록됨</b><code>{answer.gap.gapId}</code></div><p>{answer.gap.suggestions.join(' · ')}</p></div>}
      <div className="answer-foot"><span><ShieldCheck size={14} /> 답변 전·후 ACL 재검증 완료</span><span><Fingerprint size={14} /> Trace {answer.correlationId.slice(-10)}</span></div>
    </article>
    <aside className="evidence-drawer">
      <div className="drawer-head"><div><span className="eyebrow">Evidence</span><h3>원문 근거</h3></div><Badge>{answer.evidence.length}</Badge></div>
      {answer.evidence.length ? <>
        <div className="evidence-tabs" role="tablist" aria-label="원문 근거 선택">{answer.evidence.map((evidence, index) => <button id={`evidence-tab-${index}`} type="button" role="tab" aria-selected={selectedEvidence === index} aria-controls="evidence-panel" tabIndex={selectedEvidence === index ? 0 : -1} key={evidence.evidenceId} className={selectedEvidence === index ? 'active' : ''} onKeyDown={handleTabKey} onClick={() => onSelectEvidence(index)}>E{index + 1}</button>)}</div>
        <div id="evidence-panel" className="evidence-paper" role="tabpanel" aria-labelledby={`evidence-tab-${selectedEvidence}`} tabIndex={0}>
          <div className="paper-top"><FileText size={18} /><div><b>{answer.evidence[selectedEvidence]?.documentTitle}</b><small>{answer.evidence[selectedEvidence]?.location}</small></div></div>
          <blockquote>{answer.evidence[selectedEvidence]?.quote}</blockquote>
          <div className="paper-meta"><span><Badge tone="green">신뢰도 {Math.round((answer.evidence[selectedEvidence]?.confidence || 0) * 100)}%</Badge></span><span>{statusLabels[answer.evidence[selectedEvidence]?.securityLabel]}</span></div>
          <button className="resource-link" onClick={() => onOpenResource({ type: 'document', id: answer.evidence[selectedEvidence].documentId, title: answer.evidence[selectedEvidence].documentTitle, fragmentId: answer.evidence[selectedEvidence].fragmentId })}><Link2 size={14} /> 원문 전체 보기 <ArrowRight size={14} /></button>
        </div>
        <div className="provenance-path"><small>역추적 경로</small><div><span>Answer</span><ChevronRight size={12} /><span>Evidence</span><ChevronRight size={12} /><span>Fragment</span><ChevronRight size={12} /><span>Document</span></div></div>
      </> : <Empty icon={FileSearch} title="표시할 근거 없음" body="다른 Collection을 선택하거나 질문을 구체화하세요." />}
    </aside>
  </section>;
}

function ResultsPanel({ response, onOpenResource }: { response: SearchResponse; onOpenResource: (target: ResourceTarget) => void }) {
  return <section className="results-panel">
    <div className="results-summary"><div><strong>{response.total}</strong>개의 접근 가능한 결과<small>{response.cache === 'hit' ? '권한 결합 Cache에서 반환됨' : '네 검색 경로를 새로 실행함'}</small></div><span>RRF fusion · ACL post-check</span></div>
    {response.total === 0 ? <Empty title="검색 결과가 없습니다" body="다른 검색어를 입력하거나 유형 필터를 ‘전체’로 바꿔보세요." /> : <div className="result-list" role="list">{response.results.map((item, index) => <SearchResultCard key={`${item.type}-${item.id}`} item={item} rank={index + 1} onOpen={() => onOpenResource({ type: item.documentId ? 'document' : item.type, id: item.documentId || item.id, title: item.title, fragmentId: item.evidence?.fragmentId })} />)}</div>}
  </section>;
}

function SearchResultCard({ item, rank, onOpen }: { item: SearchResult; rank: number; onOpen: () => void }) {
  return <article className="result-card" role="listitem"><span className="rank">{String(rank).padStart(2, '0')}</span><div className="result-body"><div className="result-kicker"><Badge tone={item.type === 'fragment' ? 'blue' : item.type === 'project' ? 'violet' : 'neutral'}>{typeLabels[item.type] || item.type}</Badge><span>{item.matchedBy.join(' + ')}</span><span>score {item.score.toFixed(4)}</span></div><h3>{item.title}</h3><p>{item.snippet}</p><div className="result-meta">{item.evidence && <span><Link2 size={13} /> {item.evidence.location}</span>}<span><LockKeyhole size={13} /> {statusLabels[item.securityLabel]}</span><span>{formatDate(item.updatedAt)}</span></div></div><button className="result-open" type="button" aria-label={`${item.title} 열기`} onClick={onOpen}><ArrowRight size={17} /></button></article>;
}

function QueryPlanDrawer({ data, onClose }: { data: AnswerResponse | SearchResponse; onClose: () => void }) {
  return <aside className="plan-drawer"><div className="plan-head"><div><span className="eyebrow">Inspectable retrieval</span><h2>Query plan</h2></div><IconButton label="닫기" onClick={onClose}><X size={18} /></IconButton></div><div className="plan-body">
    <div className="plan-block"><small>Intent</small><strong>{data.plan.intent}</strong><p>언어 {data.plan.locale} · Hot path LLM 호출 없음</p></div>
    <div className="plan-block"><small>Expanded terms</small><div className="term-cloud">{data.plan.expandedTerms.map((term) => <span key={term}>{term}</span>)}</div></div>
    <div className="plan-block"><small>Retrieval routes</small><div className="route-stack">{data.plan.routes.map((route, index) => <div key={route}><span>{index + 1}</span><b>{route}</b><Check size={14} /></div>)}</div></div>
    <div className="plan-block"><small>ACL contract</small><p>후보 생성 전 pushdown 적용 → Fusion 후 중앙 AuthorizationService로 모든 결과를 재검증합니다.</p></div>
    <div className="plan-block"><small>Stage trace</small>{data.stages.map((stage) => <div className="timing-row" key={stage.stage}><span>{stage.stage}</span><b>{stage.elapsedMs}ms</b><em>/ {stage.budgetMs}</em></div>)}</div>
    <code className="trace-code">{data.correlationId}</code>
  </div></aside>;
}

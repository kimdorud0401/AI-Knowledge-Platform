import { useEffect, useRef, useState } from 'react';
import { api } from './api';
import type { SearchResult } from '../shared/types';
import { WikiMarkdown } from './components/wiki-markdown';
import { SubscriptionButton } from './components/subscription-button';

export interface ResourceTarget {
  type: SearchResult['type'];
  id: string;
  title: string;
  fragmentId?: string;
  version?: number;
  draft?: boolean;
}

interface ResourceDetail {
  version?: number;
  normalized_content?: string;
  title?: string;
  name?: string;
  summary?: string;
  fragments?: Array<{ id: string; heading: string; location: string; content: string }>;
  aliases?: string[];
  body?: { sections?: Array<string | { heading: string; text?: string; content?: string }> };
}

export function ResourceDrawer({ target: initialTarget, onClose }: { target: ResourceTarget; onClose: () => void }) {
  const [target, setTarget] = useState(initialTarget);
  useEffect(() => { setTarget(initialTarget); }, [initialTarget]);
  const dialog = useRef<HTMLDialogElement>(null);
  const selectedFragment = useRef<HTMLElement>(null);
  const [data, setData] = useState<ResourceDetail | null>(null);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const element = dialog.current!;
    const trigger = document.activeElement as HTMLElement | null;
    element.showModal();
    element.querySelector<HTMLButtonElement>('button')?.focus();
    return () => { element.close(); trigger?.focus(); };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    setError(''); setData(null);
    const load = async () => {
      try {
        let detail: ResourceDetail;
        if (target.type === 'wiki' || target.type === 'faq') {
          const result = await api<{ pages: Array<ResourceDetail & { id: string }> }>(target.draft ? '/api/v1/page-management' : `/api/v1/pages?type=${target.type}`, { signal: controller.signal });
          const page = result.pages.find((item) => item.id === target.id);
          if (!page) throw new Error('자료가 없거나 현재 권한으로 열 수 없습니다.');
          detail = page;
        } else if (target.type === 'document' && target.version) {
          detail = await api<ResourceDetail>(`/api/v1/documents/${encodeURIComponent(target.id)}/versions/${target.version}`, { signal: controller.signal });
        } else {
          const kind = target.type === 'document' ? 'documents' : 'entities';
          detail = await api<ResourceDetail>(`/api/v1/${kind}/${encodeURIComponent(target.id)}`, { signal: controller.signal });
        }
        if (!controller.signal.aborted) setData(detail);
      } catch (value) {
        if (!controller.signal.aborted) setError(value instanceof Error ? value.message : '자료를 불러오지 못했습니다.');
      }
    };
    void load();
    return () => controller.abort();
  }, [target.id, target.type, target.draft, target.version, attempt]);

  useEffect(() => { selectedFragment.current?.scrollIntoView({ block: 'nearest' }); }, [data]);

  return <dialog ref={dialog} className="resource-dialog" aria-labelledby="resource-title" onCancel={onClose}>
    <div className="plan-head"><div><span className="eyebrow">자료 상세</span><h2 id="resource-title">{data?.title || data?.name || target.title}</h2></div><button className="icon-button" type="button" aria-label="자료 상세 닫기" onClick={onClose}>×</button></div>
    <div className="detail-body">
      {error ? <div className="error-notice" role="alert"><span>{error}</span><button onClick={() => setAttempt((value) => value + 1)}>다시 시도</button></div> : !data ? <p role="status">자료를 불러오는 중입니다…</p> : <>
        {!['wiki','faq'].includes(target.type) && <SubscriptionButton key={`${target.type}:${target.id}`} type={target.type === 'document' ? 'document' : 'entity'} targetId={target.id} />}
        {data.summary && <p>{data.summary}</p>}
        {data.normalized_content !== undefined && <section className="resource-fragment"><h3>저장한 근거의 원문 v{data.version}</h3><p>{data.normalized_content}</p></section>}
        {data.aliases?.length ? <p className="muted">다른 이름: {data.aliases.join(' · ')}</p> : null}
        {data.fragments?.map((fragment) => <section key={fragment.id} ref={fragment.id === target.fragmentId ? selectedFragment : undefined} className={`resource-fragment ${fragment.id === target.fragmentId ? 'resource-fragment-selected' : ''}`}>
          {fragment.id === target.fragmentId && <small>선택한 검색 근거</small>}
          <h3>{fragment.heading || fragment.location}</h3><p>{fragment.content}</p>
        </section>)}
        {data.body?.sections?.map((section, index) => <section className="resource-fragment" key={index}>{typeof section === 'string' ? <WikiMarkdown text={section} onOpen={setTarget} /> : <><h3>{section.heading}</h3><p>{section.text || section.content}</p></>}</section>)}
      </>}
    </div>
  </dialog>;
}

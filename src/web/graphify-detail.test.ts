// @vitest-environment jsdom
import fs from 'node:fs';
import { expect, it, vi } from 'vitest';

it('shows directed relationship meaning, parallel edges and escaped metadata with keyboard controls', () => {
  document.body.innerHTML = '<aside id="sidebar"><div id="info-content"></div></aside>';
  const nodes = [{ id: 'A', label: '출발', description: '<img src=x onerror=alert(1)>', properties: [{ label: '속성', value_type: 'string', description: '설명' }] }, { id: 'B', label: '대상' }];
  const links = [
    { source: 'A', target: 'B', relation: '같은 이름', relation_type: 'FIRST', description: '첫 번째 의미', inverse_label: '반대로 읽기', allow_self: false },
    { source: 'A', target: 'B', relation: '같은 이름', relation_type: 'SECOND', description: '<script>잘못된 실행</script>' },
  ];
  const rawEdges = links.map(edge => ({ from: edge.source, to: edge.target, label: edge.relation }));
  const update = vi.fn(), select = vi.fn(), focus = vi.fn(), listeners: Record<string, Function> = {};
  const network = { selectEdges: select, on: (name: string, listener: Function) => { listeners[name] = listener; }, getSelectedNodes: () => ['A'], getSelectedEdges: () => [] };
  const code = fs.readFileSync('addons/graphify/ontology-detail.js', 'utf8');
  const show = new Function('ONTOLOGY_DETAILS', 'RAW_EDGES', 'edgesDS', 'network', 'focusNode', 'showInfo', `${code}\nreturn showInfo;`)
    ({ nodes, links }, rawEdges, { update }, network, focus, () => {});
  show('A');
  expect(document.body.textContent).toContain('<img src=x onerror=alert(1)>');
  expect(document.querySelector('img')).toBeNull();
  expect(document.body.textContent).toContain('속성 (string)');
  const buttons = document.querySelectorAll('button');
  expect(buttons).toHaveLength(2);
  expect(buttons[0].textContent).toBe('출발 → 같은 이름 → 대상');
  buttons[0].click();
  expect(document.body.textContent).toContain('첫 번째 의미');
  expect(document.body.textContent).toContain('반대로 읽기');
  expect(document.body.textContent).toContain('자기 연결은 허용하지 않습니다');
  expect(select).toHaveBeenCalledWith([0]);
  listeners.click({ nodes: [], edges: [1] });
  expect(document.body.textContent).toContain('SECOND');
  expect(document.body.textContent).toContain('<script>잘못된 실행</script>');
  expect(document.querySelector('script')).toBeNull();
  (document.querySelector('button') as HTMLButtonElement).click();
  expect(focus).toHaveBeenCalledWith('A');
  const toggle = document.querySelector('input')!;
  toggle.checked = false; toggle.dispatchEvent(new Event('change'));
  expect(update).toHaveBeenLastCalledWith([{ id: 0, label: '같은 이름' }, { id: 1, label: '같은 이름' }]);
  document.body.replaceChildren();
});

it('distinguishes symmetric shared names from document references and shows their evidence', () => {
  document.body.innerHTML = '<aside id="sidebar"><div id="info-content"></div></aside>';
  const nodes = [{ id: 'A', label: '지식팩 A', document_count: 2, version: '1' }, { id: 'B', label: '지식팩 B' }];
  const links = [{ source: 'A', target: 'B', relation: '공통 개념명 1개', directed: false, description: '동일 개체를 뜻하지 않습니다.',
    examples: [{ label: '<img src=x>', source_document_title: '통계 문서', target_document_title: '과학 문서' }] },
    { source: 'B', target: 'A', relation: '문서 참조 1건', directed: true }];
  const update = vi.fn(), listeners: Record<string, Function> = {};
  const network = { on: (name: string, listener: Function) => { listeners[name] = listener; }, getSelectedNodes: () => [], getSelectedEdges: () => [], selectEdges: vi.fn() };
  const show = new Function('ONTOLOGY_DETAILS', 'RAW_EDGES', 'edgesDS', 'network', 'focusNode', 'showInfo', `${fs.readFileSync('addons/graphify/ontology-detail.js', 'utf8')}\nreturn showInfo;`)
    ({ graph: { source: 'knowledge_pack_connections' }, nodes, links }, links.map(edge => ({ from: edge.source, to: edge.target, label: edge.relation })), { update }, network, vi.fn(), () => {});
  expect(update).toHaveBeenCalledWith([{ id: 0, arrows: '', dashes: true }, { id: 1, arrows: 'to', dashes: false }]);
  show('A');
  expect(document.body.textContent).toContain('읽을 수 있는 문서 2개');
  expect(document.body.textContent).toContain('지식팩 A — 공통 개념명 1개 — 지식팩 B');
  listeners.click({ nodes: [], edges: [0] });
  expect(document.body.textContent).toContain('통계 문서 — 과학 문서');
  expect(document.body.textContent).not.toContain('허용되는 관계의 정의');
  expect(document.querySelector('img')).toBeNull();
  document.body.replaceChildren();
});

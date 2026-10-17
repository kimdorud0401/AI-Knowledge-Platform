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

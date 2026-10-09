// @vitest-environment jsdom
import React, {act} from 'react';
import {createRoot} from 'react-dom/client';
import {expect,it,vi} from 'vitest';
import {api} from './api';
import {OntologyRelationCandidates} from './components/ontology-relation-candidates';
vi.mock('./api',async original => ({...await original<typeof import('./api')>(),api:vi.fn()}));
Object.assign(globalThis,{IS_REACT_ACT_ENVIRONMENT:true});

it('explains held relations, loads the next page and opens the selected pack grammar',async () => {
  const host = document.createElement('div');document.body.append(host);const root = createRoot(host);
  const row = {relation_id:'r1',sentence:'If ready, Server uses Storage.',state:'held',document_title:'원문 A',type:'USES',reasons:['RELATION_CONDITIONAL']};
  vi.mocked(api).mockImplementation(async path => path === '/api/v1/ontology/relation-candidates' ? {items:[row],cursor:'next',can_manage:true}
    : path.includes('cursor=') ? {items:[{...row,relation_id:'r2',sentence:'Server uses Storage.',state:'applied',reasons:[]}],cursor:null}
    : path === '/api/v1/knowledge-grounding-rules' ? {rules:[]} : {relation_types:['USES'],properties:[]});
  try {
    await act(async () => root.render(React.createElement(OntologyRelationCandidates,{packageId:'pack-a'})));
    expect(host.textContent).toContain('조건·가정·가능성을 포함한 문장입니다.');
    expect(host.querySelector('a[href="#/documents"]')).not.toBeNull();
    const button = (text:string) => [...host.querySelectorAll('button')].find(element => element.textContent?.includes(text))!;
    await act(async () => button('관계 후보 더 보기').click());
    expect(host.querySelectorAll('details')).toHaveLength(2);
    expect(host.textContent).toContain('자동 반영');
    expect(button('관계 후보 더 보기')).toBeUndefined();
    await act(async () => button('선택한 팩의 문장 규칙').click());
    expect(api).toHaveBeenCalledWith('/api/v1/ontology?package_id=pack-a',expect.anything());
    expect(host.querySelector('[aria-label="문장 규칙 검토 근거"]')).not.toBeNull();
  } finally {await act(async () => root.unmount());host.remove();}
});

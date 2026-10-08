// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { api } from './api';
import { BundledPacksView } from './views/bundled-packs';
vi.mock('./api',async(original)=>({...await original<typeof import('./api')>(),api:vi.fn()}));
Object.assign(globalThis,{IS_REACT_ACT_ENVIRONMENT:true});
let host:HTMLDivElement,root:Root;
beforeEach(()=>{vi.mocked(api).mockReset();host=document.createElement('div');document.body.append(host);root=createRoot(host);});
afterEach(async()=>{await act(async()=>root.unmount());host.remove();});
const pack={key:'world-history',total:2,updates:1,customized:1,deleted:0};
const entry={entry_key:'equipment',title:'장비 기준',state:'customized',update_available:true};
const detail={...entry,current:{version:2,normalized_content:'사용자가 갱신한 원문'},installed:{version:1,normalized_content:'설치 당시 7일'},available:{markdown:'배포된 기준은 14일'},page:{id:'page-1',title:'현장 메모',body:{sections:['사용자 메모 보존']}},history:[{action:'discovered',created_at:'2026-01-01',before:{state:'installed'},after:{state:'customized'}}]};
function button(text:string){return [...host.querySelectorAll('button')].find(node=>node.textContent?.trim()===text)!;}
async function select(label:string,value:string){const node=host.querySelector<HTMLSelectElement>(`[aria-label="${label}"]`)!;await act(async()=>{Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value')!.set!.call(node,value);node.dispatchEvent(new Event('change',{bubbles:true}));});}

it('separates installed, current and available text and opens the existing Wiki without applying the proposed update',async()=>{
  const edit=vi.fn();
  vi.mocked(api).mockImplementation(async(url)=>url==='/api/v1/bundled-packs'?{packs:[pack]}:url.includes('/entries/equipment')?detail:{entries:[entry],cursor:null});
  await act(async()=>root.render(React.createElement(BundledPacksView,{onEdit:edit})));
  await act(async()=>host.querySelector<HTMLButtonElement>('[aria-label="기본 자료 목록"] button')!.click());
  const comparison=host.querySelector('[aria-label="기본 자료 변경 비교"]')!;
  expect(comparison.textContent).toContain('사용자가 갱신한 원문');expect(comparison.textContent).toContain('설치 당시 7일');expect(comparison.textContent).toContain('배포된 기준은 14일');
  expect(comparison.textContent).toContain('사용자 메모 보존');expect(comparison.textContent).toContain('자동 반영하지 않습니다');
  await act(async()=>button('현재 Wiki 편집').click());expect(edit).toHaveBeenCalledWith('page-1');
  expect(vi.mocked(api).mock.calls.every(([,options])=>!options?.method)).toBe(true);
});

it('resets pagination and ignores a late comparison after switching the review filter',async()=>{
  let late!:(value:unknown)=>void;
  vi.mocked(api).mockImplementation((url)=>{
    if(url==='/api/v1/bundled-packs')return Promise.resolve({packs:[pack]});
    if(url.endsWith('/entries/equipment'))return new Promise(resolve=>{late=resolve;});
    if(url.includes('state=deleted'))return Promise.resolve({entries:[{...entry,entry_key:'removed',title:'삭제된 주제',state:'deleted'}],cursor:null});
    if(url.includes('cursor='))return Promise.resolve({entries:[{...entry,entry_key:'older',title:'이전 자료'}],cursor:null});
    return Promise.resolve({entries:[entry],cursor:'next'});
  });
  await act(async()=>root.render(React.createElement(BundledPacksView,{onEdit:vi.fn()})));
  await act(async()=>button('기본 자료 더 보기').click());expect(host.textContent).toContain('이전 자료');
  await act(async()=>host.querySelector<HTMLButtonElement>('[aria-label="기본 자료 목록"] button')!.click());
  await select('기본 자료 상태','deleted');await act(async()=>late(detail));
  expect(host.textContent).toContain('삭제된 주제');expect(host.textContent).not.toContain('이전 자료');expect(host.textContent).not.toContain('사용자가 갱신한 원문');
});

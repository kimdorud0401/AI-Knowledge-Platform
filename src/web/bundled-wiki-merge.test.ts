// @vitest-environment jsdom
import React,{act} from 'react';
import {createRoot,type Root} from 'react-dom/client';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {api} from './api';
import {BundledWikiMerge} from './views/bundled-wiki-merge';
import {threeWayMerge} from '../shared/three-way-merge';

vi.mock('./api',()=>({api:vi.fn()}));
let host:HTMLDivElement,root:Root;
beforeEach(()=>{vi.clearAllMocks();(globalThis as any).IS_REACT_ACT_ENVIRONMENT=true;host=document.createElement('div');document.body.appendChild(host);root=createRoot(host);});
afterEach(async()=>{await act(async()=>root.unmount());host.remove();});
const revision='a'.repeat(64),url='/api/v1/bundled-packs/test/entries/equipment';
const fields={title:threeWayMerge('장비 점검 기준','장비 점검 기준','장비 점검 기준','title'),summary:threeWayMerge('장비 점검 기준','장비 점검 기준','장비 점검 기준','summary'),markdown:threeWayMerge('점검 간격은 7일이다.\n\n기록을 남긴다.','점검 간격은 10일이다.\n\n현장 기록을 남긴다.','점검 간격은 14일이다.\n\n기록을 남긴다.','markdown')};
const initial={pack_key:'test',entry_key:'equipment',revision,target_id:'page1',base_revision:'b'.repeat(64),required_as_of:null,fields,content:null,claims:[],resolutions:{},conflicts:1,unresolved:['markdown-1'],coarse:false,unmatched_texts:[]};
const claims=[{id:'interval',text:'점검 간격은 14일이다.',evidence:[{evidence_id:'ev1',document_version:2,content_hash:'c'.repeat(64),quote:'점검 간격은 14일이다. 현장 기록을 남긴다.'}]}];
const resolved={...initial,content:{title:'장비 점검 기준',summary:'장비 점검 기준',markdown:'점검 간격은 14일이다.\n\n현장 기록을 남긴다.'},claims,resolutions:{'markdown-1':{choice:'available'}},unresolved:[]};
const button=(text:string)=>[...host.querySelectorAll('button')].find(node=>node.textContent===text)!;
async function choose(value:string){const select=host.querySelector<HTMLSelectElement>('[aria-label="Wiki markdown-1 해결 방법"]')!;await act(async()=>{Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value')!.set!.call(select,value);select.dispatchEvent(new Event('change',{bubbles:true}));});}

it('requires conflict resolution and a fresh evidence preview, then retries the identical frozen publication after a lost response',async()=>{
  let previews=0;const writes:RequestInit[]=[],done=vi.fn();
  vi.mocked(api).mockImplementation(async(path,options)=>{
    if(path.endsWith('/preview')){previews++;return previews===1?initial:resolved;}
    writes.push(options!);if(writes.length===1)throw new Error('응답이 끊겼습니다');return {id:'change1',status:'applied',verification:{passed:true}};
  });
  await act(async()=>root.render(React.createElement(BundledWikiMerge,{url,revision,onComplete:done})));
  expect(api).not.toHaveBeenCalled();await act(async()=>button('Wiki 병합 검토').click());
  expect(button('검증 후 Wiki 반영')).toBeUndefined();expect(button('근거 후보 다시 찾기').disabled).toBe(true);
  await choose('available');expect(button('검증 후 Wiki 반영')).toBeUndefined();expect(host.textContent).toContain('현장 기록을 남긴다.');
  await act(async()=>button('근거 후보 다시 찾기').click());expect(writes).toHaveLength(0);
  await act(async()=>button('검증 후 Wiki 반영').click());expect(host.textContent).toContain('응답이 끊겼습니다');expect(done).not.toHaveBeenCalled();
  await act(async()=>button('검증 후 Wiki 반영').click());expect(writes).toHaveLength(2);expect(writes[1]).toEqual(writes[0]);
  expect(JSON.parse(String(writes[0].body))).toMatchObject({target_id:'page1',base_revision:resolved.base_revision,claims,bundled_update:{pack_key:'test',entry_key:'equipment',revision,resolutions:resolved.resolutions}});
  expect(previews).toBe(2);expect(done).toHaveBeenCalledOnce();
});

it('shows missing evidence and held reasons without claiming publication or submitting again until rechecked',async()=>{
  const ready={...resolved,fields:{...fields,markdown:threeWayMerge('검증되지 않은 사용자 메모','검증되지 않은 사용자 메모','검증되지 않은 사용자 메모','markdown')},resolutions:{},conflicts:0,claims:[],unmatched_texts:['검증되지 않은 사용자 메모']},done=vi.fn();
  vi.mocked(api).mockImplementation(async(path)=>path.endsWith('/preview')?ready:{id:'held1',status:'held',verification:{hold_reasons:['BUNDLED_WIKI_UNGROUNDED_TEXT'],claims:[]}});
  await act(async()=>root.render(React.createElement(BundledWikiMerge,{url,revision,onComplete:done})));
  await act(async()=>button('Wiki 병합 검토').click());expect(host.textContent).toContain('근거를 찾지 못한 내용 1건');
  await act(async()=>button('검증 후 Wiki 반영').click());expect(host.textContent).toContain('현재 Wiki를 유지합니다');expect(host.textContent).toContain('병합한 요약·본문에 근거가 연결되지 않은');
  expect(button('검증 후 Wiki 반영').disabled).toBe(true);expect(done).not.toHaveBeenCalled();
  await act(async()=>button('근거 후보 다시 찾기').click());expect(button('검증 후 Wiki 반영').disabled).toBe(false);
});

it('does not offer publication from a preview for a different page or release revision',async()=>{
  vi.mocked(api).mockResolvedValue({...resolved,revision:'d'.repeat(64),resolutions:{}});
  await act(async()=>root.render(React.createElement(BundledWikiMerge,{url,revision,onComplete:vi.fn()})));
  await act(async()=>button('Wiki 병합 검토').click());expect(button('검증 후 Wiki 반영')).toBeUndefined();expect(host.textContent).toContain('비교 중 자료가 변경');
});

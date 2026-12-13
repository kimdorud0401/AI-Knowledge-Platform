// @vitest-environment jsdom
import React, {act} from 'react';
import {createRoot} from 'react-dom/client';
import {expect, it, vi} from 'vitest';
import {OntologyEntityDiagnostics} from './components/ontology-entity-diagnostics';

Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT:true});

it('distinguishes a property warning from an invalid entity in the diagnostics panel', async () => {
  const host = document.createElement('div');
  const root = createRoot(host);
  const page = {items:[{entity_id:'old',name:'Etch',type:'ProcessStage',errors:[],warnings:['stage_oder is not declared.']}],
    checked:2,cursor:null,ontology_version:'1'};
  vi.stubGlobal('fetch', async () => Response.json(page));
  try {
    await act(async () => root.render(React.createElement(OntologyEntityDiagnostics,{packageId:'A'})));
    await act(async () => host.querySelector('button')!.click());
    expect(host.querySelector('[role="status"]')?.textContent).toContain('오류 개체 0개 · 경고 개체 1개');
    expect(host.querySelector('details')?.textContent).toContain('경고 · stage_oder is not declared.');
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

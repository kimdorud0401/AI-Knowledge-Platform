import { describe, expect, it } from 'vitest';
import { goldenDataset } from './dataset.js';
import { answerQuestion } from '../src/server/search.js';
import { runEvaluation } from './run-evaluation.js';
import { adapterRegistry } from '../src/server/adapters.js';
import { ingestDocument } from '../src/server/ingest.js';
import { AuthorizationService } from '../src/server/authz.js';

describe('M2 quality and security release gates', () => {
  it('keeps 60 reference cases plus six collection, project and document selection cases', () => {
    expect(goldenDataset).toHaveLength(66);
    expect(new Set(goldenDataset.map((item) => item.id)).size).toBe(66);
    expect(new Set(goldenDataset.map((item) => item.language))).toEqual(new Set(['ko', 'en', 'mixed']));
  });

  it('meets the versioned extractive gates after Korean question normalization and visible alias resolution', async () => {
    const report = await runEvaluation();
    expect(report.gates, JSON.stringify({metrics: report.metrics, failures: report.failures})).toEqual({ recall: true, citations: true, abstention: true, acl: true, latency: true,answer_quality:true,execution:true });
    expect(report.passed).toBe(true);expect(report.release_ready).toBe(true);
    expect(report.failures).toEqual([]);
  });
  it('rejects an always-abstaining answerer', async () => {
    const report = await runEvaluation((...args) => ({ ...answerQuestion(...args), answerStatus: 'insufficient', sentences: [], evidence: [] }));
    expect(report.gates.abstention).toBe(false);
    expect(report.gates.citations).toBe(false);
    expect(report.metrics.answerable_response_rate).toBe(0);
  });
  it('rejects fabricated evidence IDs', async () => {
    const report = await runEvaluation((...args) => {
      const answer = answerQuestion(...args);
      return { ...answer, sentences: answer.sentences.map((s) => ({ ...s, evidenceIds: ['invented'] })) };
    });
    expect(report.gates.citations).toBe(false);
  });
  it('rejects opposite claims even when they cite valid evidence', async () => {
    const report = await runEvaluation((...args) => {
      const answer = answerQuestion(...args);
      return { ...answer, sentences: answer.sentences.map((s) => ({ ...s, text: 'All records must be kept forever; deletion is prohibited.' })) };
    });
    expect(report.metrics.citation_coverage).toBe(1);
    expect(report.metrics.extractive_grounding).toBe(0);
    expect(report.gates.citations).toBe(false);
  });
  it('waits for the selected asynchronous answer and retrieval adapters and reports the actual selection',async()=>{
    let calls=0,retrievals=0;
    const originalSearch=adapterRegistry.resolve('vectorIndex');
    const unregisterModel=adapterRegistry.register('model','evaluation-async',{async answer(...args){await Promise.resolve();calls++;return answerQuestion(...args);}});
    const unregisterSearch=adapterRegistry.register('vectorIndex','evaluation-search',{async search(...args){await Promise.resolve();retrievals++;return originalSearch.search(...args);}});
    const resetModel=adapterRegistry.select('model','evaluation-async'),resetSearch=adapterRegistry.select('vectorIndex','evaluation-search');
    try {
      const report=await runEvaluation({cases:[goldenDataset[0],goldenDataset.find(item=>item.id==='GAP-01')!]});
      expect(calls).toBe(2);expect(retrievals).toBe(2);expect(report.metrics.adapter_errors).toBe(0);
      expect(report.runtime).toMatchObject({model_adapter:'evaluation-async',vector_adapter:'evaluation-search'});
      expect(report.dataset.complete).toBe(false);expect(report.release_ready).toBe(false);expect(report.rows.every(row=>typeof row.answerMs==='number')).toBe(true);
    }finally{resetModel();resetSearch();unregisterModel();unregisterSearch();}
  });
  it('fails execution when the selected adapter rejects instead of silently substituting the baseline',async()=>{
    const reset=adapterRegistry.override('model','evaluation-failing',{async answer(){throw Object.assign(new Error('private provider detail'),{code:'MODEL_UNAVAILABLE'});}});
    try {
      const report=await runEvaluation({cases:[goldenDataset[0]]});
      expect(report.metrics.adapter_errors).toBe(1);expect(report.gates.execution).toBe(false);expect(report.release_ready).toBe(false);
      expect(report.failures[0]).toMatchObject({answerStatus:'error',code:'MODEL_UNAVAILABLE'});expect(JSON.stringify(report)).not.toContain('private provider detail');
    }finally{reset();}
  });
  it('rejects an otherwise legitimate citation outside the selected collection and an unsupported summary',async()=>{
    const scoped={...goldenDataset[0],id:'SCOPE-negative',expectedTitle:undefined,expectedStatus:'insufficient' as const,selection:{collectionId:'col_product'}};
    const report=await runEvaluation({cases:[scoped],answerer:(query,scope)=>answerQuestion(query,scope,{noCache:true})});
    expect(report.gates.acl).toBe(false);expect(report.metrics.scope_violations).toBe(1);expect(report.gates.citations).toBe(false);
    const summary=await runEvaluation({cases:[goldenDataset[0]],answerer:(...args)=>({...answerQuestion(...args),summary:'기록은 영구 보존하며 파기해서는 안 됩니다.'})});
    expect(summary.gates.citations).toBe(false);expect(summary.failures[0].reasons).toContain('UNVERIFIED_SUMMARY');
    const gap=await runEvaluation({cases:[goldenDataset.find(item=>item.id==='GAP-01')!],answerer:(...args)=>({...answerQuestion(...args),summary:'양자 회계는 승인되었고 영구 보존을 요구합니다.'})});
    expect(gap.metrics.summary_consistency).toBe(0);expect(gap.failures[0].reasons).toContain('UNVERIFIED_SUMMARY');
  });
  it('rejects a still-readable historical citation after the original has a newer version',async()=>{
    const title=`VersionGuard ${crypto.randomUUID()}`,query=title;
    const source=await ingestDocument({tenantId:'acme',principalId:'eval-fixture',title,filename:'version-guard.md',mimeType:'text/markdown',collectionId:'col_product',securityLabel:'public',buffer:Buffer.from(`# ${title}\n\nThe observation interval is 7 days.`)});
    const scope=AuthorizationService.resolveScope({tenantId:'acme',principalId:'eval_employee',displayName:'Fixture',roles:['employee'],collectionIds:['col_policies','col_projects','col_product'],projectIds:['prj_atlas','prj_portable'],clearance:'confidential',locale:'ko-KR'});
    const frozen=answerQuestion(query,scope,{noCache:true});expect(frozen.sentences.length).toBeGreaterThan(0);
    await ingestDocument({tenantId:'acme',principalId:'eval-fixture',documentId:source.documentId,expectedVersion:1,title,filename:'version-guard.md',mimeType:'text/markdown',collectionId:'col_product',securityLabel:'public',buffer:Buffer.from(`# ${title}\n\nThe observation interval is 14 days.`)});
    const report=await runEvaluation({cases:[{id:'VERSION-check',class:'lookup',language:'en',query,expectedTitle:title}],answerer:()=>frozen});
    expect(report.metrics.scope_violations).toBe(1);expect(report.gates.citations).toBe(false);expect(report.gates.acl).toBe(false);
  });
});

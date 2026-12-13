import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {readFileSync} from 'node:fs';
import {createFixture} from './ontology-fixture.js';
import {contextCases,contextDatasetVersion} from './ontology-context-dataset.js';
import {config} from '../src/server/config.js';
import {relationVisible} from '../src/server/knowledge-visibility.js';
import {structuredState} from '../src/server/structured-knowledge.js';
import {analyzeImpact} from '../src/server/graph.js';
import {listAutomaticRelationCandidates} from '../src/server/ontology-auto-verification.js';
import {autoRelationRevision} from '../src/server/ontology-auto-state.js';
import {sha256} from '../src/server/id.js';
import {RELATION_CONTEXT_POLICY} from '../src/server/relation-context.js';

const oldMode=config.authMode;
const manifest=JSON.parse(readFileSync(new URL('./fixtures/ontology-context/manifest.json',import.meta.url),'utf8'));
if(manifest.sha256!==sha256(JSON.stringify({version:contextDatasetVersion,cases:contextCases}))) throw new Error('ONTOLOGY_CONTEXT_DATASET_CHANGED');
beforeAll(()=>{config.authMode='local';});
afterAll(()=>{config.authMode=oldMode;});
describe(contextDatasetVersion,()=>{
  it.each(contextCases)('$id: complete ingestion, registration and automatic verification',async item=>{
    const f=createFixture(item.id),doc=await f.upload(item.text,item.title!);f.review(doc.documentId);
    const registry=await f.register(item.names,[{documentId:doc.documentId,text:item.text}]);await f.settle();
    const rows=f.db.prepare('SELECT * FROM relations WHERE tenant_id=?').all(f.tenantId);
    const visible=rows.filter(row=>relationVisible(f.scope,row));
    expect(visible.length,JSON.stringify(f.candidates())).toBe(item.expected?1:0);
    if(item.expected) {
      expect(visible[0].type).toBe(item.predicate);
      expect(JSON.parse(String(visible[0].verification_json)).context_policy).toBe(RELATION_CONTEXT_POLICY);
    }
    if(item.kind==='sibling-fragment') expect(f.db.prepare('SELECT count(*) AS n FROM fragments WHERE document_id=?').get(doc.documentId)!.n).toBeGreaterThan(1);
    if(item.predicate==='DEPENDS_ON') expect(analyzeImpact(f.scope,String(registry.instances[1].id),2,{mode:'dependency'})!.impacted.length).toBe(item.expected?1:0);
  });

  it.each([
    ['Retired application dependency','Server RetiredWeb','Server RetiredCompute'],
    ['Shared endpoint in retirement','Server Shared','Server RetirementDisk'],
  ])('holds a qualified title even when its wording matches registered names: %s',async(title,subject,object)=>{
    const f=createFixture('qualified-title'),text=`${subject} depends on ${object}.`;
    const doc=await f.upload(text,title);
    f.review(doc.documentId);
    const registry=await f.register([subject,object],[{documentId:doc.documentId,text}]);
    await f.settle();
    expect(listAutomaticRelationCandidates(f.scope).items.filter(item=>item.state!=='retired')).toMatchObject([{
      state:'held',reasons:expect.arrayContaining(['SEMANTIC_REVIEW_REQUIRED']),
    }]);
    expect(analyzeImpact(f.scope,String(registry.instances[1].id),2,{mode:'dependency'})!.impacted).toHaveLength(0);
  });

  it.each([false,true])('hides legacy contextual proof before recovery; preserves manual edit=%s',async manual=>{
    const f=createFixture('legacy-context'),text='Server A depends on Server B.',doc=await f.upload(text,'source');f.review(doc.documentId);
    await f.register(['Server A','Server B'],[{documentId:doc.documentId,text}]);await f.settle();
    const read=()=>f.db.prepare("SELECT * FROM relations WHERE tenant_id=? AND status='published'").get(f.tenantId)!;
    const row=read(),proof=JSON.parse(String(row.verification_json));
    // Model an old stored attestation, produced before surrounding context was checked.
    const legacyText=`The next statement is incorrect.\n${text}`;
    f.db.prepare('UPDATE document_versions SET normalized_content=? WHERE id=?').run(legacyText,doc.versionId);
    f.db.prepare('UPDATE fragments SET content=? WHERE document_id=?').run(legacyText,doc.documentId);
    delete proof.context_policy;delete proof.verification_method;
    proof.sources.forEach((source:any)=>{source.normalized_hash=sha256(legacyText);delete source.title_hash;});
    f.db.prepare('UPDATE relations SET verification_json=? WHERE id=?').run(JSON.stringify(proof),row.id);
    f.db.prepare('UPDATE ontology_relation_candidates SET baseline_revision=? WHERE relation_id=?').run(autoRelationRevision(read()),row.id);
    if(manual) f.db.prepare("UPDATE relations SET confidence=0.61 WHERE id=?").run(row.id);
    const before=read();
    expect(structuredState(before,'relation')).toMatchObject({stale:true});
    if(!manual) expect(structuredState(before,'relation')!.reason).toBe('RELATION_CONTEXT_REVIEW_REQUIRED');
    expect(relationVisible(f.scope,before)).toBe(false);
    await f.settle();
    expect(relationVisible(f.scope,read())).toBe(false);
    const candidate=f.candidates().find(candidate=>candidate.relation_id===row.id)!;
    expect(candidate.state).toBe('held');
    expect(read()).toEqual(before);
    if(manual) expect(JSON.parse(candidate.reasons_json)).toContain('TARGET_CHANGED');
    else expect(JSON.parse(candidate.reasons_json)).toContain('SEMANTIC_REVIEW_REQUIRED');
  });

  it('invalidates approved proof and rechecks after only the source title changes',async()=>{
    const f=createFixture('title-change'),text='Server A uses Storage X.',doc=await f.upload(text,'source');f.review(doc.documentId);
    await f.register(['Server A','Storage X'],[{documentId:doc.documentId,text}]);await f.settle();
    const read=()=>f.db.prepare("SELECT * FROM relations WHERE tenant_id=? AND status='published'").get(f.tenantId)!;
    expect(relationVisible(f.scope,read())).toBe(true);
    f.db.prepare("UPDATE documents SET title='Rejected design' WHERE id=?").run(doc.documentId);
    expect(relationVisible(f.scope,read())).toBe(false);
    await f.settle();expect(f.candidates().find(candidate=>candidate.relation_id===read().id)!.state).toBe('held');
    expect(relationVisible(f.scope,read())).toBe(false);
  });
});

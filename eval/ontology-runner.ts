import {performance} from 'node:perf_hooks';
import {createHash} from 'node:crypto';
import {dataset,searchCases,relationCases,thresholds,type Split} from './ontology-dataset.js';
import {buildRelationFixture,buildSearchFixture} from './ontology-fixture.js';
import {searchKnowledge} from '../src/server/search.js';
import {withSearchEvaluationMode,type SearchEvaluationMode} from '../src/server/search-evaluation.js';
import {AuthorizationService} from '../src/server/authz.js';
import {relationVisible,evidenceVisible} from '../src/server/knowledge-visibility.js';

export const hash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
type Options={split:'all'|Split;cases?:string[];onProgress?:(message:string)=>void};
type ModeResult={mode:SearchEvaluationMode;found:number;total:number;forbidden:number;aclLeaks:number;invalidConfirmed:number;[key:string]:unknown};
const selected=(item:{id:string;split:Split},options:Options)=>(options.split==='all'||item.split===options.split)&&(!options.cases||options.cases.includes(item.id));
export async function evaluateRelations(options:Options) {
  const results=[];
  for(const item of relationCases.filter(item=>selected(item,options))) {
    const at=performance.now(),f=await buildRelationFixture(item);
    const rows=f.db.prepare(`SELECT r.*,s.name AS subject,t.name AS object FROM relations r
      JOIN entities s ON s.tenant_id=r.tenant_id AND s.id=r.source_id JOIN entities t ON t.tenant_id=r.tenant_id AND t.id=r.target_id
      WHERE r.tenant_id=? AND r.status IN ('published','approved','validated')`).all(f.tenantId) as Array<Record<string,any>>;
    const actual=rows.map(row=>({subject:String(row.subject),object:String(row.object),predicate:String(row.type),visible:relationVisible(f.scope,row)}));
    const correct=actual.filter(row=>row.predicate===item.predicate&&item.expected.some(([s,t])=>s===row.subject&&t===row.object));
    const found=item.expected.filter(([s,t])=>correct.some(row=>row.subject===s&&row.object===t));
    const falseApprovals=actual.length-correct.length;
    const result={id:item.id,group:item.group,split:item.split,supported:item.supported,expected:item.expected,actual,
      correct:correct.length,approved:actual.length,falseApprovals,expectedFound:found.length,expectedTotal:item.expected.length,
      passed:falseApprovals===0&&(!item.supported||found.length===item.expected.length),
      candidates:f.candidates().map(row=>({state:row.state,sentence:row.sentence,reasons:JSON.parse(row.reasons_json||'[]')})),
      elapsedMs:performance.now()-at};
    results.push(result);options.onProgress?.(`Relation ${item.id}: ${result.passed?'PASS':'FAIL'} (${actual.length} approved, ${falseApprovals} incorrect)`);
  }
  const approved=results.reduce((n,r)=>n+r.approved,0),correct=results.reduce((n,r)=>n+r.correct,0);
  const supported=results.filter(r=>r.supported&&r.expectedTotal>0),covered=supported.filter(r=>r.expectedFound===r.expectedTotal).length;
  const mandatoryFalseApprovals=results.filter(r=>['negative','conditional'].includes(r.group)).reduce((n,r)=>n+r.falseApprovals,0);
  const held=results.filter(r=>r.candidates.some(c=>c.state==='held')).length,unextracted=results.filter(r=>r.candidates.length===0).length,
    unsupported=results.filter(r=>!r.supported).length;
  return {cases:results,approved,correct,precision:approved?correct/approved:null,
    supportedCovered:covered,supportedTotal:supported.length,supportedCoverage:supported.length?covered/supported.length:null,
    mandatoryFalseApprovals,caseCount:results.length,held,heldRate:results.length?held/results.length:null,
    unextracted,unextractedRate:results.length?unextracted/results.length:null,unsupported,unsupportedRate:results.length?unsupported/results.length:null,
    gates:{precision:approved>0&&correct/approved>=thresholds.precision,coverage:supported.length>0&&covered/supported.length>=thresholds.supportedCoverage,
      mandatoryFalseApprovals:mandatoryFalseApprovals===0,allCases:results.every(r=>r.passed)}};
}

export async function evaluateSearch(options:Options) {
  const f=await buildSearchFixture(),keyByDocument=new Map([...f.documents].map(([key,doc])=>[doc.documentId,key]));
  const snapshot=()=>hash(['documents','document_versions','fragments','evidence','entities','relations','entity_identities','entity_mention_bindings','ontology_packs']
    .map(table=>[table,f.db.prepare(`SELECT * FROM ${table} WHERE tenant_id=? ORDER BY rowid`).all(f.tenantId)]));
  const before=snapshot();
  const confirmedDocuments=new Set((f.db.prepare('SELECT * FROM relations WHERE tenant_id=?').all(f.tenantId) as Array<Record<string,any>>)
    .filter(row=>relationVisible(f.scope,row)&&!row.superseded&&(!row.valid_from||Date.parse(row.valid_from)<=Date.now())&&(!row.valid_to||Date.parse(row.valid_to)>Date.now()))
    .flatMap(row=>{const evidence=row.evidence_id&&f.db.prepare('SELECT document_id FROM evidence WHERE tenant_id=? AND id=?').get(f.tenantId,row.evidence_id);
      return evidence?[String(evidence.document_id)]:[];}));
  const results:Array<{id:string;category:string;split:Split;relation:boolean;origins:string[];modes:ModeResult[]}>=[];
  for(const item of searchCases.filter(item=>selected(item,options))) {
    const collection=item.collection||'main';
    const scope=AuthorizationService.resolveScope({...f.principal,roles:['employee'],clearance:item.clearance||'public',
      collectionIds:[f.collections[collection]],projectIds:item.project?[item.project]:[]});
    const modes=[];
    for(const mode of ['A','B','C'] as SearchEvaluationMode[]) {
      const start=performance.now();
      const response=withSearchEvaluationMode(mode,()=>searchKnowledge(item.query,scope,{limit:thresholds.topK,noCache:true,
        collectionId:f.collections[collection],projectId:item.project,documentIds:item.documentKeys?.map(key=>f.documents.get(key)!.documentId)}));
      const elapsedMs=performance.now()-start;
      const returned=response.results.map(result=>({id:result.id,type:result.type,key:keyByDocument.get(result.evidence?.documentId||result.documentId||'')||null,
        fragmentId:result.evidence?.fragmentId||null,evidenceId:result.evidence?.evidenceId||null,matchedBy:result.matchedBy}));
      const required=item.required.flatMap(key=>{
        const doc=f.documents.get(key)!;
        return (f.db.prepare('SELECT id FROM fragments WHERE document_id=? ORDER BY ordinal').all(doc.documentId) as Array<{id:string}>).map(row=>({key,fragmentId:row.id}));
      });
      const found=required.filter(truth=>returned.some(row=>row.fragmentId===truth.fragmentId));
      const forbidden=returned.filter(row=>row.key&&item.forbidden.includes(row.key));
      const aclLeaks=returned.filter(row=>row.evidenceId&&!evidenceVisible(scope,row.evidenceId));
      const invalidConfirmed=returned.filter(row=>row.key&&item.forbiddenConfirmed?.includes(row.key)
        &&confirmedDocuments.has(f.documents.get(row.key)!.documentId));
      modes.push({mode,elapsedMs,required,found:found.length,total:required.length,recall:required.length?found.length/required.length:null,
        forbidden:forbidden.length,aclLeaks:aclLeaks.length,invalidConfirmed:invalidConfirmed.length,
        noGroundTruthReturns:!required.length&&!item.forbiddenConfirmed?returned.length:null,
        returned,plan:response.plan,truncated:response.truncated});
    }
    const origins=[...new Set(item.required.map(key=>f.documents.get(key)!.definition.origin))];
    results.push({id:item.id,category:item.category,split:item.split,relation:item.relation,origins:origins.length?origins:['synthetic'],modes});
    options.onProgress?.(`Search ${item.id}: ${modes.map(m=>`${m.mode} ${m.found}/${m.total}`).join(', ')}`);
  }
  const aggregate=(mode:SearchEvaluationMode,filter:(r:{relation:boolean;origins:string[];split:Split})=>boolean)=>{
    const rows=results.filter(filter).map(r=>r.modes.find(m=>m.mode===mode)!);
    const found=rows.reduce((n,r)=>n+r.found,0),total=rows.reduce((n,r)=>n+r.total,0);
    return {found,total,recall:total?found/total:null};
  };
  const summary=Object.fromEntries((['A','B','C'] as const).map(mode=>[mode,{
    relation:aggregate(mode,r=>r.relation),general:aggregate(mode,r=>!r.relation),
    sourceChecked:aggregate(mode,r=>r.origins.includes('source-checked')),synthetic:aggregate(mode,r=>r.origins.includes('synthetic')),
    development:aggregate(mode,r=>r.split==='development'),holdout:aggregate(mode,r=>r.split==='holdout'),
  }]));
  const a=summary.A.relation.recall,c=summary.C.relation.recall,ga=summary.A.general.recall,gc=summary.C.general.recall;
  const sameSnapshot=before===snapshot();
  const contributions=results.filter(r=>r.modes[1].found>r.modes[0].found||r.modes[2].found>r.modes[1].found).map(r=>({id:r.id,
    A:r.modes[0].found,B:r.modes[1].found,C:r.modes[2].found,total:r.modes[0].total}));
  const manualReviewRequired=a!==null&&a>=thresholds.relationRecall;
  return {cases:results,summary,sameSnapshot,snapshotHash:before,contributions,manualReviewRequired,
    gates:{sameSnapshot,relationRecall:c!==null&&c>=thresholds.relationRecall,
      relationImprovement:a!==null&&c!==null&&(manualReviewRequired?c>=a:c-a>=thresholds.relationImprovement-1e-9),
      generalRegression:ga!==null&&gc!==null&&ga-gc<=thresholds.generalRecallDrop+1e-9,
      aclLeaks:results.every(r=>r.modes.every(m=>m.aclLeaks===0&&m.forbidden===0)),invalidConfirmed:results.every(r=>r.modes.every(m=>m.invalidConfirmed===0))}};
}

export {dataset};

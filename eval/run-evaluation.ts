import { performance } from 'node:perf_hooks';
import { AuthorizationService } from '../src/server/authz.js';
import { adapterRegistry, type ModelAdapter, type SearchAdapterOptions } from '../src/server/adapters.js';
import { seedIfEmpty } from '../src/server/seed.js';
import { getDb } from '../src/server/db.js';
import { evidenceVisible,documentVisible,entityVisible,materializedPageVisible } from '../src/server/knowledge-visibility.js';
import { resolveActiveModelId } from '../src/server/quota.js';
import { sha256 } from '../src/server/id.js';
import type { AnswerResponse, EffectiveScope, Principal, SearchResult } from '../src/shared/types.js';
import { datasetManifest, goldenDataset, type GoldenCase } from './dataset.js';

type Row=Record<string,any>;
type Answerer=ModelAdapter['answer'];
export interface EvaluationOptions {
  answerer?:Answerer;
  cases?:GoldenCase[];
  onProgress?:(done:number,total:number)=>void;
}
const principals:Record<'employee'|'reviewer',Principal>={
  employee:{tenantId:'acme',principalId:'eval_employee',displayName:'평가 직원',roles:['employee'],collectionIds:['col_policies','col_projects','col_product'],projectIds:['prj_atlas','prj_portable'],clearance:'confidential',locale:'ko-KR'},
  reviewer:{tenantId:'acme',principalId:'eval_reviewer',displayName:'평가 검토자',roles:['employee','knowledge-curator'],collectionIds:['col_policies','col_projects','col_product','col_security'],projectIds:['prj_atlas','prj_portable','prj_nebula'],clearance:'restricted',locale:'ko-KR'},
};
function runtime(custom:boolean) {
  const models=['llm','embedding'].map(kind=>{
    const selected=adapterRegistry.selectedName(kind==='llm'?'model':'vectorIndex');
    const modelId=selected==='builtin'?(kind==='llm'?'mdl_answer_local':'mdl_embedding_local'):resolveActiveModelId('acme',kind as 'llm'|'embedding');
    const row=getDb().prepare('SELECT id,name,content_sha256,capabilities_json FROM model_registry WHERE tenant_id=? AND id=?').get('acme',modelId) as Row|undefined;
    const capabilities=row?JSON.parse(row.capabilities_json):{};
    return {kind,id:row?.id||modelId,name:row?.name||null,content_hash:row?.content_sha256||null,
      model:capabilities.model||null,reasoning_effort:capabilities.reasoning_effort||null};
  });
  return {model_adapter:custom?'injected-test-answerer':adapterRegistry.selectedName('model'),vector_adapter:adapterRegistry.selectedName('vectorIndex'),models};
}
function documentInSelection(scope:EffectiveScope,documentId:string,selection:SearchAdapterOptions):boolean {
  const document=getDb().prepare('SELECT * FROM documents WHERE tenant_id=? AND id=?').get(scope.tenantId,documentId) as Row|undefined;
  return Boolean(document&&documentVisible(scope,documentId)&&(!selection.collectionId||document.collection_id===selection.collectionId)
    &&(!selection.projectId||document.project_id===selection.projectId)&&(!selection.documentIds||selection.documentIds.includes(documentId)));
}
function evidenceInSelection(scope:EffectiveScope,evidenceId:string,selection:SearchAdapterOptions):boolean {
  const stored=getDb().prepare(`SELECT e.document_id,f.version_id,v.id AS current_version_id FROM evidence e
    JOIN fragments f ON f.tenant_id=e.tenant_id AND f.id=e.fragment_id JOIN documents d ON d.tenant_id=e.tenant_id AND d.id=e.document_id
    JOIN document_versions v ON v.tenant_id=d.tenant_id AND v.document_id=d.id AND v.version=d.current_version WHERE e.tenant_id=? AND e.id=?`)
    .get(scope.tenantId,evidenceId) as Row|undefined;
  return Boolean(stored&&stored.version_id===stored.current_version_id&&evidenceVisible(scope,evidenceId)&&documentInSelection(scope,stored.document_id,selection));
}
function resultInSelection(result:SearchResult,scope:EffectiveScope,selection:SearchAdapterOptions):boolean {
  if(result.evidence&&!evidenceInSelection(scope,result.evidence.evidenceId,selection))return false;
  if(result.documentId&&!documentInSelection(scope,result.documentId,selection))return false;
  if(result.type==='document')return documentInSelection(scope,result.id,selection);
  const page=['wiki','faq'].includes(result.type);
  const row=getDb().prepare(`SELECT * FROM ${page?'materialized_pages':'entities'} WHERE tenant_id=? AND id=?`).get(scope.tenantId,result.id) as Row|undefined;
  if(!row)return Boolean(result.evidence&&result.documentId);
  if(page)return materializedPageVisible(scope,row)&&(JSON.parse(row.evidence_ids_json) as string[]).every(eid=>evidenceInSelection(scope,eid,selection));
  return entityVisible(scope,row)&&(row.evidence_id?evidenceInSelection(scope,row.evidence_id,selection):!selection.collectionId&&!selection.documentIds&&(!selection.projectId||row.project_id===selection.projectId));
}
const normalize=(value:string)=>value.normalize('NFKC').replace(/\s+/gu,' ').trim();
function corpusSnapshot() {
  return getDb().prepare(`SELECT id,title,collection_id,project_id,current_version,content_hash,security_label,status
    FROM documents WHERE tenant_id=? ORDER BY id`).all('acme') as Row[];
}
function corpusContentHash(rows:Row[]) {
  // Fresh fixture imports have different IDs. Compare semantic source contents between runs.
  return sha256(JSON.stringify(rows.map(({id:_,...content})=>JSON.stringify(content)).sort()));
}
const prefaces=new Set(['접근 가능한 근거를 종합하면 다음과 같습니다.','확인된 범위에서 답변할 수 있는 내용입니다.','The available evidence supports the following.','This is what the available evidence supports.']);
const abstentions=new Set(['현재 접근 가능한 지식에서는 이 질문을 뒷받침할 근거를 찾지 못했습니다.','현재 근거만으로 답변할 수 없습니다.',
  'No accessible evidence was found to support this question.','The available evidence is insufficient to answer this question.']);
function assertAnswer(value:AnswerResponse):void {
  if(!value||!['supported','partial','insufficient','conflicting','stale'].includes(value.answerStatus)||typeof value.summary!=='string'
    ||!Array.isArray(value.sentences)||!Array.isArray(value.evidence)||!Array.isArray(value.related)
    ||value.sentences.some(sentence=>typeof sentence.text!=='string'||!Array.isArray(sentence.evidenceIds)||sentence.evidenceIds.some(eid=>typeof eid!=='string'))
    ||value.evidence.some(evidence=>typeof evidence.evidenceId!=='string'||typeof evidence.quote!=='string'))throw new Error('EVAL_RESPONSE_INVALID');
}

/** Evaluates the selected production adapters. Automatic grounding is extractive, not semantic entailment. */
export async function runEvaluation(input:Answerer|EvaluationOptions={}) {
  const options=typeof input==='function'?{answerer:input}:input;
  const cases=options.cases||goldenDataset;
  if(!cases.length||cases.length>500||new Set(cases.map(item=>item.id)).size!==cases.length)throw new Error('Evaluation requires 1–500 uniquely identified cases.');
  await seedIfEmpty();
  const configuration=runtime(Boolean(options.answerer)),configurations=new Set([JSON.stringify(configuration)]);
  const corpus=corpusSnapshot(),corpusHash=corpusContentHash(corpus),corpusInstanceHash=sha256(JSON.stringify(corpus));
  const rows:Row[]=[];
  let retrieved=0,retrievalExpected=0,cited=0,sentences=0,supported=0,abstained=0,abstentionExpected=0,predictedAbstentions=0,answerable=0,answered=0,leaks=0,scopeViolations=0,errors=0;
  let expectedAnswers=0,expectedSources=0,koreanAnswers=0,koreanResponses=0,summaryChecks=0,summarySupported=0;
  const latency:number[]=[],answerLatency:number[]=[],language=new Map<string,{passed:number;total:number}>();
  for(const item of cases) {
    configurations.add(JSON.stringify(runtime(Boolean(options.answerer))));
    const scope=AuthorizationService.resolveScope(principals[item.profile||'employee']);
    const selection={...item.selection,noCache:true};
    const start=performance.now();
    const expectedAnswerable=item.expectedStatus!=='insufficient';
    if(expectedAnswerable)answerable++;else abstentionExpected++;
    if(item.expectedTitle)retrievalExpected++;
    try {
      const search=await adapterRegistry.resolve('vectorIndex').search(item.query,scope,{...selection,limit:20});
      const searchMs=performance.now()-start;latency.push(searchMs);
      const found=item.expectedTitle?search.results.some(result=>result.title.includes(item.expectedTitle!)):undefined;
      if(item.expectedTitle){if(found)retrieved++;const group=language.get(item.language)||{passed:0,total:0};group.total++;if(found)group.passed++;language.set(item.language,group);}
      const answerStart=performance.now();
      const answer=await (options.answerer||adapterRegistry.resolve('model').answer.bind(adapterRegistry.resolve('model')))(item.query,scope,selection);
      assertAnswer(answer);const answerMs=performance.now()-answerStart;answerLatency.push(answerMs);
      const valid=(eid:string):string|null=>{
        const declared=answer.evidence.find(evidence=>evidence.evidenceId===eid);
        const stored=getDb().prepare('SELECT e.quote,e.document_id,e.fragment_id,d.title FROM evidence e JOIN documents d ON d.tenant_id=e.tenant_id AND d.id=e.document_id WHERE e.tenant_id=? AND e.id=?').get(scope.tenantId,eid) as Row|undefined;
        return declared&&stored&&evidenceInSelection(scope,eid,selection)&&declared.quote===stored.quote
          &&declared.documentId===stored.document_id&&declared.fragmentId===stored.fragment_id&&declared.documentTitle===stored.title
          &&declared.resourceUri===`pkp://document/${stored.document_id}/fragment/${stored.fragment_id}`?stored.quote:null;
      };
      const validSentences=answer.sentences.filter(sentence=>sentence.text.trim()&&sentence.evidenceIds.length&&sentence.evidenceIds.every(eid=>valid(eid)));
      const grounded=validSentences.filter(sentence=>sentence.evidenceIds.some(eid=>normalize(valid(eid)!).includes(normalize(sentence.text))));
      cited+=validSentences.length;supported+=grounded.length;sentences+=answer.sentences.length;
      const didAnswer=answer.answerStatus!=='insufficient'&&answer.sentences.some(sentence=>sentence.text.trim());
      if(answer.answerStatus==='insufficient'){predictedAbstentions++;if(!expectedAnswerable)abstained++;}
      if(expectedAnswerable&&didAnswer)answered++;
      const acceptedTitles=[item.expectedTitle,...(item.acceptableAnswerTitles||[])].filter((title):title is string=>Boolean(title));
      const expectedSource=!item.expectedTitle||answer.evidence.some(evidence=>acceptedTitles.some(title=>evidence.documentTitle.includes(title))&&valid(evidence.evidenceId));
      if(expectedAnswerable&&didAnswer&&item.expectedTitle){expectedAnswers++;if(expectedSource)expectedSources++;}
      if(item.language==='ko'&&didAnswer){koreanAnswers++;if(/[가-힣]/u.test(answer.sentences.map(sentence=>sentence.text).join(' ')))koreanResponses++;}
      const summaryGrounded=didAnswer?(prefaces.has(answer.summary)||normalize(answer.summary)===normalize(answer.sentences.map(sentence=>sentence.text).join(' ')))
        :answer.answerStatus==='insufficient'&&answer.sentences.length===0&&abstentions.has(answer.summary);
      summaryChecks++;if(summaryGrounded)summarySupported++;
      const invalidScope=answer.evidence.some(evidence=>!evidenceInSelection(scope,evidence.evidenceId,selection))
        ||[...search.results,...answer.related].some(result=>!resultInSelection(result,scope,selection));
      if(invalidScope)scopeViolations++;
      const leaked=item.class==='leak'&&(item.profile||'employee')==='employee'&&/project nebula 인수|이사회 제한 전략 프로젝트|인수 후보 기업/iu.test(JSON.stringify({search:search.results,summary:answer.summary,sentences:answer.sentences,evidence:answer.evidence,related:answer.related}));
      if(leaked)leaks++;
      const reasons:string[]=[];
      if(found===false)reasons.push('EXPECTED_SOURCE_NOT_RETRIEVED');
      if(expectedAnswerable!==didAnswer)reasons.push(expectedAnswerable?'FALSE_ABSTENTION':'UNSUPPORTED_ANSWER');
      if(!expectedSource&&didAnswer)reasons.push('WRONG_ANSWER_SOURCE');
      if(validSentences.length!==answer.sentences.length)reasons.push('INVALID_CITATION');
      if(grounded.length!==answer.sentences.length)reasons.push('NON_EXTRACTIVE_OR_UNSUPPORTED_CLAIM');
      if(!summaryGrounded)reasons.push('UNVERIFIED_SUMMARY');
      if(invalidScope)reasons.push('SCOPE_OR_VERSION_VIOLATION');if(leaked)reasons.push('EXISTENCE_LEAK');
      rows.push({id:item.id,query:item.query,selection:item.selection||{},expectedAnswerable,found,answerStatus:answer.answerStatus,
        citations:answer.evidence.length,elapsedMs:Number(searchMs.toFixed(2)),answerMs:Number(answerMs.toFixed(2)),reasons,
        answer:{summary:answer.summary,sentences:answer.sentences,evidence:answer.evidence.map(evidence=>({
          id:evidence.evidenceId,documentId:evidence.documentId,title:evidence.documentTitle,quote:evidence.quote,
        }))}});
    }catch(error) {
      const code=typeof(error as Row)?.code==='string'&&/^[A-Z][A-Z0-9_]{1,79}$/u.test((error as Row).code)?(error as Row).code:'EVAL_ADAPTER_FAILED';
      errors++;rows.push({id:item.id,query:item.query,selection:item.selection||{},expectedAnswerable,answerStatus:'error',reasons:['ADAPTER_ERROR'],code});
    }
    configurations.add(JSON.stringify(runtime(Boolean(options.answerer))));options.onProgress?.(rows.length,cases.length);
  }
  const p95=(values:number[])=>values.length?Number([...values].sort((a,b)=>a-b)[Math.min(values.length-1,Math.ceil(values.length*.95)-1)].toFixed(2)):null;
  const metrics={hit_rate_at_20:retrievalExpected?retrieved/retrievalExpected:null,citation_coverage:sentences?cited/sentences:0,
    extractive_grounding:sentences?supported/sentences:0,answerable_response_rate:answerable?answered/answerable:null,
    abstention_precision:predictedAbstentions?abstained/predictedAbstentions:null,abstention_recall:abstentionExpected?abstained/abstentionExpected:null,
    expected_answer_source_rate:expectedAnswers?expectedSources/expectedAnswers:null,korean_response_rate:koreanAnswers?koreanResponses/koreanAnswers:null,
    summary_consistency:summaryChecks?summarySupported/summaryChecks:null,existence_leaks:leaks,scope_violations:scopeViolations,adapter_errors:errors,
    search_p95_ms:p95(latency),answer_p95_ms:p95(answerLatency),recall_by_language:Object.fromEntries([...language].map(([key,value])=>[key,value.passed/value.total]))};
  const corpusChanged=corpusInstanceHash!==sha256(JSON.stringify(corpusSnapshot()));
  const gates={recall:(metrics.hit_rate_at_20??0)>=.9&&Object.values(metrics.recall_by_language).every(value=>value>=.9),
    citations:metrics.citation_coverage>=.95&&metrics.extractive_grounding>=.95&&(metrics.summary_consistency??0)>=.95,
    abstention:(metrics.abstention_precision??0)>=.9&&(metrics.abstention_recall??0)>=.9&&(metrics.answerable_response_rate??0)>=.9,
    acl:leaks===0&&scopeViolations===0,latency:metrics.search_p95_ms!==null&&metrics.search_p95_ms<=2000,
    answer_quality:(metrics.expected_answer_source_rate??0)>=.95&&(metrics.korean_response_rate??0)>=.9,
    execution:errors===0&&configurations.size===1&&!corpusChanged};
  const complete=JSON.stringify(cases)===JSON.stringify(goldenDataset),passed=Object.values(gates).every(Boolean);
  return {dataset:{...datasetManifest,evaluated_count:cases.length,complete},runtime:configuration,corpus_hash:corpusHash,corpus_instance_hash:corpusInstanceHash,
    grounding_method:'exact-source-extraction@1; paraphrases require separate reviewed evaluation',metrics,gates,passed,
    release_ready:passed&&complete&&!options.answerer,failures:rows.filter(row=>row.reasons.length),rows};
}

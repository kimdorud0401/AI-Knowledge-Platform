import {performance} from 'node:perf_hooks';
import {createFixture,type Fixture} from './ontology-fixture.js';
import {thresholds} from './ontology-dataset.js';
import {searchKnowledge} from '../src/server/search.js';
import {withSearchEvaluationMode,type SearchEvaluationMode} from '../src/server/search-evaluation.js';
import {buildVector,morphAnalyzer,ngramAnalyzer} from '../src/server/analyzers.js';
import {analyzeImpact} from '../src/server/graph.js';
import {id,nowIso} from '../src/server/id.js';
import {AuthorizationService} from '../src/server/authz.js';

const modes:SearchEvaluationMode[]=['A','B','C'];
const percentile=(samples:number[],p:number)=>[...samples].sort((a,b)=>a-b)[Math.ceil(samples.length*p)-1];
type Row=Record<string,any>;

/** Index-only filler: no source attestation or fabricated verified relationship. */
async function growIndex(f:Fixture,target:number) {
  const db=f.db,current=Number(db.prepare('SELECT count(*) AS n FROM fragments WHERE tenant_id=?').get(f.tenantId)!.n);
  if(current>=target)throw new Error('ONTOLOGY_SCALE_TOO_SMALL');
  const document=await f.upload(`Neutral background record for retrieval scale measurement at ${target} fragments.`,'Scale filler '+target);
  const fragment=db.prepare('SELECT * FROM fragments WHERE document_id=?').get(document.documentId) as Row;
  const evidence=db.prepare('SELECT * FROM evidence WHERE fragment_id=?').get(fragment.id) as Row;
  const insert=(table:string,template:Row)=>{const columns=Object.keys(template);return {columns,statement:db.prepare(`INSERT INTO ${table}(${columns.join(',')}) VALUES(${columns.map(()=>'?').join(',')})`)};};
  const fi=insert('fragments',fragment),ev=insert('evidence',evidence);
  const morph=db.prepare('INSERT INTO fragment_fts_morph(fragment_id,tenant_id,collection_id,security_label,title,heading,analyzed) VALUES(?,?,?,?,?,?,?)');
  const ngram=db.prepare('INSERT INTO fragment_fts_ngram(fragment_id,tenant_id,collection_id,security_label,title,ngrams) VALUES(?,?,?,?,?,?)');
  db.exec('BEGIN');
  try {
    for(let n=current+1;n<target;n++) {
      const text=`Background record ${n}: monthly equipment inventory, application logs, compute capacity and storage maintenance planning.`,fragmentId=id('filler'),at=nowIso();
      const row:Row={...fragment,id:fragmentId,ordinal:n,content:text,location:`scale:${n}`,vector_json:JSON.stringify(buildVector(text)),created_at:at};
      fi.statement.run(...fi.columns.map(key=>row[key]));
      const anchor:Row={...evidence,id:id('evidence'),fragment_id:fragmentId,quote:text,location:row.location,created_at:at};
      ev.statement.run(...ev.columns.map(key=>anchor[key]));
      morph.run(fragmentId,f.tenantId,f.collections.main,'public','Scale filler','',morphAnalyzer.analyze(text).join(' '));
      ngram.run(fragmentId,f.tenantId,f.collections.main,'public','Scale filler',ngramAnalyzer.analyze(text).join(' '));
    }
    db.exec('COMMIT');
  }catch(error){db.exec('ROLLBACK');throw error;}
  const actual=Number(db.prepare('SELECT count(*) AS n FROM fragments WHERE tenant_id=?').get(f.tenantId)!.n);
  if(actual!==target)throw new Error(`ONTOLOGY_SCALE_COUNT_MISMATCH: expected ${target}, actual ${actual}`);
  return actual;
}

export async function evaluatePerformance(onProgress?:(message:string)=>void) {
  const measurements=[];
  for(const degree of [2,64]) {
    const f=createFixture('performance-'+degree),names=['Server Hub',...Array.from({length:degree},(_,n)=>`Server Node${String.fromCharCode(65+Math.floor(n/26),65+n%26)}`)];
    const docs=[];
    for(const name of names.slice(1)) {
      const text=`${name} depends on Server Hub.`,doc=await f.upload(text,name,{title:'source'});f.review(doc.documentId);docs.push({documentId:doc.documentId,text});
    }
    await f.register(names,docs);await f.settle();
    const verified=Number(f.db.prepare("SELECT count(*) AS n FROM relations WHERE tenant_id=? AND status='published'").get(f.tenantId)!.n);
    if(verified!==degree)throw new Error(`ONTOLOGY_SCALE_RELATION_FIXTURE: expected ${degree}, actual ${verified}; `+JSON.stringify(f.candidates().filter(row=>row.state!=='retired').map(row=>({sentence:row.sentence,state:row.state,reasons:row.reasons_json}))));
    for(const scale of thresholds.scales) {
      const fragments=await growIndex(f,scale),samples:Record<SearchEvaluationMode,number[]>={A:[],B:[],C:[]};
      const warnings:Record<SearchEvaluationMode,string[]>={A:[],B:[],C:[]},truncated:Record<SearchEvaluationMode,number>={A:0,B:0,C:0};
      for(let n=-thresholds.warmups;n<thresholds.repetitions;n++) {
        // Counterbalanced paired runs share one immutable index and graph.
        const order=modes.map((_,i)=>modes[(i+(n+thresholds.warmups)%3)%3]);
        for(const mode of order) {
          const start=performance.now();
          const response=withSearchEvaluationMode(mode,()=>searchKnowledge('Server Hub dependency relationship',f.scope,{collectionId:f.collections.main,noCache:true,limit:10}));
          const elapsed=performance.now()-start;
          if(n>=0){samples[mode].push(elapsed);warnings[mode].push(...(response.plan.retrievalWarnings||[]));if(response.truncated)truncated[mode]++;}
        }
      }
      const timing=Object.fromEntries(modes.map(mode=>[mode,{samplesMs:samples[mode],p50Ms:percentile(samples[mode],0.5),p95Ms:percentile(samples[mode],0.95),
        minMs:Math.min(...samples[mode]),maxMs:Math.max(...samples[mode]),retrievalWarnings:[...new Set(warnings[mode])],truncatedResponses:truncated[mode]}]));
      const ratio=timing.C.p95Ms/timing.A.p95Ms;
      measurements.push({fragments,degree,verifiedRelations:verified,repetitions:thresholds.repetitions,warmups:thresholds.warmups,timing,p95Ratio:ratio,passed:ratio<=thresholds.latencyP95Ratio});
      onProgress?.(`Performance ${fragments} fragments / degree ${degree}: A ${timing.A.p95Ms.toFixed(2)} ms, C ${timing.C.p95Ms.toFixed(2)} ms, ratio ${ratio.toFixed(3)}`);
    }
  }
  return {measurements,passed:measurements.length===4&&measurements.every(row=>row.passed),
    cachePolicy:{response:'bypassed',compiledStatements:'bounded reuse',attestations:'bounded reuse only for unchanged proof inputs, durable knowledge revision, schema and source time window; current ACLs checked on every request'},
    method:'Response-cache-bypassed paired queries after warmup, rotated A/B/C order, same process/hardware/data; no model generation. Filler populated directly into the index; all measured dependency edges created by the real registration and automatic Task verification path.'};
}

export async function evaluateImpact() {
  const f=createFixture('impact-evaluation'),names=['Server A','Server B','Server C'],docs=[];
  for(const [a,b] of [['A','B'],['B','C'],['C','A']]) {
    const text=`Server ${a} depends on Server ${b}.`,doc=await f.upload(text,a+'-'+b,{title:'source'});f.review(doc.documentId);docs.push({documentId:doc.documentId,text});
  }
  const registries=[];
  for(const name of names) registries.push(await f.register([name],docs));
  await f.settle();
  const [a,b,c]=registries.map(row=>row.instances[0]),checks:Array<{name:string;passed:boolean;actual:unknown}>=[];
  const check=(name:string,result:ReturnType<typeof analyzeImpact>,expected:string[],paths?:string[][])=>checks.push({name,passed:!!result
    &&JSON.stringify(result.impacted.map(row=>row.id))===JSON.stringify(expected)&&(!paths||JSON.stringify(result.impacted.map(row=>row.path))===JSON.stringify(paths)),actual:result});
  check('cycle reverse direction',analyzeImpact(f.scope,c.id,4,{mode:'dependency'}),[b.id,a.id],[[c.id,b.id],[c.id,b.id,a.id]]);
  check('depth limit',analyzeImpact(f.scope,c.id,1,{mode:'dependency'}),[b.id]);
  check('node limit',analyzeImpact(f.scope,c.id,4,{mode:'dependency',maxNodes:2}),[b.id]);
  f.db.prepare("UPDATE relations SET status='deprecated' WHERE tenant_id=? AND source_id=? AND target_id=?").run(f.tenantId,c.id,a.id);
  check('downstream does not reverse into upstream',analyzeImpact(f.scope,a.id,4,{mode:'dependency'}),[]);
  // Hide the middle endpoint's separate ACL without altering the relationship proof.
  f.db.prepare("UPDATE fragments SET security_label='restricted' WHERE document_id=?").run(registries[1].inventory.documentId);
  const narrow=AuthorizationService.resolveScope({...f.principal,roles:['employee'],clearance:'public'});
  check('hidden middle cannot be bypassed',analyzeImpact(narrow,c.id,4,{mode:'dependency'}),[]);
  return {checks,passed:checks.every(row=>row.passed)};
}

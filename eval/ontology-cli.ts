import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {dataset} from './ontology-dataset.js';

// Override inherited project/model settings BEFORE loading any application module.
const temporaryParent=fs.realpathSync(os.tmpdir()),fixturePath=fs.mkdtempSync(path.join(temporaryParent,'paikp-ontology-eval-'));
Object.assign(process.env,{NODE_ENV:'test',PAIKP_DATA_DIR:fixturePath,PAIKP_DEFAULT_TENANT:'ontology-evaluation',PAIKP_AUTH_MODE:'local',
  PAIKP_OFFLINE:'true',PAIKP_MODEL_ADAPTER:'builtin',PAIKP_CODEX_ENABLED:'false',PAIKP_SEED_DEMO:'false',
  PAIKP_SEED_WORLD_HISTORY:'false',PAIKP_SEED_WORLD_CLASSICS:'false',PAIKP_SEED_ANCIENT_PHILOSOPHY:'false',
  PAIKP_OBJECT_STORE_ADAPTER:'builtin',PAIKP_VECTOR_INDEX_ADAPTER:'builtin',PAIKP_GRAPH_STORE_ADAPTER:'builtin',PAIKP_AGENT_RUNTIME_ADAPTER:'builtin'});
globalThis.fetch=async()=>{throw new Error('ONTOLOGY_EVALUATION_NETWORK_FORBIDDEN');};
let closeDb:(()=>void)|undefined;
try {
  const args=process.argv.slice(2),allowed=['--output=','--split=','--phase=','--cases='];
  if(args.some(arg=>!allowed.some(prefix=>arg.startsWith(prefix)))||allowed.some(prefix=>args.filter(arg=>arg.startsWith(prefix)).length>1))throw new Error('ONTOLOGY_EVAL_ARGUMENT_INVALID');
  const value=(flag:string)=>args.find(arg=>arg.startsWith(flag+'='))?.slice(flag.length+1);
  const split=value('--split')||'development',phase=value('--phase')||'all',cases=value('--cases')?.split(',');
  if(!['development','holdout','all'].includes(split)||!['relations','search','performance','impact','all'].includes(phase))throw new Error('ONTOLOGY_EVAL_ARGUMENT_INVALID');
  const allCases=[...dataset.searchCases,...dataset.relationCases];
  if(cases&&(new Set(cases).size!==cases.length||cases.some(id=>!allCases.some(c=>c.id===id&&(split==='all'||c.split===split)))))throw new Error('ONTOLOGY_EVAL_CASE_INVALID');
  if(cases&&(phase==='performance'||phase==='impact'||phase==='search'&&cases.some(id=>!dataset.searchCases.some(c=>c.id===id))
    ||phase==='relations'&&cases.some(id=>!dataset.relationCases.some(c=>c.id===id))))throw new Error('ONTOLOGY_EVAL_CASE_INVALID');
  const datasetHash=createHash('sha256').update(JSON.stringify(dataset)).digest('hex');
  const manifest=JSON.parse(fs.readFileSync(new URL('./fixtures/ontology/manifest.json',import.meta.url),'utf8'));
  if(datasetHash!==manifest.sha256)throw new Error('ONTOLOGY_DATASET_CHANGED');
  const fingerprint=()=>{
    const files=execFileSync('git',['ls-files','--cached','--others','--exclude-standard','--','src','eval','package.json'],{encoding:'utf8'}).trim().split(/\r?\n/);
    return createHash('sha256').update(JSON.stringify(files.sort().map(file=>[file,fs.existsSync(file)?createHash('sha256').update(fs.readFileSync(file)).digest('hex'):null]))).digest('hex');
  };
  const startingFilesHash=fingerprint(),codeCommit=execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim();
  const {getDb,closeDb:close}=await import('../src/server/db.js');closeDb=close;getDb();
  const {evaluateRelations,evaluateSearch}=await import('./ontology-runner.js');
  const options={split:split as 'development'|'holdout'|'all',cases,onProgress:(message:string)=>process.stderr.write(message+'\n')};
  const relations=['relations','all'].includes(phase)?await evaluateRelations(options):null;
  const search=['search','all'].includes(phase)?await evaluateSearch(options):null;
  const {evaluatePerformance,evaluateImpact}=await import('./ontology-performance.js');
  const impact=['impact','all'].includes(phase)?await evaluateImpact():null;
  const performance=phase==='performance'||phase==='all'&&split==='all'?await evaluatePerformance(options.onProgress):null;
  const endingFilesHash=fingerprint(),codeUnchanged=startingFilesHash===endingFilesHash;
  const report={dataset:dataset.version,dataset_sha256:datasetHash,code_commit:codeCommit,
    working_diff_sha256:createHash('sha256').update(execFileSync('git',['diff','HEAD','--','src','eval','package.json'])).digest('hex'),
    working_files_sha256:startingFilesHash,ending_files_sha256:endingFilesHash,code_unchanged:codeUnchanged,
    evaluated_at:new Date().toISOString(),environment:{node:process.version,platform:process.platform,architecture:process.arch,cpus:os.cpus()[0]?.model,
      model:'builtin',offline:true,isolated:true},split,phase,relations,search,impact,performance,
    release_ready:codeUnchanged&&split==='all'&&phase==='all'&&!cases&&!!relations&&Object.values(relations.gates).every(Boolean)
      &&!!search&&Object.values(search.gates).every(Boolean)&&!search.manualReviewRequired&&!!impact?.passed&&!!performance?.passed,
    pending:[...(!codeUnchanged?['code_changed_during_run']:[]),...(!relations?['relation_acceptance']:[]),...(!search?['search_acceptance']:[]),
      ...(!performance?['scale_latency']:[]),...(!impact?['impact_acceptance']:[]),...(split!=='all'||cases?['full_dataset']:[]),
      ...(search?.manualReviewRequired?['manual_contribution_review']:[])],
    limitation:'Finite deterministic retrieval and synthetic relation checks; not universal factual accuracy or external model qualification.'};
  const output=JSON.stringify(report,null,2)+'\n';
  if(value('--output')) {const destination=path.resolve(value('--output')!);fs.mkdirSync(path.dirname(destination),{recursive:true});fs.writeFileSync(destination,output);}
  process.stdout.write(output);
  if(!report.release_ready)process.exitCode=1;
} catch(error) {
  process.stderr.write(`${error instanceof Error?error.stack:String(error)}\n`);process.exitCode=1;
} finally {
  closeDb?.();
  const resolved=fs.realpathSync(fixturePath);
  if(path.dirname(resolved)===temporaryParent&&path.basename(resolved).startsWith('paikp-ontology-eval-'))fs.rmSync(resolved,{recursive:true,force:true});
}

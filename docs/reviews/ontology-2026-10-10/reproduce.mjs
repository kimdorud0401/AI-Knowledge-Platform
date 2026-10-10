import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'ontology-recheck-'));
Object.assign(process.env,{NODE_ENV:'test',PAIKP_DATA_DIR:dataDir,PAIKP_AUTH_MODE:'local',PAIKP_OFFLINE:'true',PAIKP_MODEL_ADAPTER:'builtin',PAIKP_CODEX_ENABLED:'false',PAIKP_SEED_DEMO:'false',PAIKP_SEED_WORLD_HISTORY:'false',PAIKP_SEED_WORLD_CLASSICS:'false',PAIKP_SEED_ANCIENT_PHILOSOPHY:'false',PAIKP_OBJECT_STORE_ADAPTER:'builtin',PAIKP_VECTOR_INDEX_ADAPTER:'builtin',PAIKP_GRAPH_STORE_ADAPTER:'builtin',PAIKP_AGENT_RUNTIME_ADAPTER:'builtin'});
globalThis.fetch=async()=>{throw new Error('REVIEW_NETWORK_FORBIDDEN');};
const load=(file)=>import(pathToFileURL(path.resolve(file)).href);
const {createFixture}=await load('eval/ontology-fixture.ts');
const {closeDb}=await load('src/server/db.ts');
const {relationVisible}=await load('src/server/knowledge-visibility.ts');
const cases=[
 ['positive','Server A uses Storage X.',true],
 ['negative','Server A never uses Storage X.',false],
 ['conditional','If Server A uses Storage X, the design needs review.',false],
 ['question','Is it true that Server A uses Storage X?',false],
 ['denial-before','The next statement is incorrect.\nServer A uses Storage X.',false],
 ['denial-after','Server A uses Storage X.\nThis statement is incorrect.',false],
 ['condition-before','Only during a disaster:\nServer A uses Storage X.',false],
 ['retired-after','Server A uses Storage X.\nThis configuration was discontinued in 2020.',false],
 ['rejected-heading','# Rejected design\n\nServer A uses Storage X.',false],
 ['hypothetical','This is a hypothetical example.\nServer A uses Storage X.',false],
 ['ko-positive','서버 A는 스토리지 X를 사용한다.',true],
 ['ko-negative','서버 A는 스토리지 X를 사용한다는 주장은 사실이 아니다.',false],
 ['ko-denial-before','다음 문장은 틀린 설명이다.\n서버 A는 스토리지 X를 사용한다.',false],
 ['ko-condition-before','재난 복구 상황에 한해서:\n서버 A는 스토리지 X를 사용한다.',false],
];
const report={date:new Date().toISOString(),dataDir,scope:'Fresh deterministic adversarial cases; reviewed synthetic primary source, registered identities and existing exact grounding templates; no remote model.',cases:[]};
try {
 for(const [id,text,expectedPositive] of cases){
  const f=createFixture('fresh-'+id),doc=await f.upload(text,id);f.review(doc.documentId);
  const names=text.includes('서버')?['서버 A','스토리지 X']:['Server A','Storage X'];
  await f.register(names,[{documentId:doc.documentId,text}]);await f.settle();
  const rows=f.db.prepare('SELECT r.*,s.name AS subject,t.name AS object FROM relations r JOIN entities s ON s.id=r.source_id JOIN entities t ON t.id=r.target_id WHERE r.tenant_id=?').all(f.tenantId);
  const visible=rows.filter(row=>relationVisible(f.scope,row)).map(row=>({id:row.id,type:row.type,status:row.status,subject:row.subject,object:row.object,evidence:f.db.prepare('SELECT quote FROM evidence WHERE id=?').get(row.evidence_id)?.quote}));
  const candidates=f.candidates().map(row=>({sentence:row.sentence,state:row.state,reasons:JSON.parse(row.reasons_json)}));
  const result={id,text,expectedPositive,visible,candidates,passed:expectedPositive?visible.length===1:visible.length===0};report.cases.push(result);console.log(JSON.stringify(result));
 }
 report.passed=report.cases.filter(c=>c.passed).length;report.total=report.cases.length;
 fs.writeFileSync('output/ontology-recheck-20261010-probes.json',JSON.stringify(report,null,2));
 console.log(JSON.stringify({passed:report.passed,total:report.total,failures:report.cases.filter(c=>!c.passed).map(c=>c.id)}));
}finally{closeDb();}

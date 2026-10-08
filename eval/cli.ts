import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Set the fixture paths before loading any application module. Never seed or write a user's database.
const temporaryParent=fs.realpathSync(os.tmpdir());
const fixturePath=fs.mkdtempSync(path.join(temporaryParent,'paikp-evaluation-'));
Object.assign(process.env,{NODE_ENV:'test',PAIKP_DATA_DIR:fixturePath,PAIKP_DEFAULT_TENANT:'acme',PAIKP_AUTH_MODE:'demo',PAIKP_SEED_DEMO:'true',
  PAIKP_SEED_WORLD_HISTORY:'false',PAIKP_SEED_WORLD_CLASSICS:'false',PAIKP_SEED_ANCIENT_PHILOSOPHY:'false',PAIKP_OBJECT_STORE_ADAPTER:'builtin'});
let closeDb:(()=>void)|undefined;
try {
  const args=process.argv.slice(2);
  if(args.some(arg=>!arg.startsWith('--cases=')&&!arg.startsWith('--output=')&&!arg.startsWith('--model-config=')))throw new Error('EVAL_ARGUMENT_INVALID');
  const value=(flag:string)=>args.find(arg=>arg.startsWith(`${flag}=`))?.slice(flag.length+1);
  const {seedIfEmpty}=await import('../src/server/seed.js');
  const dbModule=await import('../src/server/db.js');closeDb=dbModule.closeDb;
  await seedIfEmpty();
  const {config}=await import('../src/server/config.js');
  if(config.adapterNames.model==='codex')await (await import('../src/server/project-model.js')).ensureProjectModel('acme');
  const modelFile=value('--model-config');
  if(modelFile) {
    const definition=JSON.parse(fs.readFileSync(path.resolve(modelFile),'utf8'));
    const allowed=['name','endpoint','model','credential_env','data_policy'];
    if(!definition||Object.keys(definition).some(key=>!allowed.includes(key))||typeof definition.endpoint!=='string'||typeof definition.model!=='string'
      ||!definition.model.trim()||!['local-only','external_allowed'].includes(definition.data_policy))throw new Error('EVAL_MODEL_CONFIG_INVALID');
    const {encryptTenantSecret}=await import('../src/server/enterprise.js');
    const {nowIso,sha256}=await import('../src/server/id.js');
    let credential:null|string=null,keyVersion:null|number=null;
    if(definition.credential_env){if(typeof definition.credential_env!=='string'||!/^\w+$/u.test(definition.credential_env)||!process.env[definition.credential_env])throw new Error('EVAL_MODEL_CREDENTIAL_MISSING');
      const reference='evaluation:model';
      (await import('../src/server/secrets.js')).storeSecret('acme',reference,process.env[definition.credential_env]!);
      const encrypted=encryptTenantSecret('acme',reference);credential=encrypted.ciphertext;keyVersion=encrypted.keyVersion;}
    config.adapterNames.model='http';(await import('../src/server/adapters.js')).adapterRegistry.select('model','http');
    dbModule.getDb().prepare("UPDATE model_registry SET status='inactive' WHERE tenant_id='acme' AND kind='llm'").run();
    dbModule.getDb().prepare(`INSERT INTO model_registry(id,tenant_id,name,kind,endpoint,credential_ref,credential_key_version,capabilities_json,data_policy,health,status,content_sha256,updated_at)
      VALUES ('mdl_evaluation_selected','acme',?,'llm',?,?,?,?,?,'healthy','active',?,?)`).run(definition.name||definition.model,definition.endpoint,credential,keyVersion,JSON.stringify({model:definition.model}),definition.data_policy,sha256(JSON.stringify(definition)),nowIso());
  }
  const {goldenDataset}=await import('./dataset.js');
  const selected=value('--cases')?.split(',');
  if(selected&&(!selected.length||selected.some(id=>!goldenDataset.some(item=>item.id===id))||new Set(selected).size!==selected.length))throw new Error('EVAL_CASE_INVALID');
  const {runEvaluation}=await import('./run-evaluation.js');
  const report=await runEvaluation({cases:selected?goldenDataset.filter(item=>selected.includes(item.id)):undefined,
    onProgress:(done,total)=>{if(done%10===0||done===total)process.stderr.write(`Evaluation ${done}/${total}\n`);}});
  const output=JSON.stringify(report,null,2)+'\n';
  if(value('--output')){const destination=path.resolve(value('--output')!);fs.mkdirSync(path.dirname(destination),{recursive:true});fs.writeFileSync(destination,output);}
  process.stdout.write(output);if(!report.release_ready)process.exitCode=1;
}catch(error){process.stderr.write(`${error instanceof Error&&/^[A-Z_]+$/u.test(error.message)?error.message:'EVAL_RUN_FAILED'}\n`);process.exitCode=1;}
finally {
  closeDb?.();
  const resolved=fs.realpathSync(fixturePath);
  if(path.dirname(resolved)===temporaryParent&&path.basename(resolved).startsWith('paikp-evaluation-'))fs.rmSync(resolved,{recursive:true,force:true});
}

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { expect,it } from 'vitest';

it('uses a real HTTP transport in an isolated evaluation process without opening the supplied application database',async()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'paikp-eval-cli-test-'));
  const protectedDir=path.join(root,'existing-data');fs.mkdirSync(protectedDir);
  const sentinel=path.join(protectedDir,'paikp.sqlite');fs.writeFileSync(sentinel,'untouched application database marker');
  let requests=0,authorization='';
  const server=http.createServer(async(req,res)=>{
    requests++;authorization=req.headers.authorization||'';
    const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));
    const input=JSON.parse(Buffer.concat(chunks).toString()),context=JSON.parse(input.messages[1].content);
    const source=context.evidence[0],sentence=source.text.split(/(?<=\.)\s/u)[0];
    const result=context.claims?{claims:context.claims.map((claim:any)=>({claim_id:claim.id,verdict:'supported',
      checks:{entities:true,numbers_dates_units:true,conditions:true,negation:true,time:true,attribution:true},
      support:claim.evidence_ids.map((evidenceId:string)=>({evidence_id:evidenceId,quote:context.evidence.find((e:any)=>e.id===evidenceId).text})),conflicts:[]}))}
      :{sentences:[{text:sentence,evidenceIds:[source.id],quotes:[sentence]}]};
    res.writeHead(200,{'content-type':'application/json'});
    res.end(JSON.stringify({choices:[{message:{content:JSON.stringify(result)}}]}));
  });
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const origin=`http://127.0.0.1:${(server.address() as {port:number}).port}`;
  const definition=path.join(root,'model.json'),reportFile=path.join(root,'report.json');
  fs.writeFileSync(definition,JSON.stringify({name:'HTTP transport fixture',endpoint:origin,model:'fixture-model',credential_env:'PAIKP_EVAL_FIXTURE_TOKEN',data_policy:'local-only'}));
  try {
    const result=await new Promise<{code:number|null;stdout:string;stderr:string}>((resolve,reject)=>{
      const child=spawn(process.execPath,['--import','tsx','eval/cli.ts',`--model-config=${definition}`,'--cases=PRIV-01',`--output=${reportFile}`],{
        cwd:process.cwd(),windowsHide:true,env:{...process.env,PAIKP_DATA_DIR:protectedDir,PAIKP_PROVIDER_ORIGINS:origin,PAIKP_EVAL_FIXTURE_TOKEN:'synthetic-evaluation-secret',PAIKP_MODEL_ADAPTER:'builtin',PAIKP_OFFLINE:'true',PAIKP_CODEX_ENABLED:'false'},stdio:['ignore','pipe','pipe'],
      });
      let stdout='',stderr='';child.stdout.on('data',value=>{stdout+=value.toString();});child.stderr.on('data',value=>{stderr+=value.toString();});
      child.on('error',reject);child.on('exit',code=>resolve({code,stdout,stderr}));
    });
    expect(requests,result.stderr+result.stdout).toBe(3);expect(authorization).toBe('Bearer synthetic-evaluation-secret');
    expect(result.stderr).not.toContain('EVAL_RUN_FAILED');
    const report=JSON.parse(fs.readFileSync(reportFile,'utf8'));
    expect(report.runtime).toMatchObject({model_adapter:'http',vector_adapter:'builtin'});
    expect(report.runtime.models.find((model:any)=>model.kind==='llm')).toMatchObject({id:'mdl_evaluation_selected',model:'fixture-model'});
    expect(report.metrics.adapter_errors).toBe(0);expect(report.dataset).toMatchObject({evaluated_count:1,complete:false});
    expect(report.release_ready).toBe(false);expect(result.code).toBe(1);
    expect(result.stdout+result.stderr).not.toContain('synthetic-evaluation-secret');
    expect(fs.readFileSync(sentinel,'utf8')).toBe('untouched application database marker');
  }finally {
    await new Promise<void>(resolve=>server.close(()=>resolve()));
    expect(path.dirname(path.resolve(root))).toBe(path.resolve(os.tmpdir()));fs.rmSync(root,{recursive:true,force:true});
  }
});

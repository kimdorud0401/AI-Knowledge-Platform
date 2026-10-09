import {expect,it} from 'vitest';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

it('runs the real registration/fact path in a fresh offline DB and cannot approve a partial release',()=>{
  const parent=fs.realpathSync(os.tmpdir()),directory=fs.mkdtempSync(path.join(parent,'paikp-ontology-cli-test-'));
  try {
    const sentinel=path.join(directory,'sentinel.txt');fs.writeFileSync(sentinel,'must remain unchanged');
    const output=path.join(directory,'report.json');
    const child=spawnSync(process.execPath,['--import','tsx','eval/ontology-cli.ts','--phase=relations','--cases=positive-01,negative-01',`--output=${output}`],{
      encoding:'utf8',timeout:12000,maxBuffer:2_000_000,env:{...process.env,PAIKP_DATA_DIR:directory,PAIKP_MODEL_ADAPTER:'http',PAIKP_OFFLINE:'false',PAIKP_CODEX_ENABLED:'true'}});
    expect(child.error,child.stderr).toBeUndefined();expect(child.status,child.stderr).toBe(1);
    const report=JSON.parse(fs.readFileSync(output,'utf8'));
    expect(report.environment).toMatchObject({model:'builtin',offline:true,isolated:true});
    expect(report.relations).toMatchObject({approved:1,correct:1,precision:1,mandatoryFalseApprovals:0});
    expect(report.relations.cases.map((row:{passed:boolean})=>row.passed)).toEqual([true,true]);
    expect(report.release_ready).toBe(false);expect(report.pending).toContain('full_dataset');
    expect(fs.readFileSync(sentinel,'utf8')).toBe('must remain unchanged');
    expect(fs.readdirSync(directory).sort()).toEqual(['report.json','sentinel.txt']);
  }finally {
    const resolved=fs.realpathSync(directory);
    if(path.dirname(resolved)===parent&&path.basename(resolved).startsWith('paikp-ontology-cli-test-'))fs.rmSync(resolved,{recursive:true,force:true});
  }
},15000);

import { afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Backup and ACL tests must not inherit the files/tenants created by prior suites.
// Set the directory before importing config or opening a native SQLite connection.
const seedDir=process.env.PAIKP_TEST_SEED_DIR;
if(!seedDir) throw new Error('An isolated test seed directory is required.');
const parent=fs.realpathSync(os.tmpdir()),fileDir=fs.mkdtempSync(path.join(parent,'paikp-test-file-'));
fs.cpSync(seedDir,fileDir,{recursive:true});
process.env.PAIKP_DATA_DIR=fileDir;
const {closeDb}=await import('./db.js');

// Release native SQLite callbacks before Vitest disposes each worker context.
afterAll(() => {
  closeDb();
  const resolved=fs.realpathSync(fileDir);
  if(path.dirname(resolved)===parent && path.basename(resolved).startsWith('paikp-test-file-')) fs.rmSync(resolved,{recursive:true,force:true,maxRetries:3,retryDelay:50});
});

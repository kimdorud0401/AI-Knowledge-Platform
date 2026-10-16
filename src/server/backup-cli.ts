import {createBackup} from './backup.js';
import {DatabaseSync} from 'node:sqlite';
import {config} from './config.js';

let database: DatabaseSync | undefined;
try {
  // A maintenance process must never run application startup migrations or recover active jobs.
  database = new DatabaseSync(config.databasePath, {readOnly: true});
  const result = createBackup(config.defaultTenant, database);
  process.stdout.write(`${JSON.stringify(result)}\n`);
  if (!result.verified) process.exitCode = 1;
} catch {
  process.stderr.write('BACKUP_FAILED: inspect storage capacity, permissions and the backup manifest.\n');
  process.exitCode = 1;
} finally {database?.close();}

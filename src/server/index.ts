import { createApp } from './app.js';
import { config } from './config.js';
import { seedIfEmpty } from './seed.js';
import { recoverInterruptedWork } from './recovery.js';
import { recoverDocumentPackJobs } from './document-packs.js';
import { ensureProjectModel } from './project-model.js';
import { backfillAutomaticKnowledge } from './automatic-knowledge.js';

recoverInterruptedWork();
recoverDocumentPackJobs();
await seedIfEmpty();
backfillAutomaticKnowledge();
if (config.adapterNames.model === 'codex') ensureProjectModel(config.defaultTenant);

const app = createApp();
app.listen(config.port, () => {
  console.log(`PAIKP server listening on http://localhost:${config.port}`);
});

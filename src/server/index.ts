import { createApp } from './app.js';
import { config } from './config.js';
import { seedIfEmpty } from './seed.js';
import { recoverInterruptedWork } from './recovery.js';
import { recoverDocumentPackJobs } from './document-packs.js';
import { ensureProjectModel } from './project-model.js';
import { backfillAutomaticKnowledge } from './automatic-knowledge.js';
import { recoverTaskQueue } from './task-runtime.js';
import { recoverDelegations } from './agent-delegation.js';
import { recoverRemoteWorkflows } from './workflows.js';
import { recoverAutomaticRelationVerifications } from './ontology-auto-verification.js';

recoverInterruptedWork();
recoverDocumentPackJobs();
await seedIfEmpty();
backfillAutomaticKnowledge();
if (config.adapterNames.model === 'codex') ensureProjectModel(config.defaultTenant);
recoverTaskQueue();
recoverDelegations();
setInterval(recoverDelegations, 30000).unref();
recoverRemoteWorkflows();
setInterval(recoverRemoteWorkflows, 2000).unref();
recoverAutomaticRelationVerifications();
setInterval(recoverAutomaticRelationVerifications, 10000).unref();

const app = createApp();
app.listen(config.port, () => {
  console.log(`PAIKP server listening on http://localhost:${config.port}`);
});

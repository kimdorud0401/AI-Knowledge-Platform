import { seedIfEmpty } from '../src/server/seed.js';
import { backfillAutomaticKnowledge } from '../src/server/automatic-knowledge.js';
import { getDb } from '../src/server/db.js';

await seedIfEmpty();
backfillAutomaticKnowledge();
const counts = getDb().prepare(`SELECT
  (SELECT count(*) FROM documents WHERE status <> 'deleted') AS documents,
  (SELECT count(*) FROM document_packs) AS knowledge_packs,
  (SELECT count(*) FROM ontology_packs) AS ontology_packs`).get();
console.log(JSON.stringify(counts));

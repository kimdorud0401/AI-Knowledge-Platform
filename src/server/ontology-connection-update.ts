import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { config } from './config.js';
import { getDb, transaction, closeDb } from './db.js';
import { appendAudit } from './audit.js';
import { applyOntologyPackImport, assertOntologyState, type OntologyState } from './ontology.js';
import { DOCUMENT_METADATA_ONTOLOGY_STATE, WORLD_CLASSICS_ONTOLOGY_STATE, syncDocumentKnowledge, syncCollectionKnowledgePack } from './automatic-knowledge.js';
import { PHILOSOPHY_ONTOLOGY_STATE } from './philosophy-ontology.js';
import { WORLD_HISTORY_ONTOLOGY_STATE } from './world-history-ontology.js';
import { referenceCollectionId, referenceOntologyState, referencePacks } from '../shared/reference-packs.js';
import { definitionName, type Definition } from '../shared/ontology-graph.js';
import { reconcileDocumentOntologyRelations } from './ontology-relations.js';
import { invalidateSearchCache } from './search.js';

type Pack = { id: string; tenant_id: string; collection_id: string; name: string; version: string; state_json: string };
const owner = 'system:ontology-connection-update';

function additions(collectionId: string): OntologyState | undefined {
  if (collectionId === 'col_ancient_philosophy') return PHILOSOPHY_ONTOLOGY_STATE;
  if (collectionId === 'col_world_history') return WORLD_HISTORY_ONTOLOGY_STATE;
  if (collectionId === 'col_world_classics') return WORLD_CLASSICS_ONTOLOGY_STATE;
  if (collectionId === 'col_solaris112_oracle11g') return DOCUMENT_METADATA_ONTOLOGY_STATE;
  const reference = referencePacks.find(pack => referenceCollectionId(pack.key) === collectionId);
  if (reference) return referenceOntologyState(reference);
  const file = collectionId === 'col_semiconductor_processes' ? 'packs/semiconductor-8-processes/ontology-pack.json' : undefined;
  return file ? JSON.parse(fs.readFileSync(path.join(config.rootDir, file), 'utf8')).state : undefined;
}

function supplement(current: Definition[], desired: Definition[]): Definition[] {
  const values = new Map(current.map(item => [definitionName(item), item]));
  for (const item of desired) {
    const name = definitionName(item), previous = values.get(name);
    if (!previous) values.set(name, item);
    else if (typeof previous === 'object' && typeof item === 'object') {
      // Keep customized endpoints, aliases and constraints; fill only missing explanatory text.
      const enriched = { ...previous };
      for (const key of ['label', 'description', 'inverse_label']) if (!enriched[key] && item[key]) enriched[key] = item[key];
      values.set(name, enriched);
    }
  }
  return [...values.values()];
}

export function planOntologyConnectionUpdates(tenantId?: string) {
  const packs = getDb().prepare(`SELECT p.* FROM ontology_packs p JOIN tenants t ON t.id=p.tenant_id
    WHERE p.status='active' AND t.status='active' ${tenantId ? 'AND p.tenant_id=?' : ''} ORDER BY p.tenant_id,p.id`)
    .all(...(tenantId ? [tenantId] : [])) as Pack[];
  return packs.map(pack => {
    const current = JSON.parse(pack.state_json) as OntologyState, profile = additions(pack.collection_id);
    const desired = profile ? [DOCUMENT_METADATA_ONTOLOGY_STATE, profile] : [];
    const state = { ...current };
    for (const kind of ['classes', 'properties', 'relation_types', 'constraints'] as const) {
      state[kind] = supplement(current[kind], desired.flatMap(value => value[kind]));
    }
    assertOntologyState(state);
    return { pack, state, changed: JSON.stringify(state) !== JSON.stringify(current) };
  });
}

/** Explicit maintenance operation; normal startup never restores definitions a user removed. */
export function updateOntologyConnections(tenantId?: string) {
  const plans = planOntologyConnectionUpdates(tenantId), db = getDb();
  const results = [];
  for (const { pack, state, changed } of plans) {
    transaction(() => {
      const current = db.prepare('SELECT state_json,status,version FROM ontology_packs WHERE tenant_id=? AND id=?').get(pack.tenant_id, pack.id);
      if (!current || current.status !== 'active' || current.version !== pack.version || current.state_json !== pack.state_json) throw new Error('ONTOLOGY_CHANGED');
      if (changed) applyOntologyPackImport(pack.tenant_id, owner, pack.id, pack.collection_id, state, true);
    });
    const documents = db.prepare("SELECT id FROM documents WHERE tenant_id=? AND collection_id=? AND status IN ('published','approved','validated') ORDER BY id")
      .all(pack.tenant_id, pack.collection_id) as Array<{ id: string }>;
    let created = 0, updated = 0, retired = 0;
    for (const doc of documents) transaction(() => {
      syncDocumentKnowledge(pack.tenant_id, doc.id, false);
      const result = reconcileDocumentOntologyRelations({ tenantId: pack.tenant_id, documentId: doc.id, db, invalidateCache: false });
      created += result.relationsCreated; updated += result.relationsUpdated; retired += result.relationsDeprecated;
    });
    transaction(() => syncCollectionKnowledgePack(pack.tenant_id, pack.collection_id));
    const result = { package_id: pack.id, name: pack.name, definition_updated: changed, documents: documents.length,
      candidates_created: created, candidates_updated: updated, candidates_retired: retired };
    appendAudit({ tenantId: pack.tenant_id, principalId: owner, action: 'ontology.connections.updated', resourceType: 'ontology_pack',
      resourceId: pack.id, correlationId: pack.id, details: result });
    results.push(result);
  }
  invalidateSearchCache();
  return results;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  if (args.some(arg => arg !== '--apply' && arg !== '--dry-run')) throw new Error('Use --dry-run or --apply');
  try {
    console.log(JSON.stringify(args.includes('--apply') ? updateOntologyConnections() : planOntologyConnectionUpdates().map(({ pack, changed, state }) =>
      ({ package_id: pack.id, name: pack.name, version: pack.version, changed, relations_before: JSON.parse(pack.state_json).relation_types.length, relations_after: state.relation_types.length })), null, 2));
  } finally { closeDb(); }
}

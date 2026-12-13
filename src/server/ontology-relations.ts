import type { DatabaseSync } from 'node:sqlite';
import { relationEndpointTypes } from '../shared/ontology-graph.js';
import { getDb } from './db.js';
import { nowIso, sha256, stableId } from './id.js';
import {
  activeOntologyPackForCollection, assertOntologyEntity, assertOntologyRelation,
  getEffectiveOntology, ontologyTypeApplies, OntologyError, type OntologyItem,
} from './ontology.js';
import { normalizeOntologyPhrase as normalized, particle, phrasePattern } from './ontology-phrases.js';
import { invalidateSearchCache } from './search.js';
import {resolveRegisteredMention} from './entity-identities.js';
import { autoRelationRevision, recordAutoRelationCandidate, ONTOLOGY_AUTO_RELATION_EXTRACTOR_VERSION } from './ontology-auto-state.js';

export { ONTOLOGY_AUTO_RELATION_EXTRACTOR_VERSION } from './ontology-auto-state.js';
const MAX_SENTENCE_LENGTH = 1_600;
const MAX_RELATIONS_PER_DOCUMENT = 500;
const SECURITY_LABELS = ['public', 'internal', 'confidential', 'restricted'];

type JsonRecord = Record<string, unknown>;
type RelationCandidate = {
  fragmentId: string;
  evidenceId: string;
  sentence: string;
  relationType: string;
  relationLabel: string;
  sourceType: string;
  targetType: string;
  sourceName?: string;
  targetName?: string;
  confidence: number;
};

function record(value: unknown): JsonRecord | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as JsonRecord : undefined;
}

function nameOf(item: OntologyItem): string {
  if (typeof item === 'string') return item.trim();
  return String(item.name ?? item.id ?? item.relation_type ?? item.property ?? item.class ?? item.type ?? '').trim();
}

function itemTerms(item: OntologyItem): string[] {
  const name = nameOf(item);
  if (typeof item === 'string') return [name, name.replace(/([a-z0-9])([A-Z])/gu, '$1 $2').replaceAll('_', ' ')];
  const direct = [name, name.replace(/([a-z0-9])([A-Z])/gu, '$1 $2').replaceAll('_', ' '), item.label, item.title]
    .filter((value): value is string => typeof value === 'string' && value.trim().length > 0);
  const lists = [item.aliases, item.synonyms, item.search_terms, item.searchTerms]
    .flatMap((value) => Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : []);
  return [...new Set([...direct, ...lists].map((value) => value.trim()).filter(Boolean))];
}

type SurfaceMatch = { index: number; end: number; length: number };

function termMatches(text: string, terms: string[]): SurfaceMatch[] {
  const matches: SurfaceMatch[] = [];
  for (const term of terms) {
    const pattern = phrasePattern(term);
    if (!pattern) continue;
    const globalPattern = new RegExp(pattern.source, `${pattern.flags}g`);
    for (const match of text.matchAll(globalPattern)) {
      matches.push({ index: match.index, end: match.index + match[0].length, length: match[0].length });
    }
  }
  return matches;
}

type ClassMatch = { type: string; match: SurfaceMatch; item: OntologyItem };

function nearestClass(candidates: ClassMatch[], side: 'before' | 'after'): ClassMatch | undefined {
  // Resolve by the edge facing the predicate. Length only breaks ties at that edge.
  candidates.sort((a, b) => (side === 'before' ? b.match.end - a.match.end : a.match.index - b.match.index)
    || b.match.length - a.match.length);
  const best = candidates[0];
  if (!best || candidates.some(other => other.type !== best.type
    && other.match.index === best.match.index && other.match.end === best.match.end)) return undefined;
  return best;
}

/** A topic/subject marker can follow either the class itself or a name such as 서버 A는. */
function subjectEnd(sentence: string, match: SurfaceMatch, limit: number): number | undefined {
  if (/[은는이가]$/u.test(sentence.slice(match.index, match.end))) return match.end;
  const suffix = /^\s+[\p{L}\p{N}._/-]+[은는이가](?=\s|$)/u.exec(sentence.slice(match.end, limit));
  return suffix ? match.end + suffix[0].length : undefined;
}

const trailingParticle = new RegExp(`${particle}$`, 'u');
const qualifierBoundaries = new Set([
  '그러나', '하지만', '그런데', '그리고', '또한', '또는', '혹은', '그래서', '따라서', '그러므로', '만약', '비록',
  'although', 'though', 'whereas', 'whether', 'because', 'since', 'nor', 'yet', 'however', 'therefore',
  'a', 'an', 'the', 'if', 'unless', 'and', 'or', 'but', 'when', 'while', 'that', 'never', 'not', 'cannot', 'no', 'without',
  'say', 'says', 'said', 'claim', 'claims', 'claimed', 'does', 'do', 'did', 'is', 'was', 'may', 'might', 'could', 'would',
  'should', 'previously', 'formerly', 'according', 'to', 'in', 'on', 'for', 'of', 'by', 'with', 'from',
]);

/** Keep qualifiers adjacent to the class term. Punctuation closes the phrase, not the evidence. */
function mentionName(sentence: string, { match, item }: ClassMatch, start: number, end: number): string | undefined {
  const terms = itemTerms(item).map(normalized);
  const word = sentence.slice(match.index, match.end);
  const stem = terms.includes(normalized(word)) ? word : word.replace(trailingParticle, '');
  const before = /([\p{L}\p{N}._/-]+)\s+$/u.exec(sentence.slice(start, match.index))?.[1];
  const after = stem === word && /^\s+([\p{L}\p{N}_/-]+(?:\.[\p{L}\p{N}_/-]+)*)/u.exec(sentence.slice(match.end, end))?.[1];
  const prefix = before && !qualifierBoundaries.has(before.toLowerCase()) ? before : '';
  // Short uppercase suffixes (Server A, Storage BY) are identifiers even when they resemble function words.
  const suffix = after && (/^[A-Z]{1,2}$/u.test(after) || !qualifierBoundaries.has(after.toLowerCase()))
    ? after.replace(trailingParticle, '') : '';
  const name = [prefix, stem, suffix].filter(Boolean).join(' ');
  return terms.includes(normalized(name)) ? undefined : name;
}

function sentencesFrom(content: string): string[] {
  const prose = content.replace(/```[\s\S]*?```/gu, ' ').split(/\r?\n/u)
    .filter(line => !/^\s*#{1,6}\s/u.test(line)).join('\n');
  return prose.split(/(?<=[.!?。！？])\s+|[\r\n]+/gu)
    .map((sentence) => sentence.replace(/^\s*(?:[-*+]\s+|\d+[.)]\s+)/u, '').trim())
    .filter((sentence) => sentence.length >= 8 && sentence.length <= MAX_SENTENCE_LENGTH);
}

/** Identify candidate endpoints before any document or entity identity resolution. */
export function extractOntologyRelations(input: {
  fragmentId: string;
  content: string;
  sentences: string[];
  ontology: JsonRecord & { classes: OntologyItem[]; relation_types: OntologyItem[] };
}): Omit<RelationCandidate, 'evidenceId'>[] {
  const classDefinitions = input.ontology.classes.map((item) => ({ item, name: nameOf(item), terms: itemTerms(item) }))
    .filter((definition) => definition.name && definition.terms.length > 0);
  const relationDefinitions = input.ontology.relation_types.flatMap((item) => {
    const rule = record(item);
    const name = nameOf(item).toLocaleUpperCase();
    if (!name || !rule || rule.auto_extract === false) return [];
    const {sources: domain, targets: range} = relationEndpointTypes(rule);
    if (!domain.length || !range.length) return [];
    const sources = classDefinitions.filter(def => ontologyTypeApplies(domain, def.name, input.ontology.classes));
    const targets = classDefinitions.filter(def => ontologyTypeApplies(range, def.name, input.ontology.classes));
    // An endpoint synonym alone must not act as the predicate (for example, "조치 방법").
    const endpointTerms = new Set([...sources, ...targets].flatMap(def => def.terms.map(normalized)));
    const predicateTerms = itemTerms(item).filter(term => !endpointTerms.has(normalized(term)));
    const universal = domain.includes('Entity') || range.includes('Entity');
    return [{ name, rule, sources, targets, predicateTerms, universal }];
  });
  const candidates = new Map<string, Omit<RelationCandidate, 'evidenceId'>>();

  const fragmentText = normalized(input.content);
  for (const sentence of input.sentences.filter(text => fragmentText.includes(normalized(text)))) {
    const local: Array<{key: string; span: string; universal: boolean; value: Omit<RelationCandidate, 'evidenceId'>}> = [];
    for (const relation of relationDefinitions) {
      const { rule, sources, targets, predicateTerms } = relation;
      for (const predicateMatch of termMatches(sentence, predicateTerms)) {
        const matches = (definitions: typeof classDefinitions) => definitions.flatMap(definition =>
          termMatches(sentence, definition.terms).map(match => ({ type: definition.name, item: definition.item, match })));
        const inClause = (start: number, end: number) => !/[,;，；]/u.test(sentence.slice(start, end));
        const before = matches(sources).filter(({ match }) => match.end <= predicateMatch.index && inClause(match.end, predicateMatch.index));
        const objects = matches(targets);
        let source = nearestClass(before, 'before');
        let target = nearestClass(objects.filter(({ match }) =>
          match.index >= predicateMatch.end && inClause(predicateMatch.end, match.index)), 'after');
        let sourceEnd = predicateMatch.index, targetStart = predicateMatch.end, targetEnd = sentence.length;
        if (!target) {
          // For Korean SOV, find the object by the verb and the marked subject to its left.
          // Distinct domain and range can already identify a subject without a marker.
          const object = nearestClass(objects.filter(candidate => candidate.match.end <= predicateMatch.index), 'before');
          if (!object) continue;
          if (!source || source.match.end > object.match.index) {
            if (!/\p{Script=Hangul}/u.test(sentence.slice(predicateMatch.index, predicateMatch.end))) continue;
            source = nearestClass(before.filter(candidate => candidate.match.end <= object.match.index
              && subjectEnd(sentence, candidate.match, object.match.index) !== undefined), 'before');
          }
          if (!source) continue;
          target = object;
          sourceEnd = targetStart = subjectEnd(sentence, source.match, target.match.index) ?? target.match.index;
          targetEnd = predicateMatch.index;
        }
        if (!source) continue;
        const sourceName = mentionName(sentence, source, 0, sourceEnd);
        const targetName = mentionName(sentence, target, targetStart, targetEnd);
        // A generic class cannot depend on itself. Distinct mentions of the same class remain reviewable.
        if(source.type===target.type && normalized(sourceName||source.type)===normalized(targetName||target.type)) continue;

        const relationLabel = String(rule.label ?? rule.title ?? relation.name).trim();
        // Conditions, negations, attribution and questions are part of the evidence.
        const evidenceSentence = sentence;
        const key = `${relation.name}\u0000${source.type}\u0000${target.type}\u0000${evidenceSentence}`;
        local.push({key, span: [predicateMatch.index,predicateMatch.end,source.match.index,source.match.end,target.match.index,target.match.end].join(':'),
          universal: relation.universal, value: {
          fragmentId: input.fragmentId, sentence: evidenceSentence, relationType: relation.name, relationLabel,
          sourceType: source.type, targetType: target.type, sourceName,targetName,confidence: 0,
        }});
      }
    }
    // Concrete endpoint definitions override universal fallbacks only at identical source/predicate/target spans.
    const concrete = new Set(local.filter(candidate => !candidate.universal).map(candidate => candidate.span));
    for (const candidate of local) {
      if (candidate.universal && concrete.has(candidate.span)) continue;
      candidates.set(candidate.key, candidate.value);
      if (candidates.size > MAX_RELATIONS_PER_DOCUMENT) return [...candidates.values()];
    }
  }
  return [...candidates.values()];
}

function maxSecurityLabel(labels: string[]): string {
  return labels.reduce((highest, current) => SECURITY_LABELS.indexOf(current) > SECURITY_LABELS.indexOf(highest) ? current : highest, 'public');
}

// A Document endpoint must retain the real document ID and its read permissions.
// A bare class name, a partial title or an ambiguous title cannot establish identity.
function resolveDocumentEndpoint(db: DatabaseSync, tenantId: string, collectionId: string, projectId: string | null, title?: string) {
  if (!title) return undefined;
  const matches = db.prepare(`SELECT id, security_label FROM documents
    WHERE tenant_id=? AND collection_id=? AND project_id IS ? AND title=?
      AND status IN ('approved','published','validated') LIMIT 2`)
    .all(tenantId, collectionId, projectId, title) as {id: string; security_label: string}[];
  if (matches.length !== 1) return undefined;
  const match = matches[0];
  const id = stableId('ent', `${tenantId}:Document:${match.id}`);
  const entity = db.prepare(`SELECT security_label FROM entities
    WHERE tenant_id=? AND id=? AND type='Document' AND external_id=? AND name=?
      AND status IN ('approved','published','validated')`)
    .get(tenantId, id, match.id, title) as {security_label: string} | undefined;
  return entity && { id, securityLabel: maxSecurityLabel([match.security_label, entity.security_label]) };
}

function upsertConceptEntity(input: {
  db: DatabaseSync;
  tenantId: string;
  collectionId: string;
  projectId: string | null;
  type: string;
  definition: OntologyItem;
  evidenceId: string;
  securityLabel: string;
  packageId?: string;
  timestamp: string;
  mentionName?:string;
  documentId?:string;
}): { id: string; securityLabel: string } {
  const definition = record(input.definition) || {};
  const name = input.mentionName || String(definition.label ?? definition.title ?? input.type).trim();
  const aliases = input.mentionName ? [] : itemTerms(input.definition).filter((term) => term !== name);
  const externalId = input.mentionName
    ? `ontology-auto-mention:${input.collectionId}:${input.projectId || 'tenant'}:${input.documentId}:${input.type}:${sha256(normalized(name))}`
    : `ontology-auto:${input.collectionId}:${input.projectId || 'tenant'}:${input.type}`;
  const entityId = stableId('ent', `${input.tenantId}:${externalId}`);
  assertOntologyEntity(input.tenantId, { type: input.type, name, aliases }, input.packageId);
  const current = input.db.prepare('SELECT aliases_json, security_label FROM entities WHERE tenant_id = ? AND id = ?')
    .get(input.tenantId, entityId) as { aliases_json: string; security_label: string } | undefined;
  let priorAliases: string[] = [];
  try { priorAliases = current ? JSON.parse(current.aliases_json) as string[] : []; } catch { priorAliases = []; }
  const mergedAliases = [...new Set([...priorAliases, ...aliases])];
  const securityLabel = maxSecurityLabel([input.securityLabel, current?.security_label || 'public']);
  input.db.prepare(`INSERT INTO entities
    (id, tenant_id, type, name, aliases_json, external_id, status, summary, project_id, security_label, evidence_id, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, 'published', ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET name = excluded.name, aliases_json = excluded.aliases_json,
      external_id = excluded.external_id, status = 'published', summary = excluded.summary,
      security_label = excluded.security_label, evidence_id = COALESCE(entities.evidence_id, excluded.evidence_id),
      updated_at = excluded.updated_at
      WHERE entities.name<>excluded.name OR entities.aliases_json<>excluded.aliases_json OR entities.status<>'published'
        OR entities.summary<>excluded.summary OR entities.security_label<>excluded.security_label OR entities.evidence_id IS NULL`)
    .run(entityId, input.tenantId, input.type, name, JSON.stringify(mergedAliases), externalId,
      input.mentionName ? '원문에서 발견한 이름입니다. 실제 대상의 동일성은 아직 확인되지 않았습니다.' : String(definition.description || `Ontology concept ${input.type}.`), input.projectId,
      securityLabel, input.evidenceId, input.timestamp, input.timestamp);
  for (const alias of new Set([name, ...mergedAliases])) {
    input.db.prepare('INSERT OR IGNORE INTO entity_aliases (tenant_id, entity_id, alias, normalized_alias) VALUES (?, ?, ?, ?)')
      .run(input.tenantId, entityId, alias, alias.normalize('NFKC').toLocaleLowerCase().replace(/\s+/gu, ''));
  }
  const registered=input.mentionName?resolveRegisteredMention(input.tenantId,entityId):undefined;
  return registered ? {id:registered.id,securityLabel:maxSecurityLabel([securityLabel,registered.security_label])} : { id: entityId, securityLabel };
}

/**
 * Rebuilds evidence-backed graph relationships for one document from its current fragments.
 * Only an explicit ontology predicate and exactly one declared domain/range pair can produce
 * an edge; no model-generated or co-occurrence-only relationships are accepted.
 */
export function reconcileDocumentOntologyRelations(input: {
  tenantId: string;
  documentId: string;
  extractorVersion?: string;
  db?: DatabaseSync;
  invalidateCache?: boolean;
}): { documentId: string; relationsCreated: number; relationsUpdated: number; relationsDeprecated: number } {
  const db = input.db || getDb();
  const document = db.prepare(`SELECT id, title, collection_id, project_id, security_label, current_version
    FROM documents WHERE tenant_id = ? AND id = ? AND status <> 'deleted'`).get(input.tenantId, input.documentId) as {
      id: string; title: string; collection_id: string; project_id: string | null; security_label: string; current_version: number;
    } | undefined;
  if (!document) return { documentId: input.documentId, relationsCreated: 0, relationsUpdated: 0, relationsDeprecated: 0 };

  const packageId = activeOntologyPackForCollection(input.tenantId, document.collection_id);
  const ontology = getEffectiveOntology(input.tenantId, packageId);
  const sourceVersion = db.prepare('SELECT id,normalized_content FROM document_versions WHERE tenant_id=? AND document_id=? AND version=?')
    .get(input.tenantId,input.documentId,document.current_version) as {id:string;normalized_content:string};
  // A caller's reprocessing label cannot downgrade the actual extraction algorithm.
  const version = ONTOLOGY_AUTO_RELATION_EXTRACTOR_VERSION;
  const sentences = sentencesFrom(sourceVersion.normalized_content);
  const fragments = db.prepare(`SELECT f.id, f.heading, f.content, f.security_label
    FROM fragments f
    JOIN document_versions dv ON dv.id = f.version_id AND dv.tenant_id = f.tenant_id
    WHERE f.tenant_id = ? AND f.document_id = ? AND dv.version = ?
    ORDER BY f.ordinal`)
    .all(input.tenantId, input.documentId, document.current_version) as Array<{
      id: string; heading: string; content: string; security_label: string;
    }>;
  const classDefinitions = new Map(ontology.classes.map((item) => [nameOf(item), item]));
  const fragmentsById = new Map(fragments.map((fragment) => [fragment.id, fragment]));
  const candidates: RelationCandidate[] = [];
  for (const fragment of fragments) {
    for (const candidate of extractOntologyRelations({ fragmentId: fragment.id, content: fragment.content, sentences, ontology })) {
      const evidenceId = stableId('evd', `${input.tenantId}:ontology-auto:${fragment.id}:${candidate.relationType}:${sha256(candidate.sentence)}`);
      candidates.push({ ...candidate, evidenceId });
      if (candidates.length > MAX_RELATIONS_PER_DOCUMENT) break;
    }
    if (candidates.length > MAX_RELATIONS_PER_DOCUMENT) break;
  }

  if (candidates.length > MAX_RELATIONS_PER_DOCUMENT) {
    throw new OntologyError(422, 'ONTOLOGY_RELATION_LIMIT', 'Relation extraction exceeds 500 candidates; split the document before reprocessing. Existing relations were preserved.');
  }

  // Legacy rows did not record a candidate baseline. Preserve documented human edits
  // instead of reconstructing them as machine-generated facts during migration.
  db.prepare(`UPDATE relations SET extractor_version='manual@1.2' WHERE tenant_id=? AND extractor_version LIKE 'ontology-auto@%'
    AND evidence_id IN (SELECT id FROM evidence WHERE tenant_id=? AND document_id=?)
    AND NOT EXISTS(SELECT 1 FROM ontology_relation_candidates c WHERE c.tenant_id=relations.tenant_id AND c.relation_id=relations.id)
    AND EXISTS(SELECT 1 FROM audit_log a WHERE a.tenant_id=relations.tenant_id AND a.resource_id=relations.id AND a.action='relation.edit')`)
    .run(input.tenantId,input.tenantId,input.documentId);

  const timestamp = nowIso();
  // Retain edits made after an older extractor's baseline rather than migrating them as automatic facts.
  const priorRows=db.prepare(`SELECT r.*,c.baseline_revision,c.task_id FROM relations r
    JOIN ontology_relation_candidates c ON c.tenant_id=r.tenant_id AND c.relation_id=r.id
    WHERE c.tenant_id=? AND c.document_id=? AND c.extractor_version<>? AND c.state<>'retired'`)
    .all(input.tenantId,input.documentId,version) as JsonRecord[];
  for(const prior of priorRows) {
    const {baseline_revision,task_id,...relation}=prior;
    const revision=autoRelationRevision(relation);
    const applied=task_id ? db.prepare('SELECT applied_revision FROM knowledge_changes WHERE tenant_id=? AND task_id=?')
      .get(input.tenantId,String(task_id)) as JsonRecord|undefined : undefined;
    if(baseline_revision!==revision && applied?.applied_revision!==revision) {
      db.prepare("UPDATE relations SET extractor_version='manual@1.2' WHERE tenant_id=? AND id=?").run(input.tenantId,String(relation.id));
      db.prepare("UPDATE ontology_relation_candidates SET state='retired',reasons_json='[\"TARGET_CHANGED\"]',updated_at=? WHERE tenant_id=? AND relation_id=?")
        .run(timestamp,input.tenantId,String(relation.id));
    }
  }
  const expectedRelationIds = new Set<string>();
  let relationsCreated = 0;
  let relationsUpdated = 0;
  for (const candidate of candidates) {
    const evidence = fragmentsById.get(candidate.fragmentId);
    if (!evidence) continue;
    const classSource = classDefinitions.get(candidate.sourceType);
    const classTarget = classDefinitions.get(candidate.targetType);
    if (!classSource || !classTarget) continue;
    const sourceDocument = candidate.sourceType === 'Document'
      ? resolveDocumentEndpoint(db, input.tenantId, document.collection_id, document.project_id, candidate.sourceName) : undefined;
    const targetDocument = candidate.targetType === 'Document'
      ? resolveDocumentEndpoint(db, input.tenantId, document.collection_id, document.project_id, candidate.targetName) : undefined;
    if ((candidate.sourceType === 'Document' && !sourceDocument)
      || (candidate.targetType === 'Document' && !targetDocument)) continue;

    db.prepare(`INSERT OR IGNORE INTO evidence
      (id, tenant_id, document_id, fragment_id, quote, location, confidence, source_authority, security_label, created_at)
      SELECT ?, ?, ?, ?, ?, f.location || ' · 자동 관계 근거', ?, 'ontology-auto', ?, ?
      FROM fragments f WHERE f.tenant_id = ? AND f.id = ?`)
      .run(candidate.evidenceId, input.tenantId, input.documentId, candidate.fragmentId,
        candidate.sentence, candidate.confidence, evidence.security_label, timestamp, input.tenantId, candidate.fragmentId);

    const source = sourceDocument ?? upsertConceptEntity({ db, tenantId: input.tenantId, collectionId: document.collection_id,
      projectId: document.project_id, type: candidate.sourceType, definition: classSource, evidenceId: candidate.evidenceId,
      securityLabel: evidence.security_label, packageId, timestamp,mentionName:candidate.sourceName,documentId:input.documentId });
    const target = targetDocument ?? upsertConceptEntity({ db, tenantId: input.tenantId, collectionId: document.collection_id,
      projectId: document.project_id, type: candidate.targetType, definition: classTarget, evidenceId: candidate.evidenceId,
      securityLabel: evidence.security_label, packageId, timestamp,mentionName:candidate.targetName,documentId:input.documentId });
    assertOntologyRelation(input.tenantId, { source_id: source.id, target_id: target.id,
      type: candidate.relationType, evidence_id: candidate.evidenceId }, packageId);
    const relationId = stableId('rel', `${input.tenantId}:ontology-auto:${input.documentId}:${candidate.evidenceId}:${candidate.relationType}:${source.id}:${target.id}`);
    expectedRelationIds.add(relationId);
    const existing = db.prepare('SELECT * FROM relations WHERE tenant_id=? AND id=?').get(input.tenantId, relationId) as JsonRecord | undefined;
    const priorCandidate = db.prepare('SELECT * FROM ontology_relation_candidates WHERE tenant_id=? AND relation_id=?')
      .get(input.tenantId,relationId) as JsonRecord | undefined;
    if (existing?.verification_json && priorCandidate?.state === 'retired'
      && priorCandidate.baseline_revision === autoRelationRevision(existing)) {
      db.prepare("UPDATE ontology_relation_candidates SET state='pending',checked_at=NULL,updated_at=? WHERE tenant_id=? AND relation_id=?")
        .run(timestamp,input.tenantId,relationId);
    }
    // Verified facts and subsequent user edits are owned by the change service, never by extraction.
    if(existing?.verification_json && priorCandidate?.baseline_revision===autoRelationRevision(existing)) {
      db.prepare('UPDATE ontology_relation_candidates SET extractor_version=? WHERE tenant_id=? AND relation_id=?')
        .run(version,input.tenantId,relationId);
    }
    if (existing && (existing.verification_json || !priorCandidate && !String(existing.extractor_version || '').startsWith('ontology-auto@')
      || priorCandidate && priorCandidate.baseline_revision !== autoRelationRevision(existing))) continue;
    const securityLabel = maxSecurityLabel([
      document.security_label, evidence.security_label, source.securityLabel, target.securityLabel,
      String(existing?.security_label || 'public'),
    ]);
    const validFrom = String(existing?.valid_from || timestamp);
    const observedAt = String(existing?.observed_at || timestamp);
    const desired = {
      source_id: source.id, target_id: target.id, type: candidate.relationType, label: candidate.relationLabel,
      confidence: candidate.confidence, status: 'draft', valid_from: validFrom, valid_to: null,
      observed_at: observedAt, superseded: 0, superseded_at: null, superseded_by: null,
      extractor_version: version, evidence_id: candidate.evidenceId, security_label: securityLabel,
    };
    const changed = Boolean(existing && Object.entries(desired).some(([key, value]) => {
      const current = existing[key];
      if (key === 'confidence') return Number(current) !== Number(value);
      if (key === 'superseded') return Number(current) !== Number(value);
      return current !== value;
    }));
    if (existing && changed) {
      db.prepare(`UPDATE relations SET source_id = ?, target_id = ?, type = ?, label = ?, confidence = ?, status = ?,
        valid_from = ?, valid_to = ?, observed_at = ?, superseded = ?, superseded_at = ?, superseded_by = ?,
        extractor_version = ?, evidence_id = ?, security_label = ? WHERE tenant_id = ? AND id = ?`)
        .run(desired.source_id, desired.target_id, desired.type, desired.label, desired.confidence, desired.status,
          desired.valid_from, desired.valid_to, desired.observed_at, desired.superseded, desired.superseded_at,
          desired.superseded_by, desired.extractor_version, desired.evidence_id, desired.security_label,
          input.tenantId, relationId);
      relationsUpdated += 1;
    } else if (!existing) db.prepare(`INSERT INTO relations
      (id, tenant_id, source_id, target_id, type, label, confidence, status, valid_from, valid_to, observed_at,
       superseded, superseded_at, superseded_by, extractor_version, evidence_id, security_label, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(relationId, input.tenantId, desired.source_id, desired.target_id, desired.type, desired.label,
        desired.confidence, desired.status, desired.valid_from, desired.valid_to, desired.observed_at,
        desired.superseded, desired.superseded_at, desired.superseded_by, desired.extractor_version,
        desired.evidence_id, desired.security_label, timestamp);
    if (!existing) relationsCreated += 1;
    recordAutoRelationCandidate(db, {tenantId:input.tenantId,documentId:input.documentId,versionId:sourceVersion.id,
      extractorVersion:version,ontologyRevision:sha256(JSON.stringify(ontology)),sentence:candidate.sentence,
      relation:db.prepare('SELECT * FROM relations WHERE tenant_id=? AND id=?').get(input.tenantId,relationId)!});
  }

  const existingRelations = db.prepare(`SELECT r.id, r.evidence_id FROM relations r
    JOIN evidence e ON e.id = r.evidence_id AND e.tenant_id = r.tenant_id
    WHERE r.tenant_id = ? AND e.document_id = ? AND (r.extractor_version LIKE 'ontology-auto@%'
      OR EXISTS(SELECT 1 FROM ontology_relation_candidates c WHERE c.tenant_id=r.tenant_id AND c.relation_id=r.id AND c.state<>'retired')) AND r.status <> 'deprecated'`)
    .all(input.tenantId, input.documentId) as Array<{ id: string; evidence_id: string | null }>;
  const staleRows = existingRelations.filter((row) => !expectedRelationIds.has(row.id));
  const staleIds = staleRows.map((row) => row.id);
  if (staleIds.length) {
    db.prepare(`UPDATE relations SET status = 'deprecated', valid_to = ?, superseded = 1, superseded_at = ?
      WHERE tenant_id = ? AND id IN (${staleIds.map(() => '?').join(',')})`)
      .run(timestamp, timestamp, input.tenantId, ...staleIds);
    for (const relationId of staleIds) {
      const row = db.prepare('SELECT * FROM relations WHERE tenant_id=? AND id=?').get(input.tenantId,relationId)!;
      db.prepare("UPDATE ontology_relation_candidates SET state='retired',baseline_revision=?,updated_at=? WHERE tenant_id=? AND relation_id=?")
        .run(autoRelationRevision(row),timestamp,input.tenantId,relationId);
    }
  }

  const previousEvidence=db.prepare(`SELECT e.id FROM evidence e JOIN fragments f ON f.tenant_id=e.tenant_id AND f.id=e.fragment_id
    WHERE e.tenant_id=? AND e.document_id=? AND f.version_id<>?`).all(input.tenantId,input.documentId,sourceVersion.id) as Array<{id:string}>;
  refreshAutoEntityEvidence(db, input.tenantId, [...staleRows.map((row) => row.evidence_id || ''),...previousEvidence.map(row=>row.id)], timestamp);
  if (input.invalidateCache !== false && (relationsCreated || relationsUpdated || staleIds.length)) invalidateSearchCache();
  return { documentId: input.documentId, relationsCreated, relationsUpdated, relationsDeprecated: staleIds.length };
}

/** Keep concept nodes anchored to live evidence; remove orphaned auto-created nodes. */
export function refreshAutoEntityEvidence(
  db: DatabaseSync,
  tenantId: string,
  affectedEvidenceIds: string[],
  timestamp = nowIso(),
): number {
  let changed = 0;
  const ids = [...new Set(affectedEvidenceIds)].filter(Boolean);
  for (let offset = 0; offset < ids.length; offset += 300) {
    const batch = ids.slice(offset, offset + 300);
    const entities = db.prepare(`SELECT id FROM entities WHERE tenant_id = ? AND (external_id LIKE 'ontology-auto:%' OR external_id LIKE 'ontology-auto-mention:%')
      AND evidence_id IN (${batch.map(() => '?').join(',')})`).all(tenantId, ...batch) as Array<{ id: string }>;
    for (const entity of entities) {
      const bound=db.prepare(`SELECT 1 FROM entity_mention_bindings b JOIN documents d ON d.tenant_id=b.tenant_id AND d.id=b.document_id
        JOIN document_versions v ON v.tenant_id=d.tenant_id AND v.document_id=d.id AND v.version=d.current_version
        WHERE b.tenant_id=? AND b.mention_id=? AND b.version_id=v.id AND d.status<>'deleted'`).get(tenantId,entity.id);
      if(bound)continue;
      const fallback = db.prepare(`SELECT e.id AS evidence_id, e.security_label FROM relations r
        JOIN evidence e ON e.id = r.evidence_id AND e.tenant_id = r.tenant_id
        JOIN fragments f ON f.id=e.fragment_id AND f.tenant_id=e.tenant_id
        JOIN document_versions v ON v.id=f.version_id AND v.tenant_id=f.tenant_id
        JOIN documents d ON d.id = e.document_id AND d.tenant_id = e.tenant_id
        WHERE r.tenant_id = ? AND (r.source_id = ? OR r.target_id = ?)
          AND r.status IN ('draft', 'approved', 'published', 'validated') AND d.status <> 'deleted' AND d.current_version=v.version
        ORDER BY r.confidence DESC, r.created_at DESC LIMIT 1`)
        .get(tenantId, entity.id, entity.id) as { evidence_id: string; security_label: string } | undefined;
      if (fallback) {
        changed += Number(db.prepare(`UPDATE entities SET evidence_id = ?, security_label = ?, status = 'published', updated_at = ?
          WHERE tenant_id = ? AND id = ? AND (evidence_id IS NULL OR evidence_id IN (${batch.map(() => '?').join(',')}))`)
          .run(fallback.evidence_id, fallback.security_label, timestamp, tenantId, entity.id, ...batch).changes);
      } else {
        changed += Number(db.prepare(`UPDATE entities SET evidence_id = NULL, status = 'deleted', updated_at = ?
          WHERE tenant_id = ? AND id = ? AND (evidence_id IS NULL OR evidence_id IN (${batch.map(() => '?').join(',')}))`)
          .run(timestamp, tenantId, entity.id, ...batch).changes);
      }
    }
  }
  return changed;
}

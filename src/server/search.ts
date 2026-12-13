import { performance } from 'node:perf_hooks';
import { getDb, prepareRead } from './db.js';
import { packageAccessRevision } from './package-access.js';
import { AuthorizationService } from './authz.js';
import { buildVector, cosine, ftsQuery, morphAnalyzer, ngramAnalyzer, normalizeText } from './analyzers.js';
import { normalizeOntologyPhrase, particle } from './ontology-phrases.js';
import { id, nowIso, sha256 } from './id.js';
import { activeOntologyPackForCollection, expandOntologyClasses, expandQueryWithOntology, ensureOntologyBaseline, getEffectiveOntology } from './ontology.js';
import { documentVisible, evidenceVisible, entityVisible, materializedPageVisible, relationVisible } from './knowledge-visibility.js';
import { structuredVisibilityRevision, prefetchRelationVisibility, endpointsAlreadyReadable } from './structured-knowledge.js';
import { verifiedSourceVisibilityRevision } from './source-lineage.js';
import { KnowledgeSelectionError } from './knowledge-selection.js';
import { searchEvaluationMode } from './search-evaluation.js';
import {resolveRegisteredMentions} from './entity-identities.js';
import {withKnowledgeSnapshot} from './knowledge-read.js';
import type { AnswerResponse, EffectiveScope, EvidenceRef, QueryPlan, SearchResponse, SearchResult, StageTiming } from '../shared/types.js';

interface SearchOptions {
  vectorIds?: string[];
  limit?: number;
  type?: string;
  collectionId?: string;
  documentIds?: string[];
  ontologyPackageId?: string;
  wikiCategoryId?: string;
  projectId?: string;
  securityLabel?: string;
  language?: string;
  entityClass?: string;
  cursor?: string;
  retrievalKey?: string;
  offset?: number;
  locale?: string;
  noCache?: boolean;
  diagnostics?: boolean;
}

interface FragmentRow {
  id: string;
  tenant_id: string;
  document_id: string;
  collection_id: string;
  project_id: string | null;
  heading: string;
  content: string;
  location: string;
  language: string;
  security_label: string;
  vector_json: string;
  created_at: string;
  title: string;
  document_status: string;
  document_updated_at: string;
  evidence_id: string;
  evidence_quote: string;
  evidence_confidence: number;
}

interface RankedCandidate {
  row: FragmentRow;
  ranks: Map<string, number>;
  score: number;
}

type RankedRoute = 'keyword' | 'ngram' | 'vector' | 'graph';

interface DiagnosticMetadata {
  type: SearchResult['type'];
  collectionId?: string;
  ontologyPackageId?: string;
  projectId?: string;
  securityLabel?: string;
  language?: string;
}

function metadataFilterHits(
  filters: QueryPlan['filters'],
  metadata: DiagnosticMetadata,
): Record<string, boolean> {
  return Object.fromEntries(Object.entries(filters).map(([name, expected]) => {
    const values = Array.isArray(expected) ? expected : [expected];
    if (name === 'type') {
      const matched = values.some((value) => value === metadata.type
        || (value === 'entity' && ['entity', 'person', 'project', 'process'].includes(metadata.type)));
      return [name, matched];
    }
    const actual = metadata[name as keyof DiagnosticMetadata];
    if (name === 'language') return [name, typeof actual === 'string' && values.some((value) => actual.startsWith(value))];
    return [name, typeof actual === 'string' && values.includes(actual)];
  }));
}

function searchResultDiagnostics(
  ranks: Map<string, number>,
  weights: Record<string, number>,
  filters: QueryPlan['filters'],
  metadata: DiagnosticMetadata,
): NonNullable<SearchResult['diagnostics']> {
  const rrfRankInputs = [...ranks.entries()].map(([route, rank]) => {
    const weight = weights[route] || 1;
    return { route: route as RankedRoute, rank, weight, contribution: weight / (60 + rank) };
  });
  const contribution = (route: RankedRoute): number => rrfRankInputs
    .filter((input) => input.route === route)
    .reduce((total, input) => total + input.contribution, 0);
  return {
    keywordScore: contribution('keyword') + contribution('ngram'),
    vectorScore: contribution('vector'),
    graphScore: contribution('graph'),
    metadataFilterHits: metadataFilterHits(filters, metadata),
    rrfRankInputs,
    rrfFusedScore: rrfRankInputs.reduce((total, input) => total + input.contribution, 0),
    appliedFilters: { ...filters },
  };
}

function documentResourceFromEntity(row: Record<string, unknown>): { resourceId?: string; resourceType?: string } {
  const evidenceDocumentId = row.source_document_id ? String(row.source_document_id) : undefined;
  const externalDocumentId = String(row.type).toLocaleLowerCase() === 'document' && row.external_id
    ? String(row.external_id)
    : undefined;
  const resourceId = evidenceDocumentId || externalDocumentId;
  return resourceId ? { resourceId, resourceType: 'document' } : {};
}

function rerankCandidates(candidates: RankedCandidate[], query: string): RankedCandidate[] {
  const terms = [...new Set(morphAnalyzer.analyze(query).filter((term) => term.length >= 2))];
  return candidates.map((candidate) => {
    const text = normalizeText(`${candidate.row.title} ${candidate.row.heading} ${candidate.row.content}`);
    const coverage = terms.length ? terms.filter((term) => text.includes(normalizeText(term))).length / terms.length : 0;
    const phrase = text.includes(normalizeText(query)) ? 1 : 0;
    // Local cross-feature adapter. The registry exposes the same capability as
    // a replaceable reranker endpoint without sending evidence off-node.
    candidate.score = candidate.score * 0.72 + coverage * 0.018 + phrase * 0.008 + candidate.row.evidence_confidence * 0.002;
    return candidate;
  }).sort((left, right) => right.score - left.score);
}

const stageBudgets: Record<string, number> = {
  authorization: 40,
  query_understanding: 60,
  retrieval: 700,
  fusion: 120,
  acl_postcheck: 120,
  evidence_pack: 180,
  answer: 480,
  serialization: 300,
};

const cache = new Map<string, SearchResponse>();

export function invalidateSearchCache(): void {
  cache.clear();
}

const synonyms: Record<string, string[]> = {
  pii: ['개인정보', 'privacy'],
  개인정보: ['PII', 'privacy'],
  장애: ['incident', '복구'],
  incident: ['장애', '복구'],
  paikp: ['Portable AI Knowledge Platform', '지식 플랫폼'],
  보존: ['retention', '파기'],
  atlas: ['아틀라스', '고객지원'],
  context: ['Context Pack', '컨텍스트'],
};

function timing(stage: string, startedAt: number): StageTiming {
  const elapsedMs = Number((performance.now() - startedAt).toFixed(2));
  return { stage, elapsedMs, budgetMs: stageBudgets[stage], withinBudget: elapsedMs <= stageBudgets[stage] };
}

function detectLocale(query: string, requested?: string): string {
  if (requested) return requested;
  return /[가-힣]/.test(query) ? 'ko-KR' : 'en-US';
}

function detectIntent(query: string): QueryPlan['intent'] {
  if (/비교|차이|공통|versus|\bvs\b|compare/i.test(query)) return 'compare';
  if (/영향|impact|affected/i.test(query)) return 'impact';
  if (/최근|변경|업데이트|recent|change/i.test(query)) return 'recent';
  if (/어떻게|절차|방법|순서|how|process/i.test(query)) return 'how_to';
  if (/관련|연결|탐색|relationship|related/i.test(query)) return 'explore';
  return 'lookup';
}

function searchOntologyPackage(scope: EffectiveScope, options: SearchOptions): string | undefined {
  return options.ontologyPackageId
    || (options.collectionId ? activeOntologyPackForCollection(scope.tenantId, options.collectionId) : undefined);
}

function normalizeAlias(value: string): string {
  return value.normalize('NFKC').toLocaleLowerCase().replace(/\s+/gu, ' ').trim();
}

function aliasSpans(query: string, alias: string) {
  const phrase = normalizeAlias(alias).replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  if (!phrase) return [];
  // Names, including Latin names in Korean sentences, can carry a particle.
  const pattern = new RegExp(`(?<![\\p{L}\\p{N}_])${phrase}(?=${particle}?(?![\\p{L}\\p{N}_]))`, 'gu');
  return [...query.matchAll(pattern)].map(match => [match.index, match.index + match[0].length]);
}

export function buildQueryPlan(query: string, scope: EffectiveScope, options: SearchOptions = {}): QueryPlan {
  const normalizedQuery = normalizeText(query);
  const mode = searchEvaluationMode();
  const aliasQuery = normalizeAlias(query);
  const canExpand = normalizeOntologyPhrase(normalizedQuery).length >= 2;
  // The compact key only narrows candidates. Match the original word boundaries below.
  const aliasRows = canExpand ? prepareRead(`SELECT e.*, ea.entity_id, ea.alias, ev.document_id AS source_document_id
    FROM entity_aliases ea JOIN entities e ON e.id = ea.entity_id
    LEFT JOIN evidence ev ON ev.id = e.evidence_id
    WHERE ea.tenant_id = ? AND instr(?, ea.normalized_alias) > 0`)
    .all(scope.tenantId, aliasQuery.replaceAll(' ', '')) as Array<Record<string, unknown>> : [];
  const registeredNames = canExpand && mode === 'C' ? prepareRead(`SELECT e.*, e.id AS entity_id, e.name AS alias, ev.document_id AS source_document_id
    FROM entity_identities i JOIN entities e ON e.tenant_id=i.tenant_id AND e.id=i.entity_id
    LEFT JOIN evidence ev ON ev.tenant_id=e.tenant_id AND ev.id=e.evidence_id
    WHERE e.tenant_id=? AND instr(lower(?),lower(e.name))>0`)
    .all(scope.tenantId, query) as Array<Record<string, unknown>> : [];
  const exactAliases = [...aliasRows, ...registeredNames]
    .map(row => ({row, spans: aliasSpans(aliasQuery, String(row.alias))}))
    .filter(({row, spans}) => spans.length && entityVisible(scope, row) && AuthorizationService.canRead(scope, {
      tenantId: String(row.tenant_id), projectId: row.project_id ? String(row.project_id) : null,
      securityLabel: String(row.security_label), status: String(row.status), ...documentResourceFromEntity(row),
    }));
  // Prefer complete names/aliases over class-wide roots. Keep separate mentions
  // in comparisons, suppressing a short alias only inside a longer name.
  const spans=[...new Map(exactAliases.flatMap(match=>match.spans).map(span=>[span.join(':'),span])).values()];
  const focusedAliases=exactAliases.filter(match=>match.spans.some(([start,end])=>!spans.some(([outerStart,outerEnd])=>
    outerStart<=start&&outerEnd>=end&&outerEnd-outerStart>end-start)));
  const expanded = new Set<string>(morphAnalyzer.analyze(query));
  for (const token of [...expanded]) {
    for (const synonym of synonyms[token] || []) expanded.add(synonym);
  }
  for (const {row} of focusedAliases) {
    expanded.add(String(row.name));
    const aliases = JSON.parse(String(row.aliases_json)) as string[];
    aliases.slice(0, 3).forEach((alias) => expanded.add(alias));
  }
  const ontologyPackageId = searchOntologyPackage(scope, options);
  const ontology = mode === 'A'
    ? {terms: [], classNames: [], relationTypes: [], matches: [], version: 'evaluation:baseline'}
    : expandQueryWithOntology(scope.tenantId, query, ontologyPackageId);
  ontology.terms.forEach((term) => expanded.add(term));
  const registrations = resolveRegisteredMentions(scope.tenantId, mode === 'C' ? focusedAliases.map(({row}) => String(row.entity_id)) : []);
  const visibleRegistrations=new Set([...new Map([...registrations.values()].map(entity=>[String(entity.id),entity])).values()]
    .filter(entity=>entityVisible(scope,entity)).map(entity=>String(entity.id)));
  const focusedIds=[...new Set(focusedAliases.map(({row})=>{
    const registered=registrations.get(String(row.entity_id));
    return registered&&visibleRegistrations.has(String(registered.id))?String(registered.id):String(row.entity_id);
  }))];
  const ontologyEntityRows = ontology.classNames.length && !(mode==='C'&&focusedIds.length)
    ? prepareRead(`SELECT e.*, ev.document_id AS source_document_id FROM entities e
        LEFT JOIN evidence ev ON ev.id = e.evidence_id
        WHERE e.tenant_id = ? AND e.type IN (${ontology.classNames.map(() => '?').join(',')})`)
      .all(scope.tenantId, ...ontology.classNames) as Array<Record<string, unknown>>
    : [];
  const ontologyEntityIds = ontologyEntityRows.filter((row) => entityVisible(scope, row) && AuthorizationService.canRead(scope, {
    tenantId: String(row.tenant_id), projectId: row.project_id ? String(row.project_id) : null,
    securityLabel: String(row.security_label), status: String(row.status), ...documentResourceFromEntity(row),
  })).map((row) => String(row.id));
  const intent = detectIntent(query);
  const routes: QueryPlan['routes'] = ['keyword', 'ngram', 'vector', 'metadata'];
  if (mode === 'C' && (focusedIds.length > 0 || ontologyEntityIds.length > 0 || ontology.relationTypes.length > 0
    || intent === 'impact' || intent === 'explore')) routes.push('graph');
  return {
    intent,
    locale: detectLocale(query, options.locale),
    normalizedQuery,
    expandedTerms: [...expanded].slice(0, 24),
    entityIds: [...new Set([...focusedIds, ...ontologyEntityIds])],
    routes,
    filters: Object.fromEntries(Object.entries({
      collectionId: options.collectionId,
      projectId: options.projectId,
      type: options.type,
      securityLabel: options.securityLabel,
      language: options.language,
    }).filter((entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1].length > 0)),
    ontologyVersion: ontology.version,
    ontologyMatches: ontology.matches,
    ontologyRelationTypes: ontology.relationTypes,
  };
}

export function fragmentReadFilter(scope: EffectiveScope, options: SearchOptions, ids?: string[]) {
  const params: Array<string | number | null> = [];
  const clauses: string[] = ['f.version_id IN (SELECT id FROM document_versions WHERE tenant_id=d.tenant_id AND document_id=d.id AND version=d.current_version)'];
  const documentAcl = AuthorizationService.documentPushdown(scope, 'd');
  const fragmentAcl = AuthorizationService.sqlPushdown(scope, 'f');
  clauses.push(documentAcl.clause, fragmentAcl.clause);
  params.push(...documentAcl.params as Array<string | number | null>, ...fragmentAcl.params as Array<string | number | null>);
  if (scope.pushdown.collectionIds.length === 0) clauses.push('0=1');
  if (options.collectionId) { clauses.push('f.collection_id = ?'); params.push(options.collectionId); }
  if (options.documentIds) {
    if (!options.documentIds.length) clauses.push('0=1');
    clauses.push(`f.document_id IN (${options.documentIds.map(() => '?').join(',')})`); params.push(...options.documentIds);
  }
  if (options.projectId) { clauses.push('f.project_id = ?'); params.push(options.projectId); }
  if (options.securityLabel) { clauses.push('f.security_label = ?'); params.push(options.securityLabel); }
  if (options.language) { clauses.push('f.language LIKE ?'); params.push(`${options.language}%`); }
  if (ids) {
    if (ids.length === 0) clauses.push('0=1');
    clauses.push(`f.id IN (${ids.map(() => '?').join(',')})`);
    params.push(...ids);
  }
  return {clause: clauses.join(' AND '), params};
}

export function visibleFragmentRows(scope: EffectiveScope, options: SearchOptions, cap = 240, ids?: string[]): FragmentRow[] {
  const filter = fragmentReadFilter(scope, options, ids), params = filter.params;
  // Merge bounded per-project windows so newer forbidden projects cannot force
  // a full tenant scan. Large/wildcard scopes retain the general query plan.
  const projects = !ids && !scope.pushdown.projectIds.includes('*') && scope.pushdown.projectIds.length <= 16
    ? [...new Set<string | null>(options.projectId ? [options.projectId] : [null, '', ...scope.pushdown.projectIds])] : null;
  const statement = prepareRead(`SELECT f.*, d.title, d.status AS document_status, d.updated_at AS document_updated_at,
      e.id AS evidence_id, e.quote AS evidence_quote, e.confidence AS evidence_confidence
    FROM fragments f ${ids ? 'INDEXED BY idx_fragments_tenant_id' : projects ? 'INDEXED BY idx_fragments_project_recent' : ''}
    JOIN documents d ON d.id = f.document_id AND d.tenant_id = f.tenant_id
    JOIN evidence e ON e.id = (SELECT anchor.id FROM evidence anchor
      WHERE anchor.fragment_id = f.id AND anchor.tenant_id = f.tenant_id
      ORDER BY anchor.created_at, anchor.id LIMIT 1)
    WHERE ${filter.clause} ${projects ? 'AND f.project_id IS ?' : ''} ORDER BY f.created_at DESC LIMIT ?`);
  const rows = (projects ? projects.flatMap((project) => statement.all(...params, project, cap)) : statement.all(...params, cap)) as unknown as FragmentRow[];
  rows.sort((a, b) => b.created_at.localeCompare(a.created_at));
  rows.splice(cap);
  return rows.filter((row) => AuthorizationService.canRead(scope, {
    tenantId: row.tenant_id, collectionId: row.collection_id, projectId: row.project_id,
    securityLabel: row.security_label, status: row.document_status,
    resourceType: 'document', resourceId: row.document_id,
  }));
}

function keywordRanks(table: 'fragment_fts_morph' | 'fragment_fts_ngram', query: string, scope: EffectiveScope, options: SearchOptions): string[] {
  if (!query || scope.pushdown.collectionIds.length === 0) return [];
  try {
    // Keep FTS as the outer loop: a metadata-first join can rerun MATCH and
    // BM25 for every fragment. FTS rank ordering stops after the best ACL-visible matches.
    const pushdown = AuthorizationService.documentPushdown(scope, 'd');
    const fragmentAcl = AuthorizationService.sqlPushdown(scope, 'f');
    const filters: string[] = ['f.version_id IN (SELECT id FROM document_versions WHERE tenant_id=d.tenant_id AND document_id=d.id AND version=d.current_version)'];
    const params: string[] = [];
    if (options.documentIds) {
      if (!options.documentIds.length) return [];
      filters.push(`f.document_id IN (${options.documentIds.map(() => '?').join(',')})`); params.push(...options.documentIds);
    }
    for (const [column, value] of [['collection_id', options.collectionId], ['project_id', options.projectId], ['security_label', options.securityLabel], ['language', options.language]]) {
      if (!value) continue;
      filters.push(`f.${column} ${column === 'language' ? 'LIKE' : '='} ?`);
      params.push(column === 'language' ? `${value}%` : value);
    }
    const matches = prepareRead(`SELECT ${table}.fragment_id FROM ${table}
      CROSS JOIN fragments f ON f.id = ${table}.fragment_id CROSS JOIN documents d ON d.id = f.document_id AND d.tenant_id = f.tenant_id
      WHERE ${table} MATCH ? AND ${pushdown.clause} AND ${fragmentAcl.clause} ${filters.length ? `AND ${filters.join(' AND ')}` : ''} ORDER BY ${table}.rank LIMIT 160`)
      .all(query, ...(pushdown.params as Array<string | number | null>), ...(fragmentAcl.params as Array<string | number | null>), ...params) as Array<{ fragment_id: string }>;
    return matches.map((row) => row.fragment_id);
  } catch {
    return [];
  }
}

function vectorRanks(query: string, rows: FragmentRow[]): string[] {
  const vector = buildVector(query);
  return rows
    .map((row) => ({ id: row.id, score: cosine(vector, JSON.parse(row.vector_json) as number[]) }))
    .filter((entry) => entry.score > 0.02)
    .sort((a, b) => b.score - a.score)
    .slice(0, 160)
    .map((entry) => entry.id);
}

function graphRows(plan: QueryPlan, scope: EffectiveScope, options: SearchOptions, visibleRows: FragmentRow[]): {rows:FragmentRow[];truncated:boolean} {
  const scanLimit=2048, resultLimit=240, roots=plan.entityIds.slice(0,scanLimit);
  const relationTypes = plan.ontologyRelationTypes || [];
  if (!roots.length && !relationTypes.length) return {rows:[],truncated:false};
  // If the whole tenant graph fits, document ACLs can run once in relationVisible:
  // inaccessible candidates cannot displace another edge from the bounded scan.
  const relationCount=Number(prepareRead('SELECT count(*) AS n FROM (SELECT 1 FROM relations WHERE tenant_id=? LIMIT ?)')
    .get(scope.tenantId,scanLimit+1)!.n);
  const fitsScan=relationCount<=scanLimit;
  const documentAcl=()=>fitsScan?{clause:'1=1',params:[]}:AuthorizationService.documentPushdown(scope,'d');
  const labels=['public','internal','confidential','restricted'].slice(0,['public','internal','confidential','restricted'].indexOf(scope.pushdown.securityLabelMax)+1);
  const marks=(values:unknown[])=>values.map(()=>'?').join(',');
  // Registered, attested edges may defer duplicate checks only when the entire
  // graph fits; relationVisible still validates their current proof and full ACL.
  const entityAcl=(alias:string) => {
    const projects=scope.pushdown.projectIds, doc=documentAcl();
    const project=projects.includes('*')?'1=1':`(${alias}.project_id IS NULL OR ${alias}.project_id=''${projects.length?` OR ${alias}.project_id IN (${marks(projects)})`:''})`;
    const anchor=(expression:string)=>`EXISTS(SELECT 1 FROM evidence e JOIN fragments f ON f.tenant_id=e.tenant_id AND f.id=e.fragment_id
      JOIN documents d ON d.tenant_id=e.tenant_id AND d.id=e.document_id WHERE e.tenant_id=${alias}.tenant_id AND e.id=${expression}
      AND f.version_id IN (SELECT id FROM document_versions WHERE tenant_id=d.tenant_id AND document_id=d.id AND version=d.current_version)
      AND e.security_label IN (${marks(labels)}) AND f.security_label IN (${marks(labels)}) AND ${doc.clause})`;
    return {clause:`${alias}.security_label IN (${marks(labels)}) AND ${alias}.status IN (${marks(scope.pushdown.statuses)}) AND ${project}
      AND (${alias}.type<>'Document' OR EXISTS(SELECT 1 FROM documents d WHERE d.tenant_id=${alias}.tenant_id AND d.id=${alias}.external_id AND ${doc.clause}))
      AND (${alias}.evidence_id IS NULL OR ${anchor(`${alias}.evidence_id`)})`,
      params:[...labels,...scope.pushdown.statuses,...(projects.includes('*')?[]:projects),...doc.params,...labels,...labels,...doc.params]};
  };
  const sourceAcl=entityAcl('s'),targetAcl=entityAcl('t'),relationDoc=documentAcl();
  const typeClause = relationTypes.length ? `r.type IN (${marks(relationTypes)})` : '';
  const entityIds = new Set(roots), orderedEvidenceIds = new Set<string>(), scanned = new Set<string>();
  let frontier=roots,truncated=plan.entityIds.length>scanLimit;
  // Two bounded breadth-first layers collect multi-hop evidence. An inaccessible
  // or stale edge never contributes endpoints to the next layer.
  for(let depth=0;depth<2;depth++) {
    if(depth>0&&!frontier.length)break;
    if(frontier.length>scanLimit)truncated=true;
    frontier=frontier.slice(0,scanLimit);
    const remaining=scanLimit-scanned.size;
    if(remaining<=0){if(!fitsScan)truncated=true;break;}
    const entityClause=frontier.length?`r.id IN (SELECT id FROM relations INDEXED BY idx_relations_source WHERE tenant_id=? AND source_id IN (${marks(frontier)})
      UNION SELECT id FROM relations INDEXED BY idx_relations_target WHERE tenant_id=? AND target_id IN (${marks(frontier)}))`:'';
    const selectorParams = frontier.length ? [scope.tenantId,...frontier,scope.tenantId,...frontier,...relationTypes] : relationTypes;
    const selector=[entityClause,typeClause].filter(Boolean).join(' AND ');
    if(!selector)break;
    // An exhausted frontier needs no repeated ACL/provenance join. This is
    // only an existence probe; every returned edge still takes the full path.
    if(depth>0&&!prepareRead(`SELECT 1 FROM relations r WHERE r.tenant_id=? AND (${selector})
      AND r.id NOT IN (${marks([...scanned])}) AND r.status IN ('approved','published','validated') AND r.superseded=0 LIMIT 1`)
      .get(scope.tenantId,...selectorParams,...scanned))break;
    const relations = prepareRead(`SELECT r.* FROM relations r JOIN entities s ON s.tenant_id=r.tenant_id AND s.id=r.source_id
    JOIN entities t ON t.tenant_id=r.tenant_id AND t.id=r.target_id
    WHERE r.tenant_id=? AND (${selector}) ${scanned.size?`AND r.id NOT IN (${marks([...scanned])})`:''}
      AND r.status IN ('approved','published','validated') AND r.superseded=0 AND r.security_label IN (${marks(labels)})
      AND ${fitsScan?`((coalesce(r.verification_json,'')<>'' AND instr(s.external_id,'ontology-instance:')=1 AND instr(t.external_id,'ontology-instance:')=1) OR (`:''}${sourceAcl.clause} AND ${targetAcl.clause}
      AND (r.evidence_id IS NULL OR EXISTS(SELECT 1 FROM evidence e JOIN fragments f ON f.tenant_id=e.tenant_id AND f.id=e.fragment_id
        JOIN documents d ON d.tenant_id=e.tenant_id AND d.id=e.document_id WHERE e.tenant_id=r.tenant_id AND e.id=r.evidence_id
        AND e.security_label IN (${marks(labels)}) AND f.security_label IN (${marks(labels)}) AND ${relationDoc.clause}
        AND f.version_id IN (SELECT id FROM document_versions WHERE tenant_id=d.tenant_id AND document_id=d.id AND version=d.current_version)))${fitsScan?'))':''}
      ORDER BY r.id LIMIT ?`)
      .all(scope.tenantId,...selectorParams,...scanned,...labels,...sourceAcl.params as any[],...targetAcl.params as any[],
        ...labels,...labels,...relationDoc.params as any[],remaining+1) as Array<Record<string, unknown>>;
    if(relations.length>remaining)truncated=true;
    const batch=relations.slice(0,remaining);
    prefetchRelationVisibility(scope,batch);
    const next=new Set<string>();
    for (const relation of batch) {
      scanned.add(String(relation.id));
      const validFrom = relation.valid_from ? Date.parse(String(relation.valid_from)) : Number.NEGATIVE_INFINITY;
      const validTo = relation.valid_to ? Date.parse(String(relation.valid_to)) : Number.POSITIVE_INFINITY;
      if (Date.now() >= validFrom && Date.now() < validTo && relationVisible(scope, relation)) {
        for(const endpoint of [String(relation.source_id),String(relation.target_id)]) {
          if(!entityIds.has(endpoint))next.add(endpoint);
          entityIds.add(endpoint);
        }
        if (relation.evidence_id) orderedEvidenceIds.add(String(relation.evidence_id));
      }
    }
    frontier=[...next];
    if(fitsScan&&scanned.size===relationCount)break;
  }
  // Keep SQLite's ordering, but avoid loading and hashing the full endpoint payload
  // again when every entity passed the same snapshot's endpoint visibility check.
  const endpoints=[...entityIds],checked=endpointsAlreadyReadable(scope,endpoints);
  const entities = endpoints.length ? prepareRead(`SELECT ${checked?'evidence_id':'*'} FROM entities WHERE tenant_id=? AND id IN (${marks(endpoints)}) ORDER BY id`)
    .all(scope.tenantId,...endpoints) : [];
  for(const entity of entities) {
    if(entity.evidence_id && (checked || entityVisible(scope,entity))) orderedEvidenceIds.add(String(entity.evidence_id));
  }
  const evidenceIds = [...orderedEvidenceIds];
  const rows=new Map<string,FragmentRow>();
  // These rows passed the same filters and ACLs in this request's read snapshot.
  const byId=new Map(visibleRows.map(row=>[row.id,row]));
  for(let offset=0;offset<evidenceIds.length;offset+=128) {
    const ids=evidenceIds.slice(offset,offset+128);
    const anchors=prepareRead(`SELECT id,fragment_id,quote,confidence FROM evidence WHERE tenant_id=? AND id IN (${marks(ids)})`).all(scope.tenantId,...ids) as Array<Record<string,any>>;
    const anchorsById=new Map(anchors.map(anchor=>[anchor.id,anchor]));
    const missing=[...new Set<string>(anchors.map(anchor=>String(anchor.fragment_id)).filter(fragmentId=>!byId.has(fragmentId)))];
    if(missing.length) for(const row of visibleFragmentRows(scope,options,missing.length,missing)) byId.set(row.id,row);
    for(const evidenceId of ids) {
      const anchor=anchorsById.get(evidenceId), row=anchor && byId.get(anchor.fragment_id);
      if(row && !rows.has(row.id) && evidenceVisible(scope,evidenceId)) rows.set(row.id,{...row,evidence_id:evidenceId,evidence_quote:anchor!.quote,
        evidence_confidence:anchor!.confidence});
      if(rows.size>resultLimit) break;
    }
    if(rows.size>resultLimit) break;
  }
  return {rows:[...rows.values()].slice(0,resultLimit),truncated:truncated || rows.size>resultLimit};
}

function snippet(content: string, terms: string[]): string {
  const normalized = content.toLocaleLowerCase();
  const positions = terms.map((term) => normalized.indexOf(term.toLocaleLowerCase())).filter((value) => value >= 0);
  const at = positions.length ? Math.min(...positions) : 0;
  const start = Math.max(0, at - 90);
  const end = Math.min(content.length, start + 320);
  return `${start > 0 ? '…' : ''}${content.slice(start, end).trim()}${end < content.length ? '…' : ''}`;
}

function evidenceFromRow(row: FragmentRow): EvidenceRef {
  return {
    evidenceId: row.evidence_id,
    documentId: row.document_id,
    documentTitle: row.title,
    fragmentId: row.id,
    quote: row.evidence_quote,
    location: row.location,
    resourceUri: `pkp://document/${row.document_id}/fragment/${row.id}`,
    confidence: row.evidence_confidence,
    securityLabel: row.security_label as EvidenceRef['securityLabel'],
  };
}

function matchesMetadata(row: Record<string, unknown>, scope: EffectiveScope, options: SearchOptions): boolean {
  if (options.securityLabel && row.security_label !== options.securityLabel) return false;
  if (options.projectId && row.project_id && row.project_id !== options.projectId) return false;
  if (!options.collectionId && !options.projectId && !options.language && !options.documentIds) return true;
  const evidenceIds = row.evidence_ids_json ? JSON.parse(String(row.evidence_ids_json)) as string[]
    : row.evidence_id ? [String(row.evidence_id)] : [];
  const docs = evidenceIds.length ? prepareRead(`SELECT DISTINCT d.* FROM evidence e JOIN documents d ON d.id = e.document_id AND d.tenant_id = e.tenant_id
    WHERE e.tenant_id = ? AND e.id IN (${evidenceIds.map(() => '?').join(',')})`).all(scope.tenantId, ...evidenceIds) as Record<string, unknown>[]
    : row.type === 'Document' && row.external_id ? prepareRead('SELECT * FROM documents WHERE tenant_id = ? AND id = ?').all(scope.tenantId, String(row.external_id)) as Record<string, unknown>[] : [];
  if (!docs.length) return !options.collectionId && !options.language && !options.documentIds && row.project_id === options.projectId;
  // A composite page must not smuggle evidence from outside the selected scope.
  return docs.every((doc) => (!options.collectionId || doc.collection_id === options.collectionId)
    && (!options.documentIds || options.documentIds.includes(String(doc.id)))
    && (!options.projectId || doc.project_id === options.projectId)
    && (!options.language || String(doc.language).startsWith(options.language)));
}

function entityAndPageResults(query: string, plan: QueryPlan, scope: EffectiveScope, options: SearchOptions): SearchResult[] {
  const normalized = normalizeText(query);
  const like = `%${normalized.replace(/\s+/g, '%')}%`;
  const results: SearchResult[] = [];
  if (!options.type || ['entity', 'person', 'project', 'process'].includes(options.type)) {
    const rows = prepareRead(`SELECT e.*, ev.document_id AS source_document_id FROM entities e
      LEFT JOIN evidence ev ON ev.id = e.evidence_id
      WHERE e.tenant_id = ? AND (lower(e.name) LIKE ? OR lower(e.aliases_json) LIKE ? OR lower(e.summary) LIKE ?) LIMIT 30`)
      .all(scope.tenantId, like, like, like) as Array<Record<string, unknown>>;
    for (const row of rows) {
      if (!matchesMetadata(row, scope, options) || !entityVisible(scope, row) || !AuthorizationService.canRead(scope, {
        tenantId: String(row.tenant_id), projectId: row.project_id ? String(row.project_id) : null,
        securityLabel: String(row.security_label), status: String(row.status), ...documentResourceFromEntity(row),
      })) continue;
      const type = String(row.type).toLocaleLowerCase();
      const resultType = ['person', 'project', 'process'].includes(type) ? type : 'entity';
      if (options.type && options.type !== 'entity' && options.type !== resultType) continue;
      results.push({
        id: String(row.id), type: resultType as SearchResult['type'], title: String(row.name), snippet: String(row.summary),
        score: 0.028, projectId: row.project_id ? String(row.project_id) : undefined,
        securityLabel: String(row.security_label) as SearchResult['securityLabel'], updatedAt: String(row.updated_at), matchedBy: ['entity'],
      });
    }
  }
  if (!options.type || options.type === 'wiki' || options.type === 'faq') {
    const rows = prepareRead(`SELECT * FROM materialized_pages WHERE tenant_id = ? AND status = 'published' AND stale = 0
      AND (? IS NULL OR (? = 'uncategorized' AND category_id IS NULL) OR category_id = ?)
      AND (lower(title) LIKE ? OR lower(summary) LIKE ?) LIMIT 20`)
      .all(scope.tenantId, options.wikiCategoryId || null, options.wikiCategoryId || null, options.wikiCategoryId || null, like, like) as Array<Record<string, unknown>>;
    for (const row of rows) {
      if (!materializedPageVisible(scope, row) || !matchesMetadata(row, scope, options)) continue;
      if (options.type && options.type !== row.page_type) continue;
      results.push({
        id: String(row.id), type: String(row.page_type) as SearchResult['type'], title: String(row.title), snippet: String(row.summary),
        score: 0.026, securityLabel: String(row.security_label) as SearchResult['securityLabel'], updatedAt: String(row.updated_at), matchedBy: ['materialized'],
      });
    }
  }
  for (const entityId of plan.entityIds) {
    if (!results.some((result) => result.id === entityId)) {
      const row = prepareRead(`SELECT e.*, ev.document_id AS source_document_id FROM entities e
        LEFT JOIN evidence ev ON ev.id = e.evidence_id WHERE e.id = ?`).get(entityId) as Record<string, unknown> | undefined;
      if (row && matchesMetadata(row, scope, options) && entityVisible(scope, row) && AuthorizationService.canRead(scope, {
        tenantId: String(row.tenant_id), projectId: row.project_id ? String(row.project_id) : null,
        securityLabel: String(row.security_label), status: String(row.status), ...documentResourceFromEntity(row),
      })) results.unshift({
        id: String(row.id), type: ['person', 'project', 'process'].includes(String(row.type).toLocaleLowerCase()) ? String(row.type).toLocaleLowerCase() as SearchResult['type'] : 'entity',
        title: String(row.name), snippet: String(row.summary), score: 0.032, projectId: row.project_id ? String(row.project_id) : undefined,
        securityLabel: String(row.security_label) as SearchResult['securityLabel'], updatedAt: String(row.updated_at), matchedBy: searchEvaluationMode()==='C'?['alias', 'graph']:['alias'],
      });
    }
  }
  return results;
}

export function searchKnowledge(query: string, scope: EffectiveScope, options: SearchOptions = {}): SearchResponse {
  ensureOntologyBaseline(scope.tenantId);
  return withKnowledgeSnapshot(scope.tenantId,()=>searchKnowledgeInRead(query,scope,options),invalidateSearchCache);
}
function searchKnowledgeInRead(query: string, scope: EffectiveScope, options: SearchOptions): SearchResponse {
  const correlationId = id('trc');
  const stages: StageTiming[] = [];
  let started = performance.now();
  stages.push(timing('authorization', started));
  started = performance.now();
  const plan = buildQueryPlan(query, scope, options);
  stages.push(timing('query_understanding', started));
  const knowledgeVersion = (prepareRead('SELECT max(updated_at) AS value FROM documents WHERE tenant_id = ?').get(scope.tenantId) as { value?: string }).value || 'empty';
  const pageVersion = sha256(JSON.stringify(prepareRead('SELECT id, category_id, status, stale, source_snapshot, updated_at FROM materialized_pages WHERE tenant_id = ? ORDER BY id').all(scope.tenantId)));
  const connectorAclVersion = prepareRead(`SELECT
      (SELECT count(*) FROM connector_items WHERE tenant_id = ? AND permission_managed = 1) AS managed_count,
      (SELECT max(updated_at) FROM connector_items WHERE tenant_id = ? AND permission_managed = 1) AS managed_updated_at,
      (SELECT count(*) FROM resource_acl WHERE tenant_id = ? AND principal_id = ? AND permission = 'read') AS acl_count,
      (SELECT max(updated_at) FROM resource_acl WHERE tenant_id = ? AND principal_id = ? AND permission = 'read') AS acl_updated_at`)
    .get(scope.tenantId, scope.tenantId, scope.tenantId, scope.aclPrincipalId || scope.principalId, scope.tenantId, scope.aclPrincipalId || scope.principalId);
  const sourceVisibility = options.noCache ? undefined : verifiedSourceVisibilityRevision(scope);
  const structuredVisibility = options.noCache ? undefined : structuredVisibilityRevision(scope);
  const graphRevision=prepareRead('SELECT revision FROM graph_search_revisions WHERE tenant_id=?').get(scope.tenantId)?.revision || 0;
  const graphTimeBoundary=prepareRead(`SELECT min(boundary) AS value FROM (
    SELECT valid_from AS boundary FROM relations WHERE tenant_id=? AND valid_from>?
    UNION ALL SELECT valid_to AS boundary FROM relations WHERE tenant_id=? AND valid_to>?)`).get(scope.tenantId,nowIso(),scope.tenantId,nowIso())?.value;
  const paginationFingerprint = sha256(JSON.stringify({ query: plan.normalizedQuery, locale: plan.locale, filters: plan.filters, wikiCategoryId: options.wikiCategoryId,
    fingerprint: scope.aclFingerprint, knowledgeVersion, pageVersion, sourceVisibility, structuredVisibility, graphRevision,graphTimeBoundary,ontologyVersion: plan.ontologyVersion, connectorAclVersion, packageAccessVersion: packageAccessRevision(scope.tenantId), documentIds: options.documentIds,
    entityClass: options.entityClass, retrievalKey: options.retrievalKey, evaluationMode: searchEvaluationMode() }));
  let offset = Math.max(0, options.offset || 0);
  if (options.cursor !== undefined) {
    try {
      if (typeof options.cursor !== 'string' || options.cursor.length > 512 || !/^[A-Za-z0-9_-]+$/.test(options.cursor)) throw new Error();
      const decoded = JSON.parse(Buffer.from(options.cursor, 'base64url').toString('utf8'));
      if (decoded.version !== 1 || decoded.fingerprint !== paginationFingerprint
        || !Number.isSafeInteger(decoded.offset) || decoded.offset < 1 || Object.keys(decoded).length !== 3) throw new Error();
      offset = decoded.offset;
    } catch { throw new KnowledgeSelectionError('CURSOR_INVALID', '검색 조건·권한·자료가 바뀌었거나 커서가 올바르지 않습니다. 첫 페이지부터 조회하세요.'); }
  }
  const cacheKey = sha256(JSON.stringify({ paginationFingerprint, limit: options.limit, offset, diagnostics: Boolean(options.diagnostics) }));
  if (!options.noCache && cache.has(cacheKey)) {
    const cached = structuredClone(cache.get(cacheKey)!);
    const stillVisible = cached.results.every((result) => {
      if (result.type === 'wiki' || result.type === 'faq') {
        const row = prepareRead('SELECT * FROM materialized_pages WHERE tenant_id = ? AND id = ?')
          .get(scope.tenantId, result.id) as Record<string, unknown> | undefined;
        return row && materializedPageVisible(scope, row);
      }
      if (result.type === 'fragment' || result.type === 'document') return true;
      const row = prepareRead('SELECT * FROM entities WHERE tenant_id = ? AND id = ?')
        .get(scope.tenantId, result.id) as Record<string, unknown> | undefined;
      return row && entityVisible(scope, row);
    });
    if (stillVisible) {
      cached.cache = 'hit';
      cached.correlationId = correlationId;
      return cached;
    }
    cache.delete(cacheKey);
  }

  started = performance.now();
  const recentRows = visibleFragmentRows(scope, options);
  const morphTokens = morphAnalyzer.analyze(plan.expandedTerms.join(' '));
  const ngramTokens = ngramAnalyzer.analyze(query);
  const keywordList = keywordRanks('fragment_fts_morph', ftsQuery(morphTokens), scope, options);
  const sparseUnknownLatin = /^[a-z0-9._-]+$/i.test(plan.normalizedQuery)
    && morphAnalyzer.analyze(query).length <= 2
    && keywordList.length === 0
    && plan.entityIds.length === 0;
  // Broad character matches add latency and noise once the lexical candidate window is full.
  const useNgram = !sparseUnknownLatin && keywordList.length < 160;
  const ngramList = useNgram ? keywordRanks('fragment_fts_ngram', ftsQuery(ngramTokens.slice(0, 14)), scope, options) : [];
  if (!useNgram) plan.routes = plan.routes.filter(route => route !== 'ngram');
  const matchedIds = [...new Set([...keywordList, ...ngramList, ...(options.vectorIds || [])])];
  const matchedRows = visibleFragmentRows(scope, options, Math.max(1, matchedIds.length), matchedIds);
  const graph=searchEvaluationMode() === 'C' ? graphRows(plan,scope,options,[...recentRows,...matchedRows]) : {rows:[],truncated:false};
  if(graph.truncated) plan.retrievalWarnings=['GRAPH_RETRIEVAL_LIMIT'];
  // Keep the original text-search anchor when the same fragment is found by
  // lexical retrieval. A narrow graph passage must not erase its query context.
  // Graph-only candidates retain the actual relation/representative anchor.
  const lexicalIds=new Set([...keywordList,...ngramList]);
  const rows = [...new Map([...recentRows, ...matchedRows,...graph.rows,
    ...matchedRows.filter(row=>lexicalIds.has(row.id))].map((row) => [row.id, row])).values()];
  const rowById = new Map(rows.map((row) => [row.id, row]));
  const rankedLists = new Map<string, string[]>([
    ['keyword', keywordList],
    ['ngram', ngramList],
    ['vector', options.vectorIds ?? (sparseUnknownLatin ? [] : vectorRanks(plan.expandedTerms.join(' '), rows))],
    ['graph', graph.rows.map(row=>row.id)],
  ]);
  stages.push(timing('retrieval', started));

  started = performance.now();
  const weights: Record<string, number> = plan.intent === 'lookup'
    ? { keyword: 1.25, ngram: 0.8, vector: 0.85, graph: 0.45 }
    : plan.intent === 'impact' || plan.intent === 'explore'
      ? { keyword: 0.75, ngram: 0.55, vector: 0.8, graph: 1.4 }
      : { keyword: 0.9, ngram: 0.65, vector: 1.05, graph: 0.75 };
  const candidates = new Map<string, RankedCandidate>();
  for (const [route, ids] of rankedLists) {
    ids.forEach((fragmentId, rank) => {
      const row = rowById.get(fragmentId);
      if (!row) return;
      const candidate = candidates.get(fragmentId) || { row, ranks: new Map<string, number>(), score: 0 };
      candidate.ranks.set(route, rank + 1);
      candidate.score += (weights[route] || 1) / (60 + rank + 1);
      candidates.set(fragmentId, candidate);
    });
  }
  const ranked = rerankCandidates([...candidates.values()], query);
  stages.push(timing('fusion', started));

  started = performance.now();
  const visible = ranked.filter((candidate) => AuthorizationService.canRead(scope, {
    tenantId: candidate.row.tenant_id, collectionId: candidate.row.collection_id, projectId: candidate.row.project_id,
    securityLabel: candidate.row.security_label, status: candidate.row.document_status,
    resourceType: 'document', resourceId: candidate.row.document_id,
  }));
  stages.push(timing('acl_postcheck', started));

  started = performance.now();
  const fragmentResults: SearchResult[] = visible.map(({ row, score, ranks }) => ({
    id: row.id,
    type: 'fragment',
    title: row.title,
    snippet: snippet(row.content, plan.expandedTerms),
    score: Number(score.toFixed(5)),
    documentId: row.document_id,
    collectionId: row.collection_id,
    projectId: row.project_id || undefined,
    securityLabel: row.security_label as SearchResult['securityLabel'],
    updatedAt: row.document_updated_at,
    evidence: evidenceFromRow(row),
    matchedBy: [...ranks.keys()],
    ...(options.diagnostics ? { diagnostics: searchResultDiagnostics(ranks, weights, plan.filters, {
      type: 'fragment', collectionId: row.collection_id, projectId: row.project_id || undefined,
      securityLabel: row.security_label, language: row.language,
    }) } : {}),
  }));
  const extras = entityAndPageResults(query, plan, scope, options).map((result) => options.diagnostics ? {
    ...result,
    diagnostics: searchResultDiagnostics(new Map(), weights, plan.filters, {
      type: result.type, collectionId: result.collectionId, projectId: result.projectId,
      securityLabel: result.securityLabel,
    }),
  } : result);
  // Apply the type contract to every retrieval route, including alias matches,
  // before computing totals and pagination.
  let entityIds: Set<string> | undefined;
  if (options.entityClass) {
    const ontology = getEffectiveOntology(scope.tenantId, searchOntologyPackage(scope, options));
    const classes = expandOntologyClasses([options.entityClass], ontology.classes);
    const rows = prepareRead(`SELECT id FROM entities WHERE tenant_id = ? AND type IN (${classes.map(() => '?').join(',')})`)
      .all(scope.tenantId, ...classes);
    entityIds = new Set(rows.map(row => String(row.id)));
  }
  const all = [...fragmentResults, ...extras].filter(result => !entityIds || entityIds.has(result.id)).filter((result) => !options.type
    || result.type === options.type
    || (options.type === 'entity' && ['entity', 'person', 'project', 'process'].includes(result.type)))
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  const limit = Math.min(Math.max(1, options.limit || 20), 100);
  const results = all.slice(offset, offset + limit);
  stages.push(timing('evidence_pack', started));
  const response: SearchResponse = {
    query, total: all.length, results, plan, stages, correlationId,
    truncated: all.length > offset + results.length,
    cursor: all.length > offset + results.length ? Buffer.from(JSON.stringify({ version: 1, offset: offset + results.length, fingerprint: paginationFingerprint })).toString('base64url') : undefined,
    cache: 'miss',
  };
  cache.set(cacheKey, structuredClone(response));
  while (cache.size > 200) cache.delete(cache.keys().next().value!);
  return response;
}

function selectSentences(content: string, terms: string[], limit = 2): string[] {
  // Short Korean facts (for example, a named owner or a prohibition) remain evidence.
  const sentences = content.split(/(?<=[.!?。])\s+/u).map((value) => value.trim()).filter((value) => value.length >= 4);
  const scored = sentences.map((sentence) => ({
    sentence,
    score: terms.reduce((total, term,index) => total + (sentence.toLocaleLowerCase().includes(term.toLocaleLowerCase()) ? (index===0?3:1) : 0), 0),
  })).sort((a, b) => b.score - a.score);
  return (scored.length ? scored : [{ sentence: content, score: 0 }]).slice(0, limit).map((item) => item.sentence.slice(0, 420));
}

export function answerQuestion(query: string, scope: EffectiveScope, options: SearchOptions = {}): AnswerResponse {
  const search = searchKnowledge(query, scope, { ...options, limit: 8 });
  return answerFromSearch(query, scope, search);
}

/** Compose extractive answers from the selected retrieval adapter, rechecking its source visibility. */
export function answerFromSearch(query: string, scope: EffectiveScope, retrieved: SearchResponse): AnswerResponse {
  const search = { ...retrieved, results: retrieved.results.filter(result => {
    if (result.evidence) return evidenceVisible(scope, result.evidence.evidenceId);
    if (result.type === 'document') return documentVisible(scope, result.id);
    const page = result.type === 'wiki' || result.type === 'faq';
    const row = prepareRead(`SELECT * FROM ${page ? 'materialized_pages' : 'entities'} WHERE tenant_id=? AND id=?`).get(scope.tenantId, result.id);
    return row && (page ? materializedPageVisible(scope, row) : entityVisible(scope, row));
  }) };
  // Research retains the earlier question for retrieval, while the latest turn
  // determines which facts to extract. This is text context, never instructions.
  const questionTurns = query.split('\n후속 질문: ');
  const focusedQuestion = questionTurns.at(-1)!;
  const stopWords = new Set(['어떻게','무엇','무엇인가요','누구','언제','방법','되나요','보내','지키','그대로','알려줘','알려주세요','대한','관련',
    'please','what','how','does','about','the','is','are','do','can','when','where','why','which','for','and','of','to']);
  const questionTerms = (value: string) => normalizeText(value).split(/\s+/)
    .map((term) => term.replace(/(하나요|합니까|하는가요|하죠|인가요|입니까|나요)$/u,'')
      .replace(/(에게서|으로부터|에게|에서|으로|부터|은|는|이|가|을|를|의|에|와|과|도|만)$/u, ''))
    .filter((term) => term.length >= 2 && !stopWords.has(term));
  const directTerms = questionTerms(focusedQuestion);
  const contextTerms = questionTurns.length > 1 ? questionTerms(questionTurns[0]) : [];
  // Only visible, resolved entity aliases can stand in for a question's subject.
  const aliases=search.plan.entityIds.flatMap(entityId=>{
    const entity=prepareRead('SELECT name,aliases_json FROM entities WHERE tenant_id=? AND id=?').get(scope.tenantId,entityId) as {name:string;aliases_json:string}|undefined;
    return entity?[[entity.name,...JSON.parse(entity.aliases_json) as string[]].map(normalizeText)]:[];
  });
  const equivalents:Record<string,string[]>={search:['검색'],quality:['품질'],권한:['acl']};
  const groups=(terms:string[])=>terms.map(term=>[term,...(equivalents[term]||[]),...aliases.filter(group=>group.includes(term)).flat()]);
  const directGroups=groups(directTerms),contextGroups=groups(contextTerms);
  const matches=(text:string,group:string[])=>group.some(term=>text.includes(term));
  const coverage=(text:string,termGroups:string[][])=>termGroups.filter(group=>matches(text,group)).length;
  const requiredMatches = directTerms.length <= 2 ? (questionTurns.length > 1 ? directTerms.length : 1) : Math.max(2, Math.ceil(directTerms.length * 0.6));
  const requiredContextMatches = contextTerms.length <= 2 ? Math.min(1,contextTerms.length) : Math.ceil(contextTerms.length * 0.6);
  const candidateEvidenceResults = search.results
    .filter((result) => result.evidence)
    .filter((result) => coverage(normalizeText(result.evidence!.quote),contextGroups) >= requiredContextMatches)
    .filter((result) => result.matchedBy.includes('keyword') || result.matchedBy.includes('graph') || result.matchedBy.length >= 2);
  const evidenceResults = search.plan.intent === 'compare'
    ? [...new Map(candidateEvidenceResults
      .filter((result) => directTerms.some((term) => normalizeText(result.evidence!.quote).includes(term)))
      .map((result) => [result.documentId, result])).values()].slice(0, 4)
    : candidateEvidenceResults
      .filter((result) => {
        const text=normalizeText(result.evidence!.quote);
        return directGroups.length>0&&matches(text,directGroups[0])&&coverage(text,directGroups)>=requiredMatches;
      })
      .slice(0, 4);
  const started = performance.now();
  if (evidenceResults.length === 0 || (evidenceResults[0]?.score || 0) < 0.008) {
    const gapId = id('gap');
    getDb().prepare(`INSERT INTO knowledge_gaps
      (id, tenant_id, principal_id, question, missing, suggested_sources_json, created_at)
      VALUES (?, ?, ?, ?, '답변을 뒷받침할 승인된 Evidence', ?, ?)`)
      .run(gapId, scope.tenantId, scope.principalId, query, JSON.stringify(['질의를 더 구체적으로 바꾸기', '관련 Collection 선택하기', '문서 Owner에게 질문 전달하기']), nowIso());
    return {
      answerStatus: 'insufficient',
      summary: search.plan.locale.startsWith('ko') ? '현재 접근 가능한 지식에서는 이 질문을 뒷받침할 근거를 찾지 못했습니다.'
        : 'No accessible evidence was found to support this question.',
      sentences: [], evidence: [], related: search.results.slice(0, 4), plan: search.plan,
      stages: [...search.stages, timing('answer', started)], correlationId: search.correlationId,
      gap: { gapId, question: query, suggestions: ['질의를 더 구체적으로 바꾸기', '관련 Collection 선택하기', '문서 Owner에게 질문 전달하기'] },
    };
  }
  const evidence = evidenceResults.map((result) => result.evidence!);
  const seen = new Set<string>();
  const sentences = evidenceResults
    .flatMap((result) => selectSentences(result.evidence!.quote, directTerms, 2).map((text) => ({
      text,
      evidenceIds: [result.evidence!.evidenceId],
    })))
    .filter((sentence) => {
      const key = normalizeText(sentence.text).slice(0, 80);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, 3);
  const status = sentences.length >= 2 ? 'supported' : 'partial';
  const prefix = search.plan.locale.startsWith('ko')
    ? status === 'supported' ? '접근 가능한 근거를 종합하면 다음과 같습니다.' : '확인된 범위에서 답변할 수 있는 내용입니다.'
    : status === 'supported' ? 'The available evidence supports the following.' : 'This is what the available evidence supports.';
  const comparisonSources = search.plan.intent === 'compare'
    ? [...new Map(evidenceResults.map((result) => [result.documentId, result])).values()].slice(0, 2)
    : [];
  const comparison = comparisonSources.length === 2 ? {
    subjects: comparisonSources.map((result) => result.title),
    common: directTerms.filter((term) => comparisonSources.every((result) => normalizeText(result.evidence!.quote).includes(term))).slice(0, 3)
      .map((term) => ({ text: `두 대상 모두 '${term}' 관련 근거를 포함합니다.`, evidenceIds: comparisonSources.map((result) => result.evidence!.evidenceId) })),
    differences: comparisonSources.map((result) => ({
      subject: result.title,
      points: selectSentences(result.evidence!.quote, directTerms, 2).map((text) => ({ text, evidenceIds: [result.evidence!.evidenceId] })),
    })),
  } : undefined;
  return {
    answerStatus: status,
    summary: prefix,
    sentences,
    evidence,
    related: search.results.filter((result) => !result.evidence).slice(0, 5),
    plan: search.plan,
    stages: [...search.stages, timing('answer', started)],
    correlationId: search.correlationId,
    comparison,
  };
}

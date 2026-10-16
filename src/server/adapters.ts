import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { getDb } from './db.js';
import { modelSelection } from './model-selection.js';
import { codexModelAdapter, httpModelAdapter, httpVectorIndexAdapter } from './providers.js';
import { analyzeImpact, findPath, getGraph } from './graph.js';
import { answerFromSearch, answerQuestion, searchKnowledge } from './search.js';
import {searchKnowledgeAsync} from './search-service.js';
import type {
  AnswerResponse,
  EffectiveScope,
  GraphEdge,
  GraphNode,
  ImpactOptions,
  Principal,
  SearchResponse,
} from '../shared/types.js';

export type JsonRecord = Record<string, unknown>;

export interface SearchAdapterOptions {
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
  offset?: number;
  locale?: string;
  noCache?: boolean;
  diagnostics?: boolean;
}

export interface GraphAdapterOptions {
  rootId?: string;
  rootIds?: string[];
  depth?: number;
  relationTypes?: string[];
  nodeTypes?: string[];
  maxNodes?: number;
  direction?: 'in' | 'out' | 'both';
  asOf?: string;
}

export interface GraphView {
  nodes: GraphNode[];
  edges: GraphEdge[];
  truncated: boolean;
}

export type ImpactAnalysis = ReturnType<typeof analyzeImpact>;
export type GraphPath = ReturnType<typeof findPath>;

export interface ModelAdapter {
  answer(query: string, scope: EffectiveScope, options?: SearchAdapterOptions): AnswerResponse | Promise<AnswerResponse>;
  structured?: StructuredModelAdapter;
}

/** Server-owned schemas and pinned model revisions; callers must validate the returned JSON. */
export interface StructuredModelBinding { model_id: string; revision: string; selection_revision?: number }
export interface StructuredModelRequest {
  name: string;
  schema: JsonRecord;
  messages: Array<{role: 'system' | 'user'; content: string}>;
  maxTokens: number;
  signal?: AbortSignal;
}
export interface StructuredModelAdapter {
  binding(scope: EffectiveScope, modelId?: string): StructuredModelBinding;
  generate(scope: EffectiveScope, binding: StructuredModelBinding, request: StructuredModelRequest): Promise<string>;
}

export interface VectorIndexAdapter {
  search(query: string, scope: EffectiveScope, options?: SearchAdapterOptions): SearchResponse | Promise<SearchResponse>;
}

export interface GraphStoreAdapter {
  getGraph(scope: EffectiveScope, options?: GraphAdapterOptions): GraphView;
  analyzeImpact(scope: EffectiveScope, rootId: string, depth?: number,options?:ImpactOptions): ImpactAnalysis;
  findPath(scope: EffectiveScope, sourceId: string, targetId: string, maxDepth?: number): GraphPath;
}

export interface StoredObjectMetadata {
  key: string;
  bytes: number;
  updatedAt: string;
}

export interface ObjectWriteOptions {
  overwrite?: boolean;
}

export interface ObjectStoreAdapter {
  exists(key: string): boolean;
  read(key: string): Buffer;
  write(key: string, content: Buffer | string, options?: ObjectWriteOptions): StoredObjectMetadata;
  list(prefix?: string): StoredObjectMetadata[];
}

export interface AgentRuntimeAdapter {
  handleMcp(body: JsonRecord, principal: Principal, scope: EffectiveScope): Promise<JsonRecord>;
}

export interface AdapterMap {
  model: ModelAdapter;
  vectorIndex: VectorIndexAdapter;
  graphStore: GraphStoreAdapter;
  objectStore: ObjectStoreAdapter;
  agentRuntime: AgentRuntimeAdapter;
}

export type AdapterKind = keyof AdapterMap;
export type AdapterSelections = { [Kind in AdapterKind]: string };

function assertAdapterName(name: string): void {
  if (!name || name.trim() !== name) throw new TypeError('Adapter names must be non-empty and trimmed.');
}

/**
 * Registry entries are addressed by both kind and name. The selected names are
 * initialized from configuration, while select() and override() return cleanup
 * functions so tests can substitute an implementation without leaking state.
 */
export class AdapterRegistry {
  private readonly entries = new Map<AdapterKind, Map<string, unknown>>();
  private readonly selections: AdapterSelections;

  constructor(selections: AdapterSelections) {
    this.selections = { ...selections };
  }

  register<Kind extends AdapterKind>(
    kind: Kind,
    name: string,
    adapter: AdapterMap[Kind],
    options: { replace?: boolean } = {},
  ): () => void {
    assertAdapterName(name);
    const entries = this.entriesFor(kind);
    if (entries.has(name) && !options.replace) {
      throw new Error(`Adapter is already registered: ${kind}:${name}`);
    }
    const previous = entries.get(name);
    const hadPrevious = entries.has(name);
    entries.set(name, adapter);
    let active = true;
    return () => {
      if (!active || entries.get(name) !== adapter) return;
      active = false;
      if (hadPrevious) entries.set(name, previous);
      else entries.delete(name);
    };
  }

  resolve<Kind extends AdapterKind>(kind: Kind, name = this.selections[kind]): AdapterMap[Kind] {
    const adapter = this.entriesFor(kind).get(name);
    if (!adapter) throw new Error(`Adapter is not registered: ${kind}:${name}`);
    return adapter as AdapterMap[Kind];
  }

  selectedName<Kind extends AdapterKind>(kind: Kind): string {
    return this.selections[kind];
  }

  registeredNames(kind: AdapterKind): string[] {
    return [...this.entriesFor(kind).keys()].sort();
  }

  select<Kind extends AdapterKind>(kind: Kind, name: string): () => void {
    assertAdapterName(name);
    if (!this.entriesFor(kind).has(name)) throw new Error(`Adapter is not registered: ${kind}:${name}`);
    const previous = this.selections[kind];
    this.selections[kind] = name;
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      this.selections[kind] = previous;
    };
  }

  override<Kind extends AdapterKind>(kind: Kind, name: string, adapter: AdapterMap[Kind]): () => void {
    const unregister = this.register(kind, name, adapter, { replace: true });
    const restoreSelection = this.select(kind, name);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      restoreSelection();
      unregister();
    };
  }

  private entriesFor(kind: AdapterKind): Map<string, unknown> {
    let entries = this.entries.get(kind);
    if (!entries) {
      entries = new Map<string, unknown>();
      this.entries.set(kind, entries);
    }
    return entries;
  }
}

const configuredAdapterNames: AdapterSelections = config.adapterNames;
export const adapterRegistry = new AdapterRegistry(configuredAdapterNames);

export function tenantAdapterName(tenantId: string, kind: 'model' | 'vectorIndex'): string {
  const selection = modelSelection(tenantId, kind === 'model' ? 'llm' : 'embedding');
  if (selection.mode === 'server') return adapterRegistry.selectedName(kind);
  if (selection.mode === 'builtin') return 'builtin';
  const model = getDb().prepare('SELECT endpoint FROM model_registry WHERE tenant_id=? AND id=?')
    .get(tenantId, selection.model_id!);
  return kind === 'model' && model?.endpoint === 'codex://local' ? 'codex' : 'http';
}
export function resolveTenantAdapter<Kind extends 'model' | 'vectorIndex'>(kind: Kind, scope: EffectiveScope): AdapterMap[Kind] {
  return adapterRegistry.resolve(kind, tenantAdapterName(scope.tenantId, kind));
}

export const builtinModelAdapter: ModelAdapter = {
  answer(query, scope, options = {}) {
    if (tenantAdapterName(scope.tenantId, 'vectorIndex') !== 'builtin') {
      return Promise.resolve(resolveTenantAdapter('vectorIndex', scope).search(query, scope, { ...options, limit: 8 }))
        .then(search => answerFromSearch(query, scope, search));
    }
    if (config.searchWorkers) return searchKnowledgeAsync(query, scope, {...options, limit: 8}).then(search => answerFromSearch(query, scope, search));
    return answerQuestion(query, scope, options);
  },
};

export const builtinVectorIndexAdapter: VectorIndexAdapter = {
  search(query, scope, options = {}) {
    return config.searchWorkers ? searchKnowledgeAsync(query, scope, options) : searchKnowledge(query, scope, options);
  },
};

export const builtinGraphStoreAdapter: GraphStoreAdapter = {
  getGraph(scope, options = {}) {
    return getGraph(scope, options);
  },
  analyzeImpact(scope, rootId, depth,options) {
    return analyzeImpact(scope, rootId, depth,options);
  },
  findPath(scope, sourceId, targetId, maxDepth) {
    return findPath(scope, sourceId, targetId, maxDepth);
  },
};

function objectKey(key: string, allowEmpty = false): string {
  if (typeof key !== 'string' || (!allowEmpty && key.length === 0) || key.includes('\0')) {
    throw new TypeError('Object keys must be valid relative paths.');
  }
  if (path.isAbsolute(key)) throw new TypeError('Object keys must be relative paths.');
  const normalized = key.replaceAll('\\', '/').replace(/^\.\//u, '').replace(/\/$/u, '');
  if ((!allowEmpty && normalized.length === 0) || normalized === '..' || normalized.startsWith('../')) {
    throw new TypeError('Object keys must remain within the object store.');
  }
  return normalized;
}

function absoluteObjectPath(key: string, allowEmpty = false): string {
  const root = path.resolve(config.objectStorePath);
  const absolute = path.resolve(root, objectKey(key, allowEmpty));
  if (absolute !== root && !absolute.startsWith(`${root}${path.sep}`)) {
    throw new TypeError('Object keys must remain within the object store.');
  }
  return absolute;
}

function objectMetadata(absolute: string): StoredObjectMetadata {
  const stats = fs.statSync(absolute);
  return {
    key: path.relative(path.resolve(config.objectStorePath), absolute).replaceAll('\\', '/'),
    bytes: stats.size,
    updatedAt: stats.mtime.toISOString(),
  };
}

function listStoredFiles(root: string): string[] {
  if (!fs.existsSync(root)) return [];
  const stats = fs.statSync(root);
  if (stats.isFile()) return [root];
  return fs.readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
    if (entry.isSymbolicLink()) return [];
    const absolute = path.join(root, entry.name);
    return entry.isDirectory() ? listStoredFiles(absolute) : entry.isFile() ? [absolute] : [];
  });
}

export const builtinObjectStoreAdapter: ObjectStoreAdapter = {
  exists(key) {
    return fs.existsSync(absoluteObjectPath(key));
  },
  read(key) {
    return fs.readFileSync(absoluteObjectPath(key));
  },
  write(key, content, options = {}) {
    const absolute = absoluteObjectPath(key);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, content, { flag: options.overwrite === false ? 'wx' : 'w' });
    return objectMetadata(absolute);
  },
  list(prefix = '') {
    return listStoredFiles(absoluteObjectPath(prefix, true))
      .map(objectMetadata)
      .sort((a, b) => a.key.localeCompare(b.key));
  },
};

export type AgentRuntimeHandler = AgentRuntimeAdapter['handleMcp'];

let builtinAgentRuntimeHandler: AgentRuntimeHandler | undefined;

export function bindBuiltinAgentRuntime(handler: AgentRuntimeHandler): () => void {
  const previous = builtinAgentRuntimeHandler;
  builtinAgentRuntimeHandler = handler;
  let active = true;
  return () => {
    if (!active || builtinAgentRuntimeHandler !== handler) return;
    active = false;
    builtinAgentRuntimeHandler = previous;
  };
}

export const builtinAgentRuntimeAdapter: AgentRuntimeAdapter = {
  async handleMcp(body, principal, scope) {
    if (!builtinAgentRuntimeHandler) throw new Error('The builtin agent runtime has not been bound.');
    return builtinAgentRuntimeHandler(body, principal, scope);
  },
};

adapterRegistry.register('model', 'builtin', builtinModelAdapter);
adapterRegistry.register('model', 'http', httpModelAdapter);
adapterRegistry.register('model', 'codex', codexModelAdapter);
adapterRegistry.register('vectorIndex', 'http', httpVectorIndexAdapter);
adapterRegistry.register('vectorIndex', 'builtin', builtinVectorIndexAdapter);
adapterRegistry.register('graphStore', 'builtin', builtinGraphStoreAdapter);
adapterRegistry.register('objectStore', 'builtin', builtinObjectStoreAdapter);
adapterRegistry.register('agentRuntime', 'builtin', builtinAgentRuntimeAdapter);

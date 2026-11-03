import { execFile } from 'node:child_process';
import path from 'node:path';
import { config } from './config.js';
import { definitionName, definitionSources, ontologyConnections, type Definition, type Vocabulary, type GraphifyInput, type GraphifyVisualization } from '../shared/ontology-graph.js';
import type { KnowledgePackGraph } from '../shared/knowledge-pack-graph.js';

export class GraphifyError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
}
const label = (item: Definition) => typeof item === 'string' ? item : String(item.label ?? item.title ?? definitionName(item));
let active = 0;

export function graphifyInput(vocabulary: Vocabulary, pack: { id: string; name: string; version: string }) {
  const classes = [...new Map((vocabulary.classes || []).map(item => [definitionName(item), item])).values()];
  if (!classes.length || classes.length > 500) throw new GraphifyError(422, 'GRAPHIFY_NODE_LIMIT', '그래프에는 1~500개의 종류가 필요합니다. 더 작은 자료팩을 선택하세요.');
  let connections: ReturnType<typeof ontologyConnections>;
  try { connections = ontologyConnections(vocabulary, 5000); }
  catch { throw new GraphifyError(422, 'GRAPHIFY_EDGE_LIMIT', '연결이 5,000개를 넘습니다. 자료팩의 종류와 관계 범위를 줄이세요.'); }
  const linked = new Set(connections.map(edge => edge.definition));
  const source = `ontology/${pack.id}`;
  return {
    directed: true as const, multigraph: true as const,
    graph: { name: pack.name, package_id: pack.id, ontology_version: pack.version, source: 'registered_ontology', schema_version: 2 },
    nodes: classes.map(item => ({ id: definitionName(item), label: label(item), file_type: 'ontology', source_file: source,
      description: typeof item === 'string' ? '' : String(item.description ?? item.comment ?? ''),
      properties: (vocabulary.properties || []).filter(property => !definitionSources(property).length || definitionSources(property).includes(definitionName(item)))
        .map(property => ({ name: definitionName(property), label: label(property), description: typeof property === 'string' ? '' : String(property.description ?? ''), value_type: typeof property === 'string' ? '' : String(property.value_type ?? '') })) })),
    links: connections.map((edge, index) => {
      const definition = typeof edge.definition === 'string' ? {} : edge.definition;
      return { source: edge.source, target: edge.target, key: String(index), relation: label(edge.definition),
        relation_type: definitionName(edge.definition), description: String(definition.description ?? definition.comment ?? ''),
        inverse_label: String(definition.inverse_label ?? ''),
        allow_self: ['DEPENDS_ON', 'PART_OF'].includes(definitionName(edge.definition).toLocaleUpperCase()) || definition.allow_self === false || definition.disallow_self === true ? false : undefined,
        confidence: 'EXTRACTED', source_file: source };
    }),
    unlinked_relations: (vocabulary.relation_types || []).filter(item => !linked.has(item)).length,
  };
}

export function knowledgePackGraphifyInput(data: KnowledgePackGraph): GraphifyInput {
  if (!data.packs.length || data.packs.length > 500) throw new GraphifyError(422, 'GRAPHIFY_NODE_LIMIT', '전체 그래프에는 접근 가능한 활성 지식팩 1~500개가 필요합니다.');
  if (data.connections.length > 5000) throw new GraphifyError(422, 'GRAPHIFY_EDGE_LIMIT', '지식팩 연결이 5,000개를 넘습니다.');
  return {
    directed: true, multigraph: true, unlinked_relations: 0,
    graph: { name: '전체 지식팩 연결', source: 'knowledge_pack_connections', schema_version: 1 },
    nodes: data.packs.map(pack => ({ id: pack.id, label: pack.name, description: pack.description,
      file_type: 'knowledge_pack', source_file: `ontology/${pack.id}`, document_count: pack.document_count, version: pack.version })),
    links: data.connections.map(edge => ({ ...edge, key: edge.id,
      relation: edge.type === 'document_reference' ? `문서 참조 ${edge.count}건` : `공통 개념명 ${edge.count}개`,
      relation_type: edge.type, directed: edge.type === 'document_reference', confidence: 'EXTRACTED',
      description: edge.type === 'document_reference'
        ? '현재 원문에 명시된 다른 지식팩 문서 참조입니다. 같은 문서 쌍은 한 번만 셉니다.'
        : '양쪽의 현재 문서에서 같은 개념명을 다룹니다. 명칭의 일치이며 동일 개체나 인과관계를 뜻하지 않습니다.',
      source_file: 'knowledge-packs' })),
  };
}

export async function renderOntologyGraph(input: GraphifyInput, signal?: AbortSignal): Promise<GraphifyVisualization> {
  const payload = JSON.stringify(input);
  if (Buffer.byteLength(payload) > 2 * 1024 * 1024) throw new GraphifyError(422, 'GRAPHIFY_INPUT_LIMIT', '그래프 정의가 너무 큽니다. 자료팩의 범위를 줄이세요.');
  if (active >= 2) throw new GraphifyError(429, 'GRAPHIFY_BUSY', '다른 그래프를 그리고 있습니다. 잠시 후 다시 시도하세요.');
  if (signal?.aborted) throw new GraphifyError(499, 'GRAPHIFY_CANCELLED', '그래프 그리기를 취소했습니다.');
  active++;
  try {
    return await new Promise<GraphifyVisualization>((resolve, reject) => {
      // Pass only the authorized graph, without model credentials or database paths.
      const env = Object.fromEntries(['PATH', 'Path', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR', 'LANG'].flatMap(key => process.env[key] ? [[key, process.env[key]!]] : []));
      const child = execFile(config.graphifyPython, ['-I', path.join(config.rootDir, 'addons/graphify/render.py')],
        { timeout: 20_000, maxBuffer: 12 * 1024 * 1024, windowsHide: true, env, signal }, (error, stdout) => {
          if (error) {
            reject(new GraphifyError(503, 'GRAPHIFY_UNAVAILABLE', '그래프를 생성하지 못했습니다. 관리자가 Graphify 설치와 실행 상태를 확인한 후 다시 시도하세요.'));
            return;
          }
          try {
            const result = JSON.parse(stdout) as GraphifyVisualization;
            if (typeof result.html !== 'string' || !result.html.startsWith('<!DOCTYPE html>') || result.version !== '0.9.92'
              || result.graph.nodes.length !== input.nodes.length || result.graph.links.length !== input.links.length) throw new Error('Invalid graph output');
            resolve(result);
          } catch { reject(new GraphifyError(502, 'GRAPHIFY_OUTPUT_INVALID', '그래프 생성 결과를 확인하지 못했습니다. 다시 시도하세요.')); }
        });
      child.stdin?.on('error', () => undefined);
      child.stdin?.end(payload);
    });
  } finally { active--; }
}

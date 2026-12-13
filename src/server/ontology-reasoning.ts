import { execFile } from 'node:child_process';
import path from 'node:path';
import { config } from './config.js';
import { OntologyError } from './ontology.js';
import type { ontologyJsonLd } from './ontology-jsonld.js';
import { reasoningPredicates, type OntologyReasoning } from '../shared/ontology-reasoning.js';

type Analysis = Omit<OntologyReasoning, 'ontology_version'>;
let active = 0;

export async function analyzeOntology(file: ReturnType<typeof ontologyJsonLd>): Promise<Analysis> {
  if (active >= 2) throw new OntologyError(429, 'OWL_BUSY', '다른 분석이 진행 중입니다. 잠시 후 다시 시도하세요.');
  const payload = JSON.stringify(file);
  if (Buffer.byteLength(payload) > 2 * 1024 * 1024)
    throw new OntologyError(422, 'OWL_INPUT_LIMIT', '분석할 정의가 2 MiB를 초과합니다.');
  active++;
  try {
    const output = await runWorker(payload);
    const names = new Set(file['@graph'].map(node => node['paikp:name']).filter(name => typeof name === 'string'));
    return parseAnalysis(output, names);
  } finally { active--; }
}

function runWorker(payload: string) {
  return new Promise<string>((resolve, reject) => {
    const child = execFile(config.owlPython, ['-I', path.join(config.rootDir, 'addons/owl/ontology.py'), 'analyze'],
      { env: { SystemRoot: process.env.SystemRoot, LANG: 'C.UTF-8' }, windowsHide: true,
        timeout: 32_000, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024 }, (error, stdout) => {
        if (error?.code === 65) reject(new OntologyError(422, 'OWL_INPUT_INVALID',
          '저장된 정의의 형식과 크기를 확인하세요. 추론 입력은 10,000개 삼중항 이내여야 합니다.'));
        else if (error) reject(new OntologyError(503, 'OWL_UNAVAILABLE',
          'OWL RL을 실행할 수 없습니다. 관리자가 npm run owl:install 명령으로 설치하고 실행 상태를 확인하세요.'));
        else resolve(stdout);
      });
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(payload);
  });
}

function parseAnalysis(output: string, names: Set<string>): Analysis {
  try {
    const { inferred, warnings, truncated }: Analysis = JSON.parse(output);
    if (typeof truncated === 'boolean'
      && Array.isArray(warnings) && warnings.length <= 20 && warnings.every(w => typeof w === 'string' && w.length <= 900)
      && Array.isArray(inferred) && inferred.length <= 200
      && inferred.every(edge => names.has(edge.source) && names.has(edge.target)
        && edge.source !== edge.target && reasoningPredicates.includes(edge.predicate))) {
      return { inferred: inferred.map(({ source, predicate, target }) => ({ source, predicate, target })), warnings, truncated };
    }
  } catch { /* Discard worker diagnostics and malformed JSON. */ }
  throw new OntologyError(502, 'OWL_OUTPUT_INVALID', 'OWL RL 분석 결과를 확인할 수 없습니다.');
}

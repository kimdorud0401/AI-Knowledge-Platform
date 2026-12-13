import { isDeepStrictEqual } from 'node:util';
import { definitionName, relationEndpointTypes } from '../shared/ontology-graph.js';
import type { EffectiveScope } from '../shared/types.js';
import type { ImportDefinitions, ImportPreview } from '../shared/ontology-import.js';
import { sha256 } from './id.js';
import { transaction } from './db.js';
import type { RequestContext } from './http/context.js';
import {
  assertOntologyState, CORE_CLASSES, CORE_RELATION_TYPES, getReadOnlyOntology, itemKey,
  normalizeOntologyExtensionInput, OntologyError, ontologyImportTarget, proposeOntologyExtension,
} from './ontology.js';
import { readablePackCollection } from './ontology-neighborhood.js';
import { readPortableOntology } from './ontology-portable.js';
import { readStandardOntology } from './ontology-standard.js';

const kinds = ['classes', 'properties', 'relation_types', 'constraints'] as const;

function checkDepth(value: unknown, depth = 1): void {
  if (!value || typeof value !== 'object') return;
  if (depth > 64) throw new OntologyError(422, 'INVALID_ONTOLOGY_IMPORT', 'JSON-LD 중첩은 64단계로 제한됩니다.');
  for (const child of Object.values(value)) checkDepth(child, depth + 1);
}

export async function readOntologyImport(scope: EffectiveScope, body: Record<string, unknown>, submit: boolean) {
  const { package_id, document, preview_id } = body ?? {};
  const allowed = submit ? ['package_id', 'document', 'preview_id'] : ['package_id', 'document'];
  if (typeof package_id !== 'string' || !package_id || package_id !== package_id.trim() || package_id.length > 200
    || !document || typeof document !== 'object' || Object.keys(body).some(key => !allowed.includes(key))
    || (submit && (typeof preview_id !== 'string' || !preview_id)))
    throw new OntologyError(400, 'INVALID_ARGUMENT', '지식팩과 가져올 파일, 미리보기 식별자를 확인하세요.');
  readablePackCollection(scope, package_id);
  checkDepth(document);
  if (Buffer.byteLength(JSON.stringify(document)) > 2 * 1024 * 1024)
    throw new OntologyError(413, 'ONTOLOGY_IMPORT_TOO_LARGE', '최대 2 MiB까지 가져올 수 있습니다.');
  const portable = readPortableOntology(document);
  const incoming = portable ?? await readStandardOntology(document);
  if (kinds.some(kind => incoming.definitions[kind].length)) {
    const { classes, properties, relation_types, constraints } = incoming.definitions;
    normalizeOntologyExtensionInput({ scope_type: 'package', package_id, classes, properties, relation_types, constraints });
  }
  return { packageId: package_id, document, incoming, previewId: preview_id, portable: !!portable };
}

type ParsedImport = Awaited<ReturnType<typeof readOntologyImport>>;

export function previewOntologyImport(scope: EffectiveScope, { packageId, document, incoming, portable }: ParsedImport): ImportPreview {
  const collectionId = readablePackCollection(scope, packageId);
  const current = getReadOnlyOntology(scope.tenantId, packageId);
  const definitions: ImportDefinitions = { classes: [], properties: [], relation_types: [], constraints: [] };
  const conflicts: string[] = [];
  let unchanged = 0;
  let skippedCore = false;
  for (const kind of kinds) {
    const existing = new Map(current[kind].map(item => [itemKey(item).toLocaleUpperCase(), item]));
    for (const item of incoming.definitions[kind]) {
      const name = itemKey(item);
      if (!portable && typeof item === 'object' && String(item.iri).startsWith('urn:paikp:ontology:')
        && ((kind === 'classes' && CORE_CLASSES.some(core => core === name))
          || (kind === 'relation_types' && CORE_RELATION_TYPES.some(core => core === name)))) {
        skippedCore = true;
        continue;
      }
      const key = name.toLocaleUpperCase();
      const previous = existing.get(key);
      if (previous === undefined) {
        existing.set(key, item);
        definitions[kind].push(item);
      } else if (isDeepStrictEqual(previous, item)) unchanged++;
      else conflicts.push(kind + ': ' + name);
    }
  }
  const next = { ...current.extension_state };
  for (const kind of kinds) next[kind] = [...next[kind], ...definitions[kind]];
  const declared = new Set([...CORE_CLASSES, ...next.classes.map(item => definitionName(item).trim())]);
  for (const constraint of definitions.constraints) {
    if (typeof constraint === 'string') continue;
    const { sources, targets } = relationEndpointTypes(constraint);
    for (const name of [...sources, ...targets]) {
      if (!declared.has(name))
        throw new OntologyError(422, 'INVALID_ONTOLOGY_IMPORT', '선언되지 않은 제약 대상 클래스: ' + name);
    }
  }
  assertOntologyState(next);
  const warnings = [...incoming.warnings];
  if (skippedCore) warnings.push('기존 표준 내보내기의 기본 어휘는 대상의 정의를 유지합니다.');
  const version = current.version;
  const preview_id = sha256(JSON.stringify([scope.tenantId, scope.principalId, collectionId, packageId, version, document]));
  return { ...incoming, warnings, package_id: packageId, version, preview_id, definitions, conflicts, unchanged };
}

export function submitOntologyImport({ principal, scope, correlationId }: RequestContext, input: ParsedImport) {
  return transaction(() => {
    const preview = previewOntologyImport(scope, input);
    if (preview.preview_id !== input.previewId || preview.conflicts.length
      || !kinds.some(kind => preview.definitions[kind].length))
      throw new OntologyError(409, 'ONTOLOGY_IMPORT_CONFLICT', '변경 사항과 충돌을 다시 검토하세요.');
    return proposeOntologyExtension(scope.tenantId, principal, {
      scope_type: 'package', package_id: preview.package_id, description: 'JSON-LD 온톨로지 가져오기',
      ...preview.definitions,
    }, correlationId, ontologyImportTarget(scope.tenantId, input.packageId));
  });
}

import { typeLabels } from './labels';
import {ontologyPropertyTypes} from '../shared/ontology-property-types';
import { diagnoseCycles, definitionName, directParents, listValue, type Definition, type DefinitionKind, type Vocabulary } from '../shared/ontology-graph';
export { definitionName, directParents, listValue, type Definition, type DefinitionKind, type Vocabulary } from '../shared/ontology-graph';

export const kindLabels: Record<DefinitionKind, string> = { classes: '지식 종류', properties: '설명 항목', relation_types: '관계', constraints: '입력 규칙' };
const labels = { ...typeLabels, Organization: '조직', Product: '제품', Task: '작업', Event: '사건', Workflow: '업무 흐름' };
export const definitionLabel = (item: Definition): string => typeof item === 'string' ? labels[item as keyof typeof labels] || item : String(item.label ?? item.title ?? labels[definitionName(item) as keyof typeof labels] ?? definitionName(item));
export function supportsRequiredFields(original?: Definition): boolean {
  if (!original) return true;
  return typeof original === 'object' && !original.schema && !original.json_schema && !original.relation_type && !original.relationType
    && Boolean(original.entity_type) && Array.isArray(original.required_properties);
}
export const relationKey = (item: Definition) => definitionName(item).trim().toLocaleUpperCase();
const references = (value: unknown) => listValue(value).map(name => name.trim()).filter(Boolean);

export interface EditorDraft {
  kind: DefinitionKind; original?: Definition; name: string; label: string; description: string; aliases: string;
  disjointWith: string[];
  inverseOf: string; symmetric: boolean; transitive: boolean; propertyChain: [string, string];
  minCount: string; maxCount: string; acyclic: boolean; conflictsWith: string[];
  parents: string[]; sources: string[]; targets: string[]; required: boolean; requiredFields: string[]; reason: string; removing: boolean; preview: boolean;
  valueType: string; nullable: boolean;
}
export function newDraft(kind: DefinitionKind = 'classes', original?: Definition): EditorDraft {
  const item = typeof original === 'object' ? original : {};
  const chain = listValue(item.propertyChain);
  return { kind, original, name: original ? definitionName(original) : `${({ classes: 'Concept', properties: 'field', relation_types: 'REL', constraints: 'rule' })[kind]}_${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`,
    label: original ? definitionLabel(original) : '', description: String(item.description ?? item.comment ?? ''), aliases: listValue(item.aliases).join(', '),
    parents: directParents(item), disjointWith: references(item.disjointWith),
    inverseOf: String(item.inverseOf ?? '').trim(), symmetric: item.symmetric === true, transitive: item.transitive === true,
    propertyChain: [chain[0]?.trim() ?? '', chain[1]?.trim() ?? ''],
    minCount: String(item.minCount ?? ''), maxCount: String(item.maxCount ?? ''),
    acyclic: kind === 'relation_types' && diagnoseCycles(original ?? ''), conflictsWith: references(item.conflictsWith),
    sources: listValue(item.domain ?? item.source_types ?? item.sourceTypes ?? item.source_type ?? item.entity_types ?? item.entity_type ?? item.class ?? item.class_name),
    targets: listValue(item.range ?? item.target_types ?? item.targetTypes ?? item.target_type), required: item.required === true,
    valueType:String(item.value_type ?? ''),nullable:item.nullable===true,
    requiredFields: listValue(item.required_properties ?? (Array.isArray(item.required) ? item.required : undefined)), reason: '', removing: false, preview: false };
}
export function draftDefinition(draft: EditorDraft): Record<string, unknown> {
  // Preserve extension-specific metadata and validation rules when editing ordinary fields.
  const existing = (draft.kind === 'classes' || draft.kind === 'relation_types') && typeof draft.original === 'object'
    ? newDraft(draft.kind, draft.original) : undefined;
  const item: Record<string, unknown> = { ...(typeof draft.original === 'object' ? draft.original : {}) };
  if (!existing) item.name = draft.name;
  if (draft.label !== existing?.label) item.label = draft.label.trim();
  if (draft.description !== existing?.description) item.description = draft.description.trim();
  if (draft.aliases !== existing?.aliases) item.aliases = draft.aliases.split(/[,\n]/u).map((s) => s.trim()).filter(Boolean);
  if (draft.kind === 'classes' && JSON.stringify(draft.parents) !== JSON.stringify(existing?.parents)) {
    if (draft.parents.length) item.subClassOf = draft.parents;
    else delete item.subClassOf;
  }
  if (draft.kind === 'classes' && JSON.stringify(draft.disjointWith) !== JSON.stringify(existing?.disjointWith)) {
    if (draft.disjointWith.length) item.disjointWith = draft.disjointWith;
    else delete item.disjointWith;
  }
  if (draft.kind === 'properties') {
    item.domain = draft.sources; item.required = draft.required;
    if(draft.valueType) item.value_type=draft.valueType; else delete item.value_type;
    if(draft.nullable) item.nullable=true; else delete item.nullable;
  }
  if (draft.kind === 'relation_types') {
    if (JSON.stringify(draft.sources) !== JSON.stringify(existing?.sources)) item.domain = draft.sources;
    if (JSON.stringify(draft.targets) !== JSON.stringify(existing?.targets)) item.range = draft.targets;
    for (const key of ['minCount', 'maxCount'] as const) {
      if (draft[key] !== '') item[key] = Number(draft[key]);
      else delete item[key];
    }
    for (const key of ['inverseOf', 'symmetric', 'transitive'] as const) {
      if (draft[key] === existing?.[key]) continue;
      if (draft[key]) item[key] = draft[key];
      else delete item[key];
    }
    if (draft.propertyChain.some((name, index) => name !== existing?.propertyChain[index])) {
      if (draft.propertyChain.every(Boolean)) item.propertyChain = draft.propertyChain;
      else delete item.propertyChain;
    }
    if (draft.acyclic !== diagnoseCycles(draft.original ?? draft.name)) item.acyclic = draft.acyclic;
    if (JSON.stringify(draft.conflictsWith) !== JSON.stringify(existing?.conflictsWith)) {
      if (draft.conflictsWith.length) item.conflictsWith = draft.conflictsWith;
      else delete item.conflictsWith;
    }
  }
  if (draft.kind === 'constraints' && supportsRequiredFields(draft.original)) {
    item.target = 'entity'; item.entity_type = draft.sources[0]; item.required_properties = draft.requiredFields;
  }
  return item;
}
export function blockedParents(name: string, classes: Definition[]): Set<string> {
  if (name === 'Entity') return new Set(classes.map(definitionName));
  const children = new Map<string, string[]>();
  for (const item of classes) {
    if (typeof item === 'string') continue;
    for (const parent of directParents(item)) {
      if (!children.has(parent)) children.set(parent, []);
      children.get(parent)!.push(definitionName(item));
    }
  }
  // Set iteration visits newly added descendants once, even in a malformed cycle.
  const blocked = new Set([name]);
  for (const parent of blocked) {
    for (const child of children.get(parent) || []) blocked.add(child);
  }
  return blocked;
}

export function draftError(draft: EditorDraft, effective: Vocabulary): string {
  if (!draft.label.trim()) return '표시 이름을 입력하세요.';
  if (!draft.reason.trim()) return '변경 이유를 입력하세요. 승인자와 다음 담당자에게 전달됩니다.';
  if (draft.original && JSON.stringify((effective[draft.kind] || []).find((item) => definitionName(item) === draft.name)) !== JSON.stringify(draft.original)) return '편집 중 원래 정의가 변경되었습니다. 편집을 취소한 뒤 최신 항목을 다시 선택하세요.';
  if (!draft.original && (effective[draft.kind] || []).some((item) => definitionLabel(item).trim().toLocaleLowerCase() === draft.label.trim().toLocaleLowerCase())) return '같은 이름이 있습니다. 기존 항목을 선택해 수정하세요.';
  if (!draft.removing && draft.kind === 'classes' && draft.parents.length) {
    const classes = effective.classes || [];
    const names = new Set(classes.map(definitionName));
    const missing = draft.parents.filter((name) => !names.has(name));
    if (missing.length) return `등록되지 않은 상위 지식 종류를 해제하세요: ${missing.join(', ')}`;
    const blocked = blockedParents(draft.name, classes);
    if (draft.parents.some((name) => blocked.has(name))) return '순환 상속이 발생합니다. 자기 자신과 하위 종류를 상위 지식 종류에서 해제하세요.';
  }
  if (!draft.removing && draft.kind === 'classes' && draft.disjointWith.length) {
    const names = new Set(effective.classes?.map(definitionName));
    if (draft.disjointWith.some(name => !names.has(name))) return '함께 분류할 수 없는 종류에서 등록되지 않은 종류를 해제하세요.';
    if (draft.disjointWith.some(name => draft.parents.includes(name))) return '상위 지식 종류와 함께 분류할 수 없는 종류가 겹칩니다.';
  }
  if (!draft.removing && ['properties', 'relation_types'].includes(draft.kind) && !draft.sources.length) return '적용할 지식 종류를 하나 이상 선택하세요.';
  if(!draft.removing && draft.kind==='properties' && draft.valueType && !(ontologyPropertyTypes as readonly string[]).includes(draft.valueType)) return '지원하는 값 형식을 선택하세요.';
  if (!draft.removing && draft.kind === 'relation_types') {
    if (!draft.targets.length) return '관계의 도착 지식 종류를 선택하세요.';
    if (relationKey(draft.inverseOf) === relationKey(draft.name)) return '역관계로 자기 자신을 선택할 수 없습니다. 대칭 관계를 선택하세요.';
    if (draft.propertyChain.some(Boolean) && !draft.propertyChain.every(Boolean)) return '관계 조합의 두 관계를 모두 선택하거나 비우세요.';
    const names = new Set(effective.relation_types?.map(relationKey));
    const missing = [draft.inverseOf, ...draft.propertyChain].filter(name => name && !names.has(relationKey(name)));
    if (missing.length) return `추론 규칙에서 등록되지 않은 관계를 해제하세요: ${missing.join(', ')}`;
    if ([draft.minCount, draft.maxCount].some(value => value && (!Number.isSafeInteger(Number(value)) || Number(value) < 0))) {
      return '도착 개체 수는 0 이상의 정수로 입력하세요.';
    }
    if (draft.maxCount && Number(draft.minCount) > Number(draft.maxCount)) return '최소 도착 개체 수가 최대값을 초과합니다.';
  }
  if (!draft.removing && draft.kind === 'constraints' && supportsRequiredFields(draft.original) && (!draft.sources.length || !draft.requiredFields.length)) return '규칙을 적용할 지식 종류와 필수 설명 항목을 선택하세요.';
  return '';
}

export function deletionDependencies(draft: EditorDraft, effective: Vocabulary): string[] {
  const matches = (item: Definition) => draft.kind === 'relation_types'
    ? relationKey(item) === relationKey(draft.name) : definitionName(item) === draft.name;
  const keys = draft.kind === 'classes' ? ['domain', 'range', 'source_types', 'target_types', 'sourceTypes', 'targetTypes', 'source_type', 'target_type', 'entity_types', 'entity_type', 'class', 'class_name']
    : draft.kind === 'properties' ? ['required_properties', 'required'] : draft.kind === 'relation_types' ? ['relation_type', 'relationType'] : [];
  return (Object.keys(kindLabels) as DefinitionKind[]).flatMap((kind) => (effective[kind] || []).filter((item) => typeof item === 'object'
    && !(kind === draft.kind && matches(item)) && (
      draft.kind === 'classes' && directParents(item).includes(draft.name) ||
      kind === 'classes' && draft.kind === kind && references(item.disjointWith).includes(draft.name) ||
      kind === 'relation_types' && draft.kind === kind &&
        [item.conflictsWith, item.inverseOf, item.propertyChain].some(value => references(value).some(matches)) ||
      keys.some((key) => listValue(item[key]).some(matches))
    )).map(definitionLabel));
}

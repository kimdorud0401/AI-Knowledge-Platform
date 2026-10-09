import { typeLabels } from './labels';
import {ontologyPropertyTypes} from '../shared/ontology-property-types';

export type Definition = string | Record<string, unknown>;
export type DefinitionKind = 'classes' | 'properties' | 'relation_types' | 'constraints';
export type Vocabulary = Partial<Record<DefinitionKind, Definition[]>>;
export const kindLabels: Record<DefinitionKind, string> = { classes: '지식 종류', properties: '설명 항목', relation_types: '관계', constraints: '입력 규칙' };
export const definitionName = (item: Definition): string => typeof item === 'string' ? item : String(item.name ?? item.id ?? item.relation_type ?? item.property ?? item.class ?? item.type ?? '');
const labels = { ...typeLabels, Organization: '조직', Product: '제품', Task: '작업', Event: '사건', Workflow: '업무 흐름' };
export const definitionLabel = (item: Definition): string => typeof item === 'string' ? labels[item as keyof typeof labels] || item : String(item.label ?? item.title ?? labels[definitionName(item) as keyof typeof labels] ?? definitionName(item));
export const listValue = (value: unknown): string[] => Array.isArray(value) ? value.map(String) : typeof value === 'string' && value ? [value] : [];
export function supportsRequiredFields(original?: Definition): boolean {
  if (!original) return true;
  return typeof original === 'object' && !original.schema && !original.json_schema && !original.relation_type && !original.relationType
    && Boolean(original.entity_type) && Array.isArray(original.required_properties);
}
export interface EditorDraft {
  kind: DefinitionKind; original?: Definition; name: string; label: string; description: string; aliases: string;
  sources: string[]; targets: string[]; required: boolean; requiredFields: string[]; reason: string; removing: boolean; preview: boolean;
  valueType: string; nullable: boolean;
}
export function newDraft(kind: DefinitionKind = 'classes', original?: Definition): EditorDraft {
  const item = typeof original === 'object' ? original : {};
  return { kind, original, name: original ? definitionName(original) : `${({ classes: 'Concept', properties: 'field', relation_types: 'REL', constraints: 'rule' })[kind]}_${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`,
    label: original ? definitionLabel(original) : '', description: String(item.description ?? item.comment ?? ''), aliases: listValue(item.aliases).join(', '),
    sources: listValue(item.domain ?? item.source_types ?? item.source_type ?? item.entity_types ?? item.entity_type ?? item.class ?? item.class_name),
    targets: listValue(item.range ?? item.target_types ?? item.target_type), required: item.required === true,
    valueType:String(item.value_type ?? ''),nullable:item.nullable===true,
    requiredFields: listValue(item.required_properties ?? (Array.isArray(item.required) ? item.required : undefined)), reason: '', removing: false, preview: false };
}
export function draftDefinition(draft: EditorDraft): Record<string, unknown> {
  // Preserve extension-specific metadata and validation rules when editing ordinary fields.
  const item: Record<string, unknown> = { ...(typeof draft.original === 'object' ? draft.original : {}), name: draft.name,
    label: draft.label.trim(), description: draft.description.trim(), aliases: draft.aliases.split(/[,\n]/u).map((s) => s.trim()).filter(Boolean) };
  if (draft.kind === 'properties') {
    item.domain = draft.sources; item.required = draft.required;
    if(draft.valueType) item.value_type=draft.valueType; else delete item.value_type;
    if(draft.nullable) item.nullable=true; else delete item.nullable;
  }
  if (draft.kind === 'relation_types') { item.domain = draft.sources; item.range = draft.targets; }
  if (draft.kind === 'constraints' && supportsRequiredFields(draft.original)) {
    item.target = 'entity'; item.entity_type = draft.sources[0]; item.required_properties = draft.requiredFields;
  }
  return item;
}
export function draftError(draft: EditorDraft, effective: Vocabulary): string {
  if (!draft.label.trim()) return '표시 이름을 입력하세요.';
  if (!draft.reason.trim()) return '변경 이유를 입력하세요. 승인자와 다음 담당자에게 전달됩니다.';
  if (draft.original && JSON.stringify((effective[draft.kind] || []).find((item) => definitionName(item) === draft.name)) !== JSON.stringify(draft.original)) return '편집 중 원래 정의가 변경되었습니다. 편집을 취소한 뒤 최신 항목을 다시 선택하세요.';
  if (!draft.original && (effective[draft.kind] || []).some((item) => definitionLabel(item).trim().toLocaleLowerCase() === draft.label.trim().toLocaleLowerCase())) return '같은 이름이 있습니다. 기존 항목을 선택해 수정하세요.';
  if (!draft.removing && ['properties', 'relation_types'].includes(draft.kind) && !draft.sources.length) return '적용할 지식 종류를 하나 이상 선택하세요.';
  if(!draft.removing && draft.kind==='properties' && draft.valueType && !(ontologyPropertyTypes as readonly string[]).includes(draft.valueType)) return '지원하는 값 형식을 선택하세요.';
  if (!draft.removing && draft.kind === 'relation_types' && !draft.targets.length) return '관계의 도착 지식 종류를 선택하세요.';
  if (!draft.removing && draft.kind === 'constraints' && supportsRequiredFields(draft.original) && (!draft.sources.length || !draft.requiredFields.length)) return '규칙을 적용할 지식 종류와 필수 설명 항목을 선택하세요.';
  return '';
}

export function deletionDependencies(draft: EditorDraft, effective: Vocabulary): string[] {
  const keys = draft.kind === 'classes' ? ['domain', 'range', 'source_types', 'target_types', 'source_type', 'target_type', 'entity_types', 'entity_type', 'class', 'class_name']
    : draft.kind === 'properties' ? ['required_properties', 'required'] : draft.kind === 'relation_types' ? ['relation_type', 'relationType'] : [];
  return (Object.keys(kindLabels) as DefinitionKind[]).flatMap((kind) => (effective[kind] || []).filter((item) => typeof item === 'object'
    && !(kind === draft.kind && definitionName(item) === draft.name) && keys.some((key) => listValue(item[key]).includes(draft.name))).map(definitionLabel));
}

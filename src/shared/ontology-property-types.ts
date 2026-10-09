export const ontologyPropertyTypes = ['string','number','integer','boolean','string[]'] as const;
export type OntologyPropertyType = typeof ontologyPropertyTypes[number];
export const ontologyPropertyTypeLabels: Record<OntologyPropertyType,string> = {
  string:'문자열',number:'숫자',integer:'정수',boolean:'참/거짓','string[]':'문자열 목록',
};
export function matchesOntologyPropertyType(value: unknown, type: unknown): boolean {
  switch(type) {
    case 'string': return typeof value==='string';
    case 'number': return typeof value==='number' && Number.isFinite(value);
    case 'integer': return typeof value==='number' && Number.isSafeInteger(value);
    case 'boolean': return typeof value==='boolean';
    case 'string[]': return Array.isArray(value) && value.every(item=>typeof item==='string');
    default: return false;
  }
}

export type EntityIdentityKind = 'concept' | 'unresolved' | 'unspecified' | 'instance';

/** Legacy external IDs identify automatic concepts, not individual resources. */
export function entityIdentityKind(entity: {external_id?: unknown}): EntityIdentityKind {
  const externalId=String(entity.external_id || '');
  if(externalId.startsWith('ontology-instance:')) return 'instance';
  if(externalId.startsWith('ontology-auto-mention:')) return 'unresolved';
  if(externalId.startsWith('ontology-auto:')) return 'concept';
  return 'unspecified';
}

export const entityIdentityLabels:Record<EntityIdentityKind,string>={concept:'개념',unresolved:'식별 미확정',unspecified:'식별 구분 미지정',instance:'등록된 실제 개체'};

export function entityIdentityLabel(kind:unknown):string {
  return typeof kind==='string' && Object.hasOwn(entityIdentityLabels,kind) ? entityIdentityLabels[kind as EntityIdentityKind] : entityIdentityLabels.unspecified;
}

/** Ordered reference collections; each uses the existing bundled Wiki lifecycle. */
export const referencePacks = [
  { key: 'statistics-scientific-thinking', name: '통계·과학적 사고', count: 20, topic: 'StatisticalTopic', concept: 'StatisticalConcept' },
  { key: 'computer-ai-foundations', name: '컴퓨터·AI 기초', count: 30, topic: 'ComputingTopic', concept: 'ComputingConcept' },
  { key: 'knowledge-organization', name: '지식 분류·출처 관리', count: 10, topic: 'KnowledgeOrganizationTopic', concept: 'KnowledgeOrganizationConcept' },
  { key: 'modern-philosophy', name: '근현대 철학·논리·윤리', count: 30, topic: 'ModernPhilosophyTopic', concept: 'ModernPhilosophyConcept' },
  { key: 'korean-history', name: '한국사·제도·문화', count: 40, topic: 'KoreanHistoryTopic', concept: 'KoreanHistoryConcept' },
  { key: 'economics-industry', name: '경제학·산업 구조', count: 25, topic: 'EconomicsTopic', concept: 'EconomicsConcept' },
  { key: 'climate-energy', name: '기후·환경·에너지', count: 25, topic: 'ClimateEnergyTopic', concept: 'ClimateEnergyConcept' },
] as const;

export function referenceCollectionId(key: string): string { return `col_${key.replaceAll('-', '_')}`; }
export function referenceOntologyState(pack: typeof referencePacks[number]) {
  return {
    classes: [
      { name: pack.topic, label: `${pack.name} 주제` },
      { name: pack.concept, label: `${pack.name} 개념` },
      { name: 'ReferenceSource', label: '공개 참고 출처', description: '서지정보와 링크로 식별되는 참고 출처. 출처의 독립 검증을 의미하지 않는다.' },
    ],
    properties: [],
    relation_types: [
      { name: 'REFERENCE_DOCUMENTED_BY', label: '주제의 근거 문서', domain: [pack.topic], range: ['Document'] },
      { name: 'DISCUSSES_REFERENCE_CONCEPT', label: '명시된 개념을 논의', domain: [pack.topic], range: [pack.concept] },
      { name: 'CITES_REFERENCE_SOURCE', label: '참고 출처를 인용', domain: [pack.topic], range: ['ReferenceSource'] },
    ],
    constraints: [], tool_aliases: {},
  };
}

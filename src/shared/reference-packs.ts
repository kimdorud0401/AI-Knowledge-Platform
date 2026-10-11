/** Ordered reference collections; each uses the existing bundled Wiki lifecycle. */
export const referencePacks = [
  { key: 'statistics-scientific-thinking', name: '통계·과학적 사고', count: 20, topic: 'StatisticalTopic', concept: 'StatisticalConcept' },
  { key: 'computer-ai-foundations', name: '컴퓨터·AI 기초', count: 30, topic: 'ComputingTopic', concept: 'ComputingConcept' },
  { key: 'knowledge-organization', name: '지식 분류·출처 관리', count: 10, topic: 'KnowledgeOrganizationTopic', concept: 'KnowledgeOrganizationConcept' },
  { key: 'modern-philosophy', name: '근현대 철학·논리·윤리', count: 30, topic: 'ModernPhilosophyTopic', concept: 'ModernPhilosophyConcept' },
  { key: 'korean-history', name: '한국사·제도·문화', count: 40, topic: 'KoreanHistoryTopic', concept: 'KoreanHistoryConcept' },
  { key: 'economics-industry', name: '경제학·산업 구조', count: 25, topic: 'EconomicsTopic', concept: 'EconomicsConcept' },
  { key: 'climate-energy', name: '기후·환경·에너지', count: 25, topic: 'ClimateEnergyTopic', concept: 'ClimateEnergyConcept' },
  { key: 'everyday-context', name: '시간·장소·수량 표현', count: 15, topic: 'EverydayContextTopic', concept: 'EverydayContextConcept' },
  { key: 'digital-safety', name: '생활 디지털 보안', count: 20, topic: 'DigitalSafetyTopic', concept: 'DigitalSafetyConcept' },
  { key: 'learning-memory', name: '학습·기억·이해', count: 20, topic: 'LearningTopic', concept: 'LearningConcept' },
  { key: 'project-work', name: '업무·프로젝트 운영', count: 20, topic: 'ProjectWorkTopic', concept: 'ProjectWorkConcept' },
  { key: 'personal-finance', name: '개인 금융 기초', count: 20, topic: 'PersonalFinanceTopic', concept: 'PersonalFinanceConcept' },
  { key: 'health-literacy', name: '건강정보 읽는 법', count: 20, topic: 'HealthLiteracyTopic', concept: 'HealthLiteracyConcept' },
  { key: 'everyday-law', name: '생활 계약·제도', count: 25, topic: 'EverydayLawTopic', concept: 'EverydayLawConcept' },
  { key: 'natural-science', name: '물리·화학·생명 기초', count: 30, topic: 'NaturalScienceTopic', concept: 'NaturalScienceConcept' },
  { key: 'data-organization', name: '표·데이터 정리', count: 20, topic: 'DataOrganizationTopic', concept: 'DataOrganizationConcept' },
  { key: 'basic-mathematics', name: '기초 수학', count: 25, topic: 'BasicMathematicsTopic', concept: 'BasicMathematicsConcept' },
  { key: 'connected-reading', name: '분야별 읽기·용어 연결', count: 10, topic: 'ConnectedReadingTopic', concept: 'ConnectedReadingConcept' },
  { key: 'media-literacy', name: '미디어·정보 판별', count: 15, topic: 'MediaLiteracyTopic', concept: 'MediaLiteracyConcept' },
  { key: 'disaster-safety', name: '재난·생활 안전', count: 15, topic: 'DisasterSafetyTopic', concept: 'DisasterSafetyConcept' },
  { key: 'scholarly-thinking', name: '석학의 이론·사고방식', count: 40, topic: 'ScholarlyThinkingTopic', concept: 'ScholarlyThinkingConcept' },
  { key: 'marketing-science', name: '마케팅 이론·최신 연구', count: 30, topic: 'MarketingTopic', concept: 'MarketingConcept' },
  { key: 'human-psychology', name: '인간 심리·최신 연구', count: 30, topic: 'HumanPsychologyTopic', concept: 'HumanPsychologyConcept' },
  { key: 'audiovisual-theory', name: '영상학·시청자 인지', count: 30, topic: 'AudiovisualTopic', concept: 'AudiovisualConcept' },
  { key: 'youtube-production', name: '유튜브 영상 제작·분석', count: 40, topic: 'YoutubeProductionTopic', concept: 'YoutubeProductionConcept' },
  { key: 'human-emotion', name: '인간 감정·관계 심리', count: 40, topic: 'EmotionPsychologyTopic', concept: 'EmotionPsychologyConcept' },
  { key: 'investment-strategy', name: '투자 심리·기법·전략', count: 40, topic: 'InvestmentStrategyTopic', concept: 'InvestmentStrategyConcept' },
] as const;

export function referenceCollectionId(key: string): string { return `col_${key.replaceAll('-', '_')}`; }
export function referenceOntologyState(pack: typeof referencePacks[number]) {
  return {
    classes: [
      { name: pack.topic, label: `${pack.name} 주제` },
      { name: pack.concept, label: `${pack.name} 개념` },
      { name: 'ReferenceSource', label: '공개 참고 출처', description: '서지정보와 링크로 식별되는 참고 출처. 출처의 독립 검증을 의미하지 않는다.' },
      ...(pack.key === 'everyday-context' ? [
        { name: 'TemporalInstant', label: '시점' }, { name: 'TemporalInterval', label: '기간' },
        { name: 'GeographicPlace', label: '장소' }, { name: 'MeasuredQuantity', label: '측정 수량' },
        { name: 'MeasurementUnit', label: '측정 단위' },
      ] : []),
    ],
    properties: pack.key === 'everyday-context' ? [
      { name: 'timestamp', label: '시간대가 명시된 시각', domain: 'TemporalInstant', value_type: 'string' },
      { name: 'numeric_value', label: '수량의 수치', domain: 'MeasuredQuantity', value_type: 'number' },
      { name: 'unit_symbol', label: '단위 기호', domain: 'MeasurementUnit', value_type: 'string' },
      { name: 'address_text', label: '주소 표기', domain: 'GeographicPlace', value_type: 'string' },
    ] : [],
    relation_types: [
      { name: 'REFERENCE_DOCUMENTED_BY', label: '주제의 근거 문서', domain: [pack.topic], range: ['Document'] },
      { name: 'DISCUSSES_REFERENCE_CONCEPT', label: '명시된 개념을 논의', domain: [pack.topic], range: [pack.concept] },
      { name: 'CITES_REFERENCE_SOURCE', label: '참고 출처를 인용', domain: [pack.topic], range: ['ReferenceSource'] },
      ...(pack.key === 'everyday-context' ? [
        { name: 'HAS_BEGINNING', label: '기간 시작 시점', domain: ['TemporalInterval'], range: ['TemporalInstant'] },
        { name: 'HAS_END', label: '기간 종료 시점', domain: ['TemporalInterval'], range: ['TemporalInstant'] },
        { name: 'USES_MEASUREMENT_UNIT', label: '수량의 단위', domain: ['MeasuredQuantity'], range: ['MeasurementUnit'] },
        { name: 'OCCURRED_AT_PLACE', label: '사건 발생 장소', domain: ['Event'], range: ['GeographicPlace'] },
      ] : []),
    ],
    constraints: [], tool_aliases: {},
  };
}

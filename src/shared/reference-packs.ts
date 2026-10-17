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
      { name: 'REFERENCE_DOCUMENTED_BY', label: '주제의 근거 문서', domain: [pack.topic], range: ['Document'], description: '해당 주제를 설명하는 원문 문서. 문서의 독립 사실 검증 여부와 구분한다.' },
      { name: 'DISCUSSES_REFERENCE_CONCEPT', label: '명시된 개념을 논의', domain: [pack.topic], range: [pack.concept], description: '주제의 원문 메타데이터에 명시된 개념. 함께 등장한 개념 사이의 인과 관계를 뜻하지 않는다.' },
      { name: 'CITES_REFERENCE_SOURCE', label: '참고 출처를 인용', domain: [pack.topic], range: ['ReferenceSource'], description: '원문이 서지정보로 명시한 참고 출처. 인용 자체는 출처의 검증·지지 여부를 보증하지 않는다.' },
      { name: 'NARROWER_THAN_CONCEPT', label: '더 구체적인 개념이다', aliases: ['subtype of', '하위 개념이다'], domain: [pack.concept], range: [pack.concept], allow_self: false, inverse_label: '하위 개념', description: '구체적인 개념에서 포괄하는 상위 개념으로 향하는 분류 관계. 원문에 정의된 분류 기준이 필요하다.' },
      { name: 'CONTRASTS_WITH_CONCEPT', label: '개념과 대조된다', aliases: ['contrasts with', '대조된다'], domain: [pack.concept], range: [pack.concept], allow_self: false, inverse_label: '대조 개념', description: '원문에 비교 기준이 명시된 개념 간 대조. 상호 배제·모순·인과를 자동 추론하지 않는다.' },
      { name: 'REQUIRES_CONCEPT', label: '개념을 전제로 한다', aliases: ['requires', '전제로 한다'], domain: [pack.concept], range: [pack.concept], allow_self: false, inverse_label: '이 개념을 전제로 하는 개념', description: '설명·적용에 필요한 전제 개념. 추천 읽기 순서나 단순 관련 링크만으로 선수 관계를 만들지 않는다.' },
      { name: 'APPLIED_IN_TOPIC', label: '주제에 적용된다', aliases: ['applied in', '적용된다'], domain: [pack.concept], range: [pack.topic], inverse_label: '적용 개념', description: '원문이 명시한 개념의 적용 주제. 적용 조건과 예외를 근거와 함께 검토한다.' },
      { name: 'DEFINED_IN_SOURCE', label: '출처에서 정의된다', aliases: ['defined in', '정의된다'], domain: [pack.concept], range: ['ReferenceSource'], inverse_label: '정의하는 개념', description: '개념의 정의를 실제로 제시하는 특정 출처. 문서 참고문헌 전체를 모든 개념의 정의 출처로 연결하지 않는다.' },
      ...(pack.key === 'everyday-context' ? [
        { name: 'HAS_BEGINNING', label: '기간 시작 시점', domain: ['TemporalInterval'], range: ['TemporalInstant'], description: '원문에서 시간 기준·시간대와 함께 명시한 기간의 시작 시점.' },
        { name: 'HAS_END', label: '기간 종료 시점', domain: ['TemporalInterval'], range: ['TemporalInstant'], description: '원문에서 시간 기준·시간대와 함께 명시한 기간의 종료 시점.' },
        { name: 'USES_MEASUREMENT_UNIT', label: '수량의 단위', domain: ['MeasuredQuantity'], range: ['MeasurementUnit'], description: '수량의 수치가 표현되는 측정 단위. 단위 변경 시 수치 환산을 별도로 검증한다.' },
        { name: 'OCCURRED_AT_PLACE', label: '사건 발생 장소', domain: ['Event'], range: ['GeographicPlace'], description: '사건이 실제 발생한 것으로 근거에 명시된 장소. 언급·보도 장소와 구분한다.' },
      ] : []),
    ],
    constraints: [], tool_aliases: {},
  };
}

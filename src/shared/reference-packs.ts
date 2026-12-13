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
type ReferencePack = typeof referencePacks[number];

function domainDefinitions(pack: ReferencePack) {
  const subtype = (name: string, label: string, description: string) => ({ name, label, description, subClassOf: pack.concept });
  const documented = (name: string, label: string, source: string, target: string, inverse_label: string, description: string) => ({
    name, label, domain: [source], range: [target], inverse_label, description, allow_self: false,
    schema: { type: 'object', required: ['evidence_id'], properties: { evidence_id: { type: 'string', pattern: '\\S' } } },
  });
  switch (pack.key) {
    case 'knowledge-organization': return {
      strictTaxonomy: true,
      relations: [documented('INCLUDES_CATEGORY', '분류 항목을 수록한다', 'ClassificationScheme', 'ClassificationCategory', '수록 분류 체계',
        '해당 판본의 분류표에 명시된 항목. 체계가 항목의 상위 개념이라는 뜻은 아니다.')],
      classes: [
        subtype('ClassificationScheme', '분류 체계', '범주를 배정하는 기준과 적용 범위를 명시한 체계.'),
        subtype('ClassificationCategory', '분류 항목', '특정 분류 체계에서 독립된 기호나 식별자를 부여한 범주.'),
      ],
      properties: [
        { name: 'scheme_version', label: '분류 체계 판본', domain: 'ClassificationScheme', value_type: 'string' },
        { name: 'category_code', label: '분류 기호', domain: 'ClassificationCategory', value_type: 'string' },
      ],
    };
    case 'economics-industry': return {
      strictTaxonomy: true,
      relations: [documented('TRACKS_SECTOR', '산업 부문을 집계한다', 'EconomicIndicator', 'IndustrySector', '부문별 지표',
        '통계 작성 기준에 명시된 집계 대상 산업. 지표와 산업의 동반 변화만으로 인과를 판단하지 않는다.')],
      classes: [
        subtype('EconomicIndicator', '경제 지표', '정의된 대상과 기간에 대해 경제 활동을 수치로 나타내는 지표.'),
        subtype('IndustrySector', '산업 부문', '특정 산업 분류 기준에 따라 경제 활동을 구분한 범주.'),
      ],
      properties: [
        { name: 'base_year', label: '지수 기준 연도', domain: 'EconomicIndicator', value_type: 'integer' },
        { name: 'industry_code', label: '산업 분류 코드', domain: 'IndustrySector', value_type: 'string' },
      ],
    };
    case 'human-psychology': return {
      strictTaxonomy: true,
      relations: [
        documented('MEASURES_CONSTRUCT', '측정 대상으로 삼는다', 'PsychologicalScale', 'PsychologicalConstruct', '측정 척도',
          '연구의 측정 절차에 명시된 구성 개념. 상관관계는 척도의 타당성이나 인과의 증거가 되기에 충분하지 않다.'),
        documented('REPORTED_ASSOCIATION', '상관관계가 보고되었다', 'PsychologicalConstruct', 'PsychologicalConstruct', '상관 대상',
          '연구에서 보고한 두 구성 개념의 상관관계. 인과관계나 그 방향을 추론하지 않는다.'),
        { ...documented('REPORTED_TO_CAUSE', '유발한다고 보고되었다', 'PsychologicalConstruct', 'PsychologicalConstruct', '보고된 원인',
          '연구에서 명시한 원인에서 결과로 향하는 인과 주장. 주장 자체를 기록하며 상관관계나 연쇄된 주장으로 확장하지 않는다.'),
          auto_extract: false },
      ],
      classes: [
        subtype('PsychologicalScale', '심리 측정 척도', '문항과 채점 규칙이 명시된 측정 도구.'),
        subtype('PsychologicalConstruct', '심리적 구성 개념', '관찰 지표로 추정하는 이론적 개념. 개인의 진단 결과와 구분한다.'),
      ],
      properties: [
        { name: 'item_count', label: '척도 문항 수', domain: 'PsychologicalScale', value_type: 'integer', schema: { type: 'integer', minimum: 1 } },
        { name: 'operational_definition', label: '조작적 정의', domain: 'PsychologicalConstruct', value_type: 'string' },
      ],
    };
    case 'modern-philosophy': return {
      strictTaxonomy: true,
      relations: [documented('ARGUES_FOR_THESIS', '명제를 논증한다', 'PhilosophicalArgument', 'PhilosophicalThesis', '지지 논증',
        '원문에서 논증의 결론으로 제시한 명제. 전제나 반박 대상으로 인용한 주장은 제외한다.')],
      classes: [
        subtype('PhilosophicalArgument', '철학적 논증', '전제에서 결론을 이끌어 내는 논증.'),
        subtype('PhilosophicalThesis', '철학적 명제', '논증의 지지나 비판을 받을 수 있는 주장.'),
      ],
      properties: [
        { name: 'premises', label: '논증의 전제', domain: 'PhilosophicalArgument', value_type: 'string[]' },
        { name: 'thesis_text', label: '명제의 내용', domain: 'PhilosophicalThesis', value_type: 'string' },
      ],
    };
    case 'korean-history': return {
      strictTaxonomy: true,
      relations: [documented('AMENDS_INSTITUTION', '제도를 개정한다', 'KoreanHistoricalReform', 'KoreanHistoricalInstitution', '개정 조치',
        '사료에 개정 대상으로 명시된 제도. 시간적 선후만으로 개정이나 후속 사건의 원인을 추정하지 않는다.')],
      classes: [
        subtype('KoreanHistoricalReform', '한국사 제도 개혁', '사료에 기록된 제도 변경 조치. 공포와 실제 시행을 구분한다.'),
        subtype('KoreanHistoricalInstitution', '한국사 제도', '특정 시대와 지역에서 운영된 제도.'),
      ],
      properties: [
        { name: 'promulgation_year', label: '공포 연도(서력)', domain: 'KoreanHistoricalReform', value_type: 'integer' },
        { name: 'jurisdiction', label: '제도 적용 지역', domain: 'KoreanHistoricalInstitution', value_type: 'string' },
      ],
    };
    default: return { strictTaxonomy: false, classes: [], properties: [], relations: [] };
  }
}

export function referenceOntologyState(pack: ReferencePack) {
  const domain = domainDefinitions(pack);
  const { strictTaxonomy } = domain;
  return {
    classes: [
      { name: pack.topic, label: `${pack.name} 주제` },
      { name: pack.concept, label: `${pack.name} 개념` },
      { name: 'ReferenceSource', label: '공개 참고 출처', description: '서지정보와 링크로 식별되는 참고 출처. 출처의 독립 검증을 의미하지 않는다.' },
      ...domain.classes,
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
    ] : domain.properties,
    relation_types: [
      ...domain.relations,
      { name: 'REFERENCE_DOCUMENTED_BY', label: '주제의 근거 문서', domain: [pack.topic], range: ['Document'], description: '해당 주제를 설명하는 원문 문서. 문서의 독립 사실 검증 여부와 구분한다.' },
      { name: 'DISCUSSES_REFERENCE_CONCEPT', label: '명시된 개념을 논의', domain: [pack.topic], range: [pack.concept], description: '주제의 원문 메타데이터에 명시된 개념. 함께 등장한 개념 사이의 인과 관계를 뜻하지 않는다.' },
      { name: 'CITES_REFERENCE_SOURCE', label: '참고 출처를 인용', domain: [pack.topic], range: ['ReferenceSource'], description: '원문이 서지정보로 명시한 참고 출처. 인용 자체는 출처의 검증·지지 여부를 보증하지 않는다.' },
      { name: 'NARROWER_THAN_CONCEPT', label: '더 구체적인 개념이다', aliases: ['subtype of', '하위 개념이다'], domain: [pack.concept], range: [pack.concept], allow_self: false, inverse_label: '하위 개념', ...(strictTaxonomy
        ? { acyclic: true, transitive: true, description: '원문의 분류 기준에서 모든 하위 사례가 상위 개념에 포함되는 엄격한 분류 관계. 부분과 전체, 선수 개념, 인과에는 적용하지 않는다.' }
        : { description: '구체적인 개념에서 포괄하는 상위 개념으로 향하는 분류 관계. 원문에 정의된 분류 기준이 필요하다.' }) },
      { name: 'CONTRASTS_WITH_CONCEPT', label: '개념과 대조된다', aliases: ['contrasts with', '대조된다'], domain: [pack.concept], range: [pack.concept], allow_self: false, inverse_label: '대조 개념', ...(strictTaxonomy ? { symmetric: true } : {}), description: '원문에 비교 기준이 명시된 개념 간 대조. 상호 배제·모순·인과를 자동 추론하지 않는다.' },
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

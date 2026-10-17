import type { OntologyState } from './ontology.js';

export const ANCIENT_PHILOSOPHY_COLLECTION_ID = 'col_ancient_philosophy';
export const PHILOSOPHY_METADATA_FIELDS = [
  ['philosophers', '철학자', 'Philosopher', 'DISCUSSES_PHILOSOPHER'],
  ['schools', '학파', 'PhilosophicalSchool', 'DISCUSSES_SCHOOL'],
  ['concepts', '주요 개념', 'PhilosophicalConcept', 'DISCUSSES_PHILOSOPHICAL_CONCEPT'],
  ['works', '대표 문헌', 'PhilosophicalText', 'DISCUSSES_PHILOSOPHICAL_TEXT'],
  ['tradition', '전통', 'PhilosophicalTradition', 'IN_PHILOSOPHICAL_TRADITION'],
  ['period', '시대', 'PhilosophicalPeriod', 'IN_PHILOSOPHICAL_PERIOD'],
  ['region', '지역', 'PhilosophicalRegion', 'IN_PHILOSOPHICAL_REGION'],
] as const;

export const PHILOSOPHY_ONTOLOGY_STATE: OntologyState = {
  classes: [
    { name: 'PhilosophicalTopic', label: '철학 주제', aliases: ['고대철학', '고대 철학', 'ancient philosophy'] },
    ...PHILOSOPHY_METADATA_FIELDS.map(([, label, name]) => ({ name, label, description: `철학 자료에서 명시한 ${label}. 문서별 언급과 검증된 동일 개체를 구분한다.` })),
  ],
  properties: [],
  relation_types: [
    { name: 'PHILOSOPHY_DOCUMENTED_BY', label: '철학 주제의 근거 문서', domain: ['PhilosophicalTopic'], range: ['Document'], description: '해당 철학 주제를 설명하는 원문 문서.' },
    ...PHILOSOPHY_METADATA_FIELDS.map(([, label, target, name]) => ({ name, label, domain: ['PhilosophicalTopic'], range: [target], description: `주제의 원문 메타데이터에 명시된 ${label}. 인과·영향·소속을 자동 추론하지 않는다.` })),
    { name: 'MEMBER_OF_SCHOOL', label: '학파에 속한다', aliases: ['belongs to', '속한다'], domain: ['Philosopher'], range: ['PhilosophicalSchool'], inverse_label: '소속 철학자', description: '원문이 명시하는 철학자의 학파 소속. 사상적 유사성과 구분한다.' },
    { name: 'AUTHORED_TEXT', label: '문헌을 저술한다', aliases: ['authored', 'wrote', '저술했다', '저술하였다'], domain: ['Philosopher'], range: ['PhilosophicalText'], inverse_label: '저술한 철학자', description: '철학자에게 귀속되는 저술. 전승·위작·편집 논쟁이 있으면 그 맥락을 보존한다.' },
    { name: 'ADVOCATES_CONCEPT', label: '개념을 주장한다', aliases: ['advocates', '주장한다'], domain: ['Philosopher', 'PhilosophicalSchool'], range: ['PhilosophicalConcept'], inverse_label: '주장하는 철학자·학파', description: '근거 문헌에 해당 철학자·학파의 견해로 명시된 개념. 인용·비판 대상과 구분한다.' },
    { name: 'INFLUENCED_PHILOSOPHER', label: '철학자에게 영향을 준다', aliases: ['influenced', '영향을 주었다', '영향을 미쳤다'], domain: ['Philosopher'], range: ['Philosopher'], allow_self: false, inverse_label: '영향을 준 철학자', description: '영향을 준 철학자에서 받은 철학자로 향한다. 시대적 선후나 함께 언급됨만으로 연결하지 않는다.' },
    { name: 'CRITIQUES_CONCEPT', label: '개념을 비판한다', aliases: ['criticizes', 'critiques', '비판한다', '비판했다'], domain: ['Philosopher', 'PhilosophicalSchool', 'PhilosophicalText'], range: ['PhilosophicalConcept'], inverse_label: '비판하는 주체', description: '명시적인 비판·반론의 대상인 개념. 비판의 범위와 인용 주체를 원문에서 확인한다.' },
    { name: 'EXPLAINS_CONCEPT', label: '개념을 설명한다', aliases: ['explains', '설명한다'], domain: ['PhilosophicalText'], range: ['PhilosophicalConcept'], inverse_label: '설명 문헌', description: '개념의 설명을 제공하는 문헌. 설명은 해당 개념에 대한 지지를 뜻하지 않는다.' },
    { name: 'CONCEPT_DERIVED_FROM', label: '개념에서 도출된다', aliases: ['derived from', '도출된다'], domain: ['PhilosophicalConcept'], range: ['PhilosophicalConcept'], allow_self: false, inverse_label: '도출된 개념', description: '도출된 개념에서 원문이 제시한 토대 개념으로 향한다. 논증 단계와 해석상의 한계를 함께 검토한다.' },
    { name: 'CONTRASTS_WITH_CONCEPT', label: '개념과 대조된다', aliases: ['contrasts with', '대조된다'], domain: ['PhilosophicalConcept'], range: ['PhilosophicalConcept'], allow_self: false, inverse_label: '대조 개념', description: '원문이 특정 비교 기준으로 대조하는 개념. 반대·모순·상호 배제를 자동으로 뜻하지 않는다.' },
  ],
  constraints: [], tool_aliases: {},
};

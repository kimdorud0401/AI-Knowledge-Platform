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
    ...PHILOSOPHY_METADATA_FIELDS.map(([, label, name]) => ({ name, label })),
  ],
  properties: [],
  relation_types: [
    { name: 'PHILOSOPHY_DOCUMENTED_BY', label: '철학 주제의 근거 문서', domain: ['PhilosophicalTopic'], range: ['Document'] },
    ...PHILOSOPHY_METADATA_FIELDS.map(([, label, target, name]) => ({ name, label, domain: ['PhilosophicalTopic'], range: [target] })),
  ],
  constraints: [], tool_aliases: {},
};

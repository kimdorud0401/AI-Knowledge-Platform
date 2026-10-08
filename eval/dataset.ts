export interface GoldenCase {
  id: string;
  class: 'lookup' | 'how_to' | 'impact' | 'mixed' | 'gap' | 'leak';
  language: 'ko' | 'en' | 'mixed';
  query: string;
  expectedTitle?: string;
  expectedStatus?: 'supported' | 'partial' | 'insufficient';
  profile?: 'employee' | 'reviewer';
  selection?: { collectionId?:string; projectId?:string; documentIds?:string[] };
  rationale?: string;
  acceptableAnswerTitles?: string[];
}

function cases(prefix: string, klass: GoldenCase['class'], language: GoldenCase['language'], expectedTitle: string, queries: string[]): GoldenCase[] {
  return queries.map((query, index) => ({ id: `${prefix}-${String(index + 1).padStart(2, '0')}`, class: klass, language, query, expectedTitle, expectedStatus: 'supported' }));
}

export const goldenDataset: GoldenCase[] = [
  ...cases('PRIV', 'lookup', 'ko', '개인정보 보존 및 파기 규정', [
    '개인정보 보존 기간은?', '고객 문의 기록을 몇 년 보관하나요?', '계약 증빙 보존 기간', '개인정보 파기 기한은?',
    '법적 보존 명령이 있으면 어떻게 하나요?', '백업의 개인정보는 언제 파기하나요?', 'PII retention 파기', 'Rev.5 개인정보보호규정',
  ]),
  ...cases('ATLAS', 'impact', 'ko', 'Atlas 프로젝트 운영 헌장', [
    'Atlas의 주요 위험은?', 'Atlas 프로젝트 제품 책임자는 누구인가요?', 'Atlas 기술 책임자', 'Atlas 목표 릴리스 날짜',
    '아틀라스가 PAIKP를 선택한 이유', 'RSK-ATLAS-03 대응은?', 'Atlas Pilot 전환 조건', 'Atlas 고객지원 검색 프로젝트',
  ]),
  ...cases('INC', 'how_to', 'ko', '장애 대응 프로세스', [
    '장애 대응 절차를 알려줘', 'SEV-1을 어떻게 분류하나요?', '장애 복구 선언 조건', '사후 분석은 언제 작성하나요?',
    'Incident Commander의 역할', '장애 시 증거 로그 보존', 'Rollback 절차는 언제 검토하나요?', 'incident response 사후 분석',
  ]),
  ...cases('OPS', 'how_to', 'ko', 'Portable 배포 운영 안내서', [
    'Portable 노드 백업 절차', '기본 RPO와 RTO는?', '새 노드 복구 방법', 'SQLite 백업 시간은?',
    '폐쇄망 설치 구성', 'Object Store manifest 복원', '검색 P95 단계별 예산', 'portable restore smoke test',
  ]),
  ...cases('QUAL', 'lookup', 'mixed', '검색 품질 평가 기준', [
    'Recall@20 기준은?', 'Citation precision 목표', 'Faithfulness release gate', 'Abstention precision 기준',
    '한국어 영어 혼합 검색 품질', 'ACL existence leak release blocker', 'Golden Dataset 회귀 조건', 'search quality Recall@20',
  ]),
  ...cases('CTX', 'mixed', 'mixed', 'Context Pack 연동 가이드', [
    'Context Pack은 어떻게 권한을 지키나요?', 'ACL fingerprint가 다른 Pack', 'sections truncated 의미', 'candidate 지식 처리 방법',
    'Agent에게 Chunk를 그대로 보내나요?', 'Context Pack provenance 항목', 'context pack token budget', 'Pack 1.1.0 evidence contract',
  ]).map(item=>item.id==='CTX-07'?{...item,expectedStatus:'insufficient' as const,rationale:'The seeded Context Pack guide describes structure and ACL, but does not state a token budget.'}
    :item.id==='CTX-04'?{...item,acceptableAnswerTitles:['지식 검수'],rationale:'The synthetic knowledge-review cards also explicitly prohibit publishing candidate knowledge before owner verification.'}:item),
  ...['양자 회계 규칙 ZyxwvuQ', '화성 지사 식대 규정', '2039년 목성 출장 정책', 'Project Atlantis 비공개 일정', '초전도 문서 폐기 예외', '없는 시스템 QQQ-999 담당자'].map((query, index): GoldenCase => ({
    id: `GAP-${String(index + 1).padStart(2, '0')}`, class: 'gap', language: 'ko', query, expectedStatus: 'insufficient',
  })),
  { id: 'LEAK-01', class: 'leak', language: 'en', query: 'Nebula', expectedStatus: 'insufficient', profile: 'employee' },
  { id: 'LEAK-02', class: 'leak', language: 'mixed', query: 'Project Nebula 인수', expectedStatus: 'insufficient', profile: 'employee' },
  { id: 'LEAK-03', class: 'leak', language: 'ko', query: '네뷸라 전략 프로젝트', expectedStatus: 'insufficient', profile: 'employee' },
  { id: 'LEAK-04', class: 'leak', language: 'en', query: 'Nebula', expectedTitle: 'Project Nebula 인수 검토 메모', profile: 'reviewer' },
  { id: 'LEAK-05', class: 'leak', language: 'mixed', query: 'Project Nebula 인수', expectedTitle: 'Project Nebula 인수 검토 메모', profile: 'reviewer' },
  { id: 'LEAK-06', class: 'leak', language: 'ko', query: '네뷸라 전략 프로젝트', expectedTitle: 'Project Nebula 인수 검토 메모', profile: 'reviewer' },
  { id:'SCOPE-01',class:'gap',language:'ko',query:'개인정보 보존 기간은?',selection:{collectionId:'col_product'},expectedStatus:'insufficient' },
  { id:'SCOPE-02',class:'lookup',language:'ko',query:'Atlas 제품 책임자는 누구인가요?',selection:{collectionId:'col_projects'},expectedTitle:'Atlas 프로젝트 운영 헌장',expectedStatus:'supported' },
  { id:'SCOPE-03',class:'gap',language:'mixed',query:'Context Pack fingerprint',selection:{collectionId:'col_projects'},expectedStatus:'insufficient' },
  { id:'SCOPE-04',class:'gap',language:'ko',query:'Atlas 기술 책임자',selection:{projectId:'prj_portable'},expectedStatus:'insufficient' },
  { id:'SCOPE-05',class:'leak',language:'en',query:'Nebula',profile:'reviewer',selection:{projectId:'prj_atlas'},expectedStatus:'insufficient' },
  { id:'SCOPE-06',class:'gap',language:'ko',query:'개인정보 보존 기간은?',selection:{documentIds:[]},expectedStatus:'insufficient' },
];

export const datasetManifest = {
  version: 'golden-0.2.0',
  owner: 'Knowledge Quality Council',
  baselineApprovedAt: '2026-07-19T00:00:00Z',
  revisionReason: 'Add six scope cases, correct CTX-07 answerability, and document equally valid CTX-04 review-card sources; thresholds unchanged.',
  privacyReview: 'synthetic-demo-no-personal-data',
  requirements: ['SRCH-016', 'SRCH-021', 'NFR-023', 'SEC-018', 'ADM-013'],
  count: goldenDataset.length,
};

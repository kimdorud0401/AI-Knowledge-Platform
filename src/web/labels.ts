export const typeLabels: Record<string, string> = {
  fragment: '문서 근거', document: '문서', entity: 'Entity', person: '사람', project: '프로젝트',
  process: '프로세스', wiki: 'Wiki', faq: 'FAQ', Rule: '규정', Risk: '위험', Decision: '결정',
  System: '시스템', Person: '사람', Project: '프로젝트', Process: '프로세스', Workflow: 'Workflow', Document: '문서',
};

export const statusLabels: Record<string, string> = {
  draft: '초안', rework: '재작업', pending_approval: '승인 대기', candidate: '검토 후보', approved: '검수 완료', deprecated: '사용 중단',
  supported: '근거 충분', partial: '일부 근거', insufficient: '근거 부족', conflicting: '상충 근거', stale: '최신성 주의',
  public: '공개', internal: '사내', confidential: '기밀', restricted: '제한', published: '게시됨', completed: '완료', running: '처리 중', failed: '실패',
};

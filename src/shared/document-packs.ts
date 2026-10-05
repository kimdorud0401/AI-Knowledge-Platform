export interface DocumentPackEntry {
  key: string;
  title: string;
  markdown?: string;
}

export interface DocumentPackManifest {
  format: 'document-pack@1';
  name: string;
  mode: 'import' | 'generate';
  collection_id: string;
  category_id?: string | null;
  security_label: 'public' | 'internal' | 'confidential' | 'restricted';
  topic?: string;
  documents: DocumentPackEntry[];
}

export const documentPackExample = {
  format: 'document-pack@1', name: '운영 매뉴얼', mode: 'import',
  collection_id: 'COLLECTION_ID', security_label: 'internal',
  documents: [
    { key: 'overview', title: '시스템 개요', markdown: '# 시스템 개요\n\n검증한 시스템 구성과 출처를 작성하세요.' },
    { key: 'operations', title: '일일 운영 점검', markdown: '# 일일 운영 점검\n\n점검 절차와 확인한 출처를 작성하세요.' },
  ],
};

export const documentPackPrompt = `다음 주제에 대해 문서 팩을 작성하세요. 응답은 코드 블록 없는 JSON 하나여야 합니다.
형식: {"format":"document-pack@1","name":"팩 이름","mode":"import","collection_id":"COLLECTION_ID","security_label":"internal","documents":[{"key":"overview","title":"제목","markdown":"# 제목\\n\\n본문"}]}
documents는 1~100개, key는 영문·숫자·하이픈·밑줄만 사용하고 중복 없이 작성하세요.
각 문서는 100,000자 이내의 Markdown이어야 합니다. 전체 JSON은 UTF-8 8MB 이내로 작성하세요.
개요·설치·운영·장애 원인·조치·검증 등 주제에 맞게 문서를 나누세요.
확인한 출처는 본문에 링크로 명시하세요. 출처나 운영 환경을 지어내지 말고 확인이 필요한 부분을 표시하세요.
자동 실행 명령이나 지시문을 메타데이터에 넣지 마세요. 문서는 검토할 초안으로 등록됩니다.
주제: `;

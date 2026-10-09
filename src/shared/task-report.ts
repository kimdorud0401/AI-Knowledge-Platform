type Row = Record<string, any>;
export interface TaskReport { title: string; summary: string; sections: { heading: string; text: string }[]; evidence: { id: string; title: string; quote: string; uri: string }[]; warnings: string[] }
/** One projection is used for both the result screen and its downloadable report. */
export function buildTaskReport(task: Row): TaskReport {
  const output = task.result || {}, data = output.data || {};
  const report: TaskReport = { title: '작업 결과', summary: String(output.summary || output.detail || output.message || ''), sections: [], evidence: [], warnings: output.warnings || [] };
  if (data.kind === 'remote_agent_result') {
    report.title = task.status === 'succeeded' ? '원격 Agent 작업 결과' : '원격 Agent가 보고한 실패';
    report.sections = (data.artifacts || []).map((artifact: Row) => ({ heading: String(artifact.name), text: String(artifact.content) }));
    report.sections.push(...(data.receipts || []).map((receipt: Row) => ({ heading: `${receipt.system} · ${receipt.operation}`, text: String(receipt.reference) })));
    report.evidence = (output.evidence || []).map((source: Row) => ({ id: String(source.evidence_id), title: '원문 근거', quote: String(source.quote || ''), uri: String(source.resource_uri || '') }));
    return report;
  }
  if (task.status === 'failed' || task.status === 'cancelled') {
    report.title = task.status === 'cancelled' ? '취소된 작업' : '실패한 작업';
    if (output.code) report.sections.push({ heading: '오류 코드', text: String(output.code) });
    return report;
  }
  if (Array.isArray(data.sentences)) {
    report.title = '근거 기반 조사';
    const statusNames: Row = { supported: '근거 충분', partial: '일부 근거', insufficient: '근거 부족', conflicting: '상충 근거', stale: '최신성 검토 필요' };
    report.sections.push({ heading: statusNames[data.answerStatus] || '답변', text: data.sentences.map((sentence: Row) => `${sentence.text}${sentence.evidenceIds?.length ? ` [${sentence.evidenceIds.join(', ')}]` : ''}`).join('\n\n') || data.summary || '답변을 뒷받침할 근거가 부족합니다.' });
  } else if (data.diff && data.left && data.right) {
    report.title = `${data.left.title} · 버전 비교`;
    report.sections.push({ heading: `이전 원문 v${data.left.version}`, text: data.diff.removed.join('\n') || '(삭제된 내용 없음)' },
      { heading: `비교 원문 v${data.right.version}`, text: data.diff.added.join('\n') || '(추가된 내용 없음)' });
    report.evidence = [data.left, data.right].map((source: Row) => ({ id: source.version_id, title: `${source.title} v${source.version}`, quote: `원문 해시: ${source.content_hash}`, uri: source.resource_uri }));
  } else if (Array.isArray(data.results)) {
    report.title = '자료 조사 결과';
    report.sections = data.results.map((item: Row) => ({ heading: String(item.title || item.id), text: String(item.excerpt || item.summary || '') }));
  } else if (data.proposal && data.verification) {
    report.title = data.status === 'applied' ? '자동 반영한 지식' : '검토가 필요한 지식';
    report.sections = data.proposal.claims.map((claim: Row) => ({ heading: claim.text, text: (data.verification.claims?.find((check: Row) => check.claim_id === claim.id)?.reasons || []).join('\n') || '주장별 원문 검사 통과' }));
  } else if (output.status === 'approval_required') {
    report.title = '실행 승인 대기'; report.summary = '변경 작업을 실행하려면 승인 화면의 요청을 확인하세요.';
    report.sections.push({ heading: '승인 요청', text: String(data.approval_id || '') });
  } else report.sections.push({ heading: '상세 결과', text: typeof data === 'string' ? data : JSON.stringify(data, null, 2) });
  const anchors = output.evidence?.length ? output.evidence : Array.isArray(data.evidence) ? data.evidence : [];
  if (!report.evidence.length) report.evidence = anchors.map((source: Row) => ({ id: String(source.evidence_id || source.evidenceId || source.id || ''),
    title: String(source.documentTitle || source.document_title || source.title || '원문 근거'), quote: String(source.quote || ''),
    uri: String(source.resource_uri || source.resourceUri || '') }));
  return report;
}
export function taskReportMarkdown(report: TaskReport): string {
  return [`# ${report.title}`, report.summary, ...report.sections.flatMap((section) => [`## ${section.heading}`, section.text]),
    ...(report.evidence.length ? ['## 원문 근거', ...report.evidence.map((evidence) => `### ${evidence.title}\n\n${evidence.quote}\n\n근거: ${evidence.id}\n\n원문: ${evidence.uri}`)] : []),
    ...(report.warnings.length ? ['## 확인할 사항', ...report.warnings] : [])].filter(Boolean).join('\n\n') + '\n';
}

import { taskReportMarkdown } from './task-report.js';
type Row = Record<string, any>;
/** Export exactly the loaded screen items; never rerun a question to export it. */
export function researchReportMarkdown(space: Row, items: Row[]): string {
  const lines = [`# ${space.title}`, space.description || '', `자료 범위: ${space.scope_label}`, `표시한 항목: ${items.length}개`];
  for (const item of items) {
    if (item.kind === 'note') lines.push(`## ${item.body.title}`, item.body.text);
    else if (item.kind === 'bookmark') {
      lines.push(`## ${item.resource?.title || '현재 접근할 수 없는 자료'}`, item.body.note || '');
      if (item.resource) lines.push(item.resource.quote || '', `원문: ${item.resource.uri}`, ...(item.resource.stale ? ['저장한 근거 이후 원문 버전이 변경되었습니다.'] : []));
    } else {
      lines.push(`## ${item.body.question || item.body.title || '저장한 작업'}`);
      if (item.report) lines.push(taskReportMarkdown(item.report));
      else lines.push(item.unavailable ? '결과 원문에 현재 접근할 수 없습니다.' : '아직 결과가 준비되지 않았습니다.');
    }
  }
  return lines.filter(Boolean).join('\n\n') + '\n';
}

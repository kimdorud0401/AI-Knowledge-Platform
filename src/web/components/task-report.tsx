import type { ReactNode } from 'react';
import type { TaskReport } from '../../shared/task-report';

export function TaskReportView({ report, actions }: { report: TaskReport; actions?: ReactNode }) {
  return <section className="panel task-result" aria-label="선택한 작업 결과"><div className="panel-head"><h2>{report.title}</h2>{actions}</div><p>{report.summary}</p>
    {report.sections.map((section, index) => <section key={index}><h3>{section.heading}</h3><p className="task-report-text">{section.text}</p></section>)}
    {report.evidence.length > 0 && <section><h3>원문 근거</h3>{report.evidence.map((evidence, index) => <blockquote key={`${evidence.id}-${index}`}><b>{evidence.title}</b><p>{evidence.quote}</p><small>{evidence.id} · {evidence.uri}</small></blockquote>)}</section>}
    {report.warnings.length > 0 && <ul>{report.warnings.map((warning) => <li key={warning}>{warning}</li>)}</ul>}
  </section>;
}

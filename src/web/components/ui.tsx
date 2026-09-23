import React from 'react';
import { Check, FileSearch, Info, LoaderCircle, RefreshCw } from './icons';

export function handleTabKey(event: React.KeyboardEvent<HTMLButtonElement>) {
  if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
  const tabs = Array.from(event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]') || []);
  const currentIndex = tabs.indexOf(event.currentTarget);
  const nextIndex = event.key === 'Home' ? 0
    : event.key === 'End' ? tabs.length - 1
      : (currentIndex + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
  event.preventDefault();
  tabs[nextIndex]?.focus();
  tabs[nextIndex]?.click();
}

export function IconButton({ label, children, onClick }: { label: string; children: React.ReactNode; onClick?: () => void }) {
  return <button className="icon-button" aria-label={label} title={label} onClick={onClick}>{children}</button>;
}

export function Badge({ children, tone = 'neutral' }: { children: React.ReactNode; tone?: 'neutral' | 'blue' | 'green' | 'amber' | 'red' | 'violet' }) {
  return <span className={`badge badge-${tone}`}>{children}</span>;
}

export function Empty({ icon: Icon = FileSearch, title, body, action }: { icon?: React.ElementType; title: string; body: string; action?: React.ReactNode }) {
  return <div className="empty"><Icon size={28} /><strong>{title}</strong><p>{body}</p>{action}</div>;
}

export function Loading({ label = '근거를 확인하고 있습니다' }: { label?: string }) {
  return <div className="loading" role="status"><LoaderCircle className="spin" size={18} /><span>{label}</span></div>;
}

export function ErrorNotice({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return <div className="error-notice" role="alert"><Info size={18} aria-hidden="true" /><span>{message}</span>{onRetry && <button type="button" onClick={onRetry}>다시 시도</button>}</div>;
}

export function SuccessNotice({ message }: { message: string }) {
  return <div className="success-notice" role="status"><Check size={18} aria-hidden="true" /><span>{message}</span></div>;
}

export function RefreshButton({ onClick, loading = false, disabled = false, restartable = false }: { onClick: () => unknown; loading?: boolean; disabled?: boolean; restartable?: boolean }) {
  return <button type="button" className="outline-button" onClick={() => void onClick()} disabled={(!restartable && loading) || disabled}>
    <RefreshCw size={16} className={loading ? 'spin' : ''} aria-hidden="true" /> 새로고침
  </button>;
}

export function PageHeading({ eyebrow, title, description, actions }: { eyebrow: string; title: string; description: string; actions?: React.ReactNode }) {
  return <div className="page-heading"><div><span className="eyebrow">{eyebrow}</span><h1>{title}</h1><p>{description}</p></div>{actions && <div className="heading-actions">{actions}</div>}</div>;
}

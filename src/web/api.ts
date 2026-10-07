export type AccessProfile = 'employee' | 'reviewer';
let authMode = 'demo';
export function setAuthMode(mode: string): void { authMode = mode; }

const profileHeaders: Record<AccessProfile, Record<string, string>> = {
  employee: {
    'x-principal-id': 'user_minseo',
    'x-principal-name': encodeURIComponent('김민서'),
    'x-clearance': 'confidential',
    'x-collections': 'col_policies,col_projects,col_product,col_world_history,col_world_classics,col_ancient_philosophy',
    'x-projects': 'prj_atlas,prj_portable',
    'x-roles': 'employee',
    'x-locale': 'ko-KR',
  },
  reviewer: {
    'x-principal-id': 'user_strategy',
    'x-principal-name': encodeURIComponent('전략 검토자'),
    'x-clearance': 'restricted',
    'x-collections': 'col_policies,col_projects,col_product,col_world_history,col_world_classics,col_ancient_philosophy,col_security',
    'x-projects': 'prj_atlas,prj_portable,prj_nebula',
    'x-roles': 'employee,knowledge-curator',
    'x-locale': 'ko-KR',
  },
};

export function getProfile(): AccessProfile {
  const value = localStorage.getItem('paikp-profile');
  return value === 'reviewer' ? 'reviewer' : 'employee';
}

export function setProfile(profile: AccessProfile): void {
  localStorage.setItem('paikp-profile', profile);
}

export async function api<T>(path: string, options: RequestInit = {}): Promise<T> {
  const isForm = options.body instanceof FormData;
  const method = (options.method || 'GET').toUpperCase();
  const headers = new Headers(authMode === 'demo' ? profileHeaders[getProfile()] : {});
  if (!isForm) headers.set('content-type', 'application/json');
  if (method !== 'GET' && method !== 'HEAD') headers.set('idempotency-key', crypto.randomUUID());
  new Headers(options.headers).forEach((value, key) => headers.set(key, value));
  const response = await fetch(path, {
    ...options,
    headers,
  });
  if (response.status === 204) return undefined as T;
  if (response.status === 401 && (authMode === 'oidc' || authMode === 'local')) window.dispatchEvent(new Event('paikp-session-expired'));
  const payload = await response.json().catch(() => null) as Record<string, unknown> | null;
  if (!response.ok) throw new ApiError(String(payload?.detail || payload?.title || '요청을 처리하지 못했습니다. 잠시 후 다시 시도하세요.'), response.status, String(payload?.code || 'API_ERROR'));
  if (payload === null) throw new ApiError('서버 응답을 읽을 수 없습니다. 잠시 후 다시 시도하세요.', response.status, 'INVALID_RESPONSE');
  return payload as T;
}

export class ApiError extends Error {
  constructor(message: string, public status: number, public code: string) { super(message); }
}

export function formatDate(value: string, includeTime = false): string {
  const date = new Date(value);
  return new Intl.DateTimeFormat('ko-KR', {
    year: 'numeric', month: 'short', day: 'numeric',
    ...(includeTime ? { hour: '2-digit', minute: '2-digit' } : {}),
  }).format(date);
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
}

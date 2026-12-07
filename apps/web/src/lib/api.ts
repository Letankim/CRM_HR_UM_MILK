import type {
  ApiErrorEnvelope,
  ApiSuccessEnvelope,
  ListMeta,
  ValidationErrorDetail,
} from '@umbm/shared';
import { markSelfAction } from './notification-sound';

export const SESSION_STORAGE_FLAG = 'umbm_has_session';
export const PIN_CHANGE_REQUIRED_EVENT = 'umbm:pin-change-required';

export function markSessionActive(active: boolean): void {
  if (typeof window === 'undefined') return;
  try {
    if (active) window.localStorage.setItem(SESSION_STORAGE_FLAG, '1');
    else window.localStorage.removeItem(SESSION_STORAGE_FLAG);
  } catch {
    // ignore storage errors
  }
}

export function hasSessionFlag(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.localStorage.getItem(SESSION_STORAGE_FLAG) === '1';
  } catch {
    return false;
  }
}

/**
 * Lỗi gọi API phía Client, giữ nguyên danh sách lỗi từng trường (details)
 * để hiển thị trực tiếp dưới từng ô nhập liệu của Ant Design Form.
 */
export class ApiClientError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details: ValidationErrorDetail[] = [],
    public readonly requestId: string = '',
  ) {
    super(message);
    this.name = 'ApiClientError';
  }
}

const BASE = process.env.NEXT_PUBLIC_API_BASE ?? '/api';

let refreshing: Promise<boolean> | null = null;
let redirectingToLogin = false;
const latestVersionByPath = new Map<string, number>();
const inflightGets = new Map<string, Promise<ApiSuccessEnvelope<unknown, unknown>>>();

export type VersionConflictPrompter = (latestVersion: number) => Promise<boolean>;
let versionConflictPrompter: VersionConflictPrompter | null = null;

export function setVersionConflictPrompter(prompter: VersionConflictPrompter | null): void {
  versionConflictPrompter = prompter;
}

export async function refreshSession(): Promise<boolean> {
  refreshing ??= fetch(`${BASE}/auth/refresh`, {
    method: 'POST',
    credentials: 'include',
    headers: { 'x-umbm-client': 'web' },
  })
    .then(async (r) => {
      if (r.ok) {
        const json = (await r.json().catch(() => null)) as { data?: { socketToken?: string | null } } | null;
        const nextToken = json?.data?.socketToken;
        if (nextToken && typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent<string>('umbm:socket-token-refreshed', { detail: nextToken }));
        }
      }
      return r.ok;
    })
    .catch(() => false)
    .finally(() => {
      setTimeout(() => (refreshing = null), 0);
    });
  return refreshing;
}

function handleUnauthorizedRedirect(): void {
  markSessionActive(false);
  if (typeof window === 'undefined' || redirectingToLogin) return;
  const pathname = window.location.pathname;
  if (pathname === '/login' || pathname === '/nv/login' || pathname === '/rsvp' || pathname.startsWith('/rsvp/') || pathname === '/dev' || pathname === '/dev-monitor' || pathname.startsWith('/dev-monitor/')) return;

  redirectingToLogin = true;
  if (typeof window !== 'undefined') window.setTimeout(() => { redirectingToLogin = false; }, 5000);
  void fetch(`${BASE}/auth/logout`, {
    method: 'POST',
    credentials: 'include',
    headers: { 'x-umbm-client': 'web' },
  })
    .catch(() => undefined)
    .finally(() => {
      const isEmployee = pathname === '/nv' || pathname.startsWith('/nv/');
      const loginUrl = isEmployee ? '/nv/login' : '/login';
      const current = `${pathname}${window.location.search || ''}`;
      const nextParam = pathname !== '/' && pathname !== '/nv' ? `?next=${encodeURIComponent(current)}` : '';
      window.location.replace(`${loginUrl}${nextParam}`);
    });
}

async function executeRequestEnvelope<TData, TMeta = Record<string, unknown> | null>(
  method: string,
  path: string,
  body?: unknown,
  retried = false,
  versionRetryCount = 0,
): Promise<ApiSuccessEnvelope<TData, TMeta>> {
  let effectiveBody = body;
  if (effectiveBody && typeof effectiveBody === 'object' && !Array.isArray(effectiveBody) && typeof (effectiveBody as Record<string, unknown>).version === 'number') {
    const knownVersion = latestVersionByPath.get(path);
    const currentVersion = (effectiveBody as Record<string, unknown>).version as number;
    if (knownVersion && knownVersion > currentVersion) {
      effectiveBody = { ...(effectiveBody as Record<string, unknown>), version: knownVersion };
    }
  }

  const isAuthEndpoint = path === '/auth/login' || path === '/auth/refresh' || path === '/auth/logout' || path.startsWith('/public/');
  const isUserMutation = method !== 'GET' && !isAuthEndpoint && !path.endsWith('/read') && !path.endsWith('/mark-all-read');
  if (isUserMutation) markSelfAction();

  const res = await fetch(`${BASE}${path}`, {
    method,
    credentials: 'include',
    headers: {
      'x-umbm-client': 'web',
      ...(typeof window !== 'undefined' ? { 'x-umbm-origin': window.location.origin } : {}),
      ...(effectiveBody === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: effectiveBody === undefined ? undefined : JSON.stringify(effectiveBody),
    cache: 'no-store',
  });
  if (isUserMutation) markSelfAction();

  if (res.status === 401 && !retried && !isAuthEndpoint) {
    if (await refreshSession()) return executeRequestEnvelope<TData, TMeta>(method, path, effectiveBody, true, versionRetryCount);
  }

  const payload = (await res.json().catch(() => null)) as ApiSuccessEnvelope<TData, TMeta> | ApiErrorEnvelope | null;

  if (!res.ok || !payload || payload.success === false) {
    const errPayload = payload as ApiErrorEnvelope | null;
    const code = errPayload?.errors?.code ?? 'HTTP_ERROR';
    const message = errPayload?.message ?? `Yêu cầu thất bại (Mã HTTP ${res.status})`;
    const details = errPayload?.errors?.details ?? [];
    const reqId = errPayload?.request_id ?? '';

    if (res.status === 401 && !isAuthEndpoint) handleUnauthorizedRedirect();
    if (res.status === 403 && code === 'PIN_CHANGE_REQUIRED' && typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent(PIN_CHANGE_REQUIRED_EVENT));
    }

    if (res.status === 409 && code === 'VERSION_CONFLICT' && versionRetryCount < 2 && effectiveBody && typeof effectiveBody === 'object' && !Array.isArray(effectiveBody) && 'version' in effectiveBody) {
      const latestVersion = Number(details.find((d) => d.field === 'version')?.rejected_value);
      if (Number.isInteger(latestVersion) && latestVersion > 0) {
        if (!latestVersionByPath.has(path) && latestVersionByPath.size >= 200) {
          const oldest = latestVersionByPath.keys().next().value;
          if (oldest) latestVersionByPath.delete(oldest);
        }
        latestVersionByPath.set(path, latestVersion);
        const shouldApply = versionConflictPrompter ? await versionConflictPrompter(latestVersion) : true;
        if (shouldApply) {
          const nextBody = { ...(effectiveBody as Record<string, unknown>), version: latestVersion };
          return executeRequestEnvelope<TData, TMeta>(method, path, nextBody, retried, versionRetryCount + 1);
        }
        throw new ApiClientError(409, code, 'Đã giữ nguyên nội dung bạn đang nhập trên biểu mẫu. Bấm Lưu lần nữa khi bạn sẵn sàng áp dụng.', [], reqId);
      }
    }

    throw new ApiClientError(res.status, code, message, details, reqId);
  }

  latestVersionByPath.delete(path);
  redirectingToLogin = false;
  if (path === '/auth/me' || path === '/auth/login') markSessionActive(true);
  return payload;
}

function requestEnvelope<TData, TMeta = Record<string, unknown> | null>(
  method: string,
  path: string,
  body?: unknown,
): Promise<ApiSuccessEnvelope<TData, TMeta>> {
  if (method === 'GET') {
    const existing = inflightGets.get(path);
    if (existing) return existing as Promise<ApiSuccessEnvelope<TData, TMeta>>;
    const pending = executeRequestEnvelope<TData, TMeta>('GET', path).finally(() => {
      inflightGets.delete(path);
    });
    inflightGets.set(path, pending as Promise<ApiSuccessEnvelope<unknown, unknown>>);
    return pending;
  }
  inflightGets.clear();
  return executeRequestEnvelope<TData, TMeta>(method, path, body);
}

export const api = {
  get: async <T>(path: string): Promise<T> => (await requestEnvelope<T>('GET', path)).data,
  list: async <TItem>(path: string): Promise<ApiSuccessEnvelope<TItem[], ListMeta>> => requestEnvelope<TItem[], ListMeta>('GET', path),
  post: async <T = unknown>(path: string, body?: unknown): Promise<T> => (await requestEnvelope<T>('POST', path, body ?? {})).data,
  put: async <T = unknown>(path: string, body?: unknown): Promise<T> => (await requestEnvelope<T>('PUT', path, body ?? {})).data,
  del: async <T = unknown>(path: string, body?: unknown): Promise<T> => (await requestEnvelope<T>('DELETE', path, body)).data,
  delete: async <T = unknown>(path: string, body?: unknown): Promise<T> => (await requestEnvelope<T>('DELETE', path, body)).data,
};

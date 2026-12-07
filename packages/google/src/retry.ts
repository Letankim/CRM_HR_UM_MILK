/**
 * Retry với exponential backoff + jitter cho lỗi tạm thời của Google API
 * (429 quota, 5xx, timeout, mất mạng).
 */

export interface RetryOptions {
  retries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  onRetry?: (attempt: number, error: unknown) => void;
}

const RETRYABLE_NET_CODES = new Set([
  'ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'EAI_AGAIN', 'ENOTFOUND', 'ESOCKETTIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET',
]);
const RETRYABLE_403_REASONS = new Set(['rateLimitExceeded', 'userRateLimitExceeded', 'quotaExceeded', 'backendError']);

export function isRetryableGoogleError(error: unknown): boolean {
  const e = error as {
    code?: number | string;
    status?: number;
    cause?: { code?: string };
    errors?: Array<{ reason?: string }>;
    response?: { status?: number; data?: { error?: { errors?: Array<{ reason?: string }> } } };
  };
  const status = Number(e?.response?.status ?? e?.status ?? e?.code);
  if (status === 408 || status === 429 || (status >= 500 && status < 600)) return true;
  if (status === 403) {
    const reasons = [
      ...(e?.errors ?? []).map((x) => x?.reason),
      ...(e?.response?.data?.error?.errors ?? []).map((x) => x?.reason),
    ];
    if (reasons.some((r) => r && RETRYABLE_403_REASONS.has(r))) return true;
  }
  const code = String(e?.code ?? '');
  const causeCode = String(e?.cause?.code ?? '');
  return RETRYABLE_NET_CODES.has(code) || RETRYABLE_NET_CODES.has(causeCode);
}

function getRetryAfterMs(error: unknown): number | null {
  const headers = (error as { response?: { headers?: Record<string, string | undefined> } })?.response?.headers;
  const raw = headers?.['retry-after'] ?? headers?.['Retry-After'];
  if (!raw) return null;
  const sec = Number(raw);
  if (Number.isFinite(sec) && sec > 0) return Math.min(60_000, sec * 1000);
  const ts = Date.parse(raw);
  if (Number.isFinite(ts) && ts > Date.now()) return Math.min(60_000, ts - Date.now());
  return null;
}

/** Lỗi do refresh token bị thu hồi / hết hạn — cần cấp lại bằng "pnpm google:auth". */
export function isAuthRevokedError(error: unknown): boolean {
  const e = error as { response?: { data?: { error?: string } }; message?: string };
  return e?.response?.data?.error === 'invalid_grant' || /invalid_grant/i.test(e?.message ?? '');
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function withRetry<T>(fn: () => Promise<T>, opts: RetryOptions = {}): Promise<T> {
  // Mặc định chờ tổng cộng hơn 60 giây: đủ để vượt qua một cửa sổ quota "mỗi phút" (429)
  // khi toàn bộ hệ thống dùng chung quota của MỘT tài khoản Gmail.
  const retries = opts.retries ?? 7;
  const base = opts.baseDelayMs ?? 1_000;
  const max = opts.maxDelayMs ?? 32_000;
  let attempt = 0;
  for (;;) {
    try {
      return await fn();
    } catch (error) {
      attempt += 1;
      if (attempt > retries || !isRetryableGoogleError(error)) throw error;
      opts.onRetry?.(attempt, error);
      const retryAfter = getRetryAfterMs(error);
      const delay = retryAfter ?? Math.min(max, base * 2 ** (attempt - 1));
      // Jitter 50–100% để các request không cùng thử lại một lúc.
      await sleep(retryAfter ? retryAfter : delay / 2 + Math.random() * (delay / 2));
    }
  }
}

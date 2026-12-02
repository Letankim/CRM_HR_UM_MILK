import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { Errors } from './errors.js';

const BLOCKED_HOST_SUFFIXES = ['.localhost', '.local', '.internal', '.localdomain'];
const MAX_REDIRECTS = 3;
export const DEFAULT_SAFE_FETCH_MAX_BYTES = 20 * 1024 * 1024;

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split('.').map((n) => Number.parseInt(n, 10));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a >= 224) return true;
  return false;
}

export function isPrivateIpAddress(rawIp: string): boolean {
  const ip = rawIp.trim().replace(/^\[|\]$/g, '').split('%')[0]!.toLowerCase();
  if (!ip) return true;
  const v = isIP(ip);
  if (v === 4) return isPrivateIpv4(ip);
  if (v === 6) {
    if (ip === '::' || ip === '::1') return true;
    if (ip.startsWith('::ffff:')) {
      const tail = ip.slice(7);
      if (isIP(tail) === 4) return isPrivateIpv4(tail);
      const hexParts = tail.split(':');
      if (hexParts.length === 2) {
        const hi = Number.parseInt(hexParts[0]!, 16), lo = Number.parseInt(hexParts[1]!, 16);
        if (Number.isFinite(hi) && Number.isFinite(lo)) {
          return isPrivateIpv4(`${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`);
        }
      }
      return true;
    }
    const firstWord = Number.parseInt(ip.split(':')[0] || '0', 16);
    if ((firstWord & 0xfe00) === 0xfc00) return true; // fc00::/7
    if ((firstWord & 0xffc0) === 0xfe80) return true; // fe80::/10
    if ((firstWord & 0xff00) === 0xff00) return true; // ff00::/8 multicast
    return false;
  }
  return true;
}

export async function assertSafeExternalUrl(rawUrl: string): Promise<URL> {
  let url: URL;
  try { url = new URL(rawUrl); } catch { throw Errors.badRequest('Đường dẫn URL bên ngoài không hợp lệ'); }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw Errors.badRequest('Chỉ hỗ trợ giao thức HTTP/HTTPS an toàn');
  }
  if (url.username || url.password) {
    throw Errors.badRequest('Đường dẫn URL không được chứa thông tin xác thực');
  }
  const host = url.hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host || host === 'localhost' || host === 'metadata.google.internal' || BLOCKED_HOST_SUFFIXES.some((s) => host.endsWith(s))) {
    throw Errors.forbidden('Không cho phép truy vấn địa chỉ mạng nội bộ hoặc localhost');
  }
  if (isIP(host)) {
    if (isPrivateIpAddress(host)) throw Errors.forbidden('Không cho phép truy vấn địa chỉ IP nội bộ');
    return url;
  }
  const addrs = await lookup(host, { all: true }).catch(() => null);
  if (!addrs || addrs.length === 0) throw Errors.badRequest('Không thể phân giải tên miền nguồn tệp bên ngoài');
  if (addrs.some((a) => isPrivateIpAddress(a.address))) {
    throw Errors.forbidden('Tên miền đích phân giải về địa chỉ IP nội bộ không được phép');
  }
  return url;
}

export async function readBoundedResponseBuffer(res: Response, maxBytes = DEFAULT_SAFE_FETCH_MAX_BYTES): Promise<Buffer> {
  const declared = Number(res.headers.get('content-length') || 0);
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw Errors.badRequest(`Kích thước tệp vượt quá giới hạn cho phép (${Math.round(maxBytes / (1024 * 1024))}MB)`);
  }
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw Errors.badRequest(`Dữ liệu phản hồi vượt quá giới hạn tối đa ${Math.round(maxBytes / (1024 * 1024))}MB`);
        }
        chunks.push(Buffer.from(value));
      }
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

export async function safeFetchExternal(
  rawUrl: string,
  opts: { method?: 'GET' | 'HEAD'; timeoutMs?: number } = {},
): Promise<Response> {
  let current = await assertSafeExternalUrl(rawUrl);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const res = await fetch(current.toString(), {
      method: opts.method ?? 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(opts.timeoutMs ?? 9_000),
    });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      await res.body?.cancel().catch(() => undefined);
      if (!loc || hop === MAX_REDIRECTS) throw Errors.badRequest('Chuyển hướng URL vượt quá giới hạn cho phép');
      current = await assertSafeExternalUrl(new URL(loc, current).toString());
      continue;
    }
    return res;
  }
  throw Errors.badRequest('Không thể tải tài nguyên từ liên kết đã cung cấp');
}

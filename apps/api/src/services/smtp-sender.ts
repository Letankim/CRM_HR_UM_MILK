import dns from 'node:dns';
import tls from 'node:tls';

export interface SmtpConfig {
  host: string;
  port: number;
  user: string;
  pass: string;
  fromName: string;
}

export interface SmtpSendInput {
  to: string;
  subject: string;
  html: string;
}

const relayOrigins = new Set<string>();
let relaySecret = '';
let preferHttpsRelay = false;
const SAFE_EMAIL_RE = /^[^\s\r\n<>@]+@[^\s\r\n<>@]+\.[^\s\r\n<>@]+$/;

export function configureSmtpRelay(params: { origin?: string; publicOrigin?: string; secret?: string }): void {
  relayOrigins.clear();
  relaySecret = (params.secret || '').trim();
  for (const raw of [params.origin, params.publicOrigin]) {
    registerSmtpRelayOrigin(raw);
  }
}

export function registerSmtpRelayOrigin(raw?: string): void {
  if (!raw) return;
  try {
    const normalized = raw.startsWith('http://') || raw.startsWith('https://') ? raw : `https://${raw}`;
    const u = new URL(normalized);
    const host = u.hostname.toLowerCase();
    if (u.protocol !== 'https:' || host === 'localhost' || host === '127.0.0.1' || host.endsWith('.onrender.com')) return;
    relayOrigins.add(u.origin);
  } catch { /* Bỏ qua URL không hợp lệ */ }
}

export function hasSmtpRelayOrigin(): boolean { return relayOrigins.size > 0 && Boolean(relaySecret); }

export function getPublicFrontendOrigin(fallbackOrigin: string): string {
  const fb = (fallbackOrigin || '').trim().replace(/\/+$/, '');
  if (!fb || /^https?:\/\/[^/]+\.onrender\.com$/i.test(fb)) {
    const relay = Array.from(relayOrigins)[0];
    if (relay) return relay;
  }
  return fb || 'http://localhost:3000';
}

export function formatSmtpError(err: unknown): string {
  if (!err) return 'Lỗi kết nối SMTP';
  const e = err as Error & { code?: string; errors?: Array<Error & { code?: string }> };
  if (e.message && e.message.trim()) return e.message.trim();
  if (Array.isArray(e.errors) && e.errors.length > 0) {
    const parts = e.errors.map((sub) => sub?.message || sub?.code || '').filter(Boolean);
    if (parts.length > 0) return `Lỗi kết nối SMTP (${parts.join(' | ')})`;
  }
  if (e.code) return `Lỗi kết nối SMTP (${e.code})`;
  return 'Lỗi kết nối SMTP';
}

function assertSafeAddr(addr: string, label: string): string {
  const clean = addr.trim();
  if (/[\r\n<>]/.test(clean) || !SAFE_EMAIL_RE.test(clean)) {
    throw new Error(`Địa chỉ ${label} không hợp lệ để gửi SMTP`);
  }
  return clean;
}

const encodeMimeWord = (text: string): string => `=?UTF-8?B?${Buffer.from(text.replace(/[\r\n]+/g, ' '), 'utf8').toString('base64')}?=`;
const wrapBase64 = (html: string): string => Buffer.from(html, 'utf8').toString('base64').replace(/(.{76})/g, '$1\r\n');

async function sendViaHttpsRelay(mail: SmtpSendInput): Promise<void> {
  const origins = Array.from(relayOrigins);
  if (origins.length === 0 || !relaySecret) throw new Error('Không có trạm trung chuyển HTTPS hợp lệ');
  let lastErr = 'Lỗi kết nối trạm trung chuyển HTTPS';
  for (const origin of origins) {
    try {
      const res = await fetch(`${origin}/api/smtp-relay`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-umbm-relay-secret': relaySecret },
        body: JSON.stringify({ mail }),
        signal: AbortSignal.timeout(14000),
      });
      if (res.ok) return;
      const body = (await res.json().catch(() => ({}))) as { message?: string };
      lastErr = body.message || `Trạm trung chuyển trả mã ${res.status}`;
    } catch (err) {
      lastErr = formatSmtpError(err);
    }
  }
  throw new Error(lastErr);
}

/** Gửi email HTML trực tiếp qua SMTPS TLS (bắt buộc lấy host/port/user/pass từ biến môi trường). */
async function sendDirectSmtpTls(cfg: SmtpConfig, mail: SmtpSendInput): Promise<void> {
  const host = cfg.host.trim(), port = Number(cfg.port), cleanPass = cfg.pass.replace(/\s+/g, '');
  if (!host || !Number.isInteger(port) || port <= 0) throw new Error('Chưa cấu hình SMTP_HOST hoặc SMTP_PORT trong biến môi trường');
  const fromAddr = assertSafeAddr(cfg.user, 'người gửi'), toAddr = assertSafeAddr(mail.to, 'người nhận');
  if (!cleanPass) throw new Error('Chưa cấu hình GMAIL_APP_PASSWORD trong biến môi trường');

  const socket = tls.connect({
    host, port, servername: host,
    lookup: (hostname, opts, cb) => dns.lookup(hostname, { ...opts, family: 4 }, cb),
  });
  socket.setEncoding('utf8');
  socket.setTimeout(6500);

  let buffer = '', waiter: { resolve: (line: string) => void; reject: (err: Error) => void } | null = null;
  const rejectWaiter = (err: Error) => { if (!waiter) return; const w = waiter; waiter = null; w.reject(err); };
  const checkBuffer = () => {
    if (!waiter) return;
    const lines = buffer.split('\r\n');
    for (let i = 0; i < lines.length - 1; i++) {
      const line = lines[i]!;
      if (/^\d{3} /.test(line) || /^\d{3}$/.test(line)) {
        const consumed = lines.slice(0, i + 1).join('\r\n');
        buffer = lines.slice(i + 1).join('\r\n');
        const w = waiter; waiter = null; w.resolve(consumed);
        return;
      }
    }
  };
  socket.on('data', (chunk: string) => { buffer += chunk; checkBuffer(); });
  socket.on('error', (err) => rejectWaiter(new Error(formatSmtpError(err))));
  socket.on('close', () => rejectWaiter(new Error('Kết nối máy chủ SMTP đã đóng trước khi hoàn tất')));
  socket.on('end', () => rejectWaiter(new Error('Máy chủ SMTP đã ngắt luồng phản hồi')));
  socket.on('timeout', () => { const err = new Error('Quá thời gian kết nối tới máy chủ SMTP'); rejectWaiter(err); socket.destroy(err); });

  const readResponse = (): Promise<string> => new Promise((resolve, reject) => {
    if (socket.destroyed || !socket.readable) return reject(new Error('Kết nối SMTP không còn khả dụng'));
    waiter = { resolve, reject }; checkBuffer();
  });
  const sendCmd = async (cmd: string, expectedCodes: number[]): Promise<string> => {
    socket.write(`${cmd}\r\n`);
    const resp = await readResponse();
    const lastLine = resp.split('\r\n').pop() ?? resp, code = Number(lastLine.slice(0, 3));
    if (!expectedCodes.includes(code)) throw new Error(`SMTP lỗi (${code}): ${lastLine}`);
    return resp;
  };
  const sessionTimer = setTimeout(() => { socket.destroy(new Error('Hết thời gian phiên gửi SMTP')); }, 15_000);
  if (typeof sessionTimer.unref === 'function') sessionTimer.unref();

  try {
    const greeting = await readResponse();
    if (!greeting.startsWith('220')) throw new Error(`Máy chủ SMTP từ chối kết nối: ${greeting}`);
    await sendCmd('EHLO umbomilk.vn', [250]);
    await sendCmd('AUTH LOGIN', [334]);
    await sendCmd(Buffer.from(fromAddr, 'utf8').toString('base64'), [334]);
    await sendCmd(Buffer.from(cleanPass, 'utf8').toString('base64'), [235]);
    await sendCmd(`MAIL FROM:<${fromAddr}>`, [250]);
    await sendCmd(`RCPT TO:<${toAddr}>`, [250]);
    await sendCmd('DATA', [354]);
    const mime = [
      `From: ${encodeMimeWord(cfg.fromName)} <${fromAddr}>`, `To: <${toAddr}>`,
      `Subject: ${encodeMimeWord(mail.subject)}`, `Date: ${new Date().toUTCString()}`,
      'MIME-Version: 1.0', 'Content-Type: text/html; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', wrapBase64(mail.html), '.',
    ].join('\r\n');
    await sendCmd(mime, [250]);
    socket.write('QUIT\r\n'); socket.end();
  } catch (err) {
    socket.destroy();
    throw new Error(formatSmtpError(err));
  } finally {
    clearTimeout(sessionTimer);
  }
}

export async function sendSmtpTlsMail(cfg: SmtpConfig, mail: SmtpSendInput): Promise<void> {
  if (preferHttpsRelay && hasSmtpRelayOrigin()) {
    try { await sendViaHttpsRelay(mail); return; } catch { /* Thử lại kết nối trực tiếp */ }
  }
  try {
    await sendDirectSmtpTls(cfg, mail);
  } catch (directErr) {
    if (hasSmtpRelayOrigin()) {
      preferHttpsRelay = true;
      await sendViaHttpsRelay(mail);
      return;
    }
    throw directErr;
  }
}

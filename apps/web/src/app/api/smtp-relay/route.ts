import { NextResponse, type NextRequest } from 'next/server';
import { createHash, timingSafeEqual } from 'node:crypto';
import dns from 'node:dns';
import tls from 'node:tls';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const SAFE_EMAIL_RE = /^[^\s\r\n<>@]+@[^\s\r\n<>@]+\.[^\s\r\n<>@]+$/;

interface SmtpRelayBody {
  mail?: { to?: string; subject?: string; html?: string };
}

const stripQuotes = (v?: string): string => (v || '').trim().replace(/^["']+|["']+$/g, '').trim();

function verifyRelaySecret(provided: string | null): boolean {
  const expected = stripQuotes(process.env.SMTP_RELAY_SECRET) || stripQuotes(process.env.INTERNAL_API_TOKEN);
  const clean = stripQuotes(provided || '');
  if (!expected || !clean) return false;
  return timingSafeEqual(createHash('sha256').update(clean, 'utf8').digest(), createHash('sha256').update(expected, 'utf8').digest());
}

function classifySmtpRelayError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  if (/SMTP lỗi \((535|534)\)/.test(msg)) return 'Xác thực SMTP thất bại (535) — kiểm tra lại EMAIL_FROM_ADDRESS và App Password 16 ký tự trên Vercel';
  if (/ENOTFOUND|EAI_AGAIN/i.test(msg)) return 'Không tìm thấy máy chủ SMTP_HOST — kiểm tra lại cấu hình SMTP_HOST trên Vercel';
  if (/wrong version number|ERR_SSL|EPROTO/i.test(msg)) return 'Lỗi bắt tay TLS — kiểm tra lại SMTP_PORT=465 trên Vercel';
  if (/Quá thời gian|Hết thời gian|ETIMEDOUT/i.test(msg)) return 'Quá thời gian kết nối tới máy chủ SMTP từ trạm trung chuyển';
  return 'Không thể gửi email qua trạm trung chuyển lúc này';
}

const encodeMimeWord = (text: string): string => `=?UTF-8?B?${Buffer.from(text.replace(/[\r\n]+/g, ' '), 'utf8').toString('base64')}?=`;
const wrapBase64 = (html: string): string => Buffer.from(html, 'utf8').toString('base64').replace(/(.{76})/g, '$1\r\n');

async function deliverSmtpTls(
  cfg: { host: string; port: number; user: string; pass: string; fromName: string },
  mail: { to: string; subject: string; html: string },
): Promise<void> {
  const socket = tls.connect({
    host: cfg.host, port: cfg.port, servername: cfg.host,
    lookup: (hostname, opts, cb) => dns.lookup(hostname, { ...opts, family: 4 }, cb),
  });
  socket.setEncoding('utf8');
  socket.setTimeout(12_000);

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
  socket.on('error', (err) => rejectWaiter(err));
  socket.on('close', () => rejectWaiter(new Error('Kết nối SMTP đã đóng')));
  socket.on('end', () => rejectWaiter(new Error('Máy chủ SMTP đã ngắt kết nối')));
  socket.on('timeout', () => { const err = new Error('Quá thời gian kết nối SMTP'); rejectWaiter(err); socket.destroy(err); });

  const readResponse = (): Promise<string> => new Promise((resolve, reject) => {
    if (socket.destroyed || !socket.readable) return reject(new Error('Kết nối SMTP không khả dụng'));
    waiter = { resolve, reject }; checkBuffer();
  });
  const sendCmd = async (cmd: string, expectedCodes: number[]): Promise<string> => {
    socket.write(`${cmd}\r\n`);
    const resp = await readResponse();
    const lastLine = resp.split('\r\n').pop() ?? resp, code = Number(lastLine.slice(0, 3));
    if (!expectedCodes.includes(code)) throw new Error(`SMTP lỗi (${code})`);
    return resp;
  };
  const sessionTimer = setTimeout(() => { socket.destroy(new Error('Hết thời gian phiên SMTP')); }, 15_000);

  try {
    const greeting = await readResponse();
    if (!greeting.startsWith('220')) throw new Error('Máy chủ SMTP từ chối kết nối');
    await sendCmd('EHLO umbomilk.vn', [250]);
    await sendCmd('AUTH LOGIN', [334]);
    await sendCmd(Buffer.from(cfg.user, 'utf8').toString('base64'), [334]);
    await sendCmd(Buffer.from(cfg.pass, 'utf8').toString('base64'), [235]);
    await sendCmd(`MAIL FROM:<${cfg.user}>`, [250]);
    await sendCmd(`RCPT TO:<${mail.to}>`, [250]);
    await sendCmd('DATA', [354]);
    const mime = [
      `From: ${encodeMimeWord(cfg.fromName)} <${cfg.user}>`, `To: <${mail.to}>`,
      `Subject: ${encodeMimeWord(mail.subject)}`, `Date: ${new Date().toUTCString()}`,
      'MIME-Version: 1.0', 'Content-Type: text/html; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', wrapBase64(mail.html), '.',
    ].join('\r\n');
    await sendCmd(mime, [250]);
    socket.write('QUIT\r\n'); socket.end();
  } catch (err) {
    socket.destroy();
    throw err;
  } finally {
    clearTimeout(sessionTimer);
  }
}

export async function POST(req: NextRequest) {
  try {
    if (!verifyRelaySecret(req.headers.get('x-umbm-relay-secret'))) {
      return NextResponse.json({ success: false, message: 'Từ chối truy cập trạm trung chuyển' }, { status: 403 });
    }
    const body = (await req.json()) as SmtpRelayBody;
    const to = body.mail?.to?.trim() ?? '';
    const subject = body.mail?.subject?.trim() ?? '';
    const html = body.mail?.html ?? '';
    if (!to || !subject || !html || /[\r\n<>]/.test(to) || !SAFE_EMAIL_RE.test(to)) {
      return NextResponse.json({ success: false, message: 'Thông tin người nhận hoặc nội dung email không hợp lệ' }, { status: 400 });
    }

    const host = stripQuotes(process.env.SMTP_HOST);
    const port = Number.parseInt(stripQuotes(process.env.SMTP_PORT), 10);
    const user = stripQuotes(process.env.EMAIL_FROM_ADDRESS);
    const pass = stripQuotes(process.env.GMAIL_APP_PASSWORD).replace(/\s+/g, '');
    const fromName = stripQuotes(process.env.EMAIL_FROM_NAME) || 'Ụm Bò Milk HR';
    if (!host || !Number.isInteger(port) || port <= 0 || !user || !pass || /[\r\n<>]/.test(user) || !SAFE_EMAIL_RE.test(user)) {
      return NextResponse.json({ success: false, message: 'Chưa cấu hình đầy đủ biến môi trường SMTP tại trạm trung chuyển' }, { status: 500 });
    }

    await deliverSmtpTls({ host, port, user, pass, fromName }, { to, subject, html });
    return NextResponse.json({ success: true, message: 'Đã gửi email qua trạm trung chuyển HTTPS thành công' });
  } catch (err) {
    console.error('[smtp-relay]', err instanceof Error ? err.message : String(err));
    return NextResponse.json({ success: false, message: classifySmtpRelayError(err) }, { status: 502 });
  }
}

import { createHash, randomBytes } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import { ZodError } from 'zod';
import type { AppContext } from './context.js';
import { AppError, Errors } from './lib/errors.js';
import { buildErrorEnvelope, formatZodError } from './lib/response.js';
import { registerAuthContext } from './plugins/auth-context.js';
import { accountRoutes } from './routes/accounts.routes.js';
import { auditRoutes } from './routes/audit.routes.js';
import { authRoutes } from './routes/auth.routes.js';
import { branchRoutes } from './routes/branches.routes.js';
import { devMonitorRoutes } from './routes/dev-monitor.routes.js';
import { employeeRoutes } from './routes/employees.routes.js';
import { employeeAvatarRoutes } from './routes/employee-avatar.routes.js';
import { healthRoutes } from './routes/health.routes.js';
import { internalRoutes } from './routes/internal.routes.js';
import { payrollRoutes } from './routes/payroll.routes.js';
import { scheduleRoutes } from './routes/schedules.routes.js';
import { leaveSwapRoutes } from './routes/leave-swap.routes.js';
import { operationsConfigRoutes } from './routes/operations-config.routes.js';
import { schedulePlannerRoutes } from './routes/schedule-planner.routes.js';
import { officeScheduleRoutes } from './routes/office-schedule.routes.js';
import { shiftSwapRoutes } from './routes/shift-swap.routes.js';
import { attendanceRoutes } from './routes/attendance.routes.js';
import { myAttendanceRoutes } from './routes/my-attendance.routes.js';
import { myEarningsRoutes } from './routes/my-earnings.routes.js';
import { recruitmentTestRoutes } from './routes/recruitment-test.routes.js';
import { systemCommsRoutes } from './routes/system-comms.routes.js';
import { notificationRoutes } from './routes/notifications.routes.js';
import { ticketRoutes } from './routes/tickets.routes.js';
import { configureSmtpRelay } from './services/smtp-sender.js';

export function buildAllowedCorsOrigins(env: AppContext['env']): Set<string> {
  const list = [env.API_PUBLIC_ORIGIN, ...env.CORS_ALLOWED_ORIGINS.split(',')].map((x) => x.trim().replace(/\/+$/, '')).filter(Boolean);
  return new Set(list);
}

export function isOriginAllowed(origin: string | undefined, allowed: Set<string>, allowLocalhost: boolean): boolean {
  if (!origin) return false;
  const clean = origin.trim().replace(/\/+$/, '');
  if (allowed.has(clean)) return true;
  if (allowLocalhost && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(clean)) return true;
  return false;
}

export function resolveRateLimitKey(req: { ip: string; auth?: { user?: { id?: string } } | null }): string {
  const uid = req.auth?.user?.id;
  return uid ? `usr_${createHash('sha256').update(uid).digest('hex').slice(0, 16)}` : `ip_${req.ip}`;
}

export async function buildApp(ctx: AppContext, opts: { logger?: boolean } = {}): Promise<FastifyInstance> {
  configureSmtpRelay({
    origin: ctx.env.SMTP_RELAY_ORIGIN,
    publicOrigin: ctx.env.API_PUBLIC_ORIGIN,
    secret: ctx.env.SMTP_RELAY_SECRET || ctx.env.INTERNAL_API_TOKEN,
  });
  const allowedOrigins = buildAllowedCorsOrigins(ctx.env);
  const isDev = ctx.env.NODE_ENV === 'development';
  const allowLocalhost = ctx.env.NODE_ENV !== 'production';
  const app = Fastify({
    trustProxy: (_addr: string, hop: number) => hop < 1,
    bodyLimit: 25 * 1024 * 1024,
    routerOptions: { maxParamLength: 500 },
    genReqId: () => `req_${randomBytes(8).toString('hex')}`,
    logger:
      opts.logger === false
        ? false
        : {
            level: isDev ? 'debug' : 'info',
            redact: ['req.headers.cookie', 'req.headers["x-internal-token"]', 'req.headers["x-dev-monitor-key"]', 'res.headers["set-cookie"]'],
            transport: isDev ? { target: 'pino-pretty', options: { translateTime: 'SYS:HH:MM:ss' } } : undefined,
          },
  });

  // Hỗ trợ CORS an toàn theo allowlist cấu hình cho mô hình Frontend Vercel + Backend Render
  app.addHook('onRequest', async (request, reply) => {
    const origin = request.headers.origin;
    if (isOriginAllowed(origin, allowedOrigins, allowLocalhost)) {
      reply.header('Access-Control-Allow-Origin', origin!);
      reply.header('Access-Control-Allow-Credentials', 'true');
      reply.header('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
      reply.header('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-umbm-client, x-umbm-origin, x-internal-token, x-dev-monitor-key');
    }
    if (request.method === 'OPTIONS') {
      return reply.code(204).send();
    }
    if (request.url === '/' || request.url.startsWith('/api/health')) {
      return;
    }
    await ctx.db.waitReady();
  });

  await app.register(cookie);
  registerAuthContext(app, ctx.tokens, ctx.auth);
  await app.register(helmet, { contentSecurityPolicy: false });
  await app.register(rateLimit, { global: true, max: 600, timeWindow: '1 minute', keyGenerator: (req) => resolveRateLimitKey(req) });

  app.addHook('preHandler', async (request) => {
    if (['GET', 'HEAD', 'OPTIONS'].includes(request.method)) return;
    if (request.url.startsWith('/api/auth/') || request.url.startsWith('/api/internal/') || request.url.startsWith('/api/dev/')) return;
    const mnt = ctx.db.maintenance.all()[0];
    if (mnt?.enabled && request.auth && request.auth.user.role !== 'ADMIN') {
      throw Errors.badRequest(mnt.message || 'Hệ thống đang trong chế độ bảo trì định kỳ, tạm thời khóa thao tác ghi dữ liệu mới.');
    }
  });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof AppError) {
      return reply
        .code(error.statusCode)
        .send(buildErrorEnvelope(request, error.code, error.message, error.details));
    }
    if (error instanceof ZodError) {
      const details = formatZodError(error, request);
      return reply
        .code(400)
        .send(buildErrorEnvelope(request, 'VALIDATION_ERROR', 'Dữ liệu gửi lên không hợp lệ', details));
    }
    const err = error as Error & { statusCode?: number };
    const status = err.statusCode ?? 500;
    if (status === 429) {
      return reply
        .code(429)
        .send(buildErrorEnvelope(request, 'RATE_LIMITED', 'Quá nhiều yêu cầu trong thời gian ngắn, vui lòng thử lại sau'));
    }
    if (status < 500) {
      const msg = status === 413 ? 'Kích thước dữ liệu hoặc tệp tải lên vượt quá giới hạn cho phép'
        : /JSON|Unexpected token/i.test(err.message || '') ? 'Dữ liệu JSON gửi lên không đúng định dạng'
        : err.message || 'Yêu cầu không hợp lệ';
      return reply.code(status).send(buildErrorEnvelope(request, 'REQUEST_ERROR', msg));
    }
    request.log.error({ err: error }, 'Unhandled error');
    return reply
      .code(500)
      .send(buildErrorEnvelope(request, 'INTERNAL_ERROR', 'Lỗi hệ thống nội bộ, vui lòng thử lại sau'));
  });

  app.setNotFoundHandler((request, reply) => {
    reply
      .code(404)
      .send(buildErrorEnvelope(request, 'NOT_FOUND', 'Không tìm thấy đường dẫn API yêu cầu'));
  });

  await app.register(async (i) => healthRoutes(i, ctx));
  await app.register(async (i) => authRoutes(i, ctx));
  await app.register(async (i) => accountRoutes(i, ctx));
  await app.register(async (i) => employeeRoutes(i, ctx));
  await app.register(async (i) => employeeAvatarRoutes(i, ctx));
  await app.register(async (i) => branchRoutes(i, ctx));
  await app.register(async (i) => scheduleRoutes(i, ctx));
  await app.register(async (i) => leaveSwapRoutes(i, ctx));
  await app.register(async (i) => shiftSwapRoutes(i, ctx));
  await app.register(async (i) => schedulePlannerRoutes(i, ctx));
  await app.register(async (i) => officeScheduleRoutes(i, ctx));
  await app.register(async (i) => operationsConfigRoutes(i, ctx));
  await app.register(async (i) => attendanceRoutes(i, ctx));
  await app.register(async (i) => myAttendanceRoutes(i, ctx));
  await app.register(async (i) => myEarningsRoutes(i, ctx));
  await app.register(async (i) => recruitmentTestRoutes(i, ctx));
  await app.register(async (i) => systemCommsRoutes(i, ctx));
  await app.register(async (i) => notificationRoutes(i, ctx));
  await app.register(async (i) => ticketRoutes(i, ctx));
  await app.register(async (i) => payrollRoutes(i, ctx));
  await app.register(async (i) => auditRoutes(i, ctx));
  await app.register(async (i) => internalRoutes(i, ctx));
  await app.register(async (i) => devMonitorRoutes(i, ctx));

  return app;
}

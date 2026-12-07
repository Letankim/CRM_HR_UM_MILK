import { isAuthRevokedError } from '@umbm/google';
import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../context.js';
import type { PostgresSyncedSheetsGateway } from '../postgres/pg-synced-gateway.js';
import type { Realtime } from '../realtime/realtime.js';
import { flushCoalescedPhotoPatches } from '../routes/attendance-photo-storage.js';
import { startAnnouncementScheduler, sweepDueScheduledAnnouncements } from './announcement-scheduler.service.js';
import { flushBackgroundSideEffects, loadDatabaseWithRetry } from './background-write.js';
import { startInterviewReminderScheduler, sweepUpcomingInterviewReminders } from './interview-reminder.service.js';
import { ensureSyncedNotifications } from './notification-sync.service.js';
import { ensurePublishedPeriodPayslips } from './payslip.service.js';
import { startRecruitmentFormSyncScheduler, syncRecruitmentFormFromGoogleSheet } from './recruitment-form-sync.service.js';
import { hasSmtpRelayOrigin } from './smtp-sender.js';
import { ensureStartupOnePersonPerShiftMigration } from './staffing-one-per-shift.service.js';

let guardsInstalled = false;

export function installProcessGuards(
  getLog: () => { error: (obj: object, msg: string) => void } | undefined,
): void {
  if (guardsInstalled) return;
  guardsInstalled = true;
  process.on('unhandledRejection', (reason) => {
    const log = getLog();
    if (log) log.error({ err: reason }, 'Unhandled promise rejection');
    else console.error('[unhandledRejection]', reason);
  });
  process.on('uncaughtExceptionMonitor', (err) => {
    const log = getLog();
    if (log) log.error({ err }, 'Uncaught exception monitor');
    else console.error('[uncaughtExceptionMonitor]', err);
  });
}

export async function runServerBoot(params: {
  ctx: AppContext;
  pgGateway: PostgresSyncedSheetsGateway | null;
  app: FastifyInstance;
  releaseBootGate: () => void;
}): Promise<{ stopSchedulers: () => void }> {
  const { ctx, pgGateway, app, releaseBootGate } = params;
  const { env, db, email, reconciliation, backup } = ctx;
  let stopAnnouncementScheduler = () => {};
  let stopInterviewReminderScheduler = () => {};
  let stopFormSyncScheduler = () => {};

  try {
    if (pgGateway) await pgGateway.initialize();
    await loadDatabaseWithRetry(
      () => db.loadAll(),
      isAuthRevokedError,
      (attempt, err) => app.log.warn({ attempt, err }, 'Thử nạp lại Google Sheets sau lỗi tạm thời'),
    );
    email.hydrateFromDatabase();
    await ensureStartupOnePersonPerShiftMigration(ctx, 'startup-sync').catch(() => undefined);
    await reconciliation.scanAndRepair({ autoFix: true, actorId: 'startup-sync' }).catch(() => undefined);
    await ensurePublishedPeriodPayslips(ctx, 'startup-sync', {
      skipEmail: env.NODE_ENV === 'production' && !hasSmtpRelayOrigin(),
    }).catch(() => undefined);
    await sweepDueScheduledAnnouncements(ctx, 'startup-sync').catch(() => undefined);
    await sweepUpcomingInterviewReminders(ctx, Date.now(), 'startup-sync').catch(() => undefined);
    await syncRecruitmentFormFromGoogleSheet(ctx, { actorId: 'startup-sync' }).catch(() => undefined);
    await ensureSyncedNotifications(ctx).catch(() => undefined);
    db.startAutoRefresh(env.CACHE_REFRESH_SECONDS, app.log);
    backup.startEmbeddedScheduler(app.log);
    stopAnnouncementScheduler = startAnnouncementScheduler(ctx, app.log);
    stopInterviewReminderScheduler = startInterviewReminderScheduler(ctx, app.log);
    stopFormSyncScheduler = startRecruitmentFormSyncScheduler(ctx, app.log);
  } catch (err) {
    const revoked = isAuthRevokedError(err);
    const userMsg = revoked
      ? 'Kết nối dữ liệu Google Sheets tạm thời gián đoạn do phiên ủy quyền Google đã hết hạn. Vui lòng liên hệ Quản trị viên hệ thống để gia hạn kết nối.'
      : 'Hệ thống đang tạm gián đoạn kết nối dữ liệu Google Sheets, vui lòng thử lại sau ít phút.';
    const logMsg = revoked
      ? 'Kết nối Google OAuth tạm ngưng: GOOGLE_OAUTH_REFRESH_TOKEN đã hết hạn hoặc bị thu hồi (invalid_grant). Quản trị viên vui lòng chuyển OAuth Consent Screen sang In Production, chạy "pnpm google:auth" và cập nhật GOOGLE_OAUTH_REFRESH_TOKEN trên Render.'
      : `Không thể nạp dữ liệu Google Sheets khi khởi động: ${(err as Error).message}`;
    db.setBootError(userMsg);
    app.log.error({ err: revoked ? { code: 'invalid_grant' } : err }, logMsg);
  } finally {
    releaseBootGate();
  }

  return {
    stopSchedulers: () => {
      stopAnnouncementScheduler();
      stopInterviewReminderScheduler();
      stopFormSyncScheduler();
    },
  };
}

export function registerGracefulShutdown(params: {
  ctx: AppContext;
  app: FastifyInstance;
  pgGateway: PostgresSyncedSheetsGateway | null;
  getRealtime: () => Realtime | null;
  getStopSchedulers: () => () => void;
}): void {
  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    const { ctx, app, pgGateway, getRealtime, getStopSchedulers } = params;
    app.log.info(`Nhận ${signal}, đang dừng — chờ hàng đợi ghi hoàn tất...`);
    getStopSchedulers()();
    await ctx.backup.stopEmbeddedScheduler();
    ctx.db.stopAutoRefresh();
    await getRealtime()?.close();
    await app.close();
    await flushCoalescedPhotoPatches(ctx);
    await flushBackgroundSideEffects();
    await ctx.db.flushAllWrites();
    await ctx.db.queue.drain();
    await pgGateway?.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

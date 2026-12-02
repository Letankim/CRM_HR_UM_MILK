import { clearDriveFolderCache, createGoogleClients, downloadFile, ensureFolderPath, findExistingFolderPath, getFileMeta, isAuthRevokedError, listFolderFiles, uploadFile } from '@umbm/google';
import { DRIVE_FOLDERS } from '@umbm/shared';
import { readFileSync } from 'node:fs';
import { AuthService } from './auth/auth.service.js';
import { TokenService } from './auth/tokens.js';
import { buildApp } from './app.js';
import { loadEnv, sheetIds } from './config/env.js';
import type { AppContext, GoogleStatus } from './context.js';
import { Database } from './data/database.js';
import { createMemoryGateway, DEMO_PASSWORD, DEMO_PIN, MEMORY_IDS } from './data/memory-seed.js';
import { Realtime } from './realtime/realtime.js';
import { flushCoalescedPhotoPatches } from './routes/attendance-photo-storage.js';
import { flushBackgroundSideEffects, loadDatabaseWithRetry } from './services/background-write.js';
import { AuditService } from './services/audit.service.js';
import { startAnnouncementScheduler, sweepDueScheduledAnnouncements } from './services/announcement-scheduler.service.js';
import { BackupService } from './services/backup.service.js';
import { EmailService } from './services/email.service.js';
import { startInterviewReminderScheduler, sweepUpcomingInterviewReminders } from './services/interview-reminder.service.js';
import { startRecruitmentFormSyncScheduler, syncRecruitmentFormFromGoogleSheet } from './services/recruitment-form-sync.service.js';
import { ensureSyncedNotifications } from './services/notification-sync.service.js';
import { ensurePublishedPeriodPayslips } from './services/payslip.service.js';
import { ReconciliationService } from './services/reconciliation.service.js';
import { hasSmtpRelayOrigin, sendSmtpTlsMail } from './services/smtp-sender.js';
import { ensureStartupOnePersonPerShiftMigration } from './services/staffing-one-per-shift.service.js';
import { PostgresSyncedSheetsGateway } from './postgres/pg-synced-gateway.js';
import { GoogleSheetsGateway, type SheetsGateway } from './sheets/gateway.js';
import { WriteQueue } from './sheets/write-queue.js';

const version = (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version;

async function main() {
  const env = loadEnv();

  let gateway: SheetsGateway;
  let ids = sheetIds(env);
  let google: GoogleStatus;
  let googleClients: ReturnType<typeof createGoogleClients> | undefined;
  let mailSender: ((payload: { to: string; subject: string; html: string }) => Promise<void>) | undefined;
  const smtpSender = env.EMAIL_ENABLED && env.EMAIL_FROM_ADDRESS && env.SMTP_HOST && env.SMTP_PORT && env.GMAIL_APP_PASSWORD
    ? (payload: { to: string; subject: string; html: string }) =>
        sendSmtpTlsMail({ host: env.SMTP_HOST, port: env.SMTP_PORT!, user: env.EMAIL_FROM_ADDRESS, pass: env.GMAIL_APP_PASSWORD, fromName: env.EMAIL_FROM_NAME }, payload)
    : undefined;

  if (env.DATA_BACKEND === 'google') {
    const clients = createGoogleClients({ clientId: env.GOOGLE_OAUTH_CLIENT_ID, clientSecret: env.GOOGLE_OAUTH_CLIENT_SECRET, refreshToken: env.GOOGLE_OAUTH_REFRESH_TOKEN });
    googleClients = clients;
    const missing = Object.entries(ids).filter(([, v]) => !v).map(([k]) => `SHEET_ID_${k}`);
    if (missing.length) throw new Error(`Thiếu ${missing.join(', ')}. Chạy "pnpm sheets:bootstrap" rồi điền vào .env.`);
    gateway = new GoogleSheetsGateway(clients.sheets, undefined, { drive: clients.drive, rootFolderId: env.DRIVE_ROOT_FOLDER_ID });
    if (env.EMAIL_ENABLED) {
      mailSender = async (payload) => {
        if (smtpSender) {
          try { await smtpSender(payload); return; } catch (smtpErr) {
            try { await clients.sendMail({ ...payload, fromName: env.EMAIL_FROM_NAME, fromAddress: env.EMAIL_FROM_ADDRESS }); return; } catch { throw smtpErr; }
          }
        }
        await clients.sendMail({ ...payload, fromName: env.EMAIL_FROM_NAME, fromAddress: env.EMAIL_FROM_ADDRESS });
      };
    }
    const uploadToDriveFolder = async (params: { rootFolder: string; folderSegments?: string[]; fileName: string; mimeType: string; data: Buffer }) => {
      if (!env.DRIVE_ROOT_FOLDER_ID) throw new Error('Thiếu cấu hình DRIVE_ROOT_FOLDER_ID');
      const pathSegments = [params.rootFolder, ...(params.folderSegments ?? []).filter(Boolean)];
      let folderId = await ensureFolderPath(clients.drive, env.DRIVE_ROOT_FOLDER_ID, pathSegments);
      try {
        const uploaded = await uploadFile(clients.drive, { name: params.fileName, mimeType: params.mimeType, parentId: folderId, data: params.data });
        return { fileId: uploaded.id };
      } catch (err) {
        const status = Number((err as { code?: number; status?: number })?.code ?? (err as { status?: number })?.status ?? 0);
        if (status === 404) {
          clearDriveFolderCache(clients.drive);
          folderId = await ensureFolderPath(clients.drive, env.DRIVE_ROOT_FOLDER_ID, pathSegments);
          const retried = await uploadFile(clients.drive, { name: params.fileName, mimeType: params.mimeType, parentId: folderId, data: params.data });
          return { fileId: retried.id };
        }
        throw err;
      }
    };
    google = {
      mode: 'google',
      async check() {
        try {
          const { email } = await clients.verify();
          return { ok: true, detail: `Đã kết nối tài khoản Google cá nhân: ${email ?? 'không rõ'}` };
        } catch (err) {
          return { ok: false, detail: isAuthRevokedError(err) ? 'Refresh token đã bị thu hồi — chạy lại "pnpm google:auth"' : (err as Error).message };
        }
      },
      uploadDriveMedia: uploadToDriveFolder,
      uploadAttendancePhoto: (params) => uploadToDriveFolder({
        rootFolder: params.rootFolder === 'EVIDENCE' ? DRIVE_FOLDERS.ADJUSTMENT_EVIDENCE : DRIVE_FOLDERS.ATTENDANCE_PHOTOS,
        folderSegments: params.folderSegments?.length ? params.folderSegments : [params.monthFolder],
        fileName: params.fileName, mimeType: params.mimeType, data: params.data,
      }),
      uploadMktMedia: (params) => uploadToDriveFolder({
        rootFolder: DRIVE_FOLDERS.MKT_MEDIA, folderSegments: [params.monthFolder],
        fileName: params.fileName, mimeType: params.mimeType, data: params.data,
      }),
      async getDriveFileMeta(fileId) {
        try { return await getFileMeta(clients.drive, fileId); } catch { return null; }
      },
      async downloadDriveFile(fileId) {
        try { return await downloadFile(clients.drive, fileId); } catch {
          try {
            const exp = await clients.drive.files.export({ fileId, mimeType: 'application/pdf' }, { responseType: 'arraybuffer' });
            return Buffer.from(exp.data as ArrayBuffer);
          } catch { return null; }
        }
      },
      async listDriveFolderFiles(params) {
        if (!env.DRIVE_ROOT_FOLDER_ID) return [];
        try {
          const segs = [params.rootFolder, ...(params.folderSegments ?? []).filter(Boolean)];
          const folderId = await findExistingFolderPath(clients.drive, env.DRIVE_ROOT_FOLDER_ID, segs);
          if (folderId) {
            const files = await listFolderFiles(clients.drive, folderId);
            if (files.length > 0) return files;
          }
          const rootSubId = await findExistingFolderPath(clients.drive, env.DRIVE_ROOT_FOLDER_ID, [params.rootFolder]);
          return rootSubId ? await listFolderFiles(clients.drive, rootSubId) : [];
        } catch { return []; }
      },
    };
  } else {
    gateway = await createMemoryGateway();
    ids = MEMORY_IDS;
    if (env.EMAIL_ENABLED && smtpSender) {
      mailSender = smtpSender;
    }
    google = { mode: 'memory', check: async () => ({ ok: true, detail: 'Chế độ dữ liệu mẫu trong RAM (không nối Google)' }) };
  }

  const pgGateway = env.DATABASE_URL.trim()
    ? await PostgresSyncedSheetsGateway.connectOrFallback(gateway, env.DATABASE_URL, env.POSTGRES_SYNC_INTERVAL_MS, env.POSTGRES_POOL_MAX)
    : null;
  if (pgGateway) gateway = pgGateway;

  const queue = new WriteQueue();
  const db = new Database(gateway, queue, ids);
  const tokens = new TokenService(env.JWT_ACCESS_SECRET, env.JWT_REFRESH_SECRET);
  const auth = new AuthService(db);
  const reconciliation = new ReconciliationService(db);
  const backup = new BackupService(env, db, reconciliation, googleClients);
  const email = new EmailService(mailSender);
  email.attachDatabase(db);

  let realtime: Realtime | null = null;
  // eslint-disable-next-line prefer-const
  let app: Awaited<ReturnType<typeof buildApp>>;
  const audit = new AuditService(db, (err) => app?.log.error({ err }, 'Ghi audit log thất bại'));

  const ctx: AppContext = {
    env, version, db, tokens, auth, audit, reconciliation, backup, email, google,
    realtime: () => realtime,
  };
  app = await buildApp(ctx);
  realtime = new Realtime(app, tokens, auth, env.API_PUBLIC_ORIGIN, env.CORS_ALLOWED_ORIGINS.split(','));

  await app.listen({ port: env.API_PORT, host: '0.0.0.0' });
  let stopAnnouncementScheduler = () => {};
  let stopInterviewReminderScheduler = () => {};
  let stopFormSyncScheduler = () => {};
  try {
    await loadDatabaseWithRetry(() => db.loadAll(), isAuthRevokedError, (attempt, err) => app.log.warn({ attempt, err }, 'Thử nạp lại Google Sheets sau lỗi tạm thời'));
    email.hydrateFromDatabase();
    await ensureStartupOnePersonPerShiftMigration(ctx, 'startup-sync').catch(() => undefined);
    await reconciliation.scanAndRepair({ autoFix: true, actorId: 'startup-sync' }).catch(() => undefined);
    await ensurePublishedPeriodPayslips(ctx, 'startup-sync', { skipEmail: env.NODE_ENV === 'production' && !hasSmtpRelayOrigin() }).catch(() => undefined);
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
  }

  app.log.info(`UMBM API v${version} — dữ liệu: ${google.mode}`);
  if (google.mode === 'memory') {
    app.log.warn(
      `DỮ LIỆU MẪU: backoffice dùng admin | hr | store1 | finance | mkt, mật khẩu "${DEMO_PASSWORD}". ` +
        `App nhân viên: 0901000001 (thử việc) / 0901000002 (chính thức), PIN "${DEMO_PIN}".`,
    );
  }

  const shutdown = async (signal: string) => {
    app.log.info(`Nhận ${signal}, đang dừng — chờ hàng đợi ghi hoàn tất...`);
    stopAnnouncementScheduler();
    stopInterviewReminderScheduler();
    stopFormSyncScheduler();
    await backup.stopEmbeddedScheduler();
    db.stopAutoRefresh();
    await realtime?.close();
    await app.close();
    await flushCoalescedPhotoPatches(ctx);
    await flushBackgroundSideEffects();
    await queue.drain();
    await pgGateway?.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

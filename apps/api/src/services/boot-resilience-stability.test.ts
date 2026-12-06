import { describe, expect, it } from 'vitest';
import { buildApp } from '../app.js';
import { AuthService } from '../auth/auth.service.js';
import { TokenService } from '../auth/tokens.js';
import { loadEnv } from '../config/env.js';
import type { AppContext } from '../context.js';
import { Database } from '../data/database.js';
import { createMemoryGateway, MEMORY_IDS } from '../data/memory-seed.js';
import { computePgSchemaFingerprint } from '../postgres/pg-schema.js';
import { PostgresSyncedSheetsGateway } from '../postgres/pg-synced-gateway.js';
import { WriteQueue } from '../sheets/write-queue.js';
import { AuditService } from './audit.service.js';
import { runInBatches } from './background-write.js';
import { BackupService } from './backup.service.js';
import { EmailService } from './email.service.js';
import { ReconciliationService } from './reconciliation.service.js';

describe('Boot Resilience, Anti-503 Health Probe, Batched Loading & Email Attempts', () => {
  it('1. createDeferred khởi tạo tức thì ở trạng thái PG_RECOVERING và computePgSchemaFingerprint ổn định', async () => {
    const fp1 = computePgSchemaFingerprint();
    const fp2 = computePgSchemaFingerprint();
    expect(fp1).toMatch(/^[a-f0-9]{64}$/);
    expect(fp1).toBe(fp2);

    const remote = await createMemoryGateway();
    const pgGw = PostgresSyncedSheetsGateway.createDeferred(
      remote,
      'postgresql://invalid:invalid@127.0.0.1:59999/umbm_db',
      1500,
    );
    expect(pgGw).not.toBeNull();
    try {
      expect(pgGw!.getMode()).toBe('PG_RECOVERING');
      const ping = await pgGw!.pingPostgres(200);
      expect(ping).toMatchObject({ enabled: true, alive: false, mode: 'PG_RECOVERING' });
      expect(pgGw!.getMode()).toBe('PG_RECOVERING');
    } finally {
      await pgGw!.close();
    }
  });

  it('2. /api/health trả 200 warming_up ngay cả khi bootGate đang giữ waitReady(), rồi chuyển ok sau khi nạp xong', async () => {
    const secret = 'r'.repeat(40);
    const env = loadEnv({
      NODE_ENV: 'test',
      DATA_BACKEND: 'memory',
      JWT_ACCESS_SECRET: secret,
      JWT_REFRESH_SECRET: `${secret}r`,
      INTERNAL_API_TOKEN: `${secret}i`,
      DEV_MONITOR_KEY: `dev_key_${secret.slice(0, 12)}`,
      EMAIL_FROM_ADDRESS: 'ops-test@gmail.com',
    });
    const db = new Database(await createMemoryGateway(), new WriteQueue(), MEMORY_IDS);
    let releaseGate!: () => void;
    const bootGate = new Promise<void>((r) => { releaseGate = r; });
    db.setBootGate(bootGate);

    const reconciliation = new ReconciliationService(db);
    const ctx: AppContext = {
      env,
      version: 'test-boot',
      db,
      tokens: new TokenService(env.JWT_ACCESS_SECRET, env.JWT_REFRESH_SECRET),
      auth: new AuthService(db),
      audit: new AuditService(db, () => {}),
      reconciliation,
      backup: new BackupService(env, db, reconciliation),
      email: new EmailService(),
      google: { mode: 'memory', check: async () => ({ ok: true, detail: '' }) },
      realtime: () => null,
    };
    const app = await buildApp(ctx, { logger: false });
    try {
      let waited = false;
      const waitPromise = db.waitReady().then(() => { waited = true; });
      await Promise.resolve();
      expect(waited).toBe(false);

      const warmRes = await app.inject({ method: 'GET', url: '/api/health' });
      expect(warmRes.statusCode).toBe(200);
      const warmBody = warmRes.json();
      expect(warmBody.data.status).toBe('warming_up');
      expect(warmBody.data.ready).toBe(false);
      expect(typeof warmBody.data.uptime_s).toBe('number');
      expect(typeof warmBody.data.memory_rss_mb).toBe('number');

      await db.loadAll();
      releaseGate();
      await waitPromise;
      expect(waited).toBe(true);

      const readyRes = await app.inject({ method: 'GET', url: '/api/health' });
      expect(readyRes.statusCode).toBe(200);
      expect(readyRes.json().data.status).toBe('ok');
      expect(readyRes.json().data.ready).toBe(true);
    } finally {
      releaseGate();
      await app.close();
    }
  });

  it('3. runInBatches xử lý đủ toàn bộ phần tử và giữ số tác vụ song song không vượt ngưỡng concurrency', async () => {
    const items = Array.from({ length: 14 }, (_, i) => i + 1);
    const done: number[] = [];
    let inFlight = 0;
    let maxInFlight = 0;

    await runInBatches(items, 4, async (item) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise<void>((r) => setTimeout(r, 5));
      done.push(item);
      inFlight -= 1;
    });

    expect(done).toHaveLength(14);
    expect(done.sort((a, b) => a - b)).toEqual(items);
    expect(maxInFlight).toBeLessThanOrEqual(4);
    expect(maxInFlight).toBeGreaterThanOrEqual(2);
  });

  it('4. EmailService.send() ghi nhận đúng 1 lần thử (1/3) cả khi thành công lẫn thất bại, khác với enqueue() retry 3 lần', async () => {
    const okEmail = new EmailService(async () => {});
    const okRec = await okEmail.send({
      to: 'nv.real@gmail.com',
      template: 'ACCOUNT_ACTIVATED',
      recipientName: 'Nguyễn Văn An',
      referenceCode: 'MAIL-100001',
      summary: 'Kiểm thử gửi thành công 1/3',
      metadata: [],
    });
    expect(okRec.status).toBe('SENT');
    expect(okRec.attempts).toBe(1);

    const failEmail = new EmailService(async () => {
      throw new Error('SMTP lỗi tạm thời');
    });
    const failRec = await failEmail.send({
      to: 'nv.real@gmail.com',
      template: 'ACCOUNT_ACTIVATED',
      recipientName: 'Nguyễn Văn Bình',
      referenceCode: 'MAIL-100002',
      summary: 'Kiểm thử gửi thất bại ngay 1/3',
      metadata: [],
    });
    expect(failRec.status).toBe('FAILED');
    expect(failRec.attempts).toBe(1);

    const queuedRec = failEmail.enqueue({
      to: 'nv.queued@gmail.com',
      template: 'ACCOUNT_ACTIVATED',
      recipientName: 'Trần Thị Cúc',
      referenceCode: 'MAIL-100003',
      summary: 'Kiểm thử hàng đợi retry 3 lần',
      metadata: [],
    })!;
    await failEmail.processQueueBatch(5);
    expect(queuedRec.attempts).toBe(1);
    expect(queuedRec.status).toBe('QUEUED');
    await failEmail.processQueueBatch(5);
    expect(queuedRec.attempts).toBe(2);
    expect(queuedRec.status).toBe('QUEUED');
    await failEmail.processQueueBatch(5);
    expect(queuedRec.attempts).toBe(3);
    expect(queuedRec.status).toBe('FAILED');
  });
});

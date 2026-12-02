import JSZip from 'jszip';
import { Readable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { vnNow } from '../lib/time.js';
import { escapeHtmlText, sanitizeRichHtml } from '@umbm/shared';
import { AuditService } from './audit.service.js';
import { BackupService, planFor } from './backup.service.js';
import { buildTestApp, type TestAppContext } from '../test-utils/build-test-app.js';

let t: TestAppContext;

beforeAll(async () => {
  t = await buildTestApp('p2_resilience_rules');
});

afterAll(async () => {
  await t.app.close();
});

async function streamToBuffer(body: unknown): Promise<Buffer> {
  if (Buffer.isBuffer(body)) return body;
  if (body instanceof Readable) {
    const chunks: Buffer[] = [];
    for await (const c of body) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c)));
    return Buffer.concat(chunks);
  }
  return Buffer.from(String(body ?? ''));
}

describe('P2 Regression: Backup ZIP/ISO-Week, Audit Redaction, Promote & DOT_XUAT Sagas', () => {
  it('tạo ISO week chuẩn qua năm mới và đóng gói archive tuần thành tệp ZIP thực thụ', async () => {
    expect(planFor('WEEKLY', vnNow('2024-12-30T08:00:00+07:00')).folder).toEqual(['weekly', '2025-W01']);

    const uploadedBuffers: { name: string; mimeType: string; buf: Buffer }[] = [];
    const fakeDrive = {
      files: {
        list: vi.fn().mockResolvedValue({ data: { files: [] } }),
        create: vi.fn(async (args: { requestBody?: { name?: string; mimeType?: string }; media?: { mimeType?: string; body?: unknown } }) => {
          if (args.media?.body) {
            uploadedBuffers.push({
              name: args.requestBody?.name ?? '',
              mimeType: args.media.mimeType ?? '',
              buf: await streamToBuffer(args.media.body),
            });
            return { data: { id: `file_${uploadedBuffers.length}`, size: '512' } };
          }
          return { data: { id: `folder_${Date.now()}` } };
        }),
        copy: vi.fn().mockResolvedValue({ data: { id: 'copy_1' } }),
        export: vi.fn().mockResolvedValue({ data: Buffer.from('xlsx_bytes').buffer }),
      },
    };
    const svc = new BackupService(
      { ...t.ctx.env, DATA_BACKEND: 'google', DRIVE_ROOT_FOLDER_ID: 'root_drive_id' },
      t.db,
      t.ctx.reconciliation,
      { drive: fakeDrive } as never,
    );
    const out = await svc.runWeeklySundayArchive('test-cron');
    expect(out.archive_name).toMatch(/^LUUTRU_CHAMCONG_TUAN__\d{4}-W\d{2}\.zip$/);
    const zipEntry = uploadedBuffers.find((u) => u.name.endsWith('.zip') && u.mimeType === 'application/zip');
    expect(zipEntry).toBeDefined();
    expect(zipEntry!.buf.subarray(0, 2).toString('ascii')).toBe('PK');
    const loaded = await JSZip.loadAsync(zipEntry!.buf);
    const summaryText = await loaded.files['summary.json']?.async('text');
    expect(summaryText).toBeTruthy();
    expect(JSON.parse(summaryText!).archive).toBe(out.archive_name);
  });

  it('AuditService che toàn bộ khóa nhạy cảm lồng nhau và xử lý an toàn object tham chiếu vòng', async () => {
    const audit = new AuditService(t.db, () => undefined);
    const circ: Record<string, unknown> = { nested: { gmail_app_password: 'secret-app-pw', Authorization: 'Bearer tok' } };
    circ.self = circ;
    await audit.record(
      { actorUserId: 'admin', actorRole: 'ADMIN', requestId: 'req_p2_1' },
      { action: 'test.audit.redact', entity: 'USERS', entityId: 'u1', after: { initial_pin: '123456', ...circ } },
    );
    const store = await t.db.audit();
    const row = store.all().find((r) => r.action === 'test.audit.redact');
    expect(row).toBeDefined();
    expect(row!.after_json).not.toContain('123456');
    expect(row!.after_json).not.toContain('secret-app-pw');
    expect(row!.after_json).not.toContain('Bearer tok');
    expect(row!.after_json).toContain('[REDACTED]');
    expect(row!.after_json).toContain('[CIRCULAR]');
  });

  it('promote-official kiểm tra trước create_shifts (không làm biến đổi DB) và hoàn tác users.role nếu saga thất bại', async () => {
    const hr = await t.loginHeaders('hr');
    const prob = t.db.employees.find((e) => e.employee_code === 'NV0001')!;
    const userBefore = t.db.users.find((u) => u.employee_id === prob.employee_code || u.id === prob.user_id)!;
    const badRes = await t.app.inject({
      method: 'POST',
      url: `/api/admin/employees/${prob.id}/promote-official`,
      headers: hr,
      payload: {
        version: prob.version,
        official_from: '2027-08-10',
        create_shifts: [{ work_date: '2027-08-05', shift_code: 'CA_SANG' }],
      },
    });
    expect(badRes.statusCode).toBe(400);
    expect(t.db.employees.get(prob.id)?.stage).toBe('PROBATION');
    expect(t.db.users.get(userBefore.id)?.role).toBe('THU_VIEC');

    const insertSpy = vi.spyOn(t.db.employeeStageHistory, 'insert').mockRejectedValueOnce(new Error('Simulated Sheet Error'));
    const failRes = await t.app.inject({
      method: 'POST',
      url: `/api/admin/employees/${prob.id}/promote-official`,
      headers: hr,
      payload: { version: prob.version, official_from: '2027-08-10' },
    });
    insertSpy.mockRestore();
    expect(failRes.statusCode).toBe(500);
    expect(t.db.employees.get(prob.id)?.stage).toBe('PROBATION');
    expect(t.db.users.get(userBefore.id)?.role).toBe('THU_VIEC');
  });

  it('đơn nghỉ DOT_XUAT của thử việc tiêu thụ lượt cấp nguyên tử (saga) và chặn gửi trùng lượt thứ 2', async () => {
    const hr = await t.loginHeaders('hr');
    const prob = t.db.employees.find((e) => e.employee_code === 'NV0001')!;
    const curProb = t.db.employees.get(prob.id)!;
    await t.db.employees.update(curProb.id, curProb.version, { emergency_leave_grant_count: 1 }, 'hr');

    const first = await t.app.inject({
      method: 'POST',
      url: '/api/admin/leave-requests',
      headers: hr,
      payload: { employee_id: prob.id, leave_date: '2027-08-15', kind: 'DOT_XUAT', shift_code: 'CA_SANG', reason: 'Nghỉ đột xuất có phép HR' },
    });
    expect(first.statusCode).toBe(201);
    expect(t.db.employees.get(prob.id)?.emergency_leave_grant_count).toBe(0);

    const second = await t.app.inject({
      method: 'POST',
      url: '/api/admin/leave-requests',
      headers: hr,
      payload: { employee_id: prob.id, leave_date: '2027-08-16', kind: 'DOT_XUAT', shift_code: 'CA_SANG', reason: 'Xin thêm lượt 2' },
    });
    expect(second.statusCode).toBe(400);
  });

  it('sanitizeRichHtml và escapeHtmlText loại bỏ XSS trong thông báo/chính sách nhưng giữ nội dung hợp lệ', () => {
    const dirty = '<p><strong>Quy định</strong> <a href="javascript:alert(1)">Link</a> <img src="x" onerror="alert(2)"><script>evil()</script><svg onload="alert(3)">x</svg><span style="background:url(javascript:alert(4))">CSS</span></p>';
    const clean = sanitizeRichHtml(dirty);
    expect(clean).toContain('<strong>Quy định</strong>');
    expect(clean).not.toContain('javascript:');
    expect(clean).not.toContain('onerror');
    expect(clean).not.toContain('<script');
    expect(clean).not.toContain('<svg');
    expect(clean).not.toContain('url(');
    expect(escapeHtmlText('<b>Test</b>')).toBe('&lt;b&gt;Test&lt;/b&gt;');
  });
});

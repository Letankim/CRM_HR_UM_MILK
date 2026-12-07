import { describe, expect, it } from 'vitest';
import {
  evaluateInterviewRubric13,
  isShiftTimePassed,
  normalizeOperationSettings,
  resolvePermissions,
  sanitizeRichHtml,
  STORE_RUBRIC_CRITERIA_13,
  SYSTEM_CONFIG,
  verifyContractMagicBytes,
  zEmployee,
  zPayrollItem,
  zShiftSwap,
  zStaffingRule,
  zTestBank,
} from '@umbm/shared';
import { DEMO_PASSWORD } from '../data/memory-seed.js';
import { buildTestApp } from '../test-utils/build-test-app.js';

const BASE_SYS = {
  id: 'rec_0123456789ab',
  created_at: '2026-10-01T08:00:00+07:00',
  created_by: 'admin',
  updated_at: '2026-10-01T08:00:00+07:00',
  updated_by: 'admin',
  version: '',
  is_deleted: '',
};

describe('System-wide Data Integrity & Security Audit Fixes', () => {
  it('1. Zod schemas & normalizeOperationSettings không bị lỗi Number("") === 0 khi ô Google Sheets rỗng', () => {
    const tb = zTestBank.parse({
      ...BASE_SYS, code: 'TB01', title: 'Test', duration_minutes: '', pass_percent: '', max_attempts: '', total_questions: '', status: '',
    });
    expect(tb.version).toBe(1);
    expect(tb.duration_minutes).toBe(15);
    expect(tb.pass_percent).toBe(80);
    expect(tb.max_attempts).toBe(3);
    expect(tb.total_questions).toBe(5);
    expect(tb.status).toBe('APPROVED');

    const rule = zStaffingRule.parse({ ...BASE_SYS, min_staff: '', max_staff: '', enforcement: '' });
    expect(rule.min_staff).toBe(2);
    expect(rule.max_staff).toBe(6);
    expect(rule.enforcement).toBe('HARD_BLOCK');

    const emp = zEmployee.parse({
      ...BASE_SYS, employee_code: 'NV9999', full_name: 'Nguyễn Văn Test',
      probation_cycle_days: '', probation_work_days: '', probation_off_days: '',
    });
    expect(emp.probation_cycle_days).toBe(12);
    expect(emp.probation_work_days).toBe(7);
    expect(emp.probation_off_days).toBe(5);

    const swap = zShiftSwap.parse({
      ...BASE_SYS, requester_id: 'e1', peer_id: 'e2', from_assignment_id: 'a1', allowance_amount_vnd: '', status: '',
    });
    expect(swap.allowance_amount_vnd).toBe(SYSTEM_CONFIG.defaults.shiftSwapAllowanceVnd);
    expect(swap.status).toBe('PENDING_PEER');

    const item = zPayrollItem.parse({
      ...BASE_SYS, period_id: 'p1', employee_id: 'e1', title: 'Thưởng', quantity: '', item_type: '', direction: '',
    });
    expect(item.quantity).toBe(1);

    const ops = normalizeOperationSettings({
      pinRotationDays: '',
      officialWeeklyOffLimit: '',
      checkoutMaxLateHours: '',
    });
    expect(ops.pinRotationDays).toBe(90);
    expect(ops.officialWeeklyOffLimit).toBe(2);
    expect(ops.checkoutMaxLateHours).toBe(3);
  });

  it('2. RBAC chặn tuyệt đối quyền backoffice cho THU_VIEC & CHINH_THUC; hỗ trợ ca qua đêm, rubric, DOCX magic bytes và sanitizeRichHtml', () => {
    const probPerms = resolvePermissions('THU_VIEC', ['payroll.pay', 'account.manage', 'system.config']);
    expect(probPerms.has('payroll.pay')).toBe(false);
    expect(probPerms.has('account.manage')).toBe(false);
    expect(probPerms.has('system.config')).toBe(false);

    const offPerms = resolvePermissions('CHINH_THUC', ['payroll.manage', 'system.backup']);
    expect(offPerms.has('payroll.manage')).toBe(false);
    expect(offPerms.has('system.backup')).toBe(false);

    // Ca qua đêm 22:00 -> 02:00
    expect(isShiftTimePassed('2026-10-10', '02:00', '2026-10-10', '21:00', '22:00')).toBe(false);
    expect(isShiftTimePassed('2026-10-10', '02:00', '2026-10-11', '01:30', '22:00')).toBe(false);
    expect(isShiftTimePassed('2026-10-10', '02:00', '2026-10-11', '02:00', '22:00')).toBe(true);

    // Rubric bỏ qua NaN không làm hỏng tổng điểm thành NaN
    const onePointKey = STORE_RUBRIC_CRITERIA_13.find((c) => c.maxPoints === 1)!.key;
    const otherKey = STORE_RUBRIC_CRITERIA_13.find((c) => c.key !== onePointKey)!.key;
    const rubric = evaluateInterviewRubric13('STORE', {
      [onePointKey]: 1,
      [otherKey]: Number.NaN,
    });
    expect(Number.isFinite(rubric.totalScore13)).toBe(true);
    expect(rubric.totalScore13).toBe(1);

    // File ZIP giả dạng DOCX (chỉ có [Content_Types].xml, thiếu word/ như .xlsx) phải bị từ chối
    const fakeXlsx = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('[Content_Types].xml xl/workbook.xml')]);
    expect(verifyContractMagicBytes(fakeXlsx, 'fake.docx').valid).toBe(false);

    // sanitizeRichHtml chặn slash event handler
    const clean = sanitizeRichHtml('<img/onerror=alert(1) src="https://example.com/a.png">');
    expect(clean.toLowerCase()).not.toContain('onerror');
  });

  it('3. Saga không có compensate phải ghi NEEDS_RECONCILIATION & SYNC_DEAD_LETTER thay vì COMPENSATED giả', async () => {
    const srv = await buildTestApp('audit-saga');
    try {
      const beforeDeadLetters = srv.ctx.db.deadLetters.all().length;
      await expect(
        srv.ctx.reconciliation.executeSaga({
          sagaKey: 'test-no-comp-saga',
          operation: 'TEST_NO_COMPENSATE',
          actorId: 'tester',
          initialContext: { step1Done: false },
          steps: [
            { name: 'STEP_ONE', run: async (c) => { c.step1Done = true; } },
            { name: 'STEP_TWO_FAIL', run: async () => { throw new Error('Simulated step 2 failure'); } },
          ],
          resultSelector: (c) => c,
        }),
      ).rejects.toThrow('Simulated step 2 failure');

      const journal = srv.ctx.db.operationJournal.find((j) => j.saga_key === 'test-no-comp-saga');
      expect(journal?.status).toBe('NEEDS_RECONCILIATION');
      expect(srv.ctx.db.deadLetters.all().length).toBe(beforeDeadLetters + 1);
    } finally {
      await srv.app.close();
    }
  });

  it('4. Hỗ trợ Authorization: Bearer token và chặn duyệt lại đơn nghỉ OFF đã xử lý', async () => {
    const srv = await buildTestApp('audit-auth');
    try {
      const loginRes = await srv.app.inject({
        method: 'POST',
        url: '/api/auth/login',
        headers: { 'x-umbm-client': 'web' },
        payload: { identifier: 'admin', secret: DEMO_PASSWORD, app: 'backoffice' },
      });
      expect(loginRes.statusCode).toBe(200);
      const socketToken = loginRes.json().data?.socketToken as string;
      expect(socketToken).toBeTruthy();

      // Gọi /api/auth/me chỉ bằng Authorization: Bearer (không dùng Cookie)
      const meRes = await srv.app.inject({
        method: 'GET',
        url: '/api/auth/me',
        headers: { authorization: `Bearer ${socketToken}` },
      });
      expect(meRes.statusCode).toBe(200);
      expect(meRes.json().data.user.username).toBe('admin');

      // Tạo đơn nghỉ OFF đã bị REJECTED -> gọi /decide lần nữa phải bị chặn 400
      const emp = srv.ctx.db.employees.all()[0]!;
      const leave = await srv.ctx.db.leaveRequests.insert({
        employee_id: emp.id, branch_id: emp.branch_id, leave_date: '2026-12-20',
        kind: 'WEEKLY_OFF', reason: 'Test', status: 'REJECTED',
        decided_by: 'admin', decision_reason: 'Đã từ chối', request_code: 'LV-TEST-99',
        employee_stage: emp.stage, schedule_week_id: '', assignment_id: '', shift_code: 'CA_SANG',
        quota_cycle_used: 1, quota_cycle_limit: 5, staffing_after_leave: 2, min_staff_required: 2,
        submitted_at: '2026-12-01T08:00:00+07:00', store_reviewed_by: '', store_reviewed_at: '', decided_at: '2026-12-01T09:00:00+07:00',
      }, 'admin');

      const hrLoginRes = await srv.app.inject({
        method: 'POST',
        url: '/api/auth/login',
        headers: { 'x-umbm-client': 'web' },
        payload: { identifier: 'hr', secret: DEMO_PASSWORD, app: 'backoffice' },
      });
      expect(hrLoginRes.statusCode).toBe(200);
      const hrToken = hrLoginRes.json().data?.socketToken as string;

      const decideRes = await srv.app.inject({
        method: 'POST',
        url: `/api/admin/leave-requests/${leave.id}/decide`,
        headers: { authorization: `Bearer ${hrToken}`, 'x-umbm-client': 'web' },
        payload: { decision: 'APPROVED', decision_reason: '', version: leave.version },
      });
      expect(decideRes.statusCode).toBe(400);
    } finally {
      await srv.app.close();
    }
  });
});

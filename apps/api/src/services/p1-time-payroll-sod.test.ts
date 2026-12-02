import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { zEmployee, zPayRate, type Employee, type PayRate } from '@umbm/shared';
import { isPinRotationRequiredInWindow } from '../auth/auth.service.js';
import { DEMO_PIN } from '../data/memory-seed.js';
import { vnDateOf, vnHmOf, vnIsoWeekStamp, vnMonthKey, vnStartOfMonth } from '../lib/time.js';
import { computeEmployeePayroll } from './payroll-calculator.js';
import { collectWorkEntries } from './payroll-work-collector.js';
import { computeOvertimeMinutes } from './schedule-staffing-helper.js';
import { buildTestApp, type TestAppContext } from '../test-utils/build-test-app.js';

let t: TestAppContext;

beforeAll(async () => {
  t = await buildTestApp('p1_time_payroll_sod');
});

afterAll(async () => {
  await t.app.close();
});

describe('P1 Regression: UTC+7 Helpers, PIN Window, Overnight OT, Late Fine & SoD', () => {
  it('chuẩn hóa ngày giờ Việt Nam (+07:00) và ISO week qua ranh giới cuối năm', () => {
    expect(vnDateOf('2026-12-01T18:30:00Z')).toBe('2026-12-02');
    expect(vnHmOf('2026-12-01T18:30:00Z')).toBe('01:30');
    expect(vnMonthKey('2026-12-31T18:30:00Z')).toBe('2027-01');
    expect(vnStartOfMonth('2026-12-01T18:30:00Z')).toBe('2026-12-01');
    expect(vnIsoWeekStamp('2024-12-30')).toBe('2025-W01');
    expect(vnIsoWeekStamp('2026-12-31')).toBe('2026-W53');
  });

  it('cửa sổ xoay PIN ngày 01-05 chỉ áp dụng cho tài khoản nhân viên quá tháng, bỏ qua nội bộ và tài khoản mới kích hoạt', () => {
    expect(
      isPinRotationRequiredInWindow(
        { role: 'HR', must_change_pin: false, activated_at: '2026-10-01T08:00:00+07:00' },
        90,
        '2026-12-02T09:00:00+07:00',
      ),
    ).toMatchObject({ required: false });

    expect(
      isPinRotationRequiredInWindow(
        { role: 'THU_VIEC', must_change_pin: false, activated_at: '2026-12-01T08:00:00+07:00' },
        90,
        '2026-12-02T09:00:00+07:00',
      ),
    ).toMatchObject({ required: false, inDay01To05Window: true });

    expect(
      isPinRotationRequiredInWindow(
        { role: 'CHINH_THUC', must_change_pin: false, pin_changed_at: '2026-11-10T08:00:00+07:00' },
        90,
        '2026-12-02T09:00:00+07:00',
      ),
    ).toMatchObject({ required: true, inDay01To05Window: true, reason: 'EXPIRED' });
  });

  it('tính OT khi Ra ca vắt qua nửa đêm, trừ phạt đi trễ vào bảng lương/thu nhập và chặn Kế toán tự duyệt kỳ lương', async () => {
    expect(computeOvertimeMinutes('2026-11-20', '18:00', '23:00', '2026-11-21T00:15:00+07:00')).toBe(75);

    const sys = { id: 'SYS_TEST_00', created_at: '2026-01-01T00:00:00Z', created_by: 'test', updated_at: '2026-01-01T00:00:00Z', updated_by: '', version: 1, is_deleted: false };
    const e = zEmployee.parse({ ...sys, id: 'EMP_P1_TEST_01', employee_code: 'NV9100', full_name: 'Trần Văn P1', stage: 'OFFICIAL' });
    const r = zPayRate.parse({ ...sys, id: 'RATE_P1_TEST_1', employee_id: 'EMP_P1_TEST_01', rate_type: 'HOURLY', amount_vnd: 30000, effective_from: '2026-01-01' });
    const payWithFine = computeEmployeePayroll({
      emp: e as Employee,
      profiles: [r as PayRate],
      entries: [{ assignmentId: 'a1', date: '2026-11-20', hours: 5, otHours: 0, isSwap: false }],
      items: [],
      absentCount: 0,
      lateFineVnd: 30000,
      periodToDate: '2026-11-30',
      swapAllowanceVnd: 30000,
    });
    expect(payWithFine.gross).toBe(150000);
    expect(payWithFine.deductions).toBe(30000);
    expect(payWithFine.net).toBe(120000);

    const emp = t.db.employees.find((x) => x.employee_code === 'NV0002')!;
    const s = await t.db.shiftAssignments.insert({
      schedule_week_id: 'WK-P1', employee_id: emp.id, branch_id: emp.branch_id, work_date: '2027-07-10',
      shift_template_id: '', start_at: '18:00', end_at: '23:00', status: 'COMPLETED', source: 'MANUAL',
      employee_stage: 'OFFICIAL', day_type: 'WORK', shift_code: 'CA_TOI', scheduled_hours: 5,
      swapped_from_employee_id: '', replacement_for_employee_id: '', published_at: '', note: '', linked_assignment_id: '',
    }, 'admin');
    const baseEv = {
      employee_id: emp.id, branch_id: emp.branch_id, lat: 10.79, lng: 106.69, accuracy_m: 10, distance_m: 5,
      within_radius: true, photo_id: 'p1', photo_sha256: 's1', device_info: 'Test', result: 'VALID' as const,
      early_leave_minutes: 0, allowed_radius_m: 300, gps_status: 'OK' as const,
      photo_drive_file_id: '', ip_address: '127.0.0.1', anomaly_flags_json: '[]', note: '',
    };
    await t.db.attendanceEvents.insert({
      ...baseEv, idempotency_key: 'p1-ci', assignment_id: s.id, work_date: '2027-07-10',
      shift_code: 'CA_TOI', type: 'CHECK_IN', server_time: '2027-07-10T18:15:00+07:00', scheduled_time: '18:00', late_minutes: 15, late_fine_tier: 'FLAT_30K', late_fine_vnd: 30000,
    }, emp.id);
    await t.db.attendanceEvents.insert({
      ...baseEv, idempotency_key: 'p1-co', assignment_id: s.id, work_date: '2027-07-10',
      shift_code: 'CA_TOI', type: 'CHECK_OUT', server_time: '2027-07-11T00:15:00+07:00', scheduled_time: '23:00', late_minutes: 0,
    }, emp.id);

    const collected = collectWorkEntries(t.ctx, emp, '2027-07-10', '2027-07-10');
    expect(collected.entries[0]?.otHours).toBe(1.25);
    expect(collected.lateFineVnd).toBe(30000);

    const empCookie = (await t.login('0901000002', DEMO_PIN, 'employee')).cookie;
    const earnRes = await t.app.inject({ method: 'GET', url: '/api/me/earnings?from_date=2027-07-10&to_date=2027-07-10', headers: { cookie: empCookie, 'x-umbm-client': 'web' } });
    expect(earnRes.statusCode).toBe(200);
    const earnData = earnRes.json().data;
    expect(earnData.earned.netVnd).toBe(earnData.earned.grossVnd - 30000);

    const fin = await t.loginHeaders('finance'), adm = await t.loginHeaders('admin');
    const pp = await t.app.inject({ method: 'POST', url: '/api/admin/payroll/periods', headers: fin, payload: { name: 'Kỳ T7/2027 SoD', from_date: '2027-07-01', to_date: '2027-07-31' } });
    expect(pp.statusCode).toBe(201);
    const rec = await t.app.inject({ method: 'POST', url: `/api/admin/payroll/periods/${pp.json().data.id}/transition`, headers: fin, payload: { version: pp.json().data.version, target_status: 'RECONCILE' } });
    expect(rec.statusCode).toBe(200);
    const finApprove = await t.app.inject({ method: 'POST', url: `/api/admin/payroll/periods/${pp.json().data.id}/transition`, headers: fin, payload: { version: rec.json().data.version, target_status: 'APPROVED' } });
    expect(finApprove.statusCode).toBe(403);
    const admApprove = await t.app.inject({ method: 'POST', url: `/api/admin/payroll/periods/${pp.json().data.id}/transition`, headers: adm, payload: { version: rec.json().data.version, target_status: 'APPROVED' } });
    expect(admApprove.statusCode).toBe(200);
  });
});

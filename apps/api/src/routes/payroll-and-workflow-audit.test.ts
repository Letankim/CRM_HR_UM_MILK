import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ShiftAssignment } from '@umbm/shared';
import { DEMO_PIN } from '../data/memory-seed.js';
import { resolveWorkCollectorStores } from '../services/data-partition-employee.helper.js';
import { buildMyEarningsSummary } from '../services/my-earnings.service.js';
import { buildPayslipPayload } from '../services/payslip.service.js';
import { collectWorkEntries } from '../services/payroll-work-collector.js';
import { recalculatePeriodSnapshots } from '../services/payroll-snapshot.service.js';
import { executeHrDispatchClaim } from '../services/shift-swap-audit.service.js';
import { buildTestApp, type TestAppContext } from '../test-utils/build-test-app.js';

let t: TestAppContext;

beforeAll(async () => {
  t = await buildTestApp('pay_wf_audit');
});

afterAll(async () => {
  await t.app.close();
});

describe('Payroll calculation accuracy, SWAP double-pay prevention, SoD & concurrency audit', () => {
  it('1. 2-way SWAP pays each employee strictly once for the shift they actually worked (no double pay)', async () => {
    const hrHeaders = await t.loginHeaders('hr');
    const branchId = t.db.branches.all()[0]!.id;
    const mkEmp = async (name: string, phone: string) => {
      const r = await t.app.inject({ method: 'POST', url: '/api/admin/employees', headers: hrHeaders, payload: { full_name: name, phone_number: phone, branch_id: branchId, stage: 'OFFICIAL', employment_type: 'FULL_TIME', create_account: true, initial_pin: DEMO_PIN } });
      expect(r.statusCode).toBe(201);
      const empId = r.json().data.id as string;
      const empRow = t.db.employees.get(empId)!;
      const u = t.db.users.get(empRow.user_id)!;
      await t.db.users.update(u.id, u.version, { status: 'ACTIVE', must_change_pin: false }, 'test');
      return { id: empId, headers: { 'x-umbm-client': 'web', cookie: (await t.login(phone, DEMO_PIN, 'employee')).cookie } };
    };
    const empA = await mkEmp('Đổi Ca A', '0912000101');
    const empB = await mkEmp('Đổi Ca B', '0912000102');

    const sX = await t.db.shiftAssignments.insert({ schedule_week_id: 'WK-SWP', employee_id: empA.id, branch_id: branchId, work_date: '2026-12-10', shift_template_id: '', shift_code: 'CA_SANG', start_at: '07:00', end_at: '12:00', scheduled_hours: 5, status: 'PUBLISHED', source: 'MANUAL', employee_stage: 'OFFICIAL', day_type: 'WORK', published_at: '2026-12-01T00:00:00Z', note: 'Ca X', swapped_from_employee_id: '', replacement_for_employee_id: '', linked_assignment_id: '' }, 'test');
    const sY = await t.db.shiftAssignments.insert({ schedule_week_id: 'WK-SWP', employee_id: empB.id, branch_id: branchId, work_date: '2026-12-10', shift_template_id: '', shift_code: 'CA_CHIEU', start_at: '12:00', end_at: '17:00', scheduled_hours: 5, status: 'PUBLISHED', source: 'MANUAL', employee_stage: 'OFFICIAL', day_type: 'WORK', published_at: '2026-12-01T00:00:00Z', note: 'Ca Y', swapped_from_employee_id: '', replacement_for_employee_id: '', linked_assignment_id: '' }, 'test');

    const createSwap = await t.app.inject({ method: 'POST', url: '/api/admin/shift-swaps', headers: empA.headers, payload: { kind: 'SWAP', requester_id: empA.id, peer_id: empB.id, from_assignment_id: sX.id, to_assignment_id: sY.id, reason: 'Đổi ca sáng chiều' } });
    expect(createSwap.statusCode).toBe(201);
    const swapId = createSwap.json().data.id as string;
    const acceptSwap = await t.app.inject({ method: 'POST', url: `/api/admin/shift-swaps/${swapId}/peer-respond`, headers: empB.headers, payload: { accept: true, peer_note: 'OK' } });
    expect(acceptSwap.statusCode).toBe(200);

    const colA = collectWorkEntries(t.ctx, empA.id, '2026-12-10', '2026-12-10');
    const colB = collectWorkEntries(t.ctx, empB.id, '2026-12-10', '2026-12-10');
    expect(colA.entries).toHaveLength(1);
    expect(colA.entries[0]?.assignmentId).toBe(sY.id);
    expect(colA.entries[0]?.swapAllowanceVnd).toBe(0);
    expect(colB.entries).toHaveLength(1);
    expect(colB.entries[0]?.assignmentId).toBe(sX.id);
    expect(colB.entries[0]?.swapAllowanceVnd).toBe(0);
  });

  it('2. Preserves OT daily allowance across manual-columns, avoids double late-fine deduction, reconciles payslip & period summary, and enforces publish permission', async () => {
    const adminHeaders = await t.loginHeaders('admin');
    const finHeaders = await t.loginHeaders('finance');
    const hrHeaders = await t.loginHeaders('hr');
    const branchId = t.db.branches.all()[0]!.id;

    const rEmp = await t.app.inject({ method: 'POST', url: '/api/admin/employees', headers: hrHeaders, payload: { full_name: 'Nhân Sự OT Lương', phone_number: '0912000103', branch_id: branchId, stage: 'OFFICIAL', employment_type: 'FULL_TIME', salary: { rate_type: 'HOURLY', amount_vnd: 30000, effective_from: '2026-12-01' } } });
    expect(rEmp.statusCode).toBe(201);
    const emp = t.db.employees.get(rEmp.json().data.id as string)!;

    const asg1 = await t.db.shiftAssignments.insert({ schedule_week_id: 'WK-OT', employee_id: emp.id, branch_id: branchId, work_date: '2026-12-11', shift_template_id: '', shift_code: 'CA_SANG', start_at: '07:00', end_at: '12:00', scheduled_hours: 5, status: 'COMPLETED', source: 'MANUAL', employee_stage: 'OFFICIAL', day_type: 'WORK', published_at: '2026-12-01T00:00:00Z', note: '', swapped_from_employee_id: '', replacement_for_employee_id: '', linked_assignment_id: '' }, 'test');
    await t.db.shiftAssignments.insert({ schedule_week_id: 'WK-OT', employee_id: emp.id, branch_id: branchId, work_date: '2026-12-11', shift_template_id: '', shift_code: 'CA_CHIEU', start_at: '12:00', end_at: '17:00', scheduled_hours: 5, status: 'COMPLETED', source: 'MANUAL', employee_stage: 'OFFICIAL', day_type: 'WORK', published_at: '2026-12-01T00:00:00Z', note: '', swapped_from_employee_id: '', replacement_for_employee_id: '', linked_assignment_id: '' }, 'test');
    await t.db.attendanceEvents.insert({ idempotency_key: 'ot_late_1', employee_id: emp.id, assignment_id: asg1.id, branch_id: branchId, type: 'CHECK_IN', server_time: '2026-12-11T07:10:00+07:00', lat: 10.77, lng: 106.7, accuracy_m: 10, distance_m: 5, within_radius: true, photo_id: 'p', photo_sha256: 'h', device_info: 't', result: 'LATE', work_date: '2026-12-11', shift_code: 'CA_SANG', scheduled_time: '07:00', late_minutes: 10, early_leave_minutes: 0, allowed_radius_m: 200, gps_status: 'OK', photo_drive_file_id: '', ip_address: '127.0.0.1', anomaly_flags_json: '[]', note: '', late_fine_tier: 'FLAT_30K', late_fine_vnd: 30000, pink_ratio_percent: 100, uniform_verified: true }, 'test');

    const period = await t.db.payPeriods.insert({ period_code: 'KL-OT-202612', name: 'Kỳ Test OT 12/2026', month_key: '2026-12', from_date: '2026-12-11', to_date: '2026-12-11', status: 'DRAFT', branch_scope: 'ALL', total_employees: 0, total_approved_hours: 0, total_ot_hours: 0, total_gross_vnd: 0, total_deductions_vnd: 0, total_net_vnd: 0, unreconciled_records_count: 0, snapshot_hash: '', reconciled_by: '', reconciled_at: '', approved_by: '', approved_at: '', published_by: '', published_at: '', paid_by: '', paid_at: '', note: '' }, 'fin');
    await recalculatePeriodSnapshots(t.ctx, period, 'fin', true);

    const snap = t.db.payrollSnapshots.find((s) => s.period_id === period.id && s.employee_id === emp.id)!;
    expect(snap.ot_daily_allowance_vnd).toBeGreaterThan(0);
    expect(snap.late_fine_vnd).toBe(30000);
    const grossBeforeManual = snap.gross_vnd;
    const netBeforeManual = snap.net_vnd;

    const manRes = await t.app.inject({ method: 'PUT', url: `/api/admin/payroll/snapshots/${snap.id}/manual-columns`, headers: finHeaders, payload: { version: snap.version, manual_bonus_vnd: 50000, manual_kpi_deduct_vnd: 10000 } });
    expect(manRes.statusCode).toBe(200);
    const updatedSnap = t.db.payrollSnapshots.get(snap.id)!;
    expect(updatedSnap.gross_vnd).toBe(grossBeforeManual + 50000);
    expect(updatedSnap.net_vnd).toBe(netBeforeManual + 40000);

    const slipPayload = buildPayslipPayload(t.ctx, period, updatedSnap, 1, updatedSnap.net_vnd, updatedSnap.gross_vnd);
    expect(slipPayload.total_allowances_vnd).toBe(updatedSnap.meal_allowance_vnd + updatedSnap.transport_allowance_vnd + updatedSnap.other_allowances_vnd + updatedSnap.shift_swap_allowance_vnd + updatedSnap.ot_daily_allowance_vnd);
    expect(slipPayload.total_bonus_vnd).toBe(updatedSnap.attendance_bonus_vnd + updatedSnap.kpi_bonus_vnd + 50000);
    expect(slipPayload.total_deductions_vnd).toBe(updatedSnap.approved_deductions_vnd + updatedSnap.advance_deduction_vnd + 10000);

    const earnings = await buildMyEarningsSummary(t.ctx, emp, '2026-12-11', '2026-12-11', 'test');
    expect(earnings.earned.otDailyAllowanceVnd).toBe(snap.ot_daily_allowance_vnd);
    expect(earnings.earned.netVnd).toBe(netBeforeManual);

    // ADMIN cannot transition period to PUBLISHED (requires payroll.publish)
    const appP = await t.db.payPeriods.update(period.id, t.db.payPeriods.get(period.id)!.version, { status: 'APPROVED' }, 'admin');
    const adminPublishTry = await t.app.inject({ method: 'POST', url: `/api/admin/payroll/periods/${period.id}/transition`, headers: adminHeaders, payload: { version: appP.version, target_status: 'PUBLISHED' } });
    expect(adminPublishTry.statusCode).toBe(403);
  });

  it('3. Concurrent HR_DISPATCH claim allows only 1 winner & resolveWorkCollectorStores skips ROOT once monthly partitions cover range', async () => {
    const adminHeaders = await t.loginHeaders('admin');
    const hrHeaders = await t.loginHeaders('hr');
    const branchId = t.db.branches.all()[0]!.id;

    const mkOffEmp = async (name: string, phone: string) => {
      const r = await t.app.inject({ method: 'POST', url: '/api/admin/employees', headers: hrHeaders, payload: { full_name: name, phone_number: phone, branch_id: branchId, stage: 'OFFICIAL', employment_type: 'FULL_TIME', create_account: true, initial_pin: DEMO_PIN } });
      return t.db.employees.get(r.json().data.id as string)!;
    };
    const r1 = await mkOffEmp('Nhận Khẩn 1', '0912000104');
    const r2 = await mkOffEmp('Nhận Khẩn 2', '0912000105');

    const dsp = await t.db.shiftSwaps.insert({ swap_code: 'DSP-RACE-1', kind: 'HR_DISPATCH', requires_hr_approval: false, requester_id: '', peer_id: '', from_assignment_id: '', to_assignment_id: '', branch_id: branchId, target_branch_id: '', from_work_date: '2026-12-28', from_shift_code: 'CA_SANG', to_work_date: '2026-12-28', to_shift_code: 'CA_SANG', reason: 'Thiếu người', status: 'PENDING_PEER', has_conflict: false, staffing_valid: true, requested_at: '2026-12-06T09:00:00Z', peer_responded_at: '', peer_note: '', decided_by: '', decision_reason: '', decided_at: '', allowance_eligible: true, allowance_amount_vnd: 30000 }, 'hr');

    const [c1, c2] = await Promise.allSettled([
      executeHrDispatchClaim(t.ctx, dsp, r1, 'Nhận 1', r1.user_id || 'u1'),
      executeHrDispatchClaim(t.ctx, dsp, r2, 'Nhận 2', r2.user_id || 'u2'),
    ]);
    const succeeded = [c1, c2].filter((x) => x.status === 'fulfilled');
    const rejected = [c1, c2].filter((x) => x.status === 'rejected');
    expect(succeeded).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(t.db.shiftAssignments.filter((a) => a.work_date === '2026-12-28' && a.source === 'HR_DISPATCH')).toHaveLength(1);

    await t.app.inject({ method: 'POST', url: '/api/admin/data-partitions/rollover', headers: adminHeaders, payload: { month_key: '2026_12', activate: true } });
    const rootMarker = await (await import('../services/partition-write-router.js')).getPartitionStore<ShiftAssignment>(t.ctx.db, 'SHIFT_ASSIGNMENTS', '', 'test');
    await rootMarker.insert({ schedule_week_id: 'OLD-ROOT', employee_id: r1.id, branch_id: branchId, work_date: '2026-12-15', shift_template_id: '', shift_code: 'CA_SANG', start_at: '07:00', end_at: '12:00', scheduled_hours: 5, status: 'COMPLETED', source: 'SEED', employee_stage: 'OFFICIAL', day_type: 'WORK', published_at: '2026-12-01T00:00:00Z', note: 'ROOT_LEGACY', swapped_from_employee_id: '', replacement_for_employee_id: '', linked_assignment_id: '' }, 'test');
    const stores = resolveWorkCollectorStores(t.ctx, '2026-12-01', '2026-12-31');
    expect(stores.shiftsAll().some((s) => s.note === 'ROOT_LEGACY')).toBe(false);
    await t.app.inject({ method: 'PUT', url: '/api/admin/data-partitions/active', headers: adminHeaders, payload: { month_key: '' } });
  });
});

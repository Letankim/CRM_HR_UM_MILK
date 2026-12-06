import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AttendanceAdjustment, AttendanceEvent, LeaveRequest, ShiftAssignment, ShiftSwap } from '@umbm/shared';
import { DEMO_PIN } from '../data/memory-seed.js';
import { getPartitionStore } from '../services/partition-write-router.js';
import { buildTestApp, type TestAppContext } from '../test-utils/build-test-app.js';

let t: TestAppContext;
const web = { 'x-umbm-client': 'web' };

beforeAll(async () => {
  t = await buildTestApp('newest_sort');
});

afterAll(async () => {
  await t.app.close();
});

describe('Newest-first ordering across cross-partition Employee Portal & Backoffice lists', () => {
  it('places newly created 2026_12 swaps, leaves, adjustments and events at index 0 above 2026_11 items in /api/my-attendance', async () => {
    const adminHeaders = await t.loginHeaders('admin');
    const hrHeaders = await t.loginHeaders('hr');
    const emp = t.db.employees.find((e) => e.employee_code === 'NV0002')!;
    const peerRes = await t.app.inject({
      method: 'POST', url: '/api/admin/employees', headers: hrHeaders,
      payload: { full_name: 'Đồng Nghiệp Đổi Ca', phone_number: '0917888999', branch_id: emp.branch_id, stage: 'OFFICIAL', employment_type: 'FULL_TIME', create_account: true, initial_pin: DEMO_PIN },
    });
    expect(peerRes.statusCode).toBe(201);
    const peerId = peerRes.json().data.id as string;
    const empHeaders = { ...web, cookie: (await t.login('0901000002', DEMO_PIN, 'employee')).cookie };

    // Rollover 2026_11 then 2026_12 -> DATA_PARTITIONS_REGISTRY is descending ['2026_12', '2026_11']
    expect((await t.app.inject({ method: 'POST', url: '/api/admin/data-partitions/rollover', headers: adminHeaders, payload: { month_key: '2026_11', activate: true } })).statusCode).toBe(201);
    expect((await t.app.inject({ method: 'POST', url: '/api/admin/data-partitions/rollover', headers: adminHeaders, payload: { month_key: '2026_12', activate: true } })).statusCode).toBe(201);

    const sw11 = await getPartitionStore<ShiftSwap>(t.db, 'SHIFT_SWAPS', '2026_11', 'test');
    const sw12 = await getPartitionStore<ShiftSwap>(t.db, 'SHIFT_SWAPS', '2026_12', 'test');
    const lv11 = await getPartitionStore<LeaveRequest>(t.db, 'LEAVE_REQUESTS', '2026_11', 'test');
    const lv12 = await getPartitionStore<LeaveRequest>(t.db, 'LEAVE_REQUESTS', '2026_12', 'test');
    const adj11 = await getPartitionStore<AttendanceAdjustment>(t.db, 'ATTENDANCE_ADJUSTMENTS', '2026_11', 'test');
    const adj12 = await getPartitionStore<AttendanceAdjustment>(t.db, 'ATTENDANCE_ADJUSTMENTS', '2026_12', 'test');
    const ev11 = await getPartitionStore<AttendanceEvent>(t.db, 'ATTENDANCE_EVENTS', '2026_11', 'test');
    const ev12 = await getPartitionStore<AttendanceEvent>(t.db, 'ATTENDANCE_EVENTS', '2026_12', 'test');
    const sh12 = await getPartitionStore<ShiftAssignment>(t.db, 'SHIFT_ASSIGNMENTS', '2026_12', 'test');

    const oldSwap = await sw11.insert({
      swap_code: 'NCA-OLD11', kind: 'GIVE', requires_hr_approval: false, requester_id: emp.id, peer_id: peerId,
      from_assignment_id: 'old_asg_11', to_assignment_id: '', branch_id: emp.branch_id, target_branch_id: '',
      from_work_date: '2026-11-18', from_shift_code: 'CA_SANG', to_work_date: '2026-11-18', to_shift_code: 'CA_SANG',
      reason: 'Đơn nhường ca tháng 11 cũ', status: 'APPROVED', has_conflict: false, staffing_valid: true,
      requested_at: '2026-11-10T08:00:00+07:00', peer_responded_at: '2026-11-10T09:00:00+07:00', peer_note: '',
      decided_by: peerId, decision_reason: '', decided_at: '2026-11-10T09:00:00+07:00', allowance_eligible: true, allowance_amount_vnd: 30000,
      created_at: '2026-11-10T08:00:00+07:00',
    }, 'test');
    const shift12 = await sh12.insert({
      schedule_week_id: 'WK-2026-12', employee_id: emp.id, branch_id: emp.branch_id, work_date: '2026-12-20',
      shift_template_id: '', shift_code: 'CA_TOI', start_at: '17:00', end_at: '22:30', scheduled_hours: 5.5,
      status: 'PUBLISHED', source: 'MANUAL', employee_stage: 'OFFICIAL', day_type: 'WORK',
      published_at: '2026-12-01T08:00:00+07:00', note: 'Ca mới tháng 12', swapped_from_employee_id: '',
      replacement_for_employee_id: '', linked_assignment_id: '', created_at: '2026-12-06T20:00:00+07:00',
    }, 'test');
    const newerIso = new Date(Date.now() + 60_000).toISOString();
    const newSwap = await sw12.insert({
      swap_code: 'NCA-NEW12', kind: 'GIVE', requires_hr_approval: false, requester_id: emp.id, peer_id: peerId,
      from_assignment_id: shift12.id, to_assignment_id: '', branch_id: emp.branch_id, target_branch_id: '',
      from_work_date: '2026-12-20', from_shift_code: 'CA_TOI', to_work_date: '2026-12-20', to_shift_code: 'CA_TOI',
      reason: 'Đơn nhường ca tháng 12 mới nhất', status: 'PENDING_PEER', has_conflict: false, staffing_valid: true,
      requested_at: newerIso, peer_responded_at: '', peer_note: '',
      decided_by: '', decision_reason: '', decided_at: '', allowance_eligible: true, allowance_amount_vnd: 30000,
      created_at: newerIso,
    }, 'test');

    const oldLeave = await lv11.insert({
      request_code: 'OFF-OLD11', employee_id: emp.id, branch_id: emp.branch_id, employee_stage: 'OFFICIAL',
      kind: 'WEEKLY_OFF', leave_date: '2026-11-15', shift_code: 'CA_SANG', schedule_week_id: '', assignment_id: '', reason: 'Nghỉ cũ T11',
      status: 'APPROVED', quota_cycle_used: 1, quota_cycle_limit: 2, staffing_after_leave: 1, min_staff_required: 1,
      submitted_at: '2026-11-05T08:00:00+07:00', store_reviewed_by: '', store_reviewed_at: '', decided_by: 'hr', decision_reason: '', decided_at: '2026-11-05T09:00:00+07:00',
      created_at: '2026-11-05T08:00:00+07:00',
    }, 'test');
    const newLeave = await lv12.insert({
      request_code: 'OFF-NEW12', employee_id: emp.id, branch_id: emp.branch_id, employee_stage: 'OFFICIAL',
      kind: 'WEEKLY_OFF', leave_date: '2026-12-21', shift_code: 'CA_SANG', schedule_week_id: '', assignment_id: '', reason: 'Nghỉ mới T12',
      status: 'PENDING', quota_cycle_used: 1, quota_cycle_limit: 2, staffing_after_leave: 1, min_staff_required: 1,
      submitted_at: newerIso, store_reviewed_by: '', store_reviewed_at: '', decided_by: '', decision_reason: '', decided_at: '',
      created_at: newerIso,
    }, 'test');

    const oldAdj = await adj11.insert({
      adjustment_code: 'ADJ-OLD11', event_id: '', assignment_id: 'old_asg_11', employee_id: emp.id, branch_id: emp.branch_id,
      work_date: '2026-11-12', shift_code: 'CA_SANG', kind: 'FORGOT_CHECK_OUT', punch_type: 'CHECK_OUT',
      requested_time: '12:00', requested_check_in_at: '07:00', requested_check_out_at: '12:00', requested_hours: 5,
      reason: 'Phiếu cũ T11', evidence_file_id: '', exception_source: 'EMPLOYEE', status: 'APPROVED',
      store_confirmed_by: '', store_confirmed_at: '', store_note: '', hr_decision: 'APPROVED',
      decided_by: 'hr', decision_reason: '', decided_at: '2026-11-12T13:00:00+07:00', record_id: '', applied_to_record: true,
      created_at: '2026-11-12T12:30:00+07:00',
    }, 'test');
    const newAdj = await adj12.insert({
      adjustment_code: 'ADJ-NEW12', event_id: '', assignment_id: shift12.id, employee_id: emp.id, branch_id: emp.branch_id,
      work_date: '2026-12-06', shift_code: 'CA_TOI', kind: 'FORGOT_CHECK_OUT', punch_type: 'CHECK_OUT',
      requested_time: '22:30', requested_check_in_at: '17:00', requested_check_out_at: '22:30', requested_hours: 5.5,
      reason: 'Phiếu mới T12', evidence_file_id: '', exception_source: 'EMPLOYEE', status: 'PENDING',
      store_confirmed_by: '', store_confirmed_at: '', store_note: '', hr_decision: 'PENDING',
      decided_by: '', decision_reason: '', decided_at: '', record_id: '', applied_to_record: false,
      created_at: newerIso,
    }, 'test');

    const oldEv = await ev11.insert({
      assignment_id: 'old_asg_11', employee_id: emp.id, branch_id: emp.branch_id, work_date: '2026-11-12',
      shift_code: 'CA_SANG', type: 'CHECK_IN', scheduled_time: '07:00', server_time: '2026-11-12T07:00:00+07:00',
      lat: 10.77, lng: 106.7, distance_m: 10, accuracy_m: 15, within_radius: true, allowed_radius_m: 300, gps_status: 'OK',
      photo_id: '', photo_sha256: '', photo_drive_file_id: '', ip_address: '', result: 'VALID',
      late_minutes: 0, early_leave_minutes: 0, late_fine_vnd: 0, late_fine_tier: 'NONE', anomaly_flags_json: '[]',
      pink_ratio_percent: 0, uniform_verified: true, idempotency_key: 'ev_old_11', device_info: 'test', note: '', created_at: '2026-11-12T07:00:00+07:00',
    }, 'test');
    const newEv = await ev12.insert({
      assignment_id: shift12.id, employee_id: emp.id, branch_id: emp.branch_id, work_date: '2026-12-06',
      shift_code: 'CA_TOI', type: 'CHECK_IN', scheduled_time: '17:00', server_time: newerIso,
      lat: 10.77, lng: 106.7, distance_m: 10, accuracy_m: 15, within_radius: true, allowed_radius_m: 300, gps_status: 'OK',
      photo_id: '', photo_sha256: '', photo_drive_file_id: '', ip_address: '', result: 'LATE',
      late_minutes: 1, early_leave_minutes: 0, late_fine_vnd: 0, late_fine_tier: 'NONE', anomaly_flags_json: '[]',
      pink_ratio_percent: 0, uniform_verified: true, idempotency_key: 'ev_new_12', device_info: 'test', note: '', created_at: newerIso,
    }, 'test');

    const myRes = await t.app.inject({ method: 'GET', url: '/api/my-attendance', headers: empHeaders });
    expect(myRes.statusCode).toBe(200);
    const data = myRes.json().data;
    expect((data.swaps as { id: string }[])[0]?.id).toBe(newSwap.id);
    expect((data.swaps as { id: string }[]).findIndex((s) => s.id === newSwap.id)).toBeLessThan(
      (data.swaps as { id: string }[]).findIndex((s) => s.id === oldSwap.id),
    );
    expect((data.leaves as { id: string }[])[0]?.id).toBe(newLeave.id);
    expect((data.leaves as { id: string }[]).findIndex((l) => l.id === newLeave.id)).toBeLessThan(
      (data.leaves as { id: string }[]).findIndex((l) => l.id === oldLeave.id),
    );
    expect((data.adjustments as { id: string }[])[0]?.id).toBe(newAdj.id);
    expect((data.adjustments as { id: string }[]).findIndex((a) => a.id === newAdj.id)).toBeLessThan(
      (data.adjustments as { id: string }[]).findIndex((a) => a.id === oldAdj.id),
    );
    expect((data.events as { id: string }[])[0]?.id).toBe(newEv.id);
    expect((data.events as { id: string }[]).findIndex((e) => e.id === newEv.id)).toBeLessThan(
      (data.events as { id: string }[]).findIndex((e) => e.id === oldEv.id),
    );

    // Backoffice admin endpoints return newest-created item at index 0 & support sort_order=asc
    const swList = await t.app.inject({ method: 'GET', url: '/api/admin/shift-swaps?per_page=10', headers: hrHeaders });
    expect(swList.statusCode).toBe(200);
    expect(swList.json().data[0]?.id).toBe(newSwap.id);

    const adjList = await t.app.inject({ method: 'GET', url: '/api/admin/attendance/adjustments?per_page=10', headers: hrHeaders });
    expect(adjList.statusCode).toBe(200);
    expect(adjList.json().data[0]?.id).toBe(newAdj.id);

    const sessList = await t.app.inject({ method: 'GET', url: '/api/admin/attendance/sessions?per_page=10', headers: hrHeaders });
    expect(sessList.statusCode).toBe(200);
    expect(sessList.json().data[0]?.id).toBe(newEv.id);

    const lvList = await t.app.inject({ method: 'GET', url: '/api/admin/leave-requests?per_page=10', headers: hrHeaders });
    expect(lvList.statusCode).toBe(200);
    expect(lvList.json().data[0]?.id).toBe(newLeave.id);

    const lvRangeList = await t.app.inject({ method: 'GET', url: '/api/admin/leave-requests?per_page=20&from_date=2026-11-01&to_date=2026-12-31', headers: hrHeaders });
    expect(lvRangeList.statusCode).toBe(200);
    const lvRangeRows = lvRangeList.json().data as { id: string }[];
    expect(lvRangeRows[0]?.id).toBe(newLeave.id);
    expect(lvRangeRows.findIndex((l) => l.id === newLeave.id)).toBeLessThan(lvRangeRows.findIndex((l) => l.id === oldLeave.id));

    await t.app.inject({ method: 'PUT', url: '/api/admin/data-partitions/active', headers: adminHeaders, payload: { month_key: '' } });
  });

  it('orders /api/admin/comms and /api/admin/tests/bank newest-first by timestamp even across seed updates', async () => {
    const hrHeaders = await t.loginHeaders('hr');
    const c1 = await t.app.inject({ method: 'POST', url: '/api/mkt/campaigns', headers: hrHeaders, payload: { name: 'Chiến dịch cũ A' } });
    const c2 = await t.app.inject({ method: 'POST', url: '/api/mkt/campaigns', headers: hrHeaders, payload: { name: 'Chiến dịch mới B' } });
    expect(c1.statusCode).toBe(201);
    expect(c2.statusCode).toBe(201);
    const commsRes = await t.app.inject({ method: 'GET', url: '/api/admin/comms', headers: hrHeaders });
    expect(commsRes.statusCode).toBe(200);
    expect(commsRes.json().data.campaigns[0]?.id).toBe(c2.json().data.id);

    expect((await t.app.inject({ method: 'POST', url: '/api/admin/tests/bank/seed-120', headers: hrHeaders, payload: {} })).statusCode).toBe(201);
    const tb1 = await t.app.inject({ method: 'POST', url: '/api/admin/tests/bank', headers: hrHeaders, payload: { code: 'SOP-OLD-1', title: 'Đề 1', questions_json: JSON.stringify([{ question: 'Q1', options: ['A', 'B'], answer_index: 0 }]) } });
    const tb2 = await t.app.inject({ method: 'POST', url: '/api/admin/tests/bank', headers: hrHeaders, payload: { code: 'SOP-NEW-2', title: 'Đề 2', questions_json: JSON.stringify([{ question: 'Q2', options: ['A', 'B'], answer_index: 0 }]) } });
    expect(tb1.statusCode).toBe(201);
    expect(tb2.statusCode).toBe(201);
    const bankRes = await t.app.inject({ method: 'GET', url: '/api/admin/tests/bank', headers: hrHeaders });
    expect(bankRes.statusCode).toBe(200);
    expect(bankRes.json().data.tests[0]?.id).toBe(tb2.json().data.id);
  });
});

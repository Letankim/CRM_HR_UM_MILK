import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AttendanceAdjustment, LeaveRequest, ShiftAssignment, ShiftSwap, User } from '@umbm/shared';
import { DEMO_PIN } from '../data/memory-seed.js';
import { Realtime } from '../realtime/realtime.js';
import { ensureSyncedNotifications } from '../services/notification-sync.service.js';
import { getPartitionStore } from '../services/partition-write-router.js';
import { buildTestApp, type TestAppContext } from '../test-utils/build-test-app.js';

let t: TestAppContext;
const web = { 'x-umbm-client': 'web' };

beforeAll(async () => {
  t = await buildTestApp('notif_prec');
});

afterAll(async () => {
  await t.app.close();
});

describe('Notification precision, churn prevention, privacy isolation & Realtime targeting', () => {
  it('1. Keeps READ state for APPROVED LEAVE_ROLE and PROBATION_EXTRA SHIFT_DRAFT_ROLE across sync cycles', async () => {
    const hrHeaders = await t.loginHeaders('hr');
    const storeHeaders = await t.loginHeaders('store1');
    const emp = t.db.employees.find((e) => e.employee_code === 'NV0002')!;

    const lv = await t.db.leaveRequests.insert({
      request_code: 'OFF-NOLOG-1', employee_id: emp.id, branch_id: emp.branch_id, employee_stage: 'OFFICIAL',
      kind: 'WEEKLY_OFF', leave_date: '2026-12-22', shift_code: 'CA_SANG', schedule_week_id: '', assignment_id: '',
      reason: 'Nghỉ định kỳ', status: 'APPROVED', quota_cycle_used: 1, quota_cycle_limit: 2, staffing_after_leave: 1,
      min_staff_required: 1, submitted_at: '2026-12-06T08:00:00Z', store_reviewed_by: '', store_reviewed_at: '',
      decided_by: 'system-auto', decision_reason: 'Tự động duyệt', decided_at: '2026-12-06T08:00:00Z',
    }, emp.user_id || 'emp_u');

    const probExtra = await t.db.shiftAssignments.insert({
      schedule_week_id: 'WK-1', employee_id: emp.id, branch_id: emp.branch_id, work_date: '2026-12-23',
      shift_template_id: '', shift_code: 'CA_CHIEU', start_at: '12:00', end_at: '17:00', scheduled_hours: 5,
      status: 'PUBLISHED', source: 'PROBATION_EXTRA', employee_stage: 'PROBATION', day_type: 'WORK',
      published_at: '2026-12-06T08:05:00Z', note: 'Thêm ca TV', swapped_from_employee_id: '',
      replacement_for_employee_id: '', linked_assignment_id: '',
    }, emp.user_id || 'emp_u');

    await ensureSyncedNotifications(t.ctx);
    const list1 = await t.app.inject({ method: 'GET', url: '/api/notifications?per_page=50', headers: hrHeaders });
    const rows1 = list1.json().data as { id: string; entity_type: string; entity_id: string; readStatus: string }[];
    const lvBell = rows1.find((r) => r.entity_type === 'LEAVE_ROLE' && r.entity_id === lv.id)!;
    const shBell = rows1.find((r) => r.entity_type === 'SHIFT_DRAFT_ROLE' && r.entity_id === probExtra.id)!;
    expect(lvBell).toBeDefined();
    expect(shBell).toBeDefined();
    expect(storeHeaders).toBeDefined();

    await t.app.inject({ method: 'POST', url: `/api/notifications/${lvBell.id}/read`, headers: hrHeaders, payload: {} });
    await t.app.inject({ method: 'POST', url: `/api/notifications/${shBell.id}/read`, headers: hrHeaders, payload: {} });

    await ensureSyncedNotifications(t.ctx);
    await ensureSyncedNotifications(t.ctx);
    const list2 = await t.app.inject({ method: 'GET', url: '/api/notifications?per_page=50', headers: hrHeaders });
    const rows2 = list2.json().data as { id: string; entity_type: string; entity_id: string; readStatus: string }[];
    const lvBell2 = rows2.find((r) => r.entity_type === 'LEAVE_ROLE' && r.entity_id === lv.id);
    const shBell2 = rows2.find((r) => r.entity_type === 'SHIFT_DRAFT_ROLE' && r.entity_id === probExtra.id);
    expect(lvBell2?.id).toBe(lvBell.id);
    expect(lvBell2?.readStatus).toBe('READ');
    expect(shBell2?.id).toBe(shBell.id);
    expect(shBell2?.readStatus).toBe('READ');
  });

  it('2. Isolates same-minute ATT_ADJ_USER notifications per employee without privacy leaks or dropped 3rd employee', async () => {
    const hrHeaders = await t.loginHeaders('hr');
    const branchId = t.db.employees.find((e) => e.employee_code === 'NV0002')!.branch_id;
    const createEmp = async (name: string, phone: string) => {
      const res = await t.app.inject({
        method: 'POST', url: '/api/admin/employees', headers: hrHeaders,
        payload: { full_name: name, phone_number: phone, branch_id: branchId, stage: 'OFFICIAL', employment_type: 'FULL_TIME', create_account: true, initial_pin: DEMO_PIN },
      });
      expect(res.statusCode).toBe(201);
      const id = res.json().data.id as string;
      const empRow = t.db.employees.get(id)!;
      const u = t.db.users.get(empRow.user_id)!;
      await t.db.users.update(u.id, u.version, { status: 'ACTIVE', must_change_pin: false }, 'test');
      const login = await t.login(phone, DEMO_PIN, 'employee');
      return { id, headers: { ...web, cookie: login.cookie } };
    };
    const e1 = await createEmp('Nhân Sự Một', '0911000101');
    const e2 = await createEmp('Nhân Sự Hai', '0911000102');
    const e3 = await createEmp('Nhân Sự Ba', '0911000103');

    const decidedAt = '2026-12-06T10:15:22.000Z';
    for (const [idx, e] of [e1, e2, e3].entries()) {
      await t.db.attendanceAdjustments.insert({
        adjustment_code: `ADJ-ISO-${idx + 1}`, event_id: '', assignment_id: '', employee_id: e.id, branch_id: branchId,
        work_date: '2026-12-06', shift_code: 'CA_SANG', kind: 'FORGOT_CHECK_OUT', punch_type: 'CHECK_OUT',
        requested_time: '12:00', requested_check_in_at: '07:00', requested_check_out_at: '12:00', requested_hours: 5,
        reason: 'Quên ra ca', evidence_file_id: '', exception_source: 'EMPLOYEE', status: 'APPROVED',
        store_confirmed_by: '', store_confirmed_at: '', store_note: '', hr_decision: 'APPROVED',
        decided_by: 'hr_actor', decision_reason: 'Hợp lệ', decided_at: decidedAt, record_id: '', applied_to_record: true,
      }, 'test');
    }

    await ensureSyncedNotifications(t.ctx);
    const n1 = (await t.app.inject({ method: 'GET', url: '/api/notifications?per_page=30', headers: e1.headers })).json().data as { entity_type: string; title: string; body: string }[];
    const n2 = (await t.app.inject({ method: 'GET', url: '/api/notifications?per_page=30', headers: e2.headers })).json().data as { entity_type: string; title: string; body: string }[];
    const n3 = (await t.app.inject({ method: 'GET', url: '/api/notifications?per_page=30', headers: e3.headers })).json().data as { entity_type: string; title: string; body: string }[];

    expect(n1.some((n) => n.entity_type === 'ATT_ADJ_USER' && n.title.includes('ADJ-ISO-1') && !n.title.includes('ADJ-ISO-2'))).toBe(true);
    expect(n2.some((n) => n.entity_type === 'ATT_ADJ_USER' && n.title.includes('ADJ-ISO-2') && !n.title.includes('ADJ-ISO-1'))).toBe(true);
    expect(n3.some((n) => n.entity_type === 'ATT_ADJ_USER' && n.title.includes('ADJ-ISO-3') && !n.title.includes('ADJ-ISO-1'))).toBe(true);
  });

  it('3. Realtime.toTargets delivers global broadcasts to STORE & employees while isolating branches + STORE RBAC restrictions', async () => {
    const rt = new Realtime(t.app, t.ctx.tokens, t.ctx.auth, 'http://localhost:3000');
    const emitted: { uid: string; role: string; event: string; payload: unknown }[] = [];
    const branches = t.db.branches.all();
    const b1 = branches[0]!.id, b2 = branches[1]?.id || 'branch_other';
    const makeFakeSock = (uid: string, role: User['role'], scope: 'ALL' | string[]) => {
      const u = t.db.users.find((x) => x.role === role && x.status === 'ACTIVE');
      if (u && uid === u.id) {
        // leave real
      }
      return { data: { userId: uid, sv: 1, role, branchScope: scope }, emit: (ev: string, p: unknown) => emitted.push({ uid, role, event: ev, payload: p }), disconnect: () => {} };
    };
    const uStore1 = await t.db.users.insert({ username: 'st_b1', email: '', phone: '0911222331', display_name: 'QL CN1', role: 'STORE', status: 'ACTIVE', password_hash: 'x'.repeat(24), permissions_json: '[]', must_change_pin: false, session_version: 1, branch_scope: b1, employee_id: '', failed_login_count: 0, locked_until: '', last_login_at: '', activated_by: '', activated_at: '', revoked_at: '', revoked_by: '', revoke_reason: '', pin_changed_at: '' }, 'test');
    const uStore2 = await t.db.users.insert({ username: 'st_b2', email: '', phone: '0911222332', display_name: 'QL CN2', role: 'STORE', status: 'ACTIVE', password_hash: 'x'.repeat(24), permissions_json: '[]', must_change_pin: false, session_version: 1, branch_scope: b2, employee_id: '', failed_login_count: 0, locked_until: '', last_login_at: '', activated_by: '', activated_at: '', revoked_at: '', revoked_by: '', revoke_reason: '', pin_changed_at: '' }, 'test');
    const uEmp = await t.db.users.insert({ username: 'emp_cn1', email: '', phone: '0911222333', display_name: 'NV CN1', role: 'CHINH_THUC', status: 'ACTIVE', password_hash: 'x'.repeat(24), permissions_json: '[]', must_change_pin: false, session_version: 1, branch_scope: b1, employee_id: '', failed_login_count: 0, locked_until: '', last_login_at: '', activated_by: '', activated_at: '', revoked_at: '', revoked_by: '', revoke_reason: '', pin_changed_at: '' }, 'test');

    const map = rt.io.sockets.sockets as unknown as Map<string, ReturnType<typeof makeFakeSock>>;
    map.set('s1', makeFakeSock(uStore1.id, 'STORE', [b1]));
    map.set('s2', makeFakeSock(uStore2.id, 'STORE', [b2]));
    map.set('s3', makeFakeSock(uEmp.id, 'CHINH_THUC', [b1]));
    try {
      rt.toTargets({ roles: ['ADMIN', 'HR', 'STORE', 'CHINH_THUC', 'THU_VIEC'] }, 'notification:new', { title: 'Thông báo toàn hệ thống' });
      expect(emitted.filter((e) => e.uid === uStore1.id)).toHaveLength(1);
      expect(emitted.filter((e) => e.uid === uStore2.id)).toHaveLength(1);
      expect(emitted.filter((e) => e.uid === uEmp.id)).toHaveLength(1);

      emitted.length = 0;
      rt.toTargets({ branchId: b1, roles: ['HR', 'STORE'] }, 'notification:new', { branchId: b1, title: 'Chỉ CN1' });
      expect(emitted.filter((e) => e.uid === uStore1.id)).toHaveLength(1);
      expect(emitted.filter((e) => e.uid === uStore2.id)).toHaveLength(0);
    } finally {
      map.delete('s1'); map.delete('s2'); map.delete('s3');
      await rt.close().catch(() => undefined);
    }

    const storeHeaders = await t.loginHeaders('store1');
    const globalRes = await t.app.inject({ method: 'POST', url: '/api/notifications', headers: storeHeaders, payload: { title: 'Test Global', body: 'Nội dung thử nghiệm', target_scope: 'ALL' } });
    expect(globalRes.statusCode).toBe(403);

    const adminHeaders = await t.loginHeaders('admin');
    const sysNotif = await t.db.notifications.insert({ recipient_user_id: 'ALL', recipient_role: 'ALL', branch_id: 'ALL', category: 'SYSTEM', title: 'Toàn hệ thống', body: 'Nội dung chung', link: '/dashboard', severity: 'INFO', read_at: '', entity_type: 'MANUAL', entity_id: '' }, 'admin_actor');
    const delByStore = await t.app.inject({ method: 'DELETE', url: `/api/notifications/${sysNotif.id}`, headers: storeHeaders });
    expect(delByStore.statusCode).toBe(403);
    const delByAdmin = await t.app.inject({ method: 'DELETE', url: `/api/notifications/${sysNotif.id}`, headers: adminHeaders });
    expect(delByAdmin.statusCode).toBe(200);
  });

  it('4. Preserves cross-partition notifications, emails manager on APPROVED leave/DOT_XUAT without duplicate bell, and renders EXPIRED swap text', async () => {
    const adminHeaders = await t.loginHeaders('admin');
    const hrHeaders = await t.loginHeaders('hr');
    const emp = t.db.employees.find((e) => e.employee_code === 'NV0002')!;
    const empHeaders = { ...web, cookie: (await t.login('0901000002', DEMO_PIN, 'employee')).cookie };

    await t.app.inject({ method: 'PUT', url: `/api/admin/employees/${emp.id}`, headers: hrHeaders, payload: { version: emp.version, email: 'nv0002.real@gmail.com' } });
    const storeUser = t.db.users.find((u) => u.role === 'STORE' && u.status === 'ACTIVE')!;
    await t.db.users.update(storeUser.id, storeUser.version, { email: 'store.real@gmail.com' }, 'test');

    expect((await t.app.inject({ method: 'POST', url: '/api/admin/data-partitions/rollover', headers: adminHeaders, payload: { month_key: '2026_11', activate: true } })).statusCode).toBe(201);
    expect((await t.app.inject({ method: 'POST', url: '/api/admin/data-partitions/rollover', headers: adminHeaders, payload: { month_key: '2026_12', activate: false } })).statusCode).toBe(201);

    const lv12 = await getPartitionStore<LeaveRequest>(t.db, 'LEAVE_REQUESTS', '2026_12', 'test');
    const nextMonthLeave = await lv12.insert({
      request_code: 'OFF-CROSS-12', employee_id: emp.id, branch_id: emp.branch_id, employee_stage: 'OFFICIAL',
      kind: 'WEEKLY_OFF', leave_date: '2026-12-26', shift_code: 'CA_SANG', schedule_week_id: '', assignment_id: '',
      reason: 'Nghỉ tháng 12 khi đang mở tháng 11', status: 'PENDING', quota_cycle_used: 1, quota_cycle_limit: 2,
      staffing_after_leave: 1, min_staff_required: 1, submitted_at: '2026-11-30T10:00:00Z', store_reviewed_by: '',
      store_reviewed_at: '', decided_by: '', decision_reason: '', decided_at: '',
    }, 'emp_creator');

    const sw12 = await getPartitionStore<ShiftSwap>(t.db, 'SHIFT_SWAPS', '2026_12', 'test');
    const expSwap = await sw12.insert({
      swap_code: 'NCA-EXP-12', kind: 'GIVE', requires_hr_approval: false, requester_id: emp.id, peer_id: emp.id,
      from_assignment_id: 'a1', to_assignment_id: '', branch_id: emp.branch_id, target_branch_id: '',
      from_work_date: '2026-12-01', from_shift_code: 'CA_SANG', to_work_date: '2026-12-01', to_shift_code: 'CA_SANG',
      reason: 'Hết hạn', status: 'EXPIRED', has_conflict: false, staffing_valid: true, requested_at: '2026-11-30T08:00:00Z',
      peer_responded_at: '', peer_note: '', decided_by: '', decision_reason: 'Hết hạn', decided_at: '2026-12-02T00:00:00Z',
      allowance_eligible: false, allowance_amount_vnd: 0,
    }, 'test');

    await ensureSyncedNotifications(t.ctx);
    const hrNotifs = (await t.app.inject({ method: 'GET', url: '/api/notifications?per_page=50', headers: hrHeaders })).json().data as { entity_type: string; entity_id: string }[];
    expect(hrNotifs.some((n) => n.entity_type === 'LEAVE_ROLE' && n.entity_id === nextMonthLeave.id)).toBe(true);

    const empNotifs = (await t.app.inject({ method: 'GET', url: '/api/notifications?per_page=50', headers: empHeaders })).json().data as { entity_type: string; entity_id: string; body: string }[];
    const expNotif = empNotifs.find((n) => n.entity_type === 'SWAP_USER' && n.entity_id === `${expSwap.id}_EXPIRED`);
    expect(expNotif?.body).toContain('hết hạn');

    const emailBefore = t.email.recent(100).length;
    const dotRes = await t.app.inject({
      method: 'POST', url: '/api/admin/leave-requests', headers: empHeaders,
      payload: { employee_id: emp.id, leave_date: '2026-12-27', kind: 'DOT_XUAT', reason: 'Việc gia đình khẩn cấp' },
    });
    expect(dotRes.statusCode).toBe(201);
    const dotId = dotRes.json().data.id as string;
    await ensureSyncedNotifications(t.ctx);
    const dotBells = t.db.notifications.all().filter((n) => n.entity_id === dotId);
    expect(dotBells.filter((n) => n.entity_type === 'EMERGENCY_LEAVE_URGENT')).toHaveLength(1);
    expect(dotBells.filter((n) => n.entity_type === 'LEAVE_ROLE')).toHaveLength(0);
    await t.email.processQueueBatch(10);
    const emailAfter = t.email.recent(100).length;
    expect(emailAfter).toBeGreaterThan(emailBefore);

    await t.app.inject({ method: 'PUT', url: '/api/admin/data-partitions/active', headers: adminHeaders, payload: { month_key: '' } });
  });
});

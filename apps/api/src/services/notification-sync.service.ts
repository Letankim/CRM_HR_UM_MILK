import { DEFAULT_SHIFT_LABELS, ROLE_LABELS, type AttendanceAdjustment, type LeaveRequest, type NotificationRow, type Role, type ShiftAssignment, type ShiftSwap } from '@umbm/shared';
import type { AppContext } from '../context.js';
import { findLinkedUserForEmployee } from '../routes/employee-mapper.js';
import { getMatchingUsersForAudience } from '../routes/job-positions-and-audiences.routes.js';
import { singleFlight, tolerantWrite } from './background-write.js';
import { deduplicateAdjustmentsAndNotifications, SYNC_ACTOR } from './notification-dedup.service.js';
import { collectPartitionRecordsSync, findPartitionRecordSync, warmNotificationPartitions } from './notification-partition.helper.js';
import { resolveNotificationEventTime } from './notification-time.js';
import { syncPayslipConfirmNotifications } from './payslip.service.js';
import { healOpenPayslipDisputesToTickets, syncSupportTicketBellNotifications } from './ticket-notification.service.js';

const syncInFlight = new WeakMap<object, Promise<void>>(), lastSyncSig = new WeakMap<object, string>(), lastSyncAt = new WeakMap<object, number>();
function computeSyncSig(ctx: AppContext): string {
  const sumV = (rows: { version: number }[]) => rows.reduce((acc, r) => acc + r.version, rows.length * 97);
  return [ctx.db.announcements, ctx.db.users, ctx.db.employees, ctx.db.shiftAssignments, ctx.db.leaveRequests, ctx.db.shiftSwaps, ctx.db.attendanceAdjustments, ctx.db.payPeriods, ctx.db.payslips, ctx.db.supportTickets].map((s) => sumV(s.all())).join(':');
}
function activePlusRecent<T extends { id: string }>(rows: T[], isActive: (r: T) => boolean, recentLimit = 50): T[] {
  const active = rows.filter(isActive), seen = new Set(active.map((r) => r.id));
  return [...active, ...rows.slice(-recentLimit).filter((r) => !seen.has(r.id))];
}
export function ensureSyncedNotifications(ctx: AppContext): Promise<void> {
  const now = Date.now(), sig = computeSyncSig(ctx);
  return sig === lastSyncSig.get(ctx.db) && now - (lastSyncAt.get(ctx.db) ?? 0) < 30_000 ? Promise.resolve() : singleFlight(syncInFlight, ctx.db, () => runSyncNotifications(ctx));
}

async function runSyncNotifications(ctx: AppContext): Promise<void> {
  const sigBefore = computeSyncSig(ctx), now = Date.now();
  if (sigBefore === lastSyncSig.get(ctx.db) && now - (lastSyncAt.get(ctx.db) ?? 0) < 30_000) return;
  await warmNotificationPartitions(ctx.db);
  await healOpenPayslipDisputesToTickets(ctx);
  await deduplicateAdjustmentsAndNotifications(ctx);
  const sigPostHeal = computeSyncSig(ctx);
  const users = ctx.db.users.all(), seenKeys = new Set<string>();
  for (const n of ctx.db.notifications.all(true)) {
    if (!n.is_deleted) {
      if (n.entity_type && n.entity_id) seenKeys.add(`${n.entity_type}:${n.entity_id}`);
      else seenKeys.add(`txt:${n.recipient_role}:${n.recipient_user_id}:${n.title}:${n.body}`);
    }
  }
  const hasKey = (type: string, id: string) => seenKeys.has(`${type}:${id}`);
  const empByKey = new Map(ctx.db.employees.all().flatMap((e) => [[e.id, e] as const, [e.employee_code.trim().toUpperCase(), e] as const]));
  const findEmp = (empId: string) => { const t = (empId || '').trim(); return t ? (empByKey.get(t) ?? empByKey.get(t.toUpperCase())) : undefined; };
  const findUserByEmp = (empId: string) => { const emp = findEmp(empId); return (emp ? findLinkedUserForEmployee(emp, ctx) : undefined) ?? users.find((u) => Boolean(empId && u.employee_id.trim().toUpperCase() === empId.trim().toUpperCase())); };
  const isBoOrHr = (emp?: { staff_group?: string }, empUser?: { role?: string }, creatorId?: string) => emp?.staff_group === 'BACKOFFICE' || ['ADMIN', 'HR', 'FINANCE', 'MKT', 'STORE'].includes(empUser?.role ?? '') || ['ADMIN', 'HR', 'FINANCE', 'MKT'].includes(ctx.db.users.get(creatorId || '')?.role ?? '');
  const shiftLabel = (code: string) => (DEFAULT_SHIFT_LABELS as Record<string, string>)[code] ?? code;
  const pendingInserts: Promise<unknown>[] = [];
  const ins = (data: Omit<Parameters<typeof ctx.db.notifications.insert>[0], 'read_at'>, actorId = SYNC_ACTOR) => {
    if (hasKey(data.entity_type, data.entity_id)) return Promise.resolve();
    seenKeys.add(`${data.entity_type}:${data.entity_id}`);
    const eventAt = data.created_at || resolveNotificationEventTime(ctx, { entity_type: data.entity_type, entity_id: data.entity_id, created_at: '' });
    pendingInserts.push(tolerantWrite(() => ctx.db.notifications.insert({ ...data, ...(eventAt ? { created_at: eventAt } : {}), read_at: '' }, actorId || SYNC_ACTOR)));
    return Promise.resolve();
  };

  for (const anc of ctx.db.announcements.all().slice(-30)) {
    if (anc.status === 'SENT' && !hasKey('ANNOUNCEMENTS', anc.id)) {
      let target = 'ALL';
      try { target = JSON.parse(anc.audience_json || '{}').target || 'ALL'; } catch { target = 'ALL'; }
      const isGlobal = !anc.audience_scope || (anc.audience_scope === 'ALL' && target === 'ALL');
      const matched = isGlobal ? [] : getMatchingUsersForAudience(ctx, anc.audience_scope || 'ALL', anc.audience_json || target);
      await ins({ recipient_user_id: isGlobal ? 'ALL' : (matched.map((u) => u.id).join(',') || 'NONE'), recipient_role: isGlobal ? 'ALL' : (anc.audience_scope === 'STAGE' ? (target === 'PROBATION' || target === 'THU_VIEC' ? 'THU_VIEC' : 'CHINH_THUC') : ''), branch_id: anc.audience_scope === 'BRANCH' ? target : 'ALL', category: 'ANNOUNCEMENT', title: anc.title, body: anc.summary || anc.title, link: '/admin/integrations?section=comms', severity: anc.priority === 'URGENT' ? 'CRITICAL' : anc.priority === 'HIGH' ? 'WARNING' : 'INFO', entity_type: 'ANNOUNCEMENTS', entity_id: anc.id });
    }
  }
  for (const u of users) {
    if (u.status === 'PENDING_ACTIVATION' && !hasKey('USERS_PENDING', u.id)) {
      await ins({ recipient_user_id: '', recipient_role: 'ADMIN', branch_id: 'ALL', category: 'SYSTEM', title: `Tài khoản mới chờ kích hoạt: ${u.display_name || u.username}`, body: `Tài khoản @${u.username} (${ROLE_LABELS[u.role as Role] ?? u.role}) đang chờ Quản trị viên phê duyệt kích hoạt.`, link: '/admin/accounts?status=PENDING_ACTIVATION', severity: 'WARNING', entity_type: 'USERS_PENDING', entity_id: u.id });
    }
  }
  const allShifts = collectPartitionRecordsSync<ShiftAssignment>(ctx.db, 'SHIFT_ASSIGNMENTS');
  const allLeaves = collectPartitionRecordsSync<LeaveRequest>(ctx.db, 'LEAVE_REQUESTS');
  const allSwaps = collectPartitionRecordsSync<ShiftSwap>(ctx.db, 'SHIFT_SWAPS');
  const allAdjs = collectPartitionRecordsSync<AttendanceAdjustment>(ctx.db, 'ATTENDANCE_ADJUSTMENTS');

  for (const emp of ctx.db.employees.filter((e) => e.status === 'ACTIVE' && e.stage === 'PROBATION')) {
    const reqWork = emp.probation_work_days || 7;
    const doneShifts = allShifts.filter((a) => (a.employee_id === emp.id || a.employee_id === emp.employee_code) && a.day_type !== 'OFF' && a.status === 'COMPLETED').length;
    if (doneShifts >= reqWork && !hasKey('PROBATION_READY_HR', emp.id)) {
      await ins({ recipient_user_id: '', recipient_role: isBoOrHr(emp, findUserByEmp(emp.id)) ? 'HR' : 'HR,STORE', branch_id: emp.branch_id || 'ALL', category: 'WORKFLOW', title: `Nhân viên thử việc đã làm đủ ${doneShifts}/${reqWork} ca — Chờ duyệt Chính thức: ${emp.full_name} (${emp.employee_code})`, body: `${emp.full_name} (${emp.employee_code}) đã hoàn thành đủ ${doneShifts} ca thử việc bắt buộc, sẵn sàng để HR xét duyệt lên Nhân viên chính thức.`, link: '/admin/employees?section=contracts', severity: 'WARNING', entity_type: 'PROBATION_READY_HR', entity_id: emp.id });
    }
  }
  for (const a of activePlusRecent(allShifts, (x) => x.status === 'DRAFT' || x.source === 'PROBATION_EXTRA', 50)) {
    const emp = findEmp(a.employee_id), empUser = findUserByEmp(a.employee_id), empLabel = emp ? `${emp.full_name} (${emp.employee_code})` : a.employee_id, brId = emp?.branch_id || a.branch_id || 'ALL';
    if ((a.status === 'DRAFT' || a.source === 'PROBATION_EXTRA') && !hasKey('SHIFT_DRAFT_ROLE', a.id)) {
      const isProbExtra = a.source === 'PROBATION_EXTRA' && a.status === 'PUBLISHED';
      await ins({ recipient_user_id: '', recipient_role: isBoOrHr(emp, empUser, a.created_by) ? 'HR' : 'HR,STORE', branch_id: brId, category: 'WORKFLOW', title: isProbExtra ? `Thử việc đăng ký thêm ca (${a.work_date} · ${shiftLabel(a.shift_code)}): ${empLabel}` : `Đăng ký ca chờ duyệt (${a.work_date} · ${shiftLabel(a.shift_code)}): ${empLabel}`, body: isProbExtra ? `${empLabel} đã đăng ký thêm ${shiftLabel(a.shift_code)} (${a.start_at}–${a.end_at}) ngày ${a.work_date} và tự động dời ca cuối chu kỳ.` : `${shiftLabel(a.shift_code)} (${a.start_at}–${a.end_at}) ngày ${a.work_date} đang chờ Quản lý cửa hàng / HR duyệt phân ca.`, link: '/admin/schedules', severity: isProbExtra ? 'INFO' : 'WARNING', entity_type: 'SHIFT_DRAFT_ROLE', entity_id: a.id }, a.created_by);
    }
    if (empUser && a.status === 'PUBLISHED' && a.source === 'EMPLOYEE_REGISTER' && !hasKey('SHIFT_PUB_USER', `${a.id}_PUBLISHED`)) {
      await ins({ recipient_user_id: empUser.id, recipient_role: '', branch_id: brId, category: 'WORKFLOW', title: `Ca đăng ký ngày ${a.work_date} đã được duyệt phân ca chính thức`, body: `${shiftLabel(a.shift_code)} (${a.start_at}–${a.end_at}) ngày ${a.work_date} đã được phê duyệt. Bạn đã có thể chấm công Vào/Ra ca.`, link: '/nv/lich', severity: 'INFO', entity_type: 'SHIFT_PUB_USER', entity_id: `${a.id}_PUBLISHED` }, a.updated_by);
    }
  }
  for (const l of activePlusRecent(allLeaves, (x) => x.status === 'PENDING' || x.status === 'APPROVED', 50)) {
    const code = l.request_code || l.id, emp = findEmp(l.employee_id), empUser = findUserByEmp(l.employee_id), empKey = `${l.id}_${l.status}`, brId = emp?.branch_id || l.branch_id || 'ALL', empLabel = emp ? `${emp.full_name} (${emp.employee_code})` : l.employee_id;
    if (l.kind !== 'DOT_XUAT' && (l.status === 'PENDING' || l.status === 'APPROVED') && !hasKey('LEAVE_ROLE', l.id)) {
      await ins({ recipient_user_id: '', recipient_role: isBoOrHr(emp, empUser, l.created_by) ? 'HR' : 'HR,STORE', branch_id: brId, category: 'WORKFLOW', title: `Đơn đăng ký nghỉ OFF: ${code} — ${empLabel}`, body: `Nhân sự ${empLabel} đăng ký nghỉ ngày ${l.leave_date} — Lý do: ${l.reason || 'Nghỉ phép cá nhân'}.`, link: '/admin/schedules?section=workflows', severity: 'INFO', entity_type: 'LEAVE_ROLE', entity_id: l.id }, l.created_by);
    }
    if (empUser && (l.status === 'APPROVED' || l.status === 'REJECTED') && empUser.id !== l.decided_by && !hasKey('LEAVE_USER', empKey)) {
      await ins({ recipient_user_id: empUser.id, recipient_role: '', branch_id: brId, category: 'WORKFLOW', title: l.status === 'APPROVED' ? `Đơn xin nghỉ OFF (${l.leave_date}) đã được phê duyệt` : `Đơn xin nghỉ OFF (${l.leave_date}) bị từ chối`, body: `Mã đơn: ${code} · Ngày nghỉ: ${l.leave_date} · Lý do: ${l.decision_reason || l.reason || 'Cá nhân'}.`, link: '/nv/nghi-phep', severity: l.status === 'REJECTED' ? 'WARNING' : 'INFO', entity_type: 'LEAVE_USER', entity_id: empKey }, l.decided_by);
    }
  }
  const dispatchAncCodes = new Set(ctx.db.announcements.all().filter((a) => a.code.startsWith('ANC-DSP-')).map((a) => a.code));
  for (const s of activePlusRecent(allSwaps, (x) => x.status === 'PENDING_PEER' || x.status === 'PEER_ACCEPTED', 50)) {
    const reqEmp = findEmp(s.requester_id), peerEmp = findEmp(s.peer_id), reqUser = findUserByEmp(s.requester_id), peerUser = findUserByEmp(s.peer_id), swapKey = `${s.id}_${s.status}`, brId = s.branch_id || reqEmp?.branch_id || 'ALL';
    const reqLabel = reqEmp ? `${reqEmp.full_name} (${reqEmp.employee_code})` : s.requester_id, peerLabel = peerEmp ? `${peerEmp.full_name} (${peerEmp.employee_code})` : s.peer_id;
    if (s.kind === 'HR_DISPATCH' && s.status === 'PENDING_PEER' && !dispatchAncCodes.has(`ANC-DSP-${s.swap_code}`) && !hasKey('DISPATCH_OPEN', s.id)) {
      await ins({ recipient_user_id: '', recipient_role: 'CHINH_THUC', branch_id: brId, category: 'WORKFLOW', title: `Điều phối khẩn cấp (${s.swap_code}): Cần nhân sự làm thay (+30.000đ)`, body: `Cửa hàng phát lệnh tìm nhân sự làm thay ca ${shiftLabel(s.from_shift_code)} ngày ${s.from_work_date}. Nhận ca được tự động cộng +30.000đ vào kỳ lương.`, link: '/nv/doi-ca', severity: 'WARNING', entity_type: 'DISPATCH_OPEN', entity_id: s.id }, s.created_by);
    }
    if (s.kind === 'HR_DISPATCH' && s.status === 'APPROVED' && !hasKey('DISPATCH_CLAIMED_STORE', `${s.id}_CLAIMED`)) {
      await ins({ recipient_user_id: '', recipient_role: 'HR,STORE', branch_id: brId, category: 'WORKFLOW', title: `Đã có nhân sự nhận ca điều phối khẩn cấp (${s.swap_code}): ${peerLabel}`, body: `${peerLabel} đã nhận làm thay ca ${shiftLabel(s.from_shift_code)} ngày ${s.from_work_date} (+30.000đ).`, link: '/admin/schedules?section=workflows', severity: 'INFO', entity_type: 'DISPATCH_CLAIMED_STORE', entity_id: `${s.id}_CLAIMED` }, peerUser?.id || s.decided_by);
    }
    if (s.kind === 'HR_SUPPORT' && s.status === 'APPROVED' && !hasKey('SUPPORT_STORE', `${s.id}_SUPPORT`)) {
      const targetBrName = ctx.db.branches.get(s.target_branch_id)?.name || s.target_branch_id;
      await ins({ recipient_user_id: '', recipient_role: 'HR,STORE', branch_id: s.target_branch_id || brId, category: 'WORKFLOW', title: `Điều động hỗ trợ liên chi nhánh (${s.swap_code}): ${reqLabel}`, body: `Nhân sự ${reqLabel} được điều động sang hỗ trợ ${targetBrName} ca ${shiftLabel(s.from_shift_code)} ngày ${s.from_work_date} (+30.000đ).`, link: '/admin/schedules?section=workflows', severity: 'INFO', entity_type: 'SUPPORT_STORE', entity_id: `${s.id}_SUPPORT` }, s.decided_by || s.created_by);
    }
    if (s.status === 'PEER_ACCEPTED' && !hasKey('SWAP_STORE', `${s.id}_PEER_ACCEPTED`)) {
      await ins({ recipient_user_id: '', recipient_role: 'HR', branch_id: brId, category: 'WORKFLOW', title: `Yêu cầu nhường ca vượt 2 ca/ngày chờ HR duyệt (${s.swap_code || s.id}): ${reqLabel}`, body: `Người nhận đã đồng ý nhận ${shiftLabel(s.from_shift_code)} ngày ${s.from_work_date} và sẽ làm 3 ca trong ngày — cần HR phê duyệt.`, link: '/admin/schedules?section=workflows', severity: 'WARNING', entity_type: 'SWAP_STORE', entity_id: `${s.id}_PEER_ACCEPTED` }, peerUser?.id || s.updated_by);
    }
    const targetIds = s.status === 'PENDING_PEER' ? [peerUser?.id] : (s.status === 'PEER_ACCEPTED' || s.status === 'PEER_DECLINED') ? [reqUser?.id] : s.kind === 'HR_SUPPORT' ? [reqUser?.id, peerUser?.id] : [reqUser?.id, peerUser?.id].filter((id) => id !== s.decided_by);
    const cleanTargetIds = Array.from(new Set(targetIds.filter(Boolean))).join(',');
    if (cleanTargetIds && !hasKey('SWAP_USER', swapKey)) {
      const title = s.kind === 'HR_SUPPORT' ? `Lệnh điều động hỗ trợ chi nhánh (${s.swap_code})` : s.kind === 'HR_DISPATCH' ? `Xác nhận ca điều phối khẩn cấp (${s.swap_code})` : `Cập nhật yêu cầu ${s.kind === 'SWAP' ? 'đổi ca' : 'nhường ca'} (${s.swap_code || s.id})`;
      const statusDetail = s.status === 'APPROVED' ? `Đã cập nhật lịch chính thức (${s.allowance_eligible && Number(s.allowance_amount_vnd ?? 0) > 0 ? `Phụ cấp nhận ca: +${Number(s.allowance_amount_vnd).toLocaleString('vi-VN')}đ` : 'Không tính phụ cấp đổi ca'})` : s.status === 'PEER_ACCEPTED' ? 'Người nhận đã đồng ý — Chờ HR duyệt (vượt 2 ca/ngày)' : s.status === 'REJECTED' || s.status === 'PEER_DECLINED' ? 'Đã bị từ chối' : s.status === 'EXPIRED' ? 'Yêu cầu đã hết hạn do ca làm việc đã qua' : s.status === 'CANCELLED' ? 'Người gửi đã hủy yêu cầu' : `${reqLabel} ${s.kind === 'SWAP' ? 'đề nghị đổi ca 2 chiều với bạn' : 'nhờ bạn nhận ca được nhường'}`;
      await ins({ recipient_user_id: cleanTargetIds, recipient_role: '', branch_id: brId, category: 'WORKFLOW', title, body: `Ca ngày ${s.from_work_date} (${shiftLabel(s.from_shift_code)}): ${statusDetail}.`, link: '/nv/doi-ca', severity: s.status === 'REJECTED' || s.status === 'EXPIRED' ? 'WARNING' : 'INFO', entity_type: 'SWAP_USER', entity_id: swapKey }, s.status === 'PENDING_PEER' ? (reqUser?.id || s.created_by) : (s.decided_by || peerUser?.id || s.updated_by));
    }
  }
  const adjList = activePlusRecent(allAdjs, (x) => x.status === 'PENDING' || x.status === 'STORE_CONFIRMED', 60);
  const adjDecisionBatches = new Map<string, typeof adjList>();
  for (const adj of adjList) {
    const emp = findEmp(adj.employee_id), empUser = findUserByEmp(adj.employee_id), empLabel = emp ? `${emp.full_name} (${emp.employee_code})` : adj.employee_id, brId = emp?.branch_id || adj.branch_id || 'ALL';
    const hrEntityId = adj.status === 'STORE_CONFIRMED' ? `${adj.id}_STORE_CONFIRMED` : adj.id, adjTargetRole = adj.status === 'STORE_CONFIRMED' || isBoOrHr(emp, empUser, adj.created_by) ? 'HR' : 'HR,STORE';
    if ((adj.status === 'PENDING' || adj.status === 'STORE_CONFIRMED') && !hasKey('ATT_ADJ_HR', hrEntityId)) {
      await ins({ recipient_user_id: '', recipient_role: adjTargetRole, branch_id: brId, category: 'ATTENDANCE', title: adj.status === 'STORE_CONFIRMED' ? `CH đã xác nhận phiếu bù công chờ HR duyệt: ${adj.adjustment_code} (${empLabel})` : `Phiếu bổ sung công mới chờ duyệt: ${adj.adjustment_code} (${empLabel})`, body: `Nhân sự ${empLabel} · Ngày công ${adj.work_date} (${adj.requested_hours}h) — Lý do: ${adj.reason}.`, link: '/admin/schedules?section=workflows', severity: 'WARNING', entity_type: 'ATT_ADJ_HR', entity_id: hrEntityId }, adj.status === 'STORE_CONFIRMED' ? (adj.store_confirmed_by || adj.updated_by) : adj.created_by);
    }
    if (adj.status === 'STORE_CONFIRMED' && empUser && empUser.id !== adj.store_confirmed_by && !hasKey('ATT_ADJ_USER', `${adj.id}_STORE_CONFIRMED`)) {
      await ins({ recipient_user_id: empUser.id, recipient_role: '', branch_id: brId, category: 'ATTENDANCE', title: `Phiếu bổ sung công (${adj.adjustment_code}) đã được Cửa hàng xác nhận`, body: `Ngày công ${adj.work_date} (${adj.requested_hours}h) — ${adj.store_note || adj.reason}.`, link: '/nv/cong', severity: 'INFO', entity_type: 'ATT_ADJ_USER', entity_id: `${adj.id}_STORE_CONFIRMED` }, adj.store_confirmed_by);
    } else if (adj.status === 'APPROVED' || adj.status === 'REJECTED') {
      const bk = `${emp?.id || empUser?.id || adj.employee_id}_${(adj.decided_at || adj.updated_at).slice(0, 16)}_${adj.status}`;
      adjDecisionBatches.set(bk, [...(adjDecisionBatches.get(bk) ?? []), adj]);
    }
  }
  for (const [bk, group] of adjDecisionBatches.entries()) {
    if (group.length === 1) {
      const adj = group[0]!, emp = findEmp(adj.employee_id), empUser = findUserByEmp(adj.employee_id), adjUserKey = `${adj.id}_${adj.status}`;
      if (empUser && empUser.id !== adj.decided_by && !hasKey('ATT_ADJ_USER', adjUserKey)) {
        await ins({ recipient_user_id: empUser.id, recipient_role: '', branch_id: emp?.branch_id || adj.branch_id || 'ALL', category: 'ATTENDANCE', title: adj.status === 'APPROVED' ? `Phiếu bổ sung công (${adj.adjustment_code}) đã được HR phê duyệt` : `Phiếu bổ sung công (${adj.adjustment_code}) bị từ chối`, body: `Ngày công ${adj.work_date} (${adj.requested_hours}h) — ${adj.decision_reason || adj.reason}.`, link: '/nv/cong', severity: adj.status === 'REJECTED' ? 'WARNING' : 'INFO', entity_type: 'ATT_ADJ_USER', entity_id: adjUserKey }, adj.decided_by);
      }
    } else {
      const bulkKey = `BULK_${bk}`, codes = group.map((x) => x.adjustment_code), sample = group[0]!, emp = findEmp(sample.employee_id), empUser = findUserByEmp(sample.employee_id);
      if (empUser && empUser.id !== sample.decided_by && !hasKey('ATT_ADJ_USER', bulkKey)) {
        await ins({ recipient_user_id: empUser.id, recipient_role: '', branch_id: emp?.branch_id || sample.branch_id || 'ALL', category: 'ATTENDANCE', title: `Kết quả xử lý hàng loạt ${group.length} phiếu bổ sung công (${codes[0]} .. ${codes[codes.length - 1]})`, body: `Phòng Nhân sự (HR) đã ${sample.status === 'APPROVED' ? 'phê duyệt' : 'từ chối'} ${group.length} phiếu bổ sung công: ${codes.slice(0, 6).join(', ')}${codes.length > 6 ? ` (+${codes.length - 6} phiếu)` : ''}.`, link: '/nv/cong', severity: sample.status === 'REJECTED' ? 'WARNING' : 'INFO', entity_type: 'ATT_ADJ_USER', entity_id: bulkKey }, sample.decided_by);
      }
    }
  }
  const paidPeriodIds = new Set(ctx.db.payPeriods.filter((p) => p.status === 'PAID').map((p) => p.id));
  for (const ps of ctx.db.payslips.filter((x) => x.status !== 'REVISED').slice(-150)) {
    const empUser = findUserByEmp(ps.employee_id) ?? findUserByEmp(ps.employee_code);
    if (!empUser) continue;
    if (!hasKey('PAYSLIP_USER', ps.id)) await ins({ recipient_user_id: empUser.id, recipient_role: '', branch_id: ps.branch_id || 'ALL', category: 'PAYROLL', title: `Phiếu lương cá nhân đã phát hành: ${ps.period_name || ps.payslip_code}`, body: `Thực lĩnh (NET): ${Number(ps.net_vnd || 0).toLocaleString('vi-VN')}đ — Vui lòng kiểm tra chi tiết và xác nhận phiếu lương.`, link: '/nv/phieu-luong', severity: 'INFO', entity_type: 'PAYSLIP_USER', entity_id: ps.id });
    if ((ps.status === 'PAID' || paidPeriodIds.has(ps.period_id)) && !hasKey('PAYSLIP_USER', `${ps.id}_PAID`)) await ins({ recipient_user_id: empUser.id, recipient_role: '', branch_id: ps.branch_id || 'ALL', category: 'PAYROLL', title: `Đã thanh toán lương cá nhân: ${ps.period_name || ps.payslip_code}`, body: `Kế toán đã xác nhận chi trả lương thực lĩnh ${Number(ps.net_vnd || 0).toLocaleString('vi-VN')}đ cho kỳ ${ps.period_name || ps.payslip_code}.`, link: '/nv/phieu-luong', severity: 'INFO', entity_type: 'PAYSLIP_USER', entity_id: `${ps.id}_PAID` });
  }
  await syncPayslipConfirmNotifications(ctx, ins); await syncSupportTicketBellNotifications(ctx, ins);
  if (pendingInserts.length > 0) await Promise.all(pendingInserts);
  const sigAfter = computeSyncSig(ctx);
  if (sigAfter !== sigPostHeal) return runSyncNotifications(ctx);
  lastSyncAt.set(ctx.db, Date.now());
  lastSyncSig.set(ctx.db, sigAfter);
}

export function isNotificationCreatedByOrSelfAction(ctx: AppContext, n: NotificationRow, userId: string, myEmpPreResolved?: { id: string; employee_code: string } | null): boolean {
  const meUser = myEmpPreResolved === undefined ? ctx.db.users.get(userId) : undefined, myEmp = myEmpPreResolved !== undefined ? myEmpPreResolved : ctx.db.employees.find((e) => e.user_id === userId || Boolean(meUser?.employee_id && (e.id === meUser.employee_id || e.employee_code === meUser.employee_id)));
  const isMyEmp = (eid?: string) => Boolean(eid && myEmp && (eid === myEmp.id || eid === myEmp.employee_code));
  const rawId = (n.entity_id || '').replace(/_(PUBLISHED|APPROVED|REJECTED|PENDING|STORE_CONFIRMED|PENDING_PEER|PEER_ACCEPTED|PEER_DECLINED|ESCALATED|RESOLVED|REPLACEMENT_FOUND|EXPIRED|CLAIMED|SUPPORT)$/, '');
  const recipientUserIds = (n.recipient_user_id || '').split(',').map((s) => s.trim()).filter(Boolean);
  const explicitPersonalIds = recipientUserIds.filter((id) => id !== 'ALL' && id !== 'NONE');
  if (n.entity_type === 'PAYSLIP_CONFIRMED_FINANCE') { const ps = ctx.db.payslips.get(n.entity_id); return !ps || isMyEmp(ps.employee_id) || isMyEmp(ps.employee_code); }
  if (n.entity_type !== 'ANNOUNCEMENTS' && n.entity_type !== 'POLICIES' && explicitPersonalIds.length === 0 && n.created_by && n.created_by !== SYNC_ACTOR && n.created_by === userId) return true;
  if (n.entity_id.startsWith('BULK_')) return n.created_by === userId || !recipientUserIds.includes(userId);
  if (n.entity_type === 'USERS_PENDING') return n.entity_id === userId;
  if (n.entity_type === 'TICKET_ASSIGNEE' || n.entity_type === 'TICKET_REPLY_STAFF') { const tck = ctx.db.supportTickets.get((n.entity_id || '').split('::')[0] || ''); return !tck || (tck.requester_user_id === userId && tck.assignee_user_id !== userId); }
  if (n.entity_type === 'TICKET_USER') { const tck = ctx.db.supportTickets.get((n.entity_id || '').split('::')[0] || ''); return !tck || tck.requester_user_id !== userId; }
  if (n.entity_type === 'ATT_ADJ_HR') { const adj = findPartitionRecordSync<AttendanceAdjustment>(ctx.db, 'ATTENDANCE_ADJUSTMENTS', rawId); return !adj || (n.entity_id.endsWith('_STORE_CONFIRMED') ? adj.store_confirmed_by === userId : adj.created_by === userId); }
  if (n.entity_type === 'ATT_ADJ_USER') { const adj = findPartitionRecordSync<AttendanceAdjustment>(ctx.db, 'ATTENDANCE_ADJUSTMENTS', rawId); return !adj || adj.decided_by === userId || (n.entity_id.endsWith('_STORE_CONFIRMED') && adj.store_confirmed_by === userId); }
  if (n.entity_type === 'SHIFT_DRAFT_ROLE' || n.entity_type === 'SCHED_STORE') { const a = findPartitionRecordSync<ShiftAssignment>(ctx.db, 'SHIFT_ASSIGNMENTS', rawId); return !a || a.created_by === userId; }
  if (n.entity_type === 'SHIFT_PUB_USER') { const a = findPartitionRecordSync<ShiftAssignment>(ctx.db, 'SHIFT_ASSIGNMENTS', rawId); return !a || a.updated_by === userId; }
  if (n.entity_type === 'LEAVE_ROLE' || n.entity_type === 'EMERGENCY_LEAVE_URGENT') { const l = findPartitionRecordSync<LeaveRequest>(ctx.db, 'LEAVE_REQUESTS', rawId); return !l || l.created_by === userId; }
  if (n.entity_type === 'LEAVE_USER') { const l = findPartitionRecordSync<LeaveRequest>(ctx.db, 'LEAVE_REQUESTS', rawId); return n.title.includes('Đã tiếp nhận') || !l || l.decided_by === userId; }
  if (n.entity_type === 'SWAP_STORE' || n.entity_type === 'DISPATCH_CLAIMED_STORE' || n.entity_type === 'DISPATCH_OPEN' || n.entity_type === 'SUPPORT_STORE') {
    const s = findPartitionRecordSync<ShiftSwap>(ctx.db, 'SHIFT_SWAPS', rawId);
    return !s || (n.entity_type === 'SWAP_STORE' && n.entity_id.endsWith('_PEER_ACCEPTED') ? s.updated_by === userId : n.entity_type === 'DISPATCH_CLAIMED_STORE' ? s.decided_by === userId : s.created_by === userId);
  }
  if (n.entity_type === 'SWAP_USER') {
    const s = findPartitionRecordSync<ShiftSwap>(ctx.db, 'SHIFT_SWAPS', rawId);
    if (!s) return true;
    if (s.kind === 'HR_SUPPORT') return false;
    if (s.kind === 'HR_DISPATCH') return s.decided_by === userId;
    return (n.entity_id.endsWith('_PENDING_PEER') && (s.created_by === userId || isMyEmp(s.requester_id))) || ((n.entity_id.endsWith('_PEER_ACCEPTED') || n.entity_id.endsWith('_PEER_DECLINED')) && (s.updated_by === userId || isMyEmp(s.peer_id))) || ((n.entity_id.endsWith('_APPROVED') || n.entity_id.endsWith('_REJECTED')) && s.decided_by === userId);
  }
  if (n.entity_type === 'EMG_STORE' || n.entity_type === 'EMG_USER') return true;
  return false;
}

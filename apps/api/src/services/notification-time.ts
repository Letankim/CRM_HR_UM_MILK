import type { AttendanceAdjustment, LeaveRequest, NotificationRow, ShiftAssignment, ShiftSwap } from '@umbm/shared';
import type { AppContext } from '../context.js';
import { findPartitionRecordSync } from './notification-partition.helper.js';
import { parseTicketMessages } from './ticket-notification.service.js';

const ISO_DT_RE = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/;

function pickIso(...candidates: (string | undefined | null)[]): string {
  for (const c of candidates) {
    if (c && ISO_DT_RE.test(c) && !Number.isNaN(Date.parse(c))) return c;
  }
  return '';
}

/** Tra cứu thời điểm phát sinh sự kiện gốc cho thông báo đồng bộ tự động (xuyên phân vùng tháng). */
export function resolveNotificationEventTime(ctx: AppContext, n: Pick<NotificationRow, 'entity_type' | 'entity_id' | 'created_at'>): string {
  const et = n.entity_type || '', eid = n.entity_id || '';
  if (!et || et === 'MANUAL' || !eid) return n.created_at;

  if (et === 'ANNOUNCEMENTS') { const anc = ctx.db.announcements.get(eid); return pickIso(anc?.sent_at, anc?.updated_at, anc?.created_at, n.created_at) || n.created_at; }
  if (et === 'POLICIES') { const p = ctx.db.policies.get(eid); return pickIso(p?.updated_at, p?.created_at, n.created_at) || n.created_at; }
  if (et === 'USERS_PENDING') { const u = ctx.db.users.get(eid); return pickIso(u?.created_at, n.created_at) || n.created_at; }
  if (et === 'INTERVIEWS' || et === 'INTERVIEW_REMINDER' || et === 'INTERVIEW_NO_SHOW') {
    const iv = ctx.db.interviews.get(eid.split('_')[0] || eid);
    return pickIso(n.created_at, iv?.updated_at, iv?.created_at) || n.created_at;
  }
  if (et === 'PAYROLL_SUBMIT_ADMIN' || et === 'PAYROLL_ADMIN_APPROVED' || et === 'PAYROLL_RETURNED_FINANCE') {
    const p = ctx.db.payPeriods.get(eid);
    return pickIso(p?.updated_at, n.created_at) || n.created_at;
  }

  const rawId = eid.replace(
    /_(PUBLISHED|APPROVED|REJECTED|PENDING|STORE_CONFIRMED|PENDING_PEER|PEER_ACCEPTED|PEER_DECLINED|ESCALATED|RESOLVED|REPLACEMENT_FOUND|PAID|EXPIRED|CLAIMED|SUPPORT)$/,
    '',
  );

  if (et === 'SHIFT_DRAFT_ROLE' || et === 'SCHED_STORE' || et === 'SHIFT_REJECTED_USER') {
    const a = findPartitionRecordSync<ShiftAssignment>(ctx.db, 'SHIFT_ASSIGNMENTS', rawId);
    return pickIso(a?.created_at, n.created_at) || n.created_at;
  }
  if (et === 'SHIFT_PUB_USER') {
    const a = findPartitionRecordSync<ShiftAssignment>(ctx.db, 'SHIFT_ASSIGNMENTS', rawId);
    return pickIso(a?.published_at, a?.updated_at, a?.created_at, n.created_at) || n.created_at;
  }
  if (et === 'LEAVE_ROLE' || et === 'EMERGENCY_LEAVE_URGENT') {
    const l = findPartitionRecordSync<LeaveRequest>(ctx.db, 'LEAVE_REQUESTS', rawId);
    return pickIso(l?.submitted_at, l?.created_at, n.created_at) || n.created_at;
  }
  if (et === 'LEAVE_USER') {
    const l = findPartitionRecordSync<LeaveRequest>(ctx.db, 'LEAVE_REQUESTS', rawId);
    return pickIso(l?.decided_at, l?.updated_at, l?.created_at, n.created_at) || n.created_at;
  }
  if (et === 'SWAP_STORE' || et === 'DISPATCH_OPEN' || et === 'DISPATCH_CLAIMED_STORE' || et === 'SUPPORT_STORE') {
    const s = findPartitionRecordSync<ShiftSwap>(ctx.db, 'SHIFT_SWAPS', rawId);
    return pickIso(s?.decided_at, s?.peer_responded_at, s?.requested_at, s?.updated_at, s?.created_at, n.created_at) || n.created_at;
  }
  if (et === 'SWAP_USER') {
    const s = findPartitionRecordSync<ShiftSwap>(ctx.db, 'SHIFT_SWAPS', rawId);
    if (eid.endsWith('_PENDING_PEER')) return pickIso(s?.requested_at, s?.created_at, n.created_at) || n.created_at;
    if (eid.endsWith('_PEER_ACCEPTED') || eid.endsWith('_PEER_DECLINED')) return pickIso(s?.peer_responded_at, s?.updated_at, s?.created_at, n.created_at) || n.created_at;
    return pickIso(s?.decided_at, s?.updated_at, s?.created_at, n.created_at) || n.created_at;
  }
  if (et === 'ATT_ADJ_HR') {
    const adj = findPartitionRecordSync<AttendanceAdjustment>(ctx.db, 'ATTENDANCE_ADJUSTMENTS', rawId);
    return eid.endsWith('_STORE_CONFIRMED') ? (pickIso(adj?.store_confirmed_at, adj?.updated_at, n.created_at) || n.created_at) : (pickIso(adj?.created_at, n.created_at) || n.created_at);
  }
  if (et === 'ATT_ADJ_USER' && !eid.startsWith('BULK_')) {
    const adj = findPartitionRecordSync<AttendanceAdjustment>(ctx.db, 'ATTENDANCE_ADJUSTMENTS', rawId);
    return eid.endsWith('_STORE_CONFIRMED') ? (pickIso(adj?.store_confirmed_at, adj?.updated_at, n.created_at) || n.created_at) : (pickIso(adj?.decided_at, adj?.updated_at, adj?.created_at, n.created_at) || n.created_at);
  }
  if (et === 'PAYSLIP_USER' || et === 'PAYSLIP_CONFIRMED_FINANCE') {
    const ps = ctx.db.payslips.get(rawId);
    if (eid.endsWith('_PAID')) return pickIso(ctx.db.payPeriods.get(ps?.period_id || '')?.paid_at, ps?.updated_at, n.created_at) || n.created_at;
    if (et === 'PAYSLIP_CONFIRMED_FINANCE') return pickIso(ps?.employee_confirmed_at, ps?.updated_at, n.created_at) || n.created_at;
    return pickIso(ps?.published_at, ps?.created_at, n.created_at) || n.created_at;
  }
  if (et === 'PAYSLIP_REVISION_PENDING' || et === 'PAYSLIP_REVISION_DECIDED') {
    const rev = ctx.db.payslipRevisions.get(rawId);
    return pickIso(rev?.updated_at, rev?.created_at, n.created_at) || n.created_at;
  }
  if (et === 'TICKET_ASSIGNEE' || et === 'TICKET_REPLY_STAFF' || et === 'TICKET_USER') {
    const tck = ctx.db.supportTickets.get(eid.split('::')[0] || '');
    if (!tck) return n.created_at;
    const msgs = parseTicketMessages(tck.messages_json);
    if (et === 'TICKET_REPLY_STAFF') return pickIso(msgs[msgs.length - 1]?.created_at, tck.updated_at, n.created_at) || n.created_at;
    if (et === 'TICKET_USER') { const staffMsgs = msgs.filter((m) => m.sender_user_id !== tck.requester_user_id); return pickIso(staffMsgs[staffMsgs.length - 1]?.created_at, tck.resolved_at, tck.updated_at, n.created_at) || n.created_at; }
    return tck.version === 1 ? (pickIso(tck.created_at, n.created_at) || n.created_at) : (pickIso(n.created_at, tck.updated_at, tck.created_at) || n.created_at);
  }
  return n.created_at;
}

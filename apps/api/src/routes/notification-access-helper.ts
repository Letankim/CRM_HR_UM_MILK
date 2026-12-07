import type { AttendanceAdjustment, Employee, LeaveRequest, NotificationRow, Role, ShiftAssignment, ShiftSwap, User } from '@umbm/shared';
import type { AppContext } from '../context.js';
import { findPartitionRecordSync } from '../services/notification-partition.helper.js';
import { isNotificationCreatedByOrSelfAction } from '../services/notification-sync.service.js';
import { resolveEmployeeBranchId } from './account-employee-sync.js';
import { doesUserMatchAudience } from './job-positions-and-audiences.routes.js';

export const splitNotifCsv = (raw: string): string[] =>
  (raw || '').split(',').map((s) => s.trim()).filter(Boolean);

export function escapeNotifHtml(raw: string): string {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export interface NotifVisibilityLookup {
  empByKey: Map<string, Employee>;
  usersMap: Map<string, User>;
  ancsMap: Map<string, ReturnType<typeof Object> & { audience_scope?: string; audience_json: string }>;
  myEmp: Employee | null;
}

export function buildNotifVisibilityLookup(ctx: AppContext, user: Pick<User, 'id' | 'employee_id'>): NotifVisibilityLookup {
  const empByKey = new Map(
    ctx.db.employees.all().flatMap((e) => [[e.id, e] as const, [e.employee_code, e] as const, ...(e.user_id ? [[`u:${e.user_id}`, e] as const] : [])]),
  );
  const usersMap = new Map(ctx.db.users.all().map((u) => [u.id, u]));
  const ancsMap = new Map(ctx.db.announcements.all().map((a) => [a.id, a]));
  const myEmp = (user.employee_id ? empByKey.get(user.employee_id) : undefined) ?? empByKey.get(`u:${user.id}`) ?? null;
  return { empByKey, usersMap, ancsMap, myEmp };
}

export function isNotificationVisibleToUser(
  ctx: AppContext,
  n: NotificationRow,
  user: Pick<User, 'id' | 'role' | 'employee_id' | 'branch_scope'>,
  branchScope: 'ALL' | string[],
  lookup?: NotifVisibilityLookup,
): boolean {
  const { empByKey, usersMap, ancsMap, myEmp } = lookup ?? buildNotifVisibilityLookup(ctx, user);
  if (isNotificationCreatedByOrSelfAction(ctx, n, user.id, myEmp)) return false;
  if (n.entity_type === 'MANUAL' && n.created_by === user.id && !splitNotifCsv(n.recipient_user_id).includes(user.id)) return false;

  if (n.entity_type === 'ANNOUNCEMENTS' && n.entity_id) {
    const anc = ancsMap.get(n.entity_id);
    return anc ? doesUserMatchAudience(ctx, user, anc.audience_scope || 'ALL', anc.audience_json) : false;
  }

  const userIds = splitNotifCsv(n.recipient_user_id), roles = splitNotifCsv(n.recipient_role);
  if (userIds.includes('NONE')) return false;
  if (userIds.length > 0 && !userIds.includes('ALL')) return userIds.includes(user.id);

  const rawId = (n.entity_id || '').replace(/_(STORE_CONFIRMED|APPROVED|REJECTED|PENDING_PEER|PEER_ACCEPTED|ESCALATED|CLAIMED|SUPPORT)$/, '');
  let notifBranch = n.branch_id || 'ALL';
  let isBoOrHr = false;
  const checkEmp = (eid?: string, fb = '', creatorId = '') => {
    const emp = eid ? empByKey.get(eid) : undefined;
    const creatorRole = creatorId ? usersMap.get(creatorId)?.role : undefined;
    const empUserRole = emp?.user_id ? usersMap.get(emp.user_id)?.role : undefined;
    isBoOrHr = emp?.staff_group === 'BACKOFFICE' || ['ADMIN', 'HR', 'FINANCE', 'MKT', 'STORE'].includes(empUserRole || '') || ['ADMIN', 'HR', 'FINANCE', 'MKT'].includes(creatorRole || '');
    notifBranch = (emp?.branch_id || (eid ? resolveEmployeeBranchId(ctx, eid, fb || n.branch_id) : fb || n.branch_id)) || 'ALL';
  };
  if (n.entity_type === 'ATT_ADJ_HR') { const adj = findPartitionRecordSync<AttendanceAdjustment>(ctx.db, 'ATTENDANCE_ADJUSTMENTS', rawId); checkEmp(adj?.employee_id, adj?.branch_id, adj?.created_by); }
  else if (n.entity_type === 'LEAVE_ROLE' || n.entity_type === 'EMERGENCY_LEAVE_URGENT') { const l = findPartitionRecordSync<LeaveRequest>(ctx.db, 'LEAVE_REQUESTS', rawId); checkEmp(l?.employee_id, l?.branch_id, l?.created_by); }
  else if (n.entity_type === 'SHIFT_DRAFT_ROLE') { const a = findPartitionRecordSync<ShiftAssignment>(ctx.db, 'SHIFT_ASSIGNMENTS', rawId); checkEmp(a?.employee_id, a?.branch_id, a?.created_by); }
  else if (n.entity_type === 'SWAP_STORE' || n.entity_type === 'DISPATCH_CLAIMED_STORE' || n.entity_type === 'DISPATCH_OPEN') {
    const s = findPartitionRecordSync<ShiftSwap>(ctx.db, 'SHIFT_SWAPS', rawId);
    if (n.entity_type === 'DISPATCH_OPEN' && s?.requester_id && myEmp && (s.requester_id === myEmp.id || s.requester_id === myEmp.employee_code)) return false;
    checkEmp(s?.requester_id, s?.branch_id, s?.created_by);
    if (n.entity_type === 'DISPATCH_OPEN' && s?.branch_id) notifBranch = s.branch_id;
    if (n.entity_type === 'DISPATCH_OPEN' && myEmp?.staff_group === 'BACKOFFICE') return false;
  }
  else if (n.entity_type === 'SUPPORT_STORE') { const s = findPartitionRecordSync<ShiftSwap>(ctx.db, 'SHIFT_SWAPS', rawId); notifBranch = s?.target_branch_id || n.branch_id || 'ALL'; }

  const isGlobalBackofficeRole = ['ADMIN', 'HR', 'FINANCE', 'MKT'].includes(user.role);
  const isWorkflowRoleNotif = ['ATT_ADJ_HR', 'LEAVE_ROLE', 'EMERGENCY_LEAVE_URGENT', 'SHIFT_DRAFT_ROLE', 'SWAP_STORE', 'EMG_STORE', 'DISPATCH_CLAIMED_STORE', 'SUPPORT_STORE', 'DISPATCH_OPEN'].includes(n.entity_type);
  if (user.role === 'STORE' && ((n.entity_type === 'ATT_ADJ_HR' && n.entity_id.endsWith('_STORE_CONFIRMED')) || (n.entity_type === 'EMG_STORE' && n.entity_id.endsWith('_ESCALATED')) || (isWorkflowRoleNotif && isBoOrHr))) return false;
  const inBranch = isGlobalBackofficeRole || (branchScope === 'ALL' && !isWorkflowRoleNotif) || (!isWorkflowRoleNotif && (!notifBranch || notifBranch === 'ALL')) || (Array.isArray(branchScope) && Boolean(notifBranch && notifBranch !== 'ALL') && branchScope.includes(notifBranch));
  if (!inBranch) return false;
  return (roles.length > 0 && !roles.includes('ALL'))
    ? roles.includes(user.role as Role)
    : (userIds.includes('ALL') || roles.includes('ALL') || (userIds.length === 0 && roles.length === 0));
}

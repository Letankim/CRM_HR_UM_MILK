import { mondayOfWeek, PARTITION_MONTH_REGEX, REQUEST_STATUS_LABELS, type LeaveRequest } from '@umbm/shared';
import type { AppContext } from '../context.js';
import { readPartitionRegistry } from '../services/data-partition-helpers.js';
import { listMonthKeysInRange } from '../services/historical-shifts-loader.js';
import { evaluateLeaveRequestConflict } from '../services/leave-conflict-detector.js';
import { extractMonthKeyFromDate, getPartitionStore, resolveTargetMonthForRecord } from '../services/partition-write-router.js';
import { resolveEmployeeBranchId, resolveShiftTimeDetails } from './account-employee-sync.js';

export async function loadLeavesAcrossPartitionsForRange(
  ctx: AppContext,
  fromDate?: string,
  toDate?: string,
): Promise<LeaveRequest[]> {
  const registry = readPartitionRegistry(ctx.db);
  if ((!fromDate && !toDate) || (registry.length === 0 && !ctx.db.partitionMonth)) {
    return ctx.db.leaveRequests.all();
  }
  const lo = fromDate || toDate!;
  const hi = toDate || fromDate!;
  const regMap = new Map(registry.map((r) => [r.monthKey, r]));
  const rangeKeys = lo <= hi ? listMonthKeysInRange(lo, hi) : [];
  const candidateMonths = new Set<string>([
    ctx.db.partitionMonth,
    resolveTargetMonthForRecord(ctx.db, 'LEAVE_REQUESTS', { leave_date: lo }, lo),
    resolveTargetMonthForRecord(ctx.db, 'LEAVE_REQUESTS', { leave_date: hi }, hi),
  ]);
  let hasUncovered = false;
  for (const mk of rangeKeys) {
    if (!PARTITION_MONTH_REGEX.test(mk)) continue;
    if (regMap.has(mk)) candidateMonths.add(mk);
    else hasUncovered = true;
  }
  if (hasUncovered) candidateMonths.add('');
  const ordered = [ctx.db.partitionMonth, ...Array.from(candidateMonths).filter((m) => m !== ctx.db.partitionMonth)];
  const stores = await Promise.all(ordered.map(async (mk) => ({
    mk,
    store: await getPartitionStore<LeaveRequest>(ctx.db, 'LEAVE_REQUESTS', mk),
  })));
  const seen = new Map<string, LeaveRequest>();
  for (const { mk, store } of stores) {
    for (const r of store.all()) {
      if (mk === '' && ctx.db.partitionMonth !== '' && regMap.has(extractMonthKeyFromDate(r.leave_date))) continue;
      if (!seen.has(r.id)) seen.set(r.id, r);
    }
  }
  return Array.from(seen.values());
}

export function mapFilteredLeaveRequests(
  ctx: AppContext,
  rows: LeaveRequest[],
  opts: {
    lite: boolean;
    computeLeaveStaffing: (
      branchId: string,
      leaveDate: string,
      shiftCode: string,
      empId: string,
    ) => { staffing_after_leave: number; min_staff_required: number };
  },
) {
  return rows.map((r) => {
    const emp = ctx.db.employees.get(r.employee_id) ?? ctx.db.employees.find((e) => e.employee_code === r.employee_id);
    const branch = (emp ? ctx.db.branches.get(emp.branch_id) : undefined) ?? ctx.db.branches.get(r.branch_id);
    const bId = branch?.id ?? resolveEmployeeBranchId(ctx, r.employee_id, r.branch_id);
    const base = {
      ...r,
      branch_id: bId,
      employeeId: emp?.id ?? r.employee_id,
      employeeCode: emp?.employee_code ?? r.employee_id,
      employeeName: emp?.full_name ?? 'Nhân sự',
      branchName: branch?.name ?? 'Chi nhánh',
      statusLabel: REQUEST_STATUS_LABELS[r.status],
      weekStart: mondayOfWeek(r.leave_date),
    };
    if (opts.lite) return base;
    const offConflict = evaluateLeaveRequestConflict(ctx, r);
    const isActive = r.status !== 'REJECTED' && r.status !== 'CANCELLED';
    const staffing = isActive
      ? { staffing_after_leave: offConflict.remainingGroupStaff, min_staff_required: offConflict.minStaffRequired }
      : opts.computeLeaveStaffing(bId, r.leave_date, r.shift_code, emp?.id ?? r.employee_id);
    return {
      ...base,
      ...resolveShiftTimeDetails(ctx, r.shift_code, r.assignment_id, bId, r.employee_id, r.leave_date),
      ...staffing,
      offConflict,
    };
  });
}

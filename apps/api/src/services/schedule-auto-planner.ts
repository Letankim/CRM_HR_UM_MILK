import { DEFAULT_SHIFT_LABELS, weekDates, type Employee, type LeaveRequest, type ShiftAssignment, type ShiftTemplate } from '@umbm/shared';
import type { AppContext } from '../context.js';
import { dayjs } from '../lib/time.js';
import { findBranchShiftTemplate, resolveEmployeeBranchId } from '../routes/account-employee-sync.js';
import { isOfficialSwapEligibleEmployee } from '../routes/employee-mapper.js';
import { listMonthKeysInRange } from './historical-shifts-loader.js';
import { getOperationSettings } from './operations-settings.service.js';
import { getCachedPartitionStore, resolveTargetMonthForRecord } from './partition-write-router.js';
import { buildShiftGroupFairnessMap, compareFairShiftCandidates } from './schedule-fairness.js';
import { employeeShiftsOnDate, isCountedWorkShift, isProbationShift, matchEmp, resolveProbationCycle } from './schedule-rules.js';
import { findEmployeeShiftConflictOnDate, resolveApplicableStaffingRule, toMinuteSpan } from './schedule-staffing-helper.js';
import { listBranchStoreShiftTemplates } from './staffing-one-per-shift.service.js';

export interface PlannedShift {
  employeeId: string; employeeCode: string; employeeName: string; stage: Employee['stage']; branchId: string; branchName?: string;
  workDate: string; shiftCode: string; shiftLabel: string; startAt: string; endAt: string; hours: number; templateId: string; isCoverShift?: boolean;
}
export interface PlanIssue {
  kind: 'NO_TEMPLATE' | 'CAPACITY_FULL' | 'CONFLICT' | 'MAX_PER_DAY' | 'UNDERSTAFFED' | 'OFF_QUOTA' | 'NOT_ENOUGH_SHIFTS';
  employeeId: string; employeeName: string; workDate: string; shiftCode: string; message: string;
}
export interface PlanResult { planned: PlannedShift[]; issues: PlanIssue[]; offRequests: LeaveRequest[] }
export const MONTHLY_WORK_DAYS_TARGET = { min: 10, max: 12 } as const;

const OFF_ACTIVE = new Set(['PENDING', 'DRAFT', 'APPROVED']);
const vi = (d: string) => dayjs(d).format('DD/MM/YYYY');

export function getShiftStoreForDate(ctx: AppContext, workDate: string, preferActivePartition = false) {
  if (preferActivePartition) return ctx.db.shiftAssignments;
  const mk = resolveTargetMonthForRecord(ctx.db, 'SHIFT_ASSIGNMENTS', { work_date: workDate }, workDate);
  return getCachedPartitionStore<ShiftAssignment>(ctx.db, 'SHIFT_ASSIGNMENTS', mk) ?? ctx.db.shiftAssignments;
}

export function collectLeavesInRangeAcrossPartitions(ctx: AppContext, dates: string[]): LeaveRequest[] {
  const sorted = [...dates].filter(Boolean).sort();
  const rangeKeys = sorted.length >= 2 ? listMonthKeysInRange(sorted[0]!, sorted[sorted.length - 1]!) : [];
  const mks = Array.from(new Set([
    ctx.db.partitionMonth, ...rangeKeys,
    ...dates.map((d) => resolveTargetMonthForRecord(ctx.db, 'LEAVE_REQUESTS', { leave_date: d }, d)),
  ]));
  const map = new Map<string, LeaveRequest>();
  for (const mk of mks) {
    const store = getCachedPartitionStore<LeaveRequest>(ctx.db, 'LEAVE_REQUESTS', mk) ?? (mk === ctx.db.partitionMonth ? ctx.db.leaveRequests : undefined);
    if (!store) continue;
    for (const l of store.all()) if (!map.has(l.id)) map.set(l.id, l);
  }
  return Array.from(map.values());
}

/** Bộ đếm sức chứa ca theo chi nhánh / ngày / khung ca (chỉ tính Nhân viên chính thức: 1 ca = đúng 1 người chính thức, ca thử việc không tính vào định biên). */
function createCapacityTracker(ctx: AppContext, ignoredAssignmentIds: Set<string> = new Set(), preferActivePartition = false) {
  const planned = new Map<string, number>(), key = (b: string, d: string, s: string) => `${b}|${d}|${s}`;
  const existing = (b: string, d: string, s: string) => getShiftStoreForDate(ctx, d, preferActivePartition).filter((a) =>
    !ignoredAssignmentIds.has(a.id) && a.work_date === d && a.shift_code === s && a.status !== 'DRAFT' && !isProbationShift(ctx, a) && isCountedWorkShift(a) && resolveEmployeeBranchId(ctx, a.employee_id, a.branch_id) === b).length;
  return {
    count: (b: string, d: string, s: string) => existing(b, d, s) + (planned.get(key(b, d, s)) ?? 0),
    capacity: (b: string, s: string) => resolveApplicableStaffingRule(ctx, b, s)?.max_staff ?? 1,
    minStaff: (b: string, s: string) => resolveApplicableStaffingRule(ctx, b, s)?.min_staff ?? 1,
    add: (b: string, d: string, s: string) => planned.set(key(b, d, s), (planned.get(key(b, d, s)) ?? 0) + 1),
  };
}

function collectOffBlockedAssignmentIds(ctx: AppContext, fromDate: string, toDate: string, preferActivePartition = false): Set<string> {
  const activeLeaves = collectLeavesInRangeAcrossPartitions(ctx, [fromDate, toDate]).filter((l) => OFF_ACTIVE.has(l.status) && l.leave_date >= fromDate && l.leave_date <= toDate);
  const blocked = new Set<string>();
  for (const l of activeLeaves) {
    const emp = ctx.db.employees.get(l.employee_id) ?? ctx.db.employees.find((e) => e.employee_code === l.employee_id);
    for (const a of getShiftStoreForDate(ctx, l.leave_date, preferActivePartition).all()) {
      if (a.work_date === l.leave_date && isCountedWorkShift(a) && (a.employee_id === l.employee_id || (emp && matchEmp(emp)(a.employee_id)))) blocked.add(a.id);
    }
  }
  return blocked;
}

/**
 * Lập kế hoạch tuần cho Nhân viên chính thức theo quy tắc 1 ca = đúng 1 người & xoay vòng công bằng trong nội bộ từng nhóm ca mặc định.
 */
export function planOfficialWeek(ctx: AppContext, params: { weekStart: string; branchId?: string; historicalShifts?: ShiftAssignment[]; preferActivePartition?: boolean }): PlanResult {
  const preferActive = Boolean(params.preferActivePartition);
  const settings = getOperationSettings(ctx.db), dates = weekDates(params.weekStart), ignoredIds = collectOffBlockedAssignmentIds(ctx, dates[0]!, dates[6]!, preferActive);
  const tracker = createCapacityTracker(ctx, ignoredIds, preferActive);
  const branches = ctx.db.branches.filter((b) => b.status === 'ACTIVE' && (!params.branchId || params.branchId === 'ALL' || b.id === params.branchId || b.code === params.branchId)).sort((a, b) => a.code.localeCompare(b.code));
  const branchSet = new Set(branches.map((b) => b.id));
  const emps = ctx.db.employees.filter((e) => isOfficialSwapEligibleEmployee(ctx, e) && branchSet.has(e.branch_id)).sort((a, b) => a.employee_code.localeCompare(b.employee_code));
  const offRequests = collectLeavesInRangeAcrossPartitions(ctx, dates).filter((l) => OFF_ACTIVE.has(l.status) && l.leave_date >= dates[0]! && l.leave_date <= dates[6]! && emps.some((e) => matchEmp(e)(l.employee_id)));

  const monthPrefix = params.weekStart.slice(0, 7);
  const monthPool = (params.historicalShifts ?? getShiftStoreForDate(ctx, params.weekStart, preferActive).all()).filter((a) => !ignoredIds.has(a.id) && a.work_date.startsWith(monthPrefix) && a.status !== 'DRAFT' && isCountedWorkShift(a));
  const weeklyCount = new Map<string, number>(), monthlyCount = new Map<string, number>();
  const dailySpans = new Map<string, [number, number][]>(), dailyCodes = new Map<string, Set<string>>();
  for (const emp of emps) {
    let wCount = 0;
    const isE = matchEmp(emp);
    for (const d of dates) {
      const ek = `${emp.id}|${d}`, approvedRows = getShiftStoreForDate(ctx, d, preferActive).filter((a) => !ignoredIds.has(a.id) && a.work_date === d && isE(a.employee_id) && isCountedWorkShift(a) && a.status !== 'DRAFT');
      wCount += approvedRows.length;
      dailySpans.set(ek, approvedRows.map((a) => toMinuteSpan(a.start_at, a.end_at)));
      dailyCodes.set(ek, new Set(approvedRows.map((a) => a.shift_code.toUpperCase())));
    }
    weeklyCount.set(emp.id, wCount);
    monthlyCount.set(emp.id, monthPool.filter((a) => isE(a.employee_id)).length);
  }

  const isOffOnDate = (emp: Employee, d: string) => offRequests.some((l) => matchEmp(emp)(l.employee_id) && l.leave_date === d);
  const canTakeShift = (emp: Employee, d: string, tpl: ShiftTemplate) => {
    if (isOffOnDate(emp, d)) return false;
    const ek = `${emp.id}|${d}`, spans = dailySpans.get(ek) ?? [], codes = dailyCodes.get(ek) ?? new Set<string>();
    if (codes.has(tpl.code.toUpperCase()) || spans.length >= settings.maxShiftsPerDay) return false;
    const [ns, ne] = toMinuteSpan(tpl.start_time, tpl.end_time);
    return !spans.some(([s, e]) => ns < e && ne > s);
  };

  const planned: PlannedShift[] = [], issues: PlanIssue[] = [];
  const assign = (emp: Employee, branchName: string, d: string, tpl: ShiftTemplate, isCoverShift: boolean) => {
    const ek = `${emp.id}|${d}`, set = dailyCodes.get(ek) ?? new Set<string>();
    planned.push({ employeeId: emp.id, employeeCode: emp.employee_code, employeeName: emp.full_name, stage: emp.stage, branchId: emp.branch_id, branchName, workDate: d, shiftCode: tpl.code, shiftLabel: tpl.name, startAt: tpl.start_time, endAt: tpl.end_time, hours: tpl.standard_hours || 5, templateId: tpl.id, isCoverShift });
    tracker.add(emp.branch_id, d, tpl.code);
    dailySpans.set(ek, [...(dailySpans.get(ek) ?? []), toMinuteSpan(tpl.start_time, tpl.end_time)]);
    set.add(tpl.code.toUpperCase()); dailyCodes.set(ek, set);
    weeklyCount.set(emp.id, (weeklyCount.get(emp.id) ?? 0) + 1); monthlyCount.set(emp.id, (monthlyCount.get(emp.id) ?? 0) + 1);
  };
  const rankCandidates = (a: Employee, b: Employee, fairnessMap: ReturnType<typeof buildShiftGroupFairnessMap>) => {
    const ma = monthlyCount.get(a.id) ?? 0, mb = monthlyCount.get(b.id) ?? 0;
    if ((ma >= MONTHLY_WORK_DAYS_TARGET.max) !== (mb >= MONTHLY_WORK_DAYS_TARGET.max)) return ma - mb;
    if ((ma >= MONTHLY_WORK_DAYS_TARGET.min) !== (mb >= MONTHLY_WORK_DAYS_TARGET.min)) return ma - mb;
    if (Math.abs(ma - mb) >= 2) return ma - mb;
    const wa = weeklyCount.get(a.id) ?? 0, wb = weeklyCount.get(b.id) ?? 0;
    if (wa !== wb) return wa - wb;
    if (ma !== mb) return ma - mb;
    return compareFairShiftCandidates(a, b, weeklyCount, fairnessMap);
  };

  for (const branch of branches) {
    const branchEmps = emps.filter((e) => e.branch_id === branch.id), storeShifts = listBranchStoreShiftTemplates(ctx, branch.id);
    if (storeShifts.length === 0) {
      for (const emp of branchEmps) {
        const sc = emp.default_shift_code || 'CA_SANG';
        issues.push({ kind: 'NO_TEMPLATE', employeeId: emp.id, employeeName: `${emp.full_name} (${emp.employee_code})`, workDate: dates[0]!, shiftCode: sc, message: `Chi nhánh ${branch.name} chưa cấu hình khung ca hoạt động (${DEFAULT_SHIFT_LABELS[sc as keyof typeof DEFAULT_SHIFT_LABELS] ?? sc}).` });
      }
      continue;
    }
    if (branchEmps.length === 0 && !ctx.db.staffingRules.find((r) => r.branch_id === branch.id || r.branch_id === branch.code)) continue;

    for (const tpl of storeShifts) {
      const groupEmps = branchEmps.filter((e) => (e.default_shift_code || 'CA_SANG').toUpperCase() === tpl.code.toUpperCase());
      const fairnessMap = buildShiftGroupFairnessMap(ctx, groupEmps, params.weekStart, params.historicalShifts);
      for (const workDate of dates) {
        while (tracker.count(branch.id, workDate, tpl.code) < tracker.capacity(branch.id, tpl.code)) {
          const cands = groupEmps.filter((e) => (dailySpans.get(`${e.id}|${workDate}`)?.length ?? 0) === 0 && canTakeShift(e, workDate, tpl)).sort((a, b) => rankCandidates(a, b, fairnessMap));
          if (cands.length === 0) break;
          const picked = cands[0]!;
          const isCoveringOffPeer = groupEmps.some((peer) => peer.id !== picked.id && isOffOnDate(peer, workDate) && rankCandidates(peer, picked, fairnessMap) < 0);
          assign(picked, branch.name, workDate, tpl, isCoveringOffPeer);
        }
        const cur = tracker.count(branch.id, workDate, tpl.code), min = tracker.minStaff(branch.id, tpl.code), cap = tracker.capacity(branch.id, tpl.code);
        if (cur < min) {
          const reason = groupEmps.length === 0 ? `chưa có nhân sự chính thức nào đăng ký ca mặc định ${tpl.name}` : `nhân sự thuộc nhóm mặc định ${tpl.name} đều nghỉ OFF hoặc đã kín lịch`;
          issues.push({ kind: 'UNDERSTAFFED', employeeId: '', employeeName: '', workDate, shiftCode: tpl.code, message: `${branch.name} · ${tpl.name} ngày ${vi(workDate)} chưa đủ người trực (${cur}/${min} nhân sự) do ${reason}.` });
        } else if (cur > cap) {
          issues.push({ kind: 'CAPACITY_FULL', employeeId: '', employeeName: '', workDate, shiftCode: tpl.code, message: `${branch.name} · ${tpl.name} ngày ${vi(workDate)} đang vượt định biên (${cur}/${cap} nhân sự — quy định mỗi ca chỉ có ${cap} người).` });
        }
      }
    }
  }
  return { planned, issues, offRequests };
}

/**
 * Lập kế hoạch chu kỳ thử việc 12 ngày: trừ tối đa 5 ngày OFF, xếp đúng ca mặc định vào các ngày còn lại để đủ 7 ca bắt buộc.
 */
export function planProbationCycle(ctx: AppContext, emp: Employee, todayStr: string, historicalShifts?: ShiftAssignment[]): PlanResult & { cycle: ReturnType<typeof resolveProbationCycle>; existingCount: number } {
  const settings = getOperationSettings(ctx.db), cycle = resolveProbationCycle(emp, todayStr);
  const ignoredIds = collectOffBlockedAssignmentIds(ctx, cycle.start, cycle.end), isEmp = matchEmp(emp);
  const offRequests = collectLeavesInRangeAcrossPartitions(ctx, cycle.dates).filter((l) => isEmp(l.employee_id) && OFF_ACTIVE.has(l.status) && cycle.dates.includes(l.leave_date));
  const issues: PlanIssue[] = [], dayIssues: PlanIssue[] = [], planned: PlannedShift[] = [];
  const empName = `${emp.full_name} (${emp.employee_code})`;
  if (offRequests.length > cycle.offLimit) {
    issues.push({ kind: 'OFF_QUOTA', employeeId: emp.id, employeeName: empName, workDate: cycle.start, shiftCode: '', message: `${empName} đăng ký ${offRequests.length} ngày OFF, vượt định mức ${cycle.offLimit} ngày / chu kỳ thử việc.` });
  }
  const shiftsOnDate = (d: string) => historicalShifts
    ? historicalShifts.filter((a) => !ignoredIds.has(a.id) && a.work_date === d && isEmp(a.employee_id) && isCountedWorkShift(a))
    : employeeShiftsOnDate(ctx, emp, d, [...ignoredIds]);
  const existingCount = cycle.dates.reduce((sum, d) => sum + shiftsOnDate(d).length, 0);
  let total = existingCount;
  const defCode = (emp.default_shift_code || 'CA_SANG').toUpperCase(), defTpl = findBranchShiftTemplate(ctx, defCode, emp.branch_id);
  const candidateTpls = defTpl ? [defTpl] : [], branchName = ctx.db.branches.get(emp.branch_id)?.name ?? emp.branch_id;

  for (const workDate of cycle.dates) {
    if (total >= cycle.workRequired) break;
    if (workDate < todayStr || offRequests.some((l) => l.leave_date === workDate)) continue;
    const todayShifts = shiftsOnDate(workDate);
    if (todayShifts.length > 0 || todayShifts.length >= settings.maxShiftsPerDay) continue;
    if (candidateTpls.length === 0) {
      dayIssues.push({ kind: 'NO_TEMPLATE', employeeId: emp.id, employeeName: empName, workDate, shiftCode: defCode, message: `Chi nhánh ${branchName} chưa cấu hình khung ca mặc định cho ${empName}.` });
      continue;
    }
    let picked: ShiftTemplate | null = null;
    for (const tpl of candidateTpls) {
      if (!findEmployeeShiftConflictOnDate(ctx, { emp, workDate, shiftCode: tpl.code, startAt: tpl.start_time, endAt: tpl.end_time })) { picked = tpl; break; }
    }
    if (picked) {
      planned.push({ employeeId: emp.id, employeeCode: emp.employee_code, employeeName: emp.full_name, stage: emp.stage, branchId: emp.branch_id, branchName, workDate, shiftCode: picked.code, shiftLabel: picked.name, startAt: picked.start_time, endAt: picked.end_time, hours: picked.standard_hours || 5, templateId: picked.id, isCoverShift: false });
      total++;
    } else {
      dayIssues.push({ kind: 'CONFLICT', employeeId: emp.id, employeeName: empName, workDate, shiftCode: defCode, message: `Khung ca mặc định ngày ${vi(workDate)} tại ${branchName} bị trùng giờ với ca đã có của ${empName}.` });
    }
  }
  if (total < cycle.workRequired) {
    issues.push(...dayIssues, { kind: 'NOT_ENOUGH_SHIFTS', employeeId: emp.id, employeeName: empName, workDate: cycle.end, shiftCode: emp.default_shift_code, message: `Chỉ xếp được ${total}/${cycle.workRequired} ca bắt buộc cho ${empName} trong chu kỳ ${vi(cycle.start)} – ${vi(cycle.end)}.` });
  }
  return { planned, issues, offRequests, cycle, existingCount };
}

import { DEFAULT_SHIFT_LABELS, EMPLOYEE_STAGE_LABELS, REQUEST_STATUS_LABELS, STATUS_VISUAL_MAP, type DefaultShiftCode, type EmployeeStage, type LeaveRequest, type ShiftAssignment } from '@umbm/shared';
import type { AppContext } from '../context.js';
import { nowIso } from '../lib/time.js';
import { readPartitionRegistry } from '../services/data-partition-helpers.js';
import { evaluateLeaveRequestConflict } from '../services/leave-conflict-detector.js';
import { getPartitionStore, insertPartitionAwareRecord, resolveTargetMonthForRecord, updatePartitionAwareRecord } from '../services/partition-write-router.js';
import { getShiftStoreForDate, type PlannedShift, type PlanResult } from '../services/schedule-auto-planner.js';
import { isCountedWorkShift, matchEmp } from '../services/schedule-rules.js';
import { clearShiftAttendanceOnWorkflowOverride } from '../services/shift-absent-scanner.js';
import { findBranchShiftTemplate, resolveEmployeeBranchId } from './account-employee-sync.js';

export const OFF_ACTIVE_STATUSES = new Set(['PENDING', 'DRAFT', 'APPROVED']);

export function mapPlannerOff(ctx: AppContext, l: LeaveRequest) {
  const emp = ctx.db.employees.get(l.employee_id) ?? ctx.db.employees.find((e) => e.employee_code === l.employee_id);
  const bId = emp?.branch_id ?? l.branch_id, br = ctx.db.branches.get(bId), offConflict = evaluateLeaveRequestConflict(ctx, l);
  return { id: l.id, version: l.version, requestCode: l.request_code, leaveDate: l.leave_date, status: l.status, statusLabel: REQUEST_STATUS_LABELS[l.status], reason: l.reason, employeeId: emp?.id ?? l.employee_id, employeeCode: emp?.employee_code ?? l.employee_id, employeeName: emp?.full_name ?? 'Nhân sự', stage: emp?.stage ?? l.employee_stage, branchId: bId, branchCode: br?.code ?? '', branchName: br?.name ?? 'Chi nhánh', shiftCode: offConflict.shiftCode, shiftLabel: offConflict.shiftLabel, offConflict };
}

export function mapPlannerExistingShift(ctx: AppContext, a: ShiftAssignment) {
  const emp = ctx.db.employees.get(a.employee_id) ?? ctx.db.employees.find((e) => e.employee_code === a.employee_id);
  const bId = resolveEmployeeBranchId(ctx, a.employee_id, a.branch_id), br = ctx.db.branches.get(bId);
  const tpl = (a.shift_template_id ? ctx.db.shiftTemplates.get(a.shift_template_id) : undefined) ?? findBranchShiftTemplate(ctx, a.shift_code, bId);
  const stage = (emp?.stage ?? a.employee_stage) as EmployeeStage;
  return { id: a.id, employeeId: emp?.id ?? a.employee_id, employeeCode: emp?.employee_code ?? a.employee_id, employeeName: emp?.full_name ?? 'Nhân sự', stage, stageLabel: EMPLOYEE_STAGE_LABELS[stage] ?? 'Nhân sự', branchId: bId, branchCode: br?.code ?? '', branchName: br?.name ?? 'Chi nhánh', workDate: a.work_date, shiftCode: a.shift_code, shiftLabel: tpl?.name ?? DEFAULT_SHIFT_LABELS[a.shift_code as DefaultShiftCode] ?? a.shift_code, startAt: a.start_at || tpl?.start_time || '07:00', endAt: a.end_at || tpl?.end_time || '12:00', hours: a.scheduled_hours || tpl?.standard_hours || 5, status: a.status, statusLabel: STATUS_VISUAL_MAP[a.status]?.label ?? a.status, source: a.source, note: a.note ?? '' };
}

export const enrichPlannedShifts = (ctx: AppContext, list: PlannedShift[]) =>
  list.map((p) => ({ ...p, branchCode: ctx.db.branches.get(p.branchId)?.code ?? '', branchName: p.branchName ?? ctx.db.branches.get(p.branchId)?.name ?? 'Chi nhánh', stageLabel: EMPLOYEE_STAGE_LABELS[p.stage] ?? 'Nhân sự' }));

export async function preloadRangeStores(ctx: AppContext, start: string, end: string, actorId = 'system') {
  if (ctx.db.partitionMonth === '' && readPartitionRegistry(ctx.db).length === 0) return;
  const mks = Array.from(new Set([ctx.db.partitionMonth, resolveTargetMonthForRecord(ctx.db, 'SHIFT_ASSIGNMENTS', { work_date: start }, start), resolveTargetMonthForRecord(ctx.db, 'SHIFT_ASSIGNMENTS', { work_date: end }, end)]));
  await Promise.all(mks.flatMap((mk) => [getPartitionStore(ctx.db, 'SHIFT_ASSIGNMENTS', mk, actorId), getPartitionStore(ctx.db, 'LEAVE_REQUESTS', mk, actorId)]));
}

export async function applyPlannerPlan(ctx: AppContext, plan: PlanResult, lock: { code: string; branchId: string; weekStart: string; weekEnd: string; kind: 'WEEKLY' | 'PROBATION_12_DAYS'; note: string }, actorId: string) {
  const now = nowIso(), pendingOffs = plan.offRequests.filter((l) => l.status === 'PENDING' || l.status === 'DRAFT'), totalApprovedOffs = plan.offRequests.filter((l) => OFF_ACTIVE_STATUSES.has(l.status)).length;
  const keepOnActive = lock.kind === 'WEEKLY' && ctx.db.partitionMonth === '';
  await preloadRangeStores(ctx, lock.weekStart, lock.weekEnd, actorId);
  if (pendingOffs.length > 0) {
    const offDecisionNote = lock.note ? `Đã duyệt khi HR chốt lịch: ${lock.note}` : 'Đã duyệt khi HR chốt lịch & tự động sắp ca';
    for (const l of pendingOffs) await updatePartitionAwareRecord<LeaveRequest>(ctx.db, 'LEAVE_REQUESTS', l.id, l.version, { status: 'APPROVED', decided_by: actorId, decided_at: now, decision_reason: offDecisionNote }, l.leave_date, actorId);
  }
  for (const off of plan.offRequests) {
    const emp = ctx.db.employees.get(off.employee_id) ?? ctx.db.employees.find((e) => e.employee_code === off.employee_id), shStore = getShiftStoreForDate(ctx, off.leave_date, keepOnActive);
    for (const s of shStore.filter((a) => a.work_date === off.leave_date && isCountedWorkShift(a) && (a.employee_id === off.employee_id || Boolean(emp && matchEmp(emp)(a.employee_id))))) {
      await shStore.softDelete(s.id, s.version, actorId); await clearShiftAttendanceOnWorkflowOverride(ctx.db, s, actorId, 'Đã duyệt đơn nghỉ OFF khi HR chốt lịch');
    }
  }
  for (const p of plan.planned) {
    const shStore = getShiftStoreForDate(ctx, p.workDate, keepOnActive);
    for (const d of shStore.filter((a) => a.status === 'DRAFT' && a.work_date === p.workDate && a.shift_code === p.shiftCode && resolveEmployeeBranchId(ctx, a.employee_id, a.branch_id) === p.branchId)) await shStore.softDelete(d.id, d.version, actorId);
  }
  const writeShift = (p: PlannedShift) => {
    const payload = {
      schedule_week_id: lock.code, employee_id: p.employeeId, branch_id: p.branchId, work_date: p.workDate, shift_template_id: p.templateId, start_at: p.startAt, end_at: p.endAt, status: 'PUBLISHED' as const, source: 'AUTO_PLAN' as const, employee_stage: p.stage, day_type: 'WORK' as const, shift_code: p.shiftCode,
      scheduled_hours: p.hours, swapped_from_employee_id: '', replacement_for_employee_id: '', published_at: now, note: p.isCoverShift ? 'Tự động điều phối bù ca OFF để đủ 1 người/ca khi HR chốt lịch' : 'Tự động sắp ca theo ca mặc định (1 người/ca) khi HR chốt lịch', linked_assignment_id: '',
    };
    return keepOnActive ? ctx.db.shiftAssignments.insert(payload, actorId) : insertPartitionAwareRecord<ShiftAssignment>(ctx.db, 'SHIFT_ASSIGNMENTS', payload, p.workDate, actorId);
  };
  const created = await Promise.all(plan.planned.map(writeShift));
  const existing = ctx.db.scheduleWeeks.find((w) => w.code === lock.code);
  const record = { branch_id: lock.branchId, week_start: lock.weekStart, week_end: lock.weekEnd, status: 'PUBLISHED' as const, published_by: actorId, published_at: now, code: lock.code, schedule_kind: lock.kind, store_confirmed_by: '', store_confirmed_at: '', locked_at: now, note: lock.note || `Đã xếp ${created.length} ca · Duyệt ${totalApprovedOffs} đơn OFF · ${plan.issues.length} cảnh báo` };
  if (existing) await ctx.db.scheduleWeeks.update(existing.id, existing.version, record, actorId);
  else await ctx.db.scheduleWeeks.insert(record, actorId);
  return { createdCount: created.length, approvedOffCount: totalApprovedOffs, createdIds: created.map((c) => c.id) };
}

import type { FastifyRequest } from 'fastify';
import { DEFAULT_SHIFT_LABELS, EMPLOYEE_STAGE_LABELS, PARTITION_MONTH_REGEX, SHIFT_ASSIGNMENT_STATUS_LABELS, type AttendanceEvent, type LeaveRequest, type ShiftAssignment } from '@umbm/shared';
import type { AppContext } from '../context.js';
import { Errors } from '../lib/errors.js';
import { nowIso } from '../lib/time.js';
import { assertBranchAccess, auditContext } from '../plugins/auth-context.js';
import { SocketEvents } from '../realtime/realtime.js';
import { queueScheduleShiftEmail } from '../services/action-email-dispatcher.js';
import { runBackgroundSideEffect } from '../services/background-write.js';
import { readPartitionRegistry } from '../services/data-partition-helpers.js';
import { invalidateHistoricalShiftsCache, listMonthKeysInRange } from '../services/historical-shifts-loader.js';
import { ensureSyncedNotifications } from '../services/notification-sync.service.js';
import { getOperationSettings } from '../services/operations-settings.service.js';
import { extractMonthKeyFromDate, findPartitionAwareRecord, getPartitionStore, resolveTargetMonthForRecord } from '../services/partition-write-router.js';
import { recalculateOpenPeriods } from '../services/payroll-snapshot.service.js';
import { applyProbationExtraApproval, assertMaxShiftsPerDay, mergeShiftDecisionNote, notifyDraftShiftsRejected } from '../services/schedule-rules.js';
import { assertBranchShiftCapacityAvailable, assertNoDuplicateOrOverlappingEmployeeShift, getShiftCheckoutWindow, toMinuteSpan } from '../services/schedule-staffing-helper.js';
import { clearShiftAttendanceOnWorkflowOverride, formatPendingAdjustmentLabel, resolveShiftActiveRequests } from '../services/shift-absent-scanner.js';
import { findLockedPayrollPeriodForDate, assertDateNotLockedByPayroll } from '../services/salary-profile.service.js';
import type { TableStore } from '../sheets/table-store.js';
import { emitScheduleRealtime, findBranchShiftTemplate, resolveEmployeeBranchId } from './account-employee-sync.js';

export function mapShiftAssignment(a: ShiftAssignment, ctx: AppContext, shiftEvents?: { inHm?: string; inLateMins?: number; hasOut?: boolean }) {
  const emp = ctx.db.employees.get(a.employee_id) ?? ctx.db.employees.find((e) => e.employee_code === a.employee_id);
  const findBranch = (raw?: string) => (raw ? (ctx.db.branches.get(raw) ?? ctx.db.branches.find((b) => b.code === raw)) : undefined);
  const effectiveBranchId = resolveEmployeeBranchId(ctx, a.employee_id, a.branch_id);
  const branch = findBranch(effectiveBranchId) ?? findBranch(a.branch_id), empBranch = findBranch(emp?.branch_id) ?? branch;
  const tpl = findBranchShiftTemplate(ctx, a.shift_code, branch?.id ?? a.branch_id);
  const startAt = a.start_at || tpl?.start_time || '07:00', endAt = a.end_at || tpl?.end_time || '12:00';
  const activeReqs = resolveShiftActiveRequests(ctx.db, a, emp), win = getShiftCheckoutWindow(a.work_date, startAt, endAt);
  const isCompleted = a.status === 'COMPLETED' || Boolean(shiftEvents?.inHm && shiftEvents?.hasOut) || activeReqs.hasApprovedAdjustment;
  const effectiveStatus = isCompleted && (a.status === 'PUBLISHED' || a.status === 'ABSENT') ? 'COMPLETED' : a.status;
  let attendanceStatusLabel = 'Chưa điểm danh', attendanceStatusColor = 'default';
  if (effectiveStatus === 'DRAFT') { attendanceStatusLabel = 'Chờ CH / HR duyệt phân ca'; attendanceStatusColor = 'gold'; }
  else if (effectiveStatus === 'COMPLETED') { attendanceStatusLabel = 'Đã hoàn thành ca'; attendanceStatusColor = 'green'; }
  else if (effectiveStatus === 'ON_LEAVE' || a.day_type === 'OFF') { attendanceStatusLabel = 'Nghỉ phép OFF'; attendanceStatusColor = 'default'; }
  else if (activeReqs.pendingAdjustmentCode) { attendanceStatusLabel = formatPendingAdjustmentLabel(activeReqs.pendingAdjustmentCode, activeReqs.pendingAdjustmentPunchType); attendanceStatusColor = 'orange'; }
  else if (effectiveStatus === 'ABSENT') { attendanceStatusLabel = 'Vắng mặt'; attendanceStatusColor = 'red'; }
  else if (shiftEvents?.inHm) {
    if (win.isCheckoutLocked) { attendanceStatusLabel = `Quên Ra ca (Vào ${shiftEvents.inHm} — Cần bổ sung công)`; attendanceStatusColor = 'volcano'; }
    else if (win.isWithinCheckoutGrace) { attendanceStatusLabel = `Đã vào ca (${shiftEvents.inHm} · Còn hạn Ra ca đến ${win.graceDeadlineHm})`; attendanceStatusColor = 'processing'; }
    else { const late = shiftEvents.inLateMins ?? 0; attendanceStatusLabel = `Đã vào ca (${shiftEvents.inHm} · ${late > 0 ? `Trễ ${late} phút` : 'Đúng giờ'})`; attendanceStatusColor = late > 0 ? 'volcano' : 'processing'; }
  } else if (activeReqs.pendingSwapCode) { attendanceStatusLabel = `Chờ duyệt đổi ca (${activeReqs.pendingSwapCode})`; attendanceStatusColor = 'purple'; }
  else if (activeReqs.pendingLeaveCode) { attendanceStatusLabel = `Chờ duyệt nghỉ (${activeReqs.pendingLeaveCode})`; attendanceStatusColor = 'gold'; }
  if (effectiveStatus === 'DRAFT' && a.source === 'PROBATION_EXTRA') attendanceStatusLabel = a.linked_assignment_id ? 'Thử việc đăng ký thêm ca (dời ca cuối) — chờ HR duyệt' : 'Thử việc đăng ký thêm ca — chờ HR duyệt';
  const lockedPeriod = findLockedPayrollPeriodForDate(ctx.db, a.work_date);
  return {
    id: a.id, employeeId: emp?.id ?? a.employee_id, employeeCode: emp?.employee_code ?? a.employee_id, employeeName: emp?.full_name ?? 'Nhân sự đã xóa',
    employeeStage: a.employee_stage, employeeStageLabel: EMPLOYEE_STAGE_LABELS[a.employee_stage] ?? a.employee_stage,
    branchId: branch?.id ?? a.branch_id, branchName: branch?.name ?? 'Chi nhánh', branchLat: branch?.lat ?? null, branchLng: branch?.lng ?? null,
    branchRadiusM: branch?.radius_m ?? 100, branchMaxAccuracyM: branch?.max_accuracy_m ?? 150,
    employeeBranchId: empBranch?.id ?? emp?.branch_id ?? a.branch_id, employeeBranchName: empBranch?.name ?? branch?.name ?? 'Chi nhánh',
    workDate: a.work_date, shiftCode: a.shift_code, shiftLabel: tpl?.name ?? DEFAULT_SHIFT_LABELS[a.shift_code as keyof typeof DEFAULT_SHIFT_LABELS] ?? a.shift_code,
    startAt, endAt, scheduledHours: a.scheduled_hours, dayType: a.day_type, status: effectiveStatus, statusLabel: SHIFT_ASSIGNMENT_STATUS_LABELS[effectiveStatus],
    publishedAt: a.published_at || null, attendanceStatusLabel, attendanceStatusColor, ...activeReqs,
    isLockedByPayroll: Boolean(lockedPeriod), lockedByPeriodCode: lockedPeriod?.period_code ?? null, note: a.note, version: a.version,
    created_at: a.created_at, updated_at: a.updated_at, source: a.source, linkedAssignmentId: a.linked_assignment_id || null,
  };
}

export async function loadMergedSchedulesAndEvents(ctx: AppContext, fromDate?: string, toDate?: string): Promise<{ shifts: ShiftAssignment[]; events: AttendanceEvent[] }> {
  const registry = readPartitionRegistry(ctx.db);
  if ((!fromDate && !toDate) || (registry.length === 0 && !ctx.db.partitionMonth)) {
    return { shifts: ctx.db.shiftAssignments.all(), events: ctx.db.attendanceEvents.all() };
  }
  const lo = fromDate || toDate!, hi = toDate || fromDate!;
  const regMap = new Map(registry.map((r) => [r.monthKey, r]));
  const rangeKeys = lo <= hi ? listMonthKeysInRange(lo, hi) : [];
  const candidateMonths = new Set<string>([
    ctx.db.partitionMonth,
    resolveTargetMonthForRecord(ctx.db, 'SHIFT_ASSIGNMENTS', { work_date: lo }, lo),
    resolveTargetMonthForRecord(ctx.db, 'SHIFT_ASSIGNMENTS', { work_date: hi }, hi),
  ]);
  let hasUncovered = false;
  for (const mk of rangeKeys) {
    if (!PARTITION_MONTH_REGEX.test(mk)) continue;
    if (regMap.has(mk)) candidateMonths.add(mk);
    else hasUncovered = true;
  }
  if (hasUncovered) candidateMonths.add('');
  const orderedMonths = [ctx.db.partitionMonth, ...Array.from(candidateMonths).filter((m) => m !== ctx.db.partitionMonth)];
  const stores = await Promise.all(orderedMonths.map(async (mk) => ({
    mk,
    shifts: await getPartitionStore<ShiftAssignment>(ctx.db, 'SHIFT_ASSIGNMENTS', mk),
    events: await getPartitionStore<AttendanceEvent>(ctx.db, 'ATTENDANCE_EVENTS', mk),
  })));
  const shiftMap = new Map<string, ShiftAssignment>(), eventMap = new Map<string, AttendanceEvent>();
  for (const { mk, shifts, events } of stores) {
    for (const s of shifts.all()) {
      if (mk === '' && ctx.db.partitionMonth !== '' && regMap.has(extractMonthKeyFromDate(s.work_date))) continue;
      if (!shiftMap.has(s.id)) shiftMap.set(s.id, s);
    }
    for (const e of events.all()) {
      if (!eventMap.has(e.id)) eventMap.set(e.id, e);
    }
  }
  return { shifts: Array.from(shiftMap.values()), events: Array.from(eventMap.values()) };
}

export async function executeScheduleBulkAction(
  ctx: AppContext,
  request: FastifyRequest,
  body: { action: 'PUBLISH' | 'DELETE'; items: { id: string; version: number }[]; note: string },
) {
  const actorId = request.auth!.user.id, pubAt = nowIso(), maxPerDay = getOperationSettings(ctx.db).maxShiftsPerDay;
  const uniqueItems = Array.from(new Map(body.items.map((it) => [it.id, it])).values());
  const byStore = new Map<TableStore<ShiftAssignment>, { id: string; expectedVersion: number; patch: Partial<ShiftAssignment>; row: ShiftAssignment; branchId: string }[]>();
  const processedIds: string[] = [], deletedRows: ShiftAssignment[] = [], empIds = new Set<string>(), branchIds = new Set<string>();
  const slotExtra = new Map<string, number>(), batchEmpShifts = new Map<string, ShiftAssignment[]>(), emailJobs: Parameters<typeof queueScheduleShiftEmail>[1][] = [];

  for (const item of uniqueItems) {
    const found = await findPartitionAwareRecord<ShiftAssignment>(ctx.db, 'SHIFT_ASSIGNMENTS', item.id);
    if (!found) continue;
    const a = found.record, effBranchId = resolveEmployeeBranchId(ctx, a.employee_id, a.branch_id);
    assertBranchAccess(request, effBranchId);
    assertDateNotLockedByPayroll(ctx.db, a.work_date, body.action === 'DELETE' ? 'xóa ca làm việc' : 'duyệt ca làm việc');
    if (body.action === 'PUBLISH') {
      if (a.status !== 'DRAFT') throw Errors.badRequest(`Ca làm việc ngày ${a.work_date} (${a.shift_code}) không còn ở trạng thái Dự thảo để duyệt hàng loạt`);
      const emp = ctx.db.employees.get(a.employee_id) ?? ctx.db.employees.find((e) => e.employee_code === a.employee_id);
      if (a.day_type !== 'OFF') {
        const leaveMk = resolveTargetMonthForRecord(ctx.db, 'LEAVE_REQUESTS', { leave_date: a.work_date }, a.work_date);
        const lvStores = await Promise.all([found.monthKey, ...(leaveMk !== found.monthKey ? [leaveMk] : [])].map((m) => getPartitionStore<LeaveRequest>(ctx.db, 'LEAVE_REQUESTS', m, actorId)));
        const approvedLeave = lvStores.flatMap((s) => s.all()).find((l) => (l.employee_id === a.employee_id || Boolean(emp && l.employee_id === emp.employee_code)) && l.leave_date === a.work_date && l.status === 'APPROVED');
        if (approvedLeave) throw Errors.fieldValidation('work_date', 'DUPLICATE_VALUE', `Nhân sự ${emp?.full_name ?? a.employee_id} đã có đơn nghỉ OFF được duyệt ngày ${a.work_date}`, a.work_date);
      }
      if (emp) {
        const ek = `${emp.id}|${a.work_date}`, prevBatch = batchEmpShifts.get(ek) ?? [];
        assertNoDuplicateOrOverlappingEmployeeShift(ctx, { emp, workDate: a.work_date, shiftCode: a.shift_code, startAt: a.start_at, endAt: a.end_at, dayType: a.day_type, status: 'PUBLISHED', excludeId: a.id });
        const [ns, ne] = toMinuteSpan(a.start_at || '07:00', a.end_at || '12:00');
        for (const p of prevBatch) {
          if (p.shift_code === a.shift_code || (p.day_type !== 'OFF' && a.day_type !== 'OFF' && toMinuteSpan(p.start_at, p.end_at)[0] < ne && toMinuteSpan(p.start_at, p.end_at)[1] > ns)) {
            throw Errors.fieldValidation('shift_code', 'DUPLICATE_VALUE', `Danh sách duyệt hàng loạt có 2 ca trùng hoặc chồng giờ cho ${emp.full_name} ngày ${a.work_date}`, a.shift_code);
          }
        }
        if (a.day_type !== 'OFF') {
          const addingCount = prevBatch.filter((x) => x.day_type !== 'OFF').length + 1;
          assertMaxShiftsPerDay(ctx, { emp, workDate: a.work_date, maxPerDay, adding: addingCount, excludeIds: [a.id, ...prevBatch.map((x) => x.id), a.linked_assignment_id].filter(Boolean) });
        }
        batchEmpShifts.set(ek, [...prevBatch, a]);
      }
      if (a.day_type !== 'OFF') {
        const isProb = Boolean(a.employee_stage === 'PROBATION' || emp?.stage === 'PROBATION');
        const sk = `${effBranchId}|${a.work_date}|${a.shift_code}`;
        assertBranchShiftCapacityAvailable(ctx, { branchId: effBranchId, workDate: a.work_date, shiftCode: a.shift_code, excludeIds: [a.id, a.linked_assignment_id].filter(Boolean), extraCount: slotExtra.get(sk) ?? 0, isProbation: isProb });
        if (!isProb) slotExtra.set(sk, (slotExtra.get(sk) ?? 0) + 1);
      }
    }
    const nextNote = body.note ? mergeShiftDecisionNote(a.note, body.note, body.action === 'DELETE' ? 'Từ chối' : 'Duyệt') : a.note;
    const patch: Partial<ShiftAssignment> = body.action === 'DELETE' ? { is_deleted: true, note: nextNote } : { status: 'PUBLISHED', published_at: pubAt, note: nextNote };
    const list = byStore.get(found.store) ?? [];
    list.push({ id: a.id, expectedVersion: item.version, patch, row: a, branchId: effBranchId });
    byStore.set(found.store, list);
    branchIds.add(effBranchId); empIds.add(a.employee_id); processedIds.push(a.id);
    if (body.action === 'DELETE') deletedRows.push(a);
    else {
      const tpl = findBranchShiftTemplate(ctx, a.shift_code, effBranchId);
      emailJobs.push({ empId: a.employee_id, shiftLabel: tpl?.name ?? a.shift_code, workDate: a.work_date, startAt: a.start_at, endAt: a.end_at, branchId: effBranchId, code: `SHF-${a.id.slice(0, 6)}` });
    }
  }
  const updatedAll: ShiftAssignment[] = [];
  for (const [store, entries] of byStore.entries()) {
    const res = await store.batchUpdate(entries.map(({ id, expectedVersion, patch }) => ({ id, expectedVersion, patch })), actorId);
    updatedAll.push(...res);
  }
  invalidateHistoricalShiftsCache(ctx.db);
  if (body.action === 'PUBLISH') {
    for (const row of updatedAll) await applyProbationExtraApproval(ctx, row, actorId);
    for (const job of emailJobs) queueScheduleShiftEmail(ctx, job, actorId);
  } else if (deletedRows.length > 0) {
    await notifyDraftShiftsRejected(ctx, deletedRows, body.note, actorId);
    for (const delRow of deletedRows) await clearShiftAttendanceOnWorkflowOverride(ctx.db, delRow, actorId, body.note || 'Đã xóa phân công ca làm việc khỏi lịch');
  }
  const reqAudit = auditContext(request);
  await runBackgroundSideEffect(async () => {
    await recalculateOpenPeriods(ctx, actorId);
    await ensureSyncedNotifications(ctx);
    await ctx.audit.record(reqAudit, { action: body.action === 'DELETE' ? 'schedule.delete' : 'schedule.publish', entity: 'SHIFT_ASSIGNMENTS', entityId: `bulk-${processedIds.length}`, after: { action: body.action, processedIds, ...(body.note ? { note: body.note } : {}) } });
  });
  for (const bId of branchIds) {
    emitScheduleRealtime(ctx, SocketEvents.SCHEDULE_PUBLISHED, { branchId: bId, employeeIds: Array.from(empIds), kind: body.action === 'PUBLISH' ? 'SHIFT_APPROVED' : 'SHIFT_DELETED', message: body.action === 'PUBLISH' ? `Đã phát hành chính thức ${processedIds.length} ca làm việc` : '', actorId });
  }
  return { processedCount: processedIds.length, processedIds };
}

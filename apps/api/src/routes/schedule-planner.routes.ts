import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { addDaysYmd, evaluateOffWindow, mondayOfWeek, weekDates, type Employee, type LeaveRequest, type ShiftAssignment } from '@umbm/shared';
import type { AppContext } from '../context.js';
import { Errors } from '../lib/errors.js';
import { sendSuccess } from '../lib/response.js';
import { nowIso } from '../lib/time.js';
import { assertBranchAccess, auditContext, filterByBranch, requirePermission } from '../plugins/auth-context.js';
import { SocketEvents } from '../realtime/realtime.js';
import { runBackgroundSideEffect } from '../services/background-write.js';
import { loadShiftsAcrossPartitions } from '../services/historical-shifts-loader.js';
import { summarizeWeekOffConflicts } from '../services/leave-conflict-detector.js';
import { ensureSyncedNotifications } from '../services/notification-sync.service.js';
import { getOperationSettings } from '../services/operations-settings.service.js';
import { preloadEmployeePartitionStores } from '../services/partition-write-router.js';
import { recalculateOpenPeriods } from '../services/payroll-snapshot.service.js';
import { collectLeavesInRangeAcrossPartitions, getShiftStoreForDate, planOfficialWeek, planProbationCycle, type PlannedShift, type PlanIssue } from '../services/schedule-auto-planner.js';
import { summarizeOfficialEmployeeWeekLoads } from '../services/schedule-fairness.js';
import { findProbationLock, findWeekLock, isCountedWorkShift, isProbationShift, matchEmp, probationLockCode, resolveProbationCycle, weekLockCode } from '../services/schedule-rules.js';
import { getVnNowDateAndHm } from '../services/shift-absent-scanner.js';
import { executeSchedulePlannerCleanup, type CleanupAction } from '../services/weekly-off-gate.service.js';
import { emitScheduleRealtime, resolveEmployeeBranchId } from './account-employee-sync.js';
import { applyPlannerPlan, enrichPlannedShifts, mapPlannerExistingShift, mapPlannerOff, OFF_ACTIVE_STATUSES, preloadRangeStores } from './schedule-planner-helpers.js';

const zWeekQuery = z.object({ week_start: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Ngày đầu tuần phải theo định dạng YYYY-MM-DD').optional(), branch_id: z.string().trim().optional().default('ALL'), refresh: z.string().optional() });
const zWeekLockBody = z.object({ week_start: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Ngày đầu tuần phải theo định dạng YYYY-MM-DD'), branch_id: z.string().trim().optional().default('ALL'), note: z.string().trim().max(300).optional().default('') });
const zProbationLockBody = z.object({ employee_id: z.string().trim().min(1, 'Vui lòng chọn nhân viên thử việc'), note: z.string().trim().max(300).optional().default('') });
const zCleanupBody = z.object({ week_start: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Ngày đầu tuần phải theo định dạng YYYY-MM-DD').optional(), branch_id: z.string().trim().optional().default('ALL'), action: z.enum(['CLEAN_STALE_DRAFTS', 'DEDUPE_SHIFTS', 'BACKFILL_NEW_OFFICIAL']).optional(), actions: z.array(z.enum(['CLEAN_STALE_DRAFTS', 'DEDUPE_SHIFTS', 'BACKFILL_NEW_OFFICIAL'])).optional() });

export async function schedulePlannerRoutes(app: FastifyInstance, ctx: AppContext) {
  const readPerms = [requirePermission('schedule.read', 'schedule.propose', 'schedule.publish', 'leave.approve'), async (req: FastifyRequest) => {
    if (req.auth?.user.role === 'FINANCE') throw Errors.forbidden('Bộ phận Kế toán không sử dụng chức năng chốt lịch và tự động sắp ca');
  }];
  const preloadWeekHistory = async (weekStart: string, weekEnd: string, forceRefresh = false) => {
    await preloadRangeStores(ctx, weekStart, weekEnd);
    return loadShiftsAcrossPartitions(ctx, addDaysYmd(weekStart, -7 * Math.min(12, Math.max(4, ctx.db.employees.filter((e) => e.status === 'ACTIVE').length))), weekEnd, { forceRefresh });
  };
  const resolveTargetBranches = (request: FastifyRequest, branchId: string) => {
    const accessible = filterByBranch(request, ctx.db.branches.filter((b) => b.status === 'ACTIVE').sort((a, b) => a.code.localeCompare(b.code)), (b) => b.id);
    return { accessible, targets: branchId === 'ALL' ? accessible : accessible.filter((b) => b.id === branchId || b.code === branchId) };
  };

  app.get('/api/admin/schedule-planner/week', { preHandler: readPerms }, async (request) => {
    const q = zWeekQuery.parse(request.query ?? {});
    if (q.branch_id !== 'ALL') assertBranchAccess(request, q.branch_id);
    const settings = getOperationSettings(ctx.db), { todayStr, nowHm } = getVnNowDateAndHm(), offWindow = evaluateOffWindow(settings, todayStr, nowHm);
    const weekStart = q.week_start ? mondayOfWeek(q.week_start) : offWindow.targetWeekStart, weekEnd = addDaysYmd(weekStart, 6), dates = weekDates(weekStart);
    const historicalShifts = await preloadWeekHistory(weekStart, weekEnd, q.refresh === '1'), allWeekLeaves = collectLeavesInRangeAcrossPartitions(ctx, dates);
    const keepOnActive = ctx.db.partitionMonth === '';
    const weekShiftPool = Array.from(new Map(dates.flatMap((d) => getShiftStoreForDate(ctx, d, keepOnActive).filter((a) => a.work_date === d)).map((a) => [a.id, a])).values());
    const { accessible: accessibleBranches, targets: targetBranches } = resolveTargetBranches(request, q.branch_id);
    const branchStatuses = accessibleBranches.map((b) => {
      const lk = findWeekLock(ctx, b.id, weekStart);
      return { branchId: b.id, branchCode: b.code, branchName: b.name, isLocked: Boolean(lk), lockedAt: lk?.locked_at ?? null, lockNote: lk?.note ?? '' };
    });
    const plannedRaw: PlannedShift[] = [], issues: PlanIssue[] = [], offRaw: LeaveRequest[] = [], existingRaw: ShiftAssignment[] = [];

    for (const b of targetBranches) {
      const bLocked = Boolean(findWeekLock(ctx, b.id, weekStart)), bEmps = ctx.db.employees.filter((e) => e.branch_id === b.id && e.stage !== 'PROBATION');
      const bOffs = allWeekLeaves.filter((l) => OFF_ACTIVE_STATUSES.has(l.status) && l.leave_date >= weekStart && l.leave_date <= weekEnd && bEmps.some((e) => matchEmp(e)(l.employee_id)));
      offRaw.push(...bOffs);
      const bShifts = weekShiftPool.filter((a) => a.work_date >= weekStart && a.work_date <= weekEnd && a.status !== 'DRAFT' && !isProbationShift(ctx, a) && isCountedWorkShift(a) && resolveEmployeeBranchId(ctx, a.employee_id, a.branch_id) === b.id);
      if (bLocked) existingRaw.push(...bShifts);
      else {
        const bPlan = planOfficialWeek(ctx, { weekStart, branchId: b.id, historicalShifts, preferActivePartition: keepOnActive });
        plannedRaw.push(...bPlan.planned); issues.push(...bPlan.issues);
        existingRaw.push(...bShifts.filter((a) => !bOffs.some((l) => l.leave_date === a.work_date && (a.employee_id === l.employee_id || bEmps.some((e) => matchEmp(e)(a.employee_id) && matchEmp(e)(l.employee_id))))));
      }
    }

    const directLock = findWeekLock(ctx, q.branch_id, weekStart), allLocked = Boolean(directLock) || (targetBranches.length > 0 && targetBranches.every((b) => Boolean(findWeekLock(ctx, b.id, weekStart))));
    const firstLock = directLock ?? (allLocked ? targetBranches.map((b) => findWeekLock(ctx, b.id, weekStart)).find(Boolean) : undefined), targetBranchIds = targetBranches.map((b) => b.id);
    const offRequests = offRaw.map((l) => mapPlannerOff(ctx, l)), existingShifts = existingRaw.map((a) => mapPlannerExistingShift(ctx, a)), planned = enrichPlannedShifts(ctx, plannedRaw);
    const offConflicts = summarizeWeekOffConflicts(ctx, { weekStart, weekEnd, branchIds: targetBranchIds });
    const employeeLoads = summarizeOfficialEmployeeWeekLoads(ctx, { weekStart, weekEnd, branchIds: targetBranchIds, existingShifts: existingRaw, plannedShifts: planned, offEmployeeIdsByDate: offRequests, historicalShifts });
    return sendSuccess(request, 'Lấy dữ liệu chốt lịch tuần & dự kiến sắp ca thành công', {
      weekStart, weekEnd, branchId: q.branch_id, offWindow, isLocked: allLocked, lockedAt: firstLock?.locked_at ?? null, lockNote: firstLock?.note ?? '',
      branchStatuses, existingShifts, offRequests, offConflicts, planned, issues, employeeLoads,
      summary: { plannedCount: planned.length, existingCount: existingShifts.length, offCount: offRequests.length, pendingOffCount: offRequests.filter((o) => o.status === 'PENDING').length, offConflictCount: offConflicts.length, issueCount: issues.length },
    });
  });

  app.post('/api/admin/schedule-planner/week/lock', { preHandler: requirePermission('schedule.publish') }, async (request) => {
    const body = zWeekLockBody.parse(request.body ?? {});
    if (body.branch_id !== 'ALL') assertBranchAccess(request, body.branch_id);
    const settings = getOperationSettings(ctx.db), { todayStr, nowHm } = getVnNowDateAndHm(), offWindow = evaluateOffWindow(settings, todayStr, nowHm);
    if (offWindow.isOpen) throw Errors.badRequest('Cổng đăng ký nghỉ OFF đang mở — chỉ được phép chốt lịch và tự động sắp ca sau khi cổng đăng ký nghỉ OFF đã đóng');
    const weekStart = mondayOfWeek(body.week_start), weekEnd = addDaysYmd(weekStart, 6), actorId = request.auth!.user.id;
    const { targets: targetBranches } = resolveTargetBranches(request, body.branch_id);
    const unlockedBranches = targetBranches.filter((b) => !findWeekLock(ctx, b.id, weekStart));
    if (unlockedBranches.length === 0) {
      return sendSuccess(request, 'Chi nhánh đã chốt lịch cho tuần này — chỉ xem lại dữ liệu lịch đã chốt, không sinh lại lịch', { weekStart, createdCount: 0, approvedOffCount: 0, createdIds: [], issues: [], alreadyLocked: true });
    }
    const historicalShifts = await preloadWeekHistory(weekStart, weekEnd), keepOnActive = ctx.db.partitionMonth === '';
    let createdCount = 0, approvedOffCount = 0;
    const createdIds: string[] = [], allIssues: PlanIssue[] = [], empIds = new Set<string>();
    for (const b of unlockedBranches) {
      const bPlan = planOfficialWeek(ctx, { weekStart, branchId: b.id, historicalShifts, preferActivePartition: keepOnActive });
      const res = await applyPlannerPlan(ctx, bPlan, { code: weekLockCode(b.id, weekStart, ctx.db.partitionMonth), branchId: b.id, weekStart, weekEnd, kind: 'WEEKLY', note: body.note }, actorId);
      createdCount += res.createdCount; approvedOffCount += res.approvedOffCount;
      createdIds.push(...res.createdIds); allIssues.push(...bPlan.issues);
      bPlan.planned.forEach((p) => empIds.add(p.employeeId));
    }
    const allSystemBranches = ctx.db.branches.filter((b) => b.status === 'ACTIVE');
    if (body.branch_id === 'ALL' && allSystemBranches.length > 0 && allSystemBranches.every((b) => Boolean(findWeekLock(ctx, b.id, weekStart)))) {
      const now = nowIso(), allCode = weekLockCode('ALL', weekStart, ctx.db.partitionMonth), exAll = ctx.db.scheduleWeeks.find((w) => w.code === allCode);
      const rec = { branch_id: 'ALL', week_start: weekStart, week_end: weekEnd, status: 'PUBLISHED' as const, published_by: actorId, published_at: now, code: allCode, schedule_kind: 'WEEKLY' as const, store_confirmed_by: '', store_confirmed_at: '', locked_at: now, note: body.note || `Đã chốt toàn hệ thống (${createdCount} ca)` };
      if (exAll) await ctx.db.scheduleWeeks.update(exAll.id, exAll.version, rec, actorId);
      else await ctx.db.scheduleWeeks.insert(rec, actorId);
    }
    const reqAudit = auditContext(request);
    await runBackgroundSideEffect(async () => { await recalculateOpenPeriods(ctx, actorId); await ensureSyncedNotifications(ctx); await ctx.audit.record(reqAudit, { action: 'schedule.week.lock', entity: 'SCHEDULE_WEEKS', entityId: weekLockCode(body.branch_id, weekStart, ctx.db.partitionMonth), after: { createdCount, approvedOffCount, issues: allIssues.length } }); });
    emitScheduleRealtime(ctx, SocketEvents.SCHEDULE_PUBLISHED, { branchId: body.branch_id, employeeIds: Array.from(empIds), kind: 'SHIFT_APPROVED', message: `HR đã chốt lịch tuần ${weekStart} và tự động sắp ${createdCount} ca`, actorId });
    const warn = allIssues.length > 0 ? ` — Có ${allIssues.length} trường hợp không xếp được, vui lòng xem danh sách cảnh báo` : '';
    return sendSuccess(request, `Đã chốt lịch tuần, duyệt ${approvedOffCount} đơn OFF và tự động sắp ${createdCount} ca theo ca mặc định${warn}`, { weekStart, createdCount, approvedOffCount, createdIds, issues: allIssues });
  });

  app.post('/api/admin/schedule-planner/cleanup', { preHandler: requirePermission('schedule.publish') }, async (request) => {
    const body = zCleanupBody.parse(request.body ?? {});
    if (body.branch_id !== 'ALL') assertBranchAccess(request, body.branch_id);
    const { todayStr } = getVnNowDateAndHm(), weekStart = mondayOfWeek(body.week_start ?? todayStr), weekEnd = addDaysYmd(weekStart, 6), actorId = request.auth!.user.id;
    const { targets: targetBranches } = resolveTargetBranches(request, body.branch_id);
    const actions: CleanupAction[] = body.actions && body.actions.length > 0 ? body.actions : body.action ? [body.action] : ['CLEAN_STALE_DRAFTS', 'DEDUPE_SHIFTS', 'BACKFILL_NEW_OFFICIAL'];
    const historicalShifts = await preloadWeekHistory(weekStart, weekEnd);
    const res = await executeSchedulePlannerCleanup(ctx, { weekStart, branchIds: targetBranches.map((b) => b.id), actions, historicalShifts, actorId }), reqAudit = auditContext(request);
    await runBackgroundSideEffect(async () => { await recalculateOpenPeriods(ctx, actorId); await ctx.audit.record(reqAudit, { action: 'schedule.week.cleanup', entity: 'SHIFT_ASSIGNMENTS', entityId: weekStart, after: { ...res, actions } }); });
    return sendSuccess(request, `Đã dọn lịch tuần ${weekStart}: xóa ${res.cleanedDraftCount} ca nháp, khử ${res.dedupedCount} ca trùng và bổ sung ${res.backfilledCount} ca chính thức`, { ...res, branchId: body.branch_id, actions });
  });

  app.get('/api/admin/schedule-planner/probation', { preHandler: readPerms }, async (request) => {
    await preloadEmployeePartitionStores(ctx.db);
    const branchId = z.string().trim().optional().default('ALL').parse((request.query as { branch_id?: string } | undefined)?.branch_id);
    const { todayStr } = getVnNowDateAndHm();
    const emps = filterByBranch(request, ctx.db.employees.filter((e) => e.status === 'ACTIVE' && e.stage === 'PROBATION' && (branchId === 'ALL' || e.branch_id === branchId)), (e) => e.branch_id);
    const cycles = emps.map((e) => resolveProbationCycle(e, todayStr));
    const minStart = cycles.reduce((m, c) => (c.start < m ? c.start : m), addDaysYmd(todayStr, -30)), maxEnd = cycles.reduce((m, c) => (c.end > m ? c.end : m), addDaysYmd(todayStr, 30));
    const historicalShifts = emps.length > 0 ? await loadShiftsAcrossPartitions(ctx, minStart, maxEnd) : [];
    const items = emps.map((emp: Employee) => {
      const plan = planProbationCycle(ctx, emp, todayStr, historicalShifts), lock = findProbationLock(ctx, emp, plan.cycle.start), isEmp = matchEmp(emp), locked = Boolean(lock);
      const completedCount = historicalShifts.filter((a) => isEmp(a.employee_id) && a.day_type !== 'OFF' && a.status === 'COMPLETED').length;
      const existingShifts = historicalShifts.filter((a) => isEmp(a.employee_id) && a.work_date >= plan.cycle.start && a.work_date <= plan.cycle.end && a.status !== 'DRAFT' && isCountedWorkShift(a)).map((a) => mapPlannerExistingShift(ctx, a));
      const br = ctx.db.branches.get(emp.branch_id);
      return {
        employeeId: emp.id, employeeVersion: emp.version, employeeCode: emp.employee_code, employeeName: emp.full_name, branchId: emp.branch_id, branchCode: br?.code ?? '', branchName: br?.name ?? 'Chi nhánh', defaultShiftCode: emp.default_shift_code,
        cycleStart: plan.cycle.start, cycleEnd: plan.cycle.end, workRequired: plan.cycle.workRequired, offLimit: plan.cycle.offLimit, existingCount: plan.existingCount, completedCount, readyForOfficial: completedCount >= plan.cycle.workRequired,
        existingShifts, offRequests: plan.offRequests.map((l) => mapPlannerOff(ctx, l)), planned: locked ? [] : enrichPlannedShifts(ctx, plan.planned), issues: locked ? [] : plan.issues, isLocked: locked, lockedAt: lock?.locked_at ?? null, lockNote: lock?.note ?? '',
        pendingExtraShifts: historicalShifts.filter((a) => isEmp(a.employee_id) && a.status === 'DRAFT' && a.source === 'PROBATION_EXTRA').length,
      };
    });
    return sendSuccess(request, 'Lấy danh sách chu kỳ thử việc 12 ngày & dự kiến sắp ca thành công', items);
  });

  app.post('/api/admin/schedule-planner/probation/lock', { preHandler: requirePermission('schedule.publish') }, async (request) => {
    await preloadEmployeePartitionStores(ctx.db);
    const body = zProbationLockBody.parse(request.body ?? {}), emp = ctx.db.employees.get(body.employee_id) ?? ctx.db.employees.find((e) => e.employee_code === body.employee_id);
    if (!emp) throw Errors.fieldValidation('employee_id', 'INVALID_VALUE', 'Không tìm thấy hồ sơ nhân viên', body.employee_id);
    if (emp.stage !== 'PROBATION') throw Errors.fieldValidation('employee_id', 'INVALID_VALUE', 'Chỉ áp dụng chốt lịch chu kỳ 12 ngày cho nhân viên thử việc', body.employee_id);
    assertBranchAccess(request, emp.branch_id);
    const { todayStr } = getVnNowDateAndHm(), actorId = request.auth!.user.id, cyc = resolveProbationCycle(emp, todayStr);
    const plan = planProbationCycle(ctx, emp, todayStr, await loadShiftsAcrossPartitions(ctx, cyc.start, cyc.end));
    if (findProbationLock(ctx, emp, plan.cycle.start)) {
      return sendSuccess(request, `Chu kỳ thử việc của ${emp.full_name} đã chốt lịch — chỉ xem lại lịch đã chốt`, { createdCount: 0, approvedOffCount: 0, cycleStart: plan.cycle.start, cycleEnd: plan.cycle.end, issues: [], alreadyLocked: true });
    }
    const code = probationLockCode(emp.employee_code, plan.cycle.start, ctx.db.partitionMonth);
    const result = await applyPlannerPlan(ctx, plan, { code, branchId: emp.branch_id, weekStart: plan.cycle.start, weekEnd: plan.cycle.end, kind: 'PROBATION_12_DAYS', note: body.note }, actorId), reqAudit = auditContext(request);
    await runBackgroundSideEffect(async () => { await recalculateOpenPeriods(ctx, actorId); await ensureSyncedNotifications(ctx); await ctx.audit.record(reqAudit, { action: 'schedule.probation.lock', entity: 'SCHEDULE_WEEKS', entityId: code, after: { ...result, issues: plan.issues.length } }); });
    emitScheduleRealtime(ctx, SocketEvents.SCHEDULE_PUBLISHED, { branchId: emp.branch_id, employeeIds: [emp.id], kind: 'SHIFT_APPROVED', message: `HR đã chốt lịch chu kỳ thử việc của ${emp.full_name}`, actorId });
    return sendSuccess(request, `Đã chốt lịch chu kỳ thử việc của ${emp.full_name}: duyệt ${result.approvedOffCount} ngày OFF, xếp ${result.createdCount} ca${plan.issues.length ? ` (${plan.issues.length} cảnh báo)` : ''}`, { ...result, cycleStart: plan.cycle.start, cycleEnd: plan.cycle.end, issues: plan.issues });
  });
}

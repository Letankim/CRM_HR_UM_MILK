import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { isEmployeeRole, SHIFT_ASSIGNMENT_STATUSES, zListQueryBase, type LeaveRequest, type ShiftAssignment } from '@umbm/shared';
import type { AppContext } from '../context.js';
import { Errors } from '../lib/errors.js';
import { paginateAndSort } from '../lib/list-query.js';
import { sendPaginated, sendSuccess } from '../lib/response.js';
import { APP_TZ, dayjs, nowIso } from '../lib/time.js';
import { assertBranchAccess, auditContext, filterByBranch, requirePermission } from '../plugins/auth-context.js';
import { SocketEvents } from '../realtime/realtime.js';
import { queueScheduleShiftEmail } from '../services/action-email-dispatcher.js';
import { runBackgroundSideEffect } from '../services/background-write.js';
import { invalidateHistoricalShiftsCache } from '../services/historical-shifts-loader.js';
import { ensureSyncedNotifications } from '../services/notification-sync.service.js';
import { getOperationSettings } from '../services/operations-settings.service.js';
import { findPartitionAwareRecord, getPartitionStore, insertPartitionAwareRecord, resolveTargetMonthForRecord } from '../services/partition-write-router.js';
import { assertDateNotLockedByPayroll } from '../services/salary-profile.service.js';
import { applyProbationExtraApproval, assertApprovedShiftNoteOnlyPatch, assertMaxShiftsPerDay, assertShiftNotInPast, mergeShiftDecisionNote, notifyDraftShiftsRejected } from '../services/schedule-rules.js';
import { assertBranchShiftCapacityAvailable, assertNoDuplicateOrOverlappingEmployeeShift } from '../services/schedule-staffing-helper.js';
import { clearShiftAttendanceOnWorkflowOverride } from '../services/shift-absent-scanner.js';
import { emitScheduleRealtime, findBranchShiftTemplate, healBranchConsistency, resolveEmployeeBranchId } from './account-employee-sync.js';
import { parseHm } from './attendance-helpers.js';
import { executeScheduleBulkAction, loadMergedSchedulesAndEvents, mapShiftAssignment } from './schedules-helpers.js';

export { mapShiftAssignment } from './schedules-helpers.js';

const zScheduleQuery = zListQueryBase.extend({
  per_page: z.coerce.number().int().min(1, 'Số dòng mỗi trang tối thiểu là 1').max(1000, 'Số dòng mỗi trang tối đa là 1000').default(15), branch_id: z.string().max(64).optional(), shift_code: z.string().max(32).optional(), status: z.enum([...SHIFT_ASSIGNMENT_STATUSES, 'ALL'] as const).optional(),
  from_date: z.string().optional(), to_date: z.string().optional(), refresh: z.enum(['0', '1', 'true', 'false']).optional(),
});
const zCreateScheduleBody = z.object({
  employee_id: z.string({ required_error: 'Vui lòng chọn nhân sự' }).trim().min(1), branch_id: z.string().trim().optional(),
  work_date: z.string({ required_error: 'Ngày làm việc là bắt buộc' }).regex(/^\d{4}-\d{2}-\d{2}$/, 'Định dạng ngày YYYY-MM-DD'),
  shift_code: z.string().trim().default('CA_SANG'), status: z.enum(['DRAFT', 'PUBLISHED', 'ON_LEAVE']).default('PUBLISHED'),
  day_type: z.enum(['WORK', 'OFF', 'OT']).default('WORK'), scheduled_hours: z.coerce.number().min(0).max(24).optional(), note: z.string().trim().max(300).optional().default(''),
});
const zUpdateScheduleBody = z.object({
  version: z.coerce.number().int().min(1), employee_id: z.string().trim().optional(), work_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  shift_code: z.string().trim().optional(), status: z.enum(SHIFT_ASSIGNMENT_STATUSES).optional(), day_type: z.enum(['WORK', 'OFF', 'OT']).optional(),
  scheduled_hours: z.coerce.number().min(0).max(24).optional(), note: z.string().trim().max(300).optional(),
});
const zBulkScheduleBody = z.object({ action: z.enum(['PUBLISH', 'DELETE']), items: z.array(z.object({ id: z.string().min(1), version: z.coerce.number().int().min(1) })).min(1).max(100), note: z.string().trim().max(300).optional().default('') });

export async function scheduleRoutes(app: FastifyInstance, ctx: AppContext) {
  app.get('/api/admin/schedules', { preHandler: requirePermission('schedule.read', 'schedule.propose', 'schedule.publish', 'employee.read', 'self.schedule') }, async (request) => {
    const query = zScheduleQuery.parse(request.query);
    if (query.branch_id && query.branch_id !== 'ALL') assertBranchAccess(request, query.branch_id);
    if (query.refresh === '1' || query.refresh === 'true') { await Promise.all([ctx.db.shiftAssignments.refreshIfIdle(), ctx.db.employees.refreshIfIdle(), ctx.db.shiftTemplates.refreshIfIdle(), ctx.db.staffingRules.refreshIfIdle(), ctx.db.attendanceEvents.refreshIfIdle()]); await healBranchConsistency(ctx); }
    else { await runBackgroundSideEffect(() => healBranchConsistency(ctx)); }
    const { shifts, events } = await loadMergedSchedulesAndEvents(ctx, query.from_date, query.to_date);
    let scoped = filterByBranch(request, shifts, (a) => resolveEmployeeBranchId(ctx, a.employee_id, a.branch_id));
    if (isEmployeeRole(request.auth!.user.role)) scoped = scoped.filter((a) => a.status !== 'DRAFT');
    if (query.from_date) scoped = scoped.filter((a) => a.work_date >= query.from_date!);
    if (query.to_date) scoped = scoped.filter((a) => a.work_date <= query.to_date!);
    const evMap = new Map<string, { inHm?: string; inLateMins?: number; hasOut?: boolean }>();
    for (const ev of events) {
      for (const k of [ev.assignment_id, `emp:${ev.employee_id}:${ev.work_date}:${ev.shift_code}`].filter(Boolean)) {
        const cur = evMap.get(k) ?? {};
        if (ev.type === 'CHECK_OUT') cur.hasOut = true;
        else if (!cur.inHm) { const hm = dayjs(ev.server_time).tz(APP_TZ).format('HH:mm'); cur.inHm = hm; cur.inLateMins = ev.late_minutes || Math.max(0, parseHm(hm) - parseHm(ev.scheduled_time || '07:00')); }
        evMap.set(k, cur);
      }
    }
    const mapped = scoped.map((a) => mapShiftAssignment(a, ctx, evMap.get(a.id) ?? evMap.get(`emp:${a.employee_id}:${a.work_date}:${a.shift_code}`)));
    const draftCount = mapped.filter((m) => m.status === 'DRAFT' && (!query.branch_id || query.branch_id === 'ALL' || m.branchId === query.branch_id)).length;
    const result = paginateAndSort(mapped, {
      page: query.page, perPage: query.per_page, maxPerPage: 1000, sortBy: query.sort_by, sortOrder: query.sort_order, defaultSortBy: 'workDate', defaultSortOrder: 'desc',
      allowedSortFields: ['workDate', 'employeeCode', 'employeeName', 'shiftCode', 'scheduledHours', 'created_at'], q: query.q,
      searchExtractor: (item) => [item.employeeCode, item.employeeName, item.branchName, item.shiftLabel, item.workDate, item.note],
      filters: { branch_id: query.branch_id, shift_code: query.shift_code, status: query.status }, filterPredicates: { branch_id: (item, val) => item.branchId === val, shift_code: (item, val) => item.shiftCode === val },
    });
    result.meta.filters.draft_count = String(draftCount);
    return sendPaginated(request, 'Lấy danh sách lịch phân ca thành công', result);
  });

  app.post('/api/admin/schedules', { preHandler: requirePermission('schedule.propose', 'schedule.publish') }, async (request, reply) => {
    const body = zCreateScheduleBody.parse(request.body), actorId = request.auth!.user.id;
    const mk = resolveTargetMonthForRecord(ctx.db, 'SHIFT_ASSIGNMENTS', { work_date: body.work_date }, body.work_date);
    await getPartitionStore(ctx.db, 'SHIFT_ASSIGNMENTS', mk, actorId);
    const lvStore = await getPartitionStore<LeaveRequest>(ctx.db, 'LEAVE_REQUESTS', mk, actorId);
    assertDateNotLockedByPayroll(ctx.db, body.work_date, 'phân ca mới');
    const emp = ctx.db.employees.get(body.employee_id) ?? ctx.db.employees.find((e) => e.employee_code === body.employee_id);
    if (!emp) throw Errors.fieldValidation('employee_id', 'INVALID_VALUE', 'Không tìm thấy hồ sơ nhân sự được chọn', body.employee_id);
    const branchId = body.branch_id || emp.branch_id;
    assertBranchAccess(request, branchId);
    if (body.day_type !== 'OFF' && body.status !== 'ON_LEAVE') {
      const approvedLeave = lvStore.find((l) => (l.employee_id === emp.id || l.employee_id === emp.employee_code) && l.leave_date === body.work_date && l.status === 'APPROVED');
      if (approvedLeave) throw Errors.fieldValidation('work_date', 'DUPLICATE_VALUE', `Nhân sự ${emp.full_name} (${emp.employee_code}) đã có đơn xin nghỉ OFF được duyệt trong ngày ${body.work_date}, không thể phân ca làm việc trùng ngày nghỉ.`, body.work_date);
    }
    const tpl = findBranchShiftTemplate(ctx, body.shift_code, branchId), startAt = tpl?.start_time ?? '07:00', endAt = tpl?.end_time ?? '12:00';
    assertShiftNotInPast(body.work_date, body.day_type === 'OFF' ? '' : startAt);
    assertNoDuplicateOrOverlappingEmployeeShift(ctx, { emp, workDate: body.work_date, shiftCode: body.shift_code, startAt, endAt, dayType: body.day_type, status: body.status });
    if (body.day_type !== 'OFF' && body.status !== 'ON_LEAVE') {
      assertMaxShiftsPerDay(ctx, { emp, workDate: body.work_date, maxPerDay: getOperationSettings(ctx.db).maxShiftsPerDay });
      if (body.status === 'PUBLISHED') assertBranchShiftCapacityAvailable(ctx, { branchId, workDate: body.work_date, shiftCode: body.shift_code, isProbation: emp.stage === 'PROBATION' });
    }
    const created = await insertPartitionAwareRecord<ShiftAssignment>(ctx.db, 'SHIFT_ASSIGNMENTS', {
      schedule_week_id: `WK-${body.work_date.slice(0, 7)}`, employee_id: emp.id, branch_id: branchId, work_date: body.work_date, shift_template_id: tpl?.id ?? '',
      start_at: startAt, end_at: endAt, status: body.status, source: 'MANUAL', employee_stage: emp.stage, day_type: body.day_type, shift_code: body.shift_code,
      scheduled_hours: body.scheduled_hours ?? (body.day_type === 'OFF' ? 0 : tpl?.standard_hours ?? 5),
      swapped_from_employee_id: '', replacement_for_employee_id: '', published_at: body.status === 'PUBLISHED' ? nowIso() : '', note: body.note, linked_assignment_id: '',
    }, body.work_date, actorId);
    if (created.status === 'PUBLISHED') queueScheduleShiftEmail(ctx, { empId: emp.id, shiftLabel: tpl?.name ?? created.shift_code, workDate: created.work_date, startAt: created.start_at, endAt: created.end_at, branchId, code: `SHF-${created.id.slice(0, 6)}` }, actorId);
    await runBackgroundSideEffect(async () => { await ctx.audit.record(auditContext(request), { action: 'schedule.create', entity: 'SHIFT_ASSIGNMENTS', entityId: created.id, after: { employee_id: emp.employee_code, work_date: created.work_date, shift_code: created.shift_code, status: created.status } }); await ensureSyncedNotifications(ctx); });
    const isDraft = created.status === 'DRAFT';
    emitScheduleRealtime(ctx, SocketEvents.SCHEDULE_PUBLISHED, { branchId, employeeIds: [emp.id], kind: isDraft ? 'SHIFT_REGISTERED' : 'SHIFT_ASSIGNED', message: isDraft ? `Ca dự thảo ngày ${created.work_date} (${emp.full_name}) chờ duyệt` : `Đã phân ca ngày ${created.work_date} cho ${emp.full_name}`, actorId });
    return reply.code(201), sendSuccess(request, 'Đã thêm phân công ca làm việc thành công', mapShiftAssignment(created, ctx));
  });

  app.put('/api/admin/schedules/:id', { preHandler: requirePermission('schedule.propose', 'schedule.publish') }, async (request) => {
    const { id } = request.params as { id: string }, body = zUpdateScheduleBody.parse(request.body), actorId = request.auth!.user.id;
    const found = await findPartitionAwareRecord<ShiftAssignment>(ctx.db, 'SHIFT_ASSIGNMENTS', id, body.work_date), before = found?.record;
    if (!found || !before) throw Errors.notFound('Không tìm thấy bản ghi phân ca');
    assertBranchAccess(request, resolveEmployeeBranchId(ctx, before.employee_id, before.branch_id));
    assertDateNotLockedByPayroll(ctx.db, before.work_date, 'chỉnh sửa ca làm việc');
    const origEmp = ctx.db.employees.get(before.employee_id) ?? ctx.db.employees.find((e) => e.employee_code === before.employee_id);
    if (before.status !== 'DRAFT') {
      assertApprovedShiftNoteOnlyPatch(before, body, origEmp?.id, origEmp?.employee_code);
      const updated = await found.store.update(id, body.version, { note: body.note ?? before.note }, actorId);
      await runBackgroundSideEffect(() => ctx.audit.record(auditContext(request), { action: 'schedule.update_note', entity: 'SHIFT_ASSIGNMENTS', entityId: id, before: { note: before.note }, after: { note: updated.note } }));
      emitScheduleRealtime(ctx, SocketEvents.SCHEDULE_PUBLISHED, { branchId: updated.branch_id, employeeIds: [updated.employee_id], kind: 'SHIFT_UPDATED', actorId });
      return sendSuccess(request, 'Đã cập nhật ghi chú phân ca thành công', mapShiftAssignment(updated, ctx));
    }
    if (body.work_date && body.work_date !== before.work_date) assertDateNotLockedByPayroll(ctx.db, body.work_date, 'chuyển ca làm việc sang ngày');
    const { version, employee_id: requestedEmpId, ...patch } = body;
    if (requestedEmpId && requestedEmpId !== before.employee_id && (!origEmp || (requestedEmpId !== origEmp.id && requestedEmpId !== origEmp.employee_code))) {
      throw Errors.fieldValidation('employee_id', 'INVALID_VALUE', 'Khi chỉnh sửa phân ca, không được phép thay đổi nhân sự đã phân công', requestedEmpId);
    }
    const targetDate = patch.work_date ?? before.work_date, nextShiftCode = patch.shift_code ?? before.shift_code;
    const nextDayType = patch.day_type ?? before.day_type, nextStatus = patch.status ?? before.status;
    const targetMk = resolveTargetMonthForRecord(ctx.db, 'SHIFT_ASSIGNMENTS', { work_date: targetDate }, targetDate);
    const [targetShiftStore, lvStore] = await Promise.all([getPartitionStore<ShiftAssignment>(ctx.db, 'SHIFT_ASSIGNMENTS', targetMk, actorId), getPartitionStore<LeaveRequest>(ctx.db, 'LEAVE_REQUESTS', targetMk, actorId)]);
    const effBranchId = resolveEmployeeBranchId(ctx, before.employee_id, before.branch_id), tpl = patch.shift_code ? findBranchShiftTemplate(ctx, patch.shift_code, origEmp?.branch_id ?? before.branch_id) : undefined;
    if ((patch.work_date && patch.work_date !== before.work_date) || (patch.shift_code && patch.shift_code !== before.shift_code)) assertShiftNotInPast(targetDate, nextDayType === 'OFF' ? '' : (tpl?.start_time ?? before.start_at));
    if (origEmp) {
      if (nextDayType !== 'OFF' && nextStatus !== 'ON_LEAVE') {
        const approvedLeave = lvStore.find((l) => (l.employee_id === origEmp.id || l.employee_id === origEmp.employee_code) && l.leave_date === targetDate && l.status === 'APPROVED');
        if (approvedLeave) throw Errors.fieldValidation('work_date', 'DUPLICATE_VALUE', `Nhân sự ${origEmp.full_name} (${origEmp.employee_code}) đã có đơn xin nghỉ OFF được duyệt trong ngày ${targetDate}, không thể xếp ca làm việc trùng ngày nghỉ.`, targetDate);
      }
      assertNoDuplicateOrOverlappingEmployeeShift(ctx, { emp: origEmp, workDate: targetDate, shiftCode: nextShiftCode, startAt: tpl?.start_time ?? before.start_at, endAt: tpl?.end_time ?? before.end_at, dayType: nextDayType, status: nextStatus, excludeId: id });
      if (nextDayType !== 'OFF') assertMaxShiftsPerDay(ctx, { emp: origEmp, workDate: targetDate, maxPerDay: getOperationSettings(ctx.db).maxShiftsPerDay, excludeIds: [id, before.linked_assignment_id].filter(Boolean) });
    }
    if (nextDayType !== 'OFF' && (nextStatus === 'PUBLISHED' || nextStatus === 'COMPLETED')) assertBranchShiftCapacityAvailable(ctx, { branchId: effBranchId, workDate: targetDate, shiftCode: nextShiftCode, excludeIds: [id, before.linked_assignment_id].filter(Boolean), isProbation: origEmp?.stage === 'PROBATION' || before.employee_stage === 'PROBATION' });
    const fullPatch = { ...patch, ...(tpl ? { start_at: tpl.start_time, end_at: tpl.end_time, shift_template_id: tpl.id } : {}), ...(patch.status === 'PUBLISHED' && !before.published_at ? { published_at: nowIso() } : {}) };
    let updated: ShiftAssignment;
    if (targetMk !== found.monthKey && targetShiftStore !== found.store) {
      if (before.version !== version) throw Errors.conflict(undefined, before.version);
      const { id: _id, version: _v, is_deleted: _d, created_at, created_by: _cb, updated_at: _ua, updated_by: _ub, ...baseData } = before;
      const existingTarget = targetShiftStore.all(true).find((r) => r.id === before.id);
      if (existingTarget) {
        if (existingTarget.is_deleted) await targetShiftStore.restore(existingTarget.id, existingTarget.version, actorId);
        const latest = targetShiftStore.get(existingTarget.id) ?? existingTarget;
        updated = await targetShiftStore.update(latest.id, latest.version, fullPatch, actorId);
      } else {
        updated = await targetShiftStore.insert({ ...baseData, ...fullPatch, id: before.id, created_at } as never, actorId);
      }
      try { await found.store.softDelete(id, version, actorId); }
      catch (err) { await targetShiftStore.softDelete(updated.id, updated.version, actorId).catch(() => undefined); throw err; }
      invalidateHistoricalShiftsCache(ctx.db);
    } else {
      updated = await found.store.update(id, version, fullPatch, actorId);
    }
    if (before.status === 'DRAFT' && updated.status === 'PUBLISHED') await applyProbationExtraApproval(ctx, updated, actorId);
    if (updated.status === 'COMPLETED') emitScheduleRealtime(ctx, SocketEvents.ATTENDANCE, { branchId: updated.branch_id, employeeIds: [updated.employee_id], kind: 'SHIFT_COMPLETED', actorId });
    if (before.status === 'DRAFT' && updated.status === 'PUBLISHED') queueScheduleShiftEmail(ctx, { empId: updated.employee_id, shiftLabel: tpl?.name ?? updated.shift_code, workDate: updated.work_date, startAt: updated.start_at, endAt: updated.end_at, branchId: updated.branch_id, code: `SHF-${updated.id.slice(0, 6)}` }, actorId);
    await runBackgroundSideEffect(async () => { await ensureSyncedNotifications(ctx); await ctx.audit.record(auditContext(request), { action: 'schedule.update', entity: 'SHIFT_ASSIGNMENTS', entityId: id, before: { shift_code: before.shift_code, status: before.status }, after: { shift_code: updated.shift_code, status: updated.status } }); });
    emitScheduleRealtime(ctx, SocketEvents.SCHEDULE_PUBLISHED, { branchId: updated.branch_id, employeeIds: [before.employee_id, updated.employee_id], kind: before.status === 'DRAFT' && updated.status === 'PUBLISHED' ? 'SHIFT_APPROVED' : 'SHIFT_UPDATED', message: before.status === 'DRAFT' && updated.status === 'PUBLISHED' ? `Ca làm ngày ${updated.work_date} đã được duyệt phát hành chính thức` : '', actorId });
    return sendSuccess(request, 'Cập nhật phân công ca làm việc thành công', mapShiftAssignment(updated, ctx));
  });

  app.delete('/api/admin/schedules/:id', { preHandler: requirePermission('schedule.propose', 'schedule.publish') }, async (request) => {
    const { id } = request.params as { id: string }, found = await findPartitionAwareRecord<ShiftAssignment>(ctx.db, 'SHIFT_ASSIGNMENTS', id), before = found?.record, rawBody = (request.body ?? {}) as { note?: string; reason?: string };
    if (!found || !before) throw Errors.notFound('Không tìm thấy bản ghi phân ca');
    const delNote = String(rawBody.note ?? rawBody.reason ?? '').trim(), actorId = request.auth!.user.id;
    assertBranchAccess(request, resolveEmployeeBranchId(ctx, before.employee_id, before.branch_id));
    assertDateNotLockedByPayroll(ctx.db, before.work_date, 'xóa ca làm việc');
    await found.store.update(id, before.version, { is_deleted: true, ...(delNote ? { note: mergeShiftDecisionNote(before.note, delNote, 'Từ chối') } : {}) }, actorId);
    invalidateHistoricalShiftsCache(ctx.db);
    if (before.status === 'DRAFT') await notifyDraftShiftsRejected(ctx, [before], delNote, actorId);
    await clearShiftAttendanceOnWorkflowOverride(ctx.db, before, actorId, delNote || 'Đã xóa phân công ca làm việc khỏi lịch');
    await runBackgroundSideEffect(async () => { await ensureSyncedNotifications(ctx); await ctx.audit.record(auditContext(request), { action: 'schedule.delete', entity: 'SHIFT_ASSIGNMENTS', entityId: id, before: { work_date: before.work_date, shift_code: before.shift_code }, ...(delNote ? { after: { reason: delNote } } : {}) }); });
    emitScheduleRealtime(ctx, SocketEvents.SCHEDULE_PUBLISHED, { branchId: before.branch_id, employeeIds: [before.employee_id], kind: 'SHIFT_DELETED', actorId });
    return sendSuccess(request, 'Đã xóa phân công ca làm việc', { id });
  });

  app.post('/api/admin/schedules/bulk-action', { preHandler: requirePermission('schedule.publish', 'schedule.propose') }, async (request) => {
    const body = zBulkScheduleBody.parse(request.body);
    const res = await executeScheduleBulkAction(ctx, request, body);
    return sendSuccess(request, body.action === 'DELETE' ? `Đã xóa ${res.processedCount} ca làm việc` : `Đã phát hành chính thức ${res.processedCount} ca làm việc`, res);
  });
}

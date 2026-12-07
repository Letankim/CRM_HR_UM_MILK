import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ADJUSTMENT_PUNCH_TYPE_LABELS, SYSTEM_CONFIG, isEmployeeRole, zListQueryBase, type AttendanceAdjustment, type AttendanceEvent, type ShiftAssignment } from '@umbm/shared';
import type { AppContext } from '../context.js';
import { Errors } from '../lib/errors.js';
import { paginateAndSort } from '../lib/list-query.js';
import { sendPaginated, sendSuccess } from '../lib/response.js';
import { dayjs, nowIso } from '../lib/time.js';
import { assertBranchAccess, auditContext, filterByBranch, requireAuth, requirePermission } from '../plugins/auth-context.js';
import { SocketEvents } from '../realtime/realtime.js';
import { queueAttendanceAdjustmentCreatedEmail, queueAttendanceAdjustmentDecidedEmails } from '../services/action-email-dispatcher.js';
import { runBackgroundSideEffect, tolerantWrite } from '../services/background-write.js';
import { findShiftAcrossPartitions } from '../services/data-partition-employee.helper.js';
import { collectPartitionRecordsSync } from '../services/notification-partition.helper.js';
import { ensureSyncedNotifications } from '../services/notification-sync.service.js';
import { findPartitionAwareRecord, getPartitionStore, insertPartitionAwareRecord, nextPartitionCode, resolveTargetMonthForRecord, updatePartitionAwareRecord } from '../services/partition-write-router.js';
import { recalculateOpenPeriods } from '../services/payroll-snapshot.service.js';
import { assertDateNotLockedByPayroll } from '../services/salary-profile.service.js';
import { applyApprovedAdjustmentToShift, assertNoDuplicateAdjustment } from '../services/shift-absent-scanner.js';
import { emitScheduleRealtime, resolveEmployeeBranchId, resolveShiftTimeDetails } from './account-employee-sync.js';
import { buildShiftFolderName, persistAttendancePhoto, queueAdjustmentPhotoDrivePatch } from './attendance-photo-storage.js';
import { findLinkedEmployeeForUser } from './employee-mapper.js';

const zCreateAdjustmentBody = z.object({
  employee_id: z.string().trim().optional().default(''), assignment_id: z.string().trim().optional().default(''), event_id: z.string().trim().optional().default(''),
  work_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Định dạng ngày YYYY-MM-DD'), shift_code: z.string().default('CA_SANG'),
  kind: z.enum(['FORGOT_CHECK_IN', 'FORGOT_CHECK_OUT', 'GPS_ERROR', 'CAMERA_ERROR', 'OTHER']).default('FORGOT_CHECK_OUT'),
  punch_type: z.enum(['CHECK_IN', 'CHECK_OUT', 'FULL_SHIFT'], { errorMap: () => ({ message: 'Loại phiếu phải là Lỗi Vào ca, Lỗi Ra ca hoặc Bù công cả ca' }) }).optional(),
  requested_check_in_at: z.string().default('07:00'), requested_check_out_at: z.string().default('12:00'), requested_hours: z.coerce.number().min(0.5).max(24).default(5),
  reason: z.string().trim().min(3, 'Vui lòng nhập lý do bổ sung / điều chỉnh công').max(300),
  evidence_photo_base64: z.string().max(12_000_000, 'Ảnh minh chứng quá lớn (tối đa khoảng 8MB)').optional().default(''),
  use_credit_points: z.boolean().optional().default(false), enforce_credit_points: z.boolean().optional().default(false), enforce_weekly_limit: z.boolean().optional().default(false),
});
const zDecideAdjustmentBody = z.object({
  version: z.coerce.number().int().min(1).optional(),
  action: z.enum(['STORE_CONFIRM', 'HR_APPROVE', 'HR_REJECT']).optional(),
  decision: z.enum(['APPROVED', 'REJECTED', 'STORE_CONFIRMED']).optional(),
  decision_reason: z.string().trim().max(300).optional().default(''),
});

const CREDIT_TAG = '[Sử dụng 100 điểm uy tín]';
const inferPunchType = (kind: string): 'CHECK_IN' | 'CHECK_OUT' | 'FULL_SHIFT' => (kind === 'FORGOT_CHECK_IN' ? 'CHECK_IN' : kind === 'FORGOT_CHECK_OUT' ? 'CHECK_OUT' : 'FULL_SHIFT');
const getWeekMonday = (d: string) => dayjs(d).subtract((dayjs(d).day() + 6) % 7, 'day').format('YYYY-MM-DD');

async function refundCreditPointsIfUsed(ctx: AppContext, adj: Pick<AttendanceAdjustment, 'punch_type' | 'reason' | 'employee_id'>, actorId: string) {
  if (adj.punch_type !== 'FULL_SHIFT' || !adj.reason.includes(CREDIT_TAG)) return;
  const emp = ctx.db.employees.get(adj.employee_id) ?? ctx.db.employees.find((e) => e.employee_code === adj.employee_id);
  if (!emp) return;
  const nextPts = Math.min(200, (emp.attendance_credit_points ?? 0) + SYSTEM_CONFIG.defaults.adjustmentFullShiftCreditCost);
  await ctx.db.employees.update(emp.id, emp.version, { attendance_credit_points: nextPts }, actorId);
}

export function mapAdjustmentRecord(ctx: AppContext, a: AttendanceAdjustment) {
  const emp = ctx.db.employees.get(a.employee_id) ?? ctx.db.employees.find((x) => x.employee_code === a.employee_id), branch = (emp ? ctx.db.branches.get(emp.branch_id) : undefined) ?? ctx.db.branches.get(a.branch_id);
  const photo = a.evidence_file_id && a.evidence_file_id !== 'demo_camera_selfie' ? (a.evidence_file_id.startsWith('data:image/') ? a.evidence_file_id : `/api/attendance/photos/${encodeURIComponent(a.evidence_file_id)}`) : null;
  return { ...a, ...resolveShiftTimeDetails(ctx, a.shift_code, a.assignment_id), branch_id: branch?.id ?? a.branch_id, employeeId: emp?.id ?? a.employee_id, employeeCode: emp?.employee_code ?? a.employee_id, employeeName: emp ? `${emp.full_name} (${emp.employee_code})` : a.employee_id, branchName: branch?.name ?? 'Chi nhánh', punchTypeLabel: ADJUSTMENT_PUNCH_TYPE_LABELS[a.punch_type], evidencePhotoUrl: photo };
}

export async function sweepExpiredAttendanceAdjustments(ctx: AppContext, actorId = 'system-cron') {
  const nowMs = Date.now(), expireMs = SYSTEM_CONFIG.defaults.adjustmentAutoRejectTtlMinutes * 60_000, retentionMs = 7 * 86_400_000;
  const autoRejectedIds: string[] = [], purgedRejectedIds: string[] = [];
  for (const adj of ctx.db.attendanceAdjustments.all()) {
    const createdMs = Date.parse(adj.created_at);
    if (adj.status === 'PENDING' && !Number.isNaN(createdMs) && nowMs - createdMs >= expireMs) {
      const reason = 'Tự động từ chối do quá hạn phê duyệt 30 phút';
      const updated = await tolerantWrite(() => {
        const cur = ctx.db.attendanceAdjustments.get(adj.id);
        if (!cur || cur.status !== 'PENDING') return Promise.resolve(null);
        return ctx.db.attendanceAdjustments.update(cur.id, cur.version, { status: 'REJECTED', hr_decision: 'REJECTED', decided_by: actorId, decided_at: nowIso(), decision_reason: reason, applied_to_record: false }, actorId);
      });
      if (!updated) continue;
      await tolerantWrite(() => refundCreditPointsIfUsed(ctx, adj, actorId));
      autoRejectedIds.push(adj.id);
      const emp = ctx.db.employees.get(adj.employee_id) ?? ctx.db.employees.find((e) => e.employee_code === adj.employee_id);
      if (emp?.user_id) ctx.realtime()?.toUser(emp.user_id, SocketEvents.NOTIFICATION, { kind: 'ADJUSTMENT_DECIDED', entityId: adj.id, branchId: adj.branch_id, title: `Phiếu bổ sung công (${adj.adjustment_code}) quá hạn 30 phút`, summary: reason, link: '/nv/cong' });
    } else if (adj.status === 'REJECTED') {
      const decidedMs = Date.parse(adj.decided_at || adj.updated_at || adj.created_at);
      if (!Number.isNaN(decidedMs) && nowMs - decidedMs >= retentionMs) {
        const deleted = await tolerantWrite(() => {
          const cur = ctx.db.attendanceAdjustments.get(adj.id);
          if (!cur || cur.status !== 'REJECTED') return Promise.resolve(null);
          return ctx.db.attendanceAdjustments.softDelete(cur.id, cur.version, actorId);
        });
        if (deleted) purgedRejectedIds.push(adj.id);
      }
    }
  }
  if (autoRejectedIds.length > 0) await ensureSyncedNotifications(ctx).catch(() => undefined);
  return { auto_rejected_count: autoRejectedIds.length, purged_rejected_count: purgedRejectedIds.length, auto_rejected_ids: autoRejectedIds, purged_rejected_ids: purgedRejectedIds };
}

export function registerAttendanceAdjustmentRoutes(app: FastifyInstance, ctx: AppContext): void {
  const handleGetAdjustments = async (request: Parameters<typeof sendPaginated>[0]) => {
    const query = zListQueryBase.extend({ branch_id: z.string().trim().optional(), status: z.string().trim().optional() }).parse(request.query ?? {});
    const activeMonth = ctx.db.partitionMonth, permsQ = request.auth!.permissions;
    const canReadAllAdj = permsQ.has('attendance.read') || permsQ.has('adjustment.approve') || permsQ.has('attendance.confirm');
    let scoped = filterByBranch(request, ctx.db.attendanceAdjustments.all(), (a) => resolveEmployeeBranchId(ctx, a.employee_id, a.branch_id));
    if (!canReadAllAdj) {
      const myEmp = findLinkedEmployeeForUser(request.auth!.user, ctx);
      scoped = myEmp ? scoped.filter((a) => a.employee_id === myEmp.id || a.employee_id === myEmp.employee_code) : [];
    }
    if (activeMonth) scoped = scoped.filter((a) => !a.work_date || resolveTargetMonthForRecord(ctx.db, 'ATTENDANCE_ADJUSTMENTS', { work_date: a.work_date, assignment_id: a.assignment_id }, a.work_date) === activeMonth);
    const mapped = scoped.map((a) => mapAdjustmentRecord(ctx, a)).filter((a) => (!query.branch_id || query.branch_id === 'ALL' || a.branch_id === query.branch_id) && (!query.status || query.status === 'ALL' || a.status === query.status));
    return sendPaginated(request, 'Lấy danh sách phiếu bổ sung và điều chỉnh công thành công', paginateAndSort(mapped, { page: query.page, perPage: query.per_page, sortBy: query.sort_by, sortOrder: query.sort_order, defaultSortBy: 'created_at', defaultSortOrder: 'desc', allowedSortFields: ['created_at', 'work_date', 'status'], q: query.q, searchExtractor: (i) => [i.adjustment_code, i.employeeCode, i.employeeName, i.reason, i.work_date], filters: { branch_id: query.branch_id, status: query.status } }));
  };
  const perms = requirePermission('attendance.read', 'adjustment.approve', 'attendance.confirm', 'self.adjustment');
  app.get('/api/admin/attendance/adjustments', { preHandler: perms }, handleGetAdjustments);
  app.get('/api/admin/attendance-adjustments', { preHandler: perms }, handleGetAdjustments);

  const handleCreateAdjustment = async (request: Parameters<typeof sendSuccess>[0], reply: { code: (c: number) => unknown }) => {
    const body = zCreateAdjustmentBody.parse(request.body), caller = request.auth!.user, callerPerms = request.auth!.permissions;
    const isMeRoute = request.url.startsWith('/api/me/');
    const emp = (body.employee_id ? (ctx.db.employees.get(body.employee_id) ?? ctx.db.employees.find((e) => e.employee_code === body.employee_id)) : undefined)
      ?? ctx.db.employees.find((e) => e.user_id === caller.id || Boolean(caller.employee_id && (e.id === caller.employee_id || e.employee_code === caller.employee_id)));
    if (!emp) throw Errors.fieldValidation('employee_id', 'INVALID_VALUE', 'Không tìm thấy nhân sự', body.employee_id);
    const isSelfEmp = emp.user_id === caller.id || Boolean(caller.employee_id && (emp.id === caller.employee_id || emp.employee_code === caller.employee_id));
    if (!isSelfEmp && (isMeRoute || isEmployeeRole(caller.role) || (!callerPerms.has('attendance.confirm') && !callerPerms.has('adjustment.approve')))) {
      throw Errors.forbidden('Bạn không được phép tạo phiếu bổ sung công cho nhân sự khác');
    }
    const punchType = body.punch_type ?? inferPunchType(body.kind);
    const hasEvidence = /^data:image\/[a-zA-Z0-9.+-]+;base64,/.test(body.evidence_photo_base64);
    if (isSelfEmp && isEmployeeRole(caller.role) && !hasEvidence) throw Errors.fieldValidation('evidence_photo_base64', 'REQUIRED_FIELD', 'Vui lòng chụp ảnh trực tiếp hoặc tải ảnh minh chứng từ máy để HR xem xét phiếu lỗi chấm công / bổ sung công', '');
    const hintMonth = resolveTargetMonthForRecord(ctx.db, 'ATTENDANCE_ADJUSTMENTS', { work_date: body.work_date, assignment_id: body.assignment_id }, body.work_date);
    const shiftStoreForMonth = await getPartitionStore<ShiftAssignment>(ctx.db, 'SHIFT_ASSIGNMENTS', hintMonth, caller.id);
    const matchedShift = (body.assignment_id ? (await findShiftAcrossPartitions(ctx, body.assignment_id, body.work_date)) : undefined)
      ?? shiftStoreForMonth.find((a) => (a.employee_id === emp.id || a.employee_id === emp.employee_code) && a.work_date === body.work_date && a.shift_code === body.shift_code)
      ?? ctx.db.shiftAssignments.find((a) => (a.employee_id === emp.id || a.employee_id === emp.employee_code) && a.work_date === body.work_date && a.shift_code === body.shift_code);
    const effectiveBranchId = resolveEmployeeBranchId(ctx, emp.id, matchedShift?.branch_id || emp.branch_id);
    assertBranchAccess(request, effectiveBranchId);
    const workDate = matchedShift?.work_date ?? body.work_date, shiftCode = matchedShift?.shift_code ?? body.shift_code;
    assertDateNotLockedByPayroll(ctx.db, workDate, 'tạo phiếu bổ sung công');
    const targetMonth = resolveTargetMonthForRecord(ctx.db, 'ATTENDANCE_ADJUSTMENTS', { work_date: workDate, assignment_id: matchedShift?.id ?? body.assignment_id }, workDate);
    const targetAdjStore = await getPartitionStore<AttendanceAdjustment>(ctx.db, 'ATTENDANCE_ADJUSTMENTS', targetMonth, caller.id);
    assertNoDuplicateAdjustment(ctx.db, emp, matchedShift?.id ?? body.assignment_id, workDate, shiftCode, punchType, targetAdjStore);
    if (body.enforce_weekly_limit || isMeRoute) {
      const weekMonday = getWeekMonday(workDate), weekExisting = collectPartitionRecordsSync<AttendanceAdjustment>(ctx.db, 'ATTENDANCE_ADJUSTMENTS').filter((a) => (a.employee_id === emp.id || a.employee_id === emp.employee_code) && a.status !== 'REJECTED' && getWeekMonday(a.work_date) === weekMonday);
      if (weekExisting.length >= SYSTEM_CONFIG.defaults.adjustmentWeeklyMaxCount) throw Errors.badRequest(`Mỗi nhân viên chỉ được gửi tối đa ${SYSTEM_CONFIG.defaults.adjustmentWeeklyMaxCount} phiếu bổ sung công trong 1 tuần (tuần bắt đầu ${weekMonday})`);
    }
    const shouldUseCredit = (isMeRoute || body.use_credit_points === true || body.enforce_credit_points === true) && punchType === 'FULL_SHIFT';
    let finalReason = body.reason, deductedCredit = false;
    if (shouldUseCredit) {
      const costPts = SYSTEM_CONFIG.defaults.adjustmentFullShiftCreditCost, curPts = emp.attendance_credit_points ?? 0;
      if (curPts < costPts) throw Errors.badRequest(`Bạn cần tối thiểu ${costPts} điểm tích lũy chuyên cần để gửi phiếu bù công cả ngày (hiện có ${curPts} điểm)`);
      if (!finalReason.includes(CREDIT_TAG)) finalReason = `${finalReason} ${CREDIT_TAG}`.slice(0, 300);
    }
    const shiftStart = matchedShift?.start_at || body.requested_check_in_at, shiftEnd = matchedShift?.end_at || body.requested_check_out_at, shiftHours = matchedShift?.scheduled_hours || body.requested_hours;
    const meta = resolveShiftTimeDetails(ctx, shiftCode, matchedShift?.id ?? '', effectiveBranchId);
    const evidence = hasEvidence ? await persistAttendancePhoto(ctx, { base64: body.evidence_photo_base64, employeeCode: emp.employee_code, checkType: 'EVIDENCE', workDate, shiftFolder: buildShiftFolderName(meta.shiftLabel, shiftCode, shiftStart, shiftEnd), rootFolder: 'EVIDENCE' }) : null;
    if (shouldUseCredit) { await ctx.db.employees.update(emp.id, emp.version, { attendance_credit_points: (emp.attendance_credit_points ?? 0) - SYSTEM_CONFIG.defaults.adjustmentFullShiftCreditCost }, caller.id); deductedCredit = true; }
    const created = await insertPartitionAwareRecord<AttendanceAdjustment>(ctx.db, 'ATTENDANCE_ADJUSTMENTS', {
      adjustment_code: nextPartitionCode(targetAdjStore, 'ADJ-', 'adjustment_code'), event_id: body.event_id, assignment_id: matchedShift?.id ?? body.assignment_id, employee_id: emp.id, branch_id: effectiveBranchId,
      work_date: workDate, shift_code: shiftCode, kind: body.kind, punch_type: punchType, requested_time: punchType === 'CHECK_IN' ? shiftStart : shiftEnd,
      requested_check_in_at: punchType === 'CHECK_OUT' ? shiftStart : (body.requested_check_in_at || shiftStart), requested_check_out_at: punchType === 'CHECK_IN' ? shiftEnd : (body.requested_check_out_at || shiftEnd), requested_hours: shiftHours,
      reason: finalReason, evidence_file_id: evidence?.fileId ?? '', exception_source: isSelfEmp ? 'EMPLOYEE' : 'MANAGER', status: 'PENDING', store_confirmed_by: '', store_confirmed_at: '', store_note: '', hr_decision: 'PENDING', decided_by: '', decision_reason: '', decided_at: '', record_id: '', applied_to_record: false,
    }, workDate, caller.id).catch(async (err) => { if (deductedCredit) await refundCreditPointsIfUsed(ctx, { punch_type: punchType, reason: finalReason, employee_id: emp.id }, caller.id).catch(() => undefined); throw err; });
    evidence?.syncDrive?.(async (driveFileId) => { queueAdjustmentPhotoDrivePatch(ctx, created.id, driveFileId); });
    queueAttendanceAdjustmentCreatedEmail(ctx, created, caller.id);
    const reqAuditCtx = auditContext(request);
    emitScheduleRealtime(ctx, SocketEvents.ATTENDANCE, { branchId: effectiveBranchId, employeeIds: [emp.id], kind: 'ADJUSTMENT_CREATED', message: `${emp.full_name} (${emp.employee_code}) vừa gửi ${ADJUSTMENT_PUNCH_TYPE_LABELS[punchType].toLowerCase()} ${created.adjustment_code} chờ duyệt`, actorId: caller.id });
    await runBackgroundSideEffect(async () => {
      await ensureSyncedNotifications(ctx);
      await ctx.audit.record(reqAuditCtx, { action: 'attendance.adjustment.create', entity: 'ATTENDANCE_ADJUSTMENTS', entityId: created.id, after: { adjustment_code: created.adjustment_code, assignment_id: created.assignment_id, punch_type: created.punch_type, has_evidence: Boolean(evidence) } });
    });
    return reply.code(201), sendSuccess(request, `Đã gửi phiếu ${ADJUSTMENT_PUNCH_TYPE_LABELS[punchType].toLowerCase()} kèm minh chứng — chờ HR phê duyệt`, mapAdjustmentRecord(ctx, created));
  };
  app.post('/api/admin/attendance/adjustments', { preHandler: requireAuth() }, handleCreateAdjustment);
  app.post('/api/admin/attendance-adjustments', { preHandler: requireAuth() }, handleCreateAdjustment);
  app.post('/api/me/attendance-adjustments', { preHandler: requireAuth() }, handleCreateAdjustment);

  const handleDecideAdjustment = async (request: Parameters<typeof sendSuccess>[0]) => {
    const { id } = request.params as { id: string }, body = zDecideAdjustmentBody.parse(request.body);
    const foundBefore = await findPartitionAwareRecord<AttendanceAdjustment>(ctx.db, 'ATTENDANCE_ADJUSTMENTS', id);
    const before = foundBefore?.record ?? ctx.db.attendanceAdjustments.get(id);
    if (!before) throw Errors.notFound('Phiếu bổ sung công', id);
    if (before.status === 'APPROVED' || before.status === 'REJECTED') throw Errors.badRequest('Phiếu bổ sung công này đã được xử lý trước đó');
    assertBranchAccess(request, resolveEmployeeBranchId(ctx, before.employee_id, before.branch_id));
    assertDateNotLockedByPayroll(ctx.db, before.work_date, 'xử lý phiếu bổ sung công');
    const actorId = request.auth!.user.id, callerEmp = findLinkedEmployeeForUser(request.auth!.user, ctx);
    const action = body.action ?? (body.decision === 'STORE_CONFIRMED' ? 'STORE_CONFIRM' : body.decision === 'APPROVED' ? 'HR_APPROVE' : 'HR_REJECT');
    if (action !== 'STORE_CONFIRM' && !request.auth!.permissions.has('adjustment.approve')) throw Errors.forbidden('Chỉ HR mới có quyền phê duyệt hoặc từ chối phiếu bổ sung công');
    if (request.auth!.user.role !== 'ADMIN' && callerEmp && (before.employee_id === callerEmp.id || before.employee_id === callerEmp.employee_code)) throw Errors.forbidden('Không thể tự xác nhận hoặc phê duyệt phiếu bổ sung công của chính mình');
    const patch = action === 'STORE_CONFIRM' ? { status: 'STORE_CONFIRMED' as const, store_confirmed_by: actorId, store_confirmed_at: nowIso(), store_note: body.decision_reason } : action === 'HR_APPROVE' ? { status: 'APPROVED' as const, hr_decision: 'APPROVED', decided_by: actorId, decision_reason: body.decision_reason, decided_at: nowIso(), applied_to_record: true } : { status: 'REJECTED' as const, hr_decision: 'REJECTED', decided_by: actorId, decision_reason: body.decision_reason, decided_at: nowIso(), applied_to_record: false };
    const updated = await updatePartitionAwareRecord<AttendanceAdjustment>(ctx.db, 'ATTENDANCE_ADJUSTMENTS', id, body.version ?? before.version, patch, before.work_date, actorId);
    if (action === 'HR_REJECT') await refundCreditPointsIfUsed(ctx, before, actorId);
    if (action === 'HR_APPROVE') {
      const m = resolveTargetMonthForRecord(ctx.db, 'ATTENDANCE_EVENTS', { work_date: before.work_date, assignment_id: before.assignment_id }, before.work_date);
      await Promise.all([getPartitionStore<ShiftAssignment>(ctx.db, 'SHIFT_ASSIGNMENTS', m, actorId), getPartitionStore<AttendanceEvent>(ctx.db, 'ATTENDANCE_EVENTS', m, actorId)]);
      await applyApprovedAdjustmentToShift(ctx.db, id, actorId);
      const emp = ctx.db.employees.get(updated.employee_id) ?? ctx.db.employees.find((x) => x.employee_code === updated.employee_id);
      const eventStore = await getPartitionStore<AttendanceEvent>(ctx.db, 'ATTENDANCE_EVENTS', m, actorId);
      const shiftEvents = eventStore.filter((e) => (updated.assignment_id && e.assignment_id === updated.assignment_id) || ((e.employee_id === updated.employee_id || Boolean(emp && (e.employee_id === emp.id || e.employee_id === emp.employee_code))) && e.work_date === updated.work_date && e.shift_code === updated.shift_code));
      for (const ev of shiftEvents) {
        const clearLateMins = before.punch_type === 'CHECK_IN' && ev.type === 'CHECK_IN' && (ev.late_minutes ?? 0) > 0;
        if ((ev.late_fine_vnd ?? 0) > 0 || (ev.late_fine_tier && ev.late_fine_tier !== 'NONE') || clearLateMins) {
          await updatePartitionAwareRecord(ctx.db, 'ATTENDANCE_EVENTS', ev.id, ev.version, { late_fine_vnd: 0, late_fine_tier: 'NONE', ...(before.punch_type === 'CHECK_IN' && ev.type === 'CHECK_IN' ? { late_minutes: 0 } : {}) }, ev.work_date, actorId);
        }
      }
    }
    queueAttendanceAdjustmentDecidedEmails(ctx, updated, action, actorId);
    const reqAuditCtx = auditContext(request);
    emitScheduleRealtime(ctx, SocketEvents.ATTENDANCE, { branchId: before.branch_id, employeeIds: [before.employee_id], kind: action === 'STORE_CONFIRM' ? 'ADJUSTMENT_STORE_CONFIRMED' : 'ADJUSTMENT_DECIDED', message: `Phiếu bổ sung công ${updated.adjustment_code} ngày ${updated.work_date} đã ${action === 'STORE_CONFIRM' ? 'được Cửa hàng xác nhận' : action === 'HR_APPROVE' ? 'được HR phê duyệt' : 'bị từ chối'}`, actorId });
    await runBackgroundSideEffect(async () => {
      if (action === 'HR_APPROVE') await recalculateOpenPeriods(ctx, actorId);
      await ensureSyncedNotifications(ctx);
      await ctx.audit.record(reqAuditCtx, { action: 'attendance.adjustment.decide', entity: 'ATTENDANCE_ADJUSTMENTS', entityId: id, before: { status: before.status }, after: { status: updated.status, hr_decision: updated.hr_decision } });
    });
    const approvedMsg = before.punch_type === 'CHECK_IN' ? 'Đã phê duyệt minh chứng — ghi nhận Vào ca thành công' : before.punch_type === 'CHECK_OUT' ? 'Đã phê duyệt minh chứng — ghi nhận Ra ca, ca làm việc hoàn thành' : 'Đã phê duyệt phiếu bổ sung công và cập nhật trạng thái hoàn thành ca làm việc';
    return sendSuccess(request, action === 'STORE_CONFIRM' ? 'Cửa hàng đã xác nhận phiếu bổ sung công để chuyển HR duyệt' : action === 'HR_APPROVE' ? approvedMsg : 'Đã từ chối phiếu bổ sung công', mapAdjustmentRecord(ctx, updated));
  };
  const decidePerms = requirePermission('attendance.confirm', 'adjustment.approve');
  app.post('/api/admin/attendance/adjustments/:id/decide', { preHandler: decidePerms }, handleDecideAdjustment);
  app.post('/api/admin/attendance-adjustments/:id/decision', { preHandler: decidePerms }, handleDecideAdjustment);

  const handleAutoExpire = async (request: Parameters<typeof sendSuccess>[0]) => {
    const res = await sweepExpiredAttendanceAdjustments(ctx, request.auth!.user.id);
    return sendSuccess(request, `Đã quét tự động từ chối ${res.auto_rejected_count} phiếu quá hạn 30 phút và dọn dẹp ${res.purged_rejected_count} phiếu quá 7 ngày`, res);
  };
  app.post('/api/admin/attendance-adjustments/auto-expire', { preHandler: decidePerms }, handleAutoExpire);
  app.post('/api/admin/attendance/adjustments/auto-expire', { preHandler: decidePerms }, handleAutoExpire);
}

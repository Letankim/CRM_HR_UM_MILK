import type { FastifyRequest } from 'fastify';
import { isEmployeeRole, SYSTEM_CONFIG, type AttendanceAdjustment, type AttendanceEvent, type Branch, type Employee, type ShiftAssignment } from '@umbm/shared';
import type { AppContext } from '../context.js';
import { AppError, Errors } from '../lib/errors.js';
import { assertBranchAccess } from '../plugins/auth-context.js';
import { readPartitionRegistry } from '../services/data-partition-helpers.js';
import { getCachedPartitionStore } from '../services/partition-write-router.js';
import { assertDateNotLockedByPayroll } from '../services/salary-profile.service.js';
import { resolveLocalPhotoDriveAlias } from './attendance-photo-storage.js';

export function assertAttendanceCheckEligible(
  ctx: AppContext,
  request: FastifyRequest,
  params: {
    assign: ShiftAssignment;
    branch: Branch;
    empRecord: Employee;
    checkType: 'CHECK_IN' | 'CHECK_OUT';
    existingEvents: AttendanceEvent[];
    isSupportShift: boolean;
    photoBase64: string;
    pinkRatioPercent?: number;
  },
): { isEmpRole: boolean; alreadyCredited: boolean } {
  const { assign, branch, empRecord, checkType, existingEvents, isSupportShift, photoBase64, pinkRatioPercent } = params;
  const user = request.auth!.user, isEmpRole = isEmployeeRole(user.role);
  const myEmp = ctx.db.employees.find((e) => e.user_id === user.id || Boolean(user.employee_id && (e.employee_code === user.employee_id || e.id === user.employee_id)));
  if (!myEmp || (assign.employee_id !== myEmp.id && assign.employee_id !== myEmp.employee_code)) {
    throw Errors.forbidden('Ca làm việc này không thuộc lịch đăng ký / phân công của bạn, không được phép điểm danh');
  }
  const myBranch = ctx.db.branches.get(myEmp.branch_id) ?? ctx.db.branches.find((b) => b.code === myEmp.branch_id);
  if ((!myBranch || myBranch.id !== branch.id) && !isSupportShift) {
    throw Errors.forbidden(`Bạn thuộc chi nhánh "${myBranch?.name ?? myEmp.branch_id}", chỉ được phép Vào/Ra ca tại đúng chi nhánh trực thuộc của mình`);
  }
  assertDateNotLockedByPayroll(ctx.db, assign.work_date, 'chấm công Vào/Ra ca');

  const hasIn = existingEvents.some((e) => e.type === 'CHECK_IN'), hasOut = existingEvents.some((e) => e.type === 'CHECK_OUT');
  if (checkType === 'CHECK_IN' && hasIn) throw Errors.badRequest('Ca làm việc này đã được điểm danh vào ca rồi');
  if (checkType === 'CHECK_OUT' && !hasIn) throw Errors.badRequest('Vui lòng điểm danh vào ca trước khi điểm danh ra ca');
  if (checkType === 'CHECK_OUT' && hasOut) throw Errors.badRequest('Ca làm việc này đã được điểm danh ra ca rồi');

  if (ctx.env.NODE_ENV !== 'test' && isEmpRole) {
    const b64Part = photoBase64.includes(';base64,') ? photoBase64.split(';base64,')[1] ?? '' : photoBase64;
    if (Buffer.from(b64Part.replace(/\s+/g, ''), 'base64').length <= 64) {
      throw Errors.fieldValidation('photo_base64', 'INVALID_FORMAT', 'Vui lòng chụp ảnh khuôn mặt trực tiếp hợp lệ từ Camera', '');
    }
    if (empRecord.stage === 'OFFICIAL' && pinkRatioPercent === undefined) {
      throw Errors.fieldValidation('pink_ratio_percent', 'REQUIRED_FIELD', 'Thiếu chỉ số nhận diện đồng phục áo hồng khi chấm công nhân sự chính thức', null);
    }
  }
  if (empRecord.stage === 'OFFICIAL' && pinkRatioPercent !== undefined && pinkRatioPercent < SYSTEM_CONFIG.defaults.pinkUniformMinRatioPercent) {
    throw new AppError(400, 'BUSINESS_RULE_VIOLATION', `Tỷ lệ nhận diện đồng phục áo hồng (${pinkRatioPercent}%) chưa đạt ngưỡng tối thiểu ${SYSTEM_CONFIG.defaults.pinkUniformMinRatioPercent}% khung hình theo quy định nhân sự chính thức`);
  }
  return { isEmpRole, alreadyCredited: existingEvents.some((e) => e.type === 'CHECK_OUT' && e.result === 'VALID') };
}

export function assertPhotoFileAuthorized(ctx: AppContext, request: FastifyRequest, rawFileId: string): void {
  const candidates = new Set<string>([rawFileId]);
  const aliased = resolveLocalPhotoDriveAlias(rawFileId);
  if (aliased) candidates.add(aliased);
  const regMonths = readPartitionRegistry(ctx.db).map((r) => r.monthKey);
  const allMonths = Array.from(new Set([ctx.db.partitionMonth, ...regMonths, '']));

  let matchedBranchId = '', matchedEmpId = '';
  for (const mk of allMonths) {
    const evStore = getCachedPartitionStore<AttendanceEvent>(ctx.db, 'ATTENDANCE_EVENTS', mk) ?? (mk === ctx.db.partitionMonth ? ctx.db.attendanceEvents : undefined);
    const ev = evStore?.find((e) => candidates.has(e.photo_drive_file_id));
    if (ev) { matchedBranchId = ev.branch_id; matchedEmpId = ev.employee_id; break; }
    const adjStore = getCachedPartitionStore<AttendanceAdjustment>(ctx.db, 'ATTENDANCE_ADJUSTMENTS', mk) ?? (mk === ctx.db.partitionMonth ? ctx.db.attendanceAdjustments : undefined);
    const adj = adjStore?.find((a) => candidates.has(a.evidence_file_id));
    if (adj) { matchedBranchId = adj.branch_id; matchedEmpId = adj.employee_id; break; }
  }
  if (!matchedEmpId) throw Errors.notFound('Ảnh điểm danh trên Google Drive', rawFileId);
  const user = request.auth!.user;
  if (isEmployeeRole(user.role)) {
    const myEmp = ctx.db.employees.find((e) => e.user_id === user.id || Boolean(user.employee_id && (e.employee_code === user.employee_id || e.id === user.employee_id)));
    if (!myEmp || (matchedEmpId !== myEmp.id && matchedEmpId !== myEmp.employee_code)) throw Errors.forbidden('Không có quyền xem ảnh chấm công của nhân sự khác');
  } else if (matchedBranchId) {
    assertBranchAccess(request, matchedBranchId);
  }
}

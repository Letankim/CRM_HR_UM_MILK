import { OPERATION_SETTING_KEYS } from '@umbm/shared';
import type { FastifyRequest } from 'fastify';
import type { AppContext } from '../context.js';
import { Errors } from '../lib/errors.js';
import { resolvePayrollAliasPair } from '../services/payroll-media-storage.js';
import { findAllLinkedEmployeesForUser } from './employee-mapper.js';

export function assertPayrollMediaAccess(ctx: AppContext, request: FastifyRequest, fileId: string): void {
  const clean = fileId.trim();
  if (!clean || /^(?:data:|https?:|drive:\/\/)/i.test(clean) || clean.includes('/') || clean.includes('\\')) {
    throw Errors.notFound('Hình ảnh chữ ký / mã QR trên Google Drive', fileId);
  }
  const actor = request.auth!.user;
  const perms = request.auth!.permissions;
  const candidates = new Set(resolvePayrollAliasPair(clean));

  const bankQrEmps = ctx.db.employees.all(true).filter((e) => e.bank_qr_file_id && candidates.has(e.bank_qr_file_id));
  const isPaymentQr = ctx.db.payments.all(true).some((p) => p.evidence_file_id && candidates.has(p.evidence_file_id));
  if (clean.includes('_bankqr_') || bankQrEmps.length > 0 || isPaymentQr) {
    const myEmpIds = new Set(findAllLinkedEmployeesForUser(actor, ctx).map((e) => e.id));
    const isOwnQr = bankQrEmps.some((e) => myEmpIds.has(e.id));
    if (!isOwnQr && actor.role !== 'FINANCE') {
      throw Errors.forbidden('Chỉ vai trò Kế toán mới được phép xem và quét Mã QR Ngân hàng của nhân sự');
    }
    return;
  }

  const settingKeys = new Set<string>([
    OPERATION_SETTING_KEYS.PAYROLL_ADMIN_SIGNATURE_FILE_ID,
    OPERATION_SETTING_KEYS.PAYROLL_FINANCE_SIGNATURE_FILE_ID,
  ]);
  const inSettings = ctx.db.systemSettings.all(true).some((s) => settingKeys.has(s.key) && candidates.has(s.value.trim()));
  const inPeriods = ctx.db.payPeriods.all(true).some(
    (p) => (p.admin_signature_file_id && candidates.has(p.admin_signature_file_id)) || (p.finance_signature_file_id && candidates.has(p.finance_signature_file_id)),
  );
  const inPayslipOfficial = ctx.db.payslips.all(true).some(
    (s) => (s.admin_signature_file_id && candidates.has(s.admin_signature_file_id)) || (s.finance_signature_file_id && candidates.has(s.finance_signature_file_id)),
  );
  if (inSettings || inPeriods || inPayslipOfficial) return;

  const matchedEmpSlips = ctx.db.payslips.all(true).filter((s) => s.employee_signature_file_id && candidates.has(s.employee_signature_file_id));
  if (matchedEmpSlips.length > 0) {
    const canSeeAllPayslips = (['payroll.read', 'payroll.manage', 'payroll.publish', 'payroll.pay', 'system.config'] as const).some((p) => perms.has(p));
    if (canSeeAllPayslips) return;
    const myEmpKeys = new Set(findAllLinkedEmployeesForUser(actor, ctx).flatMap((e) => [e.id, e.employee_code]));
    if (matchedEmpSlips.some((s) => myEmpKeys.has(s.employee_id))) return;
    throw Errors.forbidden('Bạn không có quyền xem chữ ký xác nhận phiếu lương của nhân sự khác');
  }

  throw Errors.notFound('Hình ảnh chữ ký / mã QR trên Google Drive', fileId);
}

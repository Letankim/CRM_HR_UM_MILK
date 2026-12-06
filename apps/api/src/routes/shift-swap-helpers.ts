import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { SHIFT_SWAP_KIND_LABELS, SHIFT_SWAP_STATUS_LABELS, SYSTEM_CONFIG, type Branch, type ShiftSwap } from '@umbm/shared';
import type { AppContext } from '../context.js';
import { Errors } from '../lib/errors.js';
import { sendSuccess } from '../lib/response.js';
import { assertBranchAccess, auditContext, requirePermission } from '../plugins/auth-context.js';
import { SocketEvents } from '../realtime/realtime.js';
import { findPartitionAwareRecord, updatePartitionAwareRecord } from '../services/partition-write-router.js';
import { recalculateOpenPeriods } from '../services/payroll-snapshot.service.js';
import { assertDateNotLockedByPayroll } from '../services/salary-profile.service.js';
import { auditOutOfWeekSwaps as auditOutOfWeekSwapsCore } from '../services/shift-swap-audit.service.js';
import { emitScheduleRealtime, resolveEmployeeBranchId, resolveShiftTimeDetails } from './account-employee-sync.js';

export const zDecideSwapBody = z.object({
  version: z.coerce.number().int().min(1, 'Phiên bản bản ghi không hợp lệ'),
  decision: z.enum(['APPROVED', 'REJECTED']),
  decision_reason: z.string().trim().max(300, 'Ghi chú phê duyệt tối đa 300 ký tự').optional().default(''),
  allowance_eligible: z.boolean({ invalid_type_error: 'Trạng thái tính phụ cấp đổi ca không hợp lệ' }).optional(),
  allowance_amount_vnd: z.coerce
    .number({ invalid_type_error: 'Số tiền phụ cấp đổi ca phải là số hợp lệ' })
    .int('Số tiền phụ cấp đổi ca phải là số nguyên')
    .min(0, 'Số tiền phụ cấp đổi ca không được âm')
    .max(5_000_000, 'Số tiền phụ cấp đổi ca không vượt quá 5.000.000 đ')
    .optional(),
});

export const zUpdateSwapAllowanceBody = z.object({
  version: z.coerce.number().int().min(1, 'Phiên bản bản ghi không hợp lệ'),
  allowance_eligible: z.boolean({
    required_error: 'Vui lòng chọn trạng thái tính phụ cấp đổi ca',
    invalid_type_error: 'Trạng thái tính phụ cấp đổi ca không hợp lệ',
  }),
  allowance_amount_vnd: z.coerce
    .number({ invalid_type_error: 'Số tiền phụ cấp đổi ca phải là số hợp lệ' })
    .int('Số tiền phụ cấp đổi ca phải là số nguyên')
    .min(0, 'Số tiền phụ cấp đổi ca không được âm')
    .max(5_000_000, 'Số tiền phụ cấp đổi ca không vượt quá 5.000.000 đ')
    .optional(),
  decision_reason: z.string().trim().max(300, 'Ghi chú tối đa 300 ký tự').optional(),
});

export function resolveSwapAllowance(opts: {
  decision: 'APPROVED' | 'REJECTED';
  allowance_eligible?: boolean;
  allowance_amount_vnd?: number;
}): { allowance_eligible: boolean; allowance_amount_vnd: number } {
  if (opts.decision !== 'APPROVED') {
    return { allowance_eligible: false, allowance_amount_vnd: 0 };
  }
  const ticked = opts.allowance_eligible ?? true;
  const raw = opts.allowance_amount_vnd ?? SYSTEM_CONFIG.defaults.shiftSwapAllowanceVnd;
  const amount = ticked ? Math.max(0, Math.round(raw)) : 0;
  return {
    allowance_eligible: ticked && amount > 0,
    allowance_amount_vnd: amount,
  };
}

export function formatSwapAllowanceSummary(s: Pick<ShiftSwap, 'status' | 'kind' | 'allowance_eligible' | 'allowance_amount_vnd'>): string {
  if (s.status === 'APPROVED') {
    const amt = s.allowance_eligible ? Math.max(0, Math.round(Number(s.allowance_amount_vnd ?? 0))) : 0;
    return s.allowance_eligible && amt > 0 ? `+${amt.toLocaleString('vi-VN')} đ` : 'Không phụ cấp (0 đ)';
  }
  if (s.status === 'REJECTED' || s.status === 'PEER_DECLINED' || s.status === 'CANCELLED' || s.kind === 'SWAP') return 'Không áp dụng';
  const def = SYSTEM_CONFIG.defaults.shiftSwapAllowanceVnd.toLocaleString('vi-VN');
  return s.status === 'PEER_ACCEPTED' ? `Chờ duyệt (MĐ ${def} đ)` : `MĐ +${def} đ`;
}

export function mapShiftSwapRecord(ctx: AppContext, s: ShiftSwap, fallbackBranch?: Branch) {
  const reqEmp = s.requester_id ? (ctx.db.employees.get(s.requester_id) ?? ctx.db.employees.find((e) => e.employee_code === s.requester_id)) : undefined;
  const peerEmp = s.peer_id ? (ctx.db.employees.get(s.peer_id) ?? ctx.db.employees.find((e) => e.employee_code === s.peer_id)) : undefined;
  const branch = ctx.db.branches.get(s.branch_id) ?? (reqEmp ? ctx.db.branches.get(reqEmp.branch_id) : undefined) ?? fallbackBranch;
  const branchId = branch?.id ?? s.branch_id;
  const isApproved = s.status === 'APPROVED';
  const isDispatch = s.kind === 'HR_DISPATCH';
  const isSwap = s.kind === 'SWAP';
  const effAmt = (isApproved || isDispatch)
    ? (s.allowance_eligible ? Math.max(0, Math.round(Number(s.allowance_amount_vnd ?? 0))) : 0)
    : isSwap ? 0 : Math.max(0, Math.round(Number(s.allowance_amount_vnd ?? SYSTEM_CONFIG.defaults.shiftSwapAllowanceVnd)));
  const effEligible = (isApproved || isDispatch) ? Boolean(s.allowance_eligible && effAmt > 0) : false;

  return {
    ...s,
    allowance_eligible: effEligible,
    allowance_amount_vnd: isApproved ? effAmt : s.allowance_amount_vnd,
    ...resolveShiftTimeDetails(ctx, s.from_shift_code, s.from_assignment_id, branchId, s.requester_id, s.from_work_date),
    branch_id: branchId,
    branchName: branch?.name ?? 'Chi nhánh',
    requesterCode: reqEmp?.employee_code ?? s.requester_id,
    peerCode: peerEmp?.employee_code ?? s.peer_id,
    requesterName: reqEmp ? `${reqEmp.full_name} (${reqEmp.employee_code})` : (isDispatch ? `Tăng cường ${branch?.name ?? 'Cửa hàng'}` : s.requester_id),
    peerName: peerEmp ? `${peerEmp.full_name} (${peerEmp.employee_code})` : s.peer_id,
    statusLabel: s.status === 'PENDING_PEER' && s.kind === 'GIVE' ? 'Chờ người nhận xác nhận' : SHIFT_SWAP_STATUS_LABELS[s.status],
    kindLabel: (SHIFT_SWAP_KIND_LABELS as Record<string, string>)[s.kind] ?? (s.kind === 'HR_DISPATCH' ? 'Điều phối khẩn cấp (+30k)' : s.kind === 'HR_SUPPORT' ? 'Hỗ trợ liên chi nhánh' : s.kind),
    requiresHrApproval: s.requires_hr_approval,
    toShiftDetails: s.kind === 'SWAP' && s.to_assignment_id ? resolveShiftTimeDetails(ctx, s.to_shift_code, s.to_assignment_id, branchId, s.peer_id, s.to_work_date) : null,
    allowanceEligible: effEligible,
    allowanceAmountVnd: isApproved ? effAmt : 0,
    allowanceLabel: formatSwapAllowanceSummary({ status: s.status, kind: s.kind, allowance_eligible: effEligible, allowance_amount_vnd: effAmt }),
  };
}

export function enrichSwapKindLabel(ctx: AppContext, s: ShiftSwap) {
  const mapped = mapShiftSwapRecord(ctx, s);
  const kindLabel = s.kind === 'HR_DISPATCH' ? 'Điều phối khẩn cấp (+30k)' : s.kind === 'HR_SUPPORT' ? 'Hỗ trợ liên chi nhánh' : mapped.kindLabel;
  return { ...mapped, kindLabel, targetBranchName: (s.target_branch_id ? ctx.db.branches.get(s.target_branch_id)?.name : null) ?? null };
}

export async function auditOutOfWeekSwaps(ctx: AppContext, actorId = 'system-audit') {
  const res = await auditOutOfWeekSwapsCore(ctx, actorId);
  const items = res.cancelledIds.map((id) => ctx.db.shiftSwaps.get(id)).filter((x): x is ShiftSwap => Boolean(x)).map((x) => enrichSwapKindLabel(ctx, x));
  return { ...res, items };
}

export function registerShiftSwapAllowanceRoute(app: FastifyInstance, ctx: AppContext): void {
  app.put('/api/admin/shift-swaps/:id/allowance', { preHandler: requirePermission('swap.approve') }, async (request) => {
    const { id } = request.params as { id: string }, body = zUpdateSwapAllowanceBody.parse(request.body);
    const found = await findPartitionAwareRecord<ShiftSwap>(ctx.db, 'SHIFT_SWAPS', id), before = found?.record ?? ctx.db.shiftSwaps.get(id);
    if (!before) throw Errors.notFound('Yêu cầu đổi ca', id);
    assertBranchAccess(request, resolveEmployeeBranchId(ctx, before.requester_id, before.branch_id));
    assertDateNotLockedByPayroll(ctx.db, before.from_work_date, 'cập nhật phụ cấp đổi ca');
    if (before.status !== 'APPROVED') throw Errors.badRequest('Chỉ được phép cập nhật phụ cấp đối với yêu cầu đổi / nhường ca đã cập nhật lịch');
    const actorId = request.auth!.user.id;
    const patch = resolveSwapAllowance({ decision: 'APPROVED', allowance_eligible: body.allowance_eligible, allowance_amount_vnd: body.allowance_amount_vnd });
    const updated = await updatePartitionAwareRecord<ShiftSwap>(ctx.db, 'SHIFT_SWAPS', id, body.version, { ...patch, ...(body.decision_reason !== undefined ? { decision_reason: body.decision_reason } : {}) }, before.from_work_date, actorId);
    await recalculateOpenPeriods(ctx, actorId);
    await ctx.audit.record(auditContext(request), { action: 'swap.update_allowance', entity: 'SHIFT_SWAPS', entityId: id, before: { allowance_eligible: before.allowance_eligible, allowance_amount_vnd: before.allowance_amount_vnd }, after: { allowance_eligible: updated.allowance_eligible, allowance_amount_vnd: updated.allowance_amount_vnd } });
    emitScheduleRealtime(ctx, SocketEvents.SWAP_UPDATED, { branchId: before.branch_id, employeeIds: [before.requester_id, before.peer_id], kind: 'SWAP_ALLOWANCE_UPDATED', actorId });
    return sendSuccess(request, updated.allowance_eligible && updated.allowance_amount_vnd > 0 ? `Đã cập nhật phụ cấp nhận đổi ca thành +${updated.allowance_amount_vnd.toLocaleString('vi-VN')} đ và đồng bộ bảng lương` : 'Đã cập nhật không tính phụ cấp đổi ca (0 đ) và đồng bộ bảng lương', mapShiftSwapRecord(ctx, updated));
  });
}

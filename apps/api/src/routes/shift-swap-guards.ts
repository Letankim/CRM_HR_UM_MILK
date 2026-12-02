import type { FastifyRequest } from 'fastify';
import type { Employee, ShiftSwap } from '@umbm/shared';
import type { AppContext } from '../context.js';
import { Errors } from '../lib/errors.js';
import { assertBranchAccess } from '../plugins/auth-context.js';
import { findEmp } from '../services/shift-swap-rules.js';
import { findLinkedEmployeeForUser } from './employee-mapper.js';

export function assertCanCreateDispatchSwap(
  request: FastifyRequest,
  kind: 'HR_SUPPORT' | 'HR_DISPATCH',
  branchIds: (string | undefined)[],
): void {
  const perms = request.auth!.permissions;
  const ok = kind === 'HR_SUPPORT'
    ? perms.has('swap.approve') || perms.has('schedule.publish')
    : perms.has('swap.approve') || perms.has('schedule.publish') || perms.has('schedule.propose');
  if (!ok) {
    throw Errors.forbidden(
      kind === 'HR_SUPPORT'
        ? 'Bạn không có quyền tạo lệnh điều động hỗ trợ liên chi nhánh'
        : 'Bạn không có quyền phát lệnh điều phối ca khẩn cấp',
    );
  }
  for (const bid of branchIds) {
    if (bid && bid !== 'ALL') assertBranchAccess(request, bid);
  }
}

export function resolveSwapClaimReceiver(
  ctx: AppContext,
  request: FastifyRequest,
  before: ShiftSwap,
  requestedPeerId?: string,
): Employee {
  const actor = request.auth!.user, perms = request.auth!.permissions;
  const canManage = perms.has('swap.approve') || perms.has('schedule.publish');
  const myEmp = findLinkedEmployeeForUser(actor, ctx);
  if (!canManage && requestedPeerId && (!myEmp || (myEmp.id !== requestedPeerId && myEmp.employee_code !== requestedPeerId))) {
    throw Errors.forbidden('Bạn không thể nhận ca điều phối thay cho nhân sự khác');
  }
  const receiver = (canManage && requestedPeerId ? findEmp(ctx, requestedPeerId) : undefined)
    ?? myEmp
    ?? (canManage && before.peer_id ? findEmp(ctx, before.peer_id) : undefined);
  if (!receiver) throw Errors.badRequest('Không xác định được nhân sự nhận ca điều phối');
  if (before.kind === 'HR_DISPATCH' && !canManage && before.branch_id && receiver.branch_id !== before.branch_id) {
    throw Errors.forbidden('Lệnh điều phối chỉ áp dụng cho nhân sự thuộc cùng chi nhánh');
  }
  if (canManage && before.branch_id && before.branch_id !== 'ALL') {
    assertBranchAccess(request, before.branch_id);
  }
  return receiver;
}

export function assertNotSelfSwapDecision(ctx: AppContext, request: FastifyRequest, swap: ShiftSwap): void {
  const actor = request.auth!.user;
  if (actor.role === 'ADMIN') return;
  const actorEmp = findLinkedEmployeeForUser(actor, ctx);
  if (!actorEmp) return;
  if (
    actorEmp.id === swap.requester_id || actorEmp.employee_code === swap.requester_id
    || (swap.peer_id && (actorEmp.id === swap.peer_id || actorEmp.employee_code === swap.peer_id))
  ) {
    throw Errors.forbidden('Bạn không thể tự phê duyệt yêu cầu đổi / nhường ca có liên quan đến chính mình');
  }
}

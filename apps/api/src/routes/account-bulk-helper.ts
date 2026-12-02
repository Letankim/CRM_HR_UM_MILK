import type { FastifyRequest } from 'fastify';
import { PIN_REGEX, isEmployeeRole, type Role, type User } from '@umbm/shared';
import type { AppContext } from '../context.js';
import { hashSecret } from '../auth/password.js';
import { Errors } from '../lib/errors.js';
import { nowIso } from '../lib/time.js';
import { assertBranchAccess, auditContext } from '../plugins/auth-context.js';
import { queueAccountActivatedEmail, queueAccountLockedEmail, queueAccountRevokedEmail, queueAccountUnlockedEmail } from '../services/action-email-dispatcher.js';
import { findAllLinkedEmployeesForUser } from './employee-mapper.js';

export function assertAccountUpdateAllowed(params: {
  request: FastifyRequest;
  before: User;
  requestedRole?: Role;
  effectiveBranchScope: string;
  beforePermissionsJson: string;
  nextPermissionsJson: string;
}): void {
  const { request, before, requestedRole, effectiveBranchScope, beforePermissionsJson, nextPermissionsJson } = params;
  const perms = request.auth!.permissions;
  const actorId = request.auth!.user.id;
  if (!perms.has('account.manage')) {
    if (!isEmployeeRole(before.role)) {
      throw Errors.forbidden('Bạn không có quyền chỉnh sửa tài khoản quản trị hoặc khối văn phòng');
    }
    if (requestedRole && !isEmployeeRole(requestedRole)) {
      throw Errors.forbidden('Bạn không có quyền gán vai trò quản trị hoặc khối văn phòng');
    }
    if (nextPermissionsJson !== beforePermissionsJson) {
      throw Errors.forbidden('Bạn không có quyền chỉnh sửa quyền bổ sung của tài khoản');
    }
    if ((before.branch_scope === 'ALL' || effectiveBranchScope === 'ALL') && request.auth!.user.branch_scope !== 'ALL') {
      throw Errors.forbidden('Bạn không có quyền thao tác tài khoản phạm vi toàn hệ thống');
    }
  }
  if (before.id === actorId && ((requestedRole && requestedRole !== before.role) || nextPermissionsJson !== beforePermissionsJson)) {
    throw Errors.forbidden('Không thể tự thay đổi vai trò hoặc quyền bổ sung của chính mình');
  }
  if (before.branch_scope && before.branch_scope !== 'ALL') assertBranchAccess(request, before.branch_scope);
  if (effectiveBranchScope && effectiveBranchScope !== 'ALL') assertBranchAccess(request, effectiveBranchScope);
}

export async function validateAndHashAccountSecret(role: Role, secret?: string): Promise<string | null> {
  if (!secret) return null;
  if (isEmployeeRole(role) && !PIN_REGEX.test(secret)) {
    throw Errors.fieldValidation('secret', 'INVALID_FORMAT', 'Mã PIN đăng nhập của nhân viên phải gồm đúng 6 chữ số', '******');
  }
  return hashSecret(secret);
}

export async function unlinkEmployeesForUsers(ctx: AppContext, users: User[], actorId: string): Promise<void> {
  const seen = new Set<string>();
  const empPatches: Parameters<typeof ctx.db.employees.batchUpdate>[0] = [];
  for (const user of users) {
    const code = (user.employee_id || '').trim().toUpperCase();
    const linked = findAllLinkedEmployeesForUser(user, ctx).filter(
      (e) => e.user_id === user.id || (Boolean(code) && (e.employee_code.trim().toUpperCase() === code || e.id === user.employee_id)),
    );
    for (const emp of linked) {
      if (seen.has(emp.id) || !emp.user_id) continue;
      seen.add(emp.id);
      empPatches.push({ id: emp.id, expectedVersion: emp.version, patch: { user_id: '' } });
    }
  }
  if (empPatches.length > 0) await ctx.db.employees.batchUpdate(empPatches, actorId);
}

export async function executeAccountBulkAction(
  ctx: AppContext,
  request: FastifyRequest,
  body: { action: 'ACTIVATE' | 'LOCK' | 'REVOKE' | 'UNLOCK' | 'DELETE'; items: { id: string; version: number }[]; reason?: string },
) {
  if (body.action === 'DELETE' && !request.auth!.permissions.has('account.manage')) {
    throw Errors.forbidden('Bạn không có quyền xóa tài khoản hàng loạt');
  }
  const hasManage = request.auth!.permissions.has('account.manage');
  const actorId = request.auth!.user.id;
  const actorEmail = request.auth?.user.email;
  const processedIds: string[] = [];
  const skippedIds: string[] = [];
  const now = nowIso();
  const patches: Parameters<typeof ctx.db.users.batchUpdate>[0] = [];
  for (const item of body.items) {
    const user = ctx.db.users.get(item.id);
    if (!user || (!hasManage && !isEmployeeRole(user.role))) {
      skippedIds.push(item.id);
      continue;
    }
    if (body.action === 'ACTIVATE' && user.status !== 'ACTIVE') {
      patches.push({ id: user.id, expectedVersion: item.version, patch: { status: 'ACTIVE', activated_by: actorId, activated_at: now, failed_login_count: 0, locked_until: '', revoked_at: '' } });
      processedIds.push(user.id);
    } else if (body.action === 'LOCK' && user.id !== actorId && user.username !== 'admin' && user.status === 'ACTIVE') {
      patches.push({ id: user.id, expectedVersion: item.version, patch: { status: 'LOCKED', locked_until: '', session_version: user.session_version + 1 } });
      processedIds.push(user.id);
    } else if (body.action === 'UNLOCK') {
      patches.push({ id: user.id, expectedVersion: item.version, patch: { status: user.status === 'LOCKED' ? 'ACTIVE' : user.status, failed_login_count: 0, locked_until: '' } });
      processedIds.push(user.id);
    } else if (body.action === 'REVOKE' && user.id !== actorId && user.username !== 'admin' && user.status !== 'REVOKED') {
      patches.push({ id: user.id, expectedVersion: item.version, patch: { status: 'REVOKED', revoked_at: now, revoked_by: actorId, revoke_reason: (body.reason ?? '').trim(), session_version: user.session_version + 1 } });
      processedIds.push(user.id);
    } else if (body.action === 'DELETE' && user.id !== actorId && user.username !== 'admin') {
      patches.push({ id: user.id, expectedVersion: item.version, patch: { is_deleted: true, session_version: user.session_version + 1 } });
      processedIds.push(user.id);
    } else {
      skippedIds.push(user.id);
    }
  }
  const updatedUsers = patches.length > 0 ? await ctx.db.users.batchUpdate(patches, actorId) : [];
  if (body.action === 'DELETE' && updatedUsers.length > 0) {
    await unlinkEmployeesForUsers(ctx, updatedUsers, actorId);
  }
  for (const updated of updatedUsers) {
    if (body.action === 'ACTIVATE') queueAccountActivatedEmail(ctx, updated, actorEmail);
    else if (body.action === 'LOCK') { ctx.realtime()?.forceLogout(updated.id, body.reason ?? 'Khóa tạm thời tài khoản hàng loạt'); queueAccountLockedEmail(ctx, updated, body.reason, actorEmail); }
    else if (body.action === 'UNLOCK') queueAccountUnlockedEmail(ctx, updated, actorEmail);
    else if (body.action === 'REVOKE') { ctx.realtime()?.forceLogout(updated.id, body.reason ?? 'Thu hồi quyền hàng loạt'); queueAccountRevokedEmail(ctx, updated, body.reason, actorEmail); }
    else if (body.action === 'DELETE') ctx.realtime()?.forceLogout(updated.id, 'Xóa tài khoản hàng loạt');
  }
  await ctx.audit.record(auditContext(request), {
    action: `account.bulk.${body.action.toLowerCase()}`, entity: 'USERS', entityId: `bulk_${processedIds.length}`,
    after: { action: body.action, processedIds, skippedIds, reason: body.reason ?? '' },
  });
  const labels = { ACTIVATE: 'kích hoạt', LOCK: 'khóa tạm thời', UNLOCK: 'mở khóa đăng nhập', REVOKE: 'thu hồi quyền truy cập', DELETE: 'xóa' } as const;
  return {
    message: `Đã ${labels[body.action]} thành công ${processedIds.length}/${body.items.length} tài khoản đã chọn`,
    data: { action: body.action, processedCount: processedIds.length, skippedCount: skippedIds.length, processedIds, skippedIds },
  };
}

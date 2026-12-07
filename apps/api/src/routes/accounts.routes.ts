import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ACCOUNT_STATUSES, ACCOUNT_STATUS_LABELS, DEFAULT_ROLE_PERMISSIONS, EMPLOYEE_STAGE_LABELS, PERMISSIONS, PERMISSION_LABELS, PIN_REGEX, ROLES, ROLE_LABELS, isEmployeeRole, isPermissionForbiddenForRole, normalizePhone, zListQueryBase, type Branch, type Permission, type Role, type User } from '@umbm/shared';
import type { AppContext } from '../context.js';
import { toPublicUser } from '../auth/auth.service.js';
import { hashSecret } from '../auth/password.js';
import { Errors } from '../lib/errors.js';
import { paginateAndSort } from '../lib/list-query.js';
import { sendPaginated, sendSuccess } from '../lib/response.js';
import { assertBranchAccess, auditContext, requirePermission } from '../plugins/auth-context.js';
import { SocketEvents } from '../realtime/realtime.js';
import { queueAccountCreatedEmail } from '../services/action-email-dispatcher.js';
import { runBackgroundSideEffect } from '../services/background-write.js';
import { healBranchConsistency, resolveSingleBranchId, syncEmployeeFromAccount } from './account-employee-sync.js';
import { accountActionRoutes } from './accounts-actions.routes.js';
import { assertUniquePersonalIdentifiers, findLinkedEmployeeForUser, resolveStaffGroupLabel } from './employee-mapper.js';

export function sanitizeExtraPermissions(role: Role, rawPerms: readonly Permission[]): Permission[] {
  const defaults = new Set<Permission>(DEFAULT_ROLE_PERMISSIONS[role] ?? []);
  const unique = [...new Set(rawPerms)];
  for (const p of unique) {
    if (isPermissionForbiddenForRole(role, p)) {
      throw Errors.fieldValidation('extra_permissions', 'INVALID_VALUE', `Quyền "${PERMISSION_LABELS[p] ?? p}" bị cấm cấp cho vai trò ${ROLE_LABELS[role]} (Quy tắc bảo mật SEC-01/SEC-02)`, p);
    }
  }
  return unique.filter((p) => !defaults.has(p));
}

export function mapAccountRecord(u: User, ctx: AppContext, branchMap: Map<string, Branch>) {
  const pub = toPublicUser(u);
  const linkedEmp = findLinkedEmployeeForUser(u, ctx);
  const isPlaceholderEmployee = linkedEmp?.note === 'Hồ sơ nhân sự liên kết tài khoản hệ thống';
  const singleScopedBranchId = resolveSingleBranchId(ctx, u.branch_scope) ?? null;
  const primaryBranchId = (!isPlaceholderEmployee ? linkedEmp?.branch_id : undefined) ?? singleScopedBranchId ?? linkedEmp?.branch_id ?? null;
  const branchNames = pub.branchScope === 'ALL' ? 'Toàn hệ thống (4 chi nhánh)' : pub.branchScope.map((bid) => branchMap.get(bid)?.name ?? bid).join(', ');

  return {
    ...pub,
    employeeId: isPlaceholderEmployee ? null : (linkedEmp?.employee_code ?? pub.employeeId),
    placeholderEmployeeCode: isPlaceholderEmployee ? linkedEmp?.employee_code ?? null : null,
    isPlaceholderEmployee,
    employeeRecordId: isPlaceholderEmployee ? null : (linkedEmp?.id ?? null),
    employeeName: isPlaceholderEmployee ? null : (linkedEmp?.full_name ?? null),
    employeePosition: !isPlaceholderEmployee && linkedEmp ? resolveStaffGroupLabel(ctx, linkedEmp.staff_group, linkedEmp.position_title) : null,
    employeeStage: !isPlaceholderEmployee && linkedEmp ? linkedEmp.stage : null,
    employeeStageLabel: !isPlaceholderEmployee && linkedEmp ? EMPLOYEE_STAGE_LABELS[linkedEmp.stage] : null,
    roleLabel: ROLE_LABELS[u.role],
    statusLabel: ACCOUNT_STATUS_LABELS[u.status],
    phone: u.phone || linkedEmp?.phone || '',
    phone_number: u.phone || linkedEmp?.phone || '',
    email: u.email || linkedEmp?.email || '',
    branchNames,
    primaryBranchId,
    employeeBranchName: primaryBranchId ? branchMap.get(primaryBranchId)?.name ?? null : null,
    version: u.version,
    failedLoginCount: u.failed_login_count,
    lockedUntil: u.locked_until || null,
    lastLoginAt: u.last_login_at || null,
    activatedAt: u.activated_at || null,
    activatedBy: u.activated_by || null,
    revokedAt: u.revoked_at || null,
    revokedBy: u.revoked_by || null,
    revokeReason: u.revoke_reason || null,
    createdAt: u.created_at,
    created_at: u.created_at,
    updated_at: u.updated_at,
  };
}

const zAccountListQuery = zListQueryBase.extend({
  per_page: z.coerce.number().int().min(1).max(500).default(12),
  status: z.enum([...ACCOUNT_STATUSES, 'ALL'] as const).optional(),
  role: z.enum([...ROLES, 'ALL'] as const).optional(),
  branch_id: z.string().max(64).optional(),
  refresh: z.enum(['0', '1', 'true', 'false']).optional(),
});

const zCreateAccountBody = z.object({
  username: z.string({ required_error: 'Tên đăng nhập là bắt buộc' }).trim().min(3, 'Tên đăng nhập tối thiểu 3 ký tự').max(32, 'Tên đăng nhập tối đa 32 ký tự').regex(/^[a-zA-Z0-9._-]+$/, 'Tên đăng nhập chỉ gồm chữ cái không dấu, số và dấu chấm/gạch ngang'),
  display_name: z.string({ required_error: 'Họ và tên hiển thị là bắt buộc' }).trim().min(2, 'Họ và tên tối thiểu 2 ký tự').max(80, 'Họ và tên tối đa 80 ký tự'),
  phone_number: z.string().trim().optional().default(''),
  email: z.string().trim().email('Định dạng địa chỉ email không hợp lệ').or(z.literal('')).optional().default(''),
  role: z.enum(ROLES, { errorMap: () => ({ message: 'Vai trò phân quyền không hợp lệ' }) }),
  secret: z.string({ required_error: 'Mật khẩu hoặc mã PIN là bắt buộc' }).min(6, 'Mật khẩu hoặc mã PIN tối thiểu 6 ký tự').max(128, 'Mật khẩu tối đa 128 ký tự'),
  employee_id: z.string().trim().max(32).optional().default(''),
  branch_scope: z.string().trim().max(200).optional().default('ALL'),
  extra_permissions: z.array(z.enum(PERMISSIONS)).optional().default([]),
});

export async function accountRoutes(app: FastifyInstance, ctx: AppContext) {
  app.get('/api/admin/accounts', { preHandler: requirePermission('account.read', 'account.manage', 'account.activate') }, async (request) => {
    const query = zAccountListQuery.parse(request.query);
    if (query.refresh === '1' || query.refresh === 'true') {
      await Promise.all([ctx.db.users.refreshIfIdle(), ctx.db.employees.refreshIfIdle(), ctx.db.branches.refreshIfIdle()]);
      await healBranchConsistency(ctx);
    } else {
      await runBackgroundSideEffect(() => healBranchConsistency(ctx));
    }
    const branchMap = new Map(ctx.db.branches.all().map((b) => [b.id, b]));
    const mapped = ctx.db.users.all().map((u) => mapAccountRecord(u, ctx, branchMap));

    const result = paginateAndSort(mapped, {
      page: query.page,
      perPage: query.per_page,
      maxPerPage: 500,
      sortBy: query.sort_by,
      sortOrder: query.sort_order,
      defaultSortBy: 'created_at',
      defaultSortOrder: 'desc',
      allowedSortFields: ['created_at', 'updated_at', 'username', 'displayName', 'role', 'status', 'lastLoginAt'],
      q: query.q,
      searchExtractor: (item) => [item.username, item.displayName, item.phone, item.email, item.employeeId, item.roleLabel],
      filters: { status: query.status, role: query.role, branch_id: query.branch_id },
      filterPredicates: {
        branch_id: (item, branchId) => item.primaryBranchId === branchId || (Array.isArray(item.branchScope) && item.branchScope.includes(branchId)),
      },
    });
    return sendPaginated(request, 'Lấy danh sách tài khoản thành công', result);
  });

  app.get<{ Params: { id: string } }>(
    '/api/admin/accounts/:id',
    { preHandler: requirePermission('account.read', 'account.manage', 'account.activate', 'employee.manage') },
    async (request) => {
      const rawId = request.params.id.trim();
      const user = ctx.db.users.get(rawId) ?? ctx.db.users.find((u) => u.username.trim().toLowerCase() === rawId.toLowerCase());
      if (!user) throw Errors.notFound('Tài khoản', rawId);
      const branchMap = new Map(ctx.db.branches.all().map((b) => [b.id, b]));
      return sendSuccess(request, 'Lấy thông tin tài khoản thành công', mapAccountRecord(user, ctx, branchMap));
    },
  );

  app.post('/api/admin/accounts', { preHandler: requirePermission('account.manage', 'employee.manage') }, async (request, reply) => {
    const body = zCreateAccountBody.parse(request.body);
    if (!request.auth!.permissions.has('account.manage')) {
      if (!isEmployeeRole(body.role)) {
        throw Errors.forbidden('Bạn không có quyền tạo tài khoản quản trị hoặc khối văn phòng');
      }
      if ((body.extra_permissions?.length ?? 0) > 0) {
        throw Errors.forbidden('Bạn không có quyền gán quyền bổ sung cho tài khoản');
      }
    }
    let normalizedPhone = '';
    if (body.phone_number) {
      const norm = normalizePhone(body.phone_number);
      if (!norm) throw Errors.fieldValidation('phone_number', 'INVALID_PHONE', 'Định dạng số điện thoại không hợp lệ', body.phone_number);
      normalizedPhone = norm;
    }
    if (isEmployeeRole(body.role) && !PIN_REGEX.test(body.secret)) throw Errors.fieldValidation('secret', 'INVALID_FORMAT', 'Mã PIN đăng nhập của nhân viên phải gồm đúng 6 chữ số', '******');
    const extraPerms = sanitizeExtraPermissions(body.role, body.extra_permissions);
    const targetEmp = body.employee_id
      ? ctx.db.employees.find((e) => e.employee_code.trim().toUpperCase() === body.employee_id.trim().toUpperCase() || e.id === body.employee_id)
      : undefined;
    assertUniquePersonalIdentifiers(ctx, {
      username: body.username,
      phone: normalizedPhone || undefined,
      phoneField: 'phone_number',
      email: body.email || undefined,
      excludeEmployeeId: targetEmp?.id ?? null,
    });
    const resolvedEmployeeCode = targetEmp ? targetEmp.employee_code : body.employee_id;

    const actorId = request.auth!.user.id;
    const passwordHash = await hashSecret(body.secret);
    const effectiveBranchScope =
      (!body.branch_scope || body.branch_scope === 'ALL') && targetEmp && (body.role === 'THU_VIEC' || body.role === 'CHINH_THUC' || body.role === 'STORE')
        ? targetEmp.branch_id
        : body.branch_scope || targetEmp?.branch_id || 'ALL';
    if (effectiveBranchScope !== 'ALL') assertBranchAccess(request, effectiveBranchScope);
    if (!request.auth!.permissions.has('account.manage') && effectiveBranchScope === 'ALL' && request.auth!.user.branch_scope !== 'ALL') {
      throw Errors.forbidden('Bạn không có quyền cấp phạm vi toàn hệ thống cho tài khoản');
    }
    const created = await ctx.db.users.insert(
      {
        username: body.username, phone: normalizedPhone || targetEmp?.phone || '', display_name: body.display_name,
        password_hash: passwordHash, role: body.role, permissions_json: JSON.stringify(extraPerms),
        branch_scope: effectiveBranchScope, employee_id: resolvedEmployeeCode || '',
        status: 'PENDING_ACTIVATION', session_version: 1, failed_login_count: 0, locked_until: '',
        last_login_at: '', activated_by: '', activated_at: '', revoked_at: '',
        email: body.email || targetEmp?.email || '', revoked_by: '', revoke_reason: '', must_change_pin: true, pin_changed_at: '',
      },
      actorId,
    );

    if (targetEmp) {
      await syncEmployeeFromAccount(ctx, {
        userId: created.id, targetEmp, displayName: body.display_name,
        phone: normalizedPhone || undefined, email: body.email || undefined,
        role: body.role, branchScope: effectiveBranchScope, actorId,
      });
    }

    await ctx.audit.record(auditContext(request), {
      action: 'account.create', entity: 'USERS', entityId: created.id,
      after: { username: created.username, role: created.role, extra_permissions: extraPerms, branch_scope: effectiveBranchScope, status: created.status, email: created.email },
    });
    const mailInfo = queueAccountCreatedEmail(ctx, created, request.auth?.user.email, body.secret);
    ctx.realtime()?.toTargets({ roles: ['ADMIN'], excludeUserId: actorId }, SocketEvents.ACCOUNT_PENDING, { id: created.id, username: created.username, actorId });
    reply.code(201);
    const secretNoun = isEmployeeRole(created.role) ? 'mã PIN 6 số' : 'mật khẩu';
    const msg = mailInfo.emailQueued ? `Tạo tài khoản mới thành công (Chờ kích hoạt) — Đã đưa email cấp tài khoản và ${secretNoun} vào hàng đợi gửi tới ${mailInfo.queuedToEmail}` : 'Tạo tài khoản mới thành công, đang chờ Quản trị viên kích hoạt';
    return sendSuccess(request, msg, { user: toPublicUser(created), version: created.version, ...mailInfo });
  });

  await accountActionRoutes(app, ctx);
}

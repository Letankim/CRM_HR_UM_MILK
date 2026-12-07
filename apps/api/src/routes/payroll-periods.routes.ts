import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { PAY_PERIOD_STATUSES, PAY_PERIOD_STATUS_LABELS, type PayPeriod, type PayPeriodStatus } from '@umbm/shared';
import type { AppContext } from '../context.js';
import { Errors } from '../lib/errors.js';
import { paginateAndSort } from '../lib/list-query.js';
import { sendPaginated, sendSuccess } from '../lib/response.js';
import { nowIso } from '../lib/time.js';
import { auditContext, requirePermission } from '../plugins/auth-context.js';
import { SocketEvents } from '../realtime/realtime.js';
import { ensureSyncedNotifications } from '../services/notification-sync.service.js';
import { resolvePayrollMediaUrl } from '../services/payroll-media-storage.js';
import { assertPeriodApprovalSoD, notifyPayrollRoleWithEmail } from '../services/payroll-signature-workflow.service.js';
import { mapSnapshot, recalculatePeriodSnapshots } from '../services/payroll-snapshot.service.js';
import { ensurePublishedPeriodPayslips, generatePayslips } from '../services/payslip.service.js';
import { healBranchConsistency } from './account-employee-sync.js';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const zPeriodBody = z.object({
  period_code: z.string().trim().max(30).optional().default(''),
  name: z.string({ required_error: 'Tên kỳ lương là bắt buộc' }).trim().min(3, 'Tên kỳ lương tối thiểu 3 ký tự').max(100),
  from_date: z.string().regex(DATE_RE, 'Từ ngày phải theo định dạng YYYY-MM-DD'),
  to_date: z.string().regex(DATE_RE, 'Đến ngày phải theo định dạng YYYY-MM-DD'),
  note: z.string().trim().max(300).optional().default(''),
}).refine((v) => v.from_date <= v.to_date, { path: ['to_date'], message: 'Đến ngày phải sau hoặc bằng Từ ngày' });
const zTransitionBody = z.object({ version: z.coerce.number().int().min(1), target_status: z.enum(PAY_PERIOD_STATUSES), note: z.string().trim().max(300).optional().default('') });
const ALLOWED: Record<PayPeriodStatus, PayPeriodStatus[]> = { DRAFT: ['RECONCILE'], RECONCILE: ['APPROVED', 'DRAFT'], APPROVED: ['PUBLISHED', 'RECONCILE'], PUBLISHED: ['PAID'], PAID: [] };
const lastPeriodsListSyncAt = new WeakMap<AppContext, number>();

export const withPeriodLabel = (ctx: AppContext, p: PayPeriod) => {
  const slips = ctx.db.payslips.filter((x) => x.period_id === p.id && x.status !== 'REVISED');
  const confirmed = slips.filter((x) => Boolean(x.employee_confirmed_at)).length;
  const disputed = slips.filter((x) => !x.employee_confirmed_at && x.dispute_status === 'OPEN').length;
  const paidCount = slips.filter((x) => x.status === 'PAID' || p.status === 'PAID').length;
  const totalIssued = slips.length || (p.status === 'PUBLISHED' || p.status === 'PAID' ? p.total_employees : 0);
  return {
    ...p, statusLabel: PAY_PERIOD_STATUS_LABELS[p.status],
    paid_by_name: p.paid_by ? (ctx.db.users.get(p.paid_by)?.display_name || ctx.db.users.find((u) => u.username === p.paid_by)?.display_name || 'Kế toán') : '',
    issued_payslips_count: slips.length, confirmed_count: confirmed, unconfirmed_count: Math.max(0, totalIssued - confirmed), disputed_count: disputed, paid_count: paidCount,
    adminSignatureUrl: resolvePayrollMediaUrl(p.admin_signature_file_id), adminSignedBy: p.admin_signed_by || '', adminSignedAt: p.admin_signed_at || null,
    financeSignatureUrl: resolvePayrollMediaUrl(p.finance_signature_file_id), financeSignedBy: p.finance_signed_by || '', financeSignedAt: p.finance_signed_at || null,
  };
};
export async function payrollPeriodRoutes(app: FastifyInstance, ctx: AppContext) {
  app.get('/api/admin/payroll/runs', { preHandler: requirePermission('payroll.read', 'payroll.manage', 'payroll.publish', 'payroll.pay') }, async (request) => {
    const runs = [...ctx.db.payPeriods.all()].sort((a, b) => b.from_date.localeCompare(a.from_date) || b.created_at.localeCompare(a.created_at)).map((p) => withPeriodLabel(ctx, p));
    return sendSuccess(request, 'Lấy tổng quan kỳ lương thành công', { runs, items: [...ctx.db.payrollItems.all()].sort((a, b) => b.created_at.localeCompare(a.created_at)) });
  });

  app.get('/api/admin/payroll/periods', { preHandler: requirePermission('payroll.read', 'payroll.manage', 'payroll.publish', 'payroll.pay') }, async (request) => {
    const q = (request.query ?? {}) as Record<string, string | undefined>;
    const force = q.refresh === '1' || q.refresh === 'true', actorId = request.auth?.user.id ?? 'system';
    if (force) await Promise.all([ctx.db.payRates, ctx.db.employees, ctx.db.payPeriods, ctx.db.payrollItems, ctx.db.payrollSnapshots, ctx.db.payslips].map((s) => s.refreshIfIdle(10_000)));
    const throttle = !force && !process.env.VITEST && ctx.google.mode === 'google';
    const allowBgSync = !throttle || (Date.now() - (lastPeriodsListSyncAt.get(ctx) ?? 0) >= 45_000 && ctx.db.queue.isIdle(ctx.db.attendanceEvents.spreadsheetId));
    if (allowBgSync) lastPeriodsListSyncAt.set(ctx, Date.now());
    for (const p of ctx.db.payPeriods.all()) {
      if (p.status === 'DRAFT' || p.status === 'RECONCILE') {
        await recalculatePeriodSnapshots(ctx, p, actorId, force);
      }
    }
    if (allowBgSync) await ensurePublishedPeriodPayslips(ctx, actorId);
    const allItems = ctx.db.payPeriods.all().map((p) => withPeriodLabel(ctx, p));
    const result = paginateAndSort(allItems, {
      page: Number(q.page) || 1, perPage: Number(q.per_page) || 50, maxPerPage: 200,
      defaultSortBy: 'from_date', defaultSortOrder: 'desc', q: q.q,
      searchExtractor: (p) => [p.period_code, p.name, p.from_date, p.to_date], filters: { status: q.status },
    });
    return sendPaginated(request, 'Lấy danh sách kỳ lương thành công', result);
  });

  app.get('/api/admin/payroll/periods/:id/snapshots', { preHandler: requirePermission('payroll.read', 'payroll.manage', 'payroll.publish', 'payroll.pay') }, async (request) => {
    const { id } = request.params as { id: string }, q = (request.query ?? {}) as Record<string, string | undefined>;
    const forceRefresh = q.refresh === '1' || q.refresh === 'true', actorId = request.auth?.user.id ?? 'system';
    if (forceRefresh) {
      await Promise.all([ctx.db.payRates, ctx.db.employees, ctx.db.payPeriods, ctx.db.payrollItems, ctx.db.payrollSnapshots, ctx.db.payslips, ctx.db.supportTickets, ctx.db.shiftAssignments, ctx.db.attendanceEvents, ctx.db.attendanceAdjustments, ctx.db.leaveRequests, ctx.db.shiftSwaps].map((s) => s.refreshIfIdle(10_000)));
    }
    let period = ctx.db.payPeriods.get(id);
    if (!period) throw Errors.notFound('Không tìm thấy kỳ lương');
    if (period.status === 'DRAFT' || period.status === 'RECONCILE') {
      await healBranchConsistency(ctx);
      period = await recalculatePeriodSnapshots(ctx, period, actorId, forceRefresh);
    } else if (period.status === 'PUBLISHED' || period.status === 'PAID') {
      await ensurePublishedPeriodPayslips(ctx, actorId, { skipEmail: true });
    }
    const allSnaps = ctx.db.payrollSnapshots.filter((s) => s.period_id === id).map((s) => mapSnapshot(s, ctx, request.auth?.user.role)).sort((a, b) => a.employeeCode.localeCompare(b.employeeCode));
    const branchFilter = q.branch_id && q.branch_id !== 'ALL' ? q.branch_id : '', rateFilter = q.rate_type && q.rate_type !== 'ALL' ? q.rate_type : '';
    const anomalyFilter = q.anomaly && q.anomaly !== 'ALL' ? q.anomaly : '', confirmFilter = q.confirm_status && q.confirm_status !== 'ALL' ? q.confirm_status : '';
    const keyword = (q.q ?? '').trim().toLowerCase();
    const filtered = allSnaps.filter((r) => {
      if (branchFilter && r.branchId !== branchFilter && r.branchName !== branchFilter) return false;
      if (rateFilter && r.rateType !== rateFilter) return false;
      if (anomalyFilter === 'ANOMALY' && !r.hasAnomaly && (r.lateCount ?? 0) === 0) return false;
      if (anomalyFilter === 'CLEAN' && (r.hasAnomaly || (r.lateCount ?? 0) > 0)) return false;
      if (confirmFilter === 'CONFIRMED' && r.confirmationStatus !== 'CONFIRMED') return false;
      if (confirmFilter === 'UNCONFIRMED' && r.confirmationStatus === 'CONFIRMED') return false;
      if (confirmFilter === 'DISPUTED' && r.confirmationStatus !== 'DISPUTED') return false;
      if (keyword && !`${r.employeeCode} ${r.fullName} ${r.branchName} ${r.stageLabel}`.toLowerCase().includes(keyword)) return false;
      return true;
    });
    const sumBy = (fn: (r: (typeof filtered)[number]) => number) => filtered.reduce((s, r) => s + fn(r), 0);
    const confirmedCount = allSnaps.filter((r) => r.confirmationStatus === 'CONFIRMED').length;
    const summary = {
      totalEmployees: filtered.length, probationHours: sumBy((r) => r.probationHours), probationPayVnd: sumBy((r) => r.probationPayVnd),
      officialHours: sumBy((r) => r.officialHours), officialPayVnd: sumBy((r) => r.officialPayVnd), otHours: sumBy((r) => r.otHours), otPayVnd: sumBy((r) => r.otPayVnd),
      allowancesVnd: sumBy((r) => r.mealAllowanceVnd + r.transportAllowanceVnd + r.otherAllowancesVnd + r.shiftSwapAllowanceVnd + r.otDailyAllowanceVnd),
      bonusesVnd: sumBy((r) => r.attendanceBonusVnd + r.kpiBonusVnd + r.positiveAdjustmentsVnd + r.manualBaseAddVnd + r.manualOtAddVnd + r.manualBonusVnd),
      deductionsVnd: sumBy((r) => r.approvedDeductionsVnd + r.advanceDeductionVnd + r.manualAdvanceDeductVnd + r.manualKpiDeductVnd + r.manualUniformDeductVnd),
      grossVnd: sumBy((r) => r.grossVnd), netVnd: sumBy((r) => r.netVnd), totalApprovedHours: sumBy((r) => r.approvedHours),
      totalMissingPunches: sumBy((r) => r.missingCheckoutCount ?? 0), totalPendingAdjs: sumBy((r) => r.pendingAdjCount ?? 0),
      confirmedCount, unconfirmedCount: Math.max(0, allSnaps.length - confirmedCount),
      disputedCount: allSnaps.filter((r) => r.confirmationStatus === 'DISPUTED').length,
      allMissingShifts: filtered.flatMap((r) => r.missingShifts ?? []),
    };
    if (q.page !== undefined) {
      const result = paginateAndSort(filtered, { page: Number(q.page) || 1, perPage: Number(q.per_page) || 12, maxPerPage: 500, defaultSortBy: 'employeeCode', defaultSortOrder: 'asc' });
      Object.assign(result.meta.filters as Record<string, unknown>, { summary, period: withPeriodLabel(ctx, period) });
      return sendPaginated(request, 'Lấy chi tiết bảng lương thành công', result);
    }
    return sendSuccess(request, 'Lấy chi tiết bảng lương thành công', { period: withPeriodLabel(ctx, period), snapshots: filtered, summary });
  });

  app.post('/api/admin/payroll/periods', { preHandler: requirePermission('payroll.manage', 'system.config') }, async (request, reply) => {
    const body = zPeriodBody.parse(request.body), actorId = request.auth!.user.id;
    const overlap = ctx.db.payPeriods.find((p) => p.from_date <= body.to_date && p.to_date >= body.from_date);
    if (overlap) throw Errors.fieldValidation('from_date', 'DUPLICATE_VALUE', `Khoảng thời gian bị trùng với kỳ lương "${overlap.name}" (${overlap.from_date} đến ${overlap.to_date})`, body.from_date);
    const code = (body.period_code || `KL-${body.from_date.slice(0, 7).replace('-', '')}-${ctx.db.payPeriods.all(true).length + 1}`).toUpperCase();
    if (ctx.db.payPeriods.find((p) => p.period_code === code)) throw Errors.fieldValidation('period_code', 'DUPLICATE_VALUE', 'Mã kỳ lương đã tồn tại', code);
    const created = await ctx.db.payPeriods.insert({
      name: body.name, from_date: body.from_date, to_date: body.to_date, status: 'DRAFT', snapshot_hash: '', approved_by: '',
      published_at: '', paid_at: '', period_code: code, month_key: body.from_date.slice(0, 7), branch_scope: 'ALL',
      total_employees: 0, total_approved_hours: 0, total_ot_hours: 0, total_gross_vnd: 0, total_deductions_vnd: 0, total_net_vnd: 0,
      unreconciled_records_count: 0, reconciled_by: '', reconciled_at: '', approved_at: '', published_by: '', paid_by: '', note: body.note,
    }, actorId);
    const populated = await recalculatePeriodSnapshots(ctx, created, actorId, true);
    await ctx.audit.record(auditContext(request), { action: 'payroll_period.create', entity: 'PAY_PERIODS', entityId: populated.id, after: { period_code: populated.period_code, total_net_vnd: populated.total_net_vnd } });
    reply.code(201);
    return sendSuccess(request, 'Đã khởi tạo kỳ lương và tự động tổng hợp bảng lương theo hồ sơ lương từng nhân sự', withPeriodLabel(ctx, populated));
  });

  app.post('/api/admin/payroll/periods/:id/recalculate', { preHandler: requirePermission('payroll.manage', 'system.config') }, async (request) => {
    const { id } = request.params as { id: string }, period = ctx.db.payPeriods.get(id);
    if (!period) throw Errors.notFound('Không tìm thấy kỳ lương');
    if (period.status !== 'DRAFT' && period.status !== 'RECONCILE') throw Errors.conflict('Kỳ lương đã phê duyệt, snapshot đã đóng băng và không được tính lại');
    const updated = await recalculatePeriodSnapshots(ctx, period, request.auth!.user.id, true);
    return sendSuccess(request, 'Đã tính lại bảng lương theo dữ liệu công và hồ sơ lương mới nhất', withPeriodLabel(ctx, updated));
  });

  app.delete('/api/admin/payroll/periods/:id', { preHandler: requirePermission('payroll.manage', 'system.config') }, async (request) => {
    const { id } = request.params as { id: string }, body = z.object({ version: z.coerce.number().int().min(1).optional() }).parse(request.body ?? {});
    const before = ctx.db.payPeriods.get(id);
    if (!before) throw Errors.notFound('Không tìm thấy kỳ lương');
    if (before.status !== 'DRAFT' && before.status !== 'RECONCILE') throw Errors.conflict('Chỉ được xóa kỳ lương ở trạng thái Nháp hoặc Đối soát');
    const actorId = request.auth!.user.id;
    await ctx.db.payPeriods.softDelete(id, body.version ?? before.version, actorId);
    for (const snap of ctx.db.payrollSnapshots.filter((s) => s.period_id === id)) {
      await ctx.db.payrollSnapshots.softDelete(snap.id, snap.version, actorId);
    }
    for (const item of ctx.db.payrollItems.filter((it) => it.period_id === id)) {
      await ctx.db.payrollItems.softDelete(item.id, item.version, actorId);
    }
    await ctx.audit.record(auditContext(request), { action: 'payroll_period.delete', entity: 'PAY_PERIODS', entityId: id, before: { period_code: before.period_code } });
    return sendSuccess(request, `Đã xóa kỳ lương ${before.name}`, { id });
  });

  app.post('/api/admin/payroll/periods/:id/transition', { preHandler: requirePermission('payroll.manage', 'payroll.publish', 'payroll.pay', 'system.config') }, async (request) => {
    const { id } = request.params as { id: string };
    const body = zTransitionBody.parse(request.body);
    const before = ctx.db.payPeriods.get(id);
    if (!before) throw Errors.notFound('Không tìm thấy kỳ lương');
    if (!ALLOWED[before.status].includes(body.target_status)) {
      throw Errors.fieldValidation('target_status', 'INVALID_VALUE', `Không thể chuyển kỳ lương từ "${PAY_PERIOD_STATUS_LABELS[before.status]}" sang "${PAY_PERIOD_STATUS_LABELS[body.target_status]}"`, body.target_status);
    }
    if (before.version !== body.version) throw Errors.conflict(undefined, before.version);
    const actorId = request.auth!.user.id, perms = request.auth!.permissions;
    if (body.target_status === 'PUBLISHED' && !perms.has('payroll.publish')) throw Errors.forbidden('Chỉ Kế toán hoặc người có quyền phát hành mới được phát hành phiếu lương');
    if (body.target_status === 'PAID' && !perms.has('payroll.pay')) throw Errors.forbidden('Chỉ Kế toán hoặc người có quyền chi trả mới được xác nhận đã chi trả kỳ lương');
    if (body.target_status === 'APPROVED') assertPeriodApprovalSoD({ id: actorId, role: request.auth!.user.role, hasSysConfig: perms.has('system.config') }, before);
    let current = before;
    if (body.target_status === 'RECONCILE' || body.target_status === 'APPROVED') {
      if (before.status === 'DRAFT' || before.status === 'RECONCILE') current = await recalculatePeriodSnapshots(ctx, before, actorId, true);
      if (body.target_status === 'APPROVED' && current.unreconciled_records_count > 0) {
        throw Errors.badRequest(`Còn ${current.unreconciled_records_count} nhân sự có công nhưng chưa thiết lập hồ sơ lương hợp lệ. Vui lòng thiết lập lương trước khi phê duyệt.`);
      }
    }
    const now = nowIso();
    const updated = await ctx.reconciliation.executeSaga({
      sagaKey: `payroll-transition-${id}-${body.target_status}-v${current.version}`,
      operation: 'PAYROLL_STATE_TRANSITION',
      actorId,
      initialContext: { period: current },
      steps: [
        {
          name: 'UPDATE_PERIOD_STATE',
          run: async (s) => {
            s.period = await ctx.db.payPeriods.update(id, current.version, {
              status: body.target_status,
              ...(body.target_status === 'RECONCILE' ? { reconciled_by: actorId, reconciled_at: now, approved_by: '', approved_at: '', admin_signature_file_id: '', admin_signed_by: '', admin_signed_at: '' } : {}),
              ...(body.target_status === 'APPROVED' ? { approved_by: actorId, approved_at: now } : {}),
              ...(body.target_status === 'PUBLISHED' ? { published_by: actorId, published_at: now } : {}),
              ...(body.target_status === 'PAID' ? { paid_by: actorId, paid_at: now } : {}),
              ...(body.note ? { note: body.note } : {}),
            }, actorId);
          },
          compensate: async (s) => {
            const latest = ctx.db.payPeriods.get(id);
            if (!latest) return;
            s.period = await ctx.db.payPeriods.update(id, latest.version, {
              status: current.status,
              reconciled_by: current.reconciled_by,
              reconciled_at: current.reconciled_at,
              approved_by: current.approved_by,
              approved_at: current.approved_at,
              published_by: current.published_by,
              published_at: current.published_at,
              paid_by: current.paid_by,
              paid_at: current.paid_at,
              admin_signature_file_id: current.admin_signature_file_id,
              admin_signed_by: current.admin_signed_by,
              admin_signed_at: current.admin_signed_at,
              note: current.note,
            }, actorId);
          },
        },
        {
          name: 'GENERATE_PAYSLIPS',
          run: async (s) => {
            if (body.target_status === 'PUBLISHED' || body.target_status === 'PAID') {
              await generatePayslips(ctx, s.period, actorId, { actorEmail: request.auth?.user.email, isPaid: body.target_status === 'PAID' });
            }
          },
        },
      ],
      resultSelector: (s) => s.period,
    });
    const isReturningToFinance = (before.status === 'RECONCILE' && body.target_status === 'DRAFT') || (before.status === 'APPROVED' && body.target_status === 'RECONCILE');
    if (isReturningToFinance && request.auth!.user.role !== 'FINANCE') {
      const title = `Ban Quản trị yêu cầu rà soát lại bảng lương ${updated.name}`, msg = `${request.auth!.user.display_name || request.auth!.user.username} đã trả bảng lương ${updated.name} về bước "${PAY_PERIOD_STATUS_LABELS[updated.status]}"${body.note ? ` — Lý do: ${body.note}` : ''}.`;
      await ctx.db.notifications.insert({ recipient_user_id: '', recipient_role: 'FINANCE', branch_id: 'ALL', category: 'PAYROLL', severity: 'WARNING', title, body: msg, link: '/admin/payroll', read_at: '', entity_type: 'PAYROLL_RETURNED_FINANCE', entity_id: `${updated.id}_${updated.version}` }, actorId);
      notifyPayrollRoleWithEmail(ctx, 'FINANCE', { title, body: msg, entityId: updated.id, refCode: updated.period_code, actorId, version: updated.version });
    }
    await ensureSyncedNotifications(ctx);
    if (body.target_status !== 'PUBLISHED' && body.target_status !== 'PAID') ctx.realtime()?.toTargets({ roles: ['ADMIN', 'FINANCE', 'HR'] }, SocketEvents.PAYROLL_UPDATED, { periodId: updated.id, status: updated.status });
    await ctx.audit.record(auditContext(request), { action: 'payroll_period.transition', entity: 'PAY_PERIODS', entityId: id, before: { status: before.status }, after: { status: updated.status } });
    return sendSuccess(request, `Đã chuyển trạng thái kỳ lương sang "${PAY_PERIOD_STATUS_LABELS[updated.status]}"`, withPeriodLabel(ctx, updated));
  });
}

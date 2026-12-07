import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { STAFF_GROUP_LABELS } from '@umbm/shared';
import type { AppContext } from '../context.js';
import { Errors } from '../lib/errors.js';
import { sortNewestFirst } from '../lib/list-query.js';
import { sendSuccess } from '../lib/response.js';
import { nowIso } from '../lib/time.js';
import { assertBranchAccess, auditContext, requireAuth, requirePermission } from '../plugins/auth-context.js';
import { dispatchAnnouncement, isScheduledAnnouncementDue, sweepDueScheduledAnnouncements } from '../services/announcement-scheduler.service.js';
import { enrichDeliveryLog } from '../services/comms-delivery-log-helper.js';
import { enrichMediaAsset, resolveAnnouncementMediaAttachments } from '../services/comms-media-helper.js';
import { deleteAnnouncementNotifications, deleteCampaignWithCascade, deleteMediaWithCascade, parseCascadeDeleteFlag } from '../services/mkt-cascade-delete.js';
import { probeMktMediaSource } from '../services/mkt-media-probe.service.js';
import { extractGoogleDriveFileId, loadMktMediaFile, persistMktMediaUpload } from '../services/mkt-media-storage.service.js';
import { buildConfiguredAudienceGroups, doesUserMatchAudience, jobPositionsAndAudiencesRoutes } from './job-positions-and-audiences.routes.js';

const COMMS_PERMS = ['comms.manage', 'notification.send', 'employee.manage', 'system.config', 'payroll.manage', 'schedule.propose'] as const;
const zCampaignBody = z.object({ version: z.coerce.number().int().min(1).optional(), code: z.string().trim().optional().default(''), campaign_code: z.string().trim().optional().default(''), name: z.string().trim().min(2), status: z.preprocess((v) => (v === 'RUNNING' || v === 'SCHEDULED' || v === 'PAUSED' ? 'ACTIVE' : v || 'ACTIVE'), z.enum(['DRAFT', 'ACTIVE', 'COMPLETED', 'CANCELLED'])).default('ACTIVE'), start_at: z.string().optional().default('2026-10-01'), end_at: z.string().optional().default('2026-11-30'), description: z.string().max(400).optional().default(''), note: z.string().max(400).optional().default('') });
const zAnnouncementBody = z.object({ version: z.coerce.number().int().min(1).optional(), campaign_id: z.string().optional().default(''), title: z.string().trim().min(3, 'Tiêu đề bản tin tối thiểu 3 ký tự'), summary: z.string().trim().max(300).default(''), body_md: z.string().trim().optional(), body: z.string().trim().optional(), priority: z.enum(['NORMAL', 'HIGH', 'URGENT']).default('NORMAL'), status: z.enum(['DRAFT', 'SCHEDULED', 'SENT', 'FAILED']).optional(), publish_now: z.boolean().optional(), scheduled_at: z.string().optional().default(''), audience_scope: z.string().optional().default('ALL'), audience_target: z.string().optional().default('ALL'), cta_label: z.string().trim().max(80).optional().default(''), cta_link: z.string().trim().max(200).optional().default('/nv/ban-tin'), media_ids: z.string().optional().default('[]'), requires_ack: z.boolean().optional().default(false) });
const zMediaBody = z.object({ version: z.coerce.number().int().min(1).optional(), code: z.string().trim().optional().default(''), file_name: z.string().trim().min(2, 'Tên tệp media tối thiểu 2 ký tự'), mime_type: z.string().trim().default('application/octet-stream'), size_bytes: z.coerce.number().int().min(0).default(0), file_base64: z.string().optional().default(''), drive_file_id: z.string().trim().optional().default(''), drive_url: z.string().trim().optional().default(''), category: z.enum(['BANNER', 'SOP_DOC', 'EVENT_PHOTO', 'POLICY_PDF', 'ARCHIVE_PACKAGE', 'OFFICE_SHEET', 'VIDEO_AUDIO']).default('BANNER'), is_internal_only: z.boolean().default(true) });

export async function mktCommsRoutes(app: FastifyInstance, ctx: AppContext) {
  app.get('/api/mkt/media/files/:id', { preHandler: requireAuth() }, async (req, reply) => {
    const { id } = req.params as { id: string }, loaded = await loadMktMediaFile(ctx, id);
    if (!loaded) throw Errors.notFound('Tệp Media nội bộ', id);
    const disp = /^(image\/|video\/|audio\/|text\/|application\/pdf)/i.test(loaded.mimeType) ? 'inline' : 'attachment';
    return reply.header('Content-Type', loaded.mimeType).header('Content-Disposition', `${disp}; filename*=UTF-8''${encodeURIComponent(loaded.fileName)}`).header('X-Content-Type-Options', 'nosniff').header('Content-Security-Policy', 'sandbox').header('Cache-Control', 'private, max-age=86400').send(loaded.buffer);
  });
  const canModify = (u: { id: string; role: string; username: string; display_name?: string }, rec: { created_by: string; approved_by?: string; owner_id?: string; uploaded_by?: string }) =>
    u.role === 'ADMIN' || rec.created_by === u.id || rec.owner_id === u.id || rec.uploaded_by === u.id || Boolean(rec.approved_by && (rec.approved_by === u.username || rec.approved_by === u.display_name));

  const formatAudienceLabel = (scope: string, rawJson: string) => {
    let target = 'ALL';
    try { target = JSON.parse(rawJson || '{}').target || 'ALL'; } catch { target = 'ALL'; }
    if (scope === 'BRANCH') { const b = ctx.db.branches.get(target) ?? ctx.db.branches.find((x) => x.code === target); return `Chi nhánh: ${b ? `${b.code} — ${b.name}` : target}`; }
    if (scope === 'STAGE') return target === 'THU_VIEC' || target === 'PROBATION' ? 'Nhân viên Thử việc' : 'Nhân viên Chính thức';
    if (scope === 'STAFF_GROUP') return `Nhóm vị trí: ${STAFF_GROUP_LABELS[target as keyof typeof STAFF_GROUP_LABELS] ?? target}`;
    if (scope === 'CUSTOM') {
      const [bId = 'ALL', stg = 'ALL', grp = 'ALL'] = target.split('|'), parts: string[] = [];
      if (bId !== 'ALL') { const b = ctx.db.branches.get(bId) ?? ctx.db.branches.find((x) => x.code === bId); parts.push(b ? b.code : bId); }
      if (stg !== 'ALL') parts.push(stg === 'PROBATION' || stg === 'THU_VIEC' ? 'Thử việc' : 'Chính thức');
      if (grp !== 'ALL') parts.push(STAFF_GROUP_LABELS[grp as keyof typeof STAFF_GROUP_LABELS] ?? grp);
      return parts.length ? `Nhóm: ${parts.join(' · ')}` : 'Nhóm tùy chỉnh';
    }
    return 'Toàn công ty (Tất cả nhân sự)';
  };

  const buildAudienceGroups = (scope: 'ALL' | string[] = 'ALL') => buildConfiguredAudienceGroups(ctx, scope);

  const buildCommsPayload = (onlySent = false, u?: { id: string; role: string; username: string; display_name?: string; employee_id?: string; branch_scope?: string }, branchScope: 'ALL' | string[] = 'ALL') => {
    const rawAncs = ctx.db.announcements.all(), allCampaigns = ctx.db.campaigns.all(), allMedia = ctx.db.mediaAssets.all();
    const isGlobalManager = Boolean(u && ['ADMIN', 'MKT', 'HR'].includes(u.role) && !onlySent);
    const allAncs = rawAncs.filter((a) => {
      if (isGlobalManager) return true;
      if (u && (a.created_by === u.id || a.approved_by === u.username || a.approved_by === u.display_name)) return true;
      if (u) return doesUserMatchAudience(ctx, u, a.audience_scope || 'ALL', a.audience_json);
      if (branchScope === 'ALL' || a.audience_scope !== 'BRANCH') return true;
      let target = 'ALL';
      try { target = JSON.parse(a.audience_json || '{}').target || 'ALL'; } catch { target = 'ALL'; }
      return target === 'ALL' || branchScope.includes(target);
    });
    const allLogs = ctx.db.deliveryLogs.all().filter((l) => branchScope === 'ALL' || !l.branch_id || l.branch_id === 'ALL' || branchScope.includes(l.branch_id) || (u && l.recipient_user_id === u.id));
    const campaigns = sortNewestFirst(allCampaigns, (c) => c.created_at).map((c) => {
      const cAncs = allAncs.filter((a) => a.campaign_id === c.id);
      return { ...c, campaign_code: c.code, channel: 'IN_APP', totalAnnouncements: cAncs.length, sentCount: cAncs.filter((a) => a.status === 'SENT').length, draftOrScheduledCount: cAncs.filter((a) => a.status !== 'SENT').length, creatorName: ctx.db.users.get(c.owner_id || c.created_by)?.display_name || 'Truyền thông MKT', isMine: Boolean(u && (c.created_by === u.id || c.owner_id === u.id)), canEdit: Boolean(u && canModify(u, c)) };
    });
    const announcements = sortNewestFirst(allAncs.filter((a) => !onlySent || a.status === 'SENT'), (a) => (a.sent_at && a.sent_at > a.created_at ? a.sent_at : a.created_at)).map((a) => {
      const camp = ctx.db.campaigns.get(a.campaign_id), logs = allLogs.filter((l) => l.announcement_id === a.id);
      let target = 'ALL';
      try { target = JSON.parse(a.audience_json || '{}').target || 'ALL'; } catch { target = 'ALL'; }
      return { ...a, announcement_code: a.code, campaignName: camp?.name || 'Thông báo độc lập', audience_target: target, audienceLabel: formatAudienceLabel(a.audience_scope || 'ALL', a.audience_json), mediaAttachments: resolveAnnouncementMediaAttachments(ctx, a.media_ids, u), creatorName: ctx.db.users.get(a.created_by)?.display_name || a.approved_by || 'Hệ thống', isMine: Boolean(u && (a.created_by === u.id || a.approved_by === u.username || a.approved_by === u.display_name)), canEdit: Boolean(u && canModify(u, a)), deliveredCount: logs.filter((l) => l.status === 'SENT').length, failedCount: logs.filter((l) => l.status === 'FAILED').length, readConfirmedCount: logs.filter((l) => Boolean(l.read_at || l.ack_at)).length };
    });
    const mediaAssets = sortNewestFirst(allMedia, (m) => m.created_at).map((m) => enrichMediaAsset(ctx, m, u, canModify));
    const deliveryLogs = sortNewestFirst(allLogs, (l) => l.sent_at || l.created_at).map((l) => enrichDeliveryLog(ctx, l));
    const policies = sortNewestFirst(ctx.db.policies.all(), (p) => p.created_at).map((p) => ({ ...p, value: p.value_json || '', description: p.title || p.key, content_html: p.note || '', creatorName: ctx.db.users.get(p.created_by)?.display_name || p.approved_by || 'Hệ thống' }));
    const acknowledgedCount = allLogs.filter((l) => Boolean(l.read_at || (l.ack_at && !l.ack_at.trim().startsWith('{')))).length;
    const dashboard = { runningCount: allAncs.filter((a) => a.status === 'SENT').length, draftCount: allAncs.filter((a) => a.status === 'DRAFT').length, scheduledCount: allAncs.filter((a) => a.status === 'SCHEDULED').length, failedCount: allAncs.filter((a) => a.status === 'FAILED').length + allLogs.filter((l) => l.status === 'FAILED').length, campaignCount: allCampaigns.length, activeCampaignsCount: allCampaigns.filter((c) => c.status === 'ACTIVE').length, acknowledgedCount, mediaCount: allMedia.length };
    return { dashboard, audienceGroups: buildAudienceGroups(branchScope), campaigns, announcements, mediaAssets, deliveryLogs, policies };
  };
  app.get('/api/announcements', { preHandler: requireAuth() }, async (req) => {
    await sweepDueScheduledAnnouncements(ctx);
    return sendSuccess(req, 'Lấy danh sách bản tin truyền thông nội bộ thành công', buildCommsPayload(true, req.auth?.user, req.auth?.branchScope));
  });
  app.get('/api/admin/comms', { preHandler: requirePermission(...COMMS_PERMS) }, async (req) => {
    await sweepDueScheduledAnnouncements(ctx);
    return sendSuccess(req, 'Lấy dữ liệu truyền thông nội bộ thành công', buildCommsPayload(false, req.auth?.user, req.auth?.branchScope));
  });
  app.get('/api/mkt/comms', { preHandler: requirePermission('comms.manage', 'notification.send') }, async (req) => {
    await sweepDueScheduledAnnouncements(ctx);
    return sendSuccess(req, 'Lấy dữ liệu chiến dịch & bản tin truyền thông nội bộ thành công', buildCommsPayload(false, req.auth?.user, req.auth?.branchScope));
  });
  app.post('/api/mkt/campaigns', { preHandler: requirePermission(...COMMS_PERMS) }, async (req, reply) => {
    const body = zCampaignBody.parse(req.body), code = body.code || body.campaign_code || `CMP-${Date.now().toString().slice(-4)}`;
    const created = await ctx.db.campaigns.insert({ code, name: body.name, status: body.status, start_at: body.start_at, end_at: body.end_at, description: body.description || body.note, owner_id: req.auth!.user.id, total_announcements: 0, note: body.note }, req.auth!.user.id);
    await ctx.audit.record(auditContext(req), { action: 'mkt.campaign.create', entity: 'CAMPAIGNS', entityId: created.id, after: { code: created.code, name: created.name } });
    return reply.code(201), sendSuccess(req, 'Đã tạo chiến dịch truyền thông nội bộ mới thành công', created);
  });
  app.put('/api/mkt/campaigns/:id', { preHandler: requirePermission(...COMMS_PERMS) }, async (req) => {
    const { id } = req.params as { id: string }, body = zCampaignBody.parse(req.body), before = ctx.db.campaigns.get(id);
    if (!before) throw Errors.notFound('Chiến dịch truyền thông', id);
    if (!canModify(req.auth!.user, before)) throw Errors.forbidden('Bạn chỉ được phép chỉnh sửa chiến dịch do chính mình tạo ra (ngoại trừ Quản trị viên)');
    const updated = await ctx.db.campaigns.update(id, body.version ?? before.version, { code: body.code || body.campaign_code || before.code, name: body.name, status: body.status, start_at: body.start_at, end_at: body.end_at, description: body.description || body.note }, req.auth!.user.id);
    return sendSuccess(req, 'Đã cập nhật chiến dịch truyền thông thành công', updated);
  });
  app.delete('/api/mkt/campaigns/:id', { preHandler: requirePermission(...COMMS_PERMS) }, async (req) => {
    const { id } = req.params as { id: string }, before = ctx.db.campaigns.get(id), deleteRelated = parseCascadeDeleteFlag(req);
    if (!before) throw Errors.notFound('Chiến dịch truyền thông', id);
    if (!canModify(req.auth!.user, before)) throw Errors.forbidden('Bạn chỉ được phép xóa chiến dịch do chính mình tạo ra (ngoại trừ Quản trị viên)');
    const res = await deleteCampaignWithCascade(ctx, before, deleteRelated, req.auth!.user.id);
    return sendSuccess(req, deleteRelated && res.deletedAnnouncementsCount > 0 ? `Đã xóa chiến dịch truyền thông và ${res.deletedAnnouncementsCount} bản tin thuộc chiến dịch` : 'Đã xóa chiến dịch truyền thông', res);
  });
  app.post('/api/mkt/announcements', { preHandler: requirePermission(...COMMS_PERMS) }, async (req, reply) => {
    const body = zAnnouncementBody.parse(req.body), actorId = req.auth!.user.id, scope = req.auth!.branchScope;
    const audScope = body.audience_scope || (scope === 'ALL' ? 'ALL' : 'BRANCH'), audTarget = body.audience_target || (scope === 'ALL' ? 'ALL' : (scope[0] ?? ''));
    if (scope !== 'ALL') { if (audScope !== 'BRANCH') throw Errors.forbidden('Quản lý chi nhánh chỉ được phát bản tin cho chi nhánh của mình'); assertBranchAccess(req, audTarget); }
    const rawStatus = body.status ?? (body.publish_now === false ? (body.scheduled_at ? 'SCHEDULED' : 'DRAFT') : 'SENT');
    const status = rawStatus === 'SCHEDULED' && isScheduledAnnouncementDue(body.scheduled_at) ? 'SENT' : rawStatus;
    const content = body.body || body.body_md || body.summary || '<p>Nội dung bản tin</p>';
    const created = await ctx.db.announcements.insert({ code: `ANC-${String(ctx.db.announcements.all(true).length + 1).padStart(4, '0')}`, campaign_id: body.campaign_id, title: body.title, summary: body.summary, body: content, cta_label: body.cta_label || 'Xem chi tiết', cta_link: body.cta_link || '/nv/ban-tin', media_ids: body.media_ids || '[]', audience_scope: audScope, audience_json: JSON.stringify({ scope: audScope, target: audTarget }), priority: body.priority, requires_ack: Boolean(body.requires_ack), scheduled_at: body.scheduled_at, sent_at: status === 'SENT' ? nowIso() : '', status, approved_by: req.auth!.user.display_name || req.auth!.user.username }, actorId);
    if (status === 'SENT') await dispatchAnnouncement(ctx, created, actorId);
    await ctx.audit.record(auditContext(req), { action: 'mkt.announcement.create', entity: 'ANNOUNCEMENTS', entityId: created.id, after: { code: created.code, status: created.status } });
    return reply.code(201), sendSuccess(req, status === 'SENT' ? 'Đã phát hành & gửi bản tin tới nhóm người nhận' : status === 'SCHEDULED' ? 'Đã đặt lịch phát thông báo thành công' : 'Đã lưu bản nháp thông báo thành công', created);
  });

  app.put('/api/mkt/announcements/:id', { preHandler: requirePermission(...COMMS_PERMS) }, async (req) => {
    const { id } = req.params as { id: string }, body = zAnnouncementBody.parse(req.body), actorId = req.auth!.user.id, scope = req.auth!.branchScope, before = ctx.db.announcements.get(id);
    if (!before) throw Errors.notFound('Bản tin nội bộ', id);
    if (!canModify(req.auth!.user, before)) throw Errors.forbidden('Bạn chỉ được phép chỉnh sửa bản tin do chính mình tạo ra (ngoại trừ Quản trị viên)');
    const audScope = body.audience_scope || before.audience_scope || (scope === 'ALL' ? 'ALL' : 'BRANCH');
    const audTarget = body.audience_target || (() => { try { return JSON.parse(before.audience_json || '{}').target || 'ALL'; } catch { return 'ALL'; } })();
    if (scope !== 'ALL') { if (audScope !== 'BRANCH') throw Errors.forbidden('Quản lý chi nhánh chỉ được phát bản tin cho chi nhánh của mình'); assertBranchAccess(req, audTarget); }
    const nextSched = body.scheduled_at ?? before.scheduled_at;
    const rawNextStatus = body.status ?? (body.publish_now === true ? 'SENT' : body.publish_now === false ? (nextSched ? 'SCHEDULED' : 'DRAFT') : before.status);
    const nextStatus = rawNextStatus === 'SCHEDULED' && isScheduledAnnouncementDue(nextSched) ? 'SENT' : rawNextStatus;
    const updated = await ctx.db.announcements.update(id, body.version ?? before.version, {
      campaign_id: body.campaign_id ?? before.campaign_id, title: body.title, summary: body.summary, body: body.body || body.body_md || before.body,
      priority: body.priority, status: nextStatus, scheduled_at: nextSched, sent_at: nextStatus === 'SENT' ? (before.sent_at || nowIso()) : '',
      audience_scope: audScope, audience_json: JSON.stringify({ scope: audScope, target: audTarget }),
      cta_label: body.cta_label || before.cta_label, cta_link: body.cta_link || before.cta_link, media_ids: body.media_ids ?? before.media_ids, requires_ack: body.requires_ack ?? before.requires_ack,
    }, actorId);
    if (nextStatus === 'SENT') await dispatchAnnouncement(ctx, updated, actorId);
    return sendSuccess(req, nextStatus === 'SENT' ? 'Đã cập nhật & phát hành bản tin thành công' : 'Đã lưu cập nhật bản tin thành công', updated);
  });

  app.delete('/api/mkt/announcements/:id', { preHandler: requirePermission(...COMMS_PERMS) }, async (req) => {
    const { id } = req.params as { id: string }, before = ctx.db.announcements.get(id);
    if (!before) throw Errors.notFound('Bản tin nội bộ', id);
    if (!canModify(req.auth!.user, before)) throw Errors.forbidden('Bạn chỉ được phép xóa bản tin do chính mình tạo ra (ngoại trừ Quản trị viên)');
    await ctx.db.announcements.softDelete(id, before.version, req.auth!.user.id);
    await deleteAnnouncementNotifications(ctx, id, req.auth!.user.id);
    return sendSuccess(req, 'Đã xóa bản tin nội bộ', { id });
  });
  app.post('/api/announcements/:id/ack', { preHandler: requireAuth() }, async (req) => {
    const { id } = req.params as { id: string }, uid = req.auth!.user.id, now = nowIso(), anc = ctx.db.announcements.get(id);
    if (!anc) throw Errors.notFound('Bản tin nội bộ', id);
    const u = req.auth!.user;
    if (!['ADMIN', 'MKT', 'HR'].includes(u.role) && anc.created_by !== uid && !doesUserMatchAudience(ctx, u, anc.audience_scope || 'ALL', anc.audience_json)) throw Errors.forbidden('Bạn không thuộc đối tượng nhận bản tin này');
    const existing = ctx.db.deliveryLogs.find((l) => l.announcement_id === id && l.recipient_user_id === uid);
    if (existing) await ctx.db.deliveryLogs.update(existing.id, existing.version, { read_at: existing.read_at || now, ack_at: now, status: 'SENT' }, uid);
    else await ctx.db.deliveryLogs.insert({ announcement_id: id, recipient_user_id: uid, channel: 'IN_APP_PORTAL', status: 'SENT', attempts: 1, last_error: '', branch_id: 'ALL', sent_at: now, delivered_at: now, read_at: now, ack_at: now }, uid);
    return sendSuccess(req, 'Đã ghi nhận xác nhận đọc bản tin thành công', { id, ack_at: now });
  });
  app.post('/api/mkt/media/probe', { preHandler: requirePermission(...COMMS_PERMS) }, async (req) => {
    const { url } = z.object({ url: z.string().trim().min(4, 'Vui lòng nhập đường dẫn tệp cần kiểm tra') }).parse(req.body);
    const info = await probeMktMediaSource(ctx, url);
    return sendSuccess(req, info.reachable ? 'Đã tự động nhận diện dung lượng và định dạng tệp' : 'Chưa đọc trực tiếp được dung lượng từ liên kết này', info);
  });
  const patchAssetDriveId = (assetId: string, localId: string, sync?: (cb: (driveId: string) => Promise<unknown>) => void) =>
    sync?.(async (driveId) => { const cur = ctx.db.mediaAssets.get(assetId); if (cur && cur.drive_file_id === localId) await ctx.db.mediaAssets.update(cur.id, cur.version, { drive_file_id: driveId }, 'system-drive-sync'); });
  app.post('/api/mkt/media', { preHandler: requirePermission(...COMMS_PERMS) }, async (req, reply) => {
    const body = zMediaBody.parse(req.body), code = body.code || `MED-${String(ctx.db.mediaAssets.all(true).length + 1).padStart(3, '0')}`;
    const up = body.file_base64 ? await persistMktMediaUpload(ctx, { base64: body.file_base64, fileName: body.file_name, mimeType: body.mime_type, asyncDrive: true }) : null;
    const rawRef = (body.drive_file_id || body.drive_url).trim();
    const probed = (!up && rawRef && !rawRef.startsWith('/api/mkt/media/files/') && body.size_bytes <= 0) ? await probeMktMediaSource(ctx, rawRef) : null;
    const driveRef = up ? up.fileId : (rawRef && !rawRef.startsWith('/api/mkt/media/files/') ? (extractGoogleDriveFileId(rawRef) || rawRef) : 'drive://internal');
    const created = await ctx.db.mediaAssets.insert({ file_name: body.file_name, mime_type: up?.mimeType ?? (probed?.reachable ? probed.mimeType : body.mime_type), size_bytes: up?.sizeBytes ?? (probed?.reachable ? probed.sizeBytes : body.size_bytes), drive_file_id: driveRef, category: body.category, is_internal_only: body.is_internal_only, code, uploaded_by: req.auth!.user.id }, req.auth!.user.id);
    if (up) patchAssetDriveId(created.id, up.fileId, up.syncDrive);
    return reply.code(201), sendSuccess(req, 'Đã lưu tệp vào Kho Media nội bộ an toàn', enrichMediaAsset(ctx, created, req.auth!.user, canModify));
  });
  app.put('/api/mkt/media/:id', { preHandler: requirePermission(...COMMS_PERMS) }, async (req) => {
    const { id } = req.params as { id: string }, body = zMediaBody.parse(req.body), before = ctx.db.mediaAssets.get(id);
    if (!before) throw Errors.notFound('Tệp Media', id);
    if (!canModify(req.auth!.user, before)) throw Errors.forbidden('Bạn chỉ được phép chỉnh sửa tệp Media do chính mình tải lên (ngoại trừ Quản trị viên)');
    const up = body.file_base64 ? await persistMktMediaUpload(ctx, { base64: body.file_base64, fileName: body.file_name, mimeType: body.mime_type, asyncDrive: true }) : null;
    const rawRef = (body.drive_file_id || body.drive_url).trim();
    const probed = (!up && rawRef && !rawRef.startsWith('/api/mkt/media/files/') && (body.size_bytes <= 0 || rawRef !== before.drive_file_id)) ? await probeMktMediaSource(ctx, rawRef) : null;
    const driveRef = up ? up.fileId : (rawRef && !rawRef.startsWith('/api/mkt/media/files/') ? (extractGoogleDriveFileId(rawRef) || rawRef) : before.drive_file_id);
    const updated = await ctx.db.mediaAssets.update(id, body.version ?? before.version, { file_name: body.file_name, mime_type: up?.mimeType ?? (probed?.reachable ? probed.mimeType : body.mime_type), size_bytes: up?.sizeBytes ?? (probed?.reachable ? probed.sizeBytes : body.size_bytes), drive_file_id: driveRef, category: body.category, is_internal_only: body.is_internal_only }, req.auth!.user.id);
    if (up) patchAssetDriveId(updated.id, up.fileId, up.syncDrive);
    return sendSuccess(req, 'Đã cập nhật thông tin tệp Media', enrichMediaAsset(ctx, updated, req.auth!.user, canModify));
  });
  app.delete('/api/mkt/media/:id', { preHandler: requirePermission(...COMMS_PERMS) }, async (req) => {
    const { id } = req.params as { id: string }, before = ctx.db.mediaAssets.get(id), deleteRelated = parseCascadeDeleteFlag(req);
    if (!before) throw Errors.notFound('Tệp Media', id);
    if (!canModify(req.auth!.user, before)) throw Errors.forbidden('Bạn chỉ được phép xóa tệp Media do chính mình tải lên (ngoại trừ Quản trị viên)');
    const res = await deleteMediaWithCascade(ctx, before, deleteRelated, req.auth!.user.id);
    return sendSuccess(req, deleteRelated && res.deletedAnnouncementsCount > 0 ? `Đã xóa tệp Media và ${res.deletedAnnouncementsCount} bản tin đang sử dụng tệp này` : 'Đã xóa tệp Media khỏi kho lưu trữ', res);
  });

  app.post('/api/mkt/delivery-logs/:id/retry', { preHandler: requirePermission(...COMMS_PERMS) }, async (req) => {
    const { id } = req.params as { id: string }, log = ctx.db.deliveryLogs.get(id);
    if (!log) throw Errors.notFound('Nhật ký gửi thông báo', id);
    const updated = await ctx.db.deliveryLogs.update(id, log.version, { status: 'SENT', attempts: (log.attempts || 1) + 1, last_error: '', sent_at: nowIso(), delivered_at: nowIso() }, req.auth!.user.id);
    return sendSuccess(req, `Đã thử gửi lại thành công (Lần thử thứ ${updated.attempts})`, updated);
  });
  await jobPositionsAndAudiencesRoutes(app, ctx);
}

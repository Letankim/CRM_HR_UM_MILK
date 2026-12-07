import { STATUS_VISUAL_MAP } from '@umbm/shared';
import { exportToExcel } from '@/lib/export-excel';
import { MEDIA_CATEGORY_LABELS, formatMediaBytes, resolveMediaMimeLabel } from './MediaAttachmentCards';

type Row = Record<string, unknown>;

const ANC_PRIORITY_LABEL: Record<string, string> = { URGENT: 'Khẩn cấp', HIGH: 'Quan trọng', NORMAL: 'Thông thường' };
const ANC_STATUS_LABEL: Record<string, string> = { SENT: 'Đã phát', SCHEDULED: 'Đã lên lịch', FAILED: 'Lỗi gửi', DRAFT: 'Bản nháp' };
const CHANNEL_LABEL: Record<string, string> = { EMAIL: 'Email Doanh nghiệp', IN_APP_SOCKET: 'Thông báo Realtime', IN_APP: 'Cổng Nội bộ' };

export function exportAnnouncementsExcel(rows: Row[]) {
  exportToExcel({
    fileName: 'Ban_Tin_Da_Chon',
    sheetTitle: 'Bản tin đã chọn',
    columns: [
      { header: 'Mã tin', render: (r) => String(r.announcement_code ?? '') },
      { header: 'Tiêu đề', render: (r) => String(r.title ?? '') },
      { header: 'Nhóm người nhận', render: (r) => String(r.audienceLabel ?? 'Toàn công ty') },
      { header: 'Mức độ', render: (r) => ANC_PRIORITY_LABEL[String(r.priority || '')] ?? 'Thông thường' },
      { header: 'Trạng thái', render: (r) => ANC_STATUS_LABEL[String(r.status || '')] ?? 'Bản nháp' },
    ],
    rows,
  });
}

export function exportAudiencesExcel(rows: Row[]) {
  exportToExcel({
    fileName: 'Nhom_Nguoi_Nhan_Da_Chon',
    sheetTitle: 'Nhóm người nhận',
    columns: [{ header: 'Tên nhóm', render: (r) => String(r.label ?? '') }, { header: 'Quy mô dự kiến', render: (r) => String(r.recipientCount ?? 0) }],
    rows,
  });
}

export function exportCampaignsExcel(rows: Row[]) {
  exportToExcel({
    fileName: 'Chien_Dich_Da_Chon',
    sheetTitle: 'Chiến dịch đã chọn',
    columns: [
      { header: 'Mã chiến dịch', render: (r) => String(r.campaign_code ?? '') },
      { header: 'Tên chiến dịch', render: (r) => String(r.name ?? '') },
      { header: 'Kênh phát', render: (r) => CHANNEL_LABEL[String(r.channel || '')] ?? 'Cổng Nội bộ' },
      { header: 'Trạng thái', render: (r) => STATUS_VISUAL_MAP[String(r.status || '')]?.label ?? String(r.statusLabel || 'Đang chạy') },
    ],
    rows,
  });
}

export function exportMediaExcel(rows: Row[]) {
  exportToExcel({
    fileName: 'Kho_Media_Da_Chon',
    sheetTitle: 'Kho Media đã chọn',
    columns: [
      { header: 'Mã tệp', render: (r) => String(r.code ?? 'MED') },
      { header: 'Tên tệp', render: (r) => String(r.file_name ?? '') },
      { header: 'Phân loại', render: (r) => MEDIA_CATEGORY_LABELS[String(r.category || 'BANNER')] ?? 'Tài liệu nội bộ' },
      { header: 'Định dạng', render: (r) => resolveMediaMimeLabel(String(r.mime_type || ''), String(r.file_name || '')) },
      { header: 'Dung lượng', render: (r) => formatMediaBytes(r.size_bytes) },
      { header: 'Nguồn lưu trữ', render: (r) => String(r.storageSourceLabel || 'Google Drive Hệ thống') },
    ],
    rows,
  });
}

export function exportDeliveryLogsExcel(rows: Row[]) {
  exportToExcel({
    fileName: 'Lich_Su_Gui_Tin_Da_Chon',
    sheetTitle: 'Lịch sử gửi tin',
    columns: [
      { header: 'Thông báo', render: (r) => String(r.announcementTitle ?? '') },
      { header: 'Người nhận', render: (r) => String(r.recipientName ?? '') },
      { header: 'Trạng thái gửi', render: (r) => STATUS_VISUAL_MAP[String(r.status || '')]?.label ?? String(r.statusLabel || 'Đã gửi') },
      { header: 'Xác nhận đọc', render: (r) => String(r.readReceiptLabel ?? '') },
    ],
    rows,
  });
}

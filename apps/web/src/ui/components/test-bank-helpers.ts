import { STATUS_VISUAL_MAP } from '@umbm/shared';
import { exportToExcel } from '@/lib/export-excel';
import { resolveAsgStatus } from './ExamTestCenter';

type Row = Record<string, unknown>;

export function exportTestBankExcel(rows: Row[]) {
  exportToExcel({
    fileName: 'Ngan_hang_bo_de_TEST.xls',
    sheetTitle: 'Ngân hàng Bộ đề Kiểm tra Nghiệp vụ',
    columns: [
      { header: 'Mã bộ đề', key: 'code' },
      { header: 'Tên bộ đề', key: 'title' },
      { header: 'Nhóm vị trí', key: 'staffGroupLabel' },
      { header: 'Thời gian (phút)', key: 'duration_minutes', align: 'right' },
      { header: 'Điểm chuẩn (%)', key: 'pass_percent', align: 'right' },
      { header: 'Trạng thái', render: (r) => STATUS_VISUAL_MAP[String(r.status || '')]?.label ?? String(r.statusLabel || 'Đã phê duyệt') },
    ],
    rows,
  });
}

export function exportTestAssignmentsExcel(rows: Row[]) {
  exportToExcel({
    fileName: 'Dot_giao_bai_TEST.xls',
    sheetTitle: 'Danh sách Đợt Giao Bài Kiểm Tra & Kết Quả',
    columns: [
      { header: 'Mã đợt giao', key: 'assignment_code' },
      { header: 'Nhân sự', key: 'employeeName' },
      { header: 'Bộ đề', key: 'testTitle' },
      { header: 'Lượt đã thi', key: 'attempts_used', align: 'right' },
      { header: 'Hạn nộp', key: 'close_at' },
      { header: 'Điểm cao nhất (%)', key: 'best_score_percent', align: 'right' },
      { header: 'Trạng thái', render: (r) => { const st = resolveAsgStatus(r); return STATUS_VISUAL_MAP[st]?.label ?? 'Chưa làm'; } },
    ],
    rows,
  });
}

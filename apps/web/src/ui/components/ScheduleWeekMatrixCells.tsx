'use client';

import { EyeOutlined, PlusOutlined } from '@ant-design/icons';
import { Button, Flex, Space, Tag, Tooltip } from 'antd';
import type { ScheduleAssignmentItem } from './ScheduleFormModal';
import type { MatrixOffRequest } from './schedule-matrix-grouping';
import { canViewShiftAttendanceDetail } from './ShiftAttendanceDetailModal';

const LEGEND_ITEMS = {
  live: [
    { key: 'pub', label: 'Có ca', bg: '#EFF6FF', border: '#93C5FD', color: '#1D4ED8' },
    { key: 'done', label: 'Hoàn thành', bg: '#F0FDF4', border: '#86EFAC', color: '#15803D' },
    { key: 'draft', label: 'Chờ duyệt', bg: '#FFFBEB', border: '#FCD34D', color: '#B45309' },
    { key: 'abs', label: 'Vắng mặt', bg: '#FEF2F2', border: '#FECACA', color: '#B91C1C' },
    { key: 'leave', label: 'Nghỉ OFF', bg: '#FFF7ED', border: '#FDBA74', color: '#C2410C' },
    { key: 'off', label: 'OFF', bg: '#F8FAFC', border: '#CBD5E1', color: '#64748B' },
  ],
  planner: [
    { key: 'exist', label: 'Có ca (Đã có)', bg: '#F0FDF4', border: '#86EFAC', color: '#15803D' },
    { key: 'plan', label: 'Có ca (Dự kiến)', bg: '#EFF6FF', border: '#93C5FD', color: '#1D4ED8' },
    { key: 'cover', label: 'Có ca (Bù OFF)', bg: '#ECFEFF', border: '#67E8F9', color: '#0E7490' },
    { key: 'leave', label: 'Nghỉ OFF', bg: '#FFF7ED', border: '#FDBA74', color: '#C2410C' },
    { key: 'off', label: 'OFF', bg: '#F8FAFC', border: '#CBD5E1', color: '#64748B' },
  ],
} as const;

export function ScheduleMatrixLegend({ mode }: { mode: 'live' | 'planner' }) {
  return (
    <Flex wrap align="center" gap={12} style={{ marginBottom: 10, padding: '6px 10px', background: '#F8FAFC', border: '1px solid #E5E7EB', borderRadius: 4, fontSize: 12 }}>
      <span style={{ fontWeight: 600, color: '#475569' }}>Chú thích trạng thái:</span>
      {LEGEND_ITEMS[mode].map((it) => (
        <Space key={it.key} size={5}>
          <span style={{ width: 12, height: 12, borderRadius: 2, background: it.bg, border: `1px solid ${it.border}`, display: 'inline-block', verticalAlign: 'middle' }} />
          <span style={{ color: it.color, fontWeight: 600 }}>{it.label}</span>
        </Space>
      ))}
    </Flex>
  );
}

interface ScheduleEmployeeDayCellProps {
  cellItems: ScheduleAssignmentItem[];
  offReq?: MatrixOffRequest;
  otherShiftLabels: string[];
  employeeId: string;
  employeeName: string;
  dateStr: string;
  shiftCode: string;
  canAssign: boolean;
  onEditItem: (item: ScheduleAssignmentItem) => void;
  onAddAtCell: (dateStr: string, shiftCode?: string, employeeId?: string) => void;
  onViewAttendance?: (item: ScheduleAssignmentItem) => void;
}

export function ScheduleEmployeeDayCell({
  cellItems, offReq, otherShiftLabels, employeeId, employeeName, dateStr, shiftCode, canAssign, onEditItem, onAddAtCell, onViewAttendance,
}: ScheduleEmployeeDayCellProps) {
  if (cellItems.length > 0) {
    return (
      <Space direction="vertical" size={4} style={{ width: '100%' }}>
        {cellItems.map((item) => {
          const isLeave = item.dayType === 'OFF' || item.status === 'ON_LEAVE';
          const isAbsent = item.status === 'ABSENT';
          const isDone = item.status === 'COMPLETED';
          const isDraft = item.status === 'DRAFT';
          const bg = isLeave ? '#FFF7ED' : isAbsent ? '#FEF2F2' : isDone ? '#F0FDF4' : isDraft ? '#FFFBEB' : '#EFF6FF';
          const bd = isLeave ? '#FDBA74' : isAbsent ? '#FECACA' : isDone ? '#86EFAC' : isDraft ? '#FCD34D' : '#93C5FD';
          const textColor = isLeave ? '#C2410C' : isAbsent ? '#B91C1C' : isDone ? '#15803D' : isDraft ? '#B45309' : '#1D4ED8';
          const mainLabel = isLeave ? 'Nghỉ OFF' : isAbsent ? 'Vắng mặt' : 'Có ca';
          const subTag = isDraft
            ? { color: 'gold', label: 'Chờ duyệt' }
            : isDone
              ? { color: 'green', label: item.attendanceStatusLabel && item.attendanceStatusColor !== 'default' ? item.attendanceStatusLabel : 'Hoàn thành' }
              : item.attendanceStatusLabel && item.attendanceStatusColor !== 'default'
                ? { color: item.attendanceStatusColor || 'blue', label: item.attendanceStatusLabel }
                : null;
          return (
            <Tooltip key={item.id} title={`${item.employeeName} (${item.employeeStageLabel}) · ${item.shiftLabel} (${item.startAt}–${item.endAt}) · ${item.statusLabel}${item.note ? ` · ${item.note}` : ''}`}>
              <div
                onClick={() => onEditItem(item)}
                style={{ padding: '5px 6px', borderRadius: 4, cursor: 'pointer', background: bg, border: `1px solid ${bd}`, textAlign: 'center' }}
              >
                <Flex justify="center" align="center" gap={5} wrap>
                  <span style={{ fontWeight: 700, fontSize: 12, color: textColor }}>{mainLabel}</span>
                  {!isLeave && <span className="num" style={{ fontSize: 11, color: '#475569' }}>{item.scheduledHours}h</span>}
                </Flex>
                {subTag && (
                  <div style={{ marginTop: 3 }}>
                    <Tag color={subTag.color} style={{ margin: 0, borderRadius: 2, fontSize: 10, whiteSpace: 'normal', maxWidth: '100%', lineHeight: 1.25 }}>
                      {subTag.label}
                    </Tag>
                  </div>
                )}
                {onViewAttendance && canViewShiftAttendanceDetail(item) && (
                  <div style={{ marginTop: 3 }}>
                    <Button size="small" type="link" icon={<EyeOutlined />} onClick={(e) => { e.stopPropagation(); onViewAttendance(item); }} style={{ padding: 0, height: 16, fontSize: 11, fontWeight: 600 }}>
                      Điểm danh
                    </Button>
                  </div>
                )}
              </div>
            </Tooltip>
          );
        })}
      </Space>
    );
  }

  if (offReq) {
    return (
      <Tooltip title={`${employeeName} · Đơn nghỉ OFF (${offReq.statusLabel})${offReq.reason ? ` · ${offReq.reason}` : ''}`}>
        <div style={{ padding: '5px 6px', borderRadius: 4, background: '#FFF7ED', border: '1px solid #FDBA74', textAlign: 'center' }}>
          <div style={{ fontWeight: 700, fontSize: 12, color: '#C2410C' }}>Nghỉ OFF</div>
          {(offReq.status === 'PENDING' || offReq.status === 'DRAFT') && (
            <Tag color="gold" style={{ margin: '3px 0 0', borderRadius: 2, fontSize: 10, lineHeight: 1.25 }}>Chờ duyệt</Tag>
          )}
        </div>
      </Tooltip>
    );
  }

  const tip = otherShiftLabels.length > 0
    ? `${employeeName}: Không xếp khung ca này (đang làm ${otherShiftLabels.join(', ')})`
    : canAssign
      ? `${employeeName}: OFF — Bấm để phân ca ngày ${dateStr}`
      : `${employeeName}: OFF`;
  return (
    <Tooltip title={tip}>
      <div
        onClick={canAssign ? () => onAddAtCell(dateStr, shiftCode, employeeId) : undefined}
        style={{
          padding: '5px 6px', borderRadius: 4, background: '#F8FAFC', border: '1px dashed #CBD5E1',
          color: '#64748B', fontSize: 12, fontWeight: 600, textAlign: 'center', cursor: canAssign ? 'pointer' : 'default',
        }}
      >
        <span>OFF</span>
        {canAssign && <PlusOutlined style={{ fontSize: 10, marginLeft: 4, color: '#94A3B8' }} />}
      </div>
    </Tooltip>
  );
}

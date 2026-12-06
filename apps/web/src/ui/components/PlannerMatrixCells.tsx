'use client';

import { Flex, Space, Tag, Tooltip } from 'antd';
import type { PlannerMatrixCellItem } from './schedule-planner-types';
import type { MatrixOffRequest } from './schedule-matrix-grouping';

interface PlannerEmployeeDayCellProps {
  outRange: boolean;
  cellItems: PlannerMatrixCellItem[];
  offReq?: MatrixOffRequest;
  otherShiftLabels: string[];
  employeeName: string;
  isLocked: boolean;
}

export function PlannerEmployeeDayCell({
  outRange, cellItems, offReq, otherShiftLabels, employeeName, isLocked,
}: PlannerEmployeeDayCellProps) {
  if (outRange) {
    return <div style={{ textAlign: 'center', fontSize: 11, color: '#94A3B8' }}>—</div>;
  }

  if (cellItems.length > 0) {
    return (
      <Space direction="vertical" size={4} style={{ width: '100%' }}>
        {cellItems.map((item) => {
          const isAbsent = isLocked && item.status === 'ABSENT';
          const isDone = isLocked && item.status === 'COMPLETED';
          const bg = isAbsent ? '#FEF2F2' : isLocked ? (isDone ? '#F0FDF4' : '#EFF6FF') : item.isPlanned ? (item.isCoverShift ? '#ECFEFF' : '#EFF6FF') : '#F0FDF4';
          const bd = isAbsent ? '#FECACA' : isLocked ? (isDone ? '#86EFAC' : '#93C5FD') : item.isPlanned ? (item.isCoverShift ? '#67E8F9' : '#93C5FD') : '#86EFAC';
          const textColor = isAbsent ? '#B91C1C' : isLocked ? (isDone ? '#15803D' : '#1D4ED8') : item.isPlanned ? (item.isCoverShift ? '#0E7490' : '#1D4ED8') : '#15803D';
          const mainLabel = isAbsent ? 'Vắng mặt' : 'Có ca';
          const tagColor = isAbsent ? 'red' : isDone ? 'green' : isLocked ? 'geekblue' : item.isPlanned ? (item.isCoverShift ? 'cyan' : 'blue') : 'green';
          const tagText = isLocked ? (isDone ? 'Hoàn thành' : item.statusLabel) : item.isPlanned ? (item.isCoverShift ? 'Bù OFF' : 'Dự kiến') : 'Đã có';
          return (
            <Tooltip key={item.key} title={`${item.employeeName} (${item.stageLabel}) · ${item.branchName}${item.note ? ` · ${item.note}` : ''}`}>
              <div style={{ padding: '5px 6px', borderRadius: 4, background: bg, border: `1px solid ${bd}`, textAlign: 'center' }}>
                <Flex justify="center" align="center" gap={5} wrap>
                  <span style={{ fontWeight: 700, fontSize: 12, color: textColor }}>{mainLabel}</span>
                  <span className="num" style={{ fontSize: 11, color: '#475569' }}>{item.hours}h</span>
                </Flex>
                <div style={{ marginTop: 3 }}>
                  <Tag color={tagColor} style={{ margin: 0, borderRadius: 2, fontSize: 10, whiteSpace: 'normal', lineHeight: 1.25 }}>{tagText}</Tag>
                </div>
              </div>
            </Tooltip>
          );
        })}
      </Space>
    );
  }

  if (offReq) {
    const tagText = !isLocked && (offReq.status === 'PENDING' || offReq.status === 'DRAFT') ? 'Sẽ duyệt' : offReq.statusLabel;
    return (
      <Tooltip title={`${employeeName} · Đơn nghỉ OFF (${offReq.statusLabel})${offReq.reason ? ` · ${offReq.reason}` : ''}`}>
        <div style={{ padding: '5px 6px', borderRadius: 4, background: '#FFF7ED', border: '1px solid #FB923C', textAlign: 'center' }}>
          <div style={{ fontWeight: 700, fontSize: 12, color: '#C2410C' }}>Nghỉ OFF</div>
          <Tag color={offReq.status === 'APPROVED' ? 'green' : 'gold'} style={{ margin: '3px 0 0', borderRadius: 2, fontSize: 10, lineHeight: 1.25 }}>
            {tagText}
          </Tag>
        </div>
      </Tooltip>
    );
  }

  const tip = otherShiftLabels.length > 0
    ? `${employeeName}: Không xếp khung ca này (làm ${otherShiftLabels.join(', ')})`
    : `${employeeName}: Trống ca`;
  return (
    <Tooltip title={tip}>
      <div style={{ padding: '5px 6px', borderRadius: 4, background: '#FFFFFF', border: '1px dashed #CBD5E1', color: '#64748B', fontSize: 12, fontWeight: 600, textAlign: 'center' }}>
        Trống ca
      </div>
    </Tooltip>
  );
}

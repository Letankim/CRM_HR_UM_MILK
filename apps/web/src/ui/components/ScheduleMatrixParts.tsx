'use client';

import { Flex, Tag } from 'antd';
import type { Dayjs } from 'dayjs';
import type { RefObject } from 'react';
import { BRAND } from '../theme';
import { WEEKDAY_NAMES, type MatrixEmployeeRow } from './schedule-matrix-grouping';

export function ScheduleMatrixTableHead({
  leftWidth,
  days,
  todayStr,
  validDateRange,
  todayColRef,
}: {
  leftWidth: number;
  days: Dayjs[];
  todayStr: string;
  validDateRange?: { start: string; end: string };
  todayColRef?: RefObject<HTMLTableCellElement | null>;
}) {
  return (
    <thead>
      <tr>
        <th style={{ width: leftWidth, padding: '10px 12px', background: '#F8FAFC', border: `1px solid ${BRAND.border}`, textAlign: 'left', position: 'sticky', left: 0, zIndex: 2 }}>
          Khung ca / Nhân sự
        </th>
        {days.map((d, i) => {
          const dStr = d.format('YYYY-MM-DD');
          const isToday = dStr === todayStr;
          const outRange = Boolean(validDateRange && (dStr < validDateRange.start || dStr > validDateRange.end));
          return (
            <th
              key={dStr}
              ref={isToday ? todayColRef : undefined}
              style={{
                padding: '8px 8px',
                background: outRange ? '#F1F5F9' : isToday ? '#EFF6FF' : '#F8FAFC',
                border: `1px solid ${isToday ? '#93C5FD' : BRAND.border}`,
                textAlign: 'center',
                opacity: outRange ? 0.55 : 1,
              }}
            >
              <div style={{ fontSize: 12, fontWeight: 700, color: isToday ? BRAND.primary : '#0F172A' }}>{WEEKDAY_NAMES[i]}{isToday ? ' · Hôm nay' : ''}</div>
              <div className="num" style={{ fontSize: 11, color: isToday ? BRAND.primary : '#64748B', fontWeight: isToday ? 600 : 400 }}>{d.format('DD/MM')}</div>
            </th>
          );
        })}
      </tr>
    </thead>
  );
}

export function MatrixShiftSeparatorRow() {
  return (
    <tr aria-hidden="true">
      <td colSpan={8} style={{ height: 10, padding: 0, background: '#F1F5F9', borderLeft: 'none', borderRight: 'none', borderTop: `1px solid ${BRAND.border}`, borderBottom: `1px solid ${BRAND.border}` }} />
    </tr>
  );
}

export function MatrixShiftGroupLeftCell({ label, time, color, headerBg = '#F8FAFC', empCount }: { label: string; time: string; color: string; headerBg?: string; empCount: number }) {
  return (
    <td style={{ padding: '8px 12px', border: `1px solid ${BRAND.border}`, borderTop: `2px solid ${color}`, borderLeft: `4px solid ${color}`, background: headerBg, position: 'sticky', left: 0, zIndex: 1 }}>
      <Flex justify="space-between" align="center" gap={6} wrap>
        <span style={{ fontWeight: 700, color, fontSize: 13 }}>{label}</span>
        <Tag style={{ margin: 0, borderRadius: 2, fontSize: 10 }}>{empCount > 0 ? `${empCount} nhân sự` : 'Chưa có ca'}</Tag>
      </Flex>
      <div className="num" style={{ fontSize: 11, color: '#64748B', marginTop: 2 }}>{time}</div>
    </td>
  );
}

export function MatrixEmployeeLeftCell<T>({
  emp,
  accentColor,
  rowTint,
  showBranchCode,
  offOnly = false,
}: {
  emp: MatrixEmployeeRow<T>;
  accentColor: string;
  rowTint?: string;
  showBranchCode: boolean;
  offOnly?: boolean;
}) {
  return (
    <td style={{ padding: '8px 12px 8px 16px', border: `1px solid ${BRAND.border}`, borderLeft: `4px solid ${offOnly ? '#F59E0B' : accentColor}`, background: offOnly ? '#FFFDF5' : (rowTint || '#FFFFFF'), position: 'sticky', left: 0, zIndex: 1 }}>
      <div style={{ fontWeight: 600, fontSize: 12.5, color: '#0F172A', lineHeight: 1.35 }}>{emp.employeeName}</div>
      {offOnly ? (
        <Tag color="gold" style={{ margin: '3px 0 0', borderRadius: 2, fontSize: 10 }}>{emp.employeeCode}</Tag>
      ) : (
        <Flex align="center" gap={4} wrap style={{ marginTop: 3 }}>
          <Tag color={emp.stage === 'OFFICIAL' ? 'green' : 'blue'} style={{ margin: 0, borderRadius: 2, fontSize: 10 }}>{emp.employeeCode}</Tag>
          {showBranchCode && emp.branchCode && <Tag style={{ margin: 0, borderRadius: 2, fontSize: 10 }}>{emp.branchCode}</Tag>}
          <span className="num" style={{ fontSize: 11, color: '#64748B' }}>{emp.shiftCount} ca · {emp.totalHours}h</span>
        </Flex>
      )}
    </td>
  );
}

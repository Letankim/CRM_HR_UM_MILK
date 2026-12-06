'use client';

import { Button, Card, Flex, Space, Tag, Tooltip, Typography } from 'antd';
import { CalendarOutlined, LeftOutlined, PlusOutlined, RightOutlined } from '@ant-design/icons';
import dayjs, { type Dayjs } from 'dayjs';
import { Fragment, useEffect, useMemo, useRef } from 'react';
import { useShiftTemplates } from '../hooks/useShiftTemplates';
import { computePerBranchStaffingBadges, useStaffingRules } from '../hooks/useStaffingRules';
import { BRAND } from '../theme';
import type { ScheduleAssignmentItem } from './ScheduleFormModal';
import { MatrixEmployeeLeftCell, MatrixShiftGroupLeftCell, MatrixShiftSeparatorRow, ScheduleMatrixTableHead } from './ScheduleMatrixParts';
import { ScheduleEmployeeDayCell, ScheduleMatrixLegend } from './ScheduleWeekMatrixCells';
import {
  buildShiftEmployeeGroups,
  lookupOffRequest,
  otherShiftLabelsForDay,
  type MatrixOffRequest,
} from './schedule-matrix-grouping';

export function getMonday(d: Dayjs): Dayjs {
  const day = d.day();
  const diff = day === 0 ? -6 : 1 - day;
  return d.add(diff, 'day').startOf('day');
}

interface ScheduleCellHandlers {
  assignments: ScheduleAssignmentItem[];
  offRequests?: MatrixOffRequest[];
  canEdit: boolean;
  hideStaffingBadge?: boolean;
  isPartialFilter?: boolean;
  onAddAtCell: (dateStr: string, shiftCode?: string, employeeId?: string) => void;
  onEditItem: (item: ScheduleAssignmentItem) => void;
  onViewAttendance?: (item: ScheduleAssignmentItem) => void;
}

export interface ScheduleWeekMatrixProps extends ScheduleCellHandlers {
  todayDate?: string;
  selectedBranchId?: string;
  weekStart: Dayjs;
  onWeekStartChange: (updater: (prev: Dayjs) => Dayjs) => void;
}

/** Chế độ xem Lưới Lịch Tuần (Khung ca -> Nhân sự × Ngày), hiển thị Có ca / Nghỉ OFF / OFF từng ngày. */
export function ScheduleWeekMatrix({
  todayDate, selectedBranchId = 'ALL', assignments, offRequests = [], canEdit, hideStaffingBadge = false, isPartialFilter = false,
  onAddAtCell, onEditItem, onViewAttendance, weekStart, onWeekStartChange,
}: ScheduleWeekMatrixProps) {
  const { rules, branchCodeById } = useStaffingRules(!hideStaffingBadge);
  const effectiveToday = todayDate || dayjs().format('YYYY-MM-DD');
  const nowHm = dayjs().format('HH:mm');
  const currentWeekMonday = getMonday(dayjs(effectiveToday));
  const isCurrentWeek = weekStart.format('YYYY-MM-DD') === currentWeekMonday.format('YYYY-MM-DD');
  const days = useMemo(() => Array.from({ length: 7 }, (_, idx) => weekStart.add(idx, 'day')), [weekStart]);
  const weekDates = useMemo(() => days.map((d) => d.format('YYYY-MM-DD')), [days]);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const todayColRef = useRef<HTMLTableCellElement | null>(null);
  const { shifts: dynamicShifts } = useShiftTemplates();

  const { groups, offByEmpDate, otherShiftByEmpDate, unmatchedOffEmployees } = useMemo(
    () =>
      buildShiftEmployeeGroups({
        dynamicShifts,
        weekDates,
        items: assignments,
        offRequests,
        extract: (a) => ({
          employeeId: a.employeeId,
          employeeCode: a.employeeCode,
          employeeName: a.employeeName,
          stage: a.employeeStage,
          stageLabel: a.employeeStageLabel,
          branchId: a.branchId,
          branchCode: branchCodeById.get(a.branchId) ?? '',
          branchName: a.branchName,
          workDate: a.workDate,
          shiftCode: a.shiftCode,
          shiftLabel: a.shiftLabel,
          startAt: a.startAt,
          endAt: a.endAt,
          hours: a.scheduledHours,
          isOff: a.dayType === 'OFF' || a.status === 'ON_LEAVE',
        }),
      }),
    [dynamicShifts, weekDates, assignments, offRequests, branchCodeById],
  );

  useEffect(() => {
    const container = scrollContainerRef.current;
    const todayEl = todayColRef.current;
    if (container && todayEl && container.scrollWidth > container.clientWidth + 20) {
      container.scrollTo({ left: Math.max(0, todayEl.offsetLeft - 225), behavior: 'smooth' });
    }
  }, [weekStart, effectiveToday, groups.length]);

  return (
    <Card
      size="small"
      title={
        <Flex justify="space-between" align="center" wrap gap={10}>
          <Space size={8} wrap>
            <Typography.Text strong>Lưới Lịch Tuần ({weekStart.format('DD/MM/YYYY')} – {weekStart.add(6, 'day').format('DD/MM/YYYY')})</Typography.Text>
            {isCurrentWeek && <Tag color="blue" style={{ borderRadius: 2, margin: 0 }}>Tuần hiện tại</Tag>}
            {canEdit ? <Tag color="blue" style={{ borderRadius: 2, margin: 0 }}>Bấm ô Có ca hoặc Trống ca để thêm / sửa</Tag> : <Tag style={{ borderRadius: 2, margin: 0 }}>Chế độ xem lịch (Chỉ đọc)</Tag>}
          </Space>
          <Space size={6} wrap>
            <Button size="small" icon={<LeftOutlined />} onClick={() => onWeekStartChange((w) => w.subtract(7, 'day'))}>Tuần trước</Button>
            <Button size="small" type={isCurrentWeek ? 'primary' : 'default'} ghost={isCurrentWeek} icon={<CalendarOutlined />} onClick={() => onWeekStartChange(() => currentWeekMonday)}>
              Tuần hiện tại ({currentWeekMonday.format('DD/MM')} – {currentWeekMonday.add(6, 'day').format('DD/MM')})
            </Button>
            <Button size="small" icon={<RightOutlined />} onClick={() => onWeekStartChange((w) => w.add(7, 'day'))}>Tuần sau</Button>
          </Space>
        </Flex>
      }
    >
      <ScheduleMatrixLegend mode="live" />
      <div ref={scrollContainerRef} style={{ overflowX: 'auto', maxWidth: '100%', WebkitOverflowScrolling: 'touch' }}>
        <table style={{ width: '100%', borderCollapse: 'collapse', tableLayout: 'fixed', minWidth: 1020 }}>
          <ScheduleMatrixTableHead leftWidth={225} days={days} todayStr={effectiveToday} todayColRef={todayColRef} />
          <tbody>
            {groups.map((shift, idx) => (
              <Fragment key={shift.code}>
                {idx > 0 && <MatrixShiftSeparatorRow />}
                <tr style={{ background: shift.headerBg }}>
                  <MatrixShiftGroupLeftCell label={shift.label} time={shift.time} color={shift.color} headerBg={shift.headerBg} empCount={shift.employees.length} />
                  {weekDates.map((dateStr) => {
                    const dayItems = shift.byDate.get(dateStr) ?? [];
                    const workCount = dayItems.filter((a) => a.dayType !== 'OFF' && a.status !== 'ON_LEAVE').length;
                    const isAssignable = canEdit && (dateStr > effectiveToday || (dateStr === effectiveToday && shift.startTime > nowHm));
                    const badges = !hideStaffingBadge ? computePerBranchStaffingBadges({ cellItems: dayItems, rules, branchCodeById, selectedBranchId, shiftCode: shift.code, suppressShortage: isPartialFilter }) : [];
                    return (
                      <td key={`${shift.code}-hdr-${dateStr}`} style={{ padding: '6px 8px', border: `1px solid ${BRAND.border}`, borderTop: `2px solid ${shift.color}`, background: dateStr === effectiveToday ? '#EFF6FF' : shift.headerBg, textAlign: 'center', verticalAlign: 'middle' }}>
                        <Space direction="vertical" size={4} style={{ width: '100%' }}>
                          {badges.map((b) => <Tooltip key={b.key} title={b.tooltip}><Tag color={b.color} style={{ margin: 0, borderRadius: 2, fontSize: 10, fontWeight: 600 }}>{b.label}</Tag></Tooltip>)}
                          {badges.length === 0 && workCount > 0 && <Tag color="blue" style={{ margin: 0, borderRadius: 2, fontSize: 10 }}>{workCount} người</Tag>}
                          {isAssignable && <Button type="dashed" size="small" block icon={<PlusOutlined />} onClick={() => onAddAtCell(dateStr, shift.code)} style={{ fontSize: 11, height: 22 }}>Phân ca</Button>}
                        </Space>
                      </td>
                    );
                  })}
                </tr>
                {shift.employees.length === 0 ? (
                  <tr>
                    <td colSpan={8} style={{ padding: '8px 16px', border: `1px solid ${BRAND.border}`, borderLeft: `4px solid ${shift.accentBorder}`, background: shift.rowTint, fontSize: 12, color: '#94A3B8', fontStyle: 'italic' }}>
                      Chưa có nhân sự được phân ca cho {shift.label.toLowerCase()} trong tuần này
                    </td>
                  </tr>
                ) : (
                  shift.employees.map((emp) => (
                    <tr key={`${shift.code}-${emp.employeeId}`}>
                      <MatrixEmployeeLeftCell emp={emp} accentColor={shift.accentBorder} rowTint={shift.rowTint} showBranchCode={selectedBranchId === 'ALL'} />
                      {weekDates.map((dateStr) => {
                        const cellItems = emp.byDate.get(dateStr) ?? [];
                        const offReq = cellItems.length === 0 ? lookupOffRequest(offByEmpDate, emp.employeeId, emp.employeeCode, dateStr) : undefined;
                        const canAssign = canEdit && (dateStr > effectiveToday || (dateStr === effectiveToday && shift.startTime > nowHm));
                        return (
                          <td key={`${shift.code}-${emp.employeeId}-${dateStr}`} style={{ padding: 6, border: `1px solid ${dateStr === effectiveToday ? '#BFDBFE' : BRAND.border}`, background: dateStr === effectiveToday ? '#EFF6FF' : shift.rowTint, verticalAlign: 'middle' }}>
                            <ScheduleEmployeeDayCell
                              cellItems={cellItems} offReq={offReq}
                              otherShiftLabels={otherShiftLabelsForDay(otherShiftByEmpDate, emp.employeeId, dateStr, shift.code)}
                              employeeId={emp.employeeId} employeeName={emp.employeeName} dateStr={dateStr} shiftCode={shift.code}
                              canAssign={canAssign} onEditItem={onEditItem} onAddAtCell={onAddAtCell} onViewAttendance={onViewAttendance}
                            />
                          </td>
                        );
                      })}
                    </tr>
                  ))
                )}
              </Fragment>
            ))}
            {unmatchedOffEmployees.length > 0 && (
              <Fragment key="unmatched-off-group">
                <MatrixShiftSeparatorRow />
                <tr style={{ background: '#FFFBEB' }}>
                  <td colSpan={8} style={{ padding: '7px 12px', border: `1px solid ${BRAND.border}`, borderTop: '2px solid #D97706', borderLeft: '4px solid #D97706', fontWeight: 700, fontSize: 12.5, color: '#B45309' }}>
                    Nhân sự đăng ký nghỉ OFF trong tuần (chưa phân ca)
                  </td>
                </tr>
                {unmatchedOffEmployees.map((emp) => (
                  <tr key={`off-only-${emp.employeeId || emp.employeeCode}`}>
                    <MatrixEmployeeLeftCell emp={emp} accentColor="#FCD34D" showBranchCode={false} offOnly />
                    {weekDates.map((dateStr) => {
                      const offReq = lookupOffRequest(offByEmpDate, emp.employeeId, emp.employeeCode, dateStr);
                      return (
                        <td key={`off-only-${emp.employeeCode}-${dateStr}`} style={{ padding: 6, border: `1px solid ${BRAND.border}`, background: '#FFFDF5', verticalAlign: 'middle' }}>
                          <ScheduleEmployeeDayCell cellItems={[]} offReq={offReq} otherShiftLabels={[]} employeeId={emp.employeeId} employeeName={emp.employeeName} dateStr={dateStr} shiftCode="CA_SANG" canAssign={false} onEditItem={onEditItem} onAddAtCell={onAddAtCell} />
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </Fragment>
            )}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

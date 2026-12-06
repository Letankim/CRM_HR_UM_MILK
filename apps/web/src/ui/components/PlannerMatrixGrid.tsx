'use client';

import { Fragment, useMemo } from 'react';
import { Card, Flex, Space, Tag, Tooltip, Typography } from 'antd';
import dayjs from 'dayjs';
import { useShiftTemplates } from '../hooks/useShiftTemplates';
import {
  computePerBranchStaffingBadges,
  resolveApplicableBranchRule,
  useStaffingRules,
  type BranchStaffingWarningBadge,
} from '../hooks/useStaffingRules';
import { BRAND } from '../theme';
import { PlannerEmployeeDayCell } from './PlannerMatrixCells';
import type { ScheduleAssignmentItem } from './ScheduleFormModal';
import { MatrixEmployeeLeftCell, MatrixShiftGroupLeftCell, MatrixShiftSeparatorRow, ScheduleMatrixTableHead } from './ScheduleMatrixParts';
import { ScheduleMatrixLegend } from './ScheduleWeekMatrixCells';
import {
  buildShiftEmployeeGroups,
  lookupOffRequest,
  otherShiftLabelsForDay,
  type MatrixOffRequest,
} from './schedule-matrix-grouping';
import { type PlannerBranchStatus, type PlannerMatrixCellItem, type PlannerOffItem } from './schedule-planner-types';

export interface PlannerMatrixGridProps {
  weekStart: string;
  selectedBranchId?: string;
  branchStatuses?: PlannerBranchStatus[];
  items: PlannerMatrixCellItem[];
  offRequests?: PlannerOffItem[];
  isLocked: boolean;
  hideStaffingBadge?: boolean;
  validDateRange?: { start: string; end: string };
  titleExtra?: React.ReactNode;
}

/** Lưới Lịch Tuần (Khung ca -> Nhân sự × Ngày) chế độ xem trước khi chốt lịch hoặc xem lại lịch đã chốt. */
export function PlannerMatrixGrid({
  weekStart, selectedBranchId = 'ALL', branchStatuses, items, offRequests = [], isLocked,
  hideStaffingBadge = false, validDateRange, titleExtra,
}: PlannerMatrixGridProps) {
  const { rules, branchCodeById } = useStaffingRules(!hideStaffingBadge);
  const { shifts: dynamicShifts } = useShiftTemplates();
  const todayStr = dayjs().format('YYYY-MM-DD');
  const monday = dayjs(weekStart);
  const days = useMemo(() => Array.from({ length: 7 }, (_, idx) => monday.add(idx, 'day')), [weekStart]);
  const weekDates = useMemo(() => days.map((d) => d.format('YYYY-MM-DD')), [days]);

  const mappedOffs: MatrixOffRequest[] = useMemo(
    () => offRequests.map((o) => ({ id: o.id, employeeId: o.employeeId, employeeCode: o.employeeCode, employeeName: o.employeeName, leaveDate: o.leaveDate, shiftCode: o.shiftCode, status: o.status, statusLabel: o.statusLabel, reason: o.reason })),
    [offRequests],
  );

  const { groups, offByEmpDate, otherShiftByEmpDate, unmatchedOffEmployees } = useMemo(
    () =>
      buildShiftEmployeeGroups({
        dynamicShifts,
        weekDates,
        items,
        offRequests: mappedOffs,
        extract: (a) => ({
          employeeId: a.employeeId,
          employeeCode: a.employeeCode,
          employeeName: a.employeeName,
          stage: a.stage,
          stageLabel: a.stageLabel,
          branchId: a.branchId,
          branchCode: a.branchCode,
          branchName: a.branchName,
          workDate: a.workDate,
          shiftCode: a.shiftCode,
          shiftLabel: a.shiftLabel,
          startAt: a.startAt,
          endAt: a.endAt,
          hours: a.hours,
          isOff: false,
        }),
      }),
    [dynamicShifts, weekDates, items, mappedOffs],
  );

  const buildCellBadges = (cellItems: PlannerMatrixCellItem[], shiftCode: string): BranchStaffingWarningBadge[] => {
    if (hideStaffingBadge || rules.length === 0) return [];
    const asAssign = cellItems.map((c) => ({ ...c, dayType: 'WORK', status: 'PUBLISHED' })) as unknown as ScheduleAssignmentItem[];
    const badges = [...computePerBranchStaffingBadges({ cellItems: asAssign, rules, branchCodeById, selectedBranchId, shiftCode })];
    const checkTargets = selectedBranchId === 'ALL'
      ? (branchStatuses ?? []).map((b) => ({ id: b.branchId, code: b.branchCode, name: b.branchName }))
      : [{ id: selectedBranchId, code: branchCodeById.get(selectedBranchId) ?? '', name: branchStatuses?.find((b) => b.branchId === selectedBranchId)?.branchName ?? 'Chi nhánh' }];
    for (const t of checkTargets) {
      if (!t.id || cellItems.some((c) => c.branchId === t.id)) continue;
      const rule = resolveApplicableBranchRule(rules, t.id, shiftCode, t.code);
      if (!rule || Number(rule.min_staff) <= 0) continue;
      const minS = Number(rule.min_staff), maxS = Number(rule.max_staff), range = minS === maxS ? `${maxS}` : `${minS}–${maxS}`;
      const prefix = selectedBranchId === 'ALL' && (t.code || rule.branchCode) ? `${t.code || rule.branchCode}: ` : '';
      badges.push({
        key: `${t.id}-${shiftCode}-empty`, kind: 'SHORTAGE', color: 'volcano', branchCode: t.code || t.name,
        label: `${prefix}Thiếu ${minS} (0/${range})`,
        tooltip: `${t.name}: Chưa có nhân sự trực ca này — tối thiểu cần ${minS} nhân sự (định biên ${range}).`,
      });
    }
    return badges;
  };

  return (
    <Card
      size="small"
      title={
        <Flex justify="space-between" align="center" wrap gap={8}>
          <Space size={8} wrap>
            <Typography.Text strong>Lưới Lịch Tuần ({monday.format('DD/MM/YYYY')} – {monday.add(6, 'day').format('DD/MM/YYYY')})</Typography.Text>
            <Tag color={isLocked ? 'green' : 'blue'} style={{ borderRadius: 2, margin: 0 }}>
              {isLocked ? 'Dữ liệu lịch đã chốt (Chỉ xem)' : 'Bản xem trước tự động sắp ca (1 người/ca)'}
            </Tag>
          </Space>
          {titleExtra}
        </Flex>
      }
    >
      <ScheduleMatrixLegend mode="planner" />
      <div style={{ overflowX: 'auto', maxWidth: '100%' }}>
        <table style={{ width: '100%', borderCollapse: 'collapse', tableLayout: 'fixed', minWidth: 1020 }}>
          <ScheduleMatrixTableHead leftWidth={235} days={days} todayStr={todayStr} validDateRange={validDateRange} />
          <tbody>
            {groups.map((shift, idx) => (
              <Fragment key={shift.code}>
                {idx > 0 && <MatrixShiftSeparatorRow />}
                <tr style={{ background: shift.headerBg }}>
                  <MatrixShiftGroupLeftCell label={shift.label} time={shift.time} color={shift.color} headerBg={shift.headerBg} empCount={shift.employees.length} />
                  {weekDates.map((dateStr) => {
                    const outRange = Boolean(validDateRange && (dateStr < validDateRange.start || dateStr > validDateRange.end));
                    const dayItems = shift.byDate.get(dateStr) ?? [];
                    const badges = outRange ? [] : buildCellBadges(dayItems, shift.code);
                    return (
                      <td key={`${shift.code}-hdr-${dateStr}`} style={{ padding: '6px 8px', border: `1px solid ${BRAND.border}`, borderTop: `2px solid ${shift.color}`, background: outRange ? '#F1F5F9' : shift.headerBg, textAlign: 'center', opacity: outRange ? 0.5 : 1 }}>
                        <Space direction="vertical" size={4} style={{ width: '100%' }}>
                          {badges.map((b) => <Tooltip key={b.key} title={b.tooltip}><Tag color={b.color} style={{ margin: 0, borderRadius: 2, fontSize: 10, fontWeight: 600 }}>{b.label}</Tag></Tooltip>)}
                          {badges.length === 0 && !outRange && dayItems.length > 0 && <Tag color="blue" style={{ margin: 0, borderRadius: 2, fontSize: 10 }}>{dayItems.length} người</Tag>}
                        </Space>
                      </td>
                    );
                  })}
                </tr>
                {shift.employees.length === 0 ? (
                  <tr>
                    <td colSpan={8} style={{ padding: '8px 16px', border: `1px solid ${BRAND.border}`, borderLeft: `4px solid ${shift.accentBorder}`, background: shift.rowTint, fontSize: 12, color: '#94A3B8', fontStyle: 'italic' }}>
                      Chưa có nhân sự cho {shift.label.toLowerCase()} trong tuần này
                    </td>
                  </tr>
                ) : (
                  shift.employees.map((emp) => (
                    <tr key={`${shift.code}-${emp.employeeId}`}>
                      <MatrixEmployeeLeftCell emp={emp} accentColor={shift.accentBorder} rowTint={shift.rowTint} showBranchCode={selectedBranchId === 'ALL'} />
                      {weekDates.map((dateStr) => {
                        const outRange = Boolean(validDateRange && (dateStr < validDateRange.start || dateStr > validDateRange.end));
                        const cellItems = emp.byDate.get(dateStr) ?? [];
                        const offReq = !outRange && cellItems.length === 0 ? lookupOffRequest(offByEmpDate, emp.employeeId, emp.employeeCode, dateStr) : undefined;
                        return (
                          <td key={`${shift.code}-${emp.employeeId}-${dateStr}`} style={{ padding: 6, border: `1px solid ${BRAND.border}`, background: outRange ? '#F1F5F9' : shift.rowTint, opacity: outRange ? 0.5 : 1, verticalAlign: 'middle' }}>
                            <PlannerEmployeeDayCell outRange={outRange} cellItems={cellItems} offReq={offReq} otherShiftLabels={otherShiftLabelsForDay(otherShiftByEmpDate, emp.employeeId, dateStr, shift.code)} employeeName={emp.employeeName} isLocked={isLocked} />
                          </td>
                        );
                      })}
                    </tr>
                  ))
                )}
              </Fragment>
            ))}
            {unmatchedOffEmployees.length > 0 && (
              <Fragment key="planner-unmatched-off">
                <MatrixShiftSeparatorRow />
                <tr style={{ background: '#FFFBEB' }}>
                  <td colSpan={8} style={{ padding: '7px 12px', border: `1px solid ${BRAND.border}`, borderTop: '2px solid #D97706', borderLeft: '4px solid #D97706', fontWeight: 700, fontSize: 12.5, color: '#B45309' }}>
                    Nhân sự đăng ký nghỉ OFF (chưa xếp ca trong tuần)
                  </td>
                </tr>
                {unmatchedOffEmployees.map((emp) => (
                  <tr key={`p-off-${emp.employeeId || emp.employeeCode}`}>
                    <MatrixEmployeeLeftCell emp={emp} accentColor="#FCD34D" showBranchCode={false} offOnly />
                    {weekDates.map((dateStr) => {
                      const outRange = Boolean(validDateRange && (dateStr < validDateRange.start || dateStr > validDateRange.end));
                      const offReq = !outRange ? lookupOffRequest(offByEmpDate, emp.employeeId, emp.employeeCode, dateStr) : undefined;
                      return (
                        <td key={`p-off-${emp.employeeCode}-${dateStr}`} style={{ padding: 6, border: `1px solid ${BRAND.border}`, background: outRange ? '#F1F5F9' : '#FFFDF5', opacity: outRange ? 0.5 : 1, verticalAlign: 'middle' }}>
                          <PlannerEmployeeDayCell outRange={outRange} cellItems={[]} offReq={offReq} otherShiftLabels={[]} employeeName={emp.employeeName} isLocked={isLocked} />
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

'use client';

import { Alert, App, Button, Flex, Segmented, Space } from 'antd';
import { AppstoreOutlined, CalendarOutlined, CheckOutlined, CloseOutlined, DeleteOutlined, EnvironmentOutlined, TableOutlined } from '@ant-design/icons';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import dayjs, { type Dayjs } from 'dayjs';
import { useSearchParams } from 'next/navigation';
import { Suspense, useMemo, useState } from 'react';
import { SHIFT_ASSIGNMENT_STATUS_OPTIONS } from '@umbm/shared';
import { api, ApiClientError } from '@/lib/api';
import { useCan } from '@/lib/auth';
import { ATTENDANCE_SESSION_STATUS_OPTIONS, AttendanceEventsTable, exportAttendanceEventsExcel, type AttendanceEventRow } from '@/ui/components/AttendanceEventsTable';
import { DataTableCard } from '@/ui/components/DataTableCard';
import { FilterToolbar } from '@/ui/components/FilterToolbar';
import { ScheduleDispatchLauncher } from '@/ui/components/ScheduleDispatchLauncher';
import { ScheduleFormModal, type ScheduleAssignmentItem } from '@/ui/components/ScheduleFormModal';
import type { MatrixOffRequest } from '@/ui/components/schedule-matrix-grouping';
import { ScheduleSurplusAlertBanner, ScheduleViewsPanel } from '@/ui/components/ScheduleViewsPanel';
import { getMonday } from '@/ui/components/ScheduleWeekMatrix';
import { ScheduleWorkflowsTabs } from '@/ui/components/ScheduleWorkflowsTabs';
import { ShiftAttendanceDetailModal } from '@/ui/components/ShiftAttendanceDetailModal';
import { buildScheduleColumns, exportScheduleExcel } from '@/ui/components/schedule-table-columns';
import { useScheduleBulkActions } from '@/ui/hooks/useScheduleBulkActions';
import { useShiftTemplates } from '@/ui/hooks/useShiftTemplates';

type ViewMode = 'WEEK_MATRIX' | 'CALENDAR' | 'TABLE' | 'ATTENDANCE';

function SchedulesView() {
  const params = useSearchParams();
  const qc = useQueryClient();
  const { message, modal } = App.useApp();
  const can = useCan(), canEdit = can('schedule.propose', 'schedule.publish'), canPublish = can('schedule.publish');

  const section = (params.get('section') as 'schedules' | 'workflows' | null) ?? 'schedules';
  const [viewMode, setViewMode] = useState<ViewMode>('WEEK_MATRIX');
  const [q, setQ] = useState('');
  const [branchId, setBranchId] = useState('ALL');
  const [shiftCode, setShiftCode] = useState('ALL');
  const [status, setStatus] = useState('ALL');
  const [page, setPage] = useState(1);
  const [perPage, setPerPage] = useState(15);
  const [weekStart, setWeekStart] = useState<Dayjs>(() => getMonday(dayjs()));
  const [calMonth, setCalMonth] = useState<Dayjs>(() => dayjs());
  const [modalOpen, setModalOpen] = useState(false);
  const [editingRow, setEditingRow] = useState<ScheduleAssignmentItem | null>(null);
  const [attShiftId, setAttShiftId] = useState<string | null>(null);
  const [presetDate, setPresetDate] = useState<string | undefined>(), [presetShift, setPresetShift] = useState<string | undefined>(), [presetEmpId, setPresetEmpId] = useState<string | undefined>();
  const [manualRefreshing, setManualRefreshing] = useState(false);

  const branchesQuery = useQuery({ queryKey: ['branches', 'select'], queryFn: () => api.list<{ id: string; code: string; name: string }>('/admin/branches?per_page=100'), staleTime: 5 * 60_000 });
  const employeesQuery = useQuery({ queryKey: ['employees', 'select-all'], queryFn: () => api.list<{ id: string; employeeCode: string; fullName: string; branchId: string; branchName: string; canSwapShift?: boolean }>('/admin/employees?per_page=100'), staleTime: 2 * 60_000 });
  const { options: shiftFilterOptions } = useShiftTemplates(branchId);

  const attCountQ = useQuery({ queryKey: ['attendance-sessions-count', branchId], queryFn: () => api.list<AttendanceEventRow>(`/admin/attendance/sessions?page=1&per_page=1${branchId !== 'ALL' ? `&branch_id=${branchId}` : ''}`), enabled: section === 'schedules', staleTime: 60_000 });

  const dateRangeParams = useMemo(() => {
    if (viewMode === 'WEEK_MATRIX') return { from: weekStart.format('YYYY-MM-DD'), to: weekStart.add(6, 'day').format('YYYY-MM-DD'), limit: 1000 };
    if (viewMode === 'CALENDAR') return { from: calMonth.startOf('month').subtract(7, 'day').format('YYYY-MM-DD'), to: calMonth.endOf('month').add(7, 'day').format('YYYY-MM-DD'), limit: 1000 };
    return { from: '', to: '', limit: perPage };
  }, [viewMode, weekStart, calMonth, perPage]);

  const buildUrl = (force = false) => {
    const sp = new URLSearchParams({ page: viewMode === 'TABLE' ? String(page) : '1', per_page: String(dateRangeParams.limit) });
    if (branchId !== 'ALL') sp.set('branch_id', branchId);
    if (shiftCode !== 'ALL') sp.set('shift_code', shiftCode);
    if (status !== 'ALL' && viewMode !== 'ATTENDANCE') sp.set('status', status);
    if (dateRangeParams.from) sp.set('from_date', dateRangeParams.from);
    if (dateRangeParams.to) sp.set('to_date', dateRangeParams.to);
    if (q.trim()) sp.set('q', q.trim());
    if (force) sp.set('refresh', '1');
    return `/admin/schedules?${sp}`;
  };

  const query = useQuery({ queryKey: ['schedules', viewMode, branchId, shiftCode, status, q, page, dateRangeParams.from, dateRangeParams.to, dateRangeParams.limit], queryFn: () => api.list<ScheduleAssignmentItem>(buildUrl(false)), enabled: section === 'schedules' && viewMode !== 'ATTENDANCE', staleTime: 20_000, placeholderData: (prev) => prev });
  const needFullScope = section === 'schedules' && viewMode !== 'ATTENDANCE' && (viewMode === 'TABLE' || Boolean(q.trim()) || status !== 'ALL');
  const scopeFrom = dateRangeParams.from || weekStart.format('YYYY-MM-DD'), scopeTo = dateRangeParams.to || weekStart.add(6, 'day').format('YYYY-MM-DD');
  const staffingScopeQ = useQuery({ queryKey: ['schedules', 'STAFFING_SCOPE', branchId, scopeFrom, scopeTo], queryFn: () => api.list<ScheduleAssignmentItem>(`/admin/schedules?page=1&per_page=1000&from_date=${scopeFrom}&to_date=${scopeTo}${branchId !== 'ALL' ? `&branch_id=${branchId}` : ''}`), enabled: needFullScope, staleTime: 15_000 });
  const wfFrom = useMemo(() => dayjs().startOf('month').subtract(7, 'day').format('YYYY-MM-DD'), []);
  const wfTo = useMemo(() => dayjs().endOf('month').add(14, 'day').format('YYYY-MM-DD'), []);
  const workflowAssignmentsQ = useQuery({ queryKey: ['schedules', 'WORKFLOW_SCOPE', branchId, wfFrom, wfTo], queryFn: () => api.list<ScheduleAssignmentItem>(`/admin/schedules?page=1&per_page=300&from_date=${wfFrom}&to_date=${wfTo}${branchId !== 'ALL' ? `&branch_id=${branchId}` : ''}`), enabled: section === 'workflows', staleTime: 20_000 });
  const weekLeavesQ = useQuery({ queryKey: ['leave-requests-matrix', branchId, dateRangeParams.from, dateRangeParams.to], queryFn: () => api.list<Record<string, unknown>>(`/admin/leave-requests?page=1&per_page=200&lite=1&from_date=${dateRangeParams.from}&to_date=${dateRangeParams.to}${branchId !== 'ALL' ? `&branch_id=${branchId}` : ''}`), enabled: section === 'schedules' && viewMode === 'WEEK_MATRIX' && Boolean(dateRangeParams.from), staleTime: 30_000, placeholderData: (prev) => prev });
  const weekOffRequests = useMemo<MatrixOffRequest[]>(() => (weekLeavesQ.data?.data ?? []).map((l) => ({ id: String(l.id || ''), employeeId: String(l.employeeId || l.employee_id || ''), employeeCode: String(l.employeeCode || ''), employeeName: String(l.employeeName || 'Nhân sự'), leaveDate: String(l.leave_date || ''), shiftCode: String(l.shift_code || ''), status: String(l.status || ''), statusLabel: String(l.statusLabel || ''), reason: String(l.reason || '') })), [weekLeavesQ.data]);

  const handleManualRefresh = async () => {
    setManualRefreshing(true);
    const hide = message.loading('Đang đồng bộ lịch phân ca và điểm danh...', 0);
    try {
      if (viewMode === 'ATTENDANCE') {
        await api.list<AttendanceEventRow>('/admin/attendance/sessions?page=1&per_page=15&refresh=1');
      } else {
        const fresh = await api.list<ScheduleAssignmentItem>(buildUrl(true));
        qc.setQueryData(['schedules', viewMode, branchId, shiftCode, status, q, page, dateRangeParams.from, dateRangeParams.to, dateRangeParams.limit], fresh);
        void qc.invalidateQueries({ queryKey: ['schedules'], refetchType: 'none' });
      }
      await Promise.all([qc.invalidateQueries({ queryKey: ['leave-requests-matrix'] }), qc.invalidateQueries({ queryKey: ['attendance-sessions'] }), qc.invalidateQueries({ queryKey: ['attendance-sessions-count'] }), qc.invalidateQueries({ queryKey: ['staffing-rules'] }), qc.invalidateQueries({ queryKey: ['shift-templates'] })]);
      message.success('Đã cập nhật lịch làm việc và dữ liệu điểm danh mới nhất');
    } catch (e) {
      message.error(e instanceof ApiClientError ? e.message : 'Làm mới thất bại');
    } finally {
      hide();
      setManualRefreshing(false);
    }
  };

  const deleteSingle = useMutation({
    mutationFn: (r: ScheduleAssignmentItem) => api.delete(`/admin/schedules/${r.id}`, { version: r.version }),
    onSuccess: () => { message.success('Đã xóa phân công ca làm việc'); ['schedules', 'attendance-sessions', 'attendance-sessions-count', 'payroll-periods', 'payroll-snapshots', 'payroll-reconcile'].forEach((k) => qc.invalidateQueries({ queryKey: [k] })); },
    onError: (e) => message.error(e instanceof ApiClientError ? e.message : 'Xóa phân công ca thất bại'),
  });

  const { bulkActions, promptPublishShifts, publishing, decisionModalElement } = useScheduleBulkActions({ canEdit });
  const employeeOptions = useMemo(() => (employeesQuery.data?.data ?? []).map((e) => ({ value: e.id, label: `${e.employeeCode} — ${e.fullName} (${e.branchName})`, branchId: e.branchId, canSwapShift: Boolean(e.canSwapShift) })), [employeesQuery.data]);
  const items = query.data?.data ?? [], scopeAssignments = needFullScope ? (staffingScopeQ.data?.data ?? items) : items;
  const draftItems = useMemo(() => items.filter((i) => i.status === 'DRAFT'), [items]);
  const totalDraftCount = Number(query.data?.meta.filters?.draft_count ?? draftItems.length);
  const attTotalSessions = attCountQ.data?.meta.pagination.total ?? 0;

  const branchList = branchesQuery.data?.data ?? [];
  const branchSelectOptions = branchList.length === 1
    ? [{ value: 'ALL', label: `${branchList[0]!.code} — ${branchList[0]!.name}` }]
    : [{ value: 'ALL', label: 'Tất cả chi nhánh' }, ...branchList.map((b) => ({ value: b.id, label: `${b.code} — ${b.name}` }))];
  const openEdit = (r: ScheduleAssignmentItem) => { setEditingRow(r); setModalOpen(true); };
  const statusOptions = viewMode === 'ATTENDANCE' ? [{ value: 'ALL', label: 'Tất cả trạng thái' }, ...ATTENDANCE_SESSION_STATUS_OPTIONS] : [{ value: 'ALL', label: 'Tất cả trạng thái' }, ...SHIFT_ASSIGNMENT_STATUS_OPTIONS];

  return (
    <>
      {section === 'schedules' ? (
        <>
          <FilterToolbar
            searchPlaceholder="Tìm tên nhân viên, mã NV, ngày 2026-10-26..."
            searchValue={q}
            onSearchChange={(val) => { setPage(1); setQ(val); }}
            selects={[
              { key: 'branch', value: branchId, width: 195, options: branchSelectOptions, onChange: (v) => { setPage(1); setBranchId(v); } },
              { key: 'shift', value: shiftCode, width: 185, options: [{ value: 'ALL', label: 'Tất cả khung ca' }, ...shiftFilterOptions], onChange: (v) => { setPage(1); setShiftCode(v); } },
              { key: 'status', value: status, width: 185, options: statusOptions, onChange: (v) => { setPage(1); setStatus(v); } },
            ]}
            extraRight={
              <Space size={8} wrap>
              <ScheduleDispatchLauncher employees={employeeOptions} assignments={items} />
              <Segmented
                value={viewMode}
                onChange={(v) => { setStatus('ALL'); setPage(1); setViewMode(v as ViewMode); }}
                options={[
                  { value: 'WEEK_MATRIX', icon: <AppstoreOutlined />, label: 'Lưới Lịch Tuần' },
                  { value: 'CALENDAR', icon: <CalendarOutlined />, label: 'Lịch Tháng' },
                  { value: 'TABLE', icon: <TableOutlined />, label: 'Bảng Phân Ca' },
                  { value: 'ATTENDANCE', icon: <EnvironmentOutlined />, label: `Danh Sách Điểm Danh (${attTotalSessions})` },
                ]}
              />
              </Space>
            }
            onExportExcel={async () => {
              try {
                if (viewMode === 'ATTENDANCE') {
                  const sp = new URLSearchParams({ page: '1', per_page: '200' });
                  if (branchId !== 'ALL') sp.set('branch_id', branchId);
                  if (shiftCode !== 'ALL') sp.set('shift_code', shiftCode);
                  if (status !== 'ALL') sp.set('status', status);
                  if (q.trim()) sp.set('q', q.trim());
                  const res = await api.list<AttendanceEventRow>(`/admin/attendance/sessions?${sp}`);
                  exportAttendanceEventsExcel(res.data);
                } else exportScheduleExcel(items);
              } catch (e) { message.error(e instanceof ApiClientError ? e.message : 'Xuất Excel thất bại'); }
            }}
            onRefresh={handleManualRefresh}
            refreshing={manualRefreshing}
            primaryActionLabel={canEdit ? 'Phân ca mới' : undefined}
            onPrimaryAction={canEdit ? () => { setEditingRow(null); setPresetDate(undefined); setPresetShift(undefined); setPresetEmpId(undefined); setModalOpen(true); } : undefined}
          />

          {canEdit && totalDraftCount > 0 && viewMode !== 'ATTENDANCE' && (
            <Alert
              type="warning" showIcon style={{ marginBottom: 12 }}
              message={
                <Flex justify="space-between" align="center" wrap="wrap" gap={8}>
                  <span>Có <strong>{totalDraftCount} ca làm việc</strong> đang ở trạng thái <strong>Chờ duyệt phân ca</strong>. {canPublish ? 'Nhấn Duyệt & Phát hành để lịch có hiệu lực chấm công.' : 'Quản lý cửa hàng kiểm tra định biên, đề xuất điều chỉnh và xác nhận dữ liệu vận hành.'}</span>
                  <Space wrap size={8}>
                    <Button size="small" icon={<TableOutlined />} onClick={() => { setStatus('DRAFT'); setPage(1); setViewMode('TABLE'); }}>Xem danh sách chờ duyệt</Button>
                    {draftItems.length > 0 && <Button size="small" type="primary" icon={<CheckOutlined />} loading={publishing} onClick={() => promptPublishShifts(draftItems)}>{canPublish ? `Duyệt & Phát hành (${draftItems.length} ca)` : `Xác nhận vận hành & Duyệt (${draftItems.length} ca)`}</Button>}
                  </Space>
                </Flex>
              }
            />
          )}

          <ScheduleSurplusAlertBanner assignments={scopeAssignments} selectedBranchId={branchId} enabled={viewMode !== 'ATTENDANCE'} />
          {viewMode === 'ATTENDANCE' ? (
            <AttendanceEventsTable externalFilters={{ q, branchId, shiftCode, status }} />
          ) : viewMode !== 'TABLE' ? (
            <ScheduleViewsPanel mode={viewMode} selectedBranchId={branchId} assignments={items} offRequests={weekOffRequests} canEdit={canEdit} loading={query.isLoading || manualRefreshing} isPartialFilter={Boolean(q.trim() || status !== 'ALL')} weekStart={weekStart} onWeekStartChange={setWeekStart} calMonth={calMonth} onMonthChange={setCalMonth} onAddAtCell={(dateStr, sCode, empId) => { setEditingRow(null); setPresetDate(dateStr); setPresetShift(sCode); setPresetEmpId(empId); setModalOpen(true); }} onEditItem={openEdit} onViewAttendance={(r) => setAttShiftId(r.id)} />
          ) : (
            <DataTableCard<ScheduleAssignmentItem>
              columns={buildScheduleColumns({
                canEdit, onApprove: (r) => promptPublishShifts([r]), onViewAttendance: (r) => setAttShiftId(r.id), onEdit: openEdit,
                onDelete: (r) => modal.confirm({ title: `Xác nhận xóa phân công ca của ${r.employeeName}?`, content: `Ca ${r.shiftLabel} ngày ${r.workDate} sẽ bị xóa khỏi lịch làm việc.`, okText: 'Xác nhận xóa', okButtonProps: { danger: true, icon: <DeleteOutlined /> }, cancelText: 'Hủy bỏ', cancelButtonProps: { icon: <CloseOutlined /> }, onOk: () => deleteSingle.mutateAsync(r) }),
              })}
              dataSource={items} meta={query.data?.meta} loading={query.isLoading || manualRefreshing} onRowClick={openEdit}
              codeExtractor={(r) => r.employeeCode} onPageChange={(nextPage, nextSize) => { setPage(nextPage); setPerPage(nextSize); }} bulkActions={bulkActions}
            />
          )}
          <ScheduleFormModal open={modalOpen} editing={editingRow} presetDate={presetDate} presetShiftCode={presetShift} presetEmployeeId={presetEmpId} employees={employeeOptions} existingAssignments={scopeAssignments} canEdit={canEdit} onClose={() => { setModalOpen(false); setEditingRow(null); }} onViewAttendance={(r) => setAttShiftId(r.id)} />
          <ShiftAttendanceDetailModal assignmentId={attShiftId} onClose={() => setAttShiftId(null)} />
          {decisionModalElement}
        </>
      ) : (
        <ScheduleWorkflowsTabs employees={employeeOptions} assignments={workflowAssignmentsQ.data?.data ?? items} />
      )}
    </>
  );
}

export default function SchedulesPage() {
  return <Suspense><SchedulesView /></Suspense>;
}

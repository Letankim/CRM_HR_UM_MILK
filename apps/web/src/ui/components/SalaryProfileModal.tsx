'use client';

import { App, Col, Form, Input, Modal, Row, Select } from 'antd';
import { CloseOutlined, SaveOutlined } from '@ant-design/icons';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import dayjs from 'dayjs';
import { useEffect, useRef } from 'react';
import { api } from '@/lib/api';
import { applyApiFormErrors, clearChangedFieldErrors } from '@/lib/form-error';
import type { OperationsConfigResponse } from './OperationsConfigCard';
import type { SalaryProfile } from './payroll-types';
import { SALARY_FIELD_DEFAULTS, SalaryProfileFields } from './SalaryProfileFields';

export type SalaryModalMode = 'CREATE' | 'ADJUST' | 'EDIT';

interface Props {
  open: boolean;
  mode: SalaryModalMode;
  employee?: { id: string; label: string } | null;
  base?: SalaryProfile | null;
  employees: { value: string; label: string }[];
  onClose: () => void;
}

const TITLES: Record<SalaryModalMode, string> = {
  CREATE: 'Thiết lập lương cá nhân cho nhân sự',
  ADJUST: 'Điều chỉnh lương (tạo mức lương mới có ngày hiệu lực)',
  EDIT: 'Chỉnh sửa mức lương (chưa dùng chốt kỳ lương)',
};

export function SalaryProfileModal({ open, mode, employee, base, employees, onClose }: Props) {
  const [form] = Form.useForm();
  const { message } = App.useApp();
  const qc = useQueryClient();

  const opSettingsQ = useQuery({
    queryKey: ['operations-config'],
    queryFn: () => api.get<OperationsConfigResponse>('/admin/operations-config'),
    enabled: open,
    staleTime: 60_000,
  });

  const initKeyRef = useRef<string>('');
  useEffect(() => {
    if (!open) {
      initKeyRef.current = '';
      return;
    }
    const nextKey = `${mode}:${employee?.id ?? ''}:${base?.id ?? ''}:${base?.version ?? ''}`;
    if (initKeyRef.current === nextKey) return;
    initKeyRef.current = nextKey;
    form.resetFields();
    const from =
      mode === 'EDIT' && base
        ? base.effectiveFrom.slice(0, 10)
        : mode === 'ADJUST'
          ? dayjs().add(1, 'month').startOf('month').format('YYYY-MM-DD')
          : dayjs().startOf('month').format('YYYY-MM-DD');
    const cfg = opSettingsQ.data?.settings;
    const src = base
      ? {
          rate_type: base.rateType, amount_vnd: base.amountVnd, probation_percent: base.probationPercent,
          standard_work_days: base.standardWorkDays ?? cfg?.standardWorkDaysPerMonth ?? SALARY_FIELD_DEFAULTS.standard_work_days,
          standard_hours_per_day: base.standardHoursPerDay ?? cfg?.standardHoursPerDay ?? SALARY_FIELD_DEFAULTS.standard_hours_per_day,
          ot_multiplier: base.otMultiplier, attendance_bonus_vnd: base.attendanceBonusVnd,
          meal_allowance_per_shift_vnd: base.mealAllowancePerShiftVnd, transport_allowance_vnd: base.transportAllowanceVnd,
          responsibility_allowance_vnd: base.responsibilityAllowanceVnd, other_allowance_vnd: base.otherAllowanceVnd,
        }
      : {
          ...SALARY_FIELD_DEFAULTS,
          standard_work_days: cfg?.standardWorkDaysPerMonth ?? SALARY_FIELD_DEFAULTS.standard_work_days,
          standard_hours_per_day: cfg?.standardHoursPerDay ?? SALARY_FIELD_DEFAULTS.standard_hours_per_day,
        };
    form.setFieldsValue({
      ...src,
      employee_id: employee?.id,
      effective_from: from,
      change_reason: mode === 'EDIT' ? base?.changeReason : mode === 'ADJUST' ? 'Điều chỉnh tăng lương định kỳ' : 'Thiết lập lương ban đầu',
      note: mode === 'EDIT' ? base?.note : '',
    });
  }, [open, mode, base, employee, form, opSettingsQ.data?.settings]);

  const mut = useMutation({
    mutationFn: (v: Record<string, unknown>) => {
      const payload = { ...v, effective_from: String(v.effective_from || '').slice(0, 10) };
      return mode === 'EDIT' && base
        ? api.put(`/admin/payroll/salary-profiles/${base.id}`, { ...payload, version: base.version })
        : api.post('/admin/payroll/salary-profiles', payload);
    },
    onSuccess: () => {
      message.success(mode === 'EDIT' ? 'Đã cập nhật mức lương và đồng bộ bảng lương' : 'Đã lưu mức lương mới và đồng bộ bảng lương cho nhân sự');
      ['salary-profiles', 'salary-history', 'employees', 'payroll-periods', 'payroll-periods-report', 'payroll-snapshots', 'payroll-reconcile', 'payroll-items'].forEach((k) =>
        qc.invalidateQueries({ queryKey: [k] }),
      );
      onClose();
    },
    onError: (err) => {
      message.error(applyApiFormErrors(form, err, { fallbackMessage: 'Không thể lưu mức lương, vui lòng thử lại' }));
    },
  });

  return (
    <Modal
      title={employee ? `${TITLES[mode]} — ${employee.label}` : TITLES[mode]}
      open={open}
      width="70vw"
      onOk={async () => { try { mut.mutate(await form.validateFields()); } catch { /* antd form highlights invalid fields */ } }}
      onCancel={onClose}
      okText="Lưu mức lương"
      cancelText="Hủy bỏ"
      okButtonProps={{ icon: <SaveOutlined /> }}
      cancelButtonProps={{ icon: <CloseOutlined /> }}
      confirmLoading={mut.isPending}
      forceRender
    >
      <Form form={form} layout="vertical" style={{ marginTop: 12 }} onValuesChange={(changed) => clearChangedFieldErrors(form, changed)}>
        {!employee && (
          <Form.Item name="employee_id" label="Nhân sự" rules={[{ required: true, message: 'Vui lòng chọn nhân sự' }]}>
            <Select showSearch optionFilterProp="label" options={employees} placeholder="Tìm theo mã hoặc họ tên nhân sự" />
          </Form.Item>
        )}
        {employee && <Form.Item name="employee_id" hidden><Input /></Form.Item>}
        <SalaryProfileFields form={form} />
        <Row gutter={12}>
          <Col span={12}><Form.Item name="change_reason" label="Lý do điều chỉnh"><Input maxLength={200} /></Form.Item></Col>
          <Col span={12}><Form.Item name="note" label="Ghi chú"><Input maxLength={300} placeholder="Ví dụ: Theo quyết định tăng lương số 12/2026" /></Form.Item></Col>
        </Row>
      </Form>
    </Modal>
  );
}

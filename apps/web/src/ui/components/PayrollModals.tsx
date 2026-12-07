'use client';

import { App, Col, Form, Input, InputNumber, Modal, Row, Select } from 'antd';
import { CloseOutlined, PlusOutlined, SaveOutlined } from '@ant-design/icons';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import dayjs from 'dayjs';
import { useEffect, useRef } from 'react';
import { PAYROLL_ITEM_TYPE_OPTIONS } from '@umbm/shared';
import { api } from '@/lib/api';
import { applyApiFormErrors, clearChangedFieldErrors } from '@/lib/form-error';
import { DateStringPicker } from './DateTimePickers';
import { MONEY_INPUT_PROPS, type PayPeriodRow } from './payroll-types';

export function CreatePeriodModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [form] = Form.useForm();
  const { message } = App.useApp();
  const qc = useQueryClient();

  const mut = useMutation({
    mutationFn: (v: Record<string, unknown>) => api.post('/admin/payroll/periods', v),
    onSuccess: () => {
      message.success('Đã tạo kỳ lương mới và tự động tính bảng lương cho toàn bộ nhân sự');
      qc.invalidateQueries({ queryKey: ['payroll-periods'] });
      qc.invalidateQueries({ queryKey: ['payroll-periods-report'] });
      onClose();
    },
    onError: (e) => {
      message.error(applyApiFormErrors(form, e, { fallbackMessage: 'Tạo kỳ lương thất bại' }));
    },
  });

  useEffect(() => {
    if (open) {
      form.resetFields();
      form.setFieldsValue({
        name: `Kỳ lương Tháng ${dayjs().format('MM/YYYY')}`,
        from_date: dayjs().startOf('month').format('YYYY-MM-DD'),
        to_date: dayjs().endOf('month').format('YYYY-MM-DD'),
      });
    }
  }, [open, form]);

  return (
    <Modal
      width={640}
      title="Khởi tạo Kỳ Lương Mới"
      open={open}
      onOk={async () => { try { mut.mutate(await form.validateFields()); } catch { /* antd form highlights invalid fields */ } }}
      onCancel={onClose}
      okText="Khởi tạo kỳ lương"
      cancelText="Hủy bỏ"
      okButtonProps={{ icon: <PlusOutlined /> }}
      cancelButtonProps={{ icon: <CloseOutlined /> }}
      confirmLoading={mut.isPending}
      forceRender
    >
      <Form form={form} layout="vertical" style={{ marginTop: 12 }} onValuesChange={(changed) => clearChangedFieldErrors(form, changed)}>
        <Form.Item name="name" label="Tên kỳ lương" rules={[{ required: true }]}>
          <Input placeholder="Ví dụ: Kỳ lương Tháng 10/2026" />
        </Form.Item>
        <Row gutter={12}>
          <Col span={12}><Form.Item name="from_date" label="Từ ngày" rules={[{ required: true }]}><DateStringPicker /></Form.Item></Col>
          <Col span={12}><Form.Item name="to_date" label="Đến ngày" rules={[{ required: true }]}><DateStringPicker /></Form.Item></Col>
        </Row>
        <Form.Item name="note" label="Ghi chú"><Input placeholder="Ví dụ: Chốt công từ ngày 01 đến cuối tháng" /></Form.Item>
      </Form>
    </Modal>
  );
}

export function PayrollItemModal({
  open,
  periodId,
  employees,
  editing,
  onClose,
}: {
  open: boolean;
  periodId: string;
  employees: { value: string; label: string }[];
  editing?: { id: string; version: number; employeeId: string; itemType: string; title: string; quantity: number; unitAmountVnd: number; note: string } | null;
  onClose: () => void;
}) {
  const [form] = Form.useForm();
  const { message } = App.useApp();
  const qc = useQueryClient();
  const employeesRef = useRef(employees);
  employeesRef.current = employees;
  const prevOpenRef = useRef<{ open: boolean; editingId?: string }>({ open: false });

  useEffect(() => {
    const prev = prevOpenRef.current;
    prevOpenRef.current = { open, editingId: editing?.id };
    if (!open || (prev.open && prev.editingId === editing?.id)) return;
    if (editing) {
      form.setFieldsValue({
        employee_id: editing.employeeId, item_type: editing.itemType, title: editing.title,
        quantity: editing.quantity, unit_amount_vnd: editing.unitAmountVnd, note: editing.note,
      });
    } else {
      form.resetFields();
      form.setFieldsValue({
        employee_id: employeesRef.current[0]?.value, item_type: 'BONUS_KPI',
        title: 'Thưởng hoàn thành chỉ tiêu doanh số / KPI tháng', quantity: 1, unit_amount_vnd: 500000,
      });
    }
  }, [open, editing, form]);

  const mut = useMutation({
    mutationFn: (v: Record<string, unknown>) =>
      editing
        ? api.put(`/admin/payroll/items/${editing.id}`, { ...v, period_id: periodId, version: editing.version })
        : api.post('/admin/payroll/items', { ...v, period_id: periodId }),
    onSuccess: () => {
      message.success(editing ? 'Đã cập nhật khoản thưởng / điều chỉnh' : 'Đã thêm khoản thưởng / điều chỉnh và tính lại bảng lương');
      ['payroll-items', 'payroll-snapshots', 'payroll-reconcile', 'payroll-periods', 'payroll-periods-report'].forEach((k) => qc.invalidateQueries({ queryKey: [k] }));
      onClose();
    },
    onError: (e) => message.error(applyApiFormErrors(form, e, { fallbackMessage: 'Không thể lưu khoản thưởng / điều chỉnh' })),
  });

  return (
    <Modal
      width={660}
      title={editing ? 'Chỉnh sửa Khoản Thưởng / Phụ cấp / Khấu trừ' : 'Thêm Khoản Thưởng / Phụ cấp / Điều chỉnh Lương'}
      open={open}
      onOk={async () => { try { mut.mutate(await form.validateFields()); } catch { /* antd form highlights invalid fields */ } }}
      onCancel={onClose}
      okText={editing ? 'Lưu cập nhật' : 'Thêm khoản mục'}
      cancelText="Hủy bỏ"
      okButtonProps={{ icon: editing ? <SaveOutlined /> : <PlusOutlined /> }}
      cancelButtonProps={{ icon: <CloseOutlined /> }}
      confirmLoading={mut.isPending}
      forceRender
    >
      <Form form={form} layout="vertical" style={{ marginTop: 12 }} onValuesChange={(changed) => clearChangedFieldErrors(form, changed)}>
        <Form.Item name="employee_id" label="Nhân sự" rules={[{ required: true }]}>
          <Select showSearch optionFilterProp="label" options={employees} />
        </Form.Item>
        <Form.Item name="item_type" label="Loại khoản mục" rules={[{ required: true }]}>
          <Select options={PAYROLL_ITEM_TYPE_OPTIONS} />
        </Form.Item>
        <Form.Item name="title" label="Nội dung trên phiếu lương" rules={[{ required: true }]}>
          <Input placeholder="Ví dụ: Thưởng chuyên cần đạt 100% ca tháng 10" />
        </Form.Item>
        <Row gutter={12}>
          <Col span={8}><Form.Item name="quantity" label="Số lượng" rules={[{ required: true }]}><InputNumber min={0.5} step={1} style={{ width: '100%' }} /></Form.Item></Col>
          <Col span={16}><Form.Item name="unit_amount_vnd" label="Đơn giá / Số tiền" rules={[{ required: true }]}><InputNumber min={0} step={50000} style={{ width: '100%' }} suffix="đ" {...MONEY_INPUT_PROPS} /></Form.Item></Col>
        </Row>
        <Form.Item name="note" label="Ghi chú"><Input /></Form.Item>
      </Form>
    </Modal>
  );
}

export function RevenueInputModal({
  open, currentPeriodId, periods, branchOptions, onClose,
}: {
  open: boolean;
  currentPeriodId?: string;
  periods: PayPeriodRow[];
  branchOptions: { value: string; label: string }[];
  onClose: () => void;
}) {
  const [form] = Form.useForm();
  const { message } = App.useApp();
  const qc = useQueryClient();

  useEffect(() => {
    if (open) {
      form.resetFields();
      form.setFieldsValue({ period_id: currentPeriodId || undefined, branch_id: 'ALL', revenue_vnd: 120000000 });
    }
  }, [open, currentPeriodId, form]);

  const saveMut = useMutation({
    mutationFn: (v: Record<string, unknown>) => api.post('/admin/payroll/revenue-inputs', { ...v, period_id: v.period_id || currentPeriodId || '' }),
    onSuccess: () => {
      message.success('Đã lưu doanh thu đối chiếu & tính tỷ lệ chi phí lương/doanh thu');
      void qc.invalidateQueries({ queryKey: ['payroll-revenue-inputs'] });
      onClose();
    },
    onError: (e) => message.error(applyApiFormErrors(form, e, { fallbackMessage: 'Lưu doanh thu đối chiếu thất bại' })),
  });

  return (
    <Modal
      width={680} title="Nhập Doanh Thu Đối Chiếu & Tính Tỷ Lệ Chi Phí Lương"
      open={open} onCancel={onClose} onOk={() => form.submit()}
      okText="Lưu đối chiếu" cancelText="Hủy bỏ"
      okButtonProps={{ icon: <SaveOutlined /> }} cancelButtonProps={{ icon: <CloseOutlined /> }}
      confirmLoading={saveMut.isPending} destroyOnHidden
    >
      <Form form={form} layout="vertical" onFinish={(v) => saveMut.mutate(v)} style={{ marginTop: 12 }}>
        <Row gutter={12}>
          <Col xs={24} md={12}><Form.Item name="period_id" label="Kỳ lương áp dụng"><Select allowClear placeholder="Chọn kỳ lương (hoặc kỳ hiện hành)" options={periods.map((p) => ({ value: p.id, label: `${p.name} (${p.statusLabel})` }))} /></Form.Item></Col>
          <Col xs={24} md={12}><Form.Item name="branch_id" label="Phạm vi chi nhánh đối chiếu"><Select options={branchOptions} /></Form.Item></Col>
        </Row>
        <Row gutter={12}>
          <Col xs={24} md={12}><Form.Item name="revenue_vnd" label="Doanh thu thuần trong kỳ lương (VNĐ)" rules={[{ required: true }]}><InputNumber style={{ width: '100%' }} min={1000000} step={5000000} suffix="VNĐ" {...MONEY_INPUT_PROPS} /></Form.Item></Col>
          <Col xs={24} md={12}><Form.Item name="payroll_cost_vnd" label="Quỹ lương đối chiếu"><InputNumber style={{ width: '100%' }} min={0} step={1000000} suffix="VNĐ" placeholder="Để trống lấy theo kỳ lương" {...MONEY_INPUT_PROPS} /></Form.Item></Col>
        </Row>
        <Form.Item name="note" label="Ghi chú báo cáo tài chính"><Input placeholder="VD: Doanh thu POS chốt kỳ tháng 10/2026" /></Form.Item>
      </Form>
    </Modal>
  );
}

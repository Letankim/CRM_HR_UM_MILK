'use client';

import { Button, Card, Col, Form, Input, InputNumber, Modal, Radio, Row, Select, Space, Tabs, type FormInstance } from 'antd';
import { CloseOutlined, DeleteOutlined, PlusOutlined, SaveOutlined, SettingOutlined, ThunderboltOutlined, UnorderedListOutlined } from '@ant-design/icons';
import type { Dispatch, SetStateAction } from 'react';
import type { QuestionRow } from './TestBankModals';

interface TestBankFormModalProps {
  open: boolean;
  editingTest: Record<string, unknown> | null;
  form: FormInstance;
  modalTab: 'config' | 'questions';
  onTabChange: (tab: 'config' | 'questions') => void;
  questions: QuestionRow[];
  setQuestions: Dispatch<SetStateAction<QuestionRow[]>>;
  jobPositionOptions: { value: string; label: string }[];
  loading: boolean;
  onCancel: () => void;
  onOk: () => void;
}

export function TestBankFormModal({
  open, editingTest, form, modalTab, onTabChange, questions, setQuestions, jobPositionOptions, loading, onCancel, onOk,
}: TestBankFormModalProps) {
  return (
    <Modal
      open={open} forceRender width="90vw" style={{ top: 24, maxWidth: 1360 }}
      title={editingTest ? `Chỉnh sửa Bộ đề — ${editingTest.code}` : 'Tạo Bộ đề Kiểm tra Nghiệp vụ Mới'}
      okText={editingTest ? 'Lưu cập nhật' : 'Tạo bộ đề'} cancelText="Hủy bỏ"
      okButtonProps={{ icon: editingTest ? <SaveOutlined /> : <PlusOutlined />, loading }}
      cancelButtonProps={{ icon: <CloseOutlined /> }}
      onCancel={onCancel} onOk={onOk}
    >
      <Form form={form} layout="vertical">
        <Tabs activeKey={modalTab} onChange={(k) => onTabChange(k as 'config' | 'questions')} items={[
          {
            key: 'config', forceRender: true, label: <span><SettingOutlined /> Cấu hình Kỳ thi &amp; Thông số Đề</span>,
            children: (
              <>
                <Row gutter={12}>
                  <Col span={8}><Form.Item name="code" label="Mã bộ đề" rules={[{ required: true }]}><Input placeholder="SOP-BARISTA-01" suffix={<span style={{ cursor: 'pointer', userSelect: 'none', fontWeight: 600, fontSize: 12, color: '#2563EB', background: '#EFF6FF', padding: '1px 6px', borderRadius: 2 }} onClick={() => form.setFieldValue('code', `SOP-${Math.floor(100 + Math.random() * 900)}`)}><ThunderboltOutlined /> Tự sinh</span>} /></Form.Item></Col>
                  <Col span={16}><Form.Item name="title" label="Tên bộ đề kiểm tra" rules={[{ required: true }]}><Input placeholder="Ví dụ: Quy chuẩn Pha chế & Vệ sinh An toàn Thực phẩm" /></Form.Item></Col>
                </Row>
                <Row gutter={12}>
                  <Col span={6}><Form.Item name="staff_group" label="Nhóm vị trí áp dụng"><Select options={jobPositionOptions} /></Form.Item></Col>
                  <Col span={6}><Form.Item name="exam_sample_size" label="Số câu / đề" rules={[{ required: true }]}><InputNumber min={1} max={Math.max(1, questions.length)} style={{ width: '100%' }} suffix={`/${questions.length} câu`} /></Form.Item></Col>
                  <Col span={4}><Form.Item name="duration_minutes" label="Thời gian (phút)" rules={[{ required: true }]}><InputNumber min={5} max={180} step={5} style={{ width: '100%' }} suffix="phút" /></Form.Item></Col>
                  <Col span={4}><Form.Item name="pass_percent" label="Điểm chuẩn (%)" rules={[{ required: true }]}><InputNumber min={10} max={100} step={5} style={{ width: '100%' }} suffix="%" /></Form.Item></Col>
                  <Col span={4}><Form.Item name="max_attempts" label="Số lần tối đa"><InputNumber min={1} max={20} style={{ width: '100%' }} suffix="lần" /></Form.Item></Col>
                </Row>
              </>
            ),
          },
          {
            key: 'questions', forceRender: true, label: <span><UnorderedListOutlined /> Danh sách Câu hỏi Trắc nghiệm ({questions.length} câu)</span>,
            children: (
              <>
                <div style={{ display: 'flex', justifyContent: 'flex-end', alignItems: 'center', marginBottom: 10 }}>
                  <Button size="small" type="primary" icon={<PlusOutlined />} onClick={() => setQuestions((prev) => [...prev, { id: `q${Date.now()}`, q: '', options: ['Phương án A', 'Phương án B', 'Phương án C', 'Phương án D'], answer: 0 }])}>Thêm câu hỏi mới</Button>
                </div>
                <Space direction="vertical" size={10} style={{ width: '100%', maxHeight: 420, overflowY: 'auto' }}>
                  {questions.map((item, idx) => (
                    <Card key={item.id} size="small" title={`Câu hỏi ${idx + 1}`} extra={questions.length > 1 && <Button size="small" danger icon={<DeleteOutlined />} onClick={() => setQuestions((prev) => prev.filter((_, i) => i !== idx))} />}>
                      <Input style={{ marginBottom: 10 }} value={item.q} onChange={(e) => setQuestions((prev) => prev.map((q, i) => (i === idx ? { ...q, q: e.target.value } : q)))} placeholder="Nhập nội dung câu hỏi..." />
                      <Radio.Group value={item.answer ?? 0} onChange={(e) => setQuestions((prev) => prev.map((q, i) => (i === idx ? { ...q, answer: Number(e.target.value) } : q)))} style={{ width: '100%' }}>
                        <Row gutter={[12, 10]}>{item.options.map((opt, oIdx) => <Col span={12} key={oIdx}><div style={{ display: 'flex', alignItems: 'center', gap: 8 }}><Radio value={oIdx} style={{ margin: 0, display: 'inline-flex', alignItems: 'center', whiteSpace: 'nowrap', fontWeight: item.answer === oIdx ? 600 : 400, color: item.answer === oIdx ? '#16A34A' : '#475569' }}>Đúng</Radio><Input style={{ flex: 1 }} value={opt} onChange={(e) => setQuestions((prev) => prev.map((q, i) => (i === idx ? { ...q, options: q.options.map((o, j) => (j === oIdx ? e.target.value : o)) } : q)))} /></div></Col>)}</Row>
                      </Radio.Group>
                    </Card>
                  ))}
                </Space>
              </>
            ),
          },
        ]} />
      </Form>
    </Modal>
  );
}

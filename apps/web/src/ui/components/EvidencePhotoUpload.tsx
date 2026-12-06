'use client';

import { useEffect, useRef, useState, type ChangeEvent } from 'react';
import { App, Button, Flex, Space, Tag, Typography } from 'antd';
import { CalendarOutlined, CameraOutlined, CheckCircleOutlined, ClockCircleOutlined, DeleteOutlined, EnvironmentOutlined, UploadOutlined } from '@ant-design/icons';
import dayjs from 'dayjs';
import { formatFileSizeVi, processUploadedEvidenceImage, type EvidencePhotoMeta, type EvidenceWatermarkContext } from '@/lib/evidence-photo-watermark';
import { computeCrispDimensions } from '@/lib/payroll-file-helpers';
import { EvidenceCameraModal } from './EvidenceCameraModal';
import { FancyboxImage } from './FancyboxPreview';

const DIRECT_PASSTHROUGH_MIMES = new Set(['image/png', 'image/jpeg', 'image/jpg']);

/** Nén ảnh thông minh giữ độ nét cao: giữ nguyên bản gốc nếu ảnh <= 750KB, hoặc thu phóng khử răng cưa chuẩn Full-HD+ (quality 0.90). */
export async function compressImageToJpegDataUrl(file: File, maxSize = 2400, quality = 0.9): Promise<string> {
  const srcUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Không giải mã được tệp ảnh, vui lòng chọn ảnh JPG, PNG hoặc WEBP chuẩn'));
      el.src = srcUrl;
    });
    const mime = (file.type || '').toLowerCase();
    const origLong = Math.max(img.naturalWidth || 1, img.naturalHeight || 1);
    if (DIRECT_PASSTHROUGH_MIMES.has(mime) && file.size <= 750 * 1024 && origLong <= Math.max(maxSize, 2600)) {
      return await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => (typeof reader.result === 'string' && reader.result ? resolve(reader.result) : reject(new Error('Không đọc được tệp ảnh')));
        reader.onerror = () => reject(new Error('Không đọc được tệp ảnh'));
        reader.readAsDataURL(file);
      });
    }
    const { width: w, height: h } = computeCrispDimensions(img.naturalWidth, img.naturalHeight, Math.min(1280, maxSize), maxSize);
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Trình duyệt không hỗ trợ xử lý ảnh');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(img, 0, 0, w, h);
    return canvas.toDataURL('image/jpeg', quality);
  } finally {
    URL.revokeObjectURL(srcUrl);
  }
}

export interface EvidencePhotoUploadProps {
  value?: string;
  onChange?: (value: string) => void;
  disabled?: boolean;
  watermarkTitle?: string;
  watermarkContext?: EvidenceWatermarkContext;
}

/**
 * Ô chụp ảnh trực tiếp qua Camera hoặc tải ảnh minh chứng từ máy.
 * Tự động gắn khung thông tin thời gian, nhân sự, ca làm và GPS ngay bên dưới ảnh.
 */
export function EvidencePhotoUpload({ value, onChange, disabled, watermarkTitle, watermarkContext }: EvidencePhotoUploadProps) {
  const { message } = App.useApp();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [cameraOpen, setCameraOpen] = useState(false);
  const [processing, setProcessing] = useState(false);
  const [photoMeta, setPhotoMeta] = useState<EvidencePhotoMeta | null>(null);

  useEffect(() => {
    if (!value) setPhotoMeta(null);
  }, [value]);

  const effectiveContext: EvidenceWatermarkContext = watermarkContext ?? {
    punchLabel: watermarkTitle || 'Minh chứng bổ sung công',
    employeeLabel: 'Nhân sự',
  };
  const workDateVi = effectiveContext.workDate && /^\d{4}-\d{2}-\d{2}$/.test(effectiveContext.workDate)
    ? dayjs(effectiveContext.workDate).format('DD/MM/YYYY')
    : effectiveContext.workDate;

  const handleFileChange = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setProcessing(true);
    try {
      const { dataUrl, meta } = await processUploadedEvidenceImage(file, effectiveContext);
      setPhotoMeta(meta);
      onChange?.(dataUrl);
      message.success('Đã tải ảnh minh chứng và đính kèm thông tin bên dưới ảnh');
    } catch (err) {
      message.error(err instanceof Error ? err.message : 'Không thể xử lý tệp ảnh đã chọn');
    } finally {
      setProcessing(false);
      e.target.value = '';
    }
  };

  return (
    <>
      <input ref={fileInputRef} type="file" accept="image/*" style={{ display: 'none' }} onChange={handleFileChange} />
      {value ? (
        <div style={{ border: '1px solid #CBD5E1', borderRadius: 4, overflow: 'hidden', background: '#FFFFFF' }}>
          <div style={{ background: '#0F172A', borderBottom: '1px solid #E5E7EB' }}>
            <FancyboxImage
              src={value} alt="Ảnh minh chứng" height={152} objectFit="contain"
              caption={`${effectiveContext.punchLabel} — ${effectiveContext.employeeLabel}${workDateVi ? ` (${workDateVi})` : ''}`}
            />
          </div>
          <div style={{ padding: '8px 10px', background: '#F8FAFC' }}>
            <Space direction="vertical" size={4} style={{ width: '100%' }}>
              <Flex gap={6} wrap="wrap" align="center">
                {photoMeta?.source === 'UPLOAD' ? (
                  <Tag color="blue" icon={<UploadOutlined />} style={{ margin: 0 }}>Đã tải ảnh từ máy</Tag>
                ) : (
                  <Tag color="green" icon={<CheckCircleOutlined />} style={{ margin: 0 }}>Đã chụp ảnh trực tiếp</Tag>
                )}
                {Boolean(photoMeta?.fileSizeBytes) && (
                  <Tag style={{ margin: 0 }}>{formatFileSizeVi(photoMeta?.fileSizeBytes)}</Tag>
                )}
              </Flex>
              <div style={{ fontSize: 11.5, color: '#334155', lineHeight: 1.5 }}>
                <div>
                  <ClockCircleOutlined style={{ marginRight: 5, color: '#2563EB' }} />
                  {photoMeta ? (
                    <>
                      <span>{photoMeta.source === 'UPLOAD' ? 'Tải lên lúc' : 'Chụp lúc'}: <strong>{photoMeta.capturedAt}</strong></span>
                      {photoMeta.fileOriginalAt && (
                        <span> · {photoMeta.fileOriginalSource === 'EXIF' ? 'Ảnh gốc (EXIF)' : 'Tệp gốc'}: {photoMeta.fileOriginalAt}</span>
                      )}
                    </>
                  ) : 'Đã đính kèm khung thông tin thời gian, nhân sự và ca làm bên dưới ảnh'}
                </div>
                <div>
                  <CalendarOutlined style={{ marginRight: 5, color: '#0D9488' }} />
                  {[effectiveContext.punchLabel, effectiveContext.employeeLabel, effectiveContext.shiftLabel, workDateVi ? `Ngày ${workDateVi}` : '', effectiveContext.branchName].filter(Boolean).join(' · ')}
                </div>
                <div>
                  <EnvironmentOutlined style={{ marginRight: 5, color: '#EA580C' }} />
                  GPS: {photoMeta?.coords ? `${photoMeta.coords.lat.toFixed(5)}, ${photoMeta.coords.lng.toFixed(5)} (±${photoMeta.coords.accuracy}m)` : 'Chưa xác định'}
                  {photoMeta?.fileName ? ` · Tệp: ${photoMeta.fileName}` : ''}
                </div>
              </div>
              <Flex gap={6} wrap="wrap" style={{ marginTop: 2 }}>
                <Button size="small" type="primary" ghost icon={<CameraOutlined />} disabled={disabled || processing} onClick={() => setCameraOpen(true)}>
                  Chụp lại trực tiếp
                </Button>
                <Button size="small" icon={<UploadOutlined />} loading={processing} disabled={disabled} onClick={() => fileInputRef.current?.click()}>
                  Chọn ảnh khác từ máy
                </Button>
                <Button size="small" danger icon={<DeleteOutlined />} disabled={disabled || processing} onClick={() => { setPhotoMeta(null); onChange?.(''); }}>
                  Xóa ảnh
                </Button>
              </Flex>
            </Space>
          </div>
        </div>
      ) : (
        <div style={{ border: '1px dashed #CBD5E1', borderRadius: 4, background: '#F8FAFC', padding: '10px 12px' }}>
          <Flex gap={8} wrap="wrap" align="center">
            <Button type="primary" icon={<CameraOutlined />} disabled={disabled || processing} onClick={() => setCameraOpen(true)}>
              Chụp ảnh trực tiếp
            </Button>
            <Button icon={<UploadOutlined />} loading={processing} disabled={disabled} onClick={() => fileInputRef.current?.click()}>
              Tải ảnh từ máy
            </Button>
          </Flex>
          <Typography.Text type="secondary" style={{ display: 'block', marginTop: 6, fontSize: 11.5 }}>
            Hỗ trợ JPG, PNG, WEBP (tối đa 12MB). Hệ thống tự động đính kèm thời gian, ca làm, nhân sự và GPS bên dưới ảnh.
          </Typography.Text>
        </div>
      )}
      <EvidenceCameraModal
        open={cameraOpen}
        watermarkTitle={watermarkTitle}
        watermarkContext={effectiveContext}
        onClose={() => setCameraOpen(false)}
        onCapture={(dataUrl, meta) => { setPhotoMeta(meta ?? null); onChange?.(dataUrl); }}
      />
    </>
  );
}

'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, Button, Checkbox, Col, Descriptions, Modal, Row, Space, Tag, Typography } from 'antd';
import { CameraOutlined, CheckCircleOutlined, ClockCircleOutlined, CloseCircleOutlined, CloseOutlined, EnvironmentOutlined, ReloadOutlined, SafetyCertificateOutlined } from '@ant-design/icons';
import { useQuery } from '@tanstack/react-query';
import dayjs from 'dayjs';
import { api } from '@/lib/api';
import { getAccurateDeviceLocation, type AccurateCoords } from '@/lib/geolocation';
import { analyzePinkUniformFromDataUrl, type PinkUniformAnalysisResult } from '@/lib/pink-uniform-detector';
import { FancyboxImage } from './FancyboxPreview';
import { LateFineDetailBlock } from './LateFineTierNotice';
import { ViewGpsMapButton, type MapPointMarker } from './VietnamGpsMapModal';

export interface AttendanceCheckPayload {
  assignment_id: string; kind: 'CHECK_IN' | 'CHECK_OUT'; lat: number; lng: number;
  accuracy_m: number; selfie_source: 'LIVE_CAMERA'; photo_base64: string; enforce_shift_state: boolean;
  pink_ratio_percent?: number; uniform_verified?: boolean;
}

interface Props {
  open: boolean; kind: 'CHECK_IN' | 'CHECK_OUT'; shift: Record<string, unknown> | null;
  loading?: boolean; onClose: () => void; onConfirm: (payload: AttendanceCheckPayload, photoPreview: string) => void;
}

function parseHm(hm: string): number { const [h, m] = (hm || '00:00').split(':').map((x) => Number(x) || 0); return (h ?? 0) * 60 + (m ?? 0); }
function formatDurationVi(mins: number): string {
  if (mins <= 0) return '0 phút';
  if (mins < 60) return `${mins} phút`;
  const h = Math.floor(mins / 60), m = mins % 60;
  return m > 0 ? `${h} giờ ${m} phút` : `${h} giờ`;
}
export function formatDistanceVi(meters: number): string {
  return meters < 1000 ? `${Math.round(meters)}m` : `${(meters / 1000).toFixed(2).replace('.', ',')} km`;
}
export function calculateHaversineMeters(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1), dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return Math.round(6_371_000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
}
export function evaluateShiftPunctuality(kind: 'CHECK_IN' | 'CHECK_OUT', nowHm: string, startAt = '07:00', endAt = '12:00') {
  const cur = parseHm(nowHm);
  if (kind === 'CHECK_IN') {
    const diff = cur - parseHm(startAt);
    return diff > 0 ? { status: 'LATE' as const, color: 'volcano', label: `Vào trễ ${formatDurationVi(diff)} (Quy định: ${startAt})` } : { status: 'ON_TIME' as const, color: 'green', label: `Vào đúng giờ (Quy định: ${startAt})` };
  }
  let diff = parseHm(endAt) - cur;
  if (diff > 720) diff -= 1440;
  return diff > 0 ? { status: 'EARLY_LEAVE' as const, color: 'orange', label: `Ra sớm ${formatDurationVi(diff)} (Quy định: ${endAt})` } : { status: 'ON_TIME' as const, color: 'green', label: `Ra đúng giờ (Quy định: ${endAt})` };
}

export function AttendanceCameraModal({ open, kind, shift, loading, onClose, onConfirm }: Props) {
  const videoRef = useRef<HTMLVideoElement | null>(null), streamRef = useRef<MediaStream | null>(null), cameraSessionRef = useRef(0);
  const [photoDataUrl, setPhotoDataUrl] = useState<string>(''), [pinkResult, setPinkResult] = useState<PinkUniformAnalysisResult | null>(null);
  const [uniformConfirmed, setUniformConfirmed] = useState(true), [cameraReady, setCameraReady] = useState(false), [cameraError, setCameraError] = useState<string | null>(null);
  const [coords, setCoords] = useState<AccurateCoords | null>(null), [locating, setLocating] = useState(false);
  const [gpsError, setGpsError] = useState<string | null>(null), [nowStr, setNowStr] = useState(() => dayjs().format('HH:mm:ss'));

  const liveQ = useQuery({ queryKey: ['my-attendance'], queryFn: () => api.get<{ profile?: { stage?: string; role?: string }; shifts: Record<string, unknown>[] }>('/my-attendance'), enabled: open });
  const activeShift = liveQ.data?.shifts?.find((s) => String(s.id) === String(shift?.id)) ?? shift;
  const isProbation = String(activeShift?.employeeStage ?? activeShift?.employee_stage ?? liveQ.data?.profile?.stage ?? '') === 'PROBATION' || liveQ.data?.profile?.role === 'THU_VIEC';
  const isOffice = ['HR', 'FINANCE', 'MKT', 'ADMIN', 'STORE'].includes(String(liveQ.data?.profile?.role || '')) || String(activeShift?.staffGroup || '') === 'BACKOFFICE' || String(activeShift?.shiftCode || '') === 'HANH_CHINH';
  const isExemptUniform = isProbation || isOffice;
  const branchName = String(activeShift?.branchName || 'Chi nhánh làm việc');
  const branchLat = activeShift?.branchLat !== undefined && activeShift?.branchLat !== null ? Number(activeShift.branchLat) : null;
  const branchLng = activeShift?.branchLng !== undefined && activeShift?.branchLng !== null ? Number(activeShift.branchLng) : null;
  const branchRadiusM = Number(activeShift?.branchRadiusM || 100);
  const empBranchId = String(activeShift?.employeeBranchId || ''), shiftBranchId = String(activeShift?.branchId || '');
  const branchMismatch = Boolean(empBranchId && shiftBranchId && empBranchId !== shiftBranchId);
  const hasBranchCoords = branchLat !== null && branchLng !== null && !Number.isNaN(branchLat) && !Number.isNaN(branchLng);
  const distanceM = coords && hasBranchCoords ? calculateHaversineMeters(coords.lat, coords.lng, branchLat!, branchLng!) : null;
  const withinRadius = Boolean(coords && distanceM !== null && distanceM <= branchRadiusM && !branchMismatch);

  const stopStream = useCallback(() => {
    cameraSessionRef.current += 1;
    if (streamRef.current) { streamRef.current.getTracks().forEach((t) => t.stop()); streamRef.current = null; }
    if (videoRef.current) videoRef.current.srcObject = null;
    setCameraReady(false);
  }, []);

  const startCamera = useCallback(async () => {
    stopStream(); const session = cameraSessionRef.current; setCameraError(null);
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
      setCameraError('Trình duyệt hiện tại không hỗ trợ Camera trực tiếp. Chấm công bắt buộc phải chụp trực tiếp qua Camera (không cho phép tải ảnh từ máy).');
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'user', width: { ideal: 960 }, height: { ideal: 720 } }, audio: false });
      if (session !== cameraSessionRef.current) { stream.getTracks().forEach((t) => t.stop()); return; }
      streamRef.current = stream;
      if (videoRef.current) { videoRef.current.srcObject = stream; await videoRef.current.play().catch(() => undefined); }
      if (session === cameraSessionRef.current) setCameraReady(true);
    } catch {
      if (session !== cameraSessionRef.current) return;
      setCameraReady(false); setCameraError('Chưa cấp quyền Camera trên trình duyệt. Điểm danh bắt buộc phải chụp ảnh trực tiếp qua Camera (không cho phép chọn ảnh từ thiết bị). Vui lòng cho phép quyền Camera rồi bấm "Cấp quyền & Mở lại Camera".');
    }
  }, [stopStream]);

  const locateGps = useCallback(async (bLat?: number | null, bLng?: number | null, bRad?: number) => {
    setLocating(true); setGpsError(null);
    try {
      const pos = await getAccurateDeviceLocation({ targetBranch: !branchMismatch ? { lat: bLat ?? branchLat, lng: bLng ?? branchLng, radiusM: bRad ?? branchRadiusM } : undefined });
      setCoords(pos);
    } catch {
      setCoords(null);
      setGpsError('Không lấy được vị trí hiện tại. Vui lòng cấp quyền truy cập Vị trí (GPS) trên trình duyệt rồi bấm "Lấy vị trí hiện tại".');
    } finally { setLocating(false); }
  }, [branchLat, branchLng, branchRadiusM, branchMismatch]);

  useEffect(() => {
    if (!open) { stopStream(); return; }
    setPhotoDataUrl(''); setPinkResult(null); setUniformConfirmed(true); setCameraError(null);
    void startCamera(); void locateGps(); void liveQ.refetch();
    const timer = setInterval(() => setNowStr(dayjs().format('HH:mm:ss')), 1000);
    return () => { clearInterval(timer); stopStream(); };
  }, [open, shift?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!open || !coords || coords.source !== 'ANCHOR_CACHE' || branchLat === null || branchLng === null) return;
    if (calculateHaversineMeters(coords.lat, coords.lng, branchLat, branchLng) > branchRadiusM) void locateGps(branchLat, branchLng, branchRadiusM);
  }, [open, branchLat, branchLng, branchRadiusM, coords, locateGps]);

  const handleCapture = () => {
    if (!videoRef.current || !cameraReady || videoRef.current.videoWidth <= 0) return;
    const canvas = document.createElement('canvas');
    canvas.width = 720; canvas.height = 540;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
    const vw = videoRef.current.videoWidth, vh = videoRef.current.videoHeight, targetRatio = canvas.width / canvas.height, videoRatio = vw / vh;
    const sw = videoRatio > targetRatio ? vh * targetRatio : vw, sh = videoRatio > targetRatio ? vh : vw / targetRatio;
    ctx.drawImage(videoRef.current, (vw - sw) / 2, (vh - sh) / 2, sw, sh, 0, 0, canvas.width, canvas.height);
    ctx.fillStyle = 'rgba(15, 23, 42, 0.84)'; ctx.fillRect(0, 456, canvas.width, 84);
    ctx.fillStyle = '#FFFFFF'; ctx.textAlign = 'left'; ctx.font = '600 18px sans-serif';
    const cleanShift = String(activeShift?.shiftLabel ?? 'Ca làm việc').replace(/\s*\([^)]*\)\s*/g, '').trim();
    ctx.fillText(`${kind === 'CHECK_IN' ? 'VÀO CA' : 'RA CA'} · ${cleanShift} · ${branchName}`, 18, 488);
    ctx.fillStyle = '#CBD5E1'; ctx.font = '15px monospace';
    const gpsText = coords ? `${coords.lat.toFixed(4)}, ${coords.lng.toFixed(4)} (${distanceM !== null ? formatDistanceVi(distanceM) : '?'})` : 'Chưa có GPS';
    ctx.fillText(`${dayjs().format('DD/MM/YYYY HH:mm:ss')} · GPS: ${gpsText}`, 18, 518);
    const dataUrl = canvas.toDataURL('image/jpeg', 0.86);
    setPhotoDataUrl(dataUrl);
    void analyzePinkUniformFromDataUrl(dataUrl).then(setPinkResult).catch(() => {});
    stopStream();
  };

  const startAt = String(activeShift?.startAt || activeShift?.start_at || '07:00'), endAt = String(activeShift?.endAt || activeShift?.end_at || '12:00');
  const cleanShiftTitle = String(activeShift?.shiftLabel ?? 'Ca sáng').replace(/\s*\([^)]*\)\s*/g, '').trim();
  const punc = evaluateShiftPunctuality(kind, nowStr.slice(0, 5), startAt, endAt);
  const canSubmit = Boolean(photoDataUrl && activeShift && coords && withinRadius && !branchMismatch && !locating && (isExemptUniform || uniformConfirmed));
  const liveMapPoints: MapPointMarker[] = coords ? [{ lat: coords.lat, lng: coords.lng, kind, label: `Vị trí hiện tại của bạn (${kind === 'CHECK_IN' ? 'Vào ca' : 'Ra ca'})`, subLabel: `Sai số ±${coords.accuracy}m`, distanceM, withinRadius }] : [];

  if (!open) return null;

  return (
    <Modal
      open={open} onCancel={onClose} width={860} style={{ top: 12, maxWidth: '98vw' }} destroyOnHidden
      title={kind === 'CHECK_IN' ? 'Chụp ảnh Camera & Xác nhận Vào ca' : 'Chụp ảnh Camera & Xác nhận Ra ca'}
      footer={
        <Space wrap>
          <Button icon={<CloseOutlined />} onClick={onClose}>Hủy bỏ</Button>
          <Button type="primary" icon={<CheckCircleOutlined />} disabled={!canSubmit} loading={loading} onClick={() => activeShift && coords && onConfirm({ assignment_id: String(activeShift.id), kind, lat: coords.lat, lng: coords.lng, accuracy_m: coords.accuracy, selfie_source: 'LIVE_CAMERA', photo_base64: photoDataUrl, enforce_shift_state: true, pink_ratio_percent: pinkResult?.pinkRatioPercent ?? 0, uniform_verified: isExemptUniform ? true : uniformConfirmed }, photoDataUrl)}>{kind === 'CHECK_IN' ? 'Xác nhận Vào ca' : 'Xác nhận Ra ca'}</Button>
        </Space>
      }
    >
      <Row gutter={[12, 12]} align="top">
        <Col xs={24} md={13}>
          <Descriptions size="small" bordered column={1} styles={{ label: { width: 96 }, content: { wordBreak: 'break-word' } }}>
            <Descriptions.Item label="Ca làm việc"><strong>{cleanShiftTitle} ({startAt} – {endAt})</strong> · Ngày {String(activeShift?.workDate ?? activeShift?.work_date ?? '')}</Descriptions.Item>
            <Descriptions.Item label="Chi nhánh">
              <div><strong>{branchName}</strong> <Tag color="blue" style={{ marginLeft: 4 }}>Bán kính {branchRadiusM}m</Tag></div>
              {hasBranchCoords && <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 4, marginTop: 4 }}><span className="mono" style={{ fontSize: 12, color: '#475569' }}>Tọa độ: ({branchLat!.toFixed(5)}, {branchLng!.toFixed(5)})</span><ViewGpsMapButton buttonText="Xem trên bản đồ" branchName={branchName} branchLat={branchLat} branchLng={branchLng} branchRadiusM={branchRadiusM} points={liveMapPoints} /></div>}
            </Descriptions.Item>
            <Descriptions.Item label="Giờ hiện tại"><Space wrap size={6}><Tag icon={<ClockCircleOutlined />} color="blue" style={{ margin: 0 }}>{nowStr}</Tag><Tag color={punc.color} style={{ margin: 0, fontWeight: 600 }}>{punc.label}</Tag></Space></Descriptions.Item>
            {kind === 'CHECK_IN' && <Descriptions.Item label="Phạt đi trễ"><LateFineDetailBlock liveLateMinutes={Math.max(0, parseHm(nowStr.slice(0, 5)) - parseHm(startAt))} shiftHours={Number(activeShift?.scheduledHours || activeShift?.scheduled_hours || 5)} isOfficial={!isProbation} /></Descriptions.Item>}
            <Descriptions.Item label="Vị trí GPS">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
                {locating ? <Tag color="processing" style={{ margin: 0 }}>Đang lấy vị trí hiện tại...</Tag> : branchMismatch ? <Tag color="red" icon={<CloseCircleOutlined />} style={{ margin: 0 }}>Sai chi nhánh ({String(activeShift?.employeeBranchName || 'chi nhánh khác')})</Tag> : !coords ? <Tag color="red" icon={<CloseCircleOutlined />} style={{ margin: 0 }}>Chưa xác định được tọa độ GPS</Tag> : withinRadius ? <Tag color="green" icon={<EnvironmentOutlined />} style={{ margin: 0, fontWeight: 600 }}>Hợp lệ tại {branchName}: Cách {formatDistanceVi(distanceM!)} / {branchRadiusM}m</Tag> : <Tag color="red" icon={<CloseCircleOutlined />} style={{ margin: 0, fontWeight: 600 }}>Ngoài vùng cho phép: Cách {formatDistanceVi(distanceM!)} (Tối đa {branchRadiusM}m)</Tag>}
                <Button size="small" icon={<ReloadOutlined />} loading={locating} onClick={() => void locateGps()}>Lấy vị trí hiện tại</Button>
              </div>
              {coords && <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 4, marginTop: 6 }}><span className="mono" style={{ fontSize: 12, color: '#475569' }}>Thiết bị: ({coords.lat.toFixed(5)}, {coords.lng.toFixed(5)}) · ±{coords.accuracy}m</span><ViewGpsMapButton buttonText="Xem trên bản đồ" branchName={branchName} branchLat={branchLat} branchLng={branchLng} branchRadiusM={branchRadiusM} points={liveMapPoints} /></div>}
            </Descriptions.Item>
          </Descriptions>
          {branchMismatch && <Alert type="error" showIcon message={`Bạn thuộc "${String(activeShift?.employeeBranchName)}", không được phép Vào/Ra ca tại "${branchName}".`} style={{ marginTop: 10 }} />}
          {gpsError && <Alert type="error" showIcon message={gpsError} style={{ marginTop: 10 }} />}
          {cameraError && <Alert type="error" showIcon message={cameraError} style={{ marginTop: 10 }} />}
        </Col>
        <Col xs={24} md={11}>
          <div style={{ position: 'relative', width: '100%', height: 235, background: '#0F172A', borderRadius: 4, overflow: 'hidden', marginBottom: 10, border: '1px solid #CBD5E1' }}>
            {photoDataUrl ? <FancyboxImage src={photoDataUrl} alt="Ảnh chụp điểm danh" caption={`${kind === 'CHECK_IN' ? 'Ảnh Vào ca' : 'Ảnh Ra ca'} — ${branchName}`} height={235} /> : <video ref={videoRef} autoPlay playsInline muted style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'cover', display: cameraReady ? 'block' : 'none' }} />}
            {!photoDataUrl && !cameraReady && (
              <div style={{ position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', color: '#94A3B8', textAlign: 'center', padding: 12, gap: 8 }}>
                <CameraOutlined style={{ fontSize: 30 }} />
                <Typography.Text style={{ color: '#E2E8F0', fontSize: 12 }}>Bắt buộc chụp ảnh trực tiếp từ Camera thiết bị (không cho phép tải ảnh từ máy)</Typography.Text>
                <Button size="small" type="primary" icon={<ReloadOutlined />} onClick={() => void startCamera()}>Cấp quyền &amp; Mở lại Camera</Button>
              </div>
            )}
          </div>
          {!photoDataUrl ? (
            <Button type="primary" icon={<CameraOutlined />} block disabled={!cameraReady || !coords || !withinRadius || branchMismatch || locating} onClick={handleCapture}>
              {!cameraReady ? 'Vui lòng cấp quyền Camera trực tiếp để chụp ảnh' : !coords ? 'Vui lòng lấy vị trí GPS trước khi chụp ảnh' : !withinRadius ? `Ngoài bán kính (${formatDistanceVi(distanceM!)} / ${branchRadiusM}m)` : (isOffice ? 'Chụp ảnh khuôn mặt xác thực' : 'Chụp ảnh khuôn mặt & Đồng phục')}
            </Button>
          ) : (
            <Space direction="vertical" size={8} style={{ width: '100%' }}>
              <Space style={{ width: '100%', justifyContent: 'space-between' }} wrap><Tag color="green" icon={<CheckCircleOutlined />} style={{ margin: 0 }}>Đã chụp ảnh xác thực</Tag><Button size="small" icon={<ReloadOutlined />} onClick={() => { setPhotoDataUrl(''); setPinkResult(null); void startCamera(); }}>Chụp lại ảnh</Button></Space>
              <div style={{ padding: '8px 10px', background: '#F8FAFC', border: '1px solid #E5E7EB', borderRadius: 4 }}>
                {isOffice ? <Tag color="blue" icon={<SafetyCertificateOutlined />} style={{ margin: 0 }}>Khối Văn phòng / Quản lý: Trang phục công sở, miễn trừ kiểm tra áo hồng</Tag>
                  : isProbation ? <Tag color="gold" icon={<SafetyCertificateOutlined />} style={{ margin: 0 }}>Nhân viên thử việc: Miễn trừ kiểm tra tỷ lệ màu áo hồng</Tag>
                  : <Space direction="vertical" size={6} style={{ width: '100%' }}><Tag color={pinkResult?.passed ? 'magenta' : 'warning'} icon={<SafetyCertificateOutlined />} style={{ margin: 0 }}>Tỷ lệ đồng phục áo hồng: {(pinkResult?.pinkRatioPercent ?? 0).toFixed(1)}% — {pinkResult?.passed ? 'Đạt chuẩn >= 10%' : 'Cảnh báo < 10% khung hình'}</Tag><Checkbox checked={uniformConfirmed} onChange={(e) => setUniformConfirmed(e.target.checked)} style={{ fontSize: 12 }}>Tôi xác nhận đang mặc đồng phục áo hồng &amp; đeo bảng tên đúng quy định</Checkbox></Space>}
              </div>
            </Space>
          )}
        </Col>
      </Row>
    </Modal>
  );
}

'use client';

import dayjs from 'dayjs';
import { getAccurateDeviceLocation, loadDeviceGpsAnchor, type AccurateCoords } from './geolocation';
import { computeCrispDimensions } from './payroll-file-helpers';

export type EvidencePhotoSource = 'CAMERA' | 'UPLOAD';

export interface EvidenceWatermarkContext {
  punchLabel: string; employeeLabel: string; workDate?: string; shiftLabel?: string; branchName?: string;
}

export interface EvidencePhotoMeta {
  source: EvidencePhotoSource; capturedAt: string; fileOriginalAt?: string; fileOriginalSource?: 'EXIF' | 'FILE';
  fileName?: string; fileSizeBytes?: number; coords?: AccurateCoords | null; context: EvidenceWatermarkContext;
}

export interface WatermarkLineSpec {
  text: string; color: string; weight: number; scale: number; mono?: boolean;
}

const MAX_UPLOAD_BYTES = 12 * 1024 * 1024;
const ALLOWED_EXT_RE = /\.(jpe?g|png|webp|bmp|heic|heif)$/i;

export function formatFileSizeVi(bytes?: number): string {
  if (!bytes || bytes <= 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2).replace('.', ',')} MB`;
}

function readTiffAscii(v: DataView, tiff: number, start: number, cnt: number, le: boolean): string | null {
  const ptr = cnt <= 4 ? start + 8 : tiff + v.getUint32(start + 8, le);
  if (ptr < 0 || ptr + cnt > v.byteLength) return null;
  let out = '';
  for (let i = 0; i < cnt; i += 1) {
    const ch = v.getUint8(ptr + i);
    if (ch === 0) break;
    out += String.fromCharCode(ch);
  }
  const m = out.trim().match(/^(\d{4}):(\d{2}):(\d{2})[ T](\d{2}:\d{2}:\d{2})/);
  return m && m[1] !== '0000' ? `${m[3]}/${m[2]}/${m[1]} ${m[4]}` : null;
}

function scanIfdTag(v: DataView, tiff: number, ifdOffset: number, targetTag: number, le: boolean): { ascii?: string | null; num?: number } {
  if (ifdOffset < tiff || ifdOffset + 2 > v.byteLength) return {};
  const entries = v.getUint16(ifdOffset, le);
  for (let i = 0; i < entries; i += 1) {
    const e = ifdOffset + 2 + i * 12;
    if (e + 12 > v.byteLength) break;
    if (v.getUint16(e, le) !== targetTag) continue;
    const type = v.getUint16(e + 2, le), cnt = v.getUint32(e + 4, le);
    if (type === 2) return { ascii: readTiffAscii(v, tiff, e, cnt, le) };
    if (type === 4) return { num: v.getUint32(e + 8, le) };
  }
  return {};
}

export async function extractExifDateTimeOriginal(file: File): Promise<string | null> {
  try {
    const v = new DataView(await file.slice(0, 131072).arrayBuffer());
    if (v.byteLength < 12 || v.getUint16(0, false) !== 0xffd8) return null;
    for (let offset = 2; offset + 4 < v.byteLength;) {
      while (offset < v.byteLength && v.getUint8(offset) === 0xff) offset += 1;
      if (offset >= v.byteLength) break;
      const marker = v.getUint8(offset++);
      if (marker === 0xda || marker === 0xd9) break;
      if ((marker >= 0xd0 && marker <= 0xd8) || marker <= 0x01) continue;
      if (offset + 2 > v.byteLength) break;
      const segLen = v.getUint16(offset, false);
      if (segLen < 2 || offset + segLen > v.byteLength) break;
      const p = offset + 2;
      if (marker === 0xe1 && p + 14 <= v.byteLength && v.getUint32(p, false) === 0x45786966 && v.getUint16(p + 4, false) === 0) {
        const tiff = p + 6, order = v.getUint16(tiff, false), le = order === 0x4949;
        if ((order !== 0x4949 && order !== 0x4d4d) || v.getUint16(tiff + 2, le) !== 42) return null;
        const ifd0 = tiff + v.getUint32(tiff + 4, le);
        const exifPtr = scanIfdTag(v, tiff, ifd0, 0x8769, le).num;
        if (exifPtr) {
          const orig = scanIfdTag(v, tiff, tiff + exifPtr, 0x9003, le).ascii ?? scanIfdTag(v, tiff, tiff + exifPtr, 0x9004, le).ascii;
          if (orig) return orig;
        }
        return scanIfdTag(v, tiff, ifd0, 0x0132, le).ascii ?? null;
      }
      offset += segLen;
    }
  } catch { /* Ignore non-EXIF / malformed JPEG */ }
  return null;
}

export async function tryGetQuickDeviceCoords(timeoutMs = 1500): Promise<AccurateCoords | null> {
  const cached = loadDeviceGpsAnchor();
  if (cached) return { lat: cached.lat, lng: cached.lng, accuracy: cached.accuracy, source: 'ANCHOR_CACHE' };
  try {
    return await Promise.race([
      getAccurateDeviceLocation().catch(() => null),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), timeoutMs)),
    ]);
  } catch { return null; }
}

export function buildEvidenceWatermarkLines(meta: EvidencePhotoMeta): WatermarkLineSpec[] {
  const { context, source, capturedAt, fileOriginalAt, fileOriginalSource, coords, fileName } = meta;
  const workDateVi = context.workDate && /^\d{4}-\d{2}-\d{2}$/.test(context.workDate) ? dayjs(context.workDate).format('DD/MM/YYYY') : (context.workDate || '');
  const shiftParts = [context.shiftLabel || 'Theo phiếu', workDateVi ? `Ngày ${workDateVi}` : '', context.branchName || ''].filter(Boolean);
  const originTimePart = fileOriginalAt ? ` · ${fileOriginalSource === 'EXIF' ? 'Ảnh gốc (EXIF)' : 'Thời gian tệp'}: ${fileOriginalAt}` : '';
  const sourceLine = source === 'UPLOAD'
    ? `Nguồn: Tải ảnh từ máy · Tải lên: ${capturedAt}${originTimePart}`
    : `Nguồn: Chụp trực tiếp Camera · Chụp lúc: ${capturedAt}`;
  const gpsText = coords ? `${coords.lat.toFixed(5)}, ${coords.lng.toFixed(5)} (±${coords.accuracy}m)` : 'Chưa xác định';
  const shortFile = fileName ? (fileName.length > 34 ? `${fileName.slice(0, 22)}...${fileName.slice(-9)}` : fileName) : '';
  return [
    { text: `${(context.punchLabel || 'Bổ sung công').toUpperCase()} · ${context.employeeLabel || 'Nhân sự'}`, color: '#FFFFFF', weight: 700, scale: 1.0 },
    { text: `Ca làm: ${shiftParts.join(' · ')}`, color: '#93C5FD', weight: 600, scale: 0.84 },
    { text: sourceLine, color: '#E2E8F0', weight: 500, scale: 0.8 },
    { text: `GPS thiết bị: ${gpsText}${shortFile ? ` · Tệp: ${shortFile}` : ''}`, color: '#CBD5E1', weight: 400, scale: 0.76, mono: true },
  ];
}

function wrapCanvasText(ctx: CanvasRenderingContext2D, text: string, maxW: number): string[] {
  const rows: string[] = [];
  let line = '';
  const pushChunks = (token: string) => {
    for (const ch of token) {
      if (ctx.measureText(line + ch).width > maxW && line) { rows.push(line); line = ch; }
      else line += ch;
    }
  };
  for (const word of text.split(/\s+/)) {
    const cand = line ? `${line} ${word}` : word;
    if (ctx.measureText(cand).width <= maxW) line = cand;
    else if (ctx.measureText(word).width <= maxW) { if (line) rows.push(line); line = word; }
    else { if (line) { rows.push(line); line = ''; } pushChunks(word); }
  }
  if (line) rows.push(line);
  return rows.length > 0 ? rows : [text];
}

export function renderEvidenceCanvasWithFooter(
  source: HTMLImageElement | HTMLVideoElement, srcW: number, srcH: number, meta: EvidencePhotoMeta,
): string {
  const { width: rawW, height: rawH } = computeCrispDimensions(srcW, srcH, 1280, 1920);
  const upScale = rawW < 720 ? Math.min(2, 720 / Math.max(1, rawW)) : 1;
  const imgW = Math.round(rawW * upScale), imgH = Math.round(rawH * upScale);
  const canvasW = Math.max(720, imgW), offsetX = Math.round((canvasW - imgW) / 2);
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Trình duyệt không hỗ trợ xử lý khung ảnh');

  const basePx = Math.max(15, Math.round(canvasW * 0.021)), padX = Math.max(18, Math.round(canvasW * 0.025)), padY = 16;
  const maxTextW = canvasW - padX * 2;
  const laidOut = buildEvidenceWatermarkLines(meta).map((spec) => {
    const px = Math.max(12, Math.round(basePx * spec.scale));
    const font = `${spec.weight} ${px}px ${spec.mono ? 'monospace' : 'sans-serif'}`;
    ctx.font = font;
    return { ...spec, px, lineH: Math.round(px * 1.42), font, rows: wrapCanvasText(ctx, spec.text, maxTextW) };
  });
  const footerH = padY * 2 + laidOut.reduce((s, x) => s + x.rows.length * x.lineH + 3, 0) + 4;

  canvas.width = canvasW;
  canvas.height = imgH + footerH;
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.fillStyle = '#0F172A';
  ctx.fillRect(0, 0, canvasW, canvas.height);
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(offsetX, 0, imgW, imgH);
  ctx.drawImage(source, offsetX, 0, imgW, imgH);

  ctx.fillStyle = meta.source === 'UPLOAD' ? '#2563EB' : '#10B981';
  ctx.fillRect(0, imgH, canvasW, 3);
  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  let curY = imgH + padY + 3;
  for (const item of laidOut) {
    ctx.font = item.font;
    ctx.fillStyle = item.color;
    for (const row of item.rows) { ctx.fillText(row, padX, curY); curY += item.lineH; }
    curY += 3;
  }
  const primary = canvas.toDataURL('image/jpeg', 0.89);
  return primary.length > 3_500_000 ? canvas.toDataURL('image/jpeg', 0.8) : primary;
}

export async function processUploadedEvidenceImage(
  file: File, context: EvidenceWatermarkContext,
): Promise<{ dataUrl: string; meta: EvidencePhotoMeta }> {
  const isImage = file.type.startsWith('image/') || ALLOWED_EXT_RE.test(file.name || '');
  if (!isImage) throw new Error('Vui lòng chọn tệp hình ảnh hợp lệ (JPG, PNG hoặc WEBP)');
  if (file.size > MAX_UPLOAD_BYTES) throw new Error('Kích thước tệp ảnh vượt quá giới hạn tối đa 12MB');

  const objUrl = URL.createObjectURL(file);
  try {
    const loadImg = new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Không thể đọc định dạng ảnh này trên trình duyệt. Vui lòng chọn ảnh JPG, PNG hoặc WEBP.'));
      el.src = objUrl;
    });
    const [img, exifAt, coords] = await Promise.all([loadImg, extractExifDateTimeOriginal(file), tryGetQuickDeviceCoords(1500)]);
    const fileOriginalAt = exifAt ?? (file.lastModified > 0 ? dayjs(file.lastModified).format('DD/MM/YYYY HH:mm:ss') : undefined);
    const meta: EvidencePhotoMeta = {
      source: 'UPLOAD', capturedAt: dayjs().format('DD/MM/YYYY HH:mm:ss'),
      fileOriginalAt, fileOriginalSource: exifAt ? 'EXIF' : fileOriginalAt ? 'FILE' : undefined,
      fileName: file.name, fileSizeBytes: file.size, coords, context,
    };
    return { dataUrl: renderEvidenceCanvasWithFooter(img, img.naturalWidth || 960, img.naturalHeight || 720, meta), meta };
  } finally { URL.revokeObjectURL(objUrl); }
}
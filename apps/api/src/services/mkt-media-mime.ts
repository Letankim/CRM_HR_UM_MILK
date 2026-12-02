import type { MediaAsset } from '@umbm/shared';

export const MKT_CATEGORY_VI: Record<string, string> = {
  BANNER: 'Banner truyền thông',
  SOP_DOC: 'Tài liệu quy trình (SOP)',
  EVENT_PHOTO: 'Hình ảnh sự kiện',
  POLICY_PDF: 'Văn bản chính sách',
  ARCHIVE_PACKAGE: 'Gói tệp nén / Tư liệu',
  OFFICE_SHEET: 'Biểu mẫu Word / Excel / Trình chiếu',
  VIDEO_AUDIO: 'Video / Âm thanh đào tạo',
};

export const MKT_EXT_TO_MIME: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', svg: 'image/svg+xml', bmp: 'image/bmp',
  pdf: 'application/pdf', zip: 'application/zip', rar: 'application/vnd.rar', '7z': 'application/x-7z-compressed', gz: 'application/gzip', tgz: 'application/gzip',
  doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  csv: 'text/csv', ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', txt: 'text/plain', json: 'application/json', md: 'text/markdown', mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', mp3: 'audio/mpeg', wav: 'audio/wav',
};

export function guessMimeByExtension(fileName = ''): string {
  const m = String(fileName || '').trim().toLowerCase().match(/\.([a-z0-9]{2,5})(?:\?.*)?$/);
  return (m?.[1] && MKT_EXT_TO_MIME[m[1]]) ? MKT_EXT_TO_MIME[m[1]]! : 'application/octet-stream';
}

export function resolveUploadExtension(mime: string, originalName = ''): string {
  const origMatch = originalName.trim().toLowerCase().match(/\.([a-z0-9]{2,5})$/);
  if (origMatch?.[1] && MKT_EXT_TO_MIME[origMatch[1]]) return origMatch[1];
  const baseMime = String(mime || '').split(';')[0]!.trim().toLowerCase();
  return Object.entries(MKT_EXT_TO_MIME).find(([, m]) => baseMime === m || baseMime.startsWith(m))?.[0] ?? 'bin';
}

export function detectBufferMimeType(buf: Buffer, fallbackMime = 'application/octet-stream', fileName = ''): string {
  const fb = String(fallbackMime || '').split(';')[0]!.trim().toLowerCase(), extMime = guessMimeByExtension(fileName);
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WAVE') return 'audio/wav';
  if (buf.length >= 6 && (buf.subarray(0, 6).toString('ascii') === 'GIF87a' || buf.subarray(0, 6).toString('ascii') === 'GIF89a')) return 'image/gif';
  if (buf.length >= 2 && buf[0] === 0x42 && buf[1] === 0x4d && (fb.startsWith('image/') || extMime === 'image/bmp')) return 'image/bmp';
  if (buf.length >= 5 && buf.subarray(0, 5).toString('ascii') === '%PDF-') return 'application/pdf';
  if (buf.length >= 4 && buf[0] === 0x52 && buf[1] === 0x61 && buf[2] === 0x72 && buf[3] === 0x21) return 'application/vnd.rar';
  if (buf.length >= 6 && buf[0] === 0x37 && buf[1] === 0x7a && buf[2] === 0xbc && buf[3] === 0xaf) return 'application/x-7z-compressed';
  if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) return 'application/gzip';
  if (buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && (buf[2] === 0x03 || buf[2] === 0x05)) {
    const zipHead = buf.subarray(0, 2048).toString('latin1');
    if (extMime.includes('wordprocessingml') || fb.includes('wordprocessingml') || zipHead.includes('word/')) return MKT_EXT_TO_MIME.docx!;
    if (extMime.includes('spreadsheetml') || fb.includes('spreadsheetml') || zipHead.includes('xl/')) return MKT_EXT_TO_MIME.xlsx!;
    if (extMime.includes('presentationml') || fb.includes('presentationml') || zipHead.includes('ppt/')) return MKT_EXT_TO_MIME.pptx!;
    return 'application/zip';
  }
  if (buf.length >= 4 && buf[0] === 0xd0 && buf[1] === 0xcf && buf[2] === 0x11 && buf[3] === 0xe0) {
    if (extMime === 'application/vnd.ms-excel' || fb.includes('ms-excel')) return 'application/vnd.ms-excel';
    if (extMime === 'application/vnd.ms-powerpoint' || fb.includes('ms-powerpoint')) return 'application/vnd.ms-powerpoint';
    return 'application/msword';
  }
  if (buf.length >= 12 && buf.subarray(4, 8).toString('ascii') === 'ftyp') return extMime === 'video/quicktime' ? 'video/quicktime' : 'video/mp4';
  if (buf.length >= 4 && buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return 'video/webm';
  if (buf.length >= 3 && (buf.subarray(0, 3).toString('ascii') === 'ID3' || (buf[0] === 0xff && (buf[1]! & 0xe0) === 0xe0))) return 'audio/mpeg';
  const headText = buf.subarray(0, 512).toString('utf8').trimStart();
  if (headText.startsWith('<svg') || (headText.startsWith('<?xml') && headText.includes('<svg'))) return 'image/svg+xml; charset=utf-8';
  return (fb && fb !== 'application/octet-stream' && fb !== 'binary/octet-stream') ? fb : extMime;
}

export function buildFallbackMktBannerSvg(asset?: Partial<MediaAsset>): Buffer {
  const safe = (s: string) => s.replace(/[<>&"']/g, '');
  const code = safe(asset?.code || 'MED'), title = safe((asset?.file_name || 'Tệp truyền thông nội bộ').slice(0, 56));
  const cat = safe(MKT_CATEGORY_VI[asset?.category || 'BANNER'] ?? 'Tài liệu truyền thông nội bộ');
  return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="720" height="360" viewBox="0 0 720 360"><rect width="720" height="360" fill="#0F172A"/><rect x="18" y="18" width="684" height="324" rx="4" fill="#1E293B" stroke="#334155" stroke-width="1.5"/><rect x="36" y="36" width="218" height="28" rx="3" fill="#2563EB"/><text x="145" y="55" text-anchor="middle" fill="#FFFFFF" font-family="Arial, sans-serif" font-size="12" font-weight="bold">KHO MEDIA NỘI BỘ ỤM BÒ MILK</text><text x="36" y="148" fill="#93C5FD" font-family="Arial, sans-serif" font-size="14" font-weight="bold">[${code}] · ${cat}</text><text x="36" y="188" fill="#F8FAFC" font-family="Arial, sans-serif" font-size="22" font-weight="bold">${title}</text><text x="36" y="232" fill="#94A3B8" font-family="Arial, sans-serif" font-size="13">Tài liệu truyền thông nội bộ được phân phối qua cổng bảo mật hệ thống</text></svg>`, 'utf8');
}

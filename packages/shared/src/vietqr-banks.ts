/** Danh sách 30 ngân hàng Việt Nam hỗ trợ mã BIN VietQR chuẩn Napas247. */

export interface VietQrBankInfo {
  bin: string; code: string; shortName: string; fullName: string;
}

export const VIETQR_BANKS: readonly VietQrBankInfo[] = [
  { bin: '970436', code: 'VCB', shortName: 'Vietcombank', fullName: 'Ngân hàng TMCP Ngoại thương Việt Nam (Vietcombank)' },
  { bin: '970415', code: 'ICB', shortName: 'VietinBank', fullName: 'Ngân hàng TMCP Công thương Việt Nam (VietinBank)' },
  { bin: '970418', code: 'BIDV', shortName: 'BIDV', fullName: 'Ngân hàng TMCP Đầu tư và Phát triển Việt Nam (BIDV)' },
  { bin: '970405', code: 'VBA', shortName: 'Agribank', fullName: 'Ngân hàng Nông nghiệp và Phát triển Nông thôn (Agribank)' },
  { bin: '970407', code: 'TCB', shortName: 'Techcombank', fullName: 'Ngân hàng TMCP Kỹ thương Việt Nam (Techcombank)' },
  { bin: '970422', code: 'MB', shortName: 'MB Bank', fullName: 'Ngân hàng TMCP Quân đội (MB Bank)' },
  { bin: '970416', code: 'ACB', shortName: 'ACB', fullName: 'Ngân hàng TMCP Á Châu (ACB)' },
  { bin: '970432', code: 'VPB', shortName: 'VPBank', fullName: 'Ngân hàng TMCP Việt Nam Thịnh Vượng (VPBank)' },
  { bin: '970423', code: 'TPB', shortName: 'TPBank', fullName: 'Ngân hàng TMCP Tiên Phong (TPBank)' },
  { bin: '970403', code: 'STB', shortName: 'Sacombank', fullName: 'Ngân hàng TMCP Sài Gòn Thương Tín (Sacombank)' },
  { bin: '970437', code: 'HDB', shortName: 'HDBank', fullName: 'Ngân hàng TMCP Phát triển TP.HCM (HDBank)' },
  { bin: '970441', code: 'VIB', shortName: 'VIB', fullName: 'Ngân hàng TMCP Quốc tế Việt Nam (VIB)' },
  { bin: '970443', code: 'SHB', shortName: 'SHB', fullName: 'Ngân hàng TMCP Sài Gòn - Hà Nội (SHB)' },
  { bin: '970431', code: 'EIB', shortName: 'Eximbank', fullName: 'Ngân hàng TMCP Xuất Nhập khẩu Việt Nam (Eximbank)' },
  { bin: '970426', code: 'MSB', shortName: 'MSB', fullName: 'Ngân hàng TMCP Hàng Hải Việt Nam (MSB)' },
  { bin: '970448', code: 'OCB', shortName: 'OCB', fullName: 'Ngân hàng TMCP Phương Đông (OCB)' },
  { bin: '970440', code: 'SEAB', shortName: 'SeABank', fullName: 'Ngân hàng TMCP Đông Nam Á (SeABank)' },
  { bin: '970449', code: 'LPB', shortName: 'LPBank', fullName: 'Ngân hàng TMCP Lộc Phát Việt Nam (LPBank)' },
  { bin: '970428', code: 'NAB', shortName: 'Nam A Bank', fullName: 'Ngân hàng TMCP Nam Á (Nam A Bank)' },
  { bin: '970425', code: 'ABB', shortName: 'ABBank', fullName: 'Ngân hàng TMCP An Bình (ABBank)' },
  { bin: '970409', code: 'BAB', shortName: 'Bac A Bank', fullName: 'Ngân hàng TMCP Bắc Á (Bac A Bank)' },
  { bin: '970433', code: 'VIETBANK', shortName: 'VietBank', fullName: 'Ngân hàng TMCP Việt Nam Thương Tín (VietBank)' },
  { bin: '970454', code: 'BVB', shortName: 'BVBank (Timo)', fullName: 'Ngân hàng TMCP Bản Việt (BVBank / Timo)' },
  { bin: '546034', code: 'CAKE', shortName: 'CAKE by VPBank', fullName: 'Ngân hàng số CAKE by VPBank' },
  { bin: '546035', code: 'UBANK', shortName: 'Ubank by VPBank', fullName: 'Ngân hàng số Ubank by VPBank' },
  { bin: '970424', code: 'SHBVN', shortName: 'Shinhan Bank', fullName: 'Ngân hàng TNHH MTV Shinhan Việt Nam' },
  { bin: '970457', code: 'WVN', shortName: 'Woori Bank', fullName: 'Ngân hàng TNHH MTV Woori Việt Nam' },
  { bin: '458761', code: 'HSBC', shortName: 'HSBC', fullName: 'Ngân hàng TNHH MTV HSBC Việt Nam' },
  { bin: '970410', code: 'SCVN', shortName: 'Standard Chartered', fullName: 'Ngân hàng Standard Chartered Việt Nam' },
  { bin: '970452', code: 'KLB', shortName: 'KienlongBank', fullName: 'Ngân hàng TMCP Kiên Long (KienlongBank)' },
] as const;

export function findVietQrBank(query: string): VietQrBankInfo | null {
  const q = String(query ?? '').trim().toUpperCase();
  if (!q) return null;
  for (const b of VIETQR_BANKS) {
    if (b.bin === q || b.code.toUpperCase() === q || b.shortName.toUpperCase() === q || (b.code === 'ICB' && q === 'CTG')) return b;
  }
  for (const b of VIETQR_BANKS) {
    const sn = b.shortName.toUpperCase(), code = b.code.toUpperCase();
    if (q.includes(b.bin) || (sn.length >= 4 && q.includes(sn))) return b;
    if (new RegExp(`\\b${code}\\b`).test(q) || (code === 'ICB' && /\bCTG\b/.test(q))) return b;
  }
  return null;
}

const VN_TZ = 'Asia/Ho_Chi_Minh';

function partsMap(date: Date, opts: Intl.DateTimeFormatOptions): Record<string, string> {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: VN_TZ, hour12: false, ...opts }).formatToParts(date);
  const out: Record<string, string> = {};
  for (const p of parts) if (p.type !== 'literal') out[p.type] = p.value;
  return out;
}

export function vnTodayYmd(date = new Date()): string {
  const p = partsMap(date, { year: 'numeric', month: '2-digit', day: '2-digit' });
  return `${p.year}-${p.month}-${p.day}`;
}

export function vnNowHm(date = new Date()): string {
  const p = partsMap(date, { hour: '2-digit', minute: '2-digit' });
  const hh = p.hour === '24' ? '00' : p.hour;
  return `${hh}:${p.minute}`;
}

export function vnNowDateTimeVi(date = new Date()): string {
  return date.toLocaleString('vi-VN', { timeZone: VN_TZ });
}

export function vnStampFile(date = new Date()): string {
  const p = partsMap(date, { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
  const hh = p.hour === '24' ? '00' : p.hour;
  return `${p.year}${p.month}${p.day}_${hh}${p.minute}`;
}

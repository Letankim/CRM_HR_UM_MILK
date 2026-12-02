import dayjs from 'dayjs';
import isoWeek from 'dayjs/plugin/isoWeek.js';
import utc from 'dayjs/plugin/utc.js';
import timezone from 'dayjs/plugin/timezone.js';
import { ulid } from 'ulid';

dayjs.extend(utc);
dayjs.extend(timezone);
dayjs.extend(isoWeek);

export const APP_TZ = 'Asia/Ho_Chi_Minh';

export function vnNow(input?: dayjs.ConfigType) {
  return (input ? dayjs(input) : dayjs()).tz(APP_TZ);
}

/** Thời điểm hiện tại theo giờ Việt Nam (+07:00), định dạng ISO 8601. */
export function nowIso(): string {
  return vnNow().format('YYYY-MM-DDTHH:mm:ssZ');
}

export function todayLocal(): string {
  return vnNow().format('YYYY-MM-DD');
}

export function vnDateOf(input?: dayjs.ConfigType): string {
  if (typeof input === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(input.trim())) return input.trim();
  return vnNow(input).format('YYYY-MM-DD');
}

export function vnHmOf(input?: dayjs.ConfigType): string {
  return vnNow(input).format('HH:mm');
}

export function vnMonthKey(input?: dayjs.ConfigType): string {
  return vnNow(input).format('YYYY-MM');
}

export function vnStartOfMonth(input?: dayjs.ConfigType): string {
  return vnNow(input).startOf('month').format('YYYY-MM-DD');
}

export function vnIsoWeekStamp(input?: dayjs.ConfigType): string {
  const d = typeof input === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(input.trim())
    ? dayjs.tz(input.trim(), 'YYYY-MM-DD', APP_TZ)
    : vnNow(input);
  return `${d.isoWeekYear()}-W${String(d.isoWeek()).padStart(2, '0')}`;
}

export function newId(): string {
  return ulid();
}

export { dayjs };

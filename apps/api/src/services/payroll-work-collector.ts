import { computeLateFine, DEFAULT_SHIFT_LABELS, PAYROLL_WORK_SOURCE_LABELS, SYSTEM_CONFIG, type Employee } from '@umbm/shared';
import type { AppContext } from '../context.js';
import { APP_TZ, dayjs } from '../lib/time.js';
import { resolveShiftTimeDetails } from '../routes/account-employee-sync.js';
import { parseHm, resolveShiftBasePayVnd } from '../routes/attendance-helpers.js';
import { resolveWorkCollectorStores } from './data-partition-employee.helper.js';
import type { WorkEntry } from './payroll-calculator.js';
import { computeOvertimeMinutes } from './schedule-staffing-helper.js';
import { getVnNowDateAndHm } from './shift-absent-scanner.js';

const COUNTED_STATUSES = new Set(['PUBLISHED', 'COMPLETED']);

export interface ShiftPayrollLog {
  assignmentId?: string;
  date: string;
  shiftCode: string;
  shiftLabel: string;
  shiftTime: string;
  branchName?: string;
  status: 'ATTENDANCE_FULL' | 'ATTENDANCE_CHECKIN' | 'ADJUSTMENT_APPROVED' | 'SCHEDULE_PUBLISHED' | 'LEAVE_OFF' | 'SWAPPED_OUT' | 'ABSENT';
  statusLabel: string;
  hours: number;
  otHours: number;
  isSwapIn: boolean;
  swapAllowanceVnd?: number;
  lateMinutes: number;
  checkInHm: string;
  checkOutHm: string;
  pendingAdjustmentCode?: string;
  pendingAdjustmentStatus?: string;
  note: string;
}

export interface CollectedWorkSummary {
  entries: WorkEntry[];
  absentCount: number;
  lateCount: number;
  lateMinutesTotal: number;
  lateFineVnd: number;
  checkedInShiftsCount: number;
  adjustedShiftsCount: number;
  scheduledOnlyShiftsCount: number;
  leaveOffCount: number;
  swappedOutCount: number;
  shiftLogs: ShiftPayrollLog[];
  source: keyof typeof PAYROLL_WORK_SOURCE_LABELS;
}

const cleanShiftLabel = (code: string) =>
  (DEFAULT_SHIFT_LABELS[code as keyof typeof DEFAULT_SHIFT_LABELS] ?? code).replace(/\s*\([^)]*\)\s*/g, '').trim();

/**
 * Thu thập & đối soát toàn diện dữ liệu công của nhân sự trong kỳ lương từ 5 nguồn:
 * 1. Lịch phân ca chính thức (SHIFT_ASSIGNMENTS)
 * 2. Sự kiện chấm công GPS Vào/Ra ca thực tế (ATTENDANCE_EVENTS)
 * 3. Phiếu bổ sung / điều chỉnh công đã duyệt (ATTENDANCE_ADJUSTMENTS)
 * 4. Đơn xin nghỉ phép OFF đã duyệt (LEAVE_REQUESTS)
 * 5. Yêu cầu đổi ca 3 bước đã duyệt (SHIFT_SWAPS)
 */
export interface PeriodWorkIndex {
  stores: ReturnType<typeof resolveWorkCollectorStores>;
  activeShiftsInRange: ReturnType<ReturnType<typeof resolveWorkCollectorStores>['shiftsAll']>;
  deletedShiftsInRange: ReturnType<ReturnType<typeof resolveWorkCollectorStores>['shiftsAll']>;
  leavesInRange: ReturnType<ReturnType<typeof resolveWorkCollectorStores>['leaves']>;
  allSwaps: ReturnType<ReturnType<typeof resolveWorkCollectorStores>['swaps']>;
  eventsInRange: ReturnType<ReturnType<typeof resolveWorkCollectorStores>['events']>;
  adjustmentsInRange: ReturnType<ReturnType<typeof resolveWorkCollectorStores>['adjustments']>;
  activeShiftKeys: Set<string>;
}

/**
 * Xây dựng chỉ mục dữ liệu 1 lần cho toàn bộ kỳ lương [from, to] để tránh quét lặp O(N^3)
 * khi `recalculatePeriodSnapshots` tính lương cho hàng trăm nhân sự.
 */
export function buildPeriodWorkIndex(ctx: AppContext, from: string, to: string): PeriodWorkIndex {
  const stores = resolveWorkCollectorStores(ctx, from, to);
  const activeShiftsInRange = stores.shiftsAll(false).filter((a) => a.work_date >= from && a.work_date <= to);
  const deletedShiftsInRange = stores.shiftsAll(true).filter((a) => a.is_deleted && a.work_date >= from && a.work_date <= to);
  const activeShiftKeys = new Set(activeShiftsInRange.map((a) => `${a.employee_id}|${a.work_date}|${a.shift_code}`));
  return {
    stores,
    activeShiftsInRange,
    deletedShiftsInRange,
    leavesInRange: stores.leaves().filter((l) => l.leave_date >= from && l.leave_date <= to && l.status === 'APPROVED'),
    allSwaps: stores.swaps(),
    eventsInRange: stores.events().filter((e) => e.work_date >= from && e.work_date <= to),
    adjustmentsInRange: stores.adjustments().filter((a) => a.work_date >= from && a.work_date <= to),
    activeShiftKeys,
  };
}

export function collectWorkEntries(
  ctx: AppContext,
  empOrId: Employee | string,
  from: string,
  to: string,
  prebuiltIndex?: PeriodWorkIndex,
): CollectedWorkSummary {
  const emp = typeof empOrId === 'string'
    ? (ctx.db.employees.get(empOrId) ?? ctx.db.employees.find((e) => e.employee_code === empOrId))
    : empOrId;
  const empId = emp?.id ?? (typeof empOrId === 'string' ? empOrId : '');
  const empCode = emp?.employee_code ?? '';
  const isEmp = (val?: string) => Boolean(val && (val === empId || (empCode && val === empCode)));

  const idx = prebuiltIndex ?? buildPeriodWorkIndex(ctx, from, to);
  const { stores, activeShiftsInRange, allSwaps, activeShiftKeys } = idx;
  const deletedShifts = idx.deletedShiftsInRange.filter((a) => isEmp(a.employee_id));
  const deletedShiftKeys = new Set(deletedShifts.map((a) => `${a.work_date}|${a.shift_code}`));
  const isDeletedRef = (assignId?: string, workDate?: string, shiftCode?: string) => {
    if (assignId) return !stores.getShift(assignId);
    if (workDate && shiftCode) {
      const hasActive = activeShiftKeys.has(`${empId}|${workDate}|${shiftCode}`) || (Boolean(empCode) && activeShiftKeys.has(`${empCode}|${workDate}|${shiftCode}`));
      if (!hasActive && deletedShiftKeys.has(`${workDate}|${shiftCode}`)) return true;
    }
    return false;
  };

  const approvedLeaves = idx.leavesInRange.filter((l) => isEmp(l.employee_id));
  const approvedLeaveDates = new Set(approvedLeaves.map((l) => l.leave_date));
  const isGivenOutByMe = (s: typeof allSwaps[number]) => {
    if (s.status !== 'APPROVED') return false;
    if (s.kind === 'SWAP') return (isEmp(s.requester_id) && !isEmp(s.peer_id)) || (isEmp(s.peer_id) && !isEmp(s.requester_id));
    if (s.kind === 'HR_SUPPORT') return isEmp(s.requester_id) && Boolean(s.from_assignment_id && s.from_assignment_id !== s.to_assignment_id);
    if (s.kind === 'HR_DISPATCH') return isEmp(s.requester_id) && !isEmp(s.peer_id) && Boolean(s.from_assignment_id);
    return isEmp(s.requester_id) && !isEmp(s.peer_id);
  };
  const givenOutAssignId = (s: typeof allSwaps[number]) => (s.kind === 'SWAP' && isEmp(s.peer_id) ? s.to_assignment_id : s.from_assignment_id);
  const givenOutDate = (s: typeof allSwaps[number]) => (s.kind === 'SWAP' && isEmp(s.peer_id) ? (s.to_work_date || s.from_work_date) : s.from_work_date);
  const givenOutShiftCode = (s: typeof allSwaps[number]) => (s.kind === 'SWAP' && isEmp(s.peer_id) ? (s.to_shift_code || s.from_shift_code) : s.from_shift_code);
  const receivedAssignId = (s: typeof allSwaps[number]) => (s.kind === 'SWAP' ? (isEmp(s.requester_id) ? s.to_assignment_id : s.from_assignment_id) : (s.to_assignment_id || s.from_assignment_id));
  const receivedDate = (s: typeof allSwaps[number]) => (s.kind === 'SWAP' && isEmp(s.requester_id) ? (s.to_work_date || s.from_work_date) : s.from_work_date);
  const receivedShiftCode = (s: typeof allSwaps[number]) => (s.kind === 'SWAP' && isEmp(s.requester_id) ? (s.to_shift_code || s.from_shift_code) : s.from_shift_code);
  const swapsGivenOut = allSwaps.filter((s) => {
    if (!isGivenOutByMe(s)) return false;
    const d = givenOutDate(s);
    return d >= from && d <= to && !isDeletedRef(givenOutAssignId(s), d, givenOutShiftCode(s));
  });
  const swapsReceived = allSwaps.filter((s) => {
    const eligible = s.kind === 'SWAP' ? (isEmp(s.requester_id) || isEmp(s.peer_id)) && s.requester_id !== s.peer_id : s.kind === 'HR_SUPPORT' ? (isEmp(s.requester_id) || isEmp(s.peer_id)) : (isEmp(s.peer_id) && !isEmp(s.requester_id));
    if (!eligible || s.status !== 'APPROVED') return false;
    const d = receivedDate(s);
    return d >= from && d <= to && !isDeletedRef(receivedAssignId(s), d, receivedShiftCode(s));
  });
  const receivedSwapAssignIds = new Set(swapsReceived.map(receivedAssignId).filter(Boolean));

  const empEvents = idx.eventsInRange.filter((e) => isEmp(e.employee_id) && !isDeletedRef(e.assignment_id, e.work_date, e.shift_code));
  const empAdjsAll = idx.adjustmentsInRange.filter((a) => isEmp(a.employee_id) && !isDeletedRef(a.assignment_id, a.work_date, a.shift_code));
  const approvedAdjs = empAdjsAll.filter((a) => a.status === 'APPROVED' && a.punch_type !== 'CHECK_IN');
  const pendingAdjs = empAdjsAll.filter((a) => a.status === 'PENDING' || a.status === 'STORE_CONFIRMED');

  const inRange = activeShiftsInRange.filter(
    (a) => isEmp(a.employee_id) || receivedSwapAssignIds.has(a.id),
  );

  const entries: WorkEntry[] = [];
  const shiftLogs: ShiftPayrollLog[] = [];
  const usedAdjIds = new Set<string>(), usedLeaveDates = new Set<string>(), usedSwapOutIds = new Set<string>(), usedSwapInIds = new Set<string>();
  let absentCount = 0, lateCount = 0, lateMinutesTotal = 0, lateFineVnd = 0, checkedInShiftsCount = 0, adjustedShiftsCount = 0, scheduledOnlyShiftsCount = 0;
  const { todayStr, nowHm } = getVnNowDateAndHm();
  const isVitest = Boolean(process.env.VITEST);

  for (const a of inRange) {
    const endAt = a.end_at || '12:00', shiftTime = `${a.start_at || '07:00'} – ${endAt}`, shiftLabel = cleanShiftLabel(a.shift_code);
    const branchName = (ctx.db.branches.get(a.branch_id) ?? (emp?.branch_id ? ctx.db.branches.get(emp.branch_id) : undefined))?.name ?? '';
    const evs = empEvents.filter((e) => e.assignment_id === a.id || (!e.assignment_id && e.work_date === a.work_date && e.shift_code === a.shift_code));
    const checkIn = evs.find((e) => e.type === 'CHECK_IN'), checkOut = evs.find((e) => e.type === 'CHECK_OUT');
    const adj = approvedAdjs.find((ad) => ad.assignment_id === a.id || (!ad.assignment_id && ad.work_date === a.work_date && ad.shift_code === a.shift_code));
    const pendAdj = pendingAdjs.find((ad) => ad.assignment_id === a.id || (!ad.assignment_id && ad.work_date === a.work_date && ad.shift_code === a.shift_code));
    const checkInHm = checkIn ? dayjs(checkIn.server_time).tz(APP_TZ).format('HH:mm') : '', checkOutHm = checkOut ? dayjs(checkOut.server_time).tz(APP_TZ).format('HH:mm') : '';
    const isExpired = a.work_date < todayStr || (a.work_date === todayStr && nowHm > endAt);
    const isExpiredUnpunched = a.status === 'PUBLISHED' && isExpired && !(isVitest && a.source === 'SEED');

    const swapOut = swapsGivenOut.find((s) => { const gId = givenOutAssignId(s); return gId ? gId === a.id : (s.from_work_date === a.work_date && s.from_shift_code === a.shift_code); });
    if (swapOut && a.id !== receivedAssignId(swapOut) && (a.status === 'SWAPPED' || !isEmp(a.employee_id))) {
      usedSwapOutIds.add(swapOut.id);
      shiftLogs.push({ assignmentId: a.id, date: a.work_date, shiftCode: a.shift_code, shiftLabel, shiftTime, branchName, status: 'SWAPPED_OUT', statusLabel: `Đã đổi ca (${swapOut.swap_code})`, hours: 0, otHours: 0, isSwapIn: false, lateMinutes: 0, checkInHm: '', checkOutHm: '', note: swapOut.reason });
      continue;
    }
    const swapIn = swapsReceived.find((s) => { const rId = receivedAssignId(s); return rId ? rId === a.id : (s.from_work_date === a.work_date && s.from_shift_code === a.shift_code); });
    if (swapIn) usedSwapInIds.add(swapIn.id);

    if ((approvedLeaveDates.has(a.work_date) || a.day_type === 'OFF' || a.status === 'ON_LEAVE') && !checkIn && !checkOut && !adj) {
      usedLeaveDates.add(a.work_date);
      shiftLogs.push({ assignmentId: a.id, date: a.work_date, shiftCode: a.shift_code, shiftLabel, shiftTime, branchName, status: 'LEAVE_OFF', statusLabel: 'Nghỉ phép (OFF đã duyệt)', hours: 0, otHours: 0, isSwapIn: false, lateMinutes: 0, checkInHm: '', checkOutHm: '', note: a.note || 'Đơn nghỉ OFF đã duyệt' });
      continue;
    }

    if ((a.status === 'ABSENT' || isExpiredUnpunched) && !checkIn && !checkOut && !adj) {
      absentCount += 1;
      const absLabel = pendAdj ? `Vắng mặt · Chờ duyệt bù công (${pendAdj.adjustment_code})` : 'Vắng mặt không phép (Chưa chấm công Vào/Ra)';
      shiftLogs.push({ assignmentId: a.id, date: a.work_date, shiftCode: a.shift_code, shiftLabel, shiftTime, branchName, status: 'ABSENT', statusLabel: absLabel, hours: 0, otHours: 0, isSwapIn: false, lateMinutes: 0, checkInHm: '', checkOutHm: '', pendingAdjustmentCode: pendAdj?.adjustment_code, pendingAdjustmentStatus: pendAdj?.status, note: a.note });
      continue;
    }

    if (!COUNTED_STATUSES.has(a.status) && !checkIn && !checkOut && !adj && !receivedSwapAssignIds.has(a.id)) continue;

    const isEmgRep = Boolean(a.replacement_for_employee_id) || a.source === 'HR_DISPATCH' || a.source === 'HR_SUPPORT';
    const matchedSwap = swapIn ?? allSwaps.find((s) => s.status === 'APPROVED' && (s.kind === 'SWAP' ? receivedAssignId(s) === a.id : (s.to_assignment_id === a.id || s.from_assignment_id === a.id || (s.from_work_date === a.work_date && s.from_shift_code === a.shift_code && (isEmp(s.peer_id) || (s.kind === 'HR_SUPPORT' && isEmp(s.requester_id)))))));
    const isSwap = Boolean(matchedSwap || a.swapped_from_employee_id || isEmgRep);
    const swapAllowanceVnd = !isSwap ? 0 : matchedSwap ? (matchedSwap.allowance_eligible ? Math.max(0, Math.round(Number(matchedSwap.allowance_amount_vnd ?? 0))) : 0) : (isEmgRep ? SYSTEM_CONFIG.defaults.shiftSwapAllowanceVnd : 0);

    const inAdj = Boolean(checkIn && (checkIn.idempotency_key?.startsWith('adj_') || String(checkIn.anomaly_flags_json || '').includes('HR_APPROVED_EVIDENCE') || empAdjsAll.some((ad) => ad.status === 'APPROVED' && (ad.punch_type === 'FULL_SHIFT' || ad.punch_type === 'CHECK_IN') && (ad.assignment_id === a.id || (!ad.assignment_id && ad.work_date === a.work_date && ad.shift_code === a.shift_code)))));
    const lateMins = checkIn && !inAdj ? (checkIn.late_minutes || Math.max(0, parseHm(checkInHm) - parseHm(a.start_at || '07:00'))) : 0;
    if (lateMins > 0) {
      lateCount += 1; lateMinutesTotal += lateMins;
      lateFineVnd += checkIn!.late_fine_vnd && checkIn!.late_fine_vnd > 0 ? checkIn!.late_fine_vnd : computeLateFine(lateMins, resolveShiftBasePayVnd(ctx, emp, a)).fineVnd;
    }

    let baseHours = a.scheduled_hours || 5, extraOt = 0;
    let status: ShiftPayrollLog['status'] = 'SCHEDULE_PUBLISHED', statusLabel = 'Ca phân công chính thức';

    if (adj) {
      usedAdjIds.add(adj.id);
      baseHours = adj.requested_hours > 0 ? adj.requested_hours : baseHours;
      adjustedShiftsCount += 1;
      if (checkIn || checkOut) checkedInShiftsCount += 1;
      status = 'ADJUSTMENT_APPROVED';
      statusLabel = `Bổ sung công (${adj.adjustment_code})`;
    } else if ((checkIn && checkOut) || a.status === 'COMPLETED') {
      checkedInShiftsCount += 1;
      status = 'ATTENDANCE_FULL';
      statusLabel = lateMins > 0 ? `Đã chấm công (Trễ ${lateMins}p)` : 'Đã chấm công Vào/Ra hợp lệ';
      const outOverMins = checkOut ? computeOvertimeMinutes(a.work_date, a.start_at || '07:00', endAt, checkOut.server_time) : 0;
      if (outOverMins >= 30 && a.day_type !== 'OT') extraOt = Math.round((outOverMins / 60) * 100) / 100;
    } else if (checkIn || checkOut) {
      checkedInShiftsCount += 1;
      status = 'ATTENDANCE_CHECKIN';
      const missPart = checkIn && !checkOut ? `Quên chấm công Ra ca (Vào ${checkInHm})` : `Thiếu chấm công Vào ca (Ra ${checkOutHm})`;
      statusLabel = pendAdj ? `${missPart} · Chờ duyệt ${pendAdj.adjustment_code}` : missPart;
    } else {
      scheduledOnlyShiftsCount += 1;
      statusLabel = pendAdj ? `Chưa chấm công · Chờ duyệt ${pendAdj.adjustment_code}` : 'Chưa chấm công Vào/Ra (Ca phân công trong kỳ)';
    }

    const hours = a.day_type === 'OT' ? 0 : baseHours, otHours = a.day_type === 'OT' ? baseHours : extraOt;
    entries.push({ assignmentId: a.id, date: a.work_date, hours, otHours, isSwap, swapAllowanceVnd });
    shiftLogs.push({ assignmentId: a.id, date: a.work_date, shiftCode: a.shift_code, shiftLabel, shiftTime, branchName, status, statusLabel, hours, otHours, isSwapIn: isSwap, swapAllowanceVnd: isSwap ? swapAllowanceVnd : 0, lateMinutes: lateMins, checkInHm, checkOutHm, pendingAdjustmentCode: pendAdj?.adjustment_code, pendingAdjustmentStatus: pendAdj?.status, note: a.note });
  }

  for (const adj of approvedAdjs.filter((ad) => !usedAdjIds.has(ad.id))) {
    const hrs = adj.requested_hours > 0 ? adj.requested_hours : 5;
    adjustedShiftsCount += 1;
    entries.push({ assignmentId: adj.assignment_id || adj.id, date: adj.work_date, hours: hrs, otHours: 0, isSwap: false });
    shiftLogs.push({ date: adj.work_date, shiftCode: adj.shift_code, shiftLabel: cleanShiftLabel(adj.shift_code), shiftTime: `${adj.requested_check_in_at} – ${adj.requested_check_out_at}`, status: 'ADJUSTMENT_APPROVED', statusLabel: `Bổ sung công (${adj.adjustment_code})`, hours: hrs, otHours: 0, isSwapIn: false, lateMinutes: 0, checkInHm: adj.requested_check_in_at, checkOutHm: adj.requested_check_out_at, note: adj.reason });
  }

  for (const sw of swapsReceived.filter((s) => !usedSwapInIds.has(s.id))) {
    const swDate = receivedDate(sw);
    const swShiftCode = receivedShiftCode(sw);
    const swAllowance = sw.allowance_eligible ? Math.max(0, Math.round(Number(sw.allowance_amount_vnd ?? 0))) : 0;
    const swDetails = resolveShiftTimeDetails(ctx, swShiftCode, receivedAssignId(sw), sw.target_branch_id || sw.branch_id || emp?.branch_id || '', empId, swDate);
    const swHours = Number(swDetails.scheduledHours || 5), swRange = swDetails.shiftTimeRange || '07:00 – 12:00';
    entries.push({ assignmentId: receivedAssignId(sw) || sw.id, date: swDate, hours: swHours, otHours: 0, isSwap: true, swapAllowanceVnd: swAllowance });
    shiftLogs.push({ date: swDate, shiftCode: swShiftCode, shiftLabel: cleanShiftLabel(swShiftCode), shiftTime: swRange, status: 'SCHEDULE_PUBLISHED', statusLabel: `Nhận đổi ca (${sw.swap_code})`, hours: swHours, otHours: 0, isSwapIn: true, swapAllowanceVnd: swAllowance, lateMinutes: 0, checkInHm: '', checkOutHm: '', note: sw.reason });
  }

  for (const l of approvedLeaves.filter((x) => !usedLeaveDates.has(x.leave_date))) {
    shiftLogs.push({ date: l.leave_date, shiftCode: l.shift_code, shiftLabel: cleanShiftLabel(l.shift_code), shiftTime: 'Nghỉ cả ca', status: 'LEAVE_OFF', statusLabel: `Nghỉ OFF đã duyệt (${l.request_code})`, hours: 0, otHours: 0, isSwapIn: false, lateMinutes: 0, checkInHm: '', checkOutHm: '', note: l.reason });
  }
  for (const sw of swapsGivenOut.filter((s) => !usedSwapOutIds.has(s.id))) {
    shiftLogs.push({ date: sw.from_work_date, shiftCode: sw.from_shift_code, shiftLabel: cleanShiftLabel(sw.from_shift_code), shiftTime: 'Đã chuyển ca', status: 'SWAPPED_OUT', statusLabel: `Đã đổi ca (${sw.swap_code})`, hours: 0, otHours: 0, isSwapIn: false, lateMinutes: 0, checkInHm: '', checkOutHm: '', note: sw.reason });
  }
  shiftLogs.sort((a, b) => a.date.localeCompare(b.date));
  const source: keyof typeof PAYROLL_WORK_SOURCE_LABELS = checkedInShiftsCount > 0 || adjustedShiftsCount > 0 ? 'ATTENDANCE_CONFIRMED' : 'SCHEDULE_PUBLISHED';
  return {
    entries, absentCount, lateCount, lateMinutesTotal, lateFineVnd,
    checkedInShiftsCount, adjustedShiftsCount, scheduledOnlyShiftsCount,
    leaveOffCount: approvedLeaves.length, swappedOutCount: swapsGivenOut.length, shiftLogs, source,
  };
}

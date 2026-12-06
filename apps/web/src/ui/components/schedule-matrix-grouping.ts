export const SHIFT_COLORS = ['#2563EB', '#0D9488', '#7C3AED', '#EA580C', '#D97706', '#0284C7'];
export const WEEKDAY_NAMES = ['Thứ 2', 'Thứ 3', 'Thứ 4', 'Thứ 5', 'Thứ 6', 'Thứ 7', 'Chủ Nhật'];

export interface MatrixOffRequest {
  id: string;
  employeeId: string;
  employeeCode: string;
  employeeName: string;
  leaveDate: string;
  shiftCode?: string;
  status: string;
  statusLabel: string;
  reason?: string;
}

export interface MatrixItemMeta {
  employeeId: string;
  employeeCode: string;
  employeeName: string;
  stage: string;
  stageLabel: string;
  branchId: string;
  branchCode: string;
  branchName: string;
  workDate: string;
  shiftCode: string;
  shiftLabel: string;
  startAt: string;
  endAt: string;
  hours: number;
  isOff: boolean;
}

export interface MatrixEmployeeRow<T> {
  employeeId: string;
  employeeCode: string;
  employeeName: string;
  stage: string;
  stageLabel: string;
  branchId: string;
  branchCode: string;
  branchName: string;
  shiftCount: number;
  totalHours: number;
  byDate: Map<string, T[]>;
}

export interface MatrixShiftGroup<T> {
  code: string;
  label: string;
  startTime: string;
  time: string;
  color: string;
  employees: MatrixEmployeeRow<T>[];
  byDate: Map<string, T[]>;
}

export interface ShiftEmployeeGroupingResult<T> {
  groups: MatrixShiftGroup<T>[];
  offByEmpDate: Map<string, MatrixOffRequest>;
  otherShiftByEmpDate: Map<string, { shiftCode: string; label: string }[]>;
  unmatchedOffEmployees: MatrixEmployeeRow<never>[];
}

const cleanName = (raw: unknown) => String(raw || 'Ca làm việc').replace(/\s*\([^)]*\)\s*/g, '').trim();
const sortEmpRows = <T,>(list: MatrixEmployeeRow<T>[]) =>
  list.sort((a, b) => a.employeeCode.localeCompare(b.employeeCode) || a.employeeName.localeCompare(b.employeeName, 'vi'));

export function buildShiftEmployeeGroups<T>(params: {
  dynamicShifts: { code: string; name: string; startTime: string; endTime: string }[];
  weekDates: string[];
  items: T[];
  extract: (item: T) => MatrixItemMeta;
  offRequests?: MatrixOffRequest[];
}): ShiftEmployeeGroupingResult<T> {
  const { dynamicShifts, weekDates, items, extract, offRequests = [] } = params;
  const weekDateSet = new Set(weekDates);
  const weekItems = items.map((item) => ({ item, meta: extract(item) })).filter(({ meta }) => weekDateSet.has(meta.workDate));

  const groups: MatrixShiftGroup<T>[] = dynamicShifts
    .filter((s) => s.code !== 'CA_HANH_CHINH' || weekItems.some(({ meta }) => meta.shiftCode === 'CA_HANH_CHINH'))
    .map((s, idx) => ({
      code: s.code,
      label: cleanName(s.name),
      startTime: s.startTime || '07:00',
      time: `${s.startTime} – ${s.endTime}`,
      color: SHIFT_COLORS[idx % SHIFT_COLORS.length]!,
      employees: [],
      byDate: new Map<string, T[]>(),
    }));

  const groupMap = new Map(groups.map((g) => [g.code, g]));
  for (const { meta } of weekItems) {
    if (!groupMap.has(meta.shiftCode)) {
      const added: MatrixShiftGroup<T> = {
        code: meta.shiftCode,
        label: cleanName(meta.shiftLabel || meta.shiftCode),
        startTime: meta.startAt || '07:00',
        time: `${meta.startAt || '07:00'} – ${meta.endAt || '12:00'}`,
        color: SHIFT_COLORS[groups.length % SHIFT_COLORS.length]!,
        employees: [],
        byDate: new Map<string, T[]>(),
      };
      groups.push(added);
      groupMap.set(added.code, added);
    }
  }

  const offByEmpDate = new Map<string, MatrixOffRequest>();
  const activeWeekOffs = offRequests.filter(
    (o) => weekDateSet.has(o.leaveDate) && o.status !== 'REJECTED' && o.status !== 'CANCELLED',
  );
  for (const o of activeWeekOffs) {
    if (o.employeeId) offByEmpDate.set(`${o.employeeId}::${o.leaveDate}`, o);
    if (o.employeeCode) offByEmpDate.set(`${o.employeeCode}::${o.leaveDate}`, o);
  }

  const otherShiftByEmpDate = new Map<string, { shiftCode: string; label: string }[]>();
  const empByShift = new Map<string, Map<string, MatrixEmployeeRow<T>>>();
  const seenEmpKeys = new Set<string>();

  for (const { item, meta } of weekItems) {
    const group = groupMap.get(meta.shiftCode);
    if (!group) continue;
    const dayBucket = group.byDate.get(meta.workDate) ?? [];
    dayBucket.push(item);
    group.byDate.set(meta.workDate, dayBucket);

    let shiftEmps = empByShift.get(group.code);
    if (!shiftEmps) {
      shiftEmps = new Map();
      empByShift.set(group.code, shiftEmps);
    }
    const empKey = meta.employeeId || meta.employeeCode;
    seenEmpKeys.add(meta.employeeId);
    seenEmpKeys.add(meta.employeeCode);

    let row = shiftEmps.get(empKey);
    if (!row) {
      row = {
        employeeId: meta.employeeId,
        employeeCode: meta.employeeCode,
        employeeName: meta.employeeName,
        stage: meta.stage,
        stageLabel: meta.stageLabel,
        branchId: meta.branchId,
        branchCode: meta.branchCode,
        branchName: meta.branchName,
        shiftCount: 0,
        totalHours: 0,
        byDate: new Map<string, T[]>(),
      };
      shiftEmps.set(empKey, row);
      group.employees.push(row);
    }
    const empDay = row.byDate.get(meta.workDate) ?? [];
    empDay.push(item);
    row.byDate.set(meta.workDate, empDay);
    if (!meta.isOff) {
      row.shiftCount += 1;
      row.totalHours = Math.round((row.totalHours + (Number(meta.hours) || 0)) * 10) / 10;
      const empDayKey = `${meta.employeeId}::${meta.workDate}`;
      const list = otherShiftByEmpDate.get(empDayKey) ?? [];
      if (!list.some((s) => s.shiftCode === meta.shiftCode)) list.push({ shiftCode: meta.shiftCode, label: group.label });
      otherShiftByEmpDate.set(empDayKey, list);
    }
  }
  for (const g of groups) sortEmpRows(g.employees);

  const offOnlyMap = new Map<string, MatrixEmployeeRow<never>>();
  for (const o of activeWeekOffs) {
    if (seenEmpKeys.has(o.employeeId) || seenEmpKeys.has(o.employeeCode)) continue;
    const key = o.employeeId || o.employeeCode;
    if (!offOnlyMap.has(key)) {
      offOnlyMap.set(key, {
        employeeId: o.employeeId,
        employeeCode: o.employeeCode,
        employeeName: o.employeeName,
        stage: '',
        stageLabel: '',
        branchId: '',
        branchCode: '',
        branchName: '',
        shiftCount: 0,
        totalHours: 0,
        byDate: new Map(),
      });
    }
  }
  return { groups, offByEmpDate, otherShiftByEmpDate, unmatchedOffEmployees: sortEmpRows(Array.from(offOnlyMap.values())) };
}

export function lookupOffRequest(
  offByEmpDate: Map<string, MatrixOffRequest>,
  employeeId: string,
  employeeCode: string,
  dateStr: string,
): MatrixOffRequest | undefined {
  return offByEmpDate.get(`${employeeId}::${dateStr}`) ?? offByEmpDate.get(`${employeeCode}::${dateStr}`);
}

export function otherShiftLabelsForDay(
  otherShiftByEmpDate: Map<string, { shiftCode: string; label: string }[]>,
  employeeId: string,
  dateStr: string,
  currentShiftCode: string,
): string[] {
  return (otherShiftByEmpDate.get(`${employeeId}::${dateStr}`) ?? [])
    .filter((s) => s.shiftCode !== currentShiftCode)
    .map((s) => s.label);
}

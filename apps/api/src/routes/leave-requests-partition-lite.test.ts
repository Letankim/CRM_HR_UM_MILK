import { describe, expect, it } from 'vitest';
import { rolloverToMonth, switchPartition } from '../services/data-partition.service.js';
import { buildTestApp } from '../test-utils/build-test-app.js';

describe('GET /api/admin/leave-requests — Cross-Partition Query & Lite Mode', () => {
  it('truy vấn đơn nghỉ OFF xuyên phân vùng tháng và hỗ trợ chế độ lite=1 nhanh cho Lưới Lịch Tuần', async () => {
    const t = await buildTestApp('l');
    try {
      const headers = await t.loginHeaders('hr');
      const emp = t.db.employees.all()[0]!;

      await rolloverToMonth(t.db, '2026_12', 'u-admin', false);
      await switchPartition(t.db, '', 'u-admin');
      expect(t.db.partitionMonth).toBe('');

      const createRes = await t.app.inject({
        method: 'POST',
        url: '/api/admin/leave-requests',
        headers,
        payload: {
          employee_id: emp.id,
          leave_date: '2026-12-09',
          kind: 'WEEKLY_OFF',
          reason: 'Xin nghỉ phép định kỳ tháng 12',
          status: 'APPROVED',
        },
      });
      expect(createRes.statusCode).toBe(201);

      const liteRes = await t.app.inject({
        method: 'GET',
        url: '/api/admin/leave-requests?page=1&per_page=200&lite=1&from_date=2026-12-07&to_date=2026-12-13',
        headers,
      });
      expect(liteRes.statusCode).toBe(200);
      const liteRows = liteRes.json().data as Array<Record<string, unknown>>;
      const matchedLite = liteRows.find((r) => r.leave_date === '2026-12-09' && r.employeeId === emp.id);
      expect(matchedLite).toBeDefined();
      expect(matchedLite!.employeeCode).toBe(emp.employee_code);
      expect(matchedLite!.status).toBe('APPROVED');
      expect(typeof matchedLite!.statusLabel).toBe('string');
      expect(matchedLite!.offConflict).toBeUndefined();

      const fullRes = await t.app.inject({
        method: 'GET',
        url: '/api/admin/leave-requests?page=1&per_page=200&from_date=2026-12-07&to_date=2026-12-13',
        headers,
      });
      expect(fullRes.statusCode).toBe(200);
      const fullRows = fullRes.json().data as Array<Record<string, unknown>>;
      const matchedFull = fullRows.find((r) => r.leave_date === '2026-12-09' && r.employeeId === emp.id);
      expect(matchedFull).toBeDefined();
      expect(matchedFull!.offConflict).toBeDefined();
      expect(typeof matchedFull!.staffing_after_leave).toBe('number');

      const outRangeRes = await t.app.inject({
        method: 'GET',
        url: '/api/admin/leave-requests?page=1&per_page=200&lite=1&from_date=2026-12-14&to_date=2026-12-20',
        headers,
      });
      expect(outRangeRes.statusCode).toBe(200);
      const outRows = outRangeRes.json().data as Array<Record<string, unknown>>;
      expect(outRows.some((r) => r.leave_date === '2026-12-09' && r.employeeId === emp.id)).toBe(false);
    } finally {
      await t.app.close();
    }
  });
});

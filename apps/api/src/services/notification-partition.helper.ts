import type { Database } from '../data/database.js';
import type { BaseRecord } from '../sheets/table-store.js';
import { readPartitionRegistry } from './data-partition-helpers.js';
import { getCachedPartitionStore, getPartitionStore, type MonthlyTableName } from './partition-write-router.js';

const SYNC_TABLES: MonthlyTableName[] = ['SHIFT_ASSIGNMENTS', 'LEAVE_REQUESTS', 'SHIFT_SWAPS', 'ATTENDANCE_ADJUSTMENTS'];

export async function warmNotificationPartitions(db: Database): Promise<void> {
  const recent = readPartitionRegistry(db).slice(-3).map((r) => r.monthKey).filter((m) => m !== db.partitionMonth);
  if (recent.length === 0) return;
  await Promise.all(
    recent.flatMap((mk) => SYNC_TABLES.map((tbl) => getPartitionStore(db, tbl, mk, 'system-sync').catch(() => undefined))),
  );
}

export function collectPartitionRecordsSync<T extends BaseRecord>(db: Database, tableName: MonthlyTableName): T[] {
  const active = db.monthlyStores().find((m) => m.base === tableName)?.store;
  const reg = readPartitionRegistry(db);
  const recentReg = reg.slice(-3).map((r) => r.monthKey);
  const months = Array.from(new Set([db.partitionMonth, ...recentReg, ...(reg.length === 0 ? [''] : [])]));
  const seen = new Map<string, T>();
  if (active) {
    for (const r of active.all() as unknown as T[]) if (!seen.has(r.id)) seen.set(r.id, r);
  }
  for (const mk of months) {
    const s = getCachedPartitionStore<T>(db, tableName, mk);
    if (!s) continue;
    for (const r of s.all()) if (!seen.has(r.id)) seen.set(r.id, r);
  }
  return Array.from(seen.values());
}

export function findPartitionRecordSync<T extends BaseRecord>(db: Database, tableName: MonthlyTableName, id: string): T | undefined {
  if (!id) return undefined;
  const active = db.monthlyStores().find((m) => m.base === tableName)?.store;
  const hit = active?.get(id) as unknown as T | undefined;
  if (hit) return hit;
  const months = Array.from(new Set([...readPartitionRegistry(db).map((r) => r.monthKey), '']));
  for (const mk of months) {
    const found = getCachedPartitionStore<T>(db, tableName, mk)?.get(id);
    if (found) return found;
  }
  return undefined;
}

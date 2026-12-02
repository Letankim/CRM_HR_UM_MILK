import type pg from 'pg';
import type { SheetsGateway } from '../sheets/gateway.js';
import { computeRowHash, extractRowVersion, normalizeCellsWidth } from './pg-schema.js';
import { buildRowUpsertQuery, resolvePgTableDescriptor } from './pg-table-registry.js';

export class RemoteGatewayError extends Error {
  constructor(cause: unknown) {
    super((cause as Error)?.message || String(cause));
    this.name = 'RemoteGatewayError';
    this.cause = cause;
  }
}

export interface TabParityResult {
  spreadsheetId: string;
  tab: string;
  pushedToSheets: number;
  pulledToPostgres: number;
  realignedRows: number;
}

export interface PostgresParityReport {
  checkedAt: string;
  tabsChecked: number;
  pushedToSheets: number;
  pulledToPostgres: number;
  realignedRows: number;
  details: TabParityResult[];
}

interface PgRowSnapshot {
  rowIndex: number;
  recordId: string;
  version: number;
  cells: string[];
  rowHash: string;
  syncedToRemote: boolean;
}

/**
 * Nạp toàn bộ dữ liệu của 1 tab từ Google Sheets vào bảng vật lý PostgreSQL tương ứng (`core_users`, `hr_employees`, ...).
 */
export async function hydrateTabFromRemoteToPostgres(
  pool: pg.Pool,
  remote: SheetsGateway,
  spreadsheetId: string,
  tab: string,
): Promise<string[][]> {
  const desc = resolvePgTableDescriptor(tab);
  let remoteRows: string[][];
  try {
    remoteRows = await remote.readTab(spreadsheetId, tab);
  } catch (err) {
    throw new RemoteGatewayError(err);
  }
  const rawHeaders = (remoteRows[0] ?? []).map((c) => String(c ?? ''));
  const hasValidHeader = rawHeaders[0] === 'id';
  const headers = hasValidHeader && rawHeaders.length >= desc.columns.length ? rawHeaders : [...desc.columns];
  const startIdx = hasValidHeader ? 1 : 0;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO umbm_sheet_tabs (spreadsheet_id, tab_name, headers_json, row_count, hydrated_at, last_reconciled_at, updated_at)
       VALUES ($1, $2, $3::jsonb, $4, NOW(), NOW(), NOW())
       ON CONFLICT (spreadsheet_id, tab_name) DO UPDATE
       SET headers_json = EXCLUDED.headers_json,
           row_count = EXCLUDED.row_count,
           hydrated_at = COALESCE(umbm_sheet_tabs.hydrated_at, NOW()),
           last_reconciled_at = NOW(),
           updated_at = NOW()`,
      [spreadsheetId, tab, JSON.stringify(headers), Math.max(1, remoteRows.length + (hasValidHeader ? 0 : 1))],
    );

    await client.query(
      `DELETE FROM public.${desc.pgTableName} WHERE _spreadsheet_id = $1 AND _tab_name = $2`,
      [spreadsheetId, tab],
    );

    for (let i = startIdx; i < remoteRows.length; i++) {
      const rawCells = (remoteRows[i] ?? []).map((c) => String(c ?? ''));
      if (rawCells.every((c) => c === '')) continue;
      const recordId = String(rawCells[0] ?? '').trim();
      if (!recordId || recordId === 'id') continue;
      const cells = normalizeCellsWidth(rawCells, desc.columns.length);
      const rowIndex = hasValidHeader ? i + 1 : i + 2;
      await client.query(buildRowUpsertQuery(desc, spreadsheetId, tab, rowIndex, cells, computeRowHash(cells), true));
    }

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
  return hasValidHeader ? remoteRows : [headers, ...remoteRows];
}

/**
 * Đối soát và đồng bộ 2 chiều giữa bảng vật lý PostgreSQL và Google Sheets cho 1 tab.
 */
export async function reconcileTabTwoWay(
  pool: pg.Pool,
  remote: SheetsGateway,
  spreadsheetId: string,
  tab: string,
): Promise<TabParityResult> {
  const desc = resolvePgTableDescriptor(tab);
  const seqSnap = await pool.query<{ max_seq: string | null }>(
    `SELECT COALESCE(MAX(seq_id), 0)::text AS max_seq FROM umbm_sheet_outbox WHERE spreadsheet_id = $1 AND tab_name = $2 AND status = 'PENDING'`,
    [spreadsheetId, tab],
  );
  const maxPendingSeq = Number(seqSnap.rows[0]?.max_seq ?? 0);
  const tabMeta = await pool.query<{ headers_json: string[]; hydrated_at: string | null }>(
    `SELECT headers_json, hydrated_at FROM umbm_sheet_tabs WHERE spreadsheet_id = $1 AND tab_name = $2`,
    [spreadsheetId, tab],
  );
  if (tabMeta.rowCount === 0 || !tabMeta.rows[0]?.hydrated_at || tabMeta.rows[0]?.headers_json?.[0] !== 'id') {
    await hydrateTabFromRemoteToPostgres(pool, remote, spreadsheetId, tab);
    return { spreadsheetId, tab, pushedToSheets: 0, pulledToPostgres: 0, realignedRows: 0 };
  }

  let remoteRows = await remote.readTab(spreadsheetId, tab);
  const headers = [...desc.columns];
  if (remoteRows.length === 0 || remoteRows[0]?.[0] !== 'id') {
    await remote.ensureTab(spreadsheetId, tab, headers);
    remoteRows = await remote.readTab(spreadsheetId, tab);
  }

  const pgRes = await pool.query<unknown[]>({
    text: `SELECT ${desc.selectColumnsSql}, _row_index, _synced_to_remote FROM public.${desc.pgTableName} WHERE _spreadsheet_id = $1 AND _tab_name = $2 ORDER BY _row_index ASC`,
    values: [spreadsheetId, tab],
    rowMode: 'array',
  });
  const colLen = desc.columns.length;
  const pgById = new Map<string, PgRowSnapshot>();
  for (const raw of pgRes.rows) {
    const cells = raw.slice(0, colLen).map((c) => String(c ?? ''));
    const recordId = String(cells[0] ?? '').trim();
    if (!recordId || recordId === 'id') continue;
    pgById.set(recordId, {
      rowIndex: Number(raw[colLen]),
      recordId,
      version: extractRowVersion(desc.columns, cells),
      cells,
      rowHash: computeRowHash(cells),
      syncedToRemote: Boolean(raw[colLen + 1]),
    });
  }

  const sheetById = new Map<string, { rowIndex: number; cells: string[]; version: number; hash: string }>();
  for (let i = 1; i < remoteRows.length; i++) {
    const rawCells = (remoteRows[i] ?? []).map((c) => String(c ?? ''));
    if (rawCells.every((c) => c === '')) continue;
    const id = String(rawCells[0] ?? '').trim();
    if (!id || id === 'id') continue;
    const cells = normalizeCellsWidth(rawCells, colLen);
    sheetById.set(id, {
      rowIndex: i + 1,
      cells,
      version: extractRowVersion(desc.columns, cells),
      hash: computeRowHash(cells),
    });
  }

  const toAppendOnSheet: string[][] = [];
  const toUpdateOnSheet: { row: number; values: string[] }[] = [];
  let pushedToSheets = 0;
  let pulledToPostgres = 0;
  let realignedRows = 0;

  for (const [id, pgRow] of pgById.entries()) {
    const sh = sheetById.get(id);
    if (!sh) {
      toAppendOnSheet.push(pgRow.cells);
      pushedToSheets++;
      continue;
    }
    if (pgRow.rowHash !== sh.hash) {
      const pgWins = pgRow.version > sh.version || (pgRow.version === sh.version && !pgRow.syncedToRemote);
      if (pgWins) {
        toUpdateOnSheet.push({ row: sh.rowIndex, values: pgRow.cells });
        pushedToSheets++;
      } else {
        pulledToPostgres++;
      }
    } else if (pgRow.rowIndex !== sh.rowIndex) {
      realignedRows++;
    }
  }

  for (const [id] of sheetById.entries()) {
    if (!pgById.has(id)) pulledToPostgres++;
  }

  if (toUpdateOnSheet.length > 0) await remote.batchUpdateRows(spreadsheetId, tab, toUpdateOnSheet);
  if (toAppendOnSheet.length > 0) await remote.appendRows(spreadsheetId, tab, toAppendOnSheet);

  if (pushedToSheets > 0 || pulledToPostgres > 0 || realignedRows > 0) {
    await hydrateTabFromRemoteToPostgres(pool, remote, spreadsheetId, tab);
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`UPDATE umbm_sheet_tabs SET last_reconciled_at = NOW() WHERE spreadsheet_id = $1 AND tab_name = $2`, [spreadsheetId, tab]);
    if (maxPendingSeq > 0) {
      await client.query(
        `DELETE FROM umbm_sheet_outbox WHERE spreadsheet_id = $1 AND tab_name = $2 AND status = 'PENDING' AND seq_id <= $3`,
        [spreadsheetId, tab, maxPendingSeq],
      );
    }
    await client.query('COMMIT');
  } catch (e) { await client.query('ROLLBACK').catch(() => undefined); throw e; } finally { client.release(); }

  return { spreadsheetId, tab, pushedToSheets, pulledToPostgres, realignedRows };
}

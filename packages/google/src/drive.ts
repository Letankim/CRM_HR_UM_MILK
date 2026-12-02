import type { drive_v3 } from 'googleapis';
import { Readable } from 'node:stream';
import { withRetry } from './retry.js';

const FOLDER_MIME = 'application/vnd.google-apps.folder';

interface DriveFolderCacheState {
  resolved: Map<string, string>;
  inflight: Map<string, Promise<string>>;
}

const folderCacheByClient = new WeakMap<drive_v3.Drive, DriveFolderCacheState>();
const MAX_FOLDER_CACHE = 1000;

function setFolderCache(cache: DriveFolderCacheState, key: string, value: string): void {
  cache.resolved.delete(key);
  if (cache.resolved.size >= MAX_FOLDER_CACHE) {
    const oldest = cache.resolved.keys().next().value;
    if (oldest) cache.resolved.delete(oldest);
  }
  cache.resolved.set(key, value);
}

function getFolderCache(drive: drive_v3.Drive): DriveFolderCacheState {
  let state = folderCacheByClient.get(drive);
  if (!state) {
    state = { resolved: new Map(), inflight: new Map() };
    folderCacheByClient.set(drive, state);
  }
  return state;
}

/** Xóa bộ nhớ đệm ID thư mục Drive (dùng khi phát hiện thư mục bị xóa thủ công trên Google Drive). */
export function clearDriveFolderCache(drive: drive_v3.Drive): void {
  const state = folderCacheByClient.get(drive);
  if (state) {
    state.resolved.clear();
    state.inflight.clear();
  }
}

function escapeQuery(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

/** Tìm thư mục con theo tên; tạo mới nếu chưa có. Có cache theo từng cấp (parentId, name) & gộp truy vấn đồng thời (single-flight). */
export async function ensureFolder(drive: drive_v3.Drive, name: string, parentId?: string): Promise<string> {
  const cache = getFolderCache(drive);
  const cacheKey = `${parentId ?? 'ROOT'}::${name}`;
  const hit = cache.resolved.get(cacheKey);
  if (hit) return hit;
  const pending = cache.inflight.get(cacheKey);
  if (pending) return pending;

  const task = (async () => {
    const parentClause = parentId ? ` and '${escapeQuery(parentId)}' in parents` : '';
    const q = `mimeType='${FOLDER_MIME}' and name='${escapeQuery(name)}' and trashed=false${parentClause}`;
    const found = await withRetry(() => drive.files.list({ q, fields: 'files(id,name)', pageSize: 1 }));
    const existing = found.data.files?.[0]?.id;
    if (existing) {
      setFolderCache(cache, cacheKey, existing);
      return existing;
    }

    const created = await withRetry(() =>
      drive.files.create({
        requestBody: { name, mimeType: FOLDER_MIME, parents: parentId ? [parentId] : undefined },
        fields: 'id',
      }),
    );
    if (!created.data.id) throw new Error(`Không tạo được thư mục ${name}`);
    setFolderCache(cache, cacheKey, created.data.id);
    return created.data.id;
  })().finally(() => {
    cache.inflight.delete(cacheKey);
  });

  cache.inflight.set(cacheKey, task);
  return task;
}

/** Đảm bảo một đường dẫn thư mục lồng nhau, ví dụ ['90_BACKUPS','daily','2026-10-23']. */
export async function ensureFolderPath(drive: drive_v3.Drive, rootId: string, segments: string[]): Promise<string> {
  let current = rootId;
  for (const seg of segments) current = await ensureFolder(drive, seg, current);
  return current;
}

export async function uploadFile(
  drive: drive_v3.Drive,
  params: { name: string; mimeType: string; parentId: string; data: Buffer },
): Promise<{ id: string; size: number }> {
  const res = await withRetry(() =>
    drive.files.create({
      requestBody: { name: params.name, parents: [params.parentId] },
      media: { mimeType: params.mimeType, body: Readable.from(params.data) },
      fields: 'id,size',
    }),
  );
  if (!res.data.id) throw new Error(`Upload thất bại: ${params.name}`);
  return { id: res.data.id, size: Number(res.data.size ?? params.data.length) };
}

export async function copyFile(
  drive: drive_v3.Drive,
  fileId: string,
  params: { name: string; parentId: string },
): Promise<string> {
  const res = await withRetry(() =>
    drive.files.copy({ fileId, requestBody: { name: params.name, parents: [params.parentId] }, fields: 'id' }),
  );
  if (!res.data.id) throw new Error(`Copy thất bại: ${fileId}`);
  return res.data.id;
}

/** Xuất Google Sheets ra .xlsx (Buffer). */
export async function exportSpreadsheetXlsx(drive: drive_v3.Drive, fileId: string): Promise<Buffer> {
  const res = await withRetry(() =>
    drive.files.export(
      { fileId, mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
      { responseType: 'arraybuffer' },
    ),
  );
  return Buffer.from(res.data as ArrayBuffer);
}

export async function downloadFile(drive: drive_v3.Drive, fileId: string): Promise<Buffer> {
  const res = await withRetry(() =>
    drive.files.get({ fileId, alt: 'media', supportsAllDrives: true }, { responseType: 'arraybuffer' }),
  );
  return Buffer.from(res.data as ArrayBuffer);
}

export async function getFileMeta(
  drive: drive_v3.Drive,
  fileId: string,
): Promise<{ id: string; name: string; mimeType: string; sizeBytes: number } | null> {
  const res = await withRetry(() =>
    drive.files.get({ fileId, fields: 'id,name,mimeType,size', supportsAllDrives: true }),
  );
  if (!res.data.id) return null;
  return {
    id: res.data.id,
    name: res.data.name ?? '',
    mimeType: res.data.mimeType ?? '',
    sizeBytes: Number(res.data.size ?? 0),
  };
}

export async function listChildFolders(drive: drive_v3.Drive, parentId: string): Promise<{ id: string; name: string }[]> {
  const out: { id: string; name: string }[] = [];
  let pageToken: string | undefined;
  do {
    const res = await withRetry(() =>
      drive.files.list({
        q: `mimeType='${FOLDER_MIME}' and '${escapeQuery(parentId)}' in parents and trashed=false`,
        fields: 'nextPageToken, files(id,name)',
        pageSize: 200,
        pageToken,
      }),
    );
    for (const f of res.data.files ?? []) if (f.id && f.name) out.push({ id: f.id, name: f.name });
    pageToken = res.data.nextPageToken ?? undefined;
  } while (pageToken);
  return out;
}

export async function listFolderFiles(
  drive: drive_v3.Drive,
  parentId: string,
): Promise<{ id: string; name: string; mimeType: string; sizeBytes: number; createdTime: string }[]> {
  const files: NonNullable<drive_v3.Schema$FileList['files']> = [];
  let pageToken: string | undefined;
  do {
    const res = await withRetry(() =>
      drive.files.list({
        q: `mimeType!='${FOLDER_MIME}' and '${escapeQuery(parentId)}' in parents and trashed=false`,
        orderBy: 'createdTime desc',
        fields: 'nextPageToken, files(id,name,mimeType,size,createdTime)',
        pageSize: 200,
        pageToken,
      }),
    );
    if (res.data.files?.length) files.push(...res.data.files);
    pageToken = files.length < 2000 ? (res.data.nextPageToken ?? undefined) : undefined;
  } while (pageToken);
  return files
    .filter((f): f is { id: string; name?: string | null; mimeType?: string | null; size?: string | null; createdTime?: string | null } => Boolean(f.id))
    .map((f) => ({ id: f.id, name: f.name ?? '', mimeType: f.mimeType ?? 'application/octet-stream', sizeBytes: Number(f.size ?? 0), createdTime: f.createdTime ?? '' }));
}

export async function findExistingFolderPath(drive: drive_v3.Drive, rootId: string, segments: string[]): Promise<string | null> {
  const cache = getFolderCache(drive);
  let current = rootId;
  for (const seg of segments) {
    const cacheKey = `${current}::${seg}`;
    const hit = cache.resolved.get(cacheKey);
    if (hit) { current = hit; continue; }
    const q = `mimeType='${FOLDER_MIME}' and name='${escapeQuery(seg)}' and '${escapeQuery(current)}' in parents and trashed=false`;
    const found = await withRetry(() => drive.files.list({ q, fields: 'files(id,name)', pageSize: 1 }));
    const existing = found.data.files?.[0]?.id;
    if (!existing) return null;
    setFolderCache(cache, cacheKey, existing);
    current = existing;
  }
  return current;
}

/** Đưa vào thùng rác (khôi phục được trong 30 ngày) thay vì xóa vĩnh viễn. */
export async function trashFile(drive: drive_v3.Drive, fileId: string): Promise<void> {
  await withRetry(() => drive.files.update({ fileId, requestBody: { trashed: true } }));
}

export async function getStorageQuota(drive: drive_v3.Drive): Promise<{ usage: number; limit: number | null }> {
  const res = await withRetry(() => drive.about.get({ fields: 'storageQuota(usage,limit)' }));
  const q = res.data.storageQuota;
  return { usage: Number(q?.usage ?? 0), limit: q?.limit ? Number(q.limit) : null };
}

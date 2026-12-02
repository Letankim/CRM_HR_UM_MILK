import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AppContext } from '../context.js';
import { readBoundedResponseBuffer, safeFetchExternal } from '../lib/safe-fetch.js';
import { vnMonthKey } from '../lib/time.js';
import { tolerantWrite } from './background-write.js';

const ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/i, SAFE_KEY_RE = /^[a-zA-Z0-9_-]{6,64}$/, MAX_MEDIA_RAM_CACHE = 40;
export interface CachedMktMediaMeta { fileName: string; mimeType: string; sizeBytes: number; }
const mktMediaRamCache = new Map<string, Buffer>(), mktMediaMetaRamCache = new Map<string, CachedMktMediaMeta>();
const mktLocalToDriveAlias = new Map<string, string>(), mktDriveQueue: Array<() => Promise<void>> = [], probedMediaKeys = new Map<string, number>();
let mktDriveInFlight = 0;
export function registerProbedMediaKey(key: string): void {
  const clean = key.trim(); if (!clean) return;
  probedMediaKeys.delete(clean);
  if (probedMediaKeys.size >= 200) { const first = probedMediaKeys.keys().next().value; if (first) probedMediaKeys.delete(first); }
  probedMediaKeys.set(clean, Date.now());
}
function enqueueMktDrive(job: () => Promise<void>): void {
  mktDriveQueue.push(job);
  const pump = () => {
    while (mktDriveInFlight < 2 && mktDriveQueue.length > 0) {
      const next = mktDriveQueue.shift()!; mktDriveInFlight++;
      void next().catch(() => undefined).finally(() => { mktDriveInFlight--; pump(); });
    }
  };
  pump();
}
import { buildFallbackMktBannerSvg, detectBufferMimeType, guessMimeByExtension, resolveUploadExtension } from './mkt-media-mime.js';

export { detectBufferMimeType, guessMimeByExtension, resolveUploadExtension } from './mkt-media-mime.js';

function getLocalMktMediaDir(ctx: AppContext): string {
  const dir = join(ctx.env.LOCAL_STORAGE_DIR || './storage', 'mkt-media');
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  return dir;
}

export function toMktCacheKey(raw: string): string {
  const t = String(raw || '').trim();
  return !t ? '' : (SAFE_KEY_RE.test(t) ? t : `h_${createHash('sha256').update(t).digest('hex').slice(0, 28)}`);
}

function putMediaRamCache(key: string, buf: Buffer): void {
  if (!key) return;
  mktMediaRamCache.delete(key);
  if (mktMediaRamCache.size >= MAX_MEDIA_RAM_CACHE) { const oldest = mktMediaRamCache.keys().next().value; if (oldest) mktMediaRamCache.delete(oldest); }
  mktMediaRamCache.set(key, buf);
}

export function saveMediaMetaCache(ctx: AppContext, key: string, meta: CachedMktMediaMeta): void {
  if (!key || (!meta.fileName && meta.sizeBytes <= 0)) return;
  mktMediaMetaRamCache.set(key, meta);
  try { writeFileSync(join(getLocalMktMediaDir(ctx), `${key}.meta.json`), JSON.stringify(meta), 'utf8'); } catch { /* ignore ephemeral disk */ }
}

export function readMediaMetaCache(ctx: AppContext, key: string): CachedMktMediaMeta | null {
  if (!key) return null;
  const ramHit = mktMediaMetaRamCache.get(key);
  if (ramHit) return ramHit;
  for (const dir of [getLocalMktMediaDir(ctx), join(process.cwd(), 'apps', 'api', 'storage', 'mkt-media')]) {
    try {
      const metaPath = join(dir, `${key}.meta.json`);
      if (existsSync(metaPath)) { const p = JSON.parse(readFileSync(metaPath, 'utf8')) as CachedMktMediaMeta; if (p && typeof p === 'object') { mktMediaMetaRamCache.set(key, p); return p; } }
    } catch { /* ignore */ }
  }
  return null;
}

export function saveMediaCache(ctx: AppContext, key: string, buf: Buffer, meta?: Partial<CachedMktMediaMeta>): void {
  if (!key || buf.length === 0) return;
  putMediaRamCache(key, buf);
  try { writeFileSync(join(getLocalMktMediaDir(ctx), `${key}.bin`), buf); } catch { /* ignore ephemeral disk */ }
  if (meta?.fileName || meta?.mimeType) saveMediaMetaCache(ctx, key, { fileName: meta.fileName || '', mimeType: meta.mimeType || 'application/octet-stream', sizeBytes: meta.sizeBytes || buf.length });
}

export function readMediaCache(ctx: AppContext, key: string): Buffer | null {
  if (!key) return null;
  const ramHit = mktMediaRamCache.get(key);
  if (ramHit) { putMediaRamCache(key, ramHit); return ramHit; }
  for (const dir of [getLocalMktMediaDir(ctx), join(process.cwd(), 'apps', 'api', 'storage', 'mkt-media')]) {
    try {
      const diskPath = join(dir, `${key}.bin`);
      if (existsSync(diskPath)) { const buf = readFileSync(diskPath); if (buf.length > 0) { putMediaRamCache(key, buf); return buf; } }
    } catch { /* fallback drive */ }
  }
  return null;
}

export function extractGoogleDriveFileId(rawInput: string): string | null {
  const raw = String(rawInput || '').trim();
  if (!raw || raw.startsWith('drive://') || raw.startsWith('data:') || raw.startsWith('local_') || raw.startsWith('h_') || raw.startsWith('/')) return null;
  const pathMatch = raw.match(/(?:drive|docs)\.google\.com\/(?:file|document|presentation|spreadsheets)\/d\/([a-zA-Z0-9_-]{8,})/i);
  if (pathMatch?.[1]) return pathMatch[1];
  const queryMatch = raw.match(/(?:drive\.google\.com\/(?:open|uc|thumbnail)|drive\.usercontent\.google\.com\/download)\?([^#]+)/i);
  const qId = queryMatch?.[1] ? new URLSearchParams(queryMatch[1]).get('id')?.trim() : '';
  if (qId && qId.length >= 8) return qId;
  const lhMatch = raw.match(/googleusercontent\.com\/d\/([a-zA-Z0-9_-]{8,})/i);
  if (lhMatch?.[1]) return lhMatch[1];
  return (!/^https?:\/\//i.test(raw) && /^[a-zA-Z0-9_-]{8,80}$/.test(raw)) ? raw : null;
}

export async function persistMktMediaUpload(
  ctx: AppContext,
  params: { base64: string; fileName: string; mimeType?: string; asyncDrive?: boolean },
): Promise<{ fileId: string; mimeType: string; sizeBytes: number; syncDrive?: (onDriveFileId: (driveId: string) => Promise<unknown>) => void }> {
  const match = params.base64.match(/^data:([a-zA-Z0-9.+/-]+);base64,([\s\S]+)$/);
  const declaredMime = match?.[1] || params.mimeType || 'application/octet-stream';
  const buffer = Buffer.from((match?.[2] ?? params.base64).trim(), 'base64');
  const actualMime = detectBufferMimeType(buffer, declaredMime, params.fileName).split(';')[0]!.trim();
  const sha = createHash('sha256').update(buffer).digest('hex').slice(0, 12), ext = resolveUploadExtension(actualMime, params.fileName);
  const baseSlug = (params.fileName || 'mkt-media').replace(/\.[a-zA-Z0-9]{2,5}$/, '').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48) || 'mkt_media';
  const localId = `local_mkt_${Date.now()}_${sha}`, meta = { fileName: params.fileName, mimeType: actualMime, sizeBytes: buffer.length };
  saveMediaCache(ctx, toMktCacheKey(localId), buffer, meta);
  const uploadArgs = { fileName: `${baseSlug}_${Date.now()}.${ext}`, mimeType: actualMime, data: buffer, monthFolder: vnMonthKey() };
  if (params.asyncDrive && !process.env.VITEST && ctx.google.mode === 'google' && ctx.google.uploadMktMedia && buffer.length > 0) {
    return {
      fileId: localId, mimeType: actualMime, sizeBytes: buffer.length,
      syncDrive: (onDriveFileId) => enqueueMktDrive(async () => {
        const up = await ctx.google.uploadMktMedia!(uploadArgs);
        if (up.fileId) { mktLocalToDriveAlias.set(localId, up.fileId); saveMediaCache(ctx, toMktCacheKey(up.fileId), buffer, meta); await tolerantWrite(() => onDriveFileId(up.fileId)); }
      }),
    };
  }
  let fileId = localId;
  if (ctx.google.uploadMktMedia && buffer.length > 0) {
    try { const up = await ctx.google.uploadMktMedia(uploadArgs); if (up.fileId) { fileId = up.fileId; saveMediaCache(ctx, toMktCacheKey(fileId), buffer, meta); } } catch { /* fallback local disk cache */ }
  }
  return { fileId, mimeType: actualMime, sizeBytes: buffer.length };
}

export async function loadMktMediaFile(ctx: AppContext, idOrFileId: string): Promise<{ buffer: Buffer; mimeType: string; fileName: string } | null> {
  const cleanReq = idOrFileId.trim();
  if (!cleanReq || /^(?:data:|https?:|drive:\/\/)/i.test(cleanReq)) return null;
  const activeAssets = ctx.db.mediaAssets.all();
  const asset = ctx.db.mediaAssets.get(cleanReq) ?? activeAssets.find((m) => m.id === cleanReq || m.code === cleanReq || m.drive_file_id === cleanReq || mktLocalToDriveAlias.get(m.drive_file_id) === cleanReq);
  const inAnnouncement = !asset && ctx.db.announcements.all().some((a) => {
    try { const ids = JSON.parse(a.media_ids || '[]'); return Array.isArray(ids) && ids.includes(cleanReq); } catch { return false; }
  });
  const probedTs = probedMediaKeys.get(cleanReq);
  const isProbed = Boolean(probedTs && Date.now() - probedTs < 30 * 60_000);
  if (!asset && !inAnnouncement && !isProbed) return null;
  if (!asset && ULID_RE.test(cleanReq) && !inAnnouncement) return null;

  const rawSource0 = String(asset ? asset.drive_file_id : cleanReq).trim(), rawSource = mktLocalToDriveAlias.get(rawSource0) ?? rawSource0;
  const driveId = extractGoogleDriveFileId(rawSource), cacheKey = toMktCacheKey(driveId ?? rawSource);
  const cachedMeta = cacheKey ? readMediaMetaCache(ctx, cacheKey) : null, fileName = asset?.file_name || cachedMeta?.fileName || 'mkt-media-file';
  const fallbackMime = asset?.mime_type || cachedMeta?.mimeType || guessMimeByExtension(fileName);
  const isImage = fallbackMime.toLowerCase().startsWith('image/') || rawSource.startsWith('data:image/');

  if (rawSource.startsWith('data:')) {
    const match = rawSource.match(/^data:([a-zA-Z0-9.+/-]+);base64,([\s\S]+)$/), buf = Buffer.from((match?.[2] ?? '').trim(), 'base64');
    if (buf.length > 0) return { buffer: buf, mimeType: detectBufferMimeType(buf, match?.[1] || fallbackMime, fileName), fileName };
  }
  if (rawSource && !rawSource.startsWith('drive://')) {
    const cached = readMediaCache(ctx, cacheKey);
    if (cached) return { buffer: cached, mimeType: detectBufferMimeType(cached, fallbackMime, fileName), fileName };
  }
  if (driveId && ctx.google.downloadDriveFile) {
    const buf = await ctx.google.downloadDriveFile(driveId);
    if (buf && buf.length > 0) { if (buf.length <= 20 * 1024 * 1024) saveMediaCache(ctx, cacheKey, buf); return { buffer: buf, mimeType: detectBufferMimeType(buf, fallbackMime, fileName), fileName }; }
  }
  const fetchTarget = driveId ? `https://drive.usercontent.google.com/download?id=${encodeURIComponent(driveId)}&export=download&confirm=t` : (/^https?:\/\//i.test(rawSource) ? rawSource : '');
  if (fetchTarget) {
    try {
      const res = await safeFetchExternal(fetchTarget, { timeoutMs: 15_000 }), ct = res.headers.get('content-type') || '';
      if (res.ok && !ct.includes('text/html')) {
        const buf = await readBoundedResponseBuffer(res);
        if (buf.length > 0) { saveMediaCache(ctx, cacheKey, buf); return { buffer: buf, mimeType: detectBufferMimeType(buf, ct.split(';')[0] || fallbackMime, fileName), fileName }; }
      }
    } catch { /* fallback below */ }
  }
  return (asset && isImage) ? { buffer: buildFallbackMktBannerSvg(asset), mimeType: 'image/svg+xml; charset=utf-8', fileName: `${fileName}.svg` } : null;
}

import { AppError } from '../lib/errors.js';
import { requestScopeStorage } from '../sheets/table-store-codec.js';

const inFlightBackgroundTasks = new Set<Promise<unknown>>();

/**
 * Tiện ích cho các tác vụ TỰ ĐỒNG BỘ chạy ngầm (đồng bộ chi nhánh, quét ca vắng mặt, ghi audit/thông báo):
 * - Chỉ một lượt chạy tại một thời điểm cho mỗi cơ sở dữ liệu (các request đến sau dùng chung kết quả),
 *   tránh nhiều request GET song song cùng sửa một dòng gây VERSION_CONFLICT.
 * - Dòng vừa bị nơi khác cập nhật (xung đột phiên bản / đã bị xóa) được bỏ qua và tự xử lý ở lượt sau,
 *   tuyệt đối không làm hỏng request tải danh sách của người dùng.
 */
export function isStaleWriteError(err: unknown): boolean {
  return err instanceof AppError && (err.code === 'VERSION_CONFLICT' || err.code === 'NOT_FOUND');
}

export async function tolerantWrite<T>(write: () => Promise<T>): Promise<T | undefined> {
  try {
    return await write();
  } catch (err) {
    if (isStaleWriteError(err)) return undefined;
    throw err;
  }
}

export function singleFlight<K extends object, T>(registry: WeakMap<K, Promise<T>>, key: K, run: () => Promise<T>): Promise<T> {
  const running = registry.get(key);
  if (running) return running;
  const task = run().finally(() => registry.delete(key));
  registry.set(key, task);
  return task;
}

/**
 * Thực thi tác vụ phụ trợ sau khi ghi nghiệp vụ chính:
 * - Khi chạy Vitest (`process.env.VITEST`), đợi tuần tự để kiểm thử tự động tất định 100%.
 * - Khi vận hành thực tế (Google Sheets / Render), tách chạy ngầm để trả phản hồi tức thì cho nhân viên.
 */
export async function runBackgroundSideEffect(task: () => Promise<unknown>): Promise<void> {
  const runScoped = () => requestScopeStorage.run({ isEmployeeScope: false }, task);
  if (Boolean(process.env.VITEST)) {
    await runScoped();
    return;
  }
  const job = runScoped()
    .catch(() => undefined)
    .finally(() => { inFlightBackgroundTasks.delete(job); });
  inFlightBackgroundTasks.add(job);
}

export async function flushBackgroundSideEffects(timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (inFlightBackgroundTasks.size > 0) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await Promise.race([
      Promise.allSettled([...inFlightBackgroundTasks]),
      new Promise<void>((resolve) => setTimeout(resolve, remaining)),
    ]);
  }
}

export async function runInBatches<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<unknown>,
): Promise<void> {
  const step = Math.max(1, concurrency);
  for (let i = 0; i < items.length; i += step) {
    await Promise.all(items.slice(i, i + step).map(worker));
    if (i + step < items.length) await new Promise<void>((r) => setImmediate(r));
  }
}

export function isMemoryPressureHigh(thresholdMb = 390): boolean {
  return process.memoryUsage().rss > thresholdMb * 1024 * 1024;
}

export async function loadDatabaseWithRetry(
  load: () => Promise<void>,
  isFatal: (err: unknown) => boolean,
  onWarn?: (attempt: number, err: unknown) => void,
): Promise<void> {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try { await load(); return; } catch (err) {
      if (isFatal(err) || attempt >= 3) throw err;
      onWarn?.(attempt, err);
      await new Promise((r) => setTimeout(r, attempt === 1 ? 1000 : 3000));
    }
  }
}

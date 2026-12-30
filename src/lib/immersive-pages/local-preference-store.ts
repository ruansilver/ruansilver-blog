/** 同一文档内，最近成功读取的副本和仍需保存的修改分开保留。 */
export interface PreferenceStorage {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
  removeItem: (key: string) => void;
}

const storedValues = new Map<string, string>();
// 日志和设置只暂存增量，由各自的读写规则合并。
const pendingChanges = new Map<string, string>();

function browserStorage(): PreferenceStorage | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    return null;
  }
}

function remember(key: string, value: string | null): void {
  if (value === null) storedValues.delete(key);
  else storedValues.set(key, value);
}

export function hasPendingPreference(key: string): boolean {
  return pendingChanges.has(key);
}

export function readPreferenceState(key: string, storage: PreferenceStorage | null = browserStorage()) {
  try {
    if (storage) remember(key, storage.getItem(key));
  } catch {
    // 无法确认最新内容时，不用旧副本覆盖其他标签页。
    storage = null;
  }
  const stored = storedValues.get(key) ?? null;
  const pending = pendingChanges.get(key);

  // 读时清洗不产生用户修改。失败后由下一次读取重新判断。
  function save(value: string | null, changes?: string): boolean {
    if (storage) {
      try {
        if (stored !== value) {
          if (value === null) storage.removeItem(key);
          else storage.setItem(key, value);
          remember(key, value);
        }
        pendingChanges.delete(key);
        return true;
      } catch { /* 保留尚未写入的部分 */ }
    }
    if (changes === undefined) pendingChanges.delete(key);
    else pendingChanges.set(key, changes);
    return false;
  }

  return { stored, pending, save };
}

export function clearPreferenceMemory(): void {
  storedValues.clear();
  pendingChanges.clear();
}

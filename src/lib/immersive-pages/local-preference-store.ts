/**
 * Browser-only persistence for immersive pages.
 *
 * The module deliberately does not touch localStorage while it is imported: Astro
 * renders these pages during the build and private browsing contexts may throw
 * from every Storage operation.  A session memory map keeps the UI usable when
 * that happens, while a successful Storage write remains the source of truth.
 */
export interface PreferenceStorage {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
  removeItem: (key: string) => void;
}

const memoryValues = new Map<string, string>();

function browserStorage(): PreferenceStorage | null {
  try {
    return typeof window !== 'undefined' && window.localStorage ? window.localStorage : null;
  } catch {
    return null;
  }
}

function memoryGet(key: string): string | null {
  return memoryValues.get(key) ?? null;
}

export function readPreferenceRaw(key: string, storage: PreferenceStorage | null = browserStorage()): string | null {
  if (storage) {
    try {
      const value = storage.getItem(key);
      if (value === null) {
        memoryValues.delete(key);
        return null;
      }
      memoryValues.set(key, value);
      return value;
    } catch {
      return memoryGet(key);
    }
  }
  return memoryGet(key);
}

export function writePreferenceRaw(
  key: string,
  value: string,
  storage: PreferenceStorage | null = browserStorage(),
): boolean {
  if (storage) {
    try {
      storage.setItem(key, value);
      memoryValues.delete(key);
      return true;
    } catch {
      memoryValues.set(key, value);
      return false;
    }
  }
  memoryValues.set(key, value);
  return false;
}

export function removePreferenceRaw(key: string, storage: PreferenceStorage | null = browserStorage()): void {
  memoryValues.delete(key);
  if (storage) {
    try { storage.removeItem(key); } catch { /* memory fallback is already cleared */ }
  }
}

export function clearPreferenceMemory(): void {
  memoryValues.clear();
}

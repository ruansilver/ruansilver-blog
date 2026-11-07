// Module lifetime spans room mounts and retired RTC owners in this document.
// Browser/SCTP internals and GC are observed separately from these reservations.
export const FILE_PAGE_PAYLOAD_BYTES_MAX = 128 * 1024 * 1024;
let usedBytes = 0;

export const fileResources = {
  get usedBytes() { return usedBytes; },
  reserve(bytes: number) {
    if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > FILE_PAGE_PAYLOAD_BYTES_MAX - usedBytes) return null;
    let reservedBytes = bytes;
    let released = false;
    usedBytes += bytes;
    return {
      resize(nextBytes: number): boolean {
        if (released || !Number.isSafeInteger(nextBytes) || nextBytes < 0
          || nextBytes - reservedBytes > FILE_PAGE_PAYLOAD_BYTES_MAX - usedBytes) return false;
        usedBytes += nextBytes - reservedBytes;
        reservedBytes = nextBytes;
        return true;
      },
      release(): void {
        if (released) return;
        released = true;
        usedBytes -= reservedBytes;
        reservedBytes = 0;
      },
    };
  },
};

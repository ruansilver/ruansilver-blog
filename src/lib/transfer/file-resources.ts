// Module lifetime spans room mounts and retired RTC owners in this document.
// Browser/SCTP internals and GC are observed separately from these reservations.
export const FILE_PAGE_PAYLOAD_BYTES_MAX = 128 * 1024 * 1024;
let usedBytes = 0;
const growthRequests = new Map<symbol, () => boolean>();
let growthScheduled = false;

function scheduleGrowth(): void {
  if (growthScheduled || !growthRequests.size) return;
  growthScheduled = true;
  queueMicrotask(() => {
    growthScheduled = false;
    // One request per owner. Unfunded owners rotate behind this turn's peers.
    for (const [owner, attempt] of [...growthRequests]) {
      if (growthRequests.get(owner) !== attempt) continue;
      growthRequests.delete(owner);
      if (!attempt()) growthRequests.set(owner, attempt);
    }
  });
}

export const fileResources = {
  get usedBytes() { return usedBytes; },
  reserve(bytes: number) {
    if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > FILE_PAGE_PAYLOAD_BYTES_MAX - usedBytes) return null;
    let reservedBytes = bytes;
    let released = false;
    const owner = Symbol();
    usedBytes += bytes;
    function resize(nextBytes: number): boolean {
      if (released || !Number.isSafeInteger(nextBytes) || nextBytes < 0
        || nextBytes - reservedBytes > FILE_PAGE_PAYLOAD_BYTES_MAX - usedBytes) return false;
      const returnedBytes = reservedBytes - nextBytes;
      usedBytes += nextBytes - reservedBytes;
      reservedBytes = nextBytes;
      if (returnedBytes > 0) scheduleGrowth();
      return true;
    }
    return {
      resize,
      requestGrowth(nextBytes: number, canGrow: () => boolean, granted: () => void): boolean {
        if (released || !Number.isSafeInteger(nextBytes) || nextBytes < reservedBytes) return false;
        growthRequests.set(owner, () => {
          if (!canGrow()) return true;
          if (!resize(Math.max(reservedBytes, nextBytes))) return false;
          granted();
          return true;
        });
        scheduleGrowth();
        return true;
      },
      cancelGrowth(): void { growthRequests.delete(owner); },
      release(): void {
        if (released) return;
        released = true;
        growthRequests.delete(owner);
        usedBytes -= reservedBytes;
        reservedBytes = 0;
        scheduleGrowth();
      },
    };
  },
};

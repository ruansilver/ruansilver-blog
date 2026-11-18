export type FileProgressSample = {
  transferId: string; writtenBytes: number; atMs: number; transferring: boolean; speedBytesPerSecond?: number;
};

// Presentation-only samples use confirmed writes/ACKs and a monotonic clock.
// Repeated byte counts keep the last real sample; paths and UI refreshes do
// not provide a new observation. The caller owns one sample per attempt.
export function sampleFileProgress(previous: FileProgressSample | undefined, transferId: string,
  writtenBytes: number, phase: string, atMs: number): FileProgressSample {
  const transferring = phase === 'transferring';
  const sample = { transferId, writtenBytes, atMs, transferring };
  if (!previous || previous.transferId !== transferId || writtenBytes < previous.writtenBytes
    || previous.transferring !== transferring) return sample;
  if (!transferring) return previous.writtenBytes === writtenBytes ? previous : sample;
  if (writtenBytes === previous.writtenBytes || atMs <= previous.atMs) return previous;
  return { ...sample, speedBytesPerSecond: (writtenBytes - previous.writtenBytes) * 1000 / (atMs - previous.atMs) };
}

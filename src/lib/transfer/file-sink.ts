// Shared sequential sink contract. The write limit bounds one call, not a file.
export const FILE_SINK_WRITE_BYTES_MAX = 256 * 1024;

export type FileSink = {
  readonly writtenBytes: number;
  write(offsetBytes: number, bytes: Uint8Array): Promise<void>;
  close(): Promise<{ sizeBytes: number }>;
  abort(): Promise<void>;
};

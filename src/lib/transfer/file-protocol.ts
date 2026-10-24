import { sha256 } from '@noble/hashes/sha2.js';

// Per-frame protections, never a total-file limit. The RTC owner must also
// respect the negotiated maxMessageSize and bound source/send/write queues.
export const FILE_FRAME_BYTES_MAX = 16 * 1024;
export const FILE_CHUNK_HEADER_BYTES = 28;
export const FILE_CHUNK_BYTES_MAX = FILE_FRAME_BYTES_MAX - FILE_CHUNK_HEADER_BYTES;
export const FILE_CONTROL_BYTES_MAX = 2048;
const CHUNK_MAGIC = 0x52534631; // RSF1: version, UUID bytes, uint64 byte offset.
const encoder = new TextEncoder();
const transferIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const digestPattern = /^[0-9a-f]{64}$/;
const unicodePattern = /^(?:[^\uD800-\uDFFF]|[\uD800-\uDBFF][\uDC00-\uDFFF])*$/;

type FileEnvelope = { version: 1; transferId: string };
export type FileOffer = FileEnvelope & {
  type: 'file-offer'; name: string; sizeBytes: number; mediaType: string; chunkBytes: number;
};
export type FileControl = FileOffer
  | (FileEnvelope & { type: 'file-accept' })
  | (FileEnvelope & { type: 'file-ack'; writtenBytes: number })
  | (FileEnvelope & { type: 'file-end' | 'file-saved'; sizeBytes: number; sha256: string })
  | (FileEnvelope & { type: 'file-reject'; reason: 'declined' | 'busy' | 'unsupported' })
  | (FileEnvelope & { type: 'file-cancel'; reason: 'cancelled' | 'failed' });

const safeSize = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const validId = (value: unknown): value is string => typeof value === 'string' && transferIdPattern.test(value);
const dataError = () => new DOMException('Invalid file frame', 'DataError');
const stateError = () => new DOMException('File integrity is not ready', 'InvalidStateError');

function validateControl(value: unknown): asserts value is FileControl {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw dataError();
  const frame = value as Record<string, unknown>;
  if (frame.version !== 1 || !validId(frame.transferId)) throw dataError();
  let fields: string[] = [];
  let valid = false;
  switch (frame.type) {
    case 'file-offer':
      fields = ['chunkBytes', 'mediaType', 'name', 'sizeBytes'];
      valid = typeof frame.name === 'string' && frame.name.length > 0 && frame.name.length <= 1024
        && unicodePattern.test(frame.name) && !/[/\\\u0000-\u001f\u007f]/.test(frame.name)
        && encoder.encode(frame.name).byteLength <= 1024
        && typeof frame.mediaType === 'string' && /^[\x20-\x7e]{0,127}$/.test(frame.mediaType)
        && safeSize(frame.sizeBytes) && safeSize(frame.chunkBytes)
        && frame.chunkBytes > 0 && frame.chunkBytes <= FILE_CHUNK_BYTES_MAX;
      break;
    case 'file-accept': valid = true; break;
    case 'file-ack':
      fields = ['writtenBytes']; valid = safeSize(frame.writtenBytes); break;
    case 'file-end': case 'file-saved':
      fields = ['sha256', 'sizeBytes'];
      valid = safeSize(frame.sizeBytes) && typeof frame.sha256 === 'string' && digestPattern.test(frame.sha256);
      break;
    case 'file-reject':
      fields = ['reason']; valid = ['declined', 'busy', 'unsupported'].includes(frame.reason as string); break;
    case 'file-cancel':
      fields = ['reason']; valid = ['cancelled', 'failed'].includes(frame.reason as string); break;
  }
  const expected = ['version', 'type', 'transferId', ...fields].sort().join(',');
  if (!valid || Object.keys(frame).sort().join(',') !== expected) throw dataError();
}

export function encodeFileControl(frame: FileControl): string {
  validateControl(frame);
  const text = JSON.stringify(frame);
  if (encoder.encode(text).byteLength > FILE_CONTROL_BYTES_MAX) throw dataError();
  return text;
}

export function decodeFileControl(text: string): Readonly<FileControl> {
  if (typeof text !== 'string' || text.length > FILE_CONTROL_BYTES_MAX
    || encoder.encode(text).byteLength > FILE_CONTROL_BYTES_MAX) throw dataError();
  let frame: unknown;
  try { frame = JSON.parse(text); } catch { throw dataError(); }
  validateControl(frame);
  return Object.freeze(frame);
}

function validateChunk(offsetBytes: number, sizeBytes: number): void {
  if (!safeSize(offsetBytes) || sizeBytes <= 0 || sizeBytes > FILE_CHUNK_BYTES_MAX
    || sizeBytes > Number.MAX_SAFE_INTEGER - offsetBytes) throw dataError();
}

export function encodeFileChunk(transferId: string, offsetBytes: number, bytes: Uint8Array): ArrayBuffer {
  if (!validId(transferId) || !(bytes instanceof Uint8Array) || !(bytes.buffer instanceof ArrayBuffer)) throw dataError();
  validateChunk(offsetBytes, bytes.byteLength);
  const buffer = new ArrayBuffer(FILE_CHUNK_HEADER_BYTES + bytes.byteLength);
  const view = new DataView(buffer);
  view.setUint32(0, CHUNK_MAGIC);
  const idBytes = transferId.replaceAll('-', '');
  for (let i = 0; i < 16; i++) view.setUint8(4 + i, Number.parseInt(idBytes.slice(i * 2, i * 2 + 2), 16));
  view.setBigUint64(20, BigInt(offsetBytes));
  // An independent bounded frame even when bytes is a view into a large file buffer.
  new Uint8Array(buffer, FILE_CHUNK_HEADER_BYTES).set(bytes);
  return buffer;
}

export function decodeFileChunk(buffer: ArrayBuffer): { transferId: string; offsetBytes: number; bytes: Uint8Array<ArrayBuffer> } {
  if (!(buffer instanceof ArrayBuffer) || buffer.byteLength <= FILE_CHUNK_HEADER_BYTES
    || buffer.byteLength > FILE_FRAME_BYTES_MAX
    || ('resizable' in buffer && buffer.resizable === true)) throw dataError();
  const view = new DataView(buffer);
  if (view.getUint32(0) !== CHUNK_MAGIC) throw dataError();
  const hex = Array.from(new Uint8Array(buffer, 4, 16), (byte) => byte.toString(16).padStart(2, '0')).join('');
  const transferId = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  const offset = view.getBigUint64(20);
  if (!validId(transferId) || offset > BigInt(Number.MAX_SAFE_INTEGER)) throw dataError();
  const offsetBytes = Number(offset);
  validateChunk(offsetBytes, buffer.byteLength - FILE_CHUNK_HEADER_BYTES);
  // A fixed buffer cannot grow this view or its retained backing storage later.
  return { transferId, offsetBytes, bytes: new Uint8Array(buffer, FILE_CHUNK_HEADER_BYTES) };
}

export type FileIntegrityState = 'open' | 'finalized' | 'verified' | 'failed' | 'disposed';

// The source finalizes without an expected digest; the receiver verifies before
// closing its sink. Neither result proves that a file has been saved or ACKed.
export function createFileIntegrity(sizeBytes: number) {
  if (!safeSize(sizeBytes)) throw new RangeError('Invalid file size');
  let hash: ReturnType<typeof sha256.create> | null = sha256.create();
  let processedBytes = 0;
  let state: FileIntegrityState = 'open';
  function active(): void { if (state !== 'open') throw stateError(); }
  function destroy(): void { hash?.destroy(); hash = null; }
  return {
    get state() { return state; },
    get processedBytes() { return processedBytes; },
    update(offsetBytes: number, bytes: Uint8Array): void {
      active();
      if (!(bytes instanceof Uint8Array) || !(bytes.buffer instanceof ArrayBuffer)) throw dataError();
      validateChunk(offsetBytes, bytes.byteLength);
      if (offsetBytes !== processedBytes || bytes.byteLength > sizeBytes - processedBytes) throw dataError();
      try {
        hash!.update(bytes);
        processedBytes += bytes.byteLength;
      } catch (error) { state = 'failed'; destroy(); throw error; }
    },
    finish(expectedSha256?: string): string {
      active();
      if (processedBytes !== sizeBytes) throw stateError();
      if (expectedSha256 !== undefined && (typeof expectedSha256 !== 'string' || !digestPattern.test(expectedSha256))) throw dataError();
      try {
        const digest = Array.from(hash!.digest(), (byte) => byte.toString(16).padStart(2, '0')).join('');
        if (expectedSha256 !== undefined && expectedSha256 !== digest) throw new DOMException('File integrity differs', 'DataError');
        state = expectedSha256 === undefined ? 'finalized' : 'verified';
        return digest;
      } catch (error) { state = 'failed'; throw error; }
      finally { destroy(); }
    },
    dispose(): void { if (state === 'open') state = 'disposed'; destroy(); },
  };
}

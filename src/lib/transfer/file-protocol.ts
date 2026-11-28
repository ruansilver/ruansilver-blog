import { createSHA256, type IHasher } from 'hash-wasm';

// Per-frame protections, never a total-file limit. The RTC owner must also
// respect the negotiated maxMessageSize and bound source/send/write queues.
export const FILE_FRAME_BYTES_MAX = 16 * 1024;
export const FILE_CHUNK_HEADER_BYTES = 28;
export const FILE_CHUNK_BYTES_MAX = FILE_FRAME_BYTES_MAX - FILE_CHUNK_HEADER_BYTES;
export const FILE_CONTROL_BYTES_MAX = 2048;
export const FILE_CHUNK_BYTES_MIN = FILE_CONTROL_BYTES_MAX - FILE_CHUNK_HEADER_BYTES;
export const FILE_WINDOW_BYTES_MIN = 4 * 1024 * 1024;
export const FILE_WINDOW_BYTES_MAX = 32 * 1024 * 1024;
export const FILE_INTEGRITY_BYTES_MAX = 1024 * 1024;
export const FILE_INTEGRITY_STATE_BYTES = 128 * 1024;
export const FILE_SOURCE_SLOTS_MAX = 32;
const CHUNK_MAGIC = 0x52534631; // RSF1: version, UUID bytes, uint64 byte offset.
const encoder = new TextEncoder();
const transferIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const digestPattern = /^[0-9a-f]{64}$/;
const unicodePattern = /^(?:[^\uD800-\uDFFF]|[\uD800-\uDBFF][\uDC00-\uDFFF])*$/;

type FileEnvelope = { version: 3 | 4 | 5; transferId: string };
export type FileSourceIdentity = {
  sourceId: string; sourceSlot: number; sourceRevision: number;
  requestId: string | null; requestSequence: number | null; requestGeneration: string | null;
};
type FileOfferFields = { type: 'file-offer'; name: string; sizeBytes: number; mediaType: string; chunkBytes: number };
export type FileSourceOffer = { version: 4; transferId: string; sourceGeneration: string } & FileOfferFields & FileSourceIdentity;
export type FileOffer = ({ version: 3; transferId: string } & FileOfferFields) | FileSourceOffer | FileCatalogOffer;
export type FileSourceRequest = { version: 4; sourceId: string; requestId: string; requestSequence: number; requestGeneration: string }
  & ({ type: 'file-source-request' } | { type: 'file-source-reject'; reason: 'unavailable' | 'busy' | 'metadata' });
export type LegacyFileOffer = { version: 1; transferId: string } & FileOfferFields;
export type FileCatalogMetadata = { sourceId: string; name: string; sizeBytes: number; mediaType: string };
export type FileCatalogSource = FileCatalogMetadata & { sourceGeneration: string; sourceSequence: number };
type FileRequestIdentity = { requestId: string; requestSequence: number; requestGeneration: string };
export type FileContentRequest = { version: 5; type: 'file-source-request' } & FileCatalogSource & FileRequestIdentity;
export type FileContentControl = FileContentRequest
  | ({ version: 5; type: 'file-source-reject'; reason: 'unavailable' | 'busy' | 'metadata' } & FileCatalogSource & FileRequestIdentity)
  | ({ version: 5; type: 'file-source-cancel' } & FileCatalogSource & FileRequestIdentity);
export type FileCatalogOffer = { version: 5; transferId: string } & FileOfferFields & FileCatalogSource & FileRequestIdentity;
export type FileCatalogOperation = { version: 5; catalogSequence: number } & (
  | ({ type: 'file-source-add' } & FileCatalogSource)
  | { type: 'file-source-close'; sourceGeneration: string; sourceId: string; sourceSequence: number });
export type FileCatalogControl = FileCatalogOperation
  | { version: 5; type: 'file-source-ack'; sourceGeneration: string; catalogSequence: number };
export type FileHello = { version: 3; type: 'file-hello' } | { version: 4 | 5; type: 'file-hello'; generation: string };
export type FileControl = FileHello | FileOffer | FileSourceRequest | FileCatalogControl | FileContentControl
  | (FileEnvelope & { type: 'file-accept'; writtenBytes: 0; sendLimitBytes: number })
  | (FileEnvelope & { type: 'file-ack'; writtenBytes: number; sendLimitBytes: number })
  | (FileEnvelope & { type: 'file-window'; windowBytes: number })
  | (FileEnvelope & { type: 'file-end' | 'file-delivered'; sizeBytes: number; sha256: string })
  | (FileEnvelope & { type: 'file-reject'; reason: 'declined' | 'busy' | 'unsupported' })
  | (FileEnvelope & { type: 'file-cancel'; reason: 'cancelled' | 'failed' });

const safeSize = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const validId = (value: unknown): value is string => typeof value === 'string' && transferIdPattern.test(value);
const dataError = () => new DOMException('Invalid file frame', 'DataError');
const stateError = () => new DOMException('File integrity is not ready', 'InvalidStateError');

// A local diagnostic only: the frame is still rejected as DataError, and no
// new control or reason is sent to peers that cannot understand this version.
export class FileProtocolVersionError extends DOMException {
  constructor() { super('File handshake versions differ', 'DataError'); }
}

function validMetadata(frame: Record<string, unknown>): boolean {
  return typeof frame.name === 'string' && frame.name.length > 0 && frame.name.length <= 1024
    && unicodePattern.test(frame.name) && !/[/\\\u0000-\u001f\u007f]/.test(frame.name)
    && encoder.encode(frame.name).byteLength <= 1024
    && typeof frame.mediaType === 'string' && /^[\x20-\x7e]{0,127}$/.test(frame.mediaType)
    && safeSize(frame.sizeBytes);
}

function validOfferFields(frame: Record<string, unknown>, chunkBytesMin: number): boolean {
  return validMetadata(frame) && safeSize(frame.chunkBytes)
    && frame.chunkBytes >= chunkBytesMin && frame.chunkBytes <= FILE_CHUNK_BYTES_MAX;
}

function validRequest(frame: Record<string, unknown>): boolean {
  return validId(frame.requestId) && validId(frame.requestGeneration)
    && safeSize(frame.requestSequence) && frame.requestSequence > 0;
}

function validCatalogIdentity(frame: Record<string, unknown>): boolean {
  return validId(frame.sourceId) && validId(frame.sourceGeneration)
    && safeSize(frame.sourceSequence) && frame.sourceSequence > 0;
}

function fitsCatalogContent(frame: Record<string, unknown>): boolean {
  // A directory entry must remain requestable when both monotonic sequences
  // reach their largest encoding. Escaped JSON names can cost more than UTF-8.
  const id = '00000000-0000-4000-8000-000000000000';
  const offer = { version: 5, type: 'file-offer', transferId: id, sourceId: id, sourceGeneration: id,
    sourceSequence: Number.MAX_SAFE_INTEGER, requestId: id, requestGeneration: id,
    requestSequence: Number.MAX_SAFE_INTEGER, chunkBytes: FILE_CHUNK_BYTES_MAX,
    name: frame.name, sizeBytes: frame.sizeBytes, mediaType: frame.mediaType };
  return encoder.encode(JSON.stringify(offer)).byteLength <= FILE_CONTROL_BYTES_MAX;
}

export const sameFileCatalogIdentity = (a: Pick<FileCatalogSource, 'sourceId' | 'sourceGeneration' | 'sourceSequence'>, b: Pick<FileCatalogSource, 'sourceId' | 'sourceGeneration' | 'sourceSequence'>) =>
  a.sourceId === b.sourceId && a.sourceGeneration === b.sourceGeneration && a.sourceSequence === b.sourceSequence;
export const sameFileCatalogMetadata = (a: FileCatalogMetadata, b: FileCatalogMetadata) =>
  a.name === b.name && a.sizeBytes === b.sizeBytes && a.mediaType === b.mediaType;
export const sameFileContentRequest = (a: FileCatalogSource & FileRequestIdentity, b: FileCatalogSource & FileRequestIdentity) =>
  sameFileCatalogIdentity(a, b) && sameFileCatalogMetadata(a, b) && a.requestId === b.requestId
    && a.requestGeneration === b.requestGeneration && a.requestSequence === b.requestSequence;

function validateControl(value: unknown, version: 3 | 4 | 5): asserts value is FileControl {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw dataError();
  const frame = value as Record<string, unknown>;
  if (frame.version !== version) throw dataError();
  if (frame.type === 'file-hello') {
    const fields = version >= 4 ? 'generation,type,version' : 'type,version';
    if (Object.keys(frame).sort().join(',') !== fields || (version >= 4 && !validId(frame.generation))) throw dataError();
    return;
  }
  if (version === 5 && ['file-source-add', 'file-source-close', 'file-source-ack'].includes(frame.type as string)) {
    const fields = ['version', 'type', 'sourceGeneration', 'catalogSequence'];
    let valid = validId(frame.sourceGeneration) && safeSize(frame.catalogSequence) && frame.catalogSequence > 0;
    if (frame.type === 'file-source-add' || frame.type === 'file-source-close') {
      fields.push('sourceId', 'sourceSequence');
      valid = valid && validId(frame.sourceId) && safeSize(frame.sourceSequence) && frame.sourceSequence > 0;
      if (frame.type === 'file-source-add') {
        fields.push('name', 'sizeBytes', 'mediaType');
        valid = valid && validMetadata(frame) && fitsCatalogContent(frame);
      }
    } else if (frame.type !== 'file-source-ack') valid = false;
    if (!valid || Object.keys(frame).sort().join(',') !== fields.sort().join(',')) throw dataError();
    return;
  }
  if ((version === 4 || version === 5) && (frame.type === 'file-source-request' || frame.type === 'file-source-reject'
    || (version === 5 && frame.type === 'file-source-cancel'))) {
    const fields = ['version', 'type', 'sourceId', 'requestId', 'requestSequence', 'requestGeneration'];
    if (version === 5) fields.push('sourceGeneration', 'sourceSequence', 'name', 'sizeBytes', 'mediaType');
    if (frame.type === 'file-source-reject') fields.push('reason');
    if (!validId(frame.sourceId) || !validRequest(frame)
      || (version === 5 && (!validCatalogIdentity(frame) || !validMetadata(frame)))
      || (frame.type === 'file-source-reject' && !['unavailable', 'busy', 'metadata'].includes(frame.reason as string))
      || Object.keys(frame).sort().join(',') !== fields.sort().join(',')) throw dataError();
    return;
  }
  if (!validId(frame.transferId)) throw dataError();
  let fields: string[] = [];
  let valid = false;
  switch (frame.type) {
    case 'file-offer':
      fields = ['chunkBytes', 'mediaType', 'name', 'sizeBytes'];
      valid = validOfferFields(frame, FILE_CHUNK_BYTES_MIN);
      if (version === 4) {
        fields.push('sourceId', 'sourceSlot', 'sourceRevision', 'sourceGeneration', 'requestId', 'requestSequence', 'requestGeneration');
        valid = valid && validId(frame.sourceId) && validId(frame.sourceGeneration)
          && safeSize(frame.sourceSlot) && frame.sourceSlot < FILE_SOURCE_SLOTS_MAX
          && safeSize(frame.sourceRevision) && frame.sourceRevision > 0 && (validRequest(frame)
          || (frame.requestId === null && frame.requestSequence === null && frame.requestGeneration === null));
      }
      if (version === 5) {
        fields.push('sourceId', 'sourceGeneration', 'sourceSequence', 'requestId', 'requestSequence', 'requestGeneration');
        valid = valid && validCatalogIdentity(frame) && validRequest(frame);
      }
      break;
    case 'file-accept':
      fields = ['sendLimitBytes', 'writtenBytes'];
      valid = frame.writtenBytes === 0 && safeSize(frame.sendLimitBytes);
      break;
    case 'file-ack':
      fields = ['sendLimitBytes', 'writtenBytes'];
      valid = safeSize(frame.writtenBytes) && safeSize(frame.sendLimitBytes)
        && frame.sendLimitBytes >= frame.writtenBytes;
      break;
    case 'file-window':
      fields = ['windowBytes'];
      valid = [FILE_WINDOW_BYTES_MIN, 2 * FILE_WINDOW_BYTES_MIN, 4 * FILE_WINDOW_BYTES_MIN,
        FILE_WINDOW_BYTES_MAX].includes(frame.windowBytes as number);
      break;
    case 'file-end': case 'file-delivered':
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
  if (!frame || (frame.version !== 3 && frame.version !== 4 && frame.version !== 5)) throw dataError();
  validateControl(frame, frame.version);
  const text = JSON.stringify(frame);
  if (encoder.encode(text).byteLength > FILE_CONTROL_BYTES_MAX) throw dataError();
  return text;
}

function parseFileControl(text: string): Record<string, unknown> {
  if (typeof text !== 'string' || text.length > FILE_CONTROL_BYTES_MAX
    || encoder.encode(text).byteLength > FILE_CONTROL_BYTES_MAX) throw dataError();
  let frame: unknown;
  try { frame = JSON.parse(text); } catch { throw dataError(); }
  if (!frame || typeof frame !== 'object' || Array.isArray(frame)) throw dataError();
  return frame as Record<string, unknown>;
}

export function decodeFileControl(text: string, version: 3 | 4 | 5 = 3): Readonly<FileControl> {
  const frame = parseFileControl(text);
  if (frame.version !== version && frame.type === 'file-hello') {
    if (frame.version === 3 || frame.version === 4) {
      validateControl(frame, frame.version);
      throw new FileProtocolVersionError();
    }
    // The historical v2 handshake had exactly these two fields. Unknown or
    // malformed frames provide no evidence of a supported historical version.
    if (frame.version === 2 && Object.keys(frame).sort().join(',') === 'type,version') throw new FileProtocolVersionError();
  }
  validateControl(frame, version);
  return Object.freeze(frame);
}

// Only identify an old offer so the session can send an unsupported refusal.
// Old controls and data never enter the v3 transfer state machine.
export function decodeLegacyFileOffer(text: string): Readonly<LegacyFileOffer> {
  const frame = parseFileControl(text);
  if (frame.version !== 1 || frame.type !== 'file-offer' || !validId(frame.transferId)
    || !validOfferFields(frame, 1)
    || Object.keys(frame).sort().join(',') !== 'chunkBytes,mediaType,name,sizeBytes,transferId,type,version') throw dataError();
  return Object.freeze(frame) as Readonly<LegacyFileOffer>;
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

export type FileIntegrityState = 'opening' | 'open' | 'finalized' | 'verified' | 'failed' | 'disposed';

// The source finalizes without an expected digest; the receiver verifies before
// closing its sink. Neither result proves that a file has been saved or ACKed.
export function createFileIntegrity(sizeBytes: number) {
  if (!safeSize(sizeBytes)) throw new RangeError('Invalid file size');
  let hash: IHasher | null = null;
  let processedBytes = 0;
  let state: FileIntegrityState = 'opening';
  const ready = Promise.resolve().then(() => createSHA256()).then((instance) => {
    if (state === 'disposed') return;
    hash = instance; state = 'open';
  }, (error) => { if (state !== 'disposed') state = 'failed'; throw error; });
  function active(): void { if (state !== 'open') throw stateError(); }
  function destroy(): void { hash = null; }
  return {
    ready,
    get state() { return state; },
    get processedBytes() { return processedBytes; },
    update(offsetBytes: number, bytes: Uint8Array): void {
      active();
      if (!(bytes instanceof Uint8Array) || !(bytes.buffer instanceof ArrayBuffer)) throw dataError();
      if (!safeSize(offsetBytes) || bytes.byteLength <= 0 || bytes.byteLength > FILE_INTEGRITY_BYTES_MAX
        || offsetBytes !== processedBytes || bytes.byteLength > sizeBytes - processedBytes) throw dataError();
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
        const digest = Array.from(hash!.digest('binary'), (byte) => byte.toString(16).padStart(2, '0')).join('');
        if (expectedSha256 !== undefined && expectedSha256 !== digest) throw new DOMException('File integrity differs', 'DataError');
        state = expectedSha256 === undefined ? 'finalized' : 'verified';
        return digest;
      } catch (error) { state = 'failed'; throw error; }
      finally { destroy(); }
    },
    dispose(): void { if (state === 'opening' || state === 'open') state = 'disposed'; destroy(); },
  };
}

// Isolated verification telemetry only. This classifier is not a wire validator.
// In particular, never use the production decoder here: it returns a payload view.
const TEXT_CONTROLS = ['text', 'text-ack', 'text-read'];
const FILE_CONTROLS = ['file-offer', 'file-accept', 'file-ack', 'file-end', 'file-saved',
  'file-reject', 'file-cancel', 'file-hello', 'file-window', 'file-delivered',
  'file-source-add', 'file-source-close', 'file-source-ack', 'file-source-request', 'file-source-reject', 'file-source-cancel'];
const FRAME_TYPES = [...TEXT_CONTROLS, ...FILE_CONTROLS, 'file-chunk', 'file-binary', 'unknown'];
const OPERATIONS = ['read', 'write', 'close', 'getFile'];
const OUTCOMES = ['native-send', 'native-error', 'received'];
const LATENCY_UPPER_MS = [0, 1, 2, 5, 10, 25, 50, 100, 250, 500, 1000, 5000, Infinity];
const RECENT_CAPACITY = 256;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const safeBytes = (value) => Number.isSafeInteger(value) && value >= 0;

// Count UTF-8 without allocating an encoded copy, including lone-surrogate replacement.
export function utf8Bytes(text) {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes++;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && text.charCodeAt(i + 1) >= 0xdc00 && text.charCodeAt(i + 1) <= 0xdfff) { bytes += 4; i++; }
    else bytes += 3;
  }
  return bytes;
}

export function transferMeasurementFrame(channel, data) {
  const kind = channel.label === 'transfer-file-v1' && channel.protocol === 'transfer-file-v1' ? 'file'
    : channel.label === 'transfer-text-v1' && channel.protocol === 'transfer-text-v1' ? 'text' : 'other';
  const bytes = typeof data === 'string' ? utf8Bytes(data)
    : data instanceof ArrayBuffer || ArrayBuffer.isView(data) ? data.byteLength
      : typeof Blob !== 'undefined' && data instanceof Blob ? data.size : null;
  const result = { kind, type: 'unknown', bytes, header: 'not-applicable', transferId: null,
    offsetBytes: null, writtenBytes: null, sequence: null };
  if (kind === 'other') return result;
  if (typeof data === 'string') {
    // Same wire ceilings as the current file/text owners. Parsing is transient;
    // only the fixed scalar allowlist below can leave this call.
    if (bytes > (kind === 'file' ? 2048 : 53248)) { result.header = 'oversized'; return result; }
    let frame;
    try { frame = JSON.parse(data); } catch { result.header = 'malformed'; return result; }
    const allowed = kind === 'file' ? FILE_CONTROLS : TEXT_CONTROLS;
    if (!allowed.includes(frame?.type)) return result;
    result.type = frame.type;
    if (kind === 'text') result.sequence = Number.isSafeInteger(frame.sequence) && frame.sequence > 0 ? frame.sequence : null;
    else {
      result.transferId = typeof frame.transferId === 'string' && uuidPattern.test(frame.transferId) ? frame.transferId : null;
      if (frame.type === 'file-ack') result.writtenBytes = safeBytes(frame.writtenBytes) ? frame.writtenBytes : null;
    }
    return result;
  }
  if (kind !== 'file') return result;
  result.type = 'file-binary';
  result.header = 'unavailable'; // A Blob cannot synchronously expose its header.
  if (!(data instanceof ArrayBuffer) && !ArrayBuffer.isView(data)) return result;
  if (bytes <= 28 || bytes > 16384) { result.header = 'invalid-size'; return result; }
  try {
    // Do not keep this view: its backing storage may be much larger than the header.
    const view = new DataView(data instanceof ArrayBuffer ? data : data.buffer, data.byteOffset ?? 0, 28);
    if (view.getUint32(0) !== 0x52534631) { result.header = 'invalid-magic'; return result; }
    let hex = '';
    for (let i = 4; i < 20; i++) hex += view.getUint8(i).toString(16).padStart(2, '0');
    const id = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    const offset = view.getBigUint64(20);
    if (!uuidPattern.test(id) || offset > BigInt(Number.MAX_SAFE_INTEGER - (bytes - 28))) { result.header = 'invalid-identity-or-offset'; return result; }
    result.type = 'file-chunk'; result.header = 'read'; result.transferId = id; result.offsetBytes = Number(offset);
  } catch { result.header = 'unavailable'; }
  return result;
}

// One instance per measured peer/realm. Hooks own actual native calls, exposure
// and ACK pairing. This core never stores a File, Promise, channel, stream or data.
export function createTransferMeasurementSummary() {
  const frameCounts = Object.fromEntries(['sent', 'received'].map((direction) =>
    [direction, Object.fromEntries(FRAME_TYPES.map((type) => [type, 0]))]));
  const outcomes = Object.fromEntries(OUTCOMES.map((name) => [name, 0]));
  const operations = Object.fromEntries(OPERATIONS.map((name) => [name, {
    started: 0, settled: 0, rejected: 0, threw: 0, collisions: 0, invalidSettles: 0,
    inputBytes: 0, maxInputBytes: 0, inFlight: 0, peakInFlight: 0,
    durationCount: 0, durationSumMs: 0, durationMinMs: null, durationMaxMs: null,
    histogram: new Float64Array(LATENCY_UPPER_MS.length), current: null,
  }]));
  const recent = new Array(RECENT_CAPACITY).fill(null);
  let recentCount = 0, recentCursor = 0, recentEvicted = 0;
  let frames = 0, frameBytes = 0, maxFrameBytes = 0, maxBufferedAmountBytes = 0, invalidSamples = 0;
  function recordFrame(direction, channel, data, { outcome, atMs, bufferedAmountBytes = 0 }) {
    if (!['sent', 'received'].includes(direction) || !OUTCOMES.includes(outcome)
      || (direction === 'received') !== (outcome === 'received')
      || !Number.isFinite(atMs) || atMs < 0 || !safeBytes(bufferedAmountBytes)) { invalidSamples++; return false; }
    const frame = transferMeasurementFrame(channel, data);
    if (!safeBytes(frame.bytes)) { invalidSamples++; return false; }
    frameCounts[direction][frame.type]++; outcomes[outcome]++;
    frames++; frameBytes += frame.bytes; maxFrameBytes = Math.max(maxFrameBytes, frame.bytes);
    maxBufferedAmountBytes = Math.max(maxBufferedAmountBytes, bufferedAmountBytes);
    if (recentCount === RECENT_CAPACITY) recentEvicted++; else recentCount++;
    recent[recentCursor] = { ...frame, direction, outcome, atMs, bufferedAmountBytes };
    recentCursor = (recentCursor + 1) % RECENT_CAPACITY;
    return true;
  }
  function beginOperation(name, inputBytes, atMs) {
    if (!OPERATIONS.includes(name) || !safeBytes(inputBytes) || !Number.isFinite(atMs) || atMs < 0) { invalidSamples++; return null; }
    const operation = operations[name];
    if (operation.current) { operation.collisions++; return null; }
    const token = Object.freeze({});
    operation.current = { token, atMs }; operation.started++; operation.inFlight = 1; operation.peakInFlight = 1;
    operation.inputBytes += inputBytes; operation.maxInputBytes = Math.max(operation.maxInputBytes, inputBytes);
    return token;
  }
  function settleOperation(name, token, outcome, atMs) {
    if (!OPERATIONS.includes(name)) { invalidSamples++; return false; }
    const operation = operations[name];
    if (!token || operation.current?.token !== token) { operation.invalidSettles++; return false; }
    if (!['resolved', 'rejected', 'threw'].includes(outcome) || !Number.isFinite(atMs) || atMs < operation.current.atMs) { invalidSamples++; return false; }
    const durationMs = atMs - operation.current.atMs;
    operation.current = null; operation.inFlight = 0; operation.settled++;
    if (outcome === 'rejected') operation.rejected++;
    if (outcome === 'threw') operation.threw++;
    operation.durationCount++; operation.durationSumMs += durationMs;
    operation.durationMinMs = Math.min(operation.durationMinMs ?? durationMs, durationMs);
    operation.durationMaxMs = Math.max(operation.durationMaxMs ?? durationMs, durationMs);
    operation.histogram[LATENCY_UPPER_MS.findIndex((upper) => durationMs <= upper)]++;
    return true;
  }
  function snapshot() {
    const operationSnapshots = Object.fromEntries(OPERATIONS.map((name) => {
      const { current, histogram, ...counts } = operations[name];
      return [name, { ...counts, histogram: Array.from(histogram) }];
    }));
    return {
      scope: 'telemetry-core-only; native hooks and private owner state not observed',
      capacity: { recent: RECENT_CAPACITY, histogramBinsPerOperation: LATENCY_UPPER_MS.length,
        currentOperations: OPERATIONS.length, frameCounterKeys: FRAME_TYPES.length * 2, retainedPayloadBytes: 0 },
      frames, frameBytes, maxFrameBytes, maxBufferedAmountBytes, invalidSamples,
      frameCounts: { sent: { ...frameCounts.sent }, received: { ...frameCounts.received } }, outcomes: { ...outcomes },
      operations: operationSnapshots,
      // Each count covers the interval (previous upper, upper], with the first [0,0].
      latencyUpperBoundsMs: LATENCY_UPPER_MS.map((upper) => Number.isFinite(upper) ? upper : null),
      latencyOverflowUpperBound: 'Infinity; report quantiles as bucket intervals, never exact percentiles',
      recentCount, recentEvicted,
      recent: Array.from({ length: recentCount }, (_, i) => ({ ...recent[(recentCursor - recentCount + i + RECENT_CAPACITY) % RECENT_CAPACITY] })),
    };
  }
  return { recordFrame, beginOperation, settleOperation, snapshot };
}

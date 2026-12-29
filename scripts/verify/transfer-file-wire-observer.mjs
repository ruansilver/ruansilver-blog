import { transferMeasurementFrame, utf8Bytes } from './transfer-measurement-summary.mjs';

const id = value => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
const safe = value => Number.isSafeInteger(value) && value >= 0;
const positive = value => safe(value) && value > 0;
const opposite = direction => direction === 'sent' ? 'received' : 'sent';
const identity = ['sourceId', 'sourceGeneration', 'sourceSequence'];
const request = ['requestId', 'requestGeneration', 'requestSequence'];
const metadata = ['name', 'mediaType', 'sizeBytes'];
const controls = ['file-offer', 'file-accept', 'file-ack', 'file-window', 'file-end', 'file-delivered', 'file-reject', 'file-cancel'];
const fields = {
  'file-hello': ['generation'],
  'file-source-add': [...identity, ...metadata, 'catalogSequence'],
  'file-source-close': [...identity, 'catalogSequence'],
  'file-source-ack': ['sourceGeneration', 'catalogSequence'],
  'file-source-request': [...identity, ...metadata, ...request],
  'file-source-reject': [...identity, ...metadata, ...request, 'reason'],
  'file-source-cancel': [...identity, ...metadata, ...request],
  'file-offer': [...identity, ...metadata, ...request, 'transferId', 'chunkBytes'],
  'file-accept': ['transferId', 'writtenBytes', 'sendLimitBytes'],
  'file-ack': ['transferId', 'writtenBytes', 'sendLimitBytes'],
  'file-window': ['transferId', 'windowBytes'],
  'file-end': ['transferId', 'sizeBytes', 'sha256'],
  'file-delivered': ['transferId', 'sizeBytes', 'sha256'],
  'file-reject': ['transferId', 'reason'],
  'file-cancel': ['transferId', 'reason'],
};
const reasons = { 'file-reject': ['declined', 'busy', 'unsupported'], 'file-cancel': ['cancelled', 'failed'],
  'file-source-reject': ['unavailable', 'busy', 'metadata'] };
const same = (keys, a, b) => keys.every(k => a[k] === b[k]);
const pick = (keys, frame) => Object.fromEntries(keys.map(k => [k, frame[k]]));
const MiB = 1024 ** 2;
function validate(frame) {
  const keys = fields[frame.type];
  if (!keys || !keys.every(key => Object.hasOwn(frame, key)) || Object.keys(frame).length !== keys.length + 2) return 'shape';
  if (keys.some(k => (k.endsWith('Id') || k.endsWith('Generation') || k === 'generation') && !id(frame[k])
    || k.endsWith('Sequence') && !positive(frame[k]))) return 'identity';
  if (keys.includes('name')) {
    if (typeof frame.name !== 'string' || !frame.name || !frame.name.isWellFormed()
      || /[/\\\x00-\x1f\x7f]/.test(frame.name) || utf8Bytes(frame.name) > 1024
      || typeof frame.mediaType !== 'string' || !/^[\x20-\x7e]{0,127}$/.test(frame.mediaType) || !safe(frame.sizeBytes)) return 'metadata';
    if (frame.type === 'file-source-add') {
      const uuid = frame.sourceId, max = Number.MAX_SAFE_INTEGER;
      const largest = { version: 5, type: 'file-offer', ...pick(metadata, frame), transferId: uuid, chunkBytes: 16356,
        sourceId: uuid, sourceGeneration: uuid, sourceSequence: max, requestId: uuid, requestGeneration: uuid, requestSequence: max };
      if (utf8Bytes(JSON.stringify(largest)) > 2048) return 'oversized';
    }
  }
  if (keys.includes('reason') && !reasons[frame.type].includes(frame.reason)) return 'shape';
  if (keys.includes('chunkBytes') && (!safe(frame.chunkBytes) || frame.chunkBytes < 2020 || frame.chunkBytes > 16356)) return 'shape';
  if (keys.includes('windowBytes') && ![4 * MiB, 8 * MiB, 16 * MiB, 32 * MiB].includes(frame.windowBytes)) return 'credit';
  if (keys.includes('sha256') && (!safe(frame.sizeBytes) || typeof frame.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(frame.sha256))) return 'digest';
}

// One ledger per actual file channel. Direction determines both the source
// generation and the opposite request generation. No payload views escape.
export function createFileWireObserver(state, channel, channelId, expectedVersion) {
  const side = () => ({ generation: null, catalog: 0, acknowledged: 0, source: 0, request: 0 });
  const sides = { sent: side(), received: side() };
  const fail = reason => { state.invalid++; state.faults[reason]++; };
  const replay = () => { state.replays++; };
  // Only the private, capped directory compares names and MIME. Reports
  // contain scalar IDs and lengths, never the original strings.
  const descriptions = new Map();
  function catalog(f, direction, atMs) {
    const isAck = f.type === 'file-source-ack';
    const owner = isAck ? opposite(direction) : direction;
    const current = sides[owner];
    if (f.sourceGeneration !== current.generation) return fail('generation');
    const seq = f.catalogSequence;
    if (isAck) {
      if (seq > current.catalog) return fail('order');
      if (seq <= current.acknowledged) return replay();
      current.acknowledged = seq;
      const op = state.catalog.find(o => o.channelId === channelId && o.direction === owner && o.catalogSequence === seq);
      op.ackAtMs = atMs;
      return;
    }
    if (seq <= current.catalog) return replay();
    if (seq !== current.catalog + 1 || current.acknowledged !== current.catalog) return fail('order');
    if (state.catalog.length >= 32) { state.overflow++; return; }
    const key = owner + f.sourceId;
    const existing = descriptions.get(key);
    const op = { ...pick(identity, f), direction, channelId, catalogSequence: seq, type: f.type, atMs, ackAtMs: null };
    if (f.type === 'file-source-add') {
      if (existing && (!same(identity, existing, f) || !same(metadata, existing, f))) return fail('duplicate');
      if (!existing && f.sourceSequence <= current.source) return fail('order');
      current.source = Math.max(f.sourceSequence, current.source);
      descriptions.set(key, pick([...identity, ...metadata], f));
      op.sizeBytes = f.sizeBytes;
    } else {
      if (f.sourceSequence > current.source || (existing && !same(identity, existing, f))) return fail('target');
      descriptions.delete(key);
    }
    current.catalog = seq; state.catalog.push(op);
  }
  function content(f, direction, atMs) {
    const owner = ['file-source-reject', 'file-offer'].includes(f.type) ? direction : opposite(direction);
    const requester = sides[opposite(owner)];
    if (f.sourceGeneration !== sides[owner].generation || f.requestGeneration !== requester.generation) return fail('generation');
    const prior = state.requests.find(r => r.channelId === channelId && r.direction === opposite(owner) && r.requestSequence === f.requestSequence);
    if (prior && !same([...identity, ...request], prior, f)) return fail('target');
    const entry = descriptions.get(owner + f.sourceId);
    if (entry && same(identity, entry, f) && !same(metadata, entry, f)) return fail('metadata');
    if (f.type === 'file-source-request') {
      if (f.requestSequence <= requester.request) return replay();
      if (!entry || !same(identity, entry, f)) return fail('target');
      if (state.requests.some(r => r.channelId === channelId && r.requestId === f.requestId)) return fail('duplicate');
      if (state.requests.length >= 16) { state.overflow++; return; }
      requester.request = f.requestSequence;
      state.requests.push({ ...pick([...identity, ...request], f), channelId, direction, atMs, status: 'requested', sizeBytes: f.sizeBytes });
      return;
    }
    if (!prior) return fail('order');
    if (f.type === 'file-offer') {
      if (!entry || !same(identity, entry, f)) return fail('target');
      if (prior.status === 'offered' && prior.transferId === f.transferId && prior.chunkBytes === f.chunkBytes) return replay();
      if (prior.status !== 'requested') return fail('duplicate');
      if (state.transfers.some(t => t.channelId === channelId && t.id === f.transferId)) return fail('duplicate');
      if (state.transfers.some(t => t.channelId === channelId && t.direction === direction && !t.terminal)) return fail('order');
      Object.assign(prior, { status: 'offered', transferId: f.transferId, chunkBytes: f.chunkBytes, offerAtMs: atMs });
      return true;
    }
    if (prior.status !== 'requested') return replay();
    prior.status = f.type; prior.endedAtMs = atMs;
  }
  function record(data, direction, atMs) {
    const meta = transferMeasurementFrame(channel, data);
    if (meta.kind !== 'file') return fail('channel');
    let f;
    const v5 = expectedVersion === 5;
    if (typeof data === 'string') {
      if (meta.header === 'oversized') return fail('oversized');
      if (meta.type === 'unknown') return fail('shape');
      f = JSON.parse(data);
      if (f.version !== expectedVersion) {
        const old = f.type === 'file-hello' && [2, 3, 4].includes(f.version);
        if (old && (f.version === 4 ? validate(f) : Object.keys(f).length !== 2)) return fail('shape');
        state.unexpectedVersion++;
        return fail(old ? 'legacy' : 'version');
      }
      if (v5) {
        const problem = validate(f);
        if (problem) return fail(problem);
      }
      if (f.type === 'file-hello') {
        state.hello[direction]++;
        if (sides[direction].generation) return sides[direction].generation === f.generation ? replay() : fail('generation');
        sides[direction].generation = f.generation;
        return;
      }
    }
    if (v5 && !(sides.sent.generation && sides.received.generation)) return fail('order');
    if (v5 && f?.catalogSequence) return catalog(f, direction, atMs);
    if (v5 && f?.requestId && !content(f, direction, atMs)) return;
    if (!meta.transferId || (!f && meta.header !== 'read') || (f && !controls.includes(f.type))) return fail('identity');
    let t = state.transfers.find(t => t.channelId === channelId && t.id === meta.transferId);
    if (!t) {
      if (v5 && f?.type !== 'file-offer') return fail('target');
      if (state.transfers.length >= 8) { state.overflow++; return; }
      t = { id: meta.transferId, channelId, direction, sizeBytes: f?.sizeBytes, chunkBytes: f?.chunkBytes,
        ...(v5 ? pick([...identity, ...request], f) : {}), sentBytes: 0, receivedBytes: 0, sentFrames: 0, receivedFrames: 0,
        writtenBytes: 0, sendLimitBytes: 0, maxOutstandingBytes: 0, maxCreditBytes: 0, maxPendingBytes: 0,
        sentFirstAtMs: null, sentLastAtMs: null, receivedFirstAtMs: null, receivedLastAtMs: null,
        controls: Object.fromEntries(['sent', 'received'].map(d => [d,
          Object.fromEntries(controls.map(type => [type, { count: 0, first: null, last: null }]))])) };
      state.transfers.push(t);
    }
    if (v5 && t.terminal) return fail('duplicate');
    const origin = direction === t.direction;
    if (v5 && f?.type !== 'file-cancel' && origin !== (!f || ['file-offer', 'file-end', 'file-window'].includes(f.type))) return fail('target');
    if (!f) {
      const size = meta.bytes - 28;
      if (v5 && (!t.accepted || t.ended)) return fail('order');
      if (meta.offsetBytes !== t[direction + 'Bytes'] || (v5 && size !== Math.min(t.chunkBytes, t.sizeBytes - meta.offsetBytes))) return fail('offset');
      if (meta.offsetBytes + size > t.sendLimitBytes) return fail('credit');
      t[direction + 'Bytes'] += size; t[direction + 'Frames']++;
      t[direction + 'FirstAtMs'] ??= atMs; t[direction + 'LastAtMs'] = atMs;
      t.maxOutstandingBytes = Math.max(t.maxOutstandingBytes, t.sentBytes - t.writtenBytes);
      t.maxPendingBytes = Math.max(t.maxPendingBytes, t.receivedBytes - t.writtenBytes);
      return;
    }
    const slot = t.controls[direction][f.type];
    if (f.type === 'file-accept' || f.type === 'file-ack') {
      const accept = f.type === 'file-accept';
      if (accept && t.accepted) return fail('duplicate');
      if (!accept && !t.accepted) return fail('order');
      const bytes = t[t.direction + 'Bytes'];
      if (!safe(f.writtenBytes) || !safe(f.sendLimitBytes) || f.writtenBytes > bytes || f.writtenBytes < t.writtenBytes
        || (v5 && f.sendLimitBytes < t.sendLimitBytes) || f.sendLimitBytes < bytes || f.sendLimitBytes - f.writtenBytes > 32 * MiB
        || (v5 && f.sendLimitBytes > t.sizeBytes)) return fail('credit');
      if (!accept && f.writtenBytes === t.writtenBytes && f.sendLimitBytes === t.sendLimitBytes) replay();
      t.accepted = true; t.writtenBytes = f.writtenBytes; t.sendLimitBytes = f.sendLimitBytes;
      t.maxCreditBytes = Math.max(t.maxCreditBytes, f.sendLimitBytes - f.writtenBytes);
      if (slot.last) t.maxAckIntervalMs = Math.max(t.maxAckIntervalMs ?? 0, atMs - slot.last.atMs);
    } else if (f.type === 'file-end' || f.type === 'file-delivered') {
      const finish = f.type === 'file-end';
      if (!t.accepted || finish === Boolean(t.ended) || t.writtenBytes !== t.sizeBytes) return fail('order');
      if (f.sizeBytes !== t.sizeBytes || (!finish && t.ended !== f.sha256)) return fail('digest');
      if (finish) t.ended = f.sha256; else t.terminal = f.type;
    } else if (f.type === 'file-reject' || f.type === 'file-cancel') {
      if (v5 && f.type === 'file-reject' && t.accepted) return fail('order');
      t.terminal = f.type;
    } else if (f.type === 'file-window' && (!t.accepted || t.ended)) return fail('order');
    const value = { atMs, version: f.version };
    for (const key of ['sizeBytes', 'chunkBytes', 'writtenBytes', 'sendLimitBytes', 'windowBytes']) if (safe(f[key])) value[key] = f[key];
    if (typeof f.sha256 === 'string' && /^[0-9a-f]{64}$/.test(f.sha256)) value.sha256 = f.sha256;
    slot.count++; slot.first ??= value; slot.last = value;
  }
  return { record, sides };
}

import assert from 'node:assert/strict';
import path from 'node:path';

export function measurementOptions(smoke, env = process.env) {
  const mode = env.TRANSFER_MEASURE_MODE ?? 'dist';
  const direction = env.TRANSFER_MEASURE_DIRECTION ?? 'forward';
  const sizeBytes = smoke ? 16 * 1024 ** 2 : Number(env.TRANSFER_MEASURE_BYTES ?? 20_000_000_000);
  assert.ok(['forward', 'reverse'].includes(direction));
  assert.ok(['dist', 'minimal', 'full'].includes(mode));
  assert.ok(!smoke || !env.TRANSFER_MEASURE_BYTES, 'Smoke always uses 16 MiB');
  assert.ok(Number.isSafeInteger(sizeBytes) && sizeBytes >= 16 * 1024 ** 2 && sizeBytes <= 20_000_000_000);
  const guestSocket = env.TRANSFER_MEASURE_GUEST;
  const background = env.TRANSFER_MEASURE_BACKGROUND === '1';
  const control = env.TRANSFER_MEASURE_CONTROL === '1';
  for (const value of [env.TRANSFER_MEASURE_BACKGROUND, env.TRANSFER_MEASURE_CONTROL])
    assert.ok(value === undefined || ['0', '1'].includes(value));
  if (guestSocket) {
    assert.equal(env.TRANSFER_MEASURE_NETWORK, 'natural');
    assert.ok(smoke || sizeBytes === 1_000_000_000, 'Explicit LAN size required');
    assert.ok(!background, 'Background control uses two local browsers');
  } else assert.equal(env.TRANSFER_MEASURE_NETWORK, undefined, 'A LAN run requires its guest');
  return { mode, direction, sizeBytes, guestSocket, background, control, requiredBytes: 2 * sizeBytes + 5 * 1024 ** 3 };
}

// The minimal and full builds are byte-identical. Only full installs the
// optional aggregation callbacks. Neither variant replaces a transport or sink.
export function observeDownloadStages(file, source, anchors) {
  const name = path.basename(file);
  function insert(label, needle, before = '', after = '') {
    assert.equal(source.split(needle).length, 2, name + ' ' + label);
    source = source.replace(needle, () => before + needle + after);
    anchors.push(name + '/' + label);
  }
  function timed(key, statement, bytes = '0', extra = '') {
    const start = 'observed' + key;
    insert(key, statement, 'const ' + start + ' = window.__downloadCost && performance.now(); ',
      ' window.__downloadCost?.(t.offer.transferId, "' + key + '", performance.now() - ' + start + ', ' + bytes + ');' + extra);
  }
  if (name === 'file-session.ts') {
    // adapt() resets waitAtMs at every sampling boundary. Keep the initial
    // timestamp for the whole wait without changing the product counters.
    insert('wait-start', 't.waitReason = reason; t.waitAtMs = performance.now();', '', ' const observedWaitStart = t.waitAtMs;');
    insert('wait', "if (t.waitReason === 'credit') t.creditWaitMs += elapsed;", '',
      ' window.__downloadCost?.(t.offer.transferId, yieldTask ? "yield" : t.sentBytes === t.offer.sizeBytes ? "finalAck" : t.waitReason ?? "readWait", performance.now() - observedWaitStart);');
    insert('read-start', "const operation = track(t, 'read',", 'const observedRead = window.__downloadCost && performance.now(); ');
    insert('read-end', 't.nextRead = new Uint8Array(buffer);', '',
      ' window.__downloadCost?.(t.offer.transferId, "read", performance.now() - observedRead, length);');
    insert('encode', 'wire ??= encodeFileChunk(t.offer.transferId, t.sentBytes, bytes);',
      'const observedEncode = window.__downloadCost && !wire ? performance.now() : null; ',
      ' if (observedEncode !== null) window.__downloadCost(t.offer.transferId, "encode", performance.now() - observedEncode, length);');
    timed('sourceHash', 't.hash.update(t.sentBytes, bytes);', 'length');
    timed('receiveHash', 't.hash.update(t.writtenBytes, bytes);', 'length');
    timed('sourceFinish', 't.digest = t.hash.finish();');
    timed('verify', 't.digest = t.hash.finish(frame.sha256);');
    timed('sinkWrite', 'await t.sink!.write(t.writtenBytes, bytes);', 'length',
      ' window.__downloadBoundary(t.offer.transferId, "writtenAtMs", t.writtenBytes + length);');
    timed('sinkClose', 'const delivered = await t.sink!.close();', '0',
      ' window.__downloadBoundary(t.offer.transferId, "closedAtMs", delivered.sizeBytes);');
    for (const change of ['t.queueBytes += chunk.bytes.byteLength;', 't.queueBytes -= length;']) {
      insert(change, change, '', ' window.__downloadQueue?.(t.offer.transferId, t.queueBytes);');
    }
  } else if (name === 'file-download.ts') {
    insert('consumed', 'await waitFor(consumption, signal); active();', '', ' window.__downloadConsumed();');
  } else if (name === 'file-resources.ts') {
    for (const change of ['usedBytes += bytes;', 'usedBytes += nextBytes - reservedBytes;']) {
      insert(change, change, '', ' window.__downloadBudget?.(usedBytes);');
    }
  } else if (name === 'transfer-view.ts') {
    insert('progress', 'function updateFileRow(row: HTMLElement, file: FileView): void {', '', ' window.__downloadUi?.(file);');
  } else if (name === 'file-receiver.ts') {
    insert('intent', 'active.add(attempt); publish(source);', '', ' window.__downloadIntent(attempt.intentId);');
  }
  return source;
}

export function receiverTiming(bytes, save, transfer, request, mode) {
  const receive = transfer.controls.received, send = transfer.controls.sent;
  const points = { click: save.clickAtMs, writer: save.writerAtMs, request: request.atMs, register: save.registerAtMs,
    offer: receive['file-offer'].first.atMs, accept: send['file-accept'].first.atMs, first: transfer.receivedFirstAtMs,
    last: transfer.receivedLastAtMs, write: mode === 'dist' ? save.lastWriteAtMs : transfer.writtenAtMs,
    ack: send['file-ack'].last.atMs, end: receive['file-end'].last.atMs, closing: save.closingAtMs,
    writerClosed: save.closedAtMs, close: mode === 'dist' ? save.releaseAtMs : transfer.closedAtMs,
    delivered: send['file-delivered'].last.atMs };
  // Preparation and the request overlap. Neither has to finish before the other starts.
  function ordered(...keys) {
    let previous = 0;
    for (const key of keys) {
      assert.ok(Number.isFinite(points[key]) && points[key] >= previous, 'Receiver clock at ' + key);
      previous = points[key];
    }
  }
  ordered('click', 'writer', 'register', 'accept');
  if (mode !== 'dist') {
    points.intent = save.intentAtMs; points.consumed = save.consumedAtMs;
    ordered('click', 'intent', 'writer', 'register', 'consumed', 'accept');
  }
  ordered('click', 'request', 'offer', 'accept', 'first', 'last', 'write', 'ack', 'end', 'closing', 'writerClosed', 'close', 'delivered');
  assert.equal(save.writtenBytes, bytes); assert.equal(transfer.receivedBytes, bytes);
  assert.equal(transfer.writtenBytes, bytes);
  const totalMs = points.close - points.click, payloadMs = points.write - points.first;
  assert.ok(totalMs > 0);
  return { clock: 'receiver performance.now()', boundary: mode === 'dist' ? 'native write resolution / releaseLock after writer.close' : 'session sink.write / sink.close resolved',
    points, totalMs, payloadMs, prepareMs: mode === 'dist' ? null : points.consumed - points.intent,
    clickToAcceptMs: points.accept - points.click, requestToOfferMs: points.offer - points.request,
    acceptToFirstMs: points.first - points.accept, lastToWriteMs: points.write - points.last, writeToEndMs: points.end - points.write,
    closeMs: points.close - points.closing, finishMs: points.close - points.write,
    totalMBps: bytes / totalMs / 1000, payloadMBps: payloadMs > 0 ? bytes / payloadMs / 1000 : null };
}

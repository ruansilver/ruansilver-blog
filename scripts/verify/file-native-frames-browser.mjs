import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';

// Test-only snapshots keep public handles readable after a file channel stops.
// The listener is installed AFTER the production receive handler, so its state
// describes this frame's synchronous handling, before a response crosses back.
function observeOwner(memberId) {
  const s = window.catalogFixture, catalog = s.rtc.files.catalog(memberId);
  s.catalogs.set(memberId, catalog);
  const generations = s.rtc.files.generations(memberId);
  const channel = s.channels.find(c => c.label === 'transfer-file-v1' && c.readyState === 'open'
    && c.remoteGeneration === generations.remote);
  if (!channel) throw new Error('Current native file channel missing');
  s.frameOwner = { channel, generations, catalog, probes: [] };
  s.frameState = () => ({ generations, ready: s.rtc.files.ready(memberId), channelState: channel.readyState,
    local: catalog.localSources, remote: catalog.remoteSources, busy: catalog.busy,
    requests: [...s.requests.values()], receiving: [...s.receiving.values()], active: [...s.active.values()],
    reservedBytes: window.catalogModule.fileResources.usedBytes,
    timers: [...s.timers.values()].map(t => t.ms).sort(), iframes: document.querySelectorAll('iframe').length,
    received: s.received.length, changed: s.changes.length, requestChanged: s.requestChanges.length,
    capabilities: s.capabilities.length, stopped: s.stopped.length, transfers: s.transfers.length,
    errors: s.errors });
  channel.addEventListener('message', event => {
    if (typeof event.data !== 'string' || event.data !== s.expectedProbeWire) return;
    s.frameOwner.probes.push({ wire: event.data, trusted: event.isTrusted, atMs: performance.now(),
      channelIndex: s.channels.indexOf(channel), state: s.frameState(),
      capability: s.capabilities.filter(e => e.memberId === memberId).at(-1),
      sent: s.frames.filter(e => e.direction === 'send').slice(s.probeSentStart) });
  });
}

export async function verifyFileNativeFrames({ pages, report, check }) {
  const pair = pages.slice(0, 2), other = index => index === 0 ? 'b' : 'a';
  report.cases = [];
  const states = () => Promise.all(pair.map(page => page.evaluate(() => window.catalogFixture.frameState())));
  const generations = () => Promise.all(pair.map((page, index) => page.evaluate(memberId =>
    window.catalogFixture.rtc.files.generations(memberId), other(index))));
  const sentFrame = (index, type, fields = {}) => pair[index].evaluate(({ type, fields }) =>
    window.catalogFixture.frames.findLast(e => e.direction === 'send' && e.frame.type === type
      && Object.entries(fields).every(([key, value]) => e.frame[key] === value))?.frame, { type, fields });
  async function idle(bytes = 65536) {
    for (const page of pair) await page.waitForFunction(bytes => { const s = window.catalogFixture;
      return window.catalogModule.fileResources.usedBytes === bytes && s.active.size === 0
        && s.requests.size === 0 && s.receiving.size === 0 && s.timers.size === 0;
    }, bytes);
  }
  async function publish(index, size = 131089) {
    const source = await pair[index].evaluate(({ memberId, size }) => window.catalogFixture.payload(memberId, size),
      { memberId: other(index), size });
    assert.ok(source);
    await pair[index].waitForFunction(source => window.catalogFixture.changes.some(e => e.operation === 'add'
      && e.state === 'acknowledged' && e.source.sourceId === source.sourceId), source);
    return source;
  }
  async function request(index, source) {
    const intent = await pair[index].evaluate(({ memberId, source }) => window.catalogFixture.rtc.files.content(memberId).request(source),
      { memberId: other(index), source });
    assert.ok(intent);
    await pair[1 - index].waitForFunction(id => window.catalogFixture.requests.has(id), intent.requestId);
    return intent;
  }
  async function close(index, source) {
    assert.equal(await pair[index].evaluate(({ memberId, source }) => window.catalogFixture.rtc.files.catalog(memberId).close(source),
      { memberId: other(index), source }), true);
    await pair[index].waitForFunction(source => window.catalogFixture.changes.some(e => e.operation === 'close'
      && e.state === 'acknowledged' && e.source.sourceId === source.sourceId), source);
  }
  async function seed() {
    for (const page of pair) await page.evaluate(() => { window.catalogFixture.holdOffers = true; });
    const closedSource = await publish(0, 17);
    const rejected = await request(1, closedSource);
    assert.equal(await pair[0].evaluate(request => window.catalogFixture.rtc.files.content('b').reject(request, 'unavailable'), rejected), true);
    await pair[1].waitForFunction(id => window.catalogFixture.requestChanges.some(e => e.state === 'rejected'
      && e.request.requestId === id), rejected.requestId);
    const consumed = await request(1, closedSource);
    await pair[1].evaluate(request => window.catalogFixture.rtc.files.content('a').cancel(request), consumed);
    await idle();
    await close(0, closedSource);
    const sources = [await publish(0), await publish(1, 131107)];
    const intents = [await request(0, sources[1]), await request(1, sources[0])];
    return { closedSource, sources, intents, consumed, rejected, generations: await generations(),
      add: await sentFrame(0, 'file-source-add', { sourceId: sources[0].sourceId }),
      oldAdd: await sentFrame(0, 'file-source-add', { sourceId: closedSource.sourceId }),
      close: await sentFrame(0, 'file-source-close', { sourceId: closedSource.sourceId }),
      ack: await sentFrame(1, 'file-source-ack', { sourceGeneration: sources[0].sourceGeneration }),
      reject: await sentFrame(0, 'file-source-reject', { requestId: rejected.requestId }),
      cancel: await sentFrame(1, 'file-source-cancel', { requestId: consumed.requestId }) };
  }
  async function replace() {
    const before = await states();
    for (const index of [0, 1]) await pair[index].evaluate(memberId => { const s = window.catalogFixture;
      s.releaseWrites(true); s.rtc.members(s.members.filter(m => m.memberId !== memberId));
    }, other(index));
    await idle(32768);
    for (const page of pair) await page.waitForFunction(() => window.catalogFixture.frameOwner.channel.readyState === 'closed');
    for (const page of [...pair].reverse()) await page.evaluate(() => { const s = window.catalogFixture; s.rtc.members(s.members); });
    for (const index of [0, 1]) {
      await pair[index].waitForFunction(memberId => window.catalogFixture.rtc.files.ready(memberId), other(index));
      await pair[index].evaluate(observeOwner, other(index));
    }
    const after = await states();
    for (const index of [0, 1]) {
      assert.notEqual(after[index].generations.local, before[index].generations.local);
      assert.notEqual(after[index].generations.remote, before[index].generations.remote);
      assert.equal(after[index].local.length, 0); assert.equal(after[index].remote.length, 0);
    }
    return { before, after };
  }
  async function offer(current) {
    await pair[1].evaluate(() => { const s = window.catalogFixture; s.holdWrites = true; s.binaryBefore = s.receivedBinaryBytes; });
    const transferId = await pair[0].evaluate(request => { const s = window.catalogFixture;
      return s.rtc.files.content('b').offer(s.files.get(request.sourceId), request);
    }, current.intents[1]);
    await pair[1].waitForFunction(() => window.catalogFixture.gates.size === 1);
    // Stabilize the authorized initial window before comparing callback/state counts.
    await pair[1].waitForFunction(transferId => { const s = window.catalogFixture;
      const accept = s.frames.find(e => e.direction === 'send' && e.frame.type === 'file-accept' && e.frame.transferId === transferId)?.frame;
      const offer = s.frames.find(e => e.direction === 'receive' && e.frame.type === 'file-offer' && e.frame.transferId === transferId)?.frame;
      return accept && offer && s.receivedBinaryBytes >= s.binaryBefore
        + Math.min(offer.sizeBytes, Math.floor(accept.sendLimitBytes / offer.chunkBytes) * offer.chunkBytes);
    }, transferId);
    return sentFrame(0, 'file-offer', { transferId });
  }
  async function textBothWays(label) {
    const receipts = [];
    for (const index of [0, 1]) {
      const message = await pair[index].evaluate(label => window.catalogFixture.rtc.sendText(label).message, label);
      assert.ok(message); assert.equal(message.recipients.length, 2);
      await pair[index].waitForFunction(id => window.catalogFixture.sent.some(e => e.id === id
        && e.recipients.length === 2 && e.recipients.every(r => r.status === 'confirmed')), message.id);
      for (const receiver of [1 - index, 2]) {
        await pages[receiver].waitForFunction(id => window.catalogFixture.text.some(e => e.id === id), message.id);
        await pages[receiver].evaluate(() => window.catalogFixture.rtc.textReads.capture());
      }
      await pair[index].waitForFunction(message => message.recipients.every(recipient => window.catalogFixture.reads?.some(e =>
        e.sequence === message.sequence && e.memberId === recipient.memberId && e.peerConnectionId === recipient.peerConnectionId)), message);
      receipts.push(await pair[index].evaluate(message => { const s = window.catalogFixture;
        return { message, ack: s.sent.findLast(e => e.id === message.id), reads: s.reads.filter(e => e.sequence === message.sequence
          && message.recipients.some(r => r.memberId === e.memberId && r.peerConnectionId === e.peerConnectionId)) };
      }, message));
    }
    return receipts;
  }
  const thirdState = () => Promise.all(pages.map(page => page.evaluate(() => { const s = window.catalogFixture;
    return Object.fromEntries(s.ids.filter(id => id !== s.selfId && (id === 'c' || s.selfId === 'c')).map(id =>
      [id, { generations: s.rtc.files.generations(id), ready: s.rtc.files.ready(id),
        local: s.catalogs.get(id).localSources, remote: s.catalogs.get(id).remoteSources }]));
  })));
  await pages[2].evaluate(() => window.catalogFixture.batch('a', 1));
  await pages[2].waitForFunction(() => window.catalogFixture.jobs.get('a')?.confirmed === 1);
  const third = await thirdState();
  for (const index of [0, 1]) await pair[index].evaluate(observeOwner, other(index));
  const old = await seed(); old.offer = await offer(old);
  await pair[0].evaluate(transferId => window.catalogFixture.rtc.files.cancel('b', transferId), old.offer.transferId);
  await pair[1].evaluate(() => window.catalogFixture.releaseWrites(true));
  await pair[1].waitForFunction(() => window.catalogFixture.active.size === 0);
  old.fileCancel = await sentFrame(0, 'file-cancel', { transferId: old.offer.transferId });
  report.retired = old;

  // sender 0 = a -> b (catalog/offer); sender 1 = b -> a (ACK/request).
  const cases = [
    { name: 'duplicate-ack', sender: 1, frame: c => c.ack },
    { name: 'closed-source-old-add', sender: 0, frame: c => c.oldAdd, ack: true },
    { name: 'closed-source-old-close', sender: 0, frame: c => c.close, ack: true },
    { name: 'current-request-repeat', sender: 1, frame: c => c.intents[1] },
    { name: 'consumed-request-preserves-new-wait', sender: 1, frame: c => c.consumed },
    { name: 'consumed-reject-preserves-new-wait', sender: 0, frame: c => c.reject },
    { name: 'consumed-cancel-preserves-new-wait', sender: 1, frame: c => c.cancel },
    { name: 'future-catalog-ack', sender: 1, frame: c => ({ ...c.ack, catalogSequence: c.ack.catalogSequence + 1 }), invalid: true },
    { name: 'next-catalog-mutated-metadata', sender: 0, frame: c => ({ ...c.add, catalogSequence: c.add.catalogSequence + 1, name: 'mutated.bin' }), invalid: true },
    { name: 'next-catalog-reuses-closed-sequence', sender: 0, frame: c => ({ ...c.oldAdd, catalogSequence: c.add.catalogSequence + 1 }), invalid: true },
    { name: 'catalog-sequence-gap', sender: 0, frame: c => ({ ...c.add, catalogSequence: c.add.catalogSequence + 2 }), invalid: true },
    { name: 'current-request-mutated-identity', sender: 1, frame: c => ({ ...c.intents[1], requestId: randomUUID() }), invalid: true },
    { name: 'current-request-mutated-metadata', sender: 1, frame: c => ({ ...c.intents[1], name: 'mutated.bin' }), invalid: true },
    { name: 'future-request-reject', sender: 0, frame: c => ({ ...c.intents[1], type: 'file-source-reject', requestSequence: c.intents[1].requestSequence + 1, reason: 'unavailable' }), invalid: true },
    { name: 'future-request-cancel', sender: 1, frame: c => ({ ...c.intents[1], type: 'file-source-cancel', requestSequence: c.intents[1].requestSequence + 1 }), invalid: true },
    { name: 'new-request-metadata', sender: 1, frame: c => ({ ...c.intents[1], requestSequence: c.intents[1].requestSequence + 1, requestId: randomUUID(), name: 'mutated.bin' }), reject: 'metadata' },
    { name: 'new-request-closed-source', sender: 1, frame: c => ({ ...c.consumed, requestSequence: c.intents[1].requestSequence + 1, requestId: randomUUID() }), reject: 'unavailable' },
    { name: 'new-request-while-waiting', sender: 1, frame: c => ({ ...c.intents[1], requestSequence: c.intents[1].requestSequence + 1, requestId: randomUUID() }), reject: 'busy' },
    { name: 'retired-generation-add', sender: 0, frame: () => old.add, invalid: true },
    { name: 'retired-generation-close', sender: 0, frame: () => old.close, invalid: true },
    { name: 'retired-generation-ack', sender: 1, frame: () => old.ack, invalid: true },
    { name: 'retired-source-generation-request', sender: 1, frame: c => ({ ...c.intents[1], sourceGeneration: old.sources[0].sourceGeneration }), invalid: true },
    { name: 'retired-request-generation-request', sender: 1, frame: c => ({ ...c.intents[1], requestGeneration: old.intents[1].requestGeneration }), invalid: true },
    { name: 'retired-generation-request', sender: 1, frame: () => old.intents[1], invalid: true },
    { name: 'retired-generation-reject', sender: 0, frame: () => old.reject, invalid: true },
    { name: 'retired-generation-source-cancel', sender: 1, frame: () => old.cancel, invalid: true },
    { name: 'retired-generation-offer', sender: 0, frame: () => old.offer, invalid: true },
    { name: 'retired-transfer-cancel', sender: 0, active: true, frame: () => old.fileCancel },
    { name: 'offer-without-matching-intent', sender: 0, frame: c => ({ ...c.intents[1], type: 'file-offer', transferId: randomUUID(), requestId: randomUUID(), chunkBytes: old.offer.chunkBytes }), offerReject: 'declined' },
    { name: 'current-offer-repeat', sender: 0, active: true, frame: c => c.offer },
    { name: 'current-offer-mutated-identity', sender: 0, active: true, frame: c => ({ ...c.offer, requestId: randomUUID() }), invalid: true },
    { name: 'retired-offer-while-current-incoming', sender: 0, active: true, frame: () => old.offer, offerReject: 'busy' },
  ];
  for (const scenario of cases) {
    const result = { name: scenario.name, replacement: await replace() }; report.cases.push(result);
    const current = await seed(); result.current = current;
    if (scenario.active) current.offer = await offer(current);
    const frame = scenario.frame(current), wire = JSON.stringify(frame), receiver = 1 - scenario.sender;
    assert.ok(frame); assert.ok(Buffer.byteLength(wire) <= 2048);
    result.before = await states();
    await pair[receiver].evaluate(wire => { const s = window.catalogFixture;
      s.expectedProbeWire = wire; s.probeSentStart = s.frames.filter(e => e.direction === 'send').length;
    }, wire);
    result.send = await pair[scenario.sender].evaluate(wire => { const s = window.catalogFixture, owner = s.frameOwner;
      s.probeReceiveStart = s.frames.length;
      const evidence = { wire, readyState: owner.channel.readyState, generations: owner.generations,
        channelIndex: s.channels.indexOf(owner.channel), atMs: performance.now() };
      owner.channel.send(wire); return { ...evidence, returned: true };
    }, wire);
    await pair[receiver].waitForFunction(() => window.catalogFixture.frameOwner.probes.length === 1);
    result.receive = await pair[receiver].evaluate(() => window.catalogFixture.frameOwner.probes[0]);
    assert.equal(result.send.readyState, 'open'); assert.equal(result.send.returned, true);
    assert.equal(result.receive.wire, wire); assert.equal(result.receive.trusted, true);
    assert.deepEqual(result.send.generations, current.generations[scenario.sender]);
    if (scenario.invalid) {
      assert.equal(result.receive.capability.ready, false); assert.equal(result.receive.capability.reason, 'invalid-frame');
      assert.equal(result.receive.state.ready, false);
      assert.equal(result.receive.state.local.length, 0); assert.equal(result.receive.state.remote.length, 0);
      assert.deepEqual(result.receive.state.requests, []); assert.deepEqual(result.receive.state.receiving, []);
      result.outcome = 'target-invalid-frame';
    } else {
      assert.deepEqual(result.receive.state, result.before[receiver]);
      if (scenario.reject || scenario.offerReject) {
        const type = scenario.reject ? 'file-source-reject' : 'file-reject';
        result.rejection = result.receive.sent.find(e => e.frame.type === type)?.frame;
        assert.equal(result.rejection?.reason, scenario.reject ?? scenario.offerReject);
        if (scenario.reject) {
          const { type: _type, reason: _reason, ...identity } = result.rejection;
          const { type: _requestType, ...expected } = frame;
          assert.deepEqual(identity, expected);
        } else assert.equal(result.rejection.transferId, frame.transferId);
        result.outcome = `target-reject-${scenario.reject ?? scenario.offerReject}`;
      } else result.outcome = 'idempotent';
      if (scenario.ack) assert.equal(result.receive.sent.find(e => e.frame.type === 'file-source-ack')?.frame.catalogSequence, current.add.catalogSequence);
    }
    result.responses = [];
    for (const sent of result.receive.sent) {
      const responseWire = JSON.stringify(sent.frame);
      await pair[scenario.sender].waitForFunction(wire => { const s = window.catalogFixture;
        return s.frames.slice(s.probeReceiveStart).some(e => e.direction === 'receive' && JSON.stringify(e.frame) === wire);
      }, responseWire);
      const received = await pair[scenario.sender].evaluate(wire => { const s = window.catalogFixture;
        return s.frames.slice(s.probeReceiveStart).findLast(e => e.direction === 'receive' && JSON.stringify(e.frame) === wire);
      }, responseWire);
      assert.equal(received.trusted, true); result.responses.push(received);
    }
    if (scenario.invalid || scenario.reject) {
      // A forged new request has no corresponding local intent. Its valid reject
      // therefore closes the SENDING page; preserve that causal distinction.
      if (scenario.reject) {
        await pair[scenario.sender].waitForFunction(memberId => window.catalogFixture.capabilities.some(e =>
          e.memberId === memberId && !e.ready && e.reason === 'invalid-frame'), other(scenario.sender));
        result.senderStateGap = 'Injected sequence was never admitted by sender content.request; reply fails sender validation';
      }
      for (const page of pair) await page.evaluate(() => window.catalogFixture.releaseWrites(true));
      for (const page of pair) await page.waitForFunction(() => window.catalogFixture.frameOwner.channel.readyState === 'closed');
      await idle(32768);
      result.after = await states();
      result.capabilities = await Promise.all(pair.map((page, index) => page.evaluate(memberId => window.catalogFixture.capabilities
        .filter(e => e.memberId === memberId).at(-1), other(index))));
      assert.equal(result.capabilities[scenario.reject ? scenario.sender : receiver].reason, 'invalid-frame');
      assert.equal(result.capabilities[scenario.reject ? receiver : scenario.sender].reason, 'channel-closed');
      for (const state of result.after) {
        assert.equal(state.reservedBytes, 32768); assert.equal(state.active.length, 0);
        assert.equal(state.local.length, 0); assert.equal(state.remote.length, 0); assert.deepEqual(state.timers, []);
      }
    } else {
      await pair[scenario.sender].waitForFunction(() => window.catalogFixture.frameOwner.channel.bufferedAmount === 0);
      result.after = await states(); assert.deepEqual(result.after, result.before);
      if (scenario.active) {
        await pair[1].evaluate(() => window.catalogFixture.releaseWrites(true));
        for (const page of pair) await page.waitForFunction(id => window.catalogFixture.transfers.some(e => e.transferId === id
          && e.state === 'delivered'), current.offer.transferId);
        result.delivery = await pair[1].evaluate(id => window.catalogFixture.deliveries.find(e => e.transferId === id), current.offer.transferId);
        assert.equal(result.delivery.bytes, current.sources[0].sizeBytes);
        const expected = createHash('sha256').update(Uint8Array.from({ length: current.sources[0].sizeBytes },
          (_, i) => (i * 31 + Math.floor(i / 251)) & 255)).digest('hex');
        assert.equal(result.delivery.sha256, expected);
      }
      for (const index of [0, 1]) await pair[index].evaluate(({ memberId, request }) => window.catalogFixture.rtc.files.content(memberId).cancel(request),
        { memberId: other(index), request: current.intents[index] });
      await idle();
      for (const index of [0, 1]) await close(index, current.sources[index]);
      await idle();
    }
    result.text = await textBothWays(scenario.name);
    assert.deepEqual(await thirdState(), third);
    result.resources = await Promise.all(pages.map(page => page.evaluate(() => { const s = window.catalogFixture;
      return { selfId: s.selfId, reservedBytes: window.catalogModule.fileResources.usedBytes,
        active: s.active.size, requests: s.requests.size + s.receiving.size, timers: s.timers.size,
        iframes: document.querySelectorAll('iframe').length, errors: s.errors,
        openPeerConnections: s.peerConnections.filter(pc => pc.connectionState !== 'closed').length,
        openChannels: s.channels.filter(c => c.readyState !== 'closed').length };
    })));
    for (const [index, resource] of result.resources.entries()) {
      const failed = index < 2 && (scenario.invalid || scenario.reject);
      assert.equal(resource.reservedBytes, failed ? 32768 : 65536);
      assert.equal(resource.openPeerConnections, 2); assert.equal(resource.openChannels, failed ? 3 : 4);
      for (const key of ['active', 'requests', 'timers', 'iframes']) assert.equal(resource[key], 0);
      assert.deepEqual(resource.errors, []);
    }
    check(`native-frame-${scenario.name}-${result.outcome}-exact-text-and-third-peer-preserved`);
    for (const page of pair) await page.evaluate(() => window.catalogFixture.files.clear());
  }
  report.thirdPeer = third;
  report.untrustedFrames = await Promise.all(pages.map(page => page.evaluate(() => window.catalogFixture.frames
    .filter(e => e.direction === 'receive' && !e.trusted).length)));
  assert.deepEqual(report.untrustedFrames, [0, 0, 0]); assert.deepEqual(report.errors, []);
  check('all-injected-frames-arrived-trusted-over-current-native-channel');
}

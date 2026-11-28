import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

// These arrays are test evidence, not additional production owner state.
export async function verifyFileOwnerReplacement({ pages, report, check }) {
  const pair = pages.slice(0, 2);
  const other = index => index === 0 ? 'b' : 'a';
  report.rounds = [];
  async function publish(index, size) {
    const source = await pair[index].evaluate(({ memberId, size }) => {
      const s = window.catalogFixture, sourceId = crypto.randomUUID();
      const bytes = Uint8Array.from({ length: size }, (_, i) => (i * 31 + Math.floor(i / 251)) & 255);
      const file = new File([bytes], 'same-name.bin', { type: 'application/octet-stream' });
      s.files.set(sourceId, file);
      return s.rtc.files.catalog(memberId).publish({ sourceId, name: file.name, sizeBytes: size, mediaType: file.type });
    }, { memberId: other(index), size });
    assert.ok(source);
    await pair[index].waitForFunction(source => window.catalogFixture.changes.some(e => e.state === 'acknowledged'
      && e.operation === 'add' && e.source.sourceId === source.sourceId), source);
    await pair[1 - index].waitForFunction(({ memberId, source }) => window.catalogFixture.rtc.files.catalog(memberId)
      .remoteSources.some(e => e.sourceId === source.sourceId), { memberId: other(1 - index), source });
    return source;
  }
  async function idle() {
    for (const page of pages) await page.waitForFunction(() => { const s = window.catalogFixture;
      return window.catalogModule.fileResources.usedBytes === 65536 && s.active.size === 0
        && s.requests.size === 0 && s.receiving.size === 0 && s.timers.size === 0;
    });
  }
  async function request(index, source) {
    const intent = await pair[index].evaluate(({ memberId, source }) =>
      window.catalogFixture.rtc.files.content(memberId).request(source), { memberId: other(index), source });
    assert.ok(intent);
    return intent;
  }
  async function delivery(sender, source, intent) {
    for (const page of pair) await page.waitForFunction(intent => window.catalogFixture.transfers.some(e =>
      e.state === 'delivered' && e.catalogRequest?.requestId === intent.requestId), intent);
    const result = await pair[1 - sender].evaluate(intent => {
      const s = window.catalogFixture, transfer = s.transfers.find(e => e.state === 'delivered'
        && e.catalogRequest?.requestId === intent.requestId);
      return s.deliveries.find(e => e.transferId === transfer.transferId);
    }, intent);
    const expected = createHash('sha256').update(Uint8Array.from({ length: source.sizeBytes },
      (_, i) => (i * 31 + Math.floor(i / 251)) & 255)).digest('hex');
    assert.equal(result.bytes, source.sizeBytes); assert.equal(result.sha256, expected);
    return result;
  }
  async function textBothWays() {
    const owners = [];
    for (const index of [0, 1]) {
      const message = await pair[index].evaluate(() => window.catalogFixture.rtc.sendText('same room, current owner').message);
      assert.ok(message);
      await pair[index].waitForFunction(id => window.catalogFixture.sent.some(e => e.id === id
        && e.recipients.every(r => r.status === 'confirmed')), message.id);
      const recipient = message.recipients.find(r => r.memberId === other(index));
      await pair[1 - index].waitForFunction(id => window.catalogFixture.text.some(e => e.id === id), message.id);
      await pair[1 - index].evaluate(() => window.catalogFixture.rtc.textReads.capture());
      await pair[index].waitForFunction(({ sequence, recipient }) => window.catalogFixture.reads?.some(e =>
        e.sequence === sequence && e.memberId === recipient.memberId && e.peerConnectionId === recipient.peerConnectionId),
      { sequence: message.sequence, recipient });
      owners.push({ sequence: message.sequence, ...recipient });
    }
    return owners;
  }
  async function waiting(sources) {
    for (const page of pair) await page.evaluate(() => { window.catalogFixture.holdOffers = true; });
    const intents = [await request(0, sources[1]), await request(1, sources[0])];
    for (const page of pair) await page.waitForFunction(() => window.catalogFixture.requests.size === 1
      && window.catalogFixture.receiving.size === 1);
    return intents;
  }
  async function probeOld(index, newRequest) {
    return pair[index].evaluate(async ({ memberId, newRequest }) => {
      const s = window.catalogFixture, old = s.retired;
      const view = () => ({ sources: s.catalogs.get(memberId).localSources, remote: s.catalogs.get(memberId).remoteSources,
        requests: [...s.requests.values()], receiving: [...s.receiving.values()], active: [...s.active.values()],
        received: s.received.length, changed: s.changes.length, requestChanged: s.requestChanges.length,
        stopped: s.stopped.length, capabilities: s.capabilities.length, transfers: s.transfers.length,
        sentFrames: s.frames.filter(e => e.direction === 'send').length,
        resources: window.catalogModule.fileResources.usedBytes });
      const before = view(), results = {};
      const attempt = (name, run) => { try { results[name] = run(); } catch (error) { results[name] = error.name; } };
      attempt('publish', () => old.catalog.publish({ sourceId: crypto.randomUUID(), name: 'same-name.bin', sizeBytes: 0, mediaType: '' }));
      attempt('closeOld', () => old.catalog.close(old.source));
      attempt('closeNew', () => old.catalog.close(s.catalogs.get(memberId).localSources[0]));
      attempt('requestOld', () => old.content.request(old.remoteSource));
      attempt('requestNew', () => old.content.request(s.catalogs.get(memberId).remoteSources[0]));
      attempt('offerOld', () => old.content.offer(old.file, old.remoteRequest));
      attempt('offerNew', () => old.content.offer(s.files.get(newRequest.sourceId), newRequest));
      attempt('rejectOld', () => old.content.reject(old.remoteRequest));
      attempt('rejectNew', () => old.content.reject(newRequest));
      attempt('cancelPending', () => old.catalog.cancelPending());
      const current = s.rtc.files.content(memberId);
      attempt('currentCloseOld', () => s.catalogs.get(memberId).close(old.source));
      attempt('currentRequestOld', () => current.request(old.remoteSource));
      attempt('currentOfferOld', () => current.offer(old.file, old.remoteRequest));
      attempt('currentRejectOld', () => current.reject(old.remoteRequest));
      await old.content.cancel(old.localRequest);
      await old.content.cancel(newRequest);
      await current.cancel(old.localRequest);
      await s.rtc.files.cancel(memberId, old.transferId);
      results.cancelPromises = 'resolved';
      attempt('closedNativeSend', () => old.channel.send(JSON.stringify(old.events[0])));
      // Explicit event-boundary injection: these are NOT network deliveries.
      for (const frame of old.events) old.channel.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(frame) }));
      for (const type of ['bufferedamountlow', 'close', 'error']) old.channel.dispatchEvent(new Event(type));
      return { results, before, after: view(), oldState: old.channel.readyState,
        oldSources: old.catalog.localSources.length + old.catalog.remoteSources.length,
        injected: old.events.map(e => e.type) };
    }, { memberId: other(index), newRequest });
  }
  function validateProbe(result) {
    for (const key of ['publish', 'closeOld', 'closeNew', 'requestOld', 'requestNew', 'offerOld', 'offerNew',
      'currentRequestOld', 'closedNativeSend'])
      assert.equal(result.results[key], 'InvalidStateError', key);
    assert.equal(result.results.currentOfferOld, result.before.active.some(e => e.direction === 'send') ? 'InvalidStateError' : 'DataError');
    for (const key of ['rejectOld', 'rejectNew', 'cancelPending', 'currentCloseOld', 'currentRejectOld'])
      assert.equal(result.results[key], false, key);
    assert.equal(result.results.cancelPromises, 'resolved');
    assert.equal(result.oldState, 'closed'); assert.equal(result.oldSources, 0);
    assert.deepEqual(result.after, result.before);
  }

  // A third native peer remains connected throughout all a/b replacements.
  await pages[2].evaluate(() => window.catalogFixture.batch('a', 1));
  await pages[2].waitForFunction(() => window.catalogFixture.jobs.get('a')?.confirmed === 1);
  const thirdBefore = await Promise.all(pages.map(page => page.evaluate(() => { const s = window.catalogFixture;
    return Object.fromEntries(s.ids.filter(id => id !== s.selfId && (id === 'c' || s.selfId === 'c'))
      .map(id => [id, s.rtc.files.generations(id)])); })));
  let previousTextOwners = await textBothWays();
  for (let round = 0; round < 6; round++) {
    const sender = round % 2, receiver = 1 - sender;
    for (const page of pair) await page.evaluate(() => { window.catalogFixture.holdOffers = false; });
    const oldSources = [await publish(0, 262161 + round), await publish(1, 262177 + round)];
    const oldIntent = await request(receiver, oldSources[sender]);
    const oldDelivery = await delivery(sender, oldSources[sender], oldIntent); await idle();
    const oldRequests = await waiting(oldSources);
    const oldGenerations = [];
    for (const index of [0, 1]) {
      oldGenerations.push(await pair[index].evaluate(({ memberId, transferId }) => {
        const s = window.catalogFixture, catalog = s.rtc.files.catalog(memberId), content = s.rtc.files.content(memberId);
        const generations = s.rtc.files.generations(memberId), source = catalog.localSources[0], remoteSource = catalog.remoteSources[0];
        const channel = s.channels.find(c => c.remoteGeneration === generations.remote && c.readyState === 'open');
        const localRequest = [...s.receiving.values()][0], remoteRequest = [...s.requests.values()][0].request;
        s.retired = { catalog, content, source, remoteSource, channel, localRequest, remoteRequest, transferId,
          file: s.files.get(source.sourceId), events: [
            { version: 5, type: 'file-source-ack', sourceGeneration: generations.local, catalogSequence: 1 },
            { version: 5, type: 'file-source-close', sourceGeneration: generations.remote, sourceId: remoteSource.sourceId,
              sourceSequence: remoteSource.sourceSequence, catalogSequence: 2 },
            { ...localRequest, type: 'file-source-reject', reason: 'unavailable' },
            { version: 5, type: 'file-cancel', transferId, reason: 'cancelled' },
          ] };
        return generations;
      }, { memberId: other(index), transferId: oldDelivery.transferId }));
    }
    for (const index of [0, 1]) await pair[index].evaluate(memberId => { const s = window.catalogFixture;
      s.rtc.members(s.members.filter(member => member.memberId !== memberId));
    }, other(index));
    for (const page of pair) await page.waitForFunction(() => { const s = window.catalogFixture;
      return s.retired.channel.readyState === 'closed' && s.retired.catalog.localSources.length === 0
        && s.retired.catalog.remoteSources.length === 0 && window.catalogModule.fileResources.usedBytes === 32768;
    });
    // The answerer exists before the fixed offerer sends new SDP. No signal or identity rewrite.
    for (const page of [...pair].reverse()) await page.evaluate(() => { const s = window.catalogFixture; s.rtc.members(s.members); });
    for (const index of [0, 1]) {
      await pair[index].waitForFunction(memberId => window.catalogFixture.rtc.files.ready(memberId), other(index));
      await pair[index].evaluate(memberId => { const s = window.catalogFixture; s.catalogs.set(memberId, s.rtc.files.catalog(memberId)); }, other(index));
    }
    const newSources = [await publish(0, 1048593 + round), await publish(1, 1048627 + round)];
    const intents = await waiting(newSources);
    const newGenerations = await Promise.all(pair.map((page, index) => page.evaluate(memberId =>
      window.catalogFixture.rtc.files.generations(memberId), other(index))));
    for (const index of [0, 1]) {
      assert.notEqual(newGenerations[index].local, oldGenerations[index].local);
      assert.notEqual(newGenerations[index].remote, oldGenerations[index].remote);
      assert.notEqual(newSources[index].sourceId, oldSources[index].sourceId);
      assert.equal(newSources[index].name, oldSources[index].name);
      assert.equal(newSources[index].sourceSequence, 1); assert.equal(intents[index].requestSequence, 1);
      assert.notEqual(intents[index].requestId, oldRequests[index].requestId);
    }
    const waitingProbes = [];
    for (const index of [0, 1]) { const result = await probeOld(index, intents[index]); validateProbe(result); waitingProbes.push(result); }
    await pair[receiver].evaluate(() => { const s = window.catalogFixture;
      s.holdWrites = true; s.binaryBefore = s.receivedBinaryBytes; });
    const transferId = await pair[sender].evaluate(({ memberId, intent }) => { const s = window.catalogFixture;
      return s.rtc.files.content(memberId).offer(s.files.get(intent.sourceId), intent);
    }, { memberId: other(sender), intent: intents[receiver] });
    await pair[receiver].waitForFunction(() => window.catalogFixture.gates.size === 1);
    const activeProbes = [];
    // Observe after all initially granted chunks have arrived so network progress
    // cannot be mistaken for a mutation caused by the stale calls under test.
    await pair[receiver].waitForFunction(transferId => { const s = window.catalogFixture;
      const offer = s.transfers.find(e => e.transferId === transferId && e.state === 'offered');
      const sent = s.frames.find(e => e.direction === 'send' && e.frame.type === 'file-accept' && e.frame.transferId === transferId)?.frame;
      const wire = s.frames.find(e => e.direction === 'receive' && e.frame.type === 'file-offer' && e.frame.transferId === transferId)?.frame;
      return offer && sent && wire && s.receivedBinaryBytes >= s.binaryBefore + Math.min(wire.sizeBytes, Math.floor(sent.sendLimitBytes / wire.chunkBytes) * wire.chunkBytes);
    }, transferId);
    for (const index of [0, 1]) { const result = await probeOld(index, intents[index]); validateProbe(result); activeProbes.push(result); }
    await pair[receiver].evaluate(() => window.catalogFixture.releaseWrites(true));
    const delivered = await delivery(sender, newSources[sender], intents[receiver]);
    await pair[sender].evaluate(({ memberId, intent }) => window.catalogFixture.rtc.files.content(memberId).cancel(intent),
      { memberId: other(sender), intent: intents[sender] });
    await idle();
    const textOwners = await textBothWays();
    for (const index of [0, 1]) {
      assert.ok(textOwners[index].peerConnectionId > previousTextOwners[index].peerConnectionId);
      assert.equal(textOwners[index].rtcGeneration, previousTextOwners[index].rtcGeneration);
    }
    previousTextOwners = textOwners;
    for (const index of [0, 1]) {
      assert.equal(await pair[index].evaluate(({ memberId, source }) => window.catalogFixture.rtc.files.catalog(memberId).close(source),
        { memberId: other(index), source: newSources[index] }), true);
      await pair[index].waitForFunction(source => window.catalogFixture.changes.some(e => e.operation === 'close'
        && e.state === 'acknowledged' && e.source.sourceId === source.sourceId), newSources[index]);
    }
    await idle();
    const resources = [];
    for (const index of [0, 1, 2]) {
      const sample = await pages[index].evaluate(() => { const s = window.catalogFixture;
        return { selfId: s.selfId, local: [...s.catalogs.values()].reduce((n, c) => n + c.localSources.length, 0),
          remote: [...s.catalogs.values()].reduce((n, c) => n + c.remoteSources.length, 0),
          pending: [...s.catalogs.values()].filter(c => c.busy).length, requests: s.requests.size + s.receiving.size,
          active: s.active.size, resources: window.catalogModule.fileResources.usedBytes, iframes: document.querySelectorAll('iframe').length,
          openChannels: s.channels.filter(c => c.readyState !== 'closed').length,
          openPeerConnections: s.peerConnections.filter(pc => pc.connectionState !== 'closed').length,
          timers: s.timers.size, errors: s.errors,
          third: Object.fromEntries(s.ids.filter(id => id !== s.selfId && (id === 'c' || s.selfId === 'c'))
            .map(id => [id, s.rtc.files.generations(id)])) };
      });
      assert.equal(sample.local, index === 2 ? 1 : 0); assert.equal(sample.remote, index === 0 ? 1 : 0);
      for (const field of ['pending', 'requests', 'active', 'iframes', 'timers']) assert.equal(sample[field], 0, field);
      assert.equal(sample.resources, 65536); assert.equal(sample.openChannels, 4); assert.equal(sample.openPeerConnections, 2);
      assert.deepEqual(sample.errors, []); assert.deepEqual(sample.third, thirdBefore[index]); resources.push(sample);
    }
    report.rounds.push({ round: round + 1, sender, oldSources, newSources, oldRequests, intents, oldGenerations, newGenerations,
      oldDelivery, delivered, waitingProbes, activeProbes, textOwners, resources });
    check(`native-owner-replacement-round-${round + 1}-same-room-stale-handles-events-SHA-text-and-resources`);
    for (const page of pair) await page.evaluate(() => { const s = window.catalogFixture;
      // Explicitly release test-only File/handle references; evidence stays in report.
      s.files.clear(); s.retired = null;
    });
  }
  const synthetic = await Promise.all(pages.map(page => page.evaluate(() => window.catalogFixture.frames
    .filter(e => e.direction === 'receive' && !e.trusted).length)));
  assert.deepEqual(synthetic, [48, 48, 0]);
  report.eventBoundary = { syntheticOldChannelFrames: synthetic, networkClaim: false,
    types: ['file-source-ack', 'file-source-close', 'file-source-reject', 'file-cancel'] };
  assert.equal(report.errors.length, 0);
  check('six-rounds-current-owner-counts-stable-third-peer-unchanged-no-UI-or-GC-claim');
}

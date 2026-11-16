import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

// These cases use the parent verifier's actual RTC, production owners and host
// sinks. A gate holds only the selected native I/O boundary.
export async function verifyRtcFileLifecycle({ check, group, getPages, ids, first, again, report }) {
  const observations = report.rtcLifecycle = [];
  async function waitReady() {
    await Promise.all(getPages().map(page => page.waitForFunction(() => {
      const s = window.fixture;
      return s.members.filter(id => id !== s.selfId).every(id => s.rtc.files.ready(id));
    })));
  }
  async function heldRequest(kind) {
    const sourceId = randomUUID();
    await first(0, 1, sourceId);
    const gateIndex = kind === 'read' ? 0 : 1;
    await getPages()[gateIndex].evaluate(kind => window.fixture.holdGate(kind), kind);
    await getPages()[1].evaluate(({ memberId, sourceId, sinkId }) => {
      const s = window.fixture;
      return s.owner.request(memberId, sourceId, s.sinkFactory(sinkId));
    }, { memberId: ids[0], sourceId, sinkId: randomUUID() });
    await getPages()[gateIndex].waitForFunction(kind => window.fixture.gates[kind]?.entered, kind);
    await getPages()[1].waitForFunction(memberId => ['opening', 'transferring', 'delivering']
      .includes(window.fixture.owner.getRequest(memberId)?.state), ids[0]);
    return { sourceId, gateIndex };
  }
  async function snapshot(page) {
    return page.evaluate(() => {
      const s = window.fixture;
      return { requests: s.requests, records: s.owner.records(), capabilities: s.capabilities,
        events: s.events, stats: s.stats, stopped: s.stopped, rootState: s.rootState,
        memberState: s.memberState, usedBytes: window.module.fileResources.usedBytes };
    });
  }
  for (const kind of ['opening', 'read', 'write', 'close']) {
    await check(`rtc-members-removal-awaits-${kind}-and-public-root-barriers`, async () => {
      await group();
      const { gateIndex } = await heldRequest(kind);
      const page = getPages()[gateIndex];
      await page.evaluate(memberId => {
        const s = window.fixture;
        s.rtc.members([]);
        s.memberState = s.rootState = 'pending';
        s.memberCleanup = s.owner.removeMember(memberId);
        void s.memberCleanup.then(() => { s.memberState = 'fulfilled'; }, () => { s.memberState = 'rejected'; });
        s.rootCleanup = s.rtc.dispose();
        s.sameRoot = s.rootCleanup === s.rtc.dispose();
        void s.rootCleanup.then(() => { s.rootState = 'fulfilled'; }, () => { s.rootState = 'rejected'; });
      }, ids[1 - gateIndex]);
      const held = await snapshot(page);
      // Release before asserting so a failed diagnosis cannot strand the runner.
      await page.evaluate(async kind => {
        const s = window.fixture;
        s.gates[kind].release();
        await Promise.allSettled([s.rootCleanup, s.memberCleanup]);
      }, kind);
      const done = await snapshot(page);
      assert.equal(held.rootState, 'pending');
      assert.equal(held.memberState, 'pending');
      assert.ok(held.usedBytes > 0);
      assert.equal(done.rootState, 'fulfilled');
      assert.equal(done.memberState, 'fulfilled');
      assert.equal(done.usedBytes, 0);
      assert.equal(await page.evaluate(() => window.fixture.sameRoot), true);
      observations.push({ action: 'remove', kind, held, done });
    });
    await check(`rtc-same-id-generation-replacement-isolates-late-${kind}`, async () => {
      await group();
      const { gateIndex, sourceId } = await heldRequest(kind);
      await Promise.all(getPages().map((page, index) => page.evaluate(({ remoteId, generation }) => {
        const s = window.fixture;
        s.oldChannels = [...s.channels];
        s.nextPeerIds.push(remoteId);
        s.rtc.members([{ memberId: remoteId, name: 'fixture', rtcGeneration: generation }]);
      }, { remoteId: ids[1 - index], generation: randomUUID() })));
      await waitReady();
      const source = randomUUID();
      const sourceIndex = 1 - gateIndex;
      await first(sourceIndex, gateIndex, source, 32769, 213);
      await again(sourceIndex, gateIndex, source, 32769, 213);
      const page = getPages()[gateIndex];
      const before = await Promise.all(getPages().map(snapshot));
      await page.evaluate(kind => window.fixture.gates[kind].release(), kind);
      await page.waitForFunction(() => window.fixture.stopped[0].state === 'fulfilled');
      await Promise.all(getPages().map(page => page.evaluate(() => {
        const s = window.fixture;
        for (const { channel } of s.oldChannels) {
          channel.dispatchEvent(new Event('close'));
          channel.dispatchEvent(new Event('bufferedamountlow'));
        }
        s.pcs[0].dispatchEvent(new Event('connectionstatechange'));
      })));
      const after = await Promise.all(getPages().map(snapshot));
      for (let index = 0; index < 2; index++) {
        assert.deepEqual(after[index].requests, before[index].requests);
        assert.deepEqual(after[index].records, before[index].records);
        assert.deepEqual(after[index].capabilities, before[index].capabilities);
        assert.deepEqual(after[index].events, before[index].events);
        assert.equal(after[index].records.some(record => record.sourceId === sourceId), false);
      }
      const oldOffer = await getPages()[0].evaluate(sourceId => window.fixture.controls.find(entry =>
        entry.direction === 'send' && entry.frame.type === 'file-offer' && entry.frame.sourceId === sourceId).frame, sourceId);
      await getPages()[0].evaluate(({ memberId, offer }) => window.fixture.rawSend(memberId,
        { ...offer, transferId: crypto.randomUUID() }), { memberId: ids[1], offer: oldOffer });
      await getPages()[1].waitForFunction(sourceId => window.fixture.controls.filter(entry => entry.direction === 'receive'
        && entry.frame.type === 'file-offer' && entry.frame.sourceId === sourceId).length >= 3, sourceId);
      assert.equal(await getPages()[1].evaluate(sourceId => window.fixture.owner.records()
        .some(record => record.sourceId === sourceId), sourceId), false);
      await again(sourceIndex, gateIndex, source, 32769, 213);
      observations.push({ action: 'replace', kind, before, after });
    });
  }
  await check('rtc-channel-stop-holds-prepared-opening-in-root-cleanup', async () => {
    await group();
    const { sourceId } = await heldRequest('opening');
    const page = getPages()[1];
    await page.evaluate(() => {
      const s = window.fixture;
      s.channels.find(entry => entry.channel.label === 'transfer-file-v1').channel.close();
    });
    await page.waitForFunction(() => window.fixture.stopped.length === 1);
    await page.evaluate(() => {
      const s = window.fixture;
      s.rootState = 'pending';
      s.rootCleanup = s.rtc.dispose();
      void s.rootCleanup.then(() => { s.rootState = 'fulfilled'; });
    });
    const held = await snapshot(page);
    await page.evaluate(async () => { const s = window.fixture; s.gates.opening.release(); await s.rootCleanup; });
    assert.equal(held.rootState, 'pending');
    assert.equal(held.records.some(record => record.sourceId === sourceId), false);
    observations.push({ action: 'channel-stop', held, done: await snapshot(page) });
  });
  await check('rtc-root-reentry-during-owner-revocation-keeps-one-barrier', async () => {
    await group();
    await heldRequest('opening');
    const page = getPages()[1];
    await page.evaluate(() => {
      const s = window.fixture;
      s.stopChanged = () => { s.reentrantRoot = s.rtc.dispose(); };
      s.rtc.members([]);
      s.rootState = 'pending';
      s.rootCleanup = s.rtc.dispose();
      s.sameRoot = s.rootCleanup === s.reentrantRoot;
      void s.rootCleanup.then(() => { s.rootState = 'fulfilled'; });
    });
    const held = await snapshot(page);
    await page.evaluate(async () => { const s = window.fixture; s.gates.opening.release(); await s.rootCleanup; });
    assert.equal(held.rootState, 'pending');
    assert.equal(held.stopped.length, 1);
    assert.equal(await page.evaluate(() => window.fixture.sameRoot), true);
    observations.push({ action: 'root-reentry', held, done: await snapshot(page) });
  });
  await check('rtc-offline-rebuild-keeps-late-old-opening-isolated', async () => {
    await group();
    await heldRequest('opening');
    await Promise.all(getPages().map((page, index) => page.evaluate(memberId => {
      window.fixture.rtc.members([{ memberId, isOnline: false, name: 'fixture' }]);
    }, ids[1 - index])));
    await getPages()[1].evaluate(() => window.fixture.channels.find(entry => entry.channel.label === 'transfer-text-v1').channel.close());
    await Promise.all(getPages().map((page, index) => page.waitForFunction(memberId => window.fixture.states[memberId] === 'failed', ids[1 - index])));
    await Promise.all(getPages().map((page, index) => page.evaluate(memberId => {
      const s = window.fixture;
      s.nextPeerIds.push(memberId);
      s.rtc.members([{ memberId, isOnline: true, name: 'fixture' }]);
    }, ids[1 - index])));
    await waitReady();
    const sourceId = randomUUID();
    await first(0, 1, sourceId, 32769, 215);
    await again(0, 1, sourceId, 32769, 215);
    const before = await snapshot(getPages()[1]);
    await getPages()[1].evaluate(() => window.fixture.gates.opening.release());
    await getPages()[1].waitForFunction(() => window.fixture.stopped[0].state === 'fulfilled');
    const after = await snapshot(getPages()[1]);
    assert.deepEqual(after.requests, before.requests);
    assert.deepEqual(after.records, before.records);
    assert.deepEqual(after.capabilities, before.capabilities);
    observations.push({ action: 'offline-rebuild', before, after });
  });
  await check('rtc-members-reentry-preserves-newest-generation-snapshot', async () => {
    await group();
    await Promise.all(getPages().map((page, index) => page.evaluate(({ memberId, generation, reenter }) => {
      const s = window.fixture;
      s.nextPeerIds.push(memberId);
      const members = [{ memberId, name: 'fixture', rtcGeneration: generation }];
      if (reenter) {
        s.stopChanged = () => { s.stopChanged = null; s.rtc.members(members); };
        s.rtc.members([]);
      } else s.rtc.members(members);
    }, { memberId: ids[1 - index], generation: randomUUID(), reenter: index === 1 })));
    await waitReady();
    await first(0, 1, randomUUID(), 32769, 214);
    const done = await Promise.all(getPages().map(snapshot));
    assert.ok(done.every(state => state.stopped.length === 1));
    observations.push({ action: 'members-reentry', done });
  });
  await check('rtc-terminal-reentry-captures-both-directions-from-old-owner', async () => {
    await group();
    const sourceId = randomUUID();
    await first(0, 1, sourceId);
    await getPages()[1].evaluate(() => window.fixture.holdGate('read'));
    const outbound = await getPages()[1].evaluate(memberId => {
      const s = window.fixture, sourceId = crypto.randomUUID();
      s.submit({ sourceId, targets: [memberId], sizeBytes: 262145 });
      return s.owner.dispatch.get(sourceId).targets[0].transferId;
    }, ids[0]);
    await getPages()[0].waitForFunction(id => window.fixture.events.some(event => event.transferId === id), outbound);
    await getPages()[0].evaluate(({ memberId, transferId }) => { void window.fixture.acceptFirst(memberId, transferId); },
      { memberId: ids[1], transferId: outbound });
    await getPages()[1].waitForFunction(() => window.fixture.gates.read.entered);
    await getPages()[1].evaluate(({ memberId, sourceId }) => {
      const s = window.fixture;
      s.holdGate('opening');
      s.owner.request(memberId, sourceId, s.sinkFactory(crypto.randomUUID()));
    }, { memberId: ids[0], sourceId });
    await getPages()[1].waitForFunction(memberId => window.fixture.owner.getRequest(memberId)?.state === 'opening', ids[0]);
    await getPages()[1].evaluate(() => {
      const s = window.fixture;
      s.transferChanged = event => {
        if (event.direction === 'receive' && event.state === 'cancelled') {
          s.transferChanged = null;
          s.rtc.members([]);
        }
      };
      s.rtc.members([]);
      s.gates.opening.release();
    });
    await getPages()[1].waitForFunction(() => window.fixture.stats.aborts >= 2);
    const held = await snapshot(getPages()[1]);
    await getPages()[1].evaluate(async () => {
      const s = window.fixture;
      s.gates.read.release();
      await s.rtc.dispose();
    });
    assert.equal(held.stopped[0].state, 'pending');
    observations.push({ action: 'terminal-reentry-bidirectional', held, done: await snapshot(getPages()[1]) });
  });
  await check('rtc-root-failure-waits-second-owner-held-read', async () => {
    await group({ count: 3 });
    const failed = randomUUID();
    await first(0, 1, failed);
    await getPages()[1].evaluate(() => { const s = window.fixture; s.holdGate('read'); });
    const oldSource = randomUUID();
    const transfer = await getPages()[1].evaluate(({ sourceId, memberId }) => {
      const s = window.fixture;
      s.submit({ sourceId, targets: [memberId], sizeBytes: 262145 });
      return s.owner.dispatch.get(sourceId).targets[0].transferId;
    }, { sourceId: oldSource, memberId: ids[2] });
    await getPages()[2].waitForFunction(transferId => window.fixture.events.some(event => event.transferId === transferId), transfer);
    await getPages()[2].evaluate(({ memberId, transferId }) => {
      void window.fixture.acceptFirst(memberId, transferId);
    }, { memberId: ids[1], transferId: transfer });
    await getPages()[1].waitForFunction(() => window.fixture.gates.read.entered);
    await getPages()[1].evaluate(({ memberId, sourceId }) => {
      const s = window.fixture;
      s.fault.expectedCleanupFailure = true;
      s.fault.abortFailure = true;
      const prepare = s.sinkFactory(crypto.randomUUID());
      s.owner.request(memberId, sourceId, async (...args) => {
        const sink = await prepare(...args);
        sink.write = async () => { throw new DOMException('Injected write failure', 'QuotaExceededError'); };
        return sink;
      });
    }, { memberId: ids[0], sourceId: failed });
    await getPages()[1].waitForFunction(() => window.fixture.errors.some(error => error.name === 'AbortCleanupError'));
    await getPages()[1].evaluate(() => {
      const s = window.fixture;
      s.rootState = 'pending';
      s.rootCleanup = s.rtc.dispose();
      void s.rootCleanup.then(() => { s.rootState = 'fulfilled'; }, error => { s.rootState = 'rejected'; s.rootError = error.name; });
    });
    const held = await snapshot(getPages()[1]);
    await getPages()[1].evaluate(async () => {
      const s = window.fixture; s.gates.read.release(); await Promise.allSettled([s.rootCleanup]);
    });
    assert.equal(held.rootState, 'pending');
    assert.equal(await getPages()[1].evaluate(() => window.fixture.rootState), 'rejected');
    assert.equal(await getPages()[1].evaluate(() => window.fixture.rootError), 'AbortCleanupError');
    observations.push({ action: 'cross-owner-failure', held, done: await snapshot(getPages()[1]) });
  });
}

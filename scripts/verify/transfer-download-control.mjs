import assert from 'node:assert/strict';

// Diagnostic only. Like the historical v2 layer A, use a fresh association
// and a discard receiver. No product signaling, hash, file I/O or UI work.
export async function measureOrderedChannel(endpoints, sizeBytes, highWaterBytes, lan) {
  const [source, target] = endpoints.map(e => e.page);
  async function negotiate({ offer, low }) {
    const pc = new RTCPeerConnection();
    const state = window.__orderedControl = { pc, received: 0 };
    if (offer) {
      pc.ondatachannel = event => {
        const dc = state.dc = event.channel;
        dc.binaryType = 'arraybuffer';
        dc.onmessage = ({ data }) => {
          if (data === 'probe') { dc.send('ready'); return; }
          state.first ??= performance.now();
          state.last = performance.now();
          state.received += data.byteLength;
        };
      };
      await pc.setRemoteDescription(offer);
    } else {
      const dc = state.dc = pc.createDataChannel('measurement-bytes', { ordered: true });
      dc.bufferedAmountLowThreshold = low;
    }
    await pc.setLocalDescription();
    if (pc.iceGatheringState !== 'complete') await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('ICE gathering timeout')), 20000);
      pc.onicegatheringstatechange = () => {
        if (pc.iceGatheringState === 'complete') { clearTimeout(timer); resolve(); }
      };
    });
    return pc.localDescription.toJSON();
  }
  const pairs = () => Promise.all(endpoints.map((e, i) => e.read(async expected => {
    const { pc, dc } = window.__orderedControl;
    const stats = await pc.getStats();
    const transport = [...stats.values()].find(s => s.selectedCandidatePairId);
    const pair = stats.get(transport.selectedCandidatePairId);
    const candidates = [stats.get(pair.localCandidateId), stats.get(pair.remoteCandidateId)];
    return { id: pair.id, state: pair.state, changes: transport.selectedCandidatePairChanges,
      protocol: candidates[0].protocol, types: candidates.map(c => c.candidateType),
      matchesLan: expected && candidates.every((c, j) => expected[j].includes(c.address)),
      sent: pair.bytesSent, received: pair.bytesReceived, rttMs: pair.currentRoundTripTime * 1000,
      reliableOrdered: dc.ordered && dc.maxRetransmits === null && dc.maxPacketLifeTime === null };
  }, lan?.[i])));
  try {
    const offer = await source.evaluate(negotiate, { low: highWaterBytes / 2 });
    const answer = await target.evaluate(negotiate, { offer });
    await source.evaluate(answer => window.__orderedControl.pc.setRemoteDescription(answer), answer);
    await Promise.all(endpoints.map(e => e.page.waitForFunction(() => window.__orderedControl.dc?.readyState === 'open')));
    // Stable nominations must precede the discard benchmark. Never count
    // setup traffic, a changed pair, or a stale final byte counter as a pass.
    const settled = group => group.every(p => p.state === 'succeeded' && p.reliableOrdered && (!lan || p.matchesLan));
    const same = (a, b) => a.every((p, i) => p.id === b[i].id && p.changes === b[i].changes);
    // With multiple NICs Chrome may not finalize the receiver's selection
    // until it sees traffic. Confirm both directions before the timed bytes.
    const probe = () => source.evaluate(() => new Promise((resolve, reject) => {
      const { dc } = window.__orderedControl;
      const timer = setTimeout(() => reject(Error('Control probe timeout')), 10000);
      dc.onmessage = ({ data }) => {
        if (data === 'ready') { clearTimeout(timer); dc.onmessage = null; resolve(); }
      };
      dc.send('probe');
    }));
    const deadline = Date.now() + 15000;
    let before = await pairs();
    while (true) {
      await source.waitForTimeout(lan ? 1500 : 500);
      if (lan) {
        await probe();
        await source.waitForTimeout(250);
      }
      const next = await pairs();
      const active = !lan || next.every((p, i) => p.sent > before[i].sent && p.received > before[i].received);
      if (active && settled(next) && same(before, next)) { before = next; break; }
      assert.ok(Date.now() < deadline, 'Control ICE did not settle: ' + JSON.stringify(next));
      before = next;
    }
    const sent = await source.evaluate(async ({ sizeBytes, highWaterBytes }) => {
      const { dc, pc } = window.__orderedControl;
      const bytes = new Uint8Array(Math.min(16384, pc.sctp.maxMessageSize));
      if (!bytes.length) throw Error('Invalid frame size');
      let sent = 0, waits = 0, peak = 0;
      const start = performance.now();
      while (sent < sizeBytes) {
        const count = Math.min(bytes.length, sizeBytes - sent);
        if (dc.bufferedAmount + count > highWaterBytes) {
          waits++;
          await new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(Error('Low-water timeout')), 30000);
            dc.onbufferedamountlow = () => { clearTimeout(timer); resolve(); };
            dc.onclose = () => { clearTimeout(timer); reject(Error('Channel closed')); };
            if (dc.bufferedAmount <= dc.bufferedAmountLowThreshold) dc.onbufferedamountlow();
          });
        }
        dc.send(count === bytes.length ? bytes : bytes.subarray(0, count));
        sent += count;
        peak = Math.max(peak, dc.bufferedAmount);
      }
      return { sent, waits, peak, frameBytes: bytes.length, enqueueMs: performance.now() - start };
    }, { sizeBytes, highWaterBytes });
    await target.waitForFunction(n => window.__orderedControl.received >= n, sizeBytes, { timeout: 60000 });
    const received = await target.evaluate(() => {
      const { received, first, last } = window.__orderedControl;
      return { received, first, last, MBps: received / (last - first) / 1000 };
    });
    let after = await pairs();
    const receivedAll = group => group[0].sent - before[0].sent >= sizeBytes
      && group[1].received - before[1].received >= sizeBytes;
    for (let i = 0; i < 10 && same(before, after) && (!settled(after) || !receivedAll(after)); i++) {
      await source.waitForTimeout(250);
      after = await pairs();
    }
    assert.ok(same(before, after) && settled(after) && receivedAll(after), JSON.stringify({ before, after }));
    assert.equal(sent.sent, sizeBytes); assert.equal(received.received, sizeBytes);
    assert.ok(received.last > received.first && sent.peak <= highWaterBytes);
    return { ...sent, ...received, highWaterBytes, before, after };
  } finally {
    await Promise.all(endpoints.map(e => e.page.evaluate(() => {
      const state = window.__orderedControl;
      state?.dc?.close(); state?.pc.close(); delete window.__orderedControl;
    })));
  }
}

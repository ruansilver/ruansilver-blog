// Imported unmodified production module; native PC semantics and test-only method gate.
export async function verifyRtcQueueLimits({ browser, moduleUrl }) {
  const results = [];
  for (const kind of ['ice64', 'ice65', 'queued64', 'queued65']) {
    const context = await browser.newContext();
    const page = await context.newPage();
    try {
      results.push(await page.evaluate(async ({ moduleUrl, kind }) => {
        const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
        const must = (ok) => { if (!ok) throw new Error('FixtureAssertionError'); };
        const wait = async (test) => {
          const until = performance.now() + 5000;
          while (!test()) { must(performance.now() < until); await tick(); }
        };
        const NativePC = window.RTCPeerConnection;
        const counts = { remote: 0, added: 0, rejected: 0, gateSettled: 0, answers: 0, signals: 0, states: 0, text: 0, sent: 0 };
        const f = window.__fixture = { pcs: [], session: null, release: () => {} };
        const donor = f.donor = new NativePC();
        f.donorChannel = donor.createDataChannel('transfer-text-v1', { ordered: true, protocol: 'transfer-text-v1' });
        f.donorFileChannel = donor.createDataChannel('transfer-file-v1', { ordered: true, protocol: 'transfer-file-v1' });
        let candidate;
        donor.addEventListener('icecandidate', (event) => { if (event.candidate) candidate ??= event.candidate.toJSON(); });
        await donor.setLocalDescription(await donor.createOffer());
        await wait(() => Boolean(candidate));
        const offer = { type: 'offer', sdp: donor.localDescription.sdp };
        const queued = kind.startsWith('queued');
        const gate = new Promise((resolve) => { f.release = resolve; });
        window.RTCPeerConnection = class extends NativePC {
          constructor(...args) { super(...args); f.pcs.push(this); }
          async setRemoteDescription(description) {
            try {
              await super.setRemoteDescription(description); counts.remote++;
              if (queued) { await gate; counts.gateSettled++; }
            } catch (error) { counts.rejected++; throw error; }
          }
          async addIceCandidate(value) {
            try { await super.addIceCandidate(value); counts.added++; }
            catch (error) { counts.rejected++; throw error; }
          }
        };
        let failed = false;
        const { createRtcSession } = await import(moduleUrl);
        const session = f.session = createRtcSession('z', (_id, payload) => {
          counts.signals++; if (payload.description?.type === 'answer') counts.answers++; return true;
        }, {
          states: (states) => { counts.states++; failed ||= states.get('a') === 'failed'; },
          text: () => { counts.text++; }, sent: () => { counts.sent++; },
        });
        session.members([{ memberId: 'z' }, { memberId: 'a' }]);
        must(f.pcs.length === 1);
        const pc = f.pcs[0];
        if (!queued) {
          // A macrotask starts after the previous work/finally microtasks drain.
          for (let i = 0; i < 64; i++) {
            session.receive({ fromMemberId: 'a', candidate }); await tick();
            must(!failed && counts.remote === 0 && counts.added === 0);
          }
          if (kind === 'ice65') {
            session.receive({ fromMemberId: 'a', candidate }); await tick();
            must(failed && pc.connectionState === 'closed' && counts.remote === 0 && counts.added === 0);
          } else {
            session.receive({ fromMemberId: 'a', description: offer });
            await wait(() => failed || counts.answers === 1);
            must(!failed && counts.remote === 1 && counts.added === 64 && counts.answers === 1);
          }
        } else {
          session.receive({ fromMemberId: 'a', description: offer });
          await wait(() => counts.remote === 1 || failed); must(!failed);
          const extras = kind === 'queued64' ? 63 : 64;
          for (let i = 0; i < extras; i++) session.receive({ fromMemberId: 'a', candidate: null });
          must(failed === (extras === 64) && counts.remote === 1 && counts.added === 0);
          f.release();
          await wait(() => counts.gateSettled === 1); await tick();
          if (extras === 63) {
            await wait(() => failed || (counts.answers === 1 && counts.added === 63));
            must(!failed && pc.connectionState !== 'closed');
          } else must(failed && pc.connectionState === 'closed' && counts.answers === 0 && counts.added === 0);
        }
        must(counts.rejected === 0 && counts.text === 0 && counts.sent === 0);
        const beforeDispose = JSON.stringify(counts);
        await session.dispose(); donor.close(); f.donorChannel.close(); f.donorFileChannel.close();
        await wait(() => f.pcs.every((p) => p.connectionState === 'closed') && donor.connectionState === 'closed'
          && f.donorChannel.readyState === 'closed' && f.donorFileChannel.readyState === 'closed');
        session.receive({ fromMemberId: 'a', candidate: null });
        session.members([{ memberId: 'z' }, { memberId: 'a' }]);
        must(session.sendText('after-dispose').error === 'unavailable');
        await tick(); await tick();
        must(JSON.stringify(counts) === beforeDispose);
        return { kind, evidence: 'current-source-import/native-PC/method-gate-only-for-queued',
          earlyCandidateInput: queued ? null : 'one real native candidate repeated; not 64 distinct addresses',
          queuedAtBarrier: queued ? (kind === 'queued64' ? 64 : 65) : null,
          failed, ...counts, closedBeforeContextTeardown: true, silentAfterDispose: true };
      }, { moduleUrl, kind }));
    } finally {
      await page.evaluate(() => {
        const f = window.__fixture; if (!f) return;
        f.release(); f.session?.dispose(); f.donor?.close(); f.donorChannel?.close(); f.donorFileChannel?.close();
        for (const pc of f.pcs) pc.close();
      }).catch(() => {});
      await context.close();
    }
  }
  return results;
}

import assert from 'node:assert/strict';
import { build } from 'esbuild';

// Legal stale frames exercise native transport without offering a product file.
// Production intentionally ignores these unknown transfer IDs. No picker/sink.
export async function verifyFileChannelObservation(a, b, observer) {
  const bundled = await build({ entryPoints: ['src/lib/transfer/file-protocol.ts'], bundle: true, write: false, format: 'esm', platform: 'node' });
  const { encodeFileControl, encodeFileChunk } = await import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString('base64')}`);
  const transferId = '00000000-0000-4000-8000-000000000054';
  const control = encodeFileControl({ version: 3, type: 'file-cancel', transferId, reason: 'cancelled' });
  const chunk = Array.from(new Uint8Array(encodeFileChunk(transferId, 0, new Uint8Array(17).fill(84))));
  const pages = [a, b], directions = [];
  const ids = observer === 'mesh' ? await Promise.all(pages.map((page) => page.evaluate(() => window.__mesh.selfId))) : [null, null];
  for (let i = 0; i < 2; i++) {
    await pages[i].evaluate(({ observer, remoteId }) => {
      const state = observer === 'mesh' ? window.__mesh : window.__rtc;
      const channels = observer === 'mesh' ? state.pairs.find((pair) => pair.remoteMemberId === remoteId).channels : state.channels;
      const dc = channels.find((dc) => dc.label === 'transfer-file-v1' && dc.protocol === 'transfer-file-v1');
      const received = [];
      const listener = ({ data, isTrusted }) => received.push({ bytes: typeof data === 'string' ? new TextEncoder().encode(data).byteLength : data.byteLength ?? data.size, trusted: isTrusted });
      dc.addEventListener('message', listener);
      window.__fileObservation = { dc, listener, received, first: state.frames.length,
        textCount: state.frames.filter((frame) => frame.channelKind === 'text').length,
        rows: document.querySelectorAll('[data-message-id]').length };
    }, { observer, remoteId: ids[1 - i] });
  }
  try {
    for (let i = 0; i < 2; i++) {
      await pages[i].evaluate(({ control, chunk }) => {
        const dc = window.__fileObservation.dc;
        dc.send(control);
        dc.send(new Uint8Array(chunk).buffer);
        const padded = new Uint8Array(chunk.length + 2); padded.set(chunk, 1);
        dc.send(padded.subarray(1, -1));
        dc.send(new Blob([new Uint8Array(chunk)]));
      }, { control, chunk });
      await pages[1 - i].waitForFunction(() => window.__fileObservation.received.length === 4);
    }
    for (const page of pages) {
      const observation = await page.evaluate((observer) => {
        const state = observer === 'mesh' ? window.__mesh : window.__rtc, probe = window.__fileObservation;
        return { received: probe.received, frames: state.frames.slice(probe.first).filter((frame) => frame.channelKind === 'file'),
          textUnchanged: state.frames.filter((frame) => frame.channelKind === 'text').length === probe.textCount,
          rowsUnchanged: document.querySelectorAll('[data-message-id]').length === probe.rows,
          ready: probe.dc.readyState };
      }, observer);
      assert.deepEqual(observation.received, [Buffer.byteLength(control), chunk.length, chunk.length, chunk.length].map((bytes) => ({ bytes, trusted: true })));
      assert.equal(observation.textUnchanged, true);
      assert.equal(observation.rowsUnchanged, true);
      assert.equal(observation.ready, 'open');
      for (const direction of ['sent', 'received']) {
        assert.deepEqual(observation.frames.filter((frame) => frame.direction === direction).map(({ type, bytes }) => ({ type, bytes })),
          [{ type: 'file-cancel', bytes: Buffer.byteLength(control) }, ...Array.from({ length: 3 }, () => ({ type: 'file-binary', bytes: chunk.length }))]);
      }
      directions.push({ trustedReceived: 4, fileSent: 4, fileReceived: 4, textUnchanged: true, productRowsUnchanged: true, ready: observation.ready });
    }
    return { method: 'Native product RTC; explicit stale control/binary injection using production encoder. Observer smoke only, no file offer/save.', directions };
  } finally {
    for (const page of pages) await page.evaluate(() => { const probe = window.__fileObservation; probe.dc.removeEventListener('message', probe.listener); delete window.__fileObservation; });
  }
}

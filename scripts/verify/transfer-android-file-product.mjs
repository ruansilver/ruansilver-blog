import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { buildObservedFileProduct, observeFileProductReads } from './transfer-file-product-observer.mjs';
import { observeProduct } from './transfer-file-product-download-browser.mjs';
import { holdProductWriteSettlement } from './transfer-file-multi-product-browser.mjs';
import { observeRoomOwners } from './transfer-file-queue-room-product-browser.mjs';

// Optional observations for current Android file verification. Actual owners,
// default SW, native RTC and production deadlines remain unchanged.
export async function prepareAndroidFileProduct(directory) {
  const report = { boundary: 'Read-only product observations and explicit native API gates; no owner/state substitution' };
  const script = await buildObservedFileProduct(report, false, { slots: true, errors: true, activity: true, peers: true, preparations: true });
  const scriptPath = path.join(directory, 'observed-product.js');
  await writeFile(scriptPath, script);
  report.scriptSha256 = createHash('sha256').update(script).digest('hex');
  await writeFile(path.join(directory, 'observed-product-inputs.json'), JSON.stringify(report, null, 2) + '\n');
  return { scriptPath, scriptSha256: report.scriptSha256,
    initScript: '(' + observeProduct.toString() + ')();\n(' + observeFileProductReads.toString() + ')();' };
}
export async function installAndroidFileProduct(context, observation) {
  const script = await readFile(observation.scriptPath, 'utf8');
  assert.equal(createHash('sha256').update(script).digest('hex'), observation.scriptSha256);
  await context.addInitScript({ content: observation.initScript });
  await context.route('**/_astro/transfer.astro_astro_type_script_index_0_lang.*.js', route =>
    route.fulfill({ contentType: 'text/javascript', body: script }));
}
export async function sendAndroidProductFiles(page, command, sequence) {
  const count = command.count ?? 3;
  assert.ok(Number.isInteger(count) && count > 0 && count <= 40);
  const files = Array.from({ length: count }, (_, index) => {
    const buffer = Buffer.alloc(index === 0 ? 1024 * 1024 + 3 : 32769 + index, (sequence + index) % 255);
    const name = 's011-android-' + process.pid + '-' + sequence + '-' + index + '.bin';
    return { name, mimeType: 'application/octet-stream', buffer };
  });
  await page.getByLabel('选择文件', { exact: true }).setInputFiles(files);
  const draft = await page.evaluate(() => window.__catalogOwner().fileDraft.entries().map(({ sourceId, file }) =>
    ({ sourceId, name: file.name, sizeBytes: file.size })));
  assert.equal(draft.length, count);
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await page.waitForFunction(ids => ids.every(id => window.__catalogOwner().fileSender.get(id)?.targets
    .every(target => target.notification === 'notified')), draft.map(file => file.sourceId));
  const sources = await page.evaluate(ids => ids.map(id => window.__catalogOwner().fileSender.get(id)), draft.map(file => file.sourceId));
  return { files: draft.map((file, index) => ({ ...file, sha256: createHash('sha256').update(files[index].buffer).digest('hex') })), sources };
}
export async function holdAndroidProductOffer(page, sourceId) {
  return page.evaluate(sourceId => {
    const peer = window.__productPeers()[0];
    const channel = window.__downloadProbe.channels[peer.fileChannelId], send = channel.send;
    const proof = window.__androidOffer = { sourceId, held: false, released: false };
    channel.send = function(data) {
      const frame = typeof data === 'string' ? JSON.parse(data) : null;
      if (frame?.type === 'file-offer' && frame.sourceId === sourceId) {
        channel.send = send; Object.assign(proof, { held: true, frame });
        window.__releaseAndroidOffer = () => {
          if (proof.released) return proof;
          proof.released = true;
          try { Reflect.apply(send, channel, [data]); proof.sent = true; }
          catch (error) { proof.error = error.name; }
          return proof;
        };
        return;
      }
      return Reflect.apply(send, this, [data]);
    };
    return true;
  }, sourceId);
}

export async function readAndroidPeerReceiveState(page) {
  return page.evaluate(() => ({ records: window.__catalogOwner().fileReceiver.records(),
    bytes: window.__catalogResources.usedBytes, slots: window.__catalogSlots?.() ?? [],
    owner: window.__roomOwnerSamples?.['android-extra-peer']?.(), frames: window.__downloadProbe.frames,
    counters: window.__catalogCounters }));
}

export async function receiveAndroidProductFile(page, { sourceId, holdWrite }) {
  assert.equal(typeof sourceId, 'string');
  assert.equal(holdWrite, true, 'This observation requires an explicit write settlement gate');
  await page.waitForFunction(id => window.__catalogOwner().fileReceiver.records().some(record => record.source.sourceId === id), sourceId);
  await page.evaluate(observeRoomOwners, 'android-extra-peer');
  await page.evaluate(holdProductWriteSettlement);
  const messageId = await page.evaluate(id => {
    const matches = window.__catalogOwner().view.messages.filter(message => message.file?.direction === 'receive'
      && message.file.sourceId === id);
    if (matches.length !== 1) throw Error('Expected one exact Android source');
    return matches[0].id;
  }, sourceId);
  await page.locator('[data-message-id=' + JSON.stringify(messageId) + ']').getByRole('button', { name: '接收文件', exact: true }).click();
  await page.waitForFunction(() => typeof window.__releaseMultiWrite === 'function');
  const state = await readAndroidPeerReceiveState(page);
  const record = state.records.find(record => record.source.sourceId === sourceId);
  assert.equal(record?.state, 'transferring');
  assert.ok(record.request && record.transferId && record.intentId);
  return { ...state, record };
}

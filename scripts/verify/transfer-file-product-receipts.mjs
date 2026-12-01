import assert from 'node:assert/strict';
import path from 'node:path';
import { snapshotFileProduct } from './transfer-file-product-observer.mjs';
import { hashFile } from './transfer-file-product-download-browser.mjs';
import { waitForProductObservation } from './transfer-file-product-inputs.mjs';

// The caller submits the message; this checks that very message at both ends.
export async function assertProductTextReceipt({ pages, reads, from, text }) {
  const to = 1 - from;
  const confirmed = await waitForProductObservation(() => reads[from](text => window.__catalogOwner().view.messages.find(m => m.text === text
    && m.textReceipt?.recipients.length === 1 && m.textReceipt.recipients[0].status === 'confirmed'), text), 'exact text ACK');
  const activityOffset = await reads[to](() => window.__queueReadActivity.length);
  await pages[to].bringToFront(); await pages[to].mouse.move(80, 120); await pages[to].mouse.move(160, 180);
  const message = await waitForProductObservation(() => reads[from](text => window.__catalogOwner().view.messages.find(m => m.text === text
    && m.textReceipt?.recipients[0]?.readStatus === 'read'), text), 'exact text read');
  assert.equal(message.id, confirmed.id);
  const activity = await reads[to](offset => window.__queueReadActivity.slice(offset), activityOffset);
  assert.ok(activity.some(e => e.trusted && e.pointerType === 'mouse' && e.visible === 'visible' && e.focused));
  const frames = await reads[from](() => window.__queueText);
  const sent = frames.filter(f => f.type === 'text' && f.direction === 'sent' && f.text === text); assert.equal(sent.length, 1);
  const acknowledgements = frames.filter(f => f.direction === 'received' && ['text-ack', 'text-read'].includes(f.type)
    && f.channelId === sent[0].channelId && f.sequence === sent[0].sequence);
  for (const type of ['text-ack', 'text-read']) assert.equal(acknowledgements.filter(f => f.type === type).length, 1);
  const remoteFrames = await reads[to](() => window.__queueText);
  const receivedText = remoteFrames.filter(f => f.type === 'text' && f.direction === 'received' && f.text === text);
  assert.equal(receivedText.length, 1); assert.equal(receivedText[0].sequence, sent[0].sequence);
  const remoteReceipts = remoteFrames.filter(f => f.direction === 'sent' && ['text-ack', 'text-read'].includes(f.type)
    && f.channelId === receivedText[0].channelId && f.sequence === receivedText[0].sequence);
  for (const type of ['text-ack', 'text-read']) assert.equal(remoteReceipts.filter(f => f.type === type).length, 1);
  const copies = await Promise.all(reads.map(read => read(text => window.__catalogOwner().view.messages.filter(m => m.text === text), text)));
  assert.ok(copies.every(messages => messages.length === 1)); assert.equal(copies[to][0].id, message.id);
  for (const page of pages) assert.equal(await page.locator('[data-message-id=' + JSON.stringify(message.id) + ']').count(), 1);
  return { from, message, confirmed, receivedMessage: copies[to][0], sent: sent[0], acknowledgements,
    receivedText: receivedText[0], remoteReceipts, activity };
}

export async function receiveProductFile({ pages, reads, downloadReads, from, sourceId, rowId, input, fileIdentity,
  directory, previousDeliveries, action = '接收文件' }) {
  const to = 1 - from, until = waitForProductObservation;
  const record = () => reads[to](id => window.__catalogOwner().fileReceiver.records().find(r => r.source.sourceId === id), sourceId);
  const items = () => downloadReads[to](() => Array.from(document.querySelector('downloads-manager')?.items_ ?? [])
    .map(item => ({ id: item.id, url: item.url, fileName: item.fileName, state: item.state, filePath: item.filePath })));
  const prior = new Set((await items()).map(item => item.id)), previous = await record();
  await pages[to].bringToFront();
  await pages[to].locator('[data-message-id=' + JSON.stringify(rowId) + ']').getByRole('button', { name: action, exact: true }).click();
  const received = await until(async () => { const r = await record(); return r?.state === 'delivered' && r.cleanup === 'complete'
    && r.intentId !== previous.intentId && r; }, 'application delivery');
  const senderTarget = await until(() => reads[from](({ sourceId, transferId }) => window.__catalogOwner().fileSender.get(sourceId)?.targets
    .find(t => t.transferId === transferId && t.content === 'delivered' && t.cleanup === 'complete'), { sourceId, transferId: received.transferId }), 'sender delivery');
  const s = await snapshotFileProduct({ evaluate: reads[to] });
  const generations = await reads[to](id => window.__catalogOwner().rtc.files.generations(id), received.memberId);
  assert.equal(received.source.sourceGeneration, generations.remote); assert.equal(received.request.requestGeneration, generations.local);
  assert.deepEqual(senderTarget.source, received.source);
  const sourceKeys = ['sourceId', 'sourceGeneration', 'sourceSequence', 'name', 'sizeBytes', 'mediaType'];
  const requestKeys = [...sourceKeys, 'requestId', 'requestSequence', 'requestGeneration'];
  const request = s.frames.filter(f => f.type === 'file-source-request' && f.direction === 'sent' && f.requestId === received.request.requestId);
  const offer = s.frames.filter(f => f.type === 'file-offer' && f.direction === 'received' && f.transferId === received.transferId);
  const delivered = s.frames.filter(f => f.type === 'file-delivered' && f.direction === 'sent' && f.transferId === received.transferId);
  assert.equal(request.length, 1); assert.equal(offer.length, 1); assert.equal(delivered.length, 1);
  for (const key of requestKeys) { assert.equal(request[0][key], received.request[key]); assert.equal(offer[0][key], received.request[key]); }
  for (const key of sourceKeys) assert.equal(received.source[key], received.request[key]);
  const registered = s.downloads.find(e => e.type === 'register' && !previousDeliveries.some(d => d.registered.token === e.token));
  assert.ok(registered); assert.equal(registered.sizeBytes, input.sizeBytes);
  const item = await until(async () => (await items()).find(item => !prior.has(item.id) && item.state === 2 && item.url.endsWith(registered.token)), 'native physical completion');
  assert.equal(path.dirname(item.filePath), directory);
  const actual = await hashFile(item.filePath), expected = { sizeBytes: input.sizeBytes, sha256: input.sha256 };
  assert.deepEqual(actual, expected);
  if (actual.sizeBytes) assert.equal(s.transfers[received.transferId].receivedBytes, actual.sizeBytes);
  const inputReads = await reads[from](() => window.__batchFiles.reads);
  if (actual.sizeBytes) assert.ok(inputReads.some(r => r.method === 'slice' && r.identity === fileIdentity && r.size === actual.sizeBytes));
  const gesture = await reads[to](() => window.__downloadProbe.clicks.at(-1)); assert.ok(gesture.trusted && gesture.active);
  await until(() => reads[to](() => !window.__catalogOwner().requestActivity.size && !window.__catalogOwner().fileActivity.size
    && !window.__catalogOwner().protectingLeave && window.__catalogResources.usedBytes === 32768), 'selected resources drained');
  return { received, senderTarget, generations, request: request[0], offer: offer[0], delivered: delivered[0], registered, item, actual, expected, gesture };
}

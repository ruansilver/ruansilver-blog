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
  directory, previousDeliveries, action = '接收文件', to, baselineBytes }) {
  if (pages.length === 2) { to ??= 1 - from; baselineBytes ??= 32768; }
  assert.ok(Number.isInteger(to) && to !== from && to >= 0 && to < pages.length);
  assert.ok(Number.isInteger(baselineBytes) && baselineBytes > 0);
  const source = await reads[to](rowId => window.__catalogOwner().view.messages.find(m => m.id === rowId)?.file, rowId);
  assert.equal(source?.sourceId, sourceId);
  const record = () => readProductFileRecord(reads[to], source);
  const items = () => downloadReads[to](() => Array.from(document.querySelector('downloads-manager')?.items_ ?? [])
    .map(item => ({ id: item.id, url: item.url, fileName: item.fileName, state: item.state, filePath: item.filePath })));
  const prior = new Set((await items()).map(item => item.id)), previous = await record();
  const priorTokens = await reads[to](() => window.__downloadProbe.downloads.filter(e => e.type === 'register').map(e => e.token));
  await pages[to].bringToFront();
  await pages[to].locator('[data-message-id=' + JSON.stringify(rowId) + ']').getByRole('button', { name: action, exact: true }).click();
  const selectionGesture = await reads[to](() => window.__downloadProbe.clicks.at(-1));
  return finishProductFile({ pages, reads, downloadReads, from, to, sourceId, input, fileIdentity,
    directory, previousDeliveries, previous, prior: [...prior], priorTokens, baselineBytes, selectionGesture });
}

function readProductFileRecord(read, source) {
  return read(source => window.__catalogOwner().fileReceiver.records().find(r =>
    ['sourceId', 'sourceGeneration', 'sourceSequence'].every(key => r.source[key] === source[key])), source);
}

// Finish a selection already made by the caller (e.g. a real write still held).
// Pair callers retain the original strict zero-activity/32768 default contract.
export async function finishProductFile({ pages, reads, downloadReads, from, to, sourceId, input, fileIdentity,
  directory, previousDeliveries, previous, prior, priorTokens, baselineBytes, expectedIntent, expectDrained = true, selectionGesture,
  readDownloadedFile = hashFile, deliveryTimeoutMs = 30000 }) {
  const until = waitForProductObservation;
  assert.equal(previous.source.sourceId, sourceId);
  const record = () => readProductFileRecord(reads[to], previous.source);
  const items = () => downloadReads[to](() => Array.from(document.querySelector('downloads-manager')?.items_ ?? [])
    .map(item => ({ id: item.id, url: item.url, fileName: item.fileName, state: item.state, filePath: item.filePath })));
  const received = await until(async () => { const r = await record(); return r?.state === 'delivered' && r.cleanup === 'complete'
    && (expectedIntent ? r.intentId === expectedIntent : r.intentId !== previous.intentId) && r; }, 'application delivery', deliveryTimeoutMs);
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
  const registers = s.downloads.filter(e => e.type === 'register' && (priorTokens
    ? !priorTokens.includes(e.token) : !previousDeliveries.some(d => d.registered.token === e.token)));
  assert.equal(registers.length, 1);
  const registered = registers[0];
  assert.ok(registered); assert.equal(registered.sizeBytes, input.sizeBytes);
  const item = await until(async () => (await items()).find(item => !prior.includes(item.id) && item.state === 2 && item.url.endsWith(registered.token)), 'native physical completion');
  assert.equal(path.dirname(item.filePath), directory);
  const actual = await readDownloadedFile(item.filePath), expected = { sizeBytes: input.sizeBytes, sha256: input.sha256 };
  assert.deepEqual(actual, expected);
  if (actual.sizeBytes) assert.equal(s.transfers[received.transferId].receivedBytes, actual.sizeBytes);
  const inputReads = await reads[from](() => window.__batchFiles.reads);
  if (actual.sizeBytes) assert.ok(inputReads.some(r => r.method === 'slice' && r.identity === fileIdentity && r.size === actual.sizeBytes));
  const gesture = selectionGesture; assert.ok(gesture.trusted && gesture.active);
  assert.equal(senderTarget.memberId, await reads[to](() => window.__catalogOwner().view.selfId));
  assert.equal(received.memberId, await reads[from](() => window.__catalogOwner().view.selfId));
  if (expectDrained) await until(() => reads[to](baselineBytes => !window.__catalogOwner().requestActivity.size && !window.__catalogOwner().fileActivity.size
    && !window.__catalogOwner().protectingLeave && window.__catalogResources.usedBytes === baselineBytes, baselineBytes), 'selected resources drained');
  return { received, senderTarget, generations, request: request[0], offer: offer[0], delivered: delivered[0], registered, item, actual, expected, gesture };
}

// Multi-member callers name the exact recipient set. Native peer/channel
// bindings are sampled from rtc-session; a broadcast ACK cannot stand in for
// another target, even when channel-local sequence numbers happen to match.
export async function assertProductTextRecipients({ pages, reads, from, recipients, text, activate }) {
  assert.equal(new Set(recipients).size, recipients.length);
  assert.ok(recipients.length > 1 && !recipients.includes(from));
  const members = await Promise.all(reads.map(read => read(() => window.__catalogOwner().view.selfId)));
  const confirmed = await waitForProductObservation(() => reads[from](text => window.__catalogOwner().view.messages.find(m => m.text === text
    && m.textReceipt?.recipients.every(r => r.status === 'confirmed')), text), 'all exact broadcast ACKs');
  assert.deepEqual(confirmed.textReceipt.recipients.map(r => r.memberId).sort(), recipients.map(i => members[i]).sort());
  const activity = [];
  for (const to of recipients) {
    if (activate) {
      activity.push({ to, events: await activate(to, confirmed) });
      continue;
    }
    const offset = await reads[to](() => window.__queueReadActivity.length);
    await pages[to].bringToFront(); await pages[to].mouse.move(80, 120); await pages[to].mouse.move(160, 180);
    const events = await reads[to](offset => window.__queueReadActivity.slice(offset), offset);
    assert.ok(events.some(e => e.trusted && e.pointerType === 'mouse' && e.visible === 'visible' && e.focused));
    activity.push({ to, events });
  }
  const message = await waitForProductObservation(() => reads[from](text => window.__catalogOwner().view.messages.find(m => m.text === text
    && m.textReceipt?.recipients.every(r => r.readStatus === 'read')), text), 'all exact broadcast reads');
  assert.equal(message.id, confirmed.id);
  const frames = await Promise.all(reads.map(read => read(() => window.__queueText)));
  const bindings = await Promise.all(reads.map(read => read(() => window.__productPeers())));
  const copies = await Promise.all(reads.map(read => read(text => window.__catalogOwner().view.messages.filter(m => m.text === text), text)));
  const sent = frames[from].filter(f => f.type === 'text' && f.direction === 'sent' && f.text === text);
  assert.equal(sent.length, recipients.length);
  const peers = [];
  for (const to of recipients) {
    const local = bindings[from].find(p => p.memberId === members[to]), remote = bindings[to].find(p => p.memberId === members[from]);
    assert.ok(local && remote && local.textChannelId >= 0 && remote.textChannelId >= 0);
    const receipt = message.textReceipt.recipients.find(r => r.memberId === members[to]);
    assert.equal(receipt.peerConnectionId, local.connectionId); assert.equal(receipt.rtcGeneration, local.rtcGeneration);
    const sentText = sent.filter(f => f.channelId === local.textChannelId);
    const received = frames[to].filter(f => f.direction === 'received' && f.type === 'text' && f.text === text);
    assert.equal(sentText.length, 1); assert.equal(received.length, 1); assert.equal(received[0].channelId, remote.textChannelId);
    assert.equal(received[0].sequence, sentText[0].sequence); assert.equal(sentText[0].sequence, message.textReceipt.sequence);
    const ack = frames[from].filter(f => f.direction === 'received' && ['text-ack', 'text-read'].includes(f.type)
      && f.channelId === local.textChannelId && f.sequence === sentText[0].sequence);
    const remoteAck = frames[to].filter(f => f.direction === 'sent' && ['text-ack', 'text-read'].includes(f.type)
      && f.channelId === remote.textChannelId && f.sequence === received[0].sequence);
    for (const type of ['text-ack', 'text-read']) { assert.equal(ack.filter(f => f.type === type).length, 1); assert.equal(remoteAck.filter(f => f.type === type).length, 1); }
    assert.equal(copies[to].length, 1); assert.equal(copies[to][0].id, message.id);
    peers.push({ to, receipt, local, remote, sent: sentText[0], received: received[0], acknowledgements: ack, remoteReceipts: remoteAck });
  }
  assert.equal(copies[from].length, 1);
  for (const i of [from, ...recipients]) assert.equal(await pages[i].locator('[data-message-id=' + JSON.stringify(message.id) + ']').count(), 1);
  return { from, recipients, message, confirmed, peers, activity };
}

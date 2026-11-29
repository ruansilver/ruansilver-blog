import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

export async function verifyReceiverDelivery(page, choice) {
  await page.waitForFunction(choice => { const s = window.catalogFixture, view = s.receiver.get(choice.memberId, choice.source);
    return view?.intentId === choice.intentId && view.state === 'delivered' && view.cleanup === 'complete'; }, choice);
  const evidence = await page.evaluate(choice => {
    const s = window.catalogFixture, result = s.deliveries.find(e => e.intentId === choice.intentId);
    return { result, view: s.receiver.get(choice.memberId, choice.source),
      requestFrame: s.frames.find(e => e.direction === 'send' && e.frame.type === 'file-source-request'
        && e.frame.requestId === choice.request.requestId),
      offerFrame: s.frames.find(e => e.direction === 'receive' && e.frame.type === 'file-offer'
        && e.frame.transferId === result.transferId),
      deliveredFrame: s.frames.find(e => e.direction === 'send' && e.frame.type === 'file-delivered'
        && e.frame.transferId === result.transferId) };
  }, choice);
  const { result, view, requestFrame, offerFrame, deliveredFrame } = evidence;
  const expectedSha256 = createHash('sha256').update(Uint8Array.from({ length: choice.source.sizeBytes },
    (_, j) => (j * 31 + Math.floor(j / 251)) & 255)).digest('hex');
  assert.equal(result.bytes, choice.source.sizeBytes); assert.equal(result.sha256, expectedSha256);
  assert.deepEqual(result.request, choice.request); assert.ok(result.transferId);
  assert.deepEqual(requestFrame?.frame, choice.request); assert.equal(offerFrame?.trusted, true); assert.ok(deliveredFrame);
  assert.equal(view.transferId, result.transferId); assert.equal(view.intentId, choice.intentId);
  for (const [key, value] of Object.entries(choice.source)) assert.equal(choice.request[key], value);
  assert.equal(result.intentId, choice.intentId);
  for (const [key, value] of Object.entries(choice.request)) if (key !== 'type') assert.equal(offerFrame.frame[key], value);
  assert.deepEqual(deliveredFrame.frame, { version: 5, type: 'file-delivered', transferId: result.transferId,
    sizeBytes: result.bytes, sha256: expectedSha256 });
  return { memberId: choice.memberId, source: choice.source, ...result, expectedSha256, requestFrame, offerFrame, deliveredFrame };
}

export async function verifyReceiverTextReceipts(pairs, label) {
  const receipts = [];
  for (const [from, to] of pairs) {
    const message = await from.evaluate(label => window.catalogFixture.rtc.sendText(`queue ${label} exact receipt`).message, label);
    const memberId = await to.evaluate(() => window.catalogFixture.selfId), recipient = message.recipients.find(r => r.memberId === memberId);
    assert.ok(Number.isSafeInteger(recipient.peerConnectionId));
    await from.waitForFunction(({ id, recipient }) => window.catalogFixture.sent.some(e => e.id === id
      && e.recipients.some(r => r.memberId === recipient.memberId && r.status === 'confirmed'
        && r.peerConnectionId === recipient.peerConnectionId && r.rtcGeneration === recipient.rtcGeneration)), { id: message.id, recipient });
    await to.waitForFunction(id => window.catalogFixture.text.some(e => e.id === id), message.id);
    await to.evaluate(() => window.catalogFixture.rtc.textReads.capture());
    await from.waitForFunction(({ sequence, recipient }) => window.catalogFixture.reads?.some(e => e.sequence === sequence
      && e.memberId === recipient.memberId && e.peerConnectionId === recipient.peerConnectionId
      && e.rtcGeneration === recipient.rtcGeneration), { sequence: message.sequence, recipient });
    receipts.push({ label, messageId: message.id, sequence: message.sequence, ...recipient, status: 'confirmed', read: true });
  }
  return receipts;
}

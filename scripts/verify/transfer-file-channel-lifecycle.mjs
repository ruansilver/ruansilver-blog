import assert from 'node:assert/strict';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { channelSnapshot, waitChannelIdle } from './transfer-file-channel-observer.mjs';

export const bytes = Buffer.alloc(512 * 1024, 71);
export const identityKeys = ['sourceId', 'sourceGeneration', 'sourceSequence', 'name', 'sizeBytes', 'mediaType',
  'requestId', 'requestGeneration', 'requestSequence'];

export async function selectAndDownload(page, row) {
  const id = await row.getAttribute('data-message-id');
  const pending = page.waitForEvent('download');
  await row.getByRole('button', { name: '接收文件', exact: true }).click();
  const download = await pending;
  assert.equal(await download.failure(), null);
  const actual = await readFile(await download.path());
  assert.deepEqual(actual, bytes);
  await page.waitForFunction(id => window.__channelOwner().view.messages.some(m => m.id === id && m.file?.phase === 'delivered'), id);
  await waitChannelIdle(page);
  const state = await channelSnapshot(page);
  const file = state.rows.find(row => row.id === id).file;
  const record = state.received.find(record => record.source.sourceId === file.sourceId && record.state === 'delivered');
  assert.ok(record.intentId && record.request && record.transferId);
  assert.equal(record.writtenBytes, bytes.length); assert.equal(record.cleanup, 'complete');
  const request = state.frames.find(f => f.type === 'file-source-request' && f.direction === 'sent' && f.requestId === record.request.requestId);
  const offer = state.frames.find(f => f.type === 'file-offer' && f.direction === 'received' && f.transferId === record.transferId);
  assert.ok(request && offer);
  for (const key of identityKeys) assert.equal(offer[key], request[key], key);
  assert.equal(state.transfers[record.transferId].receivedBytes, bytes.length);
  assert.ok(state.clicks.at(-1).trusted && state.clicks.at(-1).active);
  assert.equal(state.pickerCalls, 0);
  return { id, sizeBytes: actual.length, sha256: createHash('sha256').update(actual).digest('hex'), record, request, offer };
}

export async function sendFile(source, destinations, name) {
  await source.getByLabel('选择文件', { exact: true }).setInputFiles({ name, mimeType: 'application/octet-stream', buffer: bytes });
  await source.getByRole('button', { name: '发送', exact: true }).click();
  for (const page of destinations) await page.locator('[data-direction=receive][data-file-phase=available]').waitFor();
  await source.waitForFunction(() => Array.from(window.__channelOwner().fileSources.keys()).every(id =>
    window.__channelOwner().fileSender.get(id).targets.every(t => t.notification === 'notified')));
}

export async function textRoundTrip(source, receiver, evidence) {
  for (const [index, page] of [source, receiver].entries()) {
    const target = [receiver, source][index], text = 'generation-' + evidence.mode + '-' + index;
    await page.getByLabel('输入消息', { exact: true }).fill(text);
    await page.getByRole('button', { name: '发送', exact: true }).click();
    await target.getByText(text, { exact: true }).waitFor();
    await page.waitForFunction(text => window.__channelOwner().view.messages.some(m => m.text === text
      && m.textReceipt?.recipients.length && m.textReceipt.recipients.every(t => t.status === 'confirmed')), text);
    const beforeRead = await page.evaluate(text => window.__channelOwner().view.messages.find(m => m.text === text).textReceipt, text);
    const targetId = (await channelSnapshot(target)).selfId;
    assert.equal(beforeRead.recipients.find(t => t.memberId === targetId).readStatus, 'unread');
    await target.bringToFront(); await target.mouse.move(30, 50); await target.mouse.move(80, 90);
    await page.waitForFunction(({ text, targetId }) => window.__channelOwner().view.messages.find(m => m.text === text)
      ?.textReceipt.recipients.some(t => t.memberId === targetId && t.readStatus === 'read'), { text, targetId });
    const afterRead = await page.evaluate(text => window.__channelOwner().view.messages.find(m => m.text === text).textReceipt, text);
    assert.equal(beforeRead.id, afterRead.id);
    evidence.messages ??= []; evidence.messages.push({ text, beforeRead, afterRead });
  }
}

export async function capture(page, row, out, file, report) {
  await row.scrollIntoViewIfNeeded();
  await page.screenshot({ path: path.join(out, file) });
  const bounds = await row.evaluate(row => ({ row: row.getBoundingClientRect().toJSON(), viewport: innerWidth,
    height: innerHeight, scroll: document.documentElement.scrollWidth }));
  assert.ok(bounds.scroll <= bounds.viewport && bounds.row.top >= 0 && bounds.row.bottom <= bounds.height, JSON.stringify(bounds));
  report.screenshots.push({ file, bounds });
}

export async function retired(page) {
  return page.evaluate(() => {
    const old = window.__channelRetired;
    return { sameOwner: old.owner === window.__channelOwner().fileReceiver, cleanup: old.cleanup,
      records: old.owner.records(), activeCount: old.owner.activeCount, disposal: old.disposal, disposeCalls: old.calls, sameDisposalPromise: old.samePromise };
  });
}

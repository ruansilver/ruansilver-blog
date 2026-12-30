import assert from 'node:assert/strict';
import { hashFile } from './transfer-file-product-download-browser.mjs';

// Shared evidence checks for actual product actions and persistent UI nodes.
export function fileCatalogUiChecks({ pages, ids, downloadPages, items, report, snapshot, expected }) {
  const identityKeys = ['sourceId', 'sourceGeneration', 'sourceSequence', 'requestId', 'requestGeneration', 'requestSequence'];
  async function text(from, value, read = true) {
    const page = pages[from];
    await page.bringToFront(); await page.getByLabel('输入消息').fill(value); await page.getByLabel('输入消息').press('Enter');
    await page.waitForFunction(value => window.__catalogOwner().view.messages.some(m => m.text === value
      && m.textReceipt?.recipients.length === 2 && m.textReceipt.recipients.every(t => t.status === 'confirmed')), value);
    for (const index of [0, 1, 2].filter(index => index !== from)) {
      await pages[index].waitForFunction(value => window.__catalogOwner().view.messages.some(m => m.text === value), value);
      if (read) { await pages[index].bringToFront(); await pages[index].mouse.move(70, 110); await pages[index].mouse.move(150, 170); }
    }
    if (read) await page.waitForFunction(value => window.__catalogOwner().view.messages.some(m => m.text === value
      && m.textReceipt.recipients.every(t => t.readStatus === 'read')), value);
    const message = await page.evaluate(value => window.__catalogOwner().view.messages.find(m => m.text === value), value);
    assert.deepEqual(message.textReceipt.recipients.map(t => t.memberId).sort(), ids.filter((_, i) => i !== from).sort());
    (report.textReceipts ??= []).push({ from, message });
  }
  async function send(name, buffer) {
    await pages[0].bringToFront();
    await pages[0].getByLabel('选择文件', { exact: true }).setInputFiles({ name, mimeType: 'application/octet-stream', buffer });
    await pages[0].getByRole('button', { name: '发送', exact: true }).click();
    await pages[0].waitForFunction(name => {
      const file = window.__catalogOwner().view.messages.find(m => m.file?.name === name)?.file;
      return file && window.__catalogOwner().fileSender.get(file.sourceId).targets.every(t => t.notification === 'notified');
    }, name);
    for (const page of pages.slice(1)) await page.waitForFunction(name => window.__catalogOwner().fileReceiver.records()
      .some(r => r.source.name === name && r.available), name);
    return pages[0].evaluate(name => window.__catalogOwner().view.messages.find(m => m.file?.name === name).file.sourceId, name);
  }
  async function finishDownload(index, name, previous, remainingProtections = 0) {
    const page = pages[index];
    await page.waitForFunction(name => window.__catalogOwner().fileReceiver.records().some(r => r.source.name === name
      && r.state === 'delivered' && r.cleanup === 'complete'), name);
    await downloadPages[index].waitForFunction(previous => Array.from(document.querySelector('downloads-manager')?.items_ ?? [])
      .some(item => item.state === 2 && !previous.includes(item.id)), previous, { polling: 100 });
    const item = (await items(index)).find(item => item.state === 2 && !previous.includes(item.id));
    const actual = await hashFile(item.filePath); assert.deepEqual(actual, expected);
    const state = await snapshot(page), file = state.rows.filter(r => r.file.name === name).at(-1).file;
    const offer = state.frames.find(f => f.direction === 'received' && f.type === 'file-offer' && f.transferId === file.transferId);
    assert.equal(offer.version, 5);
    for (const key of identityKeys) assert.equal(offer[key], file[key]);
    await pages[0].waitForFunction(({ id, memberId, transferId }) => window.__catalogOwner().fileSender.get(id).targets
      .some(t => t.memberId === memberId && t.content === 'delivered' && t.cleanup === 'complete' && t.transferId === transferId),
    { id: file.sourceId, memberId: ids[index], transferId: file.transferId });
    const event = report.downloadEvents.find(e => e.index === index && e.url === item.url);
    assert.ok(event); assert.ok(report.downloadCompletions.some(e => e.index === index && e.guid === event.guid && e.state === 'completed'));
    const gesture = await page.evaluate(() => window.__downloadProbe.clicks.at(-1));
    assert.equal(gesture.trusted, true); assert.equal(gesture.active, true);
    await page.waitForFunction(count => window.__downloadProbe.beforeUnload.size === count
      && !window.__catalogOwner().requestActivity.size, remainingProtections);
    report.downloads.push({ index, name, item, actual, expected, file, offer, event, gesture });
  }
  async function remember(page, fileRow, control) {
    await fileRow.scrollIntoViewIfNeeded(); await control.focus();
    await page.evaluate(() => {
      const stream = document.querySelector('[data-message-stream]');
      window.__catalogUiNodes = { focus: document.activeElement, scrollTop: stream.scrollTop,
        height: stream.scrollHeight, viewport: stream.clientHeight,
        rows: [...document.querySelectorAll('[data-message-id]')].map(row => ({ row, id: row.dataset.messageId,
          time: row.querySelector('time'), timeText: row.querySelector('time')?.textContent })) };
    });
  }
  async function preserved(page) {
    const state = await page.evaluate(() => {
      const saved = window.__catalogUiNodes;
      const stream = document.querySelector('[data-message-stream]');
      return { focus: document.activeElement === saved.focus,
        active: { tag: document.activeElement?.tagName, action: document.activeElement?.dataset.action },
        savedFocus: { tag: saved.focus?.tagName, action: saved.focus?.dataset.action, connected: saved.focus?.isConnected, hidden: saved.focus?.hidden, disabled: saved.focus?.disabled },
        scrollDelta: stream.scrollTop - saved.scrollTop,
        before: { top: saved.scrollTop, height: saved.height, viewport: saved.viewport },
        after: { top: stream.scrollTop, height: stream.scrollHeight, viewport: stream.clientHeight },
        nodes: saved.rows.every(({ row, id, time, timeText }) => row.isConnected
          && [...document.querySelectorAll('[data-message-id]')].find(e => e.dataset.messageId === id) === row
          && row.querySelector('time') === time && row.querySelector('time')?.textContent === timeText) };
    });
    const beforeGap = state.before.height - state.before.top - state.before.viewport;
    const afterGap = state.after.height - state.after.top - state.after.viewport;
    state.anchor = beforeGap < 80 ? 'latest' : 'reading';
    state.anchorDelta = state.anchor === 'latest' ? afterGap : state.scrollDelta;
    (report.stabilityObservations ??= []).push(state);
    assert.equal(state.nodes, true, JSON.stringify(state)); assert.equal(state.focus, true, JSON.stringify(state)); assert.ok(Math.abs(state.anchorDelta) <= 1, JSON.stringify(state));
    return state;
  }
  return { text, send, finishDownload, remember, preserved };
}

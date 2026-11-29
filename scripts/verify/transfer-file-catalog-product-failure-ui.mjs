import assert from 'node:assert/strict';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { hashFile } from './transfer-file-product-download-browser.mjs';
import { readTransferRoomCode, exitTransferRoom } from './transfer-room-controls.mjs';

// The one-shot rejection is at the actual native writer boundary. Its short
// gate only lets us focus persistent controls before the real failure update.
// Native cleanup, writer.closed and releaseLock run without replacement.
async function failNextWrite(page) {
  await page.evaluate(() => {
    const prototype = WritableStreamDefaultWriter.prototype, write = prototype.write;
    const state = window.__failureUiWrite = { hits: 0, released: false, releaseCalls: 0 };
    const ready = new Promise(resolve => { state.release = () => {
      if (state.released) return;
      state.released = true; state.heldMs = state.atMs === undefined ? 0 : performance.now() - state.atMs;
      prototype.write = write; resolve();
    }; });
    prototype.write = function(chunk) {
      if (!(chunk instanceof Uint8Array) || !chunk.length) return Reflect.apply(write, this, [chunk]);
      prototype.write = write; state.hits++; state.atMs = performance.now(); state.sizeBytes = chunk.byteLength;
      void this.closed.catch(error => { state.closedError = error.name; state.closedAtMs = performance.now(); });
      const release = this.releaseLock;
      this.releaseLock = function(...args) {
        this.releaseLock = release; state.releaseCalls++;
        const result = Reflect.apply(release, this, args); state.releasedAtMs = performance.now(); return result;
      };
      return ready.then(() => { throw new DOMException('Injected one-shot receiver write failure', 'QuotaExceededError'); });
    };
  });
}

export async function verifyFileCatalogProductFailureUi({ base, owned, downloadPages, items, report, check, out, snapshot }) {
  const pages = [], ids = [];
  const bytes = Buffer.alloc(1024 * 1024 + 23, 71);
  const expected = { sizeBytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
  const row = (index, name) => pages[index].locator('[data-file-presentation=catalog]').filter({ hasText: name }).last();
  const identityKeys = ['sourceId', 'sourceGeneration', 'sourceSequence', 'requestId', 'requestGeneration', 'requestSequence'];
  const name = '现场资料_中英混排_transfer_写入失败与逐端恢复说明_2026-final.bin';
  const localHint = '文件写入失败，请检查浏览器下载记录和保存位置后重试';
  const remoteHint = '对方接收未完成，请对方查看此文件的提示后重试';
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
  async function finishDownload(index, name, previous) {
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
    await page.waitForFunction(() => !window.__downloadProbe.beforeUnload.size && !window.__catalogOwner().requestActivity.size);
    report.downloads.push({ index, name, item, actual, expected, file, offer, event, gesture });
  }
  async function remember(page, fileRow, control) {
    await fileRow.scrollIntoViewIfNeeded(); await control.focus();
    await page.evaluate(() => {
      const stream = document.querySelector('[data-message-stream]');
      window.__failureUiNodes = { focus: document.activeElement, scrollTop: stream.scrollTop,
        height: stream.scrollHeight, viewport: stream.clientHeight,
        rows: [...document.querySelectorAll('[data-message-id]')].map(row => ({ row, id: row.dataset.messageId,
          time: row.querySelector('time'), timeText: row.querySelector('time')?.textContent })) };
    });
  }
  async function preserved(page) {
    const state = await page.evaluate(() => {
      const saved = window.__failureUiNodes;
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
  async function capture(index, theme, width) {
    const page = pages[index], fileRow = row(index, name);
    await page.bringToFront(); await page.setViewportSize({ width, height: 1000 });
    await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
    await page.evaluate(() => document.fonts.ready);
    await page.waitForFunction(() => [...document.querySelectorAll('[data-message-id]')]
      .every(row => row.getAnimations().every(animation => animation.playState === 'finished')), null, { timeout: 5000 });
    await remember(page, fileRow, index === 0 ? fileRow.locator('summary') : fileRow.getByRole('button', { name: '关闭文件', exact: true }));
    const metrics = await fileRow.evaluate(element => {
      const bounds = e => { const r = e.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }; };
      const visible = e => e.checkVisibility();
      return { row: bounds(element), stream: bounds(document.querySelector('[data-message-stream]')), input: bounds(document.querySelector('textarea')),
        overflow: document.documentElement.scrollWidth > innerWidth + 1, phase: element.dataset.filePhase,
        name: element.querySelector('.transfer-file-identity strong').getAttribute('aria-label'),
        suffix: element.querySelector('[data-file-name-end]').textContent, status: element.querySelector('[data-file-status]').textContent,
        hint: element.querySelector('[data-file-hint]').textContent,
        controls: [...element.querySelectorAll('button,summary')].filter(visible).map(e => ({ label: e.getAttribute('aria-label') ?? e.textContent, action: e.dataset.action, ...bounds(e) })),
        targets: [...element.querySelectorAll('[data-receiver-id]')].map(e => ({ id: e.dataset.receiverId, name: e.firstElementChild.textContent,
          status: e.querySelector('.transfer-meta').textContent, hint: e.querySelector('[data-receiver-hint]').textContent,
          actions: [...e.querySelectorAll('button')].filter(visible).map(b => b.dataset.action) })),
        markdown: document.querySelectorAll('.transfer-message-text strong').length };
    });
    assert.equal(metrics.overflow, false); assert.equal(metrics.name, name); assert.ok(metrics.suffix.endsWith('-final.bin'));
    assert.ok(metrics.row.top >= metrics.stream.top - 1 && metrics.row.bottom <= metrics.stream.bottom + 1, JSON.stringify(metrics));
    assert.ok(metrics.stream.bottom <= metrics.input.top + 1);
    assert.ok(metrics.controls.every(b => b.width >= 43 && b.height >= 43 && b.left >= metrics.row.left - 1 && b.right <= metrics.row.right + 1), JSON.stringify(metrics));
    assert.ok(metrics.markdown > 0);
    const state = await snapshot(page), file = state.rows.find(r => r.file.name === name).file;
    if (index === 0) {
      const good = metrics.targets.find(t => t.id === ids[2]), failed = metrics.targets.find(t => t.id === ids[1]);
      assert.equal(good.status, '已交给对方浏览器'); assert.deepEqual(good.actions, []); assert.equal(good.hint, '');
      assert.equal(failed.status, '传输失败'); assert.deepEqual(failed.actions, ['retry-file']); assert.equal(failed.hint, remoteHint);
      assert.ok(metrics.targets.every(t => t.name));
    } else {
      assert.equal(metrics.phase, index === 1 ? 'failed' : 'delivered');
      assert.equal(metrics.status, index === 1 ? '传输失败' : '已交给浏览器');
      assert.equal(metrics.hint, index === 1 ? localHint : '');
      assert.deepEqual(metrics.controls.map(b => b.action), [index === 1 ? 'retry-file' : 'redownload-file', 'close-file']);
      assert.equal(file.memberId, ids[0]); assert.ok(file.intentId && file.requestId && file.transferId);
      assert.equal(state.protecting, 0); assert.equal(state.requestActivity, 0);
    }
    const screenshot = `${theme}-${width}-${['sender-details', 'receiver-failed', 'receiver-delivered'][index]}.png`;
    const stable = await preserved(page);
    await page.screenshot({ path: path.join(out, screenshot), fullPage: true });
    (report.screenshots ??= []).push({ screenshot, theme, width, height: 1000, index, memberId: ids[index], file, metrics, stable });
    check(`failure-ui-${theme}-${width}-peer-${index}-actual-state-and-layout`);
  }
  try {
    report.stage = 'failure-ui-join';
    for (const [index, chrome] of owned.entries()) {
      const page = await chrome.context.newPage(); pages.push(page); page.setDefaultTimeout(30000);
      page.on('pageerror', error => report.errors.push({ index, message: error.message }));
      await page.goto(base + '/transfer/'); await page.waitForSelector('#transfer-app[data-controller-ready=true]');
    }
    await pages[0].bringToFront(); await pages[0].getByRole('button', { name: '创建房间', exact: true }).click();
    await pages[0].waitForSelector('#transfer-app[data-screen=chat]');
    const roomCode = await readTransferRoomCode(pages[0]);
    for (const page of pages.slice(1)) { await page.bringToFront(); await page.getByLabel('房间码', { exact: true }).fill(roomCode); }
    for (const page of pages) {
      await page.waitForFunction(() => Array.from(window.__catalogOwner().fileCapabilities.values()).filter(v => v.ready).length === 2);
      ids.push(await page.evaluate(() => window.__catalogOwner().view.selfId));
      await page.evaluate(() => document.fonts.ready);
    }
    report.memberIds = ids;
    await text(0, '这两份资料可以分别接收，失败后请按此文件的提示处理。');
    const other = await send('稍后处理_未选择文件.txt', Buffer.from('Keep this source unselected.'));
    await text(2, '**核对要点**\n\n- 文件状态逐端显示\n- 失败后可以单独重试\n\n> 交付后请查看浏览器下载列表。');
    const id = await send(name, bytes);
    report.initial = await Promise.all(pages.map(snapshot));
    for (const state of report.initial) {
      assert.deepEqual(state.counters, { slices: 0, wholeReads: 0, integrity: 0, sinks: 0 });
      assert.equal(state.binaryBytes, 0); assert.equal(state.iframes, 0); assert.equal(state.protecting, 0);
    }
    check('failure-ui-native-catalogs-mixed-text-and-zero-early-content');
    await pages[0].bringToFront(); await row(0, name).locator('summary').click();
    const previousGood = (await items(2)).map(item => item.id);
    await pages[2].bringToFront(); await row(2, name).getByRole('button', { name: '接收文件', exact: true }).click();
    await finishDownload(2, name, previousGood);
    const goodBefore = (await snapshot(pages[0])).sources.find(s => s.sourceId === id).targets.find(t => t.memberId === ids[2]);
    const goodDownloads = await items(2);
    report.stage = 'failure-ui-write';
    await failNextWrite(pages[1]);
    await pages[1].bringToFront(); await row(1, name).getByRole('button', { name: '接收文件', exact: true }).click();
    await pages[1].waitForFunction(() => window.__failureUiWrite.hits === 1);
    await remember(pages[0], row(0, name), row(0, name).locator('summary'));
    await remember(pages[1], row(1, name), row(1, name).getByRole('button', { name: '关闭文件', exact: true }));
    await pages[1].evaluate(() => window.__failureUiWrite.release());
    await pages[1].waitForFunction(id => window.__catalogOwner().fileReceiver.records().some(r => r.source.sourceId === id
      && r.state === 'failed' && r.cleanup === 'complete'), id);
    await pages[0].waitForFunction(({ id, memberId }) => window.__catalogOwner().fileSender.get(id).targets
      .some(t => t.memberId === memberId && t.content === 'failed' && t.cleanup === 'complete'), { id, memberId: ids[1] });
    report.failureTransition = await Promise.all(pages.slice(0, 2).map(preserved));
    const states = await Promise.all(pages.map(snapshot)), failed = states[1].received.find(r => r.source.sourceId === id);
    const target = states[0].sources.find(s => s.sourceId === id).targets.find(t => t.memberId === ids[1]);
    assert.equal(failed.errorStage, 'receive-write'); assert.equal(failed.errorName, 'QuotaExceededError'); assert.equal(failed.writtenBytes, 0);
    assert.equal(target.errorStage, undefined); assert.equal(target.errorName, undefined);
    assert.ok(failed.intentId && failed.request.requestId && failed.transferId);
    const offer = states[1].frames.find(f => f.type === 'file-offer' && f.direction === 'received' && f.transferId === failed.transferId);
    for (const key of identityKeys) assert.equal(offer[key], failed.request[key]);
    for (const state of states.slice(0, 2)) {
      assert.equal(state.protecting, 0); assert.equal(state.requestActivity, 0); assert.equal(state.fileActivity, 0);
      assert.equal(state.reservedBytes, report.initial[states.indexOf(state)].reservedBytes);
      assert.equal(state.frames.filter(f => f.type === 'file-delivered' && f.transferId === failed.transferId).length, 0);
      const cancel = state.frames.filter(f => f.type === 'file-cancel' && f.transferId === failed.transferId);
      assert.equal(cancel.length, 1); assert.equal(cancel[0].reason, 'failed');
    }
    const writer = await pages[1].evaluate(() => { const { release, ...data } = window.__failureUiWrite; return data; });
    assert.equal(writer.hits, 1); assert.equal(writer.closedError, 'AbortError'); assert.equal(writer.releaseCalls, 1);
    assert.ok(writer.releasedAtMs >= writer.closedAtMs); assert.ok(writer.heldMs < 15000);
    const register = states[1].downloads.find(d => d.type === 'register');
    assert.equal(states[1].downloads.filter(d => d.type === 'remove' && d.token === register.token).length, 1);
    await downloadPages[1].waitForFunction(() => [...document.querySelector('downloads-manager').items_].every(i => i.state !== 0), null, { polling: 100 });
    const event = report.downloadEvents.find(e => e.index === 1 && e.url.includes(register.token));
    assert.ok(event); assert.ok(report.downloadCompletions.some(e => e.index === 1 && e.guid === event.guid && e.state === 'canceled'));
    assert.equal((await items(1)).filter(i => i.state === 2).length, 0);
    assert.deepEqual(states[0].sources.find(s => s.sourceId === id).targets.find(t => t.memberId === ids[2]), goodBefore);
    report.failedWrite = { states, failed, target, offer, writer, register, event, browserItems: await items(1), goodBefore };
    check('failure-ui-exact-local-error-remote-generic-result-native-cleanup-and-healthy-target-isolation');
    report.stage = 'failure-ui-matrix';
    for (const theme of ['dark', 'light']) for (const width of [320, 359, 360, 640, 1280])
      for (const index of [0, 1, 2]) await capture(index, theme, width);
    assert.equal(report.screenshots.length, 30);
    report.stage = 'failure-ui-retry';
    const oldRowId = await row(1, name).getAttribute('data-message-id');
    await pages[0].bringToFront();
    await row(0, name).locator(`[data-action=retry-file][data-member-id="${ids[1]}"]`).click();
    await pages[0].waitForFunction(({ id, memberId }) => window.__catalogOwner().fileSender.get(id).targets
      .some(t => t.memberId === memberId && t.notification === 'notified' && !t.retrying && t.content === 'idle'), { id, memberId: ids[1] });
    await pages[1].waitForFunction(id => window.__catalogOwner().fileReceiver.records().some(r => r.source.sourceId === id && r.available && r.state === 'idle'), id);
    const retryBefore = await snapshot(pages[1]);
    const next = retryBefore.received.find(r => r.source.sourceId === id && r.available);
    assert.ok(next.source.sourceSequence > failed.source.sourceSequence); assert.equal(next.intentId, undefined); assert.equal(next.transferId, undefined);
    assert.equal(retryBefore.counters.sinks, states[1].counters.sinks);
    assert.equal(retryBefore.binaryBytes, states[1].binaryBytes);
    const previous = (await items(1)).map(i => i.id);
    await pages[1].bringToFront(); const accept = row(1, name).getByRole('button', { name: '接收文件', exact: true });
    await accept.focus(); await accept.press('Enter'); await finishDownload(1, name, previous);
    const recovered = (await snapshot(pages[1])).received.find(r => r.source.sourceId === id && r.available);
    assert.notEqual(recovered.intentId, failed.intentId); assert.notEqual(recovered.transferId, failed.transferId);
    assert.notEqual(recovered.request.requestId, failed.request.requestId);
    assert.equal(recovered.errorName, undefined); assert.equal(recovered.errorStage, undefined);
    assert.deepEqual((await snapshot(pages[0])).sources.find(s => s.sourceId === id).targets.find(t => t.memberId === ids[2]), goodBefore);
    assert.deepEqual(await items(2), goodDownloads);
    const retained = await pages[1].locator('[data-message-id]').evaluateAll((rows, id) => rows.filter(r => r.dataset.messageId === id)
      .map(r => ({ status: r.querySelector('[data-file-status]').textContent, hint: r.querySelector('[data-file-hint]').textContent })), oldRowId);
    assert.equal(retained.length, 1); assert.equal(retained[0].status, '传输失败'); assert.equal(retained[0].hint, localHint + '；文件源已失效，请原发送者重新发送');
    for (const page of pages.slice(1)) {
      const record = (await snapshot(page)).received.find(r => r.source.sourceId === other);
      assert.equal(record.state, 'idle'); assert.equal(record.intentId, undefined); assert.equal(record.transferId, undefined);
    }
    const retriedTarget = (await snapshot(pages[0])).sources.find(s => s.sourceId === id).targets.find(t => t.memberId === ids[1]);
    assert.deepEqual(retriedTarget.source, recovered.source);
    const close = retryBefore.frames.find(f => f.direction === 'received' && f.type === 'file-source-close' && f.sourceId === id);
    const add = retryBefore.frames.find(f => f.direction === 'received' && f.type === 'file-source-add' && f.sourceId === id && f.sourceSequence === next.source.sourceSequence);
    assert.ok(close && add); assert.ok(close.atMs <= add.atMs);
    for (const key of ['sourceId', 'sourceGeneration', 'sourceSequence']) assert.equal(close[key], failed.source[key]);
    await text(1, '重试后这份已交给浏览器，另一端不用重复接收。');
    report.recovery = { next, recovered, retained, goodDownloads, close, add, retriedTarget };
    check('failure-ui-trusted-retry-new-source-request-transfer-two-system-SHA-and-independent-history');
    assert.equal(report.downloads.length, 2); report.final = await Promise.all(pages.map(snapshot));
  } catch (error) {
    report.failureSnapshots = await Promise.all(pages.map(page => snapshot(page).catch(() => null)));
    for (const [index, page] of pages.entries()) await page.screenshot({ path: path.join(out, `failure-peer-${index}.png`), fullPage: true }).catch(() => {});
    throw error;
  } finally {
    for (const page of pages) await page.evaluate(() => window.__failureUiWrite?.release?.()).catch(() => {});
    for (const page of pages) {
      try {
        if (await page.locator('#transfer-app[data-screen=chat]').count()) { await page.bringToFront(); await exitTransferRoom(page); }
        await page.waitForFunction(() => window.__catalogResources.usedBytes === 0 && !window.__downloadProbe.beforeUnload.size
          && window.__downloadProbe.channels.every(c => c.readyState === 'closed'));
        report.cleanup.push(await page.evaluate(() => ({ reservedBytes: window.__catalogResources.usedBytes,
          protecting: window.__downloadProbe.beforeUnload.size, iframes: document.querySelectorAll('iframe').length })));
      } catch (error) { report.errors.push({ stage: 'failure-ui-cleanup', message: error.message }); }
      await page.close();
    }
  }
}

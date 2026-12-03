import { observeNativeProductDownloads } from './transfer-file-product-observer.mjs';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { hashFile } from './transfer-file-product-download-browser.mjs';
import { observeChannelPreparation } from './transfer-file-channel-observer.mjs';
import { readTransferRoomCode, exitTransferRoom } from './transfer-room-controls.mjs';

// Hold a validated native request's application response. The native owner,
// deadline and cancellation remain intact (the same boundary as timeout tests).
async function holdResponse(page, memberId) {
  await page.evaluate(memberId => {
    const sender = window.__catalogOwner().fileSender, requested = sender.requested;
    const gate = window.__progressResponse = { held: false, released: false };
    sender.requested = function(id, request) {
      if (id !== memberId) return Reflect.apply(requested, this, [id, request]);
      sender.requested = requested;
      Object.assign(gate, { held: true, request: { ...request }, heldAtMs: performance.now() });
      gate.release = () => {
        if (gate.released) return;
        gate.released = true; gate.heldMs = performance.now() - gate.heldAtMs;
        Reflect.apply(requested, sender, [id, request]);
      };
    };
  }, memberId);
}

// Desktop focus/viewport changes can produce trusted pointer movement before
// the planned mouse action. Hold real read frames, not activity or read state,
// so the observed receipt transition has an exact, reproducible boundary.
export async function holdReads(page) {
  await page.evaluate(() => {
    const gate = window.__progressReads = { frames: [], released: false };
    const originals = [], held = [];
    for (const channel of window.__downloadProbe.channels.filter(c => c.label === 'transfer-text-v1')) {
      const send = channel.send; originals.push(() => { channel.send = send; });
      channel.send = function(data) {
        const frame = typeof data === 'string' ? JSON.parse(data) : null;
        if (frame?.type !== 'text-read') return Reflect.apply(send, this, [data]);
        gate.frames.push({ ...frame, channelId: channel.id, label: channel.label });
        held.push(() => Reflect.apply(send, channel, [data]));
      };
    }
    gate.release = () => {
      if (gate.released) return;
      gate.released = true; originals.forEach(restore => restore()); held.forEach(send => send());
    };
  });
}

// Let the first actual write settle and publish nonzero progress. Hold the
// second only AFTER the native writer has accepted its bytes; never fake a sink.
export async function holdSecondWrite(page) {
  await page.evaluate(() => {
    const original = WritableStreamDefaultWriter.prototype.write;
    const gate = window.__progressWrite = { writes: 0, nativeBytes: 0, held: false, released: false };
    const pending = new Promise(resolve => { gate.release = () => {
      if (gate.released) return;
      gate.released = true; gate.heldMs = gate.held ? performance.now() - gate.heldAtMs : 0;
      WritableStreamDefaultWriter.prototype.write = original; resolve();
    }; });
    WritableStreamDefaultWriter.prototype.write = function(chunk) {
      if (!(chunk instanceof Uint8Array) || !chunk.length) return Reflect.apply(original, this, [chunk]);
      const count = ++gate.writes;
      const writing = Reflect.apply(original, this, [chunk]).then(value => { gate.nativeBytes += chunk.byteLength; return value; });
      if (count !== 2) return writing;
      WritableStreamDefaultWriter.prototype.write = original;
      return writing.then(() => { gate.held = true; gate.heldAtMs = performance.now(); return pending; });
    };
  });
}

export async function verifyFileCatalogProductProgressUi({ base, owned, downloadPages, items, report, check, out, snapshot }) {
  const pages = [], ids = [];
  const bytes = Buffer.alloc(1024 * 1024 + 19, 67);
  const expected = { sizeBytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
  const row = (index, name) => pages[index].locator('[data-file-presentation=catalog]').filter({ hasText: name });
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
  async function finishDownload(index, name, previous) {
    const page = pages[index];
    await page.waitForFunction(name => window.__catalogOwner().fileReceiver.records().some(r => r.source.name === name
      && r.state === 'delivered' && r.cleanup === 'complete'), name);
    await downloadPages[index].waitForFunction(previous => Array.from(document.querySelector('downloads-manager')?.items_ ?? [])
      .some(item => item.state === 2 && !previous.includes(item.id)), previous, { polling: 100 });
    const item = (await items(index)).find(item => item.state === 2 && !previous.includes(item.id));
    const actual = await hashFile(item.filePath); assert.deepEqual(actual, expected);
    const state = await snapshot(page), file = state.rows.find(r => r.file.name === name).file;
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
      window.__progressNodes = { focus: document.activeElement, scrollTop: stream.scrollTop,
        height: stream.scrollHeight, viewport: stream.clientHeight,
        rows: [...document.querySelectorAll('[data-message-id]')].map(row => ({ row, id: row.dataset.messageId,
          time: row.querySelector('time'), timeText: row.querySelector('time')?.textContent })) };
    });
  }
  async function preserved(page) {
    const state = await page.evaluate(() => {
      const saved = window.__progressNodes;
      const stream = document.querySelector('[data-message-stream]');
      return { focus: document.activeElement === saved.focus,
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
    assert.equal(state.nodes, true); assert.equal(state.focus, true); assert.ok(Math.abs(state.anchorDelta) <= 1, JSON.stringify(state));
    return state;
  }
  async function capture(index, name, theme, width, stage) {
    const page = pages[index], fileRow = row(index, name);
    await page.bringToFront();
    const stable = await preserved(page);
    const metrics = await fileRow.evaluate(element => {
      const bounds = e => { const r = e.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }; };
      const visible = e => e.checkVisibility();
      return { row: bounds(element), stream: bounds(document.querySelector('[data-message-stream]')), input: bounds(document.querySelector('textarea')),
        overflow: document.documentElement.scrollWidth > innerWidth + 1, phase: element.dataset.filePhase,
        name: element.querySelector('.transfer-file-identity strong').getAttribute('aria-label'),
        suffix: element.querySelector('[data-file-name-end]').textContent, status: element.querySelector('[data-file-status]').textContent,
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
    if (index === 1) {
      assert.equal(metrics.phase, stage);
      assert.equal(metrics.status, { waiting: '等待原发送者响应', opening: '正在准备下载', transferring: '传输中' }[stage]);
      assert.deepEqual(metrics.controls.map(b => b.action), ['cancel-file', 'close-file']);
      assert.equal(file.memberId, ids[0]); assert.ok(file.intentId && file.requestId && file.requestGeneration);
      if (stage === 'waiting') assert.equal(file.transferId, undefined);
      else assert.ok(file.transferId);
      if (stage === 'transferring') assert.ok(file.writtenBytes > 0 && file.writtenBytes < bytes.length);
      else assert.equal(file.writtenBytes, 0);
      assert.equal(state.protecting, 1); assert.equal(state.requestActivity, 1);
    } else {
      const good = metrics.targets.find(t => t.id === ids[2]), slow = metrics.targets.find(t => t.id === ids[1]);
      assert.equal(good.status, '已交给对方浏览器'); assert.deepEqual(good.actions, []);
      assert.equal(slow.status, { waiting: '已通知，等待对方选择', opening: '对方正在准备接收', transferring: '传输中' }[stage]);
      assert.deepEqual(slow.actions, ['cancel-file']); assert.ok(metrics.targets.every(t => t.name && !t.hint));
    }
    const screenshot = `${theme}-${width}-${stage}-${index ? 'receiver' : 'sender'}.png`;
    await page.screenshot({ path: path.join(out, screenshot), fullPage: true });
    (report.screenshots ??= []).push({ screenshot, theme, width, height: 1000, stage, index, memberId: ids[index], file, metrics, stable });
    check(`progress-ui-${theme}-${width}-${stage}-peer-${index}`);
  }
  try {
    report.stage = 'progress-ui-join';
    for (const [index, chrome] of owned.entries()) {
      const page = await chrome.context.newPage(); pages.push(page); page.setDefaultTimeout(30000);
      await observeNativeProductDownloads(page, report, { index });
      await page.addInitScript(observeChannelPreparation);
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
    await text(0, '请按需要接收，传输中仍可阅读消息。');
    const other = await send('稍后处理_未选择文件.txt', Buffer.from('Keep this source unselected.'));
    await text(2, '**核对要点**\n\n- 按需选择接收\n- 传输状态逐端显示\n\n> 完成后请查看浏览器下载列表。');
    report.initial = await Promise.all(pages.map(snapshot));
    for (const state of report.initial) {
      assert.deepEqual(state.counters, { slices: 0, wholeReads: 0, integrity: 0, sinks: 0 });
      assert.equal(state.binaryBytes, 0); assert.equal(state.iframes, 0); assert.equal(state.protecting, 0);
    }
    for (const theme of ['dark', 'light']) for (const width of [320, 359, 360, 640, 1280]) {
      report.stage = `progress-ui-${theme}-${width}`;
      for (const page of pages) {
        await page.setViewportSize({ width, height: 1000 });
        await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
      }
      const pendingText = `${theme}/${width}：这一份单独接收，另一份稍后处理。`;
      await holdReads(pages[1]);
      await text(0, pendingText, false);
      const name = `现场资料_中英混排_transfer_请求准备传输_${theme}-${width}-final.bin`, id = await send(name, bytes);
      await pages[0].bringToFront(); await row(0, name).locator('summary').click();
      const previousGood = (await items(2)).map(item => item.id);
      await pages[2].bringToFront(); await row(2, name).getByRole('button', { name: '接收文件', exact: true }).click();
      await finishDownload(2, name, previousGood);
      // Finish font/entry animation setup before beginning bounded native waits.
      for (const page of pages) await page.waitForFunction(() => [...document.querySelectorAll('[data-message-id]')]
        .every(row => row.getAnimations().every(animation => animation.playState === 'finished')), null, { timeout: 5000 });
      await holdResponse(pages[0], ids[1]); await holdSecondWrite(pages[1]);
      await pages[1].evaluate(() => Object.assign(window.__channelPreparation, { armed: true, held: false, released: false }));
      const previousSlow = (await items(1)).map(item => item.id);
      await pages[1].bringToFront();
      const accept = row(1, name).getByRole('button', { name: '接收文件', exact: true });
      await accept.focus(); await accept.press('Enter');
      await pages[0].waitForFunction(() => window.__progressResponse.held);
      await pages[1].waitForFunction(() => window.__channelPreparation.held);
      await remember(pages[0], row(0, name), row(0, name).locator('summary'));
      await remember(pages[1], row(1, name), row(1, name).getByRole('button', { name: '取消接收', exact: true }));
      const beforeRead = await pages[0].evaluate(value => window.__catalogOwner().view.messages.find(m => m.text === value), pendingText);
      assert.notEqual(beforeRead.textReceipt.recipients.find(t => t.memberId === ids[1]).readStatus, 'read');
      await pages[1].bringToFront(); await pages[1].mouse.move(75, 115); await pages[1].mouse.move(155, 175);
      await pages[1].waitForFunction(() => window.__progressReads.frames.length > 0);
      const readFrames = await pages[1].evaluate(() => { window.__progressReads.release(); return window.__progressReads.frames; });
      assert.ok(readFrames.length <= 2, 'Only current bounded read frames are held');
      await pages[0].waitForFunction(value => window.__catalogOwner().view.messages.find(m => m.text === value)
        .textReceipt.recipients.every(t => t.readStatus === 'read'), pendingText);
      const afterRead = await pages[0].evaluate(value => window.__catalogOwner().view.messages.find(m => m.text === value), pendingText);
      assert.equal(afterRead.id, beforeRead.id);
      (report.readTransitions ??= []).push({ beforeRead, afterRead, readFrames, preserved: await Promise.all(pages.slice(0, 2).map(preserved)) });
      check(`progress-ui-${theme}-${width}-actual-read-update-preserves-file-focus-nodes-and-scroll`);
      const states = [];
      for (const stage of ['waiting', 'opening', 'transferring']) {
        await pages[1].waitForFunction(({ id, stage }) => window.__catalogOwner().fileReceiver.records()
          .some(r => r.source.sourceId === id && r.state === stage), { id, stage });
        if (stage === 'opening') await pages[0].waitForFunction(({ id, memberId }) => window.__catalogOwner().fileSender.get(id).targets
          .some(t => t.memberId === memberId && t.content === 'offered'), { id, memberId: ids[1] });
        if (stage === 'transferring') {
          await pages[1].waitForFunction(() => window.__progressWrite.held);
          await pages[0].waitForFunction(({ id, memberId }) => window.__catalogOwner().fileSender.get(id).targets
            .some(t => t.memberId === memberId && t.content === 'transferring'), { id, memberId: ids[1] });
        }
        states.push({ stage, snapshots: await Promise.all(pages.map(snapshot)) });
        for (const index of [0, 1]) await capture(index, name, theme, width, stage);
        if (stage === 'waiting') await pages[0].evaluate(() => window.__progressResponse.release());
        if (stage === 'opening') await pages[1].evaluate(() => window.__channelPreparation.release());
      }
      const request = states[0].snapshots[1].received.find(r => r.source.sourceId === id).request;
      for (const state of states) {
        const record = state.snapshots[1].received.find(r => r.source.sourceId === id);
        assert.deepEqual(record.request, request);
        assert.equal(record.intentId, states[0].snapshots[1].received.find(r => r.source.sourceId === id).intentId);
        for (const side of [0, 1]) assert.ok(state.snapshots[side].frames.some(f => f.type === 'file-source-request'
          && f.direction === (side ? 'sent' : 'received') && identityKeys.every(key => f[key] === request[key])));
        const good = state.snapshots[0].sources.find(s => s.sourceId === id).targets.find(t => t.memberId === ids[2]);
        assert.equal(good.content, 'delivered'); assert.equal(good.cleanup, 'complete');
      }
      await pages[1].evaluate(() => window.__progressWrite.release());
      await finishDownload(1, name, previousSlow);
      const responseGate = await pages[0].evaluate(() => { const { release, ...data } = window.__progressResponse; return data; });
      const writeGate = await pages[1].evaluate(() => { const { release, ...data } = window.__progressWrite; return data; });
      assert.ok(responseGate.heldMs < 15000); assert.ok(writeGate.heldMs < 15000);
      for (const page of pages.slice(1)) {
        const record = (await snapshot(page)).received.find(r => r.source.sourceId === other);
        assert.equal(record.state, 'idle'); assert.equal(record.intentId, undefined); assert.equal(record.transferId, undefined);
      }
      report.cases.push({ theme, width, name, sourceId: id, states, responseGate, writeGate });
      check(`progress-ui-${theme}-${width}-exact-intent-three-states-two-system-SHA-independent-source`);
    }
    assert.equal(report.screenshots.length, 60); assert.equal(report.downloads.length, 20);
    report.final = await Promise.all(pages.map(snapshot));
  } catch (error) {
    report.failureSnapshots = await Promise.all(pages.map(page => snapshot(page).catch(() => null)));
    for (const [index, page] of pages.entries()) await page.screenshot({ path: path.join(out, `failure-peer-${index}.png`), fullPage: true }).catch(() => {});
    throw error;
  } finally {
    for (const page of pages) await page.evaluate(() => {
      window.__progressResponse?.release?.();
      window.__progressReads?.release?.();
      if (!window.__channelPreparation?.released) window.__channelPreparation?.release?.();
      window.__progressWrite?.release?.();
    }).catch(() => {});
    for (const page of pages) {
      try {
        if (await page.locator('#transfer-app[data-screen=chat]').count()) { await page.bringToFront(); await exitTransferRoom(page); }
        await page.waitForFunction(() => window.__catalogResources.usedBytes === 0 && !window.__downloadProbe.beforeUnload.size
          && window.__downloadProbe.channels.every(c => c.readyState === 'closed'));
        report.cleanup.push(await page.evaluate(() => ({ reservedBytes: window.__catalogResources.usedBytes,
          protecting: window.__downloadProbe.beforeUnload.size, iframes: document.querySelectorAll('iframe').length })));
      } catch (error) { report.errors.push({ stage: 'progress-ui-cleanup', message: error.message }); }
      await page.close();
    }
  }
}

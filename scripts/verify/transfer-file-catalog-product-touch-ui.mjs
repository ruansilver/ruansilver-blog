import { observeNativeProductDownloads } from './transfer-file-product-observer.mjs';
import assert from 'node:assert/strict';
import path from 'node:path';
import { parkTestDisplayPointer } from './x11-test-display.mjs';
import { createHash } from 'node:crypto';
import { fileCatalogUiChecks } from './transfer-file-catalog-ui-checks.mjs';
import { observeChannelPreparation } from './transfer-file-channel-observer.mjs';
import { observeActivity } from './transfer-text-read-activity-browser.mjs';
import { readTransferRoomCode, exitTransferRoom } from './transfer-room-controls.mjs';

// Actual product messages and owners. Only the real SW consumed callback is
// briefly held to make a preparation cancellation reachable through the UI.
export async function verifyFileCatalogProductTouchUi({ base, owned, downloadPages, items, report, check, out, snapshot }) {
  const pages = [], ids = [], touchSessions = [];
  const name = '现场资料_中英混排_transfer_触屏交互与逐端接收说明_2026-final.bin';
  const otherName = '稍后接收_独立资料.txt';
  const receiptText = '这份资料可以分别接收，详情中可核对每位成员的回执。';
  const bytes = Buffer.alloc(1024 * 1024 + 29, 73);
  const expected = { sizeBytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
  const { finishDownload } = fileCatalogUiChecks({ pages, ids, downloadPages, items, report, snapshot, expected });
  const fileRow = (index, fileName = name) => pages[index].locator('[data-file-presentation=catalog]').filter({ hasText: fileName }).last();
  let receiptId;
  const receiptRow = () => pages[0].locator(`[data-message-id="${receiptId}"]`);
  const trigger = () => receiptRow().locator('[data-receipt-trigger]');
  const panel = () => receiptRow().locator('[data-receipt-details]');
  const focused = locator => locator.evaluate(e => document.activeElement === e);
  async function openState(open) {
    await pages[0].waitForFunction(({ id, open }) => {
      const row = [...document.querySelectorAll('[data-message-id]')].find(e => e.dataset.messageId === id);
      return row?.querySelector('[data-receipt-trigger]').getAttribute('aria-expanded') === String(open)
        && row.querySelector('[data-receipt-details]').matches(':popover-open') === open;
    }, { id: receiptId, open });
  }
  // Native CDP touch events target the existing system default context. No
  // Playwright download interception or separate emulated/incognito context.
  async function point(index, locator) {
    await locator.scrollIntoViewIfNeeded();
    const box = await locator.boundingBox(); assert.ok(box);
    return { x: box.x + box.width / 2, y: box.y + box.height / 2, id: 1, radiusX: 1, radiusY: 1, force: 1 };
  }
  async function tapPoint(index, p) {
    await touchSessions[index].send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [p] });
    await touchSessions[index].send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  }
  async function tap(index, locator) { await tapPoint(index, await point(index, locator)); }
  async function move(index) {
    // The app header is inside the real visible document, outside scrollable
    // messages. One native move grants activity without requiring inertia.
    await touchSessions[index].send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 30, y: 100, id: 1 }] });
    await touchSessions[index].send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: 90, y: 100, id: 1 }] });
  }
  async function end(index) { await touchSessions[index].send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }); }
  async function send(fileName, buffer) {
    await pages[0].getByLabel('选择文件', { exact: true }).setInputFiles({ name: fileName, mimeType: 'application/octet-stream', buffer });
    await tap(0, pages[0].getByRole('button', { name: '发送', exact: true }));
    await pages[0].waitForFunction(name => {
      const file = window.__catalogOwner().view.messages.find(m => m.file?.name === name)?.file;
      return file && window.__catalogOwner().fileSender.get(file.sourceId).targets.every(t => t.notification === 'notified');
    }, fileName);
    for (const page of pages.slice(1)) await page.waitForFunction(name => window.__catalogOwner().fileReceiver.records()
      .some(r => r.source.name === name && r.available), fileName);
    return pages[0].evaluate(name => window.__catalogOwner().view.messages.find(m => m.file?.name === name).file.sourceId, fileName);
  }
  async function message(value) {
    await pages[0].waitForFunction(value => window.__catalogOwner().view.messages.some(m => m.text === value
      && m.textReceipt?.recipients.length === 2 && m.textReceipt.recipients.every(t => t.status === 'confirmed')), value);
    const msg = await pages[0].evaluate(value => window.__catalogOwner().view.messages.find(m => m.text === value), value);
    assert.deepEqual(msg.textReceipt.recipients.map(t => t.memberId).sort(), ids.slice(1).sort());
    return msg;
  }
  async function sendText(value) {
    await pages[0].getByLabel('输入消息').fill(value);
    await tap(0, pages[0].getByRole('button', { name: '发送', exact: true }));
    return message(value);
  }
  async function readBoundary() {
    const first = await sendText(receiptText);
    for (const index of [1, 2]) {
      await pages[index].waitForFunction(value => window.__catalogOwner().view.messages.some(m => m.text === value), receiptText);
      await tap(index, pages[index].getByLabel('输入消息'));
    }
    // Negative window exceeds the production 100ms read flush; no read frame
    // is held. All native mouse/touch movements are recorded and rejected.
    await pages[0].evaluate(() => new Promise(resolve => setTimeout(resolve, 250)));
    const afterTap = await message(receiptText);
    assert.ok(afterTap.textReceipt.recipients.every(t => t.readStatus === 'unread'), JSON.stringify(afterTap));
    for (const index of [1, 2]) {
      const events = await pages[index].evaluate(() => window.__touchEvents);
      assert.ok(events.some(e => e.type === 'click' && e.pointerType === 'touch'));
      assert.equal(events.filter(e => e.type === 'touchmove' || e.type === 'pointermove' && e.pointerType === 'mouse').length, 0, JSON.stringify(events));
      assert.equal(await pages[index].evaluate(() => window.__touchTextFrames.filter(f => f.type === 'text-read' && f.direction === 'sent').length), 0);
    }
    check('touch-ui-tap-ACKs-two-targets-without-read-or-mouse-activity');

    const futureText = '**下一条资料**：这条文字在滑动之后到达，等待下一次活动。';
    await pages[0].getByLabel('输入消息').fill(futureText);
    const sendPoint = await point(0, pages[0].getByRole('button', { name: '发送', exact: true }));
    // Hold the original RTC callbacks while the sender uses a separate browser.
    // Keep the capture on the trusted move and prove the later frame arrived
    // before releasing those callbacks, independent of CDP scheduling latency.
    const recipients = pages.slice(1);
    await Promise.all(recipients.map(page => page.evaluate(() => { window.__activity.hold = true; })));
    await Promise.all([1, 2].map(move));
    await Promise.all(recipients.map(page => page.waitForFunction(() => window.__activity.timers.size === 1
      && window.__activity.events.some(event => event.type === 'touchmove' && event.trusted))));
    await tapPoint(0, sendPoint);
    await Promise.all([1, 2].map(end));
    const future = await message(futureText);
    await Promise.all(recipients.map(page => page.waitForFunction(text => window.__touchTextFrames
      .some(frame => frame.type === 'text' && frame.direction === 'received' && frame.text === text), futureText)));
    await Promise.all(recipients.map(page => page.evaluate(() => {
      window.__activity.hold = false;
      window.__activity.flush();
    })));
    await pages[0].waitForFunction(id => window.__catalogOwner().view.messages.find(m => m.id === id)
      .textReceipt.recipients.every(t => t.readStatus === 'read'), first.id);
    await pages[0].evaluate(() => new Promise(resolve => setTimeout(resolve, 250)));
    const afterMove = await message(receiptText), futureUnread = await message(futureText);
    assert.ok(futureUnread.textReceipt.recipients.every(t => t.readStatus === 'unread'), JSON.stringify(futureUnread));
    const boundaries = [];
    for (const index of [1, 2]) {
      const trace = await pages[index].evaluate(() => ({ events: window.__touchEvents, frames: window.__touchTextFrames }));
      const received = trace.frames.find(f => f.type === 'text' && f.text === receiptText && f.direction === 'received');
      const later = trace.frames.find(f => f.type === 'text' && f.text === futureText && f.direction === 'received');
      const activity = trace.events.filter(e => e.type === 'touchmove').at(-1);
      const read = trace.frames.find(f => f.type === 'text-read' && f.direction === 'sent');
      assert.ok(received && later && activity && read, JSON.stringify(trace));
      assert.ok(activity.trusted && activity.visibility === 'visible');
      assert.equal(read.sequence, received.sequence); assert.equal(read.channelId, received.channelId);
      assert.ok(later.sequence > read.sequence); assert.ok(later.atMs > activity.atMs);
      assert.ok(later.atMs < read.atMs, 'future text must arrive before the scheduled read flush: ' + JSON.stringify({ activity, later, read }));
      assert.equal(trace.events.filter(e => e.type === 'pointermove' && e.pointerType === 'mouse').length, 0);
      assert.ok(trace.frames.some(f => f.type === 'text-ack' && f.direction === 'sent' && f.sequence === received.sequence && f.channelId === received.channelId));
      assert.ok(trace.frames.some(f => f.type === 'text-ack' && f.direction === 'sent' && f.sequence === later.sequence && f.channelId === later.channelId));
      boundaries.push({ index, memberId: ids[index], received, activity, later, read });
    }
    check('touch-ui-synchronous-touchmove-boundary-excludes-arrival-before-read-flush');
    // A second tap still cannot read the later message. The next native move can.
    for (const index of [1, 2]) await tap(index, pages[index].getByLabel('输入消息'));
    await pages[0].evaluate(() => new Promise(resolve => setTimeout(resolve, 250)));
    assert.ok((await message(futureText)).textReceipt.recipients.every(t => t.readStatus === 'unread'));
    await Promise.all([1, 2].map(async index => { await move(index); await end(index); }));
    await pages[0].waitForFunction(id => window.__catalogOwner().view.messages.find(m => m.id === id)
      .textReceipt.recipients.every(t => t.readStatus === 'read'), future.id);
    report.readBoundaries = { first, afterTap, afterMove, futureUnread, boundaries, futureRead: await message(futureText) };
    report.textReceipts = [{ from: 0, message: afterMove }, { from: 0, message: report.readBoundaries.futureRead }];
    check('touch-ui-later-message-needs-next-native-move-two-exact-ACK-read-targets');
    return first.id;
  }
  async function remember(index, excluded = []) {
    await pages[index].evaluate(excluded => {
      window.__touchNodes = [...document.querySelectorAll('[data-message-id]')].filter(row => !excluded.includes(row.dataset.messageId))
        .map(row => ({ row, id: row.dataset.messageId, time: row.querySelector('time'), timeText: row.querySelector('time')?.textContent }));
    }, excluded);
  }
  async function preserved(index) {
    assert.equal(await pages[index].evaluate(() => window.__touchNodes.every(({ row, id, time, timeText }) => row.isConnected
      && [...document.querySelectorAll('[data-message-id]')].find(e => e.dataset.messageId === id) === row
      && row.querySelector('time') === time && row.querySelector('time')?.textContent === timeText)), true);
  }
  async function capture(kind, theme, width) {
    const page = pages[0], locator = kind === 'file-details' ? fileRow(0) : receiptRow();
    const metrics = await locator.evaluate((element, kind) => {
      const bounds = e => { const r = e.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }; };
      const stream = document.querySelector('[data-message-stream]');
      const target = kind === 'file-details' ? element : element.querySelector('[data-receipt-trigger]');
      const details = kind === 'receipt' ? element.querySelector('[data-receipt-details]') : null;
      return { row: bounds(element), target: bounds(target), stream: bounds(stream), input: bounds(document.querySelector('textarea')),
        top: stream.scrollTop, bottomGap: stream.scrollHeight - stream.clientHeight - stream.scrollTop,
        overflow: document.documentElement.scrollWidth > innerWidth + 1,
        name: element.querySelector('.transfer-file-identity strong')?.getAttribute('aria-label'),
        suffix: element.querySelector('[data-file-name-end]')?.textContent,
        open: kind === 'file-details' ? element.querySelector('details').open : details.matches(':popover-open'),
        panel: details ? bounds(details) : null,
        targets: [...element.querySelectorAll('[data-receipt-target]')].map(e => ({ id: e.dataset.memberId,
          ack: e.querySelector('[data-receipt-ack]').dataset.receiptAck, read: e.querySelector('[data-receipt-read]').dataset.receiptRead,
          name: e.querySelector('.transfer-receipt-name').textContent })),
        controls: [...element.querySelectorAll('button,summary')].filter(e => e.checkVisibility()).map(e => ({
          label: e.getAttribute('aria-label') ?? e.textContent, action: e.dataset.action, ...bounds(e) })) };
    }, kind);
    assert.equal(metrics.overflow, false); assert.equal(metrics.open, true);
    assert.ok(metrics.target.top >= metrics.stream.top - 1 && metrics.target.bottom <= metrics.stream.bottom + 1, JSON.stringify(metrics));
    assert.ok(metrics.stream.bottom <= metrics.input.top + 1);
    assert.ok(metrics.controls.every(b => b.width >= 44 && b.height >= 44 && b.left >= -1 && b.right <= width + 1), JSON.stringify(metrics));
    if (kind === 'file-details') { assert.equal(metrics.name, name); assert.ok(metrics.suffix.endsWith('-final.bin')); }
    else {
      assert.ok(metrics.panel.left >= -1 && metrics.panel.right <= width + 1 && metrics.panel.top >= -1 && metrics.panel.bottom <= metrics.input.top + 1, JSON.stringify(metrics));
      assert.deepEqual(metrics.targets.map(t => t.id).sort(), ids.slice(1).sort());
      assert.ok(metrics.targets.every(t => t.name && t.ack === 'confirmed' && t.read === 'read'));
    }
    await preserved(0);
    const screenshot = `${theme}-${width}-${kind}.png`;
    await page.screenshot({ path: path.join(out, screenshot), fullPage: true });
    (report.screenshots ??= []).push({ screenshot, theme, width, height: 1000, kind, metrics });
    check(`touch-ui-${theme}-${width}-${kind}-geometry-and-stable-nodes`);
  }
  async function interactions(theme, width) {
    const page = pages[0], summary = fileRow(0).locator('summary'), details = fileRow(0).locator('details');
    await page.setViewportSize({ width, height: 1000 });
    await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
    await page.evaluate(() => document.fonts.ready);
    await page.waitForFunction(() => [...document.querySelectorAll('[data-message-id]')].every(e => e.getAnimations().every(a => a.playState === 'finished')));
    await remember(0);
    if (await details.evaluate(e => e.open)) await tap(0, summary);
    await tap(0, summary); assert.equal(await details.evaluate(e => e.open), true);
    await tap(0, summary); assert.equal(await details.evaluate(e => e.open), false);
    await tap(0, summary); assert.equal(await details.evaluate(e => e.open), true);
    await fileRow(0).scrollIntoViewIfNeeded(); await capture('file-details', theme, width);
    await tap(0, summary); assert.equal(await details.evaluate(e => e.open), false);
    check(`touch-ui-${theme}-${width}-native-details-tap-and-retap`);

    await tap(0, trigger()); await openState(true);
    await tap(0, trigger()); await openState(false);
    await tap(0, trigger()); await openState(true);
    await tap(0, panel().locator('.transfer-receipt-name').first());
    await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 180))); await openState(true);
    await preserved(0);
    await tap(0, page.getByLabel('输入消息')); await openState(false);
    assert.equal(await focused(page.getByLabel('输入消息')), true);
    await tap(0, trigger()); await openState(true); await capture('receipt', theme, width);
    await tap(0, page.getByLabel('输入消息')); await openState(false);
    check(`touch-ui-${theme}-${width}-receipt-pin-retap-content-outside-and-focus`);
  }
  try {
    report.stage = 'touch-ui-join';
    // Activating a native Chrome window can synthesize a real mouse movement at
    // the X server's pointer position. Park only our owned Xephyr pointer in
    // browser chrome, outside every page; retain all DOM event observation.
    report.parkedPointer = parkTestDisplayPointer(report.isolation.display);
    for (const [index, chrome] of owned.entries()) {
      const page = await chrome.context.newPage(); pages.push(page); page.setDefaultTimeout(30000);
      await observeNativeProductDownloads(page, report, { index });
      await page.addInitScript(observeChannelPreparation);
    await page.addInitScript(observeActivity);
      const cdp = await chrome.context.newCDPSession(page); touchSessions.push(cdp);
      await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
      await page.setViewportSize({ width: 1280, height: 1000 });
      await page.addInitScript(() => {
        window.__touchEvents = []; window.__touchTextFrames = [];
        for (const type of ['click', 'pointerdown', 'pointermove', 'touchstart', 'touchmove', 'touchend', 'visibilitychange']) document.addEventListener(type, event => {
          const target = event.target instanceof Element ? event.target : null;
          window.__touchEvents.push({ type, trusted: event.isTrusted, pointerType: event.pointerType,
            action: target?.closest('[data-action]')?.getAttribute('data-action'), tag: target?.tagName,
            receipt: Boolean(target?.closest('[data-receipt-trigger]')), memberId: target?.closest('[data-member-id]')?.getAttribute('data-member-id'),
            row: target?.closest('[data-message-id]')?.getAttribute('data-message-id'), visibility: document.visibilityState, atMs: performance.now() });
        }, true);
      });
      page.on('pageerror', error => report.errors.push({ index, message: error.message }));
      await page.goto(base + '/transfer/'); await page.waitForSelector('#transfer-app[data-controller-ready=true]');
    }
    await tap(0, pages[0].getByRole('button', { name: '创建房间', exact: true }));
    await pages[0].waitForSelector('#transfer-app[data-screen=chat]');
    const roomCode = await readTransferRoomCode(pages[0]);
    for (const page of pages.slice(1)) await page.getByLabel('房间码', { exact: true }).fill(roomCode);
    for (const page of pages) {
      await page.waitForFunction(() => [...window.__catalogOwner().fileCapabilities.values()].filter(v => v.ready).length === 2);
      ids.push(await page.evaluate(() => window.__catalogOwner().view.selfId));
    }
    report.memberIds = ids;
    report.touchCapabilities = await Promise.all(pages.map(page => page.evaluate(() => ({ maxTouchPoints: navigator.maxTouchPoints,
      coarse: matchMedia('(pointer: coarse)').matches, fine: matchMedia('(pointer: fine)').matches,
      hover: matchMedia('(hover: hover)').matches, visibility: document.visibilityState }))));
    assert.ok(report.touchCapabilities.every(c => c.maxTouchPoints === 1 && c.coarse && !c.hover && c.visibility === 'visible'));
    for (const page of pages) await page.evaluate(() => {
      // Install after all native channels exist; original send and receive
      // handlers are preserved. This observes text/ACK/read only, never holds it.
      for (const [channelId, channel] of window.__downloadProbe.channels.entries()) {
        if (channel.label !== 'transfer-text-v1') continue;
        const record = (data, direction, trusted) => window.__touchTextFrames.push({ ...JSON.parse(data), channelId, direction, trusted, atMs: performance.now() });
        const original = channel.send;
        channel.send = function(data) { const result = Reflect.apply(original, this, [data]); record(data, 'sent', null); return result; };
        channel.addEventListener('message', e => record(e.data, 'received', e.isTrusted));
      }
    });
    const other = await send(otherName, Buffer.from('Independent source remains unselected.'));
    report.stage = 'touch-ui-read-boundary';
    receiptId = await readBoundary();
    const id = await send(name, bytes);
    report.initial = await Promise.all(pages.map(snapshot));
    for (const state of report.initial) {
      assert.deepEqual(state.counters, { slices: 0, wholeReads: 0, integrity: 0, sinks: 0 });
      assert.equal(state.binaryBytes, 0); assert.equal(state.iframes, 0); assert.equal(state.protecting, 0);
    }
    check('touch-ui-real-catalogs-two-target-text-ACK-read-and-zero-early-content');
    report.stage = 'touch-ui-matrix';
    for (const theme of ['dark', 'light']) for (const width of [320, 359, 360, 640, 1280]) await interactions(theme, width);
    assert.equal(report.screenshots.length, 20);

    report.stage = 'touch-ui-target-actions';
    for (const page of pages) await page.setViewportSize({ width: 1280, height: 1000 });
    const previousGood = (await items(2)).map(i => i.id);
    await tap(2, fileRow(2).getByRole('button', { name: '接收文件', exact: true }));
    await finishDownload(2, name, previousGood);
    const good = (await snapshot(pages[0])).sources.find(s => s.sourceId === id).targets.find(t => t.memberId === ids[2]);
    const goodDownloads = await items(2), old = (await snapshot(pages[1])).received.find(r => r.source.sourceId === id);
    await tap(0, fileRow(0).locator('summary'));
    const cancel = fileRow(0).locator(`[data-action=cancel-file][data-member-id="${ids[1]}"]`);
    await tap(0, cancel);
    await pages[0].waitForFunction(({ id, memberId }) => window.__catalogOwner().fileSender.get(id).targets.some(t =>
      t.memberId === memberId && t.closure === 'acknowledged'), { id, memberId: ids[1] });
    await pages[1].waitForFunction(id => !window.__catalogOwner().fileReceiver.records().some(r => r.source.sourceId === id && r.available), id);
    assert.equal((await snapshot(pages[1])).counters.sinks, 0);
    await tap(0, fileRow(0).locator(`[data-action=retry-file][data-member-id="${ids[1]}"]`));
    await pages[1].waitForFunction(id => window.__catalogOwner().fileReceiver.records().some(r => r.source.sourceId === id && r.available && r.state === 'idle'), id);
    const renewed = (await snapshot(pages[1])).received.find(r => r.source.sourceId === id && r.available);
    assert.ok(renewed.source.sourceSequence > old.source.sourceSequence); assert.equal(renewed.intentId, undefined);
    assert.equal((await snapshot(pages[1])).counters.sinks, 0);
    check('touch-ui-tap-target-cancel-and-renotify-new-source-zero-early-sink');

    await pages[1].evaluate(() => { window.__channelPreparation.armed = true; });
    await tap(1, fileRow(1).getByRole('button', { name: '接收文件', exact: true }));
    await pages[1].waitForFunction(id => window.__channelPreparation.held && window.__catalogOwner().fileReceiver.records()
      .some(r => r.source.sourceId === id && r.available && r.state === 'opening'), id);
    const opening = (await snapshot(pages[1])).received.find(r => r.source.sourceId === id && r.available);
    assert.ok(opening.intentId && opening.request && opening.transferId);
    await tap(1, fileRow(1).getByRole('button', { name: '取消接收', exact: true }));
    await pages[1].waitForFunction(id => window.__catalogOwner().fileReceiver.records().some(r => r.source.sourceId === id
      && r.available && r.state === 'cancelled' && r.cleanup === 'complete'), id);
    await pages[1].evaluate(() => window.__channelPreparation.release());
    const cancelled = await snapshot(pages[1]);
    assert.equal(cancelled.protecting, 0); assert.equal(cancelled.requestActivity, 0); assert.equal(cancelled.binaryBytes, 0);
    const previousRetry = (await items(1)).map(i => i.id);
    await tap(1, fileRow(1).getByRole('button', { name: '重试接收文件', exact: true })); await finishDownload(1, name, previousRetry);
    const recovered = (await snapshot(pages[1])).received.find(r => r.source.sourceId === id && r.available);
    assert.notEqual(recovered.intentId, opening.intentId); assert.notEqual(recovered.request.requestId, opening.request.requestId);
    assert.notEqual(recovered.transferId, opening.transferId); assert.deepEqual(recovered.source, opening.source);
    assert.deepEqual((await snapshot(pages[0])).sources.find(s => s.sourceId === id).targets.find(t => t.memberId === ids[2]), good);
    assert.deepEqual(await items(2), goodDownloads);
    report.actions = { old, renewed, opening, cancelled, recovered, good, goodDownloads };
    check('touch-ui-receive-cancel-tap-retry-new-intent-request-transfer-two-system-SHA');

    report.stage = 'touch-ui-close-focus';
    const receivedRowId = await fileRow(1).getAttribute('data-message-id');
    await remember(1, [receivedRowId]);
    await tap(1, fileRow(1).getByRole('button', { name: '关闭文件', exact: true }));
    assert.equal(await pages[1].locator('[data-message-id]').evaluateAll((rows, id) => rows.filter(e => e.dataset.messageId === id).length, receivedRowId), 0);
    assert.equal(await focused(pages[1].getByLabel('输入消息')), true); await preserved(1);
    const sentRowId = await fileRow(0).getAttribute('data-message-id');
    await remember(0, [sentRowId]); await remember(2);
    await tap(2, pages[2].getByLabel('输入消息'));
    await tap(0, fileRow(0).getByRole('button', { name: '关闭文件', exact: true }));
    assert.equal(await pages[0].locator('[data-message-id]').evaluateAll((rows, id) => rows.filter(e => e.dataset.messageId === id).length, sentRowId), 0);
    assert.equal(await focused(pages[0].getByLabel('输入消息')), true); await preserved(0);
    await pages[2].waitForFunction(id => !window.__catalogOwner().fileReceiver.records().some(r => r.source.sourceId === id && r.available), id);
    assert.equal(await focused(pages[2].getByLabel('输入消息')), true); await preserved(2);
    for (const page of pages.slice(1)) {
      const r = (await snapshot(page)).received.find(r => r.source.sourceId === other);
      assert.equal(r.state, 'idle'); assert.equal(r.intentId, undefined);
    }
    report.final = await Promise.all(pages.map(snapshot));
    check('touch-ui-tap-receiver-sender-close-restores-input-other-nodes-and-focus');
    report.inputEvents = await Promise.all(pages.map(page => page.evaluate(() => window.__touchEvents)));
    assert.ok(report.inputEvents.flat().every(e => e.trusted));
    assert.ok(report.inputEvents.flat().some(e => e.type === 'touchmove'));
    assert.ok(report.inputEvents.flat().filter(e => e.type === 'click').every(e => e.pointerType === 'touch'));
    for (const action of ['cancel-file', 'retry-file', 'close-file']) assert.ok(report.inputEvents.flat().some(e => e.type === 'click' && e.action === action));
    report.textFrames = await Promise.all(pages.map(page => page.evaluate(() => window.__touchTextFrames)));
    assert.equal(report.downloads.length, 2);
    check('touch-ui-native-trusted-touch-events-and-default-system-downloads-recorded');
  } catch (error) {
    report.failureSnapshots = await Promise.all(pages.map(page => snapshot(page).catch(() => null)));
    report.inputEvents = await Promise.all(pages.map(page => page.evaluate(() => window.__touchEvents).catch(() => [])));
    report.textFrames = await Promise.all(pages.map(page => page.evaluate(() => window.__touchTextFrames).catch(() => [])));
    for (const [index, page] of pages.entries()) await page.screenshot({ path: path.join(out, `failure-peer-${index}.png`), fullPage: true }).catch(() => {});
    throw error;
  } finally {
    for (const page of pages) await page.evaluate(() => {
      if (!window.__channelPreparation?.released) window.__channelPreparation?.release?.();
    }).catch(() => {});
    for (const page of pages) {
      try {
        if (await page.locator('#transfer-app[data-screen=chat]').count()) { await page.bringToFront(); await exitTransferRoom(page); }
        await page.waitForFunction(() => window.__catalogResources.usedBytes === 0 && !window.__downloadProbe.beforeUnload.size
          && window.__downloadProbe.channels.every(c => c.readyState === 'closed'));
        report.cleanup.push(await page.evaluate(() => ({ reservedBytes: window.__catalogResources.usedBytes,
          protecting: window.__downloadProbe.beforeUnload.size, iframes: document.querySelectorAll('iframe').length })));
      } catch (error) { report.errors.push({ stage: 'touch-ui-cleanup', message: error.message }); }
      await page.close();
    }
  }
}

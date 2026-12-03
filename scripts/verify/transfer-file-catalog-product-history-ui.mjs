import { observeNativeProductDownloads } from './transfer-file-product-observer.mjs';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileCatalogUiChecks } from './transfer-file-catalog-ui-checks.mjs';
import { holdReads, holdSecondWrite } from './transfer-file-catalog-product-progress-ui.mjs';
import { readTransferRoomCode, exitTransferRoom } from './transfer-room-controls.mjs';

// Two real, already-settled writes expose a subsequent progress update and the
// final delivery separately. Neither bytes, owner state nor deadlines are fake.
async function holdHistoryWrites(page) {
  await page.evaluate(() => {
    const original = WritableStreamDefaultWriter.prototype.write;
    const gate = window.__historyWrites = { writes: 0, nativeBytes: 0, stops: [] };
    WritableStreamDefaultWriter.prototype.write = function(chunk) {
      if (!(chunk instanceof Uint8Array) || !chunk.length) return Reflect.apply(original, this, [chunk]);
      const count = ++gate.writes;
      const writing = Reflect.apply(original, this, [chunk]).then(value => { gate.nativeBytes += chunk.byteLength; return value; });
      if (![2, 3].includes(count)) return writing;
      if (count === 3) WritableStreamDefaultWriter.prototype.write = original;
      return writing.then(value => new Promise(resolve => {
        const stop = { count, heldAtMs: performance.now(), released: false };
        stop.release = () => {
          if (stop.released) return;
          stop.released = true; stop.heldMs = performance.now() - stop.heldAtMs; resolve(value);
        };
        gate.stops.push(stop);
      }));
    };
    gate.releaseAll = () => {
      WritableStreamDefaultWriter.prototype.write = original;
      gate.stops.forEach(stop => stop.release());
    };
  });
}

export async function verifyFileCatalogProductHistoryUi({ base, owned, downloadPages, items, report, check, out, snapshot }) {
  const pages = [], ids = [];
  const hostClock = () => ({ wallAtMs: Date.now(), monotonicMs: performance.now(), timeOriginMs: performance.timeOrigin });
  report.historyTiming = { boundary: 'Passive 200ms host/page clocks, document timeline, visibility/focus, animation/scroll state and original native write observations. No frame request, time substitution or changed product deadline. Each monotonic timeline belongs to its own document/process; sampling has observation overhead.',
    hostSamples: [], hostSampleOverflow: 0, pages: [] };
  const hostClockInterval = setInterval(() => {
    if (report.historyTiming.hostSamples.length < 10000) report.historyTiming.hostSamples.push({ ...hostClock(), stage: report.stage });
    else report.historyTiming.hostSampleOverflow++;
  }, 200);
  const stamp = label => { (report.timings ??= []).push({ label, atMs: Date.now(), clock: hostClock() }); console.log('HISTORY ' + label); };
  const bytes = Buffer.alloc(1024 * 1024 + 41, 79);
  const expected = { sizeBytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
  const { text, send, finishDownload } = fileCatalogUiChecks({ pages, ids, downloadPages, items, report, snapshot, expected });
  const fileRow = (index, name) => pages[index].locator('[data-file-presentation=catalog]').filter({ hasText: name });
  const messageRow = id => pages[0].locator('[data-message-id]').filter({ has: pages[0].locator('[data-receipt-trigger]') })
    .filter({ hasText: id.text });
  async function settled(page) {
    await page.evaluate(() => document.fonts.ready);
    await page.waitForFunction(() => [...document.querySelectorAll('[data-message-id]')]
      .every(e => e.getAnimations().every(a => a.playState === 'finished')));
    // Wait beyond the product's 250ms user-gesture recognition window, while
    // requiring stable actual scroll geometry. This is not a product timeout.
    await page.waitForFunction(() => performance.now() - Math.max(window.__historyLastScroll, window.__historyLastWheel) > 300);
  }
  async function latest(index) {
    stamp(`latest-${index}-front`);
    const page = pages[index]; await page.bringToFront();
    stamp(`latest-${index}-button`);
    const button = page.locator('[data-action=latest]');
    if (await button.isVisible()) await button.click();
    // A visible file can be below the following threshold with a nonzero gap.
    // A real wheel establishes the exact bottom independently of that flag.
    stamp(`latest-${index}-wheel`);
    const box = await page.locator('[data-message-stream]').boundingBox();
    await page.mouse.move(box.x + 8, box.y + box.height / 2);
    const inputOffset = await page.evaluate(() => window.__historyEvents.length);
    await page.mouse.wheel(0, 100000);
    await page.waitForFunction(offset => window.__historyEvents.slice(offset).some(e => e.type === 'wheel'), inputOffset);
    await page.waitForFunction(() => {
      const s = document.querySelector('[data-message-stream]'); return s.scrollHeight - s.scrollTop - s.clientHeight <= 1;
    });
    stamp(`latest-${index}-settling`);
    await settled(page); stamp(`latest-${index}-ready`);
  }
  async function history(index, target) {
    const page = pages[index]; await page.bringToFront();
    const streamLocator = page.locator('[data-message-stream]');
    await settled(page);
    const stream = await streamLocator.boundingBox();
    const targetBox = await target.boundingBox(); assert.ok(targetBox);
    const stateBefore = await streamLocator.evaluate(element => ({ top: element.scrollTop,
      gap: element.scrollHeight - element.scrollTop - element.clientHeight }));
    const targetVisible = targetBox.y >= stream.y && targetBox.y + targetBox.height <= stream.y + stream.height;
    if (!targetVisible || stateBefore.gap < 80) {
      const delta = Math.round(targetBox.y - stream.y - Math.max(24, (stream.height - targetBox.height) / 2));
      const inputOffset = await page.evaluate(() => window.__historyEvents.length);
      await page.mouse.move(stream.x + 8, stream.y + stream.height / 2);
      await page.mouse.wheel(0, delta);
      await page.waitForFunction(offset => window.__historyEvents.slice(offset).some(event => event.type === 'wheel' && event.trusted), inputOffset);
      await page.waitForFunction(top => Math.abs(document.querySelector('[data-message-stream]').scrollTop - top) > 1, stateBefore.top);
      await settled(page);
    }
    const state = await target.evaluate(element => {
      const s = document.querySelector('[data-message-stream]');
      const row = element.getBoundingClientRect(), stream = s.getBoundingClientRect();
      return { top: s.scrollTop, height: s.scrollHeight, viewport: s.clientHeight,
        bottomGap: s.scrollHeight - s.scrollTop - s.clientHeight, latest: !document.querySelector('[data-action=latest]').hidden,
        targetVisible: row.top >= stream.top - 1 && row.bottom <= stream.bottom + 1,
        wheel: window.__historyEvents.filter(e => e.type === 'wheel').at(-1) };
    });
    assert.ok(state.top > 0 && state.bottomGap >= 80 && state.latest && state.targetVisible, JSON.stringify(state));
    if (!targetVisible || stateBefore.gap < 80) assert.ok(state.wheel?.trusted && Math.abs(state.wheel.deltaY) > 1, JSON.stringify(state));
    return state;
  }
  // Read-only capture: no focus(), scrollIntoView(), viewport or input changes.
  async function remember(index, locator, kind, mode) {
    await locator.evaluate((target, { kind, mode }) => {
      window.__historyObserver?.disconnect();
      const s = document.querySelector('[data-message-stream]');
      const saved = window.__historyNodes = { target, kind, mode, focus: document.activeElement,
        top: s.scrollTop, height: s.scrollHeight, viewport: s.clientHeight, inputOffset: window.__historyEvents.length,
        rows: [...document.querySelectorAll('[data-message-id]')].map(row => ({ row, id: row.dataset.messageId,
          time: row.querySelector('time'), timeText: row.querySelector('time')?.textContent,
          content: row.querySelector('.transfer-message-text,[data-file-content]'),
          text: row.querySelector('.transfer-message-text')?.innerHTML })),
        controls: [...target.querySelectorAll('button,summary,[data-receipt-target],[data-receipt-ack],[data-receipt-read]')],
        details: target.querySelector('details'), popover: target.querySelector('[data-receipt-details]') };
      saved.detailsOpen = saved.details?.open;
      saved.popoverOpen = saved.popover?.matches(':popover-open');
      window.__historyObservations = [];
      window.__historyRead = () => {
        const bounds = e => { if (!e) return null; const r = e.getBoundingClientRect(); return { left: r.left, right: r.right,
          top: r.top, bottom: r.bottom, width: r.width, height: r.height }; };
        const file = window.__catalogOwner().view.messages.find(m => m.id === target.dataset.messageId)?.file;
        return { mode, kind, top: s.scrollTop, height: s.scrollHeight, viewport: s.clientHeight,
          bottomGap: s.scrollHeight - s.scrollTop - s.clientHeight, latest: !document.querySelector('[data-action=latest]').hidden,
          inputs: window.__historyEvents.slice(saved.inputOffset).filter(e => ['wheel', 'click', 'keydown'].includes(e.type)),
          focus: document.activeElement === saved.focus, focusAction: saved.focus?.dataset.action, focusTag: saved.focus?.tagName,
          nodes: saved.rows.every(({ row, id, time, timeText, content, text }) => row.isConnected
            && [...document.querySelectorAll('[data-message-id]')].find(e => e.dataset.messageId === id) === row
            && row.querySelector('time') === time && row.querySelector('time')?.textContent === timeText
            && row.querySelector('.transfer-message-text,[data-file-content]') === content
            && row.querySelector('.transfer-message-text')?.innerHTML === text),
          controls: saved.controls.every(e => e.isConnected && target.contains(e)),
          details: saved.details ? { same: target.querySelector('details') === saved.details, open: saved.details.open, before: saved.detailsOpen } : null,
          popover: saved.popover ? { same: target.querySelector('[data-receipt-details]') === saved.popover,
            open: saved.popover.matches(':popover-open'), before: saved.popoverOpen, bounds: bounds(saved.popover) } : null,
          target: bounds(target), stream: bounds(s), input: bounds(document.querySelector('textarea')),
          overflow: document.documentElement.scrollWidth > innerWidth + 1,
          visibleControls: [...target.querySelectorAll('button,summary')].filter(e => e.checkVisibility()).map(e => ({
            action: e.dataset.action, ...bounds(e) })),
          receipt: [...target.querySelectorAll('[data-receipt-target]')].map(e => ({ memberId: e.dataset.memberId,
            ack: e.querySelector('[data-receipt-ack]').dataset.receiptAck, read: e.querySelector('[data-receipt-read]').dataset.receiptRead })),
          name: target.querySelector('.transfer-file-identity strong')?.getAttribute('aria-label'),
          suffix: target.querySelector('[data-file-name-end]')?.textContent,
          phase: target.dataset.filePhase, file,
          before: { top: saved.top, height: saved.height, viewport: saved.viewport } };
      };
      window.__historyObserver = new MutationObserver(() => {
        const state = window.__historyRead(), signature = JSON.stringify(state);
        if (window.__historySignature !== signature) {
          window.__historySignature = signature; window.__historyObservations.push({ atMs: performance.now(), ...state });
        }
      });
      window.__historySignature = '';
      window.__historyObserver.observe(s, { subtree: true, childList: true, characterData: true, attributes: true });
    }, { kind, mode });
    return observed(index);
  }
  function validate(state) {
    assert.ok(state.focus && state.nodes && state.controls, JSON.stringify(state));
    assert.equal(state.overflow, false); assert.deepEqual(state.inputs, []);
    if (state.details) assert.ok(state.details.same && state.details.open === state.details.before);
    if (state.popover) assert.ok(state.popover.same && state.popover.open === state.popover.before);
    if (state.mode === 'history') {
      assert.ok(state.before.height - state.before.top - state.before.viewport >= 80);
      assert.ok(Math.abs(state.top - state.before.top) <= 1 && state.latest, JSON.stringify(state));
    } else assert.ok(Math.abs(state.bottomGap) <= 1 && !state.latest, JSON.stringify(state));
  }
  async function observed(index) {
    const state = await pages[index].evaluate(() => window.__historyRead()); validate(state); return state;
  }
  async function capture(index, theme, width, kind) {
    stamp(`capture-${kind}-${index}-start`);
    const state = await observed(index);
    assert.ok(state.target.top >= state.stream.top - 1 && state.target.bottom <= state.stream.bottom + 1, JSON.stringify(state));
    assert.ok(state.stream.bottom <= state.input.top + 1);
    assert.ok(state.visibleControls.every(b => b.width >= 44 && b.height >= 44 && b.left >= -1 && b.right <= width + 1), JSON.stringify(state));
    if (kind === 'receipt') {
      const p = state.popover; assert.ok(p.open && p.bounds.left >= -1 && p.bounds.right <= width + 1 && p.bounds.top >= -1 && p.bounds.bottom <= state.input.top + 1);
      assert.deepEqual(state.receipt.map(t => t.memberId).sort(), ids.slice(1).sort());
      assert.ok(state.receipt.every(t => t.ack === 'confirmed' && t.read === 'read'));
    } else assert.ok(state.name && state.suffix.endsWith('-final.bin'));
    const screenshot = `${theme}-${width}-${kind}-peer-${index}.png`;
    await pages[index].screenshot({ path: path.join(out, screenshot), fullPage: true });
    stamp(`capture-${kind}-${index}-end`);
    (report.screenshots ??= []).push({ screenshot, theme, width, kind, index, state });
    check(`history-ui-${theme}-${width}-${kind}-peer-${index}`);
  }
  async function stopObserving(index) {
    const states = await pages[index].evaluate(() => { window.__historyObserver.disconnect(); return window.__historyObservations; });
    states.forEach(validate); return states;
  }
  try {
    report.stage = 'history-ui-join';
    for (const [index, chrome] of owned.entries()) {
      const page = await chrome.context.newPage(); pages.push(page); page.setDefaultTimeout(15000);
      await observeNativeProductDownloads(page, report, { index });
      await page.addInitScript(() => {
        window.__historyEvents = []; window.__historyLastScroll = 0; window.__historyLastWheel = 0;
        const timing = window.__historyTiming = { samples: [], events: [], writes: [], overflow: 0 };
        timing.clock = () => ({ wallAtMs: Date.now(), monotonicMs: performance.now(), timeOriginMs: performance.timeOrigin,
          documentTimelineMs: document.timeline?.currentTime ?? null, visibility: document.visibilityState, focused: document.hasFocus() });
        timing.record = (list, value) => {
          if (timing[list].length < 10000) timing[list].push({ ...value, clock: timing.clock() });
          else timing.overflow++;
        };
        timing.sample = () => {
          const stream = document.querySelector('[data-message-stream]');
          timing.record('samples', { scroll: stream && { top: stream.scrollTop, height: stream.scrollHeight, viewport: stream.clientHeight },
            animations: document.getAnimations().filter(animation => animation.playState !== 'finished').map(animation => ({
              state: animation.playState, pending: animation.pending, currentTime: animation.currentTime,
              startTime: animation.startTime, playbackRate: animation.playbackRate,
              target: animation.effect?.target?.className ?? null })),
            historyWrites: window.__historyWrites && { writes: window.__historyWrites.writes, nativeBytes: window.__historyWrites.nativeBytes,
              stops: window.__historyWrites.stops.map(({ count, heldAtMs, released, heldMs }) => ({ count, heldAtMs, released, heldMs })) },
            followingWrite: window.__progressWrite && { held: window.__progressWrite.held, released: window.__progressWrite.released,
              heldAtMs: window.__progressWrite.heldAtMs, heldMs: window.__progressWrite.heldMs },
          });
        };
        timing.sample(); timing.interval = setInterval(timing.sample, 200);
        for (const type of ['visibilitychange', 'focus', 'blur', 'pagehide', 'pageshow']) window.addEventListener(type,
          event => timing.record('events', { type, trusted: event.isTrusted }), { capture: true, passive: true });
        const nativeWrite = WritableStreamDefaultWriter.prototype.write;
        let writeCount = 0;
        WritableStreamDefaultWriter.prototype.write = function(chunk) {
          const writeId = ++writeCount, sizeBytes = chunk instanceof Uint8Array ? chunk.byteLength : null;
          timing.record('writes', { type: 'started', writeId, sizeBytes });
          try {
            const result = Reflect.apply(nativeWrite, this, [chunk]);
            result.then(() => timing.record('writes', { type: 'fulfilled', writeId, sizeBytes }),
              error => timing.record('writes', { type: 'rejected', writeId, sizeBytes, error: error?.name }));
            return result;
          } catch (error) {
            timing.record('writes', { type: 'threw', writeId, sizeBytes, error: error?.name }); throw error;
          }
        };
        for (const type of ['wheel', 'scroll', 'pointermove', 'click', 'keydown']) document.addEventListener(type, e => {
          if (type === 'scroll') window.__historyLastScroll = performance.now();
          if (type === 'wheel') window.__historyLastWheel = performance.now();
          window.__historyEvents.push({ type, trusted: e.isTrusted, atMs: performance.now(), clock: timing.clock(), deltaY: e.deltaY,
            key: e.key, action: e.target instanceof Element ? e.target.closest('[data-action]')?.dataset.action : undefined });
        }, { capture: true, passive: true });
      });
      page.on('pageerror', error => report.errors.push({ index, message: error.message }));
      await page.goto(base + '/transfer/'); await page.waitForSelector('#transfer-app[data-controller-ready=true]');
    }
    await pages[0].bringToFront(); await pages[0].getByRole('button', { name: '创建房间', exact: true }).click();
    await pages[0].waitForSelector('#transfer-app[data-screen=chat]');
    const roomCode = await readTransferRoomCode(pages[0]);
    for (const page of pages.slice(1)) { await page.bringToFront(); await page.getByLabel('房间码', { exact: true }).fill(roomCode); }
    for (const page of pages) {
      await page.waitForFunction(() => [...window.__catalogOwner().fileCapabilities.values()].filter(v => v.ready).length === 2);
      ids.push(await page.evaluate(() => window.__catalogOwner().view.selfId));
      await page.evaluate(() => {
        window.__historyTextFrames = [];
        for (const [channelIndex, channel] of window.__downloadProbe.channels.entries()) {
          if (channel.label !== 'transfer-text-v1') continue;
          const record = (data, direction, trusted) => {
            if (typeof data !== 'string') return;
            const frame = JSON.parse(data);
            if (['text', 'text-ack', 'text-read'].includes(frame.type)) window.__historyTextFrames.push({ ...frame,
              direction, trusted, channelIndex, channelId: channel.id, atMs: performance.now() });
          };
          const send = channel.send;
          channel.send = function(data) { const result = Reflect.apply(send, this, [data]); record(data, 'sent'); return result; };
          channel.addEventListener('message', e => record(e.data, 'received', e.isTrusted));
        }
      });
    }
    report.memberIds = ids;
    for (let i = 0; i < 5; i++) await text(2, `历史资料 ${i + 1}\n\n**阅读说明**\n\n- 文件按需要选择\n- 文字和文件分别确认`, false);
    const other = await send('稍后接收_历史阅读独立资料.txt', Buffer.from('Keep this catalog unselected.'));
    report.initial = await Promise.all(pages.map(snapshot));
    for (const state of report.initial) {
      assert.deepEqual(state.counters, { slices: 0, wholeReads: 0, integrity: 0, sinks: 0 });
      assert.equal(state.binaryBytes, 0); assert.equal(state.iframes, 0); assert.equal(state.protecting, 0);
    }
    for (const theme of ['dark', 'light']) for (const width of [320, 359, 360, 640, 1280]) {
      const label = `${theme}-${width}`; report.stage = `history-ui-${label}`;
      for (const page of pages) {
        await page.setViewportSize({ width, height: 1000 }); await page.evaluate(t => { document.documentElement.dataset.theme = t; }, theme);
      }
      await holdReads(pages[1]);
      const receiptText = `${label}：阅读这条消息时，回执应在原位置更新。`;
      await text(0, receiptText, false);
      const receipt = await pages[0].evaluate(value => window.__catalogOwner().view.messages.find(m => m.text === value), receiptText);
      const name = `现场资料_中英混排_transfer_历史阅读与文件进度_${label}-final.bin`, sourceId = await send(name, bytes);
      await pages[0].bringToFront(); await fileRow(0, name).locator('summary').click();
      await settled(pages[0]);
      // The healthy target separately proves following while this is newest.
      await holdSecondWrite(pages[2]);
      const previousGood = (await items(2)).map(item => item.id);
      await pages[2].bringToFront(); await fileRow(2, name).getByRole('button', { name: '接收文件', exact: true }).click();
      await pages[2].waitForFunction(() => window.__progressWrite.held);
      stamp(`${label}-following-start`);
      await fileRow(0, name).locator('summary').focus(); await latest(0);
      await fileRow(2, name).getByRole('button', { name: '关闭文件', exact: true }).focus(); await latest(2);
      stamp(`${label}-following-capture`);
      const followingBefore = await Promise.all([0, 2].map(i => remember(i, fileRow(i, name), 'file', 'following')));
      stamp(`${label}-following-release`);
      await pages[2].evaluate(() => window.__progressWrite.release());
      await finishDownload(2, name, previousGood);
      const followingAfter = await Promise.all([0, 2].map(observed));
      const followingUpdates = await Promise.all([0, 2].map(stopObserving));
      check(`history-ui-${label}-following-bottom-gap-separate-from-history`);

      // Real later messages make both the receipt and file historical. All
      // preparation is outside the subsequent bounded writer hold.
      for (let i = 0; i < 4; i++) await text(2, `${label} 后续说明 ${i + 1}\n\n**接收核对**\n\n- 资料可以分别处理\n- 阅读位置应当保持\n- 其他成员独立接收\n- 可随时回到最新\n- 请查看浏览器下载列表\n- 本条仅作为真实后续消息`, false);
      await pages[1].bringToFront(); await pages[1].mouse.move(60, 110); await pages[1].mouse.move(140, 170);
      await pages[1].waitForFunction(() => window.__progressReads.frames.some(f => f.type === 'text-read'));
      await pages[0].bringToFront();
      const receiptTarget = messageRow(receipt), trigger = receiptTarget.locator('[data-receipt-trigger]');
      await history(0, receiptTarget); await trigger.click();
      await pages[0].waitForFunction(id => [...document.querySelectorAll('[data-message-id]')].find(e => e.dataset.messageId === id)
        ?.querySelector('[data-receipt-details]').matches(':popover-open'), receipt.id);
      const receiptPosition = await history(0, receiptTarget);
      const beforeRead = await remember(0, receiptTarget, 'receipt', 'history');
      assert.equal(beforeRead.receipt.find(t => t.memberId === ids[1]).read, 'unread');
      const heldFrames = await pages[1].evaluate(() => { window.__progressReads.release(); return window.__progressReads.frames; });
      await pages[0].waitForFunction(id => window.__catalogOwner().view.messages.find(m => m.id === id)
        .textReceipt.recipients.every(t => t.readStatus === 'read'), receipt.id);
      const afterRead = await observed(0), readUpdates = await stopObserving(0);
      for (const key of ['left', 'right', 'top', 'bottom']) assert.ok(Math.abs(afterRead.popover.bounds[key] - beforeRead.popover.bounds[key]) <= 1);
      const textFrames = await Promise.all(pages.map(page => page.evaluate(() => window.__historyTextFrames)));
      const exactText = [];
      for (const index of [1, 2]) {
        const incoming = textFrames[index].find(f => f.direction === 'received' && f.type === 'text' && f.text === receiptText);
        assert.ok(incoming?.trusted, JSON.stringify(textFrames[index]));
        const ack = textFrames[index].find(f => f.direction === 'sent' && f.type === 'text-ack' && f.sequence === incoming.sequence && f.channelIndex === incoming.channelIndex);
        const read = textFrames[index].find(f => f.direction === 'sent' && f.type === 'text-read' && f.sequence === incoming.sequence && f.channelIndex === incoming.channelIndex);
        assert.ok(ack && read);
        assert.equal(incoming.sequence, Number(receipt.id.split(':').at(-1)));
        exactText.push({ index, incoming, ack, read });
      }
      const outgoing = textFrames[0].filter(f => f.direction === 'sent' && f.type === 'text' && f.text === receiptText);
      assert.equal(outgoing.length, 2); assert.equal(new Set(outgoing.map(f => f.channelIndex)).size, 2);
      for (const sent of outgoing) for (const type of ['text-ack', 'text-read']) assert.ok(textFrames[0].some(f => f.direction === 'received'
        && f.trusted && f.type === type && f.sequence === sent.sequence && f.channelIndex === sent.channelIndex));
      await capture(0, theme, width, 'receipt');
      await trigger.press('Escape');

      stamp(`${label}-history-file-start`);
      const previousSlow = (await items(1)).map(item => item.id);
      await holdHistoryWrites(pages[1]);
      await pages[1].bringToFront(); await fileRow(1, name).getByRole('button', { name: '接收文件', exact: true }).click();
      await pages[1].waitForFunction(() => window.__historyWrites.stops.length === 1); stamp('second-write-held');
      await pages[0].waitForFunction(({ id, memberId }) => window.__catalogOwner().fileSender.get(id).targets
        .some(t => t.memberId === memberId && t.content === 'transferring'), { id: sourceId, memberId: ids[1] });
      await fileRow(0, name).locator('summary').focus();
      await fileRow(1, name).getByRole('button', { name: '关闭文件', exact: true }).focus();
      const filePositions = [];
      for (const index of [0, 1]) filePositions.push(await history(index, fileRow(index, name)));
      stamp('history-positions-ready');
      const beforeProgress = await Promise.all([0, 1].map(i => remember(i, fileRow(i, name), 'file', 'history')));
      assert.ok(beforeProgress[1].file.writtenBytes > 0 && beforeProgress[1].file.writtenBytes < bytes.length);
      stamp('second-write-release');
      await pages[1].evaluate(() => window.__historyWrites.stops[0].release());
      await pages[1].waitForFunction(() => window.__historyWrites.stops.length === 2); stamp('third-write-held');
      await pages[1].waitForFunction(previous => window.__historyRead().file.writtenBytes > previous, beforeProgress[1].file.writtenBytes);
      stamp('progress-updated');
      await pages[0].waitForFunction(previous => window.__historyRead().file.writtenBytes > previous, beforeProgress[0].file.writtenBytes);
      const firstProgress = await Promise.all([0, 1].map(observed));
      assert.equal(firstProgress[1].phase, 'transferring');
      for (const index of [0, 1]) await capture(index, theme, width, 'progress');
      await pages[1].evaluate(() => window.__historyWrites.stops[1].release());
      await finishDownload(1, name, previousSlow);
      const delivered = await Promise.all([0, 1].map(observed));
      const progressUpdates = await Promise.all([0, 1].map(stopObserving));
      const writeStops = await pages[1].evaluate(() => window.__historyWrites.stops.map(({ release, ...s }) => s));
      const followingGate = await pages[2].evaluate(() => { const { release, ...s } = window.__progressWrite; return s; });
      (report.gateObservations ??= []).push({ label, writeStops, followingGate });
      assert.ok(writeStops.every(s => s.released && s.heldMs < 15000)); assert.ok(followingGate.heldMs < 15000);
      for (const page of pages.slice(1)) {
        const record = (await snapshot(page)).received.find(r => r.source.sourceId === other);
        assert.equal(record.state, 'idle'); assert.equal(record.intentId, undefined); assert.equal(record.transferId, undefined);
      }
      report.cases.push({ theme, width, name, sourceId, receipt, followingBefore, followingAfter, followingUpdates, followingGate,
        receiptPosition, beforeRead, afterRead, heldFrames, readUpdates, exactText, outgoing, filePositions, beforeProgress, firstProgress, delivered, progressUpdates, writeStops });
      check(`history-ui-${label}-read-progress-delivery-preserve-top-nodes-focus-panels-and-other-target`);
    }
    report.final = await Promise.all(pages.map(snapshot));
    assert.equal(report.screenshots.length, 30); assert.equal(report.downloads.length, 20);
  } catch (error) {
    report.failureSnapshots = await Promise.all(pages.map(page => snapshot(page).catch(() => null)));
    report.failureGates = await Promise.all(pages.map(page => page.evaluate(() => ({
      stops: window.__historyWrites?.stops.map(({ release, ...s }) => s),
      write: window.__progressWrite ? (({ release, ...s }) => s)(window.__progressWrite) : null })).catch(() => null)));
    report.failurePositions = await Promise.all(pages.map(page => page.evaluate(() => window.__historyRead?.()).catch(() => null)));
    for (const [index, page] of pages.entries()) await page.screenshot({ path: path.join(out, `failure-peer-${index}.png`), fullPage: true }).catch(() => {});
    throw error;
  } finally {
    clearInterval(hostClockInterval);
    report.historyTiming.hostSamples.push({ ...hostClock(), stage: report.stage });
    report.historyTiming.pages = await Promise.all(pages.map(async (page, index) => ({ index,
      ...await page.evaluate(() => {
        const timing = window.__historyTiming;
        if (!timing) return { unavailable: true };
        clearInterval(timing.interval); timing.sample();
        return { samples: timing.samples, events: timing.events, writes: timing.writes, overflow: timing.overflow };
      }).catch(error => ({ unavailable: true, error: error.name })) })));
    report.inputEvents = await Promise.all(pages.map(page => page.evaluate(() => window.__historyEvents).catch(() => [])));
    report.textFrames = await Promise.all(pages.map(page => page.evaluate(() => window.__historyTextFrames).catch(() => [])));
    for (const page of pages) await page.evaluate(() => {
      window.__historyObserver?.disconnect(); window.__progressReads?.release?.(); window.__progressWrite?.release?.(); window.__historyWrites?.releaseAll?.();
    }).catch(() => {});
    for (const page of pages) {
      try {
        if (await page.locator('#transfer-app[data-screen=chat]').count()) { await page.bringToFront(); await exitTransferRoom(page); }
        await page.waitForFunction(() => window.__catalogResources.usedBytes === 0 && !window.__downloadProbe.beforeUnload.size
          && window.__downloadProbe.channels.every(c => c.readyState === 'closed'));
        report.cleanup.push(await page.evaluate(() => ({ reservedBytes: window.__catalogResources.usedBytes,
          protecting: window.__downloadProbe.beforeUnload.size, iframes: document.querySelectorAll('iframe').length })));
      } catch (error) { report.errors.push({ stage: 'history-ui-cleanup', message: error.message }); }
      await page.close();
    }
  }
}

import assert from 'node:assert/strict';
import path from 'node:path';
import { captureProductViewport, waitForProductObservation as until } from './transfer-file-product-inputs.mjs';
import { checkDiskDeliveries, checkNativeDownload, prepareProtectedReceiver } from './transfer-file-protected-receiver-product.mjs';
import { hasQueueWebGlyphs, observeQueueGlyphs, waitForQueueWebFonts } from './transfer-file-queue-fonts.mjs';

const widths = [320, 359, 360, 640, 1280];
const rowSelector = id => `[data-message-id=${JSON.stringify(id)}]`;

function rememberRows(ids) {
  const row = id => document.querySelector(`[data-message-id="${CSS.escape(id)}"]`);
  window.__waitingUiNodes = ids.map(id => {
    const element = row(id), time = element.querySelector('time');
    return { id, element, time, timestamp: time.dateTime, label: time.textContent };
  });
}

function readWaitingLayout({ ids, textId }) {
  const findRow = id => document.querySelector(`[data-message-id="${CSS.escape(id)}"]`);
  const box = element => element.getBoundingClientRect().toJSON();
  const stream = document.querySelector('[data-message-stream]');
  const owner = window.__catalogOwner();
  const rows = ids.map(id => {
    const row = findRow(id), name = row.querySelector('[data-file-name]');
    const start = name.querySelector('[data-file-name-start]'), end = name.querySelector('[data-file-name-end]');
    const status = row.querySelector('[data-file-status]'), hint = row.querySelector('[data-file-hint]');
    const file = owner.view.messages.find(m => m.id === id).file;
    // The left part of the suffix can clip at 320px. The distinguishing
    // file number and extension must still land inside the visible suffix.
    const tail = document.createRange(), text = end.firstElementChild.firstChild;
    tail.setStart(text, text.length - 5); tail.setEnd(text, text.length);
    return { id, sourceId: file.sourceId, generation: file.sourceGeneration, sequence: file.sourceSequence,
      intentId: file.intentId, memberId: row.dataset.memberId, phase: row.dataset.filePhase,
      box: box(row), fullName: name.getAttribute('aria-label'), title: name.title, prefix: start.textContent, suffix: end.textContent,
      prefixBox: box(start), suffixBox: box(end), visibleTail: tail.toString(), tailBox: box(tail), prefixTruncated: start.scrollWidth > start.clientWidth,
      overflow: getComputedStyle(start).textOverflow, status: status.innerText, hint: hint.innerText,
      statusBox: box(status), hintBox: box(hint), progressVisible: row.querySelector('.transfer-file-meter').checkVisibility(),
      controls: [...row.querySelectorAll('.transfer-file-actions button')].filter(b => b.checkVisibility()).map(b => {
        const bounds = box(b), hit = document.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
        return { label: b.getAttribute('aria-label'), disabled: b.disabled, hit: b.contains(hit), box: bounds };
      }) };
  });
  const files = owner.view.messages.filter(m => m.file).map(m => m.id);
  return { width: innerWidth, height: innerHeight, theme: document.documentElement.dataset.theme,
    fontStatus: document.fonts.status, loadedFamilies: [...new Set([...document.fonts].filter(f => f.status === 'loaded').map(f => f.family))],
    files, domFiles: [...stream.querySelectorAll('[data-file-presentation="catalog"]')].map(e => e.dataset.messageId),
    stream: box(stream), input: box(document.querySelector('textarea')), bodyText: findRow(textId).querySelector('.transfer-message-text').innerText,
    textBox: box(findRow(textId).querySelector('.transfer-message-text')), scrollTop: stream.scrollTop,
    bottomGap: stream.scrollHeight - stream.scrollTop - stream.clientHeight, rows,
    originalNodes: window.__waitingUiNodes.every(n => findRow(n.id) === n.element && n.element.querySelector('time') === n.time
      && n.time.dateTime === n.timestamp && n.time.textContent === n.label),
    focusedRow: document.activeElement.closest('[data-message-id]')?.dataset.messageId, focusedAction: document.activeElement.dataset.action };
}

function assertLayout(layout, { theme, width, rows, records, text }) {
  assert.equal(layout.width, width); assert.equal(layout.fontStatus, 'loaded'); assert.equal(layout.theme, theme); assert.equal(layout.originalNodes, true);
  assert.deepEqual(layout.domFiles, layout.files); assert.equal(layout.files.length, 3);
  assert.equal(layout.bodyText, text); assert.ok(layout.stream.bottom <= layout.input.top + 1);
  assert.equal(layout.focusedRow, rows[0]); assert.equal(layout.focusedAction, 'accept-file');
  for (const [i, r] of layout.rows.entries()) {
    const record = records[i];
    assert.equal(r.id, rows[i]); assert.deepEqual([r.sourceId, r.generation, r.sequence, r.intentId, r.memberId, r.phase],
      [record.source.sourceId, record.source.sourceGeneration, record.source.sourceSequence, record.intentId, record.memberId, record.state]);
    assert.equal(r.status, i === 0 ? '可以下载，点击继续' : '已选择，正在排队');
    assert.equal(r.hint, '等待下载期间请保持此页面打开。'); assert.equal(r.progressVisible, false);
    assert.equal(r.fullName, record.source.name); assert.equal(r.title, r.fullName); assert.equal(r.prefix + r.suffix, r.fullName);
    assert.ok(r.suffix.endsWith('.bin') && r.suffixBox.width > 0 && r.prefixBox.width > 0);
    assert.equal(r.visibleTail, `${i + 1}.bin`);
    assert.ok(r.tailBox.left >= r.suffixBox.left - 1 && r.tailBox.right <= r.suffixBox.right + 1);
    assert.equal(r.overflow, 'ellipsis'); if (width <= 360) assert.equal(r.prefixTruncated, true);
    assert.ok(r.box.top >= layout.stream.top - 1 && r.box.bottom <= layout.stream.bottom + 1, `Both waiting rows in view at ${width}: ${JSON.stringify(r.box)}`);
    for (const b of [r.box, r.hintBox, r.statusBox, r.suffixBox]) assert.ok(b.width > 0 && b.height > 0 && b.left >= 0 && b.right <= width + 1);
    const labels = i === 0 ? ['继续下载文件', '取消等待', '关闭文件'] : ['取消等待', '关闭文件'];
    assert.deepEqual(r.controls.map(b => b.label).sort(), labels.sort());
    for (const [j, control] of r.controls.entries()) {
      const b = control.box;
      assert.ok(control.hit && !control.disabled && b.width >= 44 && b.height >= 44, JSON.stringify(control));
      for (const other of r.controls.slice(j + 1).map(c => c.box)) {
        assert.ok(b.right <= other.left || other.right <= b.left || b.bottom <= other.top || other.bottom <= b.top);
      }
    }
  }
}

async function focusContinue(page, read, id) {
  await page.getByLabel('输入消息').click();
  for (let steps = 1; steps <= 36; steps++) {
    await page.keyboard.press('Shift+Tab');
    if (await read(id => document.activeElement.dataset.action === 'accept-file'
      && document.activeElement.closest('[data-message-id]')?.dataset.messageId === id, id)) return steps;
  }
  throw new Error('Continue button missing from keyboard order');
}

export async function verifyWaitingQueueUi(context, fontGate) {
  const { pages, reads, result, root, check, items, state, start, finish } = context;
  const page = pages[1], read = reads[1];
  const { batch } = await prepareProtectedReceiver(context, 'waiting', '工程资料_Transfer_十二月交付记录_中英文原件及校对清单_存档版');
  const [, head, next] = batch.inputs;
  const records = result.waits = await Promise.all([head, next].map(f => state(1, f.sourceId)));
  assert.deepEqual(records.map(r => r.state), ['ready', 'queued']);
  assert.ok(records.every(r => r.available && r.intentId && !r.request && !r.transferId && !r.writtenBytes));
  const rows = [head, next].map(f => result.rowIds[1][f.sourceId]), textId = result.textReceipts[0].message.id;
  await page.bringToFront();
  await read(rememberRows, [textId, ...Object.values(result.rowIds[1])]);
  result.tabSteps = await focusContinue(page, read, rows[0]);
  const glyphs = await observeQueueGlyphs(page, {
    body: rowSelector(textId) + ' .transfer-message-text p', fileName: rowSelector(rows[0]) + ' [data-file-name-start]',
    fileSuffix: rowSelector(rows[0]) + ' [data-file-name-end] > span', roomCode: '[data-room-code-value]',
  });
  result.waitingViews = [];
  try {
    for (const mode of ['fallback', 'web']) {
      if (mode === 'web') {
        // The same 320px room keeps its focused button through the actual font swap.
        await page.setViewportSize({ width: 320, height: 960 });
        const expected = { theme: 'light', width: 320, rows, records, text: batch.text };
        const sample = async () => {
          await read(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
          const layout = await read(readWaitingLayout, { ids: rows, textId });
          assertLayout(layout, expected);
          return { layout, fonts: await glyphs.read() };
        };
        const before = await sample();
        fontGate.release();
        await waitForQueueWebFonts(read, glyphs);
        const after = await sample();
        assert.ok(Object.values(before.fonts).flat().every(f => !f.isCustomFont));
        assert.ok(hasQueueWebGlyphs(after.fonts));
        result.fontSwap = { before, after };
      }
      for (const theme of ['dark', 'light']) for (const width of widths) {
        await page.setViewportSize({ width, height: 960 });
        await read(theme => { document.documentElement.dataset.theme = theme; }, theme);
        await page.locator(rowSelector(rows[1])).scrollIntoViewIfNeeded();
        await read(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        // A width change can expose additional text and start another font load.
        // Settle the fonts for this viewport before sampling geometry and glyphs.
        if (mode === 'web') await read(async () => { await document.fonts.ready; });
        const detail = { theme, width, mode, image: `${mode}-${theme}-${width}.png` };
        result.waitingViews.push(detail);
        detail.before = await read(readWaitingLayout, { ids: rows, textId });
        const expected = { theme, width, rows, records, text: batch.text };
        assertLayout(detail.before, expected);
        detail.fonts = await glyphs.read();
        if (mode === 'fallback') {
          assert.ok(result.fontNetwork.held.length > 0 && !result.fontNetwork.responses.length);
          assert.ok(Object.values(detail.fonts).flat().every(f => !f.isCustomFont));
        } else assert.ok(hasQueueWebGlyphs(detail.fonts));
        detail.capture = await captureProductViewport({ page, evaluate: read, path: path.join(root, detail.image) });
        detail.after = await read(readWaitingLayout, { ids: rows, textId });
        assertLayout(detail.after, expected);
        assert.deepEqual(detail.after, detail.before); assert.deepEqual(await glyphs.read(), detail.fonts);
        check(`waiting-${mode}-${theme}-${width}-two-intents-visible-controls-and-rendered-glyphs`);
      }
    }
    assert.ok(result.fontNetwork.responses.some(r => result.fontNetwork.held.includes(r.url) && r.status === 200));
    assert.ok(result.fontNetwork.responses.some(r => r.type === 'font' && r.status === 200));
  } finally { await glyphs.close(); }
  assert.deepEqual(await Promise.all([head, next].map(f => state(1, f.sourceId))), records);
  for (const [i, input] of [head, next].entries()) {
    await until(async () => (await state(1, input.sourceId)).state === 'ready', 'original waiting choice at queue head');
    const selection = await start(1, input, '继续下载文件');
    assert.equal(selection.previous.intentId, records[i].intentId);
    await finish(1, input, selection, i === 1);
    result.promotions ??= [];
    const observed = await read(({ ids, textId }) => {
      const find = id => document.querySelector(`[data-message-id="${CSS.escape(id)}"]`);
      return { phases: ids.map(id => find(id).dataset.filePhase),
        originalRowsAndTimes: window.__waitingUiNodes.every(n => find(n.id) === n.element && n.element.querySelector('time') === n.time
          && n.time.dateTime === n.timestamp && n.time.textContent === n.label),
        text: find(textId).querySelector('.transfer-message-text').innerText,
        focused: { row: document.activeElement.closest('[data-message-id]')?.dataset.messageId, action: document.activeElement.dataset.action } };
    }, { ids: rows, textId });
    assert.deepEqual(observed.phases, i === 0 ? ['delivered', 'ready'] : ['delivered', 'delivered']);
    assert.equal(observed.text, batch.text); assert.equal(observed.originalRowsAndTimes, true);
    result.promotions.push(observed);
  }
  for (const delivery of result.deliveries) {
    delivery.native = await checkNativeDownload(result, items, delivery.registered.token, 'completed', delivery.to);
  }
  result.finalFiles = await Promise.all(pages.map((_, i) => checkDiskDeliveries(result, i)));
  check('waiting-original-intents-resumed-in-order-four-native-files-and-two-target-text-receipts');
}

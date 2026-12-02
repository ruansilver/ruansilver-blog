import assert from 'node:assert/strict';
import path from 'node:path';
import { captureProductViewport } from './transfer-file-product-inputs.mjs';
import { observeQueueGlyphs } from './transfer-file-queue-fonts.mjs';

const frames = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));

function readLayout(ids) {
  const stream = document.querySelector('[data-message-stream]');
  const rect = element => element.getBoundingClientRect().toJSON();
  const hit = (element, bounds) => element.contains(document.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2));
  const lines = element => {
    if (!element?.checkVisibility() || !element.textContent) return [];
    const range = document.createRange(); range.selectNodeContents(element);
    return [...range.getClientRects()].filter(r => r.width && r.height).map(r => ({ box: r.toJSON(), hit: hit(element, r) }));
  };
  const rows = ids.map(id => {
    const row = document.querySelector(`[data-message-id="${CSS.escape(id)}"]`);
    const file = window.__catalogOwner().view.messages.find(m => m.id === id).file;
    const get = selector => row.querySelector(selector);
    const name = get('[data-file-name]'), prefix = get('[data-file-name-start]'), suffix = get('[data-file-name-end]');
    const tail = document.createRange(), text = suffix.firstElementChild.firstChild;
    tail.setStart(text, text.length - 5); tail.setEnd(text, text.length);
    const hint = get('[data-file-hint]'), status = get('[data-file-status]');
    const meter = get('.transfer-file-meter');
    return { id, box: rect(row), file, phase: row.dataset.filePhase, member: row.dataset.memberId, direction: row.dataset.direction,
      name: name.title, accessibleName: name.getAttribute('aria-label'), prefix: prefix.textContent, suffix: suffix.textContent,
      truncated: prefix.scrollWidth > prefix.clientWidth, overflow: getComputedStyle(prefix).textOverflow,
      tail: tail.toString(), tailBox: rect(tail), suffixBox: rect(suffix), status: status.innerText, hint: hint.innerText,
      statusLines: lines(status), hintLines: lines(hint), meter: meter.checkVisibility(), percent: meter.querySelector('progress').value,
      progressLabel: meter.innerText, bytes: get('[data-file-bytes]').innerText,
      controls: [...row.querySelectorAll('button, summary')].filter(b => b.checkVisibility()).map(b => ({
        label: b.getAttribute('aria-label') ?? b.innerText, disabled: !!b.disabled, color: getComputedStyle(b).color, cursor: getComputedStyle(b).cursor, box: rect(b), hit: hit(b, rect(b)),
        target: b.closest('[data-receiver-id]')?.dataset.receiverId })),
      targets: [...row.querySelectorAll('details[open] [data-receiver-id]')].map(target => {
        const label = target.querySelector('.transfer-meta'), note = target.querySelector('[data-receiver-hint]');
        return { id: target.dataset.receiverId, transferId: target.dataset.transferId, status: label.innerText,
          hint: note.textContent, statusLines: lines(label), hintLines: lines(note) };
      }) };
  });
  return { theme: document.documentElement.dataset.theme, width: innerWidth, height: innerHeight, scale: devicePixelRatio,
    stream: rect(stream), input: rect(document.querySelector('textarea')), rows,
    focused: document.activeElement.closest('[data-message-id]')?.dataset.messageId,
    focusedLabel: document.activeElement.getAttribute('aria-label') ?? document.activeElement.innerText };
}

function assertGeometry(layout, viewport, specs, focusLabel) {
  assert.equal(layout.width, viewport.width); assert.equal(layout.theme, viewport.theme); assert.equal(layout.height, 960);
  assert.equal(layout.focused, layout.rows[0].id); assert.equal(layout.focusedLabel, focusLabel);
  const { stream, input } = layout;
  assert.ok(stream.bottom <= input.top + 1);
  for (const [i, r] of layout.rows.entries()) {
    const spec = specs[i];
    assert.equal(r.name, spec.input.name); assert.equal(r.accessibleName, r.name); assert.equal(r.prefix + r.suffix, r.name);
    assert.equal(r.tail, r.name.slice(-5)); assert.ok(r.tailBox.left >= r.suffixBox.left - 1 && r.tailBox.right <= r.suffixBox.right + 1);
    assert.equal(r.overflow, 'ellipsis'); if (layout.width <= 360) assert.ok(r.truncated);
    assert.equal(r.file.sourceId, spec.input.sourceId);
    assert.ok(r.box.top >= stream.top - 1 && r.box.bottom <= stream.bottom + 1 && r.box.left >= 0 && r.box.right <= layout.width + 1,
      `Target row ${r.id} outside stream: ${JSON.stringify({ row: r.box, stream })}`);
    const textLines = [...r.statusLines, ...r.hintLines, ...r.targets.flatMap(t => [...t.statusLines, ...t.hintLines])];
    assert.ok(r.statusLines.length && (!r.hint || r.hintLines.length));
    for (const { box, hit } of textLines) assert.ok(hit && box.left >= r.box.left - 1 && box.right <= r.box.right + 1
      && box.top >= stream.top - 1 && box.bottom <= stream.bottom + 1, `Obscured text in ${r.id}: ${JSON.stringify(box)}`);
    for (const [j, b] of r.controls.entries()) {
      assert.ok(b.hit && b.box.width >= 44 && b.box.height >= 44 && b.box.left >= r.box.left && b.box.right <= r.box.right + 1, JSON.stringify(b));
      for (const other of r.controls.slice(j + 1).map(c => c.box)) assert.ok(b.box.right <= other.left || other.right <= b.box.left
        || b.box.bottom <= other.top || other.bottom <= b.box.top, `Overlapping controls in ${r.id}`);
    }
    if (!spec.record) continue; // Sender details are checked against the two remote transfer IDs below.
    const { record } = spec;
    assert.deepEqual([r.file.sourceGeneration, r.file.sourceSequence, r.file.intentId, r.file.requestId, r.file.transferId, r.member, r.phase],
      [record.source.sourceGeneration, record.source.sourceSequence, record.intentId, record.request?.requestId, record.transferId, record.memberId, record.state]);
    assert.equal(r.status, spec.status); assert.ok(r.hint.includes(spec.hint), r.hint);
    assert.deepEqual(r.controls.map(b => [b.label, b.disabled]), spec.buttons.map(label => [label, label === spec.disabled]));
    if (spec.disabled) {
      const resume = r.controls.find(b => b.label === spec.disabled), cancel = r.controls.find(b => b.label === '取消等待');
      assert.notEqual(resume.color, cancel.color);
      assert.deepEqual([resume.cursor, cancel.cursor], ['default', 'pointer']);
    }
    assert.equal(r.meter, record.state === 'transferring');
    if (r.meter) {
      assert.ok(record.writtenBytes > 0 && record.writtenBytes < record.source.sizeBytes);
      assert.equal(r.file.writtenBytes, record.writtenBytes); assert.ok(r.bytes.includes('/'));
      assert.equal(r.progressLabel.trim(), `${Math.min(99, Math.round(record.writtenBytes * 100 / record.source.sizeBytes))}%`);
    }
  }
}

function rememberHistory(text) {
  const stream = document.querySelector('[data-message-stream]');
  const message = window.__catalogOwner().view.messages.find(m => m.text === text);
  const row = stream.querySelector(`[data-message-id="${CSS.escape(message.id)}"]`);
  const body = row.querySelector('.transfer-message-text'), time = row.querySelector('time'), button = row.querySelector('[data-action="copy-message"]');
  button.focus({ preventScroll: true });
  // Keep an interior scroll position, with the first line of the original text in view.
  stream.scrollTop += body.getBoundingClientRect().top - stream.getBoundingClientRect().top - 8;
  window.__queueReadingAnchor = () => ({ id: message.id, text: body.innerText, time: time.dateTime, label: time.textContent,
    rowRetained: stream.querySelector(`[data-message-id="${CSS.escape(message.id)}"]`) === row,
    timeRetained: row.querySelector('time') === time, bodyRetained: row.querySelector('.transfer-message-text') === body,
    focusRetained: document.activeElement === button, top: stream.scrollTop, offset: body.getBoundingClientRect().top - stream.getBoundingClientRect().top,
    bottomGap: stream.scrollHeight - stream.clientHeight - stream.scrollTop, latestVisible: !document.querySelector('[data-action="latest"]').hidden });
}

export function queueStateLayout({ pages, reads, result, root, check, row }) {
  const { viewport } = result;
  async function capture(index, stage, specs, focusLabel) {
    const page = pages[index], read = reads[index];
    await page.bringToFront();
    const target = row(index, specs[0].input.sourceId);
    const focus = focusLabel === '接收详情' ? target.locator('summary') : target.getByRole('button', { name: focusLabel, exact: true });
    await focus.focus();
    const ids = specs.map(s => result.rowIds[index][s.input.sourceId]);
    await read(ids => {
      const stream = document.querySelector('[data-message-stream]'), bounds = stream.getBoundingClientRect();
      const boxes = ids.map(id => stream.querySelector(`[data-message-id="${CSS.escape(id)}"]`).getBoundingClientRect());
      stream.scrollTop += (Math.min(...boxes.map(b => b.top)) + Math.max(...boxes.map(b => b.bottom)) - bounds.top - bounds.bottom) / 2;
    }, ids);
    await read(frames);
    const selector = `[data-message-id=${JSON.stringify(ids[0])}]`;
    const glyphs = await observeQueueGlyphs(page, { body: '.transfer-message-text p', name: selector + ' [data-file-name-start]',
      suffix: selector + ' [data-file-name-end] > span', status: selector + ' [data-file-status]', code: '[data-room-code-value]' });
    const view = { stage, index, operator: result.members[index], ids, image: stage + '.png', viewport };
    (result.stateViews ??= []).push(view);
    try {
      view.layout = await read(readLayout, ids);
      assertGeometry(view.layout, viewport, specs, focusLabel);
      view.glyphs = await glyphs.read(); assert.ok(Object.values(view.glyphs).flat().every(f => !f.isCustomFont));
      view.capture = await captureProductViewport({ page, evaluate: read, path: path.join(root, view.image) });
      const after = await read(readLayout, ids); assertGeometry(after, viewport, specs, focusLabel);
      assert.deepEqual(after, view.layout); assert.deepEqual(await glyphs.read(), view.glyphs);
    } finally { await glyphs.close(); }
    check(`${viewport.theme}-${viewport.width}-${result.fault ?? 'normal'}-${stage}`);
    return view.layout.rows;
  }
  return { capture,
    async rememberHistory(text) {
      result.anchors = [];
      for (const index of [0, 1]) {
        await pages[index].bringToFront(); await reads[index](rememberHistory, text); await reads[index](frames);
        const before = await reads[index](() => window.__queueReadingAnchor());
        result.anchors.push({ index, before });
        assert.equal(before.text, text); assert.ok(before.focusRetained && before.latestVisible && before.top > 0 && before.bottomGap >= 80
          && before.offset >= 0 && before.offset < 90, JSON.stringify(before));
      }
    },
    async checkHistory() {
      for (const anchor of result.anchors) {
        const read = reads[anchor.index]; await read(frames);
        const a = anchor.after = await read(() => window.__queueReadingAnchor()), b = anchor.before;
        assert.ok(a.rowRetained && a.timeRetained && a.bodyRetained && a.focusRetained && a.latestVisible);
        assert.deepEqual([a.id, a.text, a.time, a.label], [b.id, b.text, b.time, b.label]);
        assert.ok(a.bottomGap >= 80 && Math.abs(a.top - b.top) <= 1 && Math.abs(a.offset - b.offset) <= 1, JSON.stringify(anchor));
      }
    },
  };
}

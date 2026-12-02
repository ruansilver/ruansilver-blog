import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdir } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { captureProductViewport } from './transfer-file-product-inputs.mjs';
import { observeQueueGlyphs } from './transfer-file-queue-fonts.mjs';

const paint = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));

function readHistory({ captureId, sourceId, text, initial, mode }) {
  const stream = document.querySelector('[data-message-stream]');
  const latest = document.querySelector('[data-action="latest"]');
  const { top, bottom } = stream.getBoundingClientRect();
  const rows = [...stream.querySelectorAll('[data-message-id]')];
  const messages = window.__catalogOwner().view.messages;
  const visible = row => row.getBoundingClientRect().top >= top - 1 && row.getBoundingClientRect().bottom <= bottom + 1;
  const files = rows.filter(row => row.dataset.filePresentation === 'catalog');
  const wanted = messages.find(message => message.file?.sourceId === sourceId);
  const preferred = files.find(row => row.dataset.messageId === wanted?.id);
  const file = mode === 'following' ? files.find(visible) ?? preferred : preferred;
  const textMessage = messages.find(message => !message.file && (message.id === text || message.text === text));
  const textRow = rows.find(row => row.dataset.messageId === textMessage?.id)
    ?? (!text ? rows.find(row => row.querySelector('.transfer-message-text')) : undefined);
  const focus = document.activeElement;
  const structure = rows.map(row => ({ row, time: row.querySelector('time'), content: row.querySelector('.transfer-message-text,[data-file-content]') }));
  const anchors = window.__queueInteractionAnchors ??= new Map();
  if (initial) anchors.set(captureId, { file, textRow, focus, structure });
  const saved = anchors.get(captureId);
  const describe = row => row ? {
    id: row.dataset.messageId,
    offset: row.getBoundingClientRect().top - top,
    end: row.getBoundingClientRect().bottom - top,
    visible: visible(row),
    time: row.querySelector('time')?.outerHTML,
    text: row.querySelector('.transfer-message-text')?.innerHTML,
  } : null;
  return {
    scrollTop: stream.scrollTop,
    height: stream.scrollHeight,
    clientHeight: stream.clientHeight,
    bottomGap: stream.scrollHeight - stream.clientHeight - stream.scrollTop,
    latestVisible: !latest.hidden,
    latestLabel: latest.textContent,
    file: describe(saved ? saved.file : file),
    text: describe(saved ? saved.textRow : textRow),
    messageIds: rows.map(row => row.dataset.messageId),
    focus: { tag: focus.tagName, row: focus.closest('[data-message-id]')?.dataset.messageId,
      action: focus.dataset.action, label: focus.getAttribute('aria-label') },
    retained: saved ? {
      focus: saved.focus === focus,
      file: !saved.file || rows.includes(saved.file),
      text: !saved.textRow || rows.includes(saved.textRow),
      rows: structure.length === saved.structure.length && structure.every((entry, i) => {
        const prior = saved.structure[i];
        return entry.row === prior.row && entry.time === prior.time && entry.content === prior.content;
      }),
    } : null,
  };
}

// A Playwright locator can address a receipt popover or one action inside a file row.
// Resolve it to a selector so CDP samples the same rendered element as the image.
function describeCapture(target, { controlSelectors, fontSelectors, inStream }) {
  const stream = document.querySelector('[data-message-stream]');
  const composer = document.querySelector('.transfer-composer');
  const textarea = composer.querySelector('textarea');
  const latest = document.querySelector('[data-action=latest]');
  const visible = element => element?.checkVisibility() && element.getBoundingClientRect().width > 0;
  const selectorFor = element => {
    const parts = [];
    for (let node = element; node; node = node.parentElement) {
      if (node.id) { parts.unshift('#' + CSS.escape(node.id)); break; }
      if (node.dataset.messageId) { parts.unshift(`[data-message-id="${CSS.escape(node.dataset.messageId)}"]`); break; }
      const siblings = node.parentElement ? [...node.parentElement.children].filter(other => other.tagName === node.tagName) : [node];
      parts.unshift(`${node.localName}:nth-of-type(${siblings.indexOf(node) + 1})`);
    }
    return parts.join(' > ');
  };
  const rect = element => element.getBoundingClientRect().toJSON();
  const measure = element => {
    const box = rect(element), x = box.left + box.width / 2, y = box.top + box.height / 2;
    const hit = document.elementFromPoint(x, y);
    return { selector: selectorFor(element), box, center: { x, y }, hit: !!hit && element.contains(hit),
      label: element.getAttribute('aria-label') ?? element.innerText, action: element.dataset.action,
      member: element.closest('[data-receiver-id],[data-receipt-target]')?.dataset.receiverId
        ?? element.closest('[data-receipt-target]')?.dataset.memberId };
  };
  const controls = new Set(target.matches('button,summary') ? [target] : []);
  for (const selector of controlSelectors) for (const element of target.querySelectorAll(selector)) if (visible(element)) controls.add(element);
  const fonts = {};
  const candidates = { name: '[data-file-name-start]', suffix: '[data-file-name-end] > span', status: '[data-file-status]',
    message: '.transfer-message-text', receiptName: '.transfer-receipt-name', summary: 'summary', ...fontSelectors };
  for (const [role, selector] of Object.entries(candidates)) {
    const element = target.matches(selector) ? target : target.querySelector(selector);
    if (visible(element) && element.textContent.trim()) fonts[role] = selectorFor(element);
  }
  if (target.matches('button,summary') && target.textContent.trim()) fonts.control = selectorFor(target);
  const roomCode = document.querySelector('[data-room-code-value]');
  if (visible(roomCode)) fonts.roomCode = selectorFor(roomCode);
  const targets = [...target.querySelectorAll('[data-receiver-id],[data-receipt-target]')].filter(visible).map(element => ({
    memberId: element.dataset.receiverId ?? element.dataset.memberId, box: rect(element),
    transferId: element.dataset.transferId, text: element.innerText,
    ack: element.querySelector('[data-receipt-ack]')?.dataset.receiptAck,
    read: element.querySelector('[data-receipt-read]')?.dataset.receiptRead,
  }));
  return {
    viewport: { width: innerWidth, height: innerHeight, scale: devicePixelRatio, theme: document.documentElement.dataset.theme },
    stream: rect(stream), composer: rect(composer), input: rect(textarea), scrollTop: stream.scrollTop,
    focus: document.activeElement.tagName === 'BODY' ? 'body' : selectorFor(document.activeElement),
    rowId: target.closest('[data-message-id]')?.dataset.messageId, target: measure(target), controls: [...controls].map(measure), targets,
    inStream: inStream ?? Boolean(target.closest('[data-message-stream]') && !target.closest(':popover-open')),
    latest: latest.hidden ? null : measure(latest), fonts, overflow: document.documentElement.scrollWidth > innerWidth + 1,
  };
}

export function queueInteractionEvidence({ pages, reads, result, root, check, input }) {
  let captureId = 0;
  const sourceId = file => file?.sourceId ?? file;
  const read = (index, args) => reads[index](readHistory, args);
  const historical = state => state.bottomGap >= 80 && state.latestVisible;
  async function history(index, file, text) {
    const before = await read(index, { sourceId: sourceId(file), text });
    let current = before;
    for (let attempt = 0; attempt < 12; attempt++) {
      assert.ok(current.file, 'original history file exists');
      const direction = current.file.end > current.clientHeight && current.bottomGap >= 80 ? 'newer' : 'older';
      await input.swipe(index, direction);
      // The product recognizes the last real gesture for 250ms across layout changes.
      await sleep(300);
      await reads[index](paint);
      current = await read(index, { sourceId: sourceId(file), text });
      if (historical(current) && current.file?.visible) break;
    }
    assert.ok(historical(current) && current.file?.visible && current.scrollTop !== before.scrollTop, JSON.stringify({ before, current }));
    return current;
  }
  async function remember(index, mode, file, text) {
    await reads[index](paint);
    const id = ++captureId;
    const state = await read(index, { captureId: id, sourceId: sourceId(file), text, initial: true, mode });
    assert.ok(state.file && state.text, `Reading anchors for ${index}/${mode}: ${JSON.stringify(state)}`);
    if (mode === 'history') assert.ok(historical(state) && state.file.visible, JSON.stringify(state));
    else assert.ok(state.bottomGap <= 1 && !state.latestVisible, JSON.stringify(state));
    return { ...state, captureId: id, mode };
  }
  async function compare(index, before) {
    await reads[index](paint);
    const after = await read(index, { captureId: before.captureId });
    assert.ok(Object.values(after.retained).every(Boolean), JSON.stringify(after));
    assert.deepEqual(after.messageIds, before.messageIds);
    assert.deepEqual([after.file.id, after.file.time, after.text.id, after.text.time, after.text.text],
      [before.file.id, before.file.time, before.text.id, before.text.time, before.text.text]);
    if (before.mode === 'history') {
      assert.ok(historical(after) && Math.abs(after.scrollTop - before.scrollTop) <= 1, JSON.stringify({ before, after }));
      assert.ok(after.file.visible && Math.abs(after.file.offset - before.file.offset) <= 1, JSON.stringify({ before, after }));
      assert.ok(Math.abs(after.text.offset - before.text.offset) <= 1, JSON.stringify({ before, after }));
    } else assert.ok(after.bottomGap <= 1 && !after.latestVisible, JSON.stringify(after));
    return after;
  }
  async function capture(index, name, locator, { controlSelectors = ['button', 'summary'], fontSelectors = {}, inStream, inputMode } = {}) {
    const page = pages[index];
    await page.bringToFront();
    await reads[index](() => document.fonts.ready.then(() => true));
    await reads[index](paint);
    const assess = () => locator.evaluate(describeCapture, { controlSelectors, fontSelectors, inStream });
    const before = await assess();
    const { viewport, target, controls, stream, composer, input: textarea, latest } = before;
    assert.equal(before.overflow, false);
    assert.equal(viewport.theme, result.viewport.theme);
    assert.equal(viewport.width, result.viewport.width);
    assert.ok(stream.bottom <= textarea.top + 1);
    if (latest) {
      const { box, hit } = latest;
      assert.ok(box.top >= stream.bottom - 1 && box.bottom <= composer.top + 1 && hit
        && box.width >= 44 && box.height >= 44,
      `Latest control needs its own reachable space between the stream and composer: ${JSON.stringify({ box, stream, composer, hit })}`);
    }
    const visibleTop = before.inStream ? stream.top : 0;
    const visibleBottom = before.inStream ? stream.bottom : viewport.height;
    for (const { box, hit, label } of [target, ...controls]) {
      assert.ok(box.width > 0 && box.height > 0 && box.left >= -1 && box.right <= viewport.width + 1
        && box.top >= visibleTop - 1 && box.bottom <= visibleBottom + 1, `${label}: ${JSON.stringify({ box, viewport, stream })}`);
      if (controls.some(control => control.box === box)) assert.ok(hit && box.width >= 44 && box.height >= 44, label);
    }
    if (await locator.evaluate(element => element.matches(':popover-open'))) assert.ok(target.box.bottom <= composer.top + 1);
    const glyphs = await observeQueueGlyphs(page, before.fonts);
    const image = `${name}-peer-${index}.png`;
    await mkdir(root, { recursive: true });
    try {
      const fonts = await glyphs.read();
      const screenshot = await captureProductViewport({ page, evaluate: reads[index], path: path.join(root, image) });
      assert.deepEqual(await assess(), before);
      assert.deepEqual(await glyphs.read(), fonts);
      const view = { name, image, index, memberId: result.members[index], inputMode: inputMode ?? result.inputMode, before, fonts, screenshot };
      (result.interactionViews ??= []).push(view);
      check(`${viewport.theme}-${viewport.width}-${view.inputMode}-${name}-peer-${index}`);
      return view;
    } finally { await glyphs.close(); }
  }
  return { history, remember, compare, capture };
}

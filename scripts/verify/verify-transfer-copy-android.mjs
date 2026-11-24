import assert from 'node:assert/strict';
const status = '[data-code-copy-status]';
const query = selector => 'document.querySelector(' + JSON.stringify(selector) + ')';
const original = '原文保留 **原文标记**，用于复制来源验证。';
const originalClipboard = original;
const translated = 'Translated **CrossFirst** tail.';
const translatedClipboard = translated;
const plain = 'S091 first **Halfword** tail.';
const plainClipboard = plain;
const next = 'CrossSecond tail marker.';
const crossFirst = 'CrossAdjacent **AdjacentFirst** tail.';
const crossSecond = 'CrossAdjacent **AdjacentSecond** tail.';
const code = 'const androidCode = "S091";\nnextLine();\n';
const fence = '\x60'.repeat(3);
const codeMarkdown = 'S091 code fixture\n\n' + fence + 'js\n' + code + fence;

function installObservation() {
  const previous = window.__s091Copy?.abort;
  previous?.abort();
  const abort = new AbortController();
  const probe = window.__s091Copy = { abort, events: [], copies: [], writes: [], clipboardMethods: {} };
  const options = { signal: abort.signal };
  const clipboard = navigator.clipboard;
  const originalWrite = clipboard?.write;
  const originalWriteText = clipboard?.writeText;
  const wrappers = {};
  if (typeof originalWrite === 'function') {
    wrappers.write = function(items) {
      const record = { method: 'write', atMs: performance.now(), status: 'pending', values: [] };
      probe.writes.push(record);
      let pending;
      try { pending = originalWrite.call(this, items); }
      catch (error) { record.status = 'rejected'; record.error = error.name; throw error; }
      return Promise.all(items.map(async item => {
        const values = {};
        for (const type of item.types) values[type] = await (await item.getType(type)).text();
        return values;
      })).then(values => { record.values = values; }, () => {})
        .then(() => pending)
        .then(value => { record.status = 'fulfilled'; return value; }, error => { record.status = 'rejected'; record.error = error.name; throw error; });
    };
  }
  if (typeof originalWriteText === 'function') {
    wrappers.writeText = function(text) {
      const record = { method: 'writeText', atMs: performance.now(), status: 'pending', text };
      probe.writes.push(record);
      let pending;
      try { pending = originalWriteText.call(this, text); }
      catch (error) { record.status = 'rejected'; record.error = error.name; throw error; }
      return Promise.resolve(pending).then(value => { record.status = 'fulfilled'; return value; }, error => {
        record.status = 'rejected'; record.error = error.name; throw error;
      });
    };
  }
  for (const [name, wrapper] of Object.entries(wrappers)) {
    try {
      Object.defineProperty(clipboard, name, { configurable: true, writable: true, value: wrapper });
      probe.clipboardMethods[name] = true;
    } catch { probe.clipboardMethods[name] = false; }
  }
  abort.signal.addEventListener('abort', () => {
    for (const name of Object.keys(wrappers)) {
      if (clipboard[name] === wrappers[name]) {
        try { Object.defineProperty(clipboard, name, { configurable: true, writable: true, value: name === 'write' ? originalWrite : originalWriteText }); }
        catch { /* This mount owns no other clipboard listeners. */ }
      }
    }
  }, { once: true });
  const element = node => node instanceof Element ? node : node?.parentElement;
  const describeNode = node => {
    const target = element(node);
    const body = target?.closest('.transfer-message-text');
    return { node: target?.localName ?? null, id: target?.id || null,
      action: target?.closest('[data-action]')?.dataset.action ?? null,
      row: target?.closest('[data-message-id]')?.dataset.messageId ?? null,
      body: body ? (body.closest('[data-translation-original]') ? 'original' : 'current') : null };
  };
  probe.selection = () => {
    const selection = getSelection();
    return { text: selection?.toString() ?? '', collapsed: selection?.isCollapsed ?? true,
      rangeCount: selection?.rangeCount ?? 0, anchor: describeNode(selection?.anchorNode),
      focus: describeNode(selection?.focusNode), anchorOffset: selection?.anchorOffset ?? 0,
      focusOffset: selection?.focusOffset ?? 0 };
  };
  probe.active = () => describeNode(document.activeElement);
  for (const type of ['pointerdown', 'pointerup', 'pointercancel', 'click', 'contextmenu']) {
    document.addEventListener(type, event => {
      probe.events.push({ type, trusted: event.isTrusted, pointer: event.pointerType,
        x: event.clientX, y: event.clientY, atMs: performance.now(), target: describeNode(event.target) });
    }, options);
  }
  window.addEventListener('copy', event => {
    const data = event.clipboardData;
    probe.copies.push({ trusted: event.isTrusted, prevented: event.defaultPrevented,
      types: [...(data?.types ?? [])], text: data?.getData('text/plain'), html: data?.getData('text/html'),
      selection: probe.selection(), focused: probe.active() });
  }, options);
  return { hover: matchMedia('(hover: none)').matches, theme: document.documentElement.dataset.theme,
    pointer: matchMedia('(pointer: coarse)').matches, clipboardMethods: probe.clipboardMethods };
}

function nativeCopyPoint(xml) {
  for (const node of xml.match(/<node\b[^>]*>/g) ?? []) {
    if (!/\b(?:text|content-desc)="(?:Copy|复制|複製)"/i.test(node)) continue;
    const bounds = node.match(/\bbounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/);
    if (!bounds) continue;
    const [, x1, y1, x2, y2] = bounds.map(Number);
    if (x2 > x1 && y2 > y1) return { x: Math.round((x1 + x2) / 2), y: Math.round((y1 + y2) / 2) };
  }
  return null;
}

function probeTextPoint(selector, token, fraction = 0.5) {
  const node = document.querySelector(selector);
  if (!node) return null;
  const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
  for (let text = walker.nextNode(); text; text = walker.nextNode()) {
    const offset = text.data.indexOf(token);
    if (offset === -1) continue;
    const range = new Range();
    range.setStart(text, offset);
    range.setEnd(text, offset + token.length);
    const rect = range.getClientRects()[0];
    if (rect) return { x: rect.left + rect.width * fraction, y: rect.top + rect.height / 2 };
  }
  return null;
}

function selectionEndPoint() {
  const selection = getSelection();
  if (!selection?.rangeCount || selection.isCollapsed) return null;
  const range = selection.getRangeAt(0).cloneRange();
  range.collapse(false);
  const rect = range.getClientRects()[0];
  return rect ? { x: rect.right, y: rect.bottom } : null;
}

function expectedCrossSelection(firstSelector, secondSelector) {
  const stream = document.querySelector('[data-message-stream]');
  const first = document.querySelector(firstSelector), second = document.querySelector(secondSelector);
  const selected = getSelection().getRangeAt(0);
  if (!first || !second || !first.contains(selected.startContainer) || !second.contains(selected.endContainer)) return null;
  const pieces = [];
  for (const body of stream.querySelectorAll('.transfer-message-text')) {
    if (body.closest('details:not([open])') || !selected.intersectsNode(body)) continue;
    const segment = selected.cloneRange();
    if (!body.contains(segment.startContainer)) segment.setStart(body, 0);
    if (!body.contains(segment.endContainer)) segment.setEnd(body, body.childNodes.length);
    const text = segment.toString();
    if (text) pieces.push(text);
  }
  return pieces.join('\n\n');
}

export async function verifyCopy({ evaluate, call, touch, snapshot, nativeScreenshot = snapshot,
  wait, peer, command, adb, report, retained, probe }) {
  const result = report.copy = { checks: [], native: [], peerMessages: [] };
  result.capabilities = await call(installObservation);
  assert.equal(result.capabilities.hover, true);
  assert.equal(result.capabilities.pointer, true);
  assert.equal(result.capabilities.clipboardMethods.write, true, 'instrument Clipboard.write without replacing the native call');
  assert.equal(result.capabilities.clipboardMethods.writeText, true, 'instrument Clipboard.writeText without replacing the native call');
  const getSelection = () => evaluate('window.__s091Copy.selection()');
  const getFocus = () => evaluate('window.__s091Copy.active()');
  const actionRows = () => evaluate('[...document.querySelectorAll("[data-message-actions-open]")].map(row=>row.dataset.messageId)');
  const gesture = ({ x, y }, { x: x2, y: y2 } = { x, y }, durationMs = 0) =>
    command('touchGesture', { x, y, x2, y2, durationMs });
  const copyCount = () => evaluate('window.__s091Copy.copies.length');
  const clearStatus = () => wait(query(status) + '.textContent===""');
  const assertWrittenClipboard = (record, expected, htmlTag) => {
    assert.equal(record.status, 'fulfilled', 'clipboard write resolves before success feedback');
    if (record.method === 'writeText') assert.equal(record.text, expected, 'plain text handed to Android clipboard');
    else {
      const data = Object.assign({}, ...(record.values ?? []));
      assert.equal(data['text/plain'], expected, 'plain text handed to Android clipboard');
      if (htmlTag) assert.match(data['text/html'] ?? '', htmlTag, 'semantic HTML handed to Android clipboard');
    }
    return record;
  };
  const locate = messageText => call(text => [...document.querySelectorAll('[data-message-id]')]
    .find(row => row.querySelector(':scope > .transfer-message-text')?.textContent.includes(text))?.dataset.messageId ?? null, messageText);
  const bodySelector = row => row + ' > .transfer-message-text';
  const settleDialog = async () => call(async () => {
    const dialog = document.querySelector('dialog[open]');
    if (!dialog) return null;
    await Promise.all(dialog.getAnimations().map(animation => animation.finished.catch(() => {})));
    return { top: dialog.getBoundingClientRect().top, bottom: dialog.getBoundingClientRect().bottom,
      scrollTop: dialog.scrollTop, scrollHeight: dialog.scrollHeight, clientHeight: dialog.clientHeight };
  });
  const focusReading = async row => {
    const positioning = await call(async selector => {
      const stream = document.querySelector('[data-message-stream]');
      const target = document.querySelector(selector);
      const before = stream.scrollTop;
      // Use the same isolated reading fixture as the file exit matrix. Explicitly
      // record this scroll when a just-received message changed content height.
      stream.dispatchEvent(new WheelEvent('wheel', { bubbles: true }));
      stream.scrollTop += target.getBoundingClientRect().top - stream.getBoundingClientRect().top - 12;
      stream.dispatchEvent(new Event('scroll'));
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const rect = target.getBoundingClientRect(), viewport = stream.getBoundingClientRect();
      return { row: target.dataset.messageId, before, top: stream.scrollTop,
        rowTop: rect.top, rowBottom: rect.bottom, viewportTop: viewport.top, viewportBottom: viewport.bottom };
    }, row);
    (result.reading ??= []).push(positioning);
    assert.ok(positioning.rowTop < positioning.viewportBottom && positioning.rowBottom > positioning.viewportTop,
      'reading fixture row must intersect the real timeline viewport');
  };
  const clickFeedback = async (label, click, button, expected, live, htmlTag, focusCheck) => {
    await clearStatus();
    const before = await probe(), focus = await getFocus();
    const writesBefore = await evaluate('window.__s091Copy.writes.length');
    await click();
    await wait(query(status) + '.textContent===' + JSON.stringify(live), 5000);
    await wait('window.__s091Copy.writes.length>' + writesBefore, 5000);
    const feedback = await call((trigger, status) => {
      const button = document.querySelector(trigger), live = document.querySelector(status);
      const rect = live.getBoundingClientRect();
      return { outcome: button?.dataset.copyResult, text: live.textContent, role: live.getAttribute('role'),
        live: live.getAttribute('aria-live'), width: rect.width, height: rect.height,
        tooltip: button?.querySelector('[role=tooltip]')?.textContent };
    }, button, status);
    assert.equal(feedback.outcome, 'success');
    assert.equal(feedback.role, 'status');
    assert.equal(feedback.live, 'polite');
    const clipboard = await evaluate('window.__s091Copy.writes[' + writesBefore + ']');
    assertWrittenClipboard(clipboard, expected, htmlTag);
    const after = await probe(), nextFocus = await getFocus();
    retained(before, after);
    if (focusCheck) await focusCheck(focus, nextFocus);
    await clearStatus();
    result.checks.push({ label, feedback, clipboard, focus, nextFocus, before, after });
  };

  async function longPressAt(selector, token) {
    const point = await call(probeTextPoint, selector, token);
    assert.ok(point, 'visible text coordinates for ' + token);
    const eventsAt = await evaluate('window.__s091Copy.events.length');
    await command('nativeLongPressCss', { x: point.x, y: point.y, durationMs: 650 });
    await wait('!window.__s091Copy.selection().collapsed', 6500);
    const events = await evaluate('window.__s091Copy.events.slice(' + eventsAt + ')');
    return { point, events, selection: await getSelection(), gesture: 'adb-native-long-press' };
  }

  async function triggerNativeCopy(label) {
    const selected = await getSelection();
    assert.ok(!selected.collapsed && selected.text);
    const eventCount = await copyCount();
    await nativeScreenshot('copy-' + label + '-toolbar');
    const attempt = { label, selected };
    result.native.push(attempt);
    let point;
    const pointOverride = process.env['TRANSFER_ANDROID_COPY_POINT_' + label.replace(/[^A-Z0-9]+/gi, '_').toUpperCase()] ?? process.env.TRANSFER_ANDROID_COPY_POINT;
    if (pointOverride) {
      const [x, y] = pointOverride.split(',').map(Number);
      assert.ok(Number.isFinite(x) && Number.isFinite(y) && x >= 0 && y >= 0, 'TRANSFER_ANDROID_COPY_POINT must be x,y');
      point = { x, y, source: 'observed-native-toolbar' };
    } else {
      try {
        const xml = await adb('exec-out', 'uiautomator', 'dump', '/dev/tty');
        point = nativeCopyPoint(xml);
        attempt.hierarchy = { bytes: Buffer.byteLength(xml), copyAction: Boolean(point) };
      } catch (error) {
        attempt.hierarchy = { error: String(error).split('\n')[0] };
      }
    }
    assert.ok(point, 'Android Copy action missing from hierarchy. Inspect native toolbar screenshot.');
    attempt.point = point;
    await command('nativeScreenTap', point);
    await wait('window.__s091Copy.copies.length>' + eventCount, 5000);
    attempt.copy = await evaluate('window.__s091Copy.copies[' + eventCount + ']');
    attempt.afterSelection = await getSelection();
    assert.ok(attempt.copy.trusted && attempt.copy.prevented, 'trusted native copy owned by message listener');
    assert.deepEqual(attempt.copy.selection, selected, 'message listener preserved Android selection');
    assert.ok(attempt.copy.types.includes('text/plain') && attempt.copy.types.includes('text/html'));
    assert.equal(attempt.copy.text, selected.text, 'trusted native Copy placed exact selection into plain clipboard data');
    return attempt;
  }

  try {
    for (const text of [plain, original, next, codeMarkdown, crossFirst, crossSecond]) result.peerMessages.push(await peer('send', { text }));
    await wait('document.body.textContent.includes(' + JSON.stringify('AdjacentFirst') + ') && document.body.textContent.includes(' + JSON.stringify('AdjacentSecond') + ')');
    const rows = {};
    for (const [kind, token] of Object.entries({ plain: 'Halfword', original: '原文标记', next: 'CrossSecond', code: 'androidCode', crossFirst: 'AdjacentFirst', crossSecond: 'AdjacentSecond' })) {
      const id = await locate(token);
      assert.ok(id, 'real RTC message row for ' + kind);
      rows[kind] = '[data-message-id=' + JSON.stringify(id) + ']';
    }
    const blank = async () => {
      const point = await call(() => {
        const root = document.querySelector('[data-message-stream]');
        const rect = root.getBoundingClientRect();
        const firstX = Math.max(rect.left + 32, 32), lastX = rect.right - 32;
        for (let y = rect.top + 4; y < rect.bottom - 4; y += 7) {
          for (let x = firstX; x < lastX; x += 12) {
            if (document.elementFromPoint(x, y) === root) return { x, y };
          }
        }
        return null;
      });
      assert.ok(point, 'blank timeline hit target');
      return gesture(point);
    };
    await focusReading(rows.plain);
    const plainBody = bodySelector(rows.plain);
    const point = await call(probeTextPoint, plainBody, 'Halfword');
    assert.ok(point);
    result.shortTouch = { point, hit: await call(({ x, y }) => document.elementFromPoint(x, y)?.outerHTML.slice(0, 250), point) };
    await gesture(point, point, 80);
    await wait('document.querySelectorAll("[data-message-actions-open]").length===1', 3000);
    assert.equal((await actionRows())[0], await locate('Halfword'), 'a short touch opens the tapped row');
    await touch(bodySelector(rows.next) + ' > p');
    const open = await actionRows();
    assert.equal(open.length, 1, 'another row keeps only one action bar');
    assert.equal(open[0], await locate('CrossSecond'));
    await blank();
    assert.deepEqual(await actionRows(), [], 'blank tap closes action bar');
    const pastEvents = await evaluate('window.__s091Copy.events.length');
    await focusReading(rows.plain);
    const movedFrom = await call(probeTextPoint, plainBody, 'Halfword');
    await gesture(movedFrom, { x: movedFrom.x, y: movedFrom.y + 25 }, 220);
    const moveEvents = await evaluate('window.__s091Copy.events.slice(' + pastEvents + ')');
    assert.deepEqual(await actionRows(), [], 'touch movement over 10 px leaves toolbar closed');
    const down = moveEvents.find(event => event.type === 'pointerdown' && event.trusted);
    const click = moveEvents.find(event => event.type === 'click' && event.trusted);
    const moveBehavior = click && down && Math.hypot(click.x - down.x, click.y - down.y) > 10 ? 'app click filter' : 'browser gesture pass-through';
    assert.ok(down && (click || moveEvents.some(event => event.type === 'pointercancel' || event.type === 'pointerup')));
    result.checks.push({ label: 'short tap, one row at a time, blank close, movement', moveEvents, moveBehavior });

    await focusReading(rows.plain);
    await gesture(await call(probeTextPoint, plainBody, 'Halfword'));
    const whole = rows.plain + ' [data-action=copy-message]';
    await clickFeedback('current message', () => touch(whole), whole, plainClipboard, '消息已复制', /<strong\b/,
      (before, after) => assert.deepEqual(after, before, 'whole-copy focus'));

    const messageMore = rows.original + ' [data-action=message-more]';
    await command('selectionTranslationFixture', { original, translated });
    try {
      await focusReading(rows.original);
      await touch(bodySelector(rows.original) + ' > p');
      await touch(messageMore);
      result.translationMenu = await settleDialog();
      await touch('dialog[open] [data-action=translate-message]');
      await touch('dialog[open] [data-message-language=en]');
      await wait(query(bodySelector(rows.original)) + '.textContent.includes("CrossFirst")', 10000);
    } finally {
      result.translationFixture = await command('selectionTranslationFixture', {});
    }
    await focusReading(rows.original);
    if (!(await actionRows()).includes(await locate('CrossFirst'))) await touch(bodySelector(rows.original) + ' > p');
    const translatedButton = rows.original + ' [data-action=copy-message]';
    await clickFeedback('translated current message', () => touch(translatedButton), translatedButton, translatedClipboard, '消息已复制', /<strong\b/,
      (before, after) => assert.deepEqual(after, before, 'translated-copy focus'));
    await touch(messageMore);
    await clickFeedback('original via message menu', () => touch('dialog[open] [data-action=copy-original]'), messageMore, originalClipboard, '原文已复制', /<strong\b/,
      (_before, after) => assert.equal(after.action, 'message-more', 'original action returns focus to message trigger'));
    assert.equal(await evaluate(query(rows.original + ' [data-translation-original]') + '.open'), false);

    await focusReading(rows.code);
    const codeButton = rows.code + ' [data-action=copy-message-code]';
    await clickFeedback('code button', () => touch(codeButton), codeButton, code, '代码已复制', undefined,
      (before, after) => assert.deepEqual(after, before, 'code-copy focus'));
    await snapshot('copy-message-actions');

    if ((await actionRows()).length) await blank();
    await focusReading(rows.plain);
    const halfFocus = await getFocus();
    const halfBefore = await probe();
    const half = await longPressAt(plainBody, 'Halfword');
    assert.equal(half.selection.text, 'Halfword');
    assert.equal(half.selection.anchor.row, await locate('Halfword'));
    assert.deepEqual(await actionRows(), [], 'hold passes through without opening action bar');
    const afterHold = await probe();
    retained(halfBefore, afterHold);
    result.checks.push({ label: '650 ms Android word selection on dark Transfer', half, halfFocus,
      selectedFocus: await getFocus(), theme: result.capabilities.theme });
    const halfCopy = await triggerNativeCopy('half');
    assert.equal(halfCopy.copy.text, 'Halfword');
    assert.match(halfCopy.copy.html, /<strong\b[^>]*>Halfword<\/strong>/);
    await clearStatus();
    retained(afterHold, await probe());

    if (!(await getSelection()).collapsed) await blank();
    await focusReading(rows.crossFirst);
    const firstBody = bodySelector(rows.crossFirst);
    const secondBody = bodySelector(rows.crossSecond);
    const crossStart = await longPressAt(firstBody, 'AdjacentFirst');
    assert.equal(crossStart.selection.text, 'AdjacentFirst');
    const end = await call(selectionEndPoint);
    await call(selector => { document.querySelector(selector)?.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' }); return true; }, secondBody);
    const target = await call(probeTextPoint, secondBody, 'AdjacentSecond', 0.85);
    assert.ok(end && target, 'cross-message selection handle and destination geometry');
    await snapshot('cross-message-before-drag');
    const firstId = await locate('AdjacentFirst'), secondId = await locate('AdjacentSecond');
    const selectAcross = () => wait('window.__s091Copy.selection().anchor.row===' + JSON.stringify(firstId)
      + '&&window.__s091Copy.selection().focus.row===' + JSON.stringify(secondId), 1100);
    const offsets = [[6, 28], [8, 34], [0, 25], [2, 32]];
    const drags = [];
    result.checks.push({ label: 'cross-message handle drag', end, target, drags });
    for (const [x, y] of offsets) {
      const native = await command('nativeSwipeCss', { x1: end.x + x, y1: end.y + y, x2: target.x - 50, y2: target.y + 35, durationMs: 700 });
      const selected = await getSelection();
      drags.push({ x, y, native, selected });
      if (await selectAcross().then(() => true, () => false)) break;
      if (selected.text !== 'AdjacentFirst') await longPressAt(firstBody, 'AdjacentFirst');
    }
    await selectAcross();
    const crossBefore = await probe();
    const expected = await call(expectedCrossSelection, firstBody, secondBody);
    assert.ok(expected?.includes('AdjacentFirst') && expected.includes('\n\nCrossAdjacent'), 'cross-message result contains both bodies');
    const cross = await triggerNativeCopy('cross-message');
    assert.equal(cross.copy.text, expected);
    assert.match(cross.copy.html, /<strong\b[^>]*>AdjacentFirst<\/strong>/);
    assert.doesNotMatch(cross.copy.text + cross.copy.html, /原文标记|复制消息|更多消息操作/);
    cross.clipboard = { source: 'native copy event', text: cross.copy.text, html: cross.copy.html };
    retained(crossBefore, await probe());
    return result;
  } catch (error) {
    result.failure = await evaluate('({events:window.__s091Copy.events.slice(-30),copies:window.__s091Copy.copies,selection:window.__s091Copy.selection(),focus:window.__s091Copy.active()})').catch(() => null);
    throw error;
  } finally {
    await evaluate('window.__s091Copy?.abort.abort();true').catch(() => {});
  }
}

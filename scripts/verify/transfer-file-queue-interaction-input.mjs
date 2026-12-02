import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

function observeQueueInteractionInput() {
  if (window.__queueInteractionEvents) return;
  const events = window.__queueInteractionEvents = [];
  const types = ['touchstart', 'touchmove', 'touchend', 'touchcancel', 'pointerdown', 'pointermove',
    'pointerup', 'pointercancel', 'click', 'wheel', 'keydown'];
  for (const type of types) document.addEventListener(type, event => {
    const target = event.target instanceof Element ? event.target : null;
    const control = target?.closest('button, summary, textarea, [role="button"]');
    const point = event.changedTouches?.[0] ?? event;
    events.push({
      type, trusted: event.isTrusted, pointerType: event.pointerType, x: point.clientX, y: point.clientY,
      deltaY: event.deltaY, key: event.key, shift: event.shiftKey, at: performance.now(),
      active: navigator.userActivation.isActive, visible: document.visibilityState, focused: document.hasFocus(),
      rowId: target?.closest('[data-message-id]')?.dataset.messageId,
      memberId: target?.closest('[data-member-id]')?.dataset.memberId,
      action: control?.dataset.action, tag: control?.tagName ?? target?.tagName,
      label: control?.getAttribute('aria-label'), inStream: Boolean(target?.closest('[data-message-stream]')),
    });
  }, { capture: true, passive: true });
}

function readStream() {
  const stream = document.querySelector('[data-message-stream]');
  return { top: stream.scrollTop, height: stream.scrollHeight, viewport: stream.clientHeight,
    gap: stream.scrollHeight - stream.clientHeight - stream.scrollTop };
}

export async function queueInteractionInput({ pages, reads, result }) {
  assert.ok(['desktop', 'touch'].includes(result.inputMode));
  assert.equal(pages.length, 3);
  assert.equal(reads.length, pages.length);
  const touch = result.inputMode === 'touch';
  const sessions = [];
  const traces = result.inputEvents = pages.map(() => []);
  const steps = result.inputSteps = [];
  const streamSelector = '[data-message-stream]';
  for (const [index, page] of pages.entries()) {
    await page.addInitScript(observeQueueInteractionInput);
    await reads[index](observeQueueInteractionInput);
    if (touch) {
      const session = await page.context().newCDPSession(page);
      await session.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
      sessions.push(session);
    }
  }

  async function events(index, offset = 0) {
    traces[index] = await reads[index](() => window.__queueInteractionEvents);
    return traces[index].slice(offset);
  }

  async function collect() {
    await Promise.all(pages.map((_, index) => events(index)));
    return traces;
  }

  async function waitForInput(index, offset, predicate, label) {
    for (let attempt = 0; attempt < 30; attempt++) {
      const observed = await events(index, offset);
      if (predicate(observed)) return observed;
      await delay(50);
    }
    throw new Error(`Expected ${label} on member ${index}: ${JSON.stringify(await events(index, offset))}`);
  }

  async function reveal(index, locator) {
    await pages[index].bringToFront();
    await locator.scrollIntoViewIfNeeded();
    const box = await locator.boundingBox();
    assert.ok(box && box.width > 0 && box.height > 0, `visible input target on member ${index}`);
    return box;
  }

  const isFocus = (index, locator) => locator.and(pages[index].locator(':focus')).count();

  async function focus(index, locator) {
    assert.equal(touch, false, 'keyboard traversal requires desktop mode');
    const page = pages[index];
    await page.bringToFront();
    const offset = (await events(index)).length;
    // Start at the actual composer so a reverse traversal reaches chat controls.
    if (!await isFocus(index, locator)) await page.getByLabel('输入消息').click();
    let traversed = 0;
    while (!await isFocus(index, locator)) {
      assert.ok(traversed < 240, `Shift+Tab reached ${locator} on member ${index}`);
      await page.keyboard.press('Shift+Tab');
      traversed++;
    }
    const observed = await events(index, offset);
    const tabs = observed.filter(event => event.type === 'keydown' && event.key === 'Tab' && event.shift && event.trusted);
    assert.equal(tabs.length, traversed);
    const step = { index, kind: 'focus', method: 'Shift+Tab', traversed, events: observed };
    steps.push(step);
    return step;
  }

  const touchPoint = ({ x, y }) => ({ x, y, id: 1, radiusX: 1, radiusY: 1, force: 1 });
  const dispatchTouch = (index, type, touchPoints) => sessions[index].send('Input.dispatchTouchEvent', { type, touchPoints });
  const isTouchClick = event => event.type === 'click' && event.trusted && event.pointerType === 'touch';

  async function press(index, locator, method = 'point') {
    assert.ok(['point', 'key'].includes(method));
    const page = pages[index];
    await page.bringToFront();
    if (method === 'key') {
      assert.equal(touch, false, 'keyboard activation requires desktop mode');
      if (!await isFocus(index, locator)) await focus(index, locator);
    }
    const offset = (await events(index)).length;
    let point;
    if (method === 'key') await page.keyboard.press('Enter');
    else if (touch) {
      const box = await reveal(index, locator);
      point = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
      await dispatchTouch(index, 'touchStart', [touchPoint(point)]);
      await dispatchTouch(index, 'touchEnd', []);
    } else await locator.click();
    const expected = method === 'key'
      ? list => list.some(e => e.trusted && e.type === 'keydown' && e.key === 'Enter') && list.some(e => e.trusted && e.type === 'click')
      : touch ? list => list.some(isTouchClick) && ['touchstart', 'touchend'].every(type => list.some(e => e.trusted && e.type === type))
        : list => list.some(e => e.trusted && e.type === 'click' && e.pointerType === 'mouse');
    const observed = await waitForInput(index, offset, expected, `${method} activation`);
    const click = observed.find(e => e.trusted && e.type === 'click');
    if (point) {
      assert.ok(Math.abs(click.x - point.x) <= 1 && Math.abs(click.y - point.y) <= 1);
      assert.ok(!observed.some(e => e.trusted && e.type === 'touchmove'), 'tap did not move');
    }
    const step = { index, kind: 'press', method: method === 'key' ? 'Enter' : touch ? 'tap' : 'click', point, gesture: click, events: observed };
    steps.push(step);
    return step;
  }

  async function swipe(index, direction) {
    assert.ok(['older', 'newer'].includes(direction));
    const page = pages[index];
    const box = await reveal(index, page.locator(streamSelector));
    const before = await reads[index](readStream);
    const sign = direction === 'older' ? -1 : 1;
    assert.ok((sign < 0 ? before.top : before.gap) > 1, `room can scroll ${direction}`);
    const x = box.x + Math.min(18, box.width / 4);
    const offset = (await events(index)).length;
    if (touch) {
      const from = box.y + box.height * (sign < 0 ? 0.22 : 0.78);
      const to = box.y + box.height * (sign < 0 ? 0.78 : 0.22);
      await dispatchTouch(index, 'touchStart', [touchPoint({ x, y: from })]);
      for (const fraction of [0.16, 0.34, 0.55, 0.77, 1]) {
        await dispatchTouch(index, 'touchMove', [touchPoint({ x, y: from + fraction * (to - from) })]);
      }
      // End a drag with the finger at rest so the sampled viewport is not
      // carried through several screens by a compositor fling.
      await delay(120);
      await dispatchTouch(index, 'touchEnd', []);
    } else {
      await page.mouse.move(x, box.y + box.height / 2);
      await page.mouse.wheel(0, sign * Math.round(box.height * 0.56));
    }
    const observed = await waitForInput(index, offset, entries => touch
      ? ['touchstart', 'touchmove', 'touchend'].every(type => entries.some(e => e.trusted && e.type === type && e.inStream))
      : entries.some(e => e.type === 'wheel' && e.trusted && e.inStream && Math.sign(e.deltaY) === sign), `${direction} message scroll`);
    let after = await reads[index](readStream);
    let stable = 0;
    const deadline = performance.now() + 8000;
    while (stable < 3 && performance.now() < deadline) {
      await delay(50);
      const next = await reads[index](readStream);
      stable = sign * (next.top - before.top) > 1 && next.top === after.top ? stable + 1 : 0;
      after = next;
    }
    assert.ok(stable >= 3, `scroll ${direction} settled away from ${before.top}: ${JSON.stringify(after)}`);
    // Chrome may emit mouse compatibility events after a tap. They remain in the
    // trace for auditing, while this list represents the input that drove scroll.
    const movement = observed.filter(e => e.trusted && (touch ? e.type === 'touchmove' : e.type === 'wheel'));
    const step = { index, kind: 'swipe', method: touch ? 'touchmove' : 'wheel', direction, before, after, movement, events: observed };
    steps.push(step);
    return step;
  }

  return { press, focus, swipe, reveal, events, collect };
}

import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { chromium } from 'playwright';
import { buildObservedTextReadController } from './transfer-text-read-state-browser.mjs';
import { meshObserverScript } from './transfer-rtc-mesh-observer.mjs';
import { exitTransferRoom, readTransferRoomCode } from './transfer-room-controls.mjs';

// Test-only event observation and a controllable RTC flush boundary. All
// product captures come from browser input, never from the public capture API.
export function observeActivity() {
  const probe = window.__activity = { events: [], hold: false, timers: new Map(), retained: null };
  for (const type of ['pointermove', 'pointercancel', 'touchstart', 'touchmove', 'touchend', 'keydown', 'wheel']) {
    document.addEventListener(type, event => probe.events.push({ type, trusted: event.isTrusted,
      pointerType: event.pointerType, inRoom: event.target instanceof Element && !!event.target.closest('#transfer-app'),
      visible: document.visibilityState }), true);
  }
  const set = window.setTimeout.bind(window), clear = window.clearTimeout.bind(window);
  let next = -1;
  window.setTimeout = (callback, delay, ...args) => {
    if (probe.hold && [100, 250].includes(delay)) { const id = next--; probe.timers.set(id, () => callback(...args)); return id; }
    return set(callback, delay, ...args);
  };
  window.clearTimeout = id => { probe.timers.delete(id); clear(id); };
  probe.flush = () => { const pending = [...probe.timers.values()]; probe.timers.clear(); pending.forEach(callback => callback()); };
}

export async function verifyTextReadActivityBrowser({ base, signed, out }) {
  const report = { checks: [], errors: [], scope: 'Actual controller with read-only owner observation, real signed Pages/DO/native RTC and system Chrome input. Explicit timer/visibility/capability faults; CDP touch is emulation, Android is a separate entry. No receipt icon claim.' };
  const controller = await buildObservedTextReadController(report);
  const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--no-proxy-server', '--proxy-bypass-list=<-loopback>'] });
  report.browser = browser.version();
  const contexts = [], pages = [];
  const check = text => { report.checks.push(text); console.log('PASS ACTIVITY: ' + text); };
  const receipt = (page, id) => page.evaluate(id => window.__receiptOwner().view.messages.find(message => message.id === id)?.textReceipt, id);
  const frames = page => page.evaluate(() => window.__mesh.frames.filter(frame => frame.type === 'text-read' && frame.direction === 'sent'));
  const id = page => page.evaluate(() => window.__receiptOwner().view.selfId);
  const read = (page, messageId, memberId) => page.waitForFunction(({ messageId, memberId }) => window.__receiptOwner().view.messages
    .find(message => message.id === messageId)?.textReceipt?.recipients.find(target => target.memberId === memberId)?.readStatus === 'read', { messageId, memberId });
  async function open({ code, touch = false, unknown = false } = {}) {
    const context = await browser.newContext({ viewport: { width: touch ? 360 : 1280, height: 800 }, hasTouch: touch, isMobile: touch,
      extraHTTPHeaders: { 'Cf-Access-Jwt-Assertion': await signed({ sub: `read-activity-${process.pid}-${pages.length}` }) } });
    contexts.push(context);
    await context.addInitScript({ content: meshObserverScript });
    await context.addInitScript(observeActivity);
    if (unknown) await context.addInitScript(() => {
      // API boundary fault: emulate an unnegotiated endpoint without changing
      // the controller. The fixed old-version matrix is tested separately.
      const NativeWS = window.WebSocket;
      window.WebSocket = class extends NativeWS {
        send(data) { const frame = JSON.parse(data); if (['join', 'resume'].includes(frame.type)) delete frame.textReadVersion; super.send(JSON.stringify(frame)); }
      };
    });
    await context.route('**/_astro/transfer.astro_astro_type_script_index_0_lang.*.js', route => route.fulfill({ contentType: 'text/javascript', body: controller }));
    const page = await context.newPage(); pages.push(page); page.setDefaultTimeout(15000);
    page.on('pageerror', error => report.errors.push(error.message));
    await page.goto(base + '/transfer/');
    await page.waitForSelector('#transfer-app[data-controller-ready=true]');
    if (code) await page.getByLabel('房间码', { exact: true }).fill(code);
    else await page.getByRole('button', { name: '创建房间', exact: true }).click();
    await page.waitForSelector('#transfer-app[data-screen=chat]');
    return page;
  }
  async function connected(group) {
    await Promise.all(group.map(page => page.waitForFunction(count => window.__mesh.pairs
      .filter(pair => pair.pc.connectionState === 'connected').length === count - 1, group.length)));
  }
  async function send(page, receivers, text) {
    const input = page.getByLabel('输入消息', { exact: true });
    await input.fill(text); await input.press('Enter');
    await page.waitForFunction(text => window.__receiptOwner().view.messages.some(message => message.text === text && message.textReceipt), text);
    const message = await page.evaluate(text => window.__receiptOwner().view.messages.find(message => message.text === text && message.textReceipt), text);
    await Promise.all(receivers.map(receiver => receiver.waitForFunction(id => window.__receiptOwner().view.messages.some(message => message.id === id), message.id)));
    return message;
  }
  async function move(page, offset = 0) {
    const box = await page.locator('[data-message-stream]').boundingBox();
    await page.mouse.move(box.x + 30 + offset, box.y + Math.min(box.height / 2, 100));
  }
  const flush = page => page.evaluate(() => window.__activity.flush());
  // Negative observations span more than the normal 100ms flush and 250ms
  // retry; this wait proves absence, and is never used to mask readiness.
  async function quiet(page, expected) {
    await page.waitForTimeout(400);
    assert.equal((await frames(page)).length, expected);
  }
  try {
    const a = await open(), code = await readTransferRoomCode(a), b = await open({ code });
    await connected([a, b]); const bid = await id(b);
    const first = await send(a, [b], 'before mouse: ' + 'offscreen history\n'.repeat(70));
    const second = await send(a, [b], 'before mouse boundary');
    await a.waitForFunction(id => window.__receiptOwner().view.messages.find(message => message.id === id).textReceipt.recipients.every(target => target.status === 'confirmed'), second.id);
    assert.equal((await receipt(a, first.id)).recipients[0].readStatus, 'unread');
    await quiet(b, 0);
    check('static receipt/ACK does not imply activity or read, including offscreen history');

    await b.getByLabel('输入消息', { exact: true }).focus();
    await b.keyboard.press('ArrowLeft'); await b.keyboard.press('Tab');
    await b.mouse.wheel(0, -120);
    await b.evaluate(() => {
      const root = document.querySelector('#transfer-app');
      root.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerType: 'mouse' }));
      root.dispatchEvent(new TouchEvent('touchmove', { bubbles: true }));
      root.querySelector('[data-message-stream]').dispatchEvent(new Event('scroll'));
    });
    await quiet(b, 0);
    check('focus, keyboard, wheel, scroll and synthetic mouse/touch events do not read');

    await b.evaluate(() => { window.__activity.hold = true; });
    await move(b);
    assert.equal(await b.evaluate(() => window.__activity.timers.size), 1, 'real mouse captures synchronously');
    const after = await send(a, [b], 'arrives after mouse before flush');
    await flush(b); await read(a, second.id, bid);
    assert.equal((await receipt(a, first.id)).recipients[0].readStatus, 'read');
    assert.equal((await receipt(a, after.id)).recipients[0].readStatus, 'unread');
    assert.equal((await receipt(a, second.id)).recipients[0].status, 'confirmed');
    check('mouse captures earlier offscreen messages synchronously; pre-flush arrival stays unread and ACK is preserved');
    await move(b, 10); await flush(b); await read(a, after.id, bid);

    await b.evaluate(async () => {
      await document.fonts.ready;
      await Promise.all(document.querySelector('[data-message-stream]').getAnimations({ subtree: true }).map(animation => animation.finished));
    });
    const beforeWheel = await b.locator('[data-message-stream]').evaluate(stream => stream.scrollTop);
    await b.mouse.wheel(0, -400);
    await b.waitForFunction(top => document.querySelector('[data-message-stream]').scrollTop === Math.max(0, top - 400)
      && !document.querySelector('[data-action=latest]').hidden, beforeWheel);
    await b.getByLabel('输入消息', { exact: true }).focus();
    await b.evaluate(() => {
      const stream = document.querySelector('[data-message-stream]');
      const range = document.createRange(); range.selectNodeContents(stream.querySelector('.transfer-message-text'));
      getSelection().removeAllRanges(); getSelection().addRange(range);
      window.__activity.retained = { rows: [...stream.children], stream, focus: document.activeElement, selection: getSelection().toString(), top: stream.scrollTop };
    });
    const frameCount = (await frames(b)).length;
    await b.mouse.move(500, 400, { steps: 80 });
    assert.equal(await b.evaluate(() => window.__activity.timers.size), 0);
    await quiet(b, frameCount);
    const retained = await b.evaluate(() => {
      const saved = window.__activity.retained;
      return { rows: saved.rows.length === saved.stream.children.length && saved.rows.every((row, i) => row === saved.stream.children[i]),
        focus: saved.focus === document.activeElement, selection: saved.selection === getSelection().toString(), scroll: { before: saved.top, after: saved.stream.scrollTop } };
    });
    report.retained = retained;
    assert.equal(retained.rows && retained.focus && retained.selection && retained.scroll.before === retained.scroll.after, true, JSON.stringify(retained));
    check('80 unchanged mouse moves produce no new flush/frame and retain message DOM, selection, focus and scroll');

    const header = await send(a, [b], 'activity over the Transfer page navigation');
    const navigation = await b.locator('.nav').boundingBox();
    await b.mouse.move(navigation.x + navigation.width / 2, navigation.y + navigation.height / 2);
    assert.equal(await b.evaluate(() => window.__activity.events.at(-1).inRoom), false);
    assert.equal(await b.evaluate(() => window.__activity.timers.size), 1, 'activity anywhere on the mounted Transfer page counts');
    await flush(b); await read(a, header.id, bid);
    check('mouse movement on the page navigation outside the app subtree still counts as Transfer page activity');

    const c = await open({ code }); await connected([a, b, c]); const cid = await id(c);
    const shared = await send(a, [b, c], 'partial read');
    const fromC = await send(c, [a, b], 'another sender');
    await move(b, 20); assert.equal(await b.evaluate(() => window.__activity.timers.size), 2);
    await flush(b); await read(a, shared.id, bid); await read(c, fromC.id, bid);
    assert.equal((await receipt(a, shared.id)).recipients.find(target => target.memberId === cid).readStatus, 'unread');
    check('one mouse activity covers every connected sender, preserving the inactive recipient as unread');

    const hidden = await send(a, [b, c], 'hidden visibility boundary');
    await b.evaluate(() => Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' }));
    await move(b, 25); assert.equal(await b.evaluate(() => window.__activity.timers.size), 0);
    await b.evaluate(() => { delete document.visibilityState; document.dispatchEvent(new Event('visibilitychange')); });
    assert.equal((await receipt(a, hidden.id)).recipients.find(target => target.memberId === bid).readStatus, 'unread');
    await move(b, 30); await flush(b); await read(a, hidden.id, bid);
    check('hidden-page guard rejects trusted mouse input; visibility return alone does not capture (explicit visibility fault)');

    const left = await send(a, [b, c], 'pending before exit');
    await move(b, 35);
    assert.equal(await b.evaluate(() => window.__activity.timers.size), 1);
    await exitTransferRoom(b); await b.waitForSelector('#transfer-app[data-screen=lobby]');
    assert.equal(await b.evaluate(() => window.__activity.timers.size), 0);
    await move(a); // Sender activity must not change the old target's read.
    await b.mouse.move(450, 350); await flush(b);
    assert.equal((await receipt(a, left.id)).recipients.find(target => target.memberId === bid).readStatus, 'unread');
    await b.getByLabel('房间码', { exact: true }).fill(code); await connected([a, b, c]);
    const rejoinedId = await id(b); assert.notEqual(rejoinedId, bid);
    const rejoined = await send(a, [b, c], 'new membership boundary');
    await move(b, 40); await flush(b); await read(a, rejoined.id, rejoinedId);
    assert.equal((await receipt(a, left.id)).recipients.find(target => target.memberId === bid).readStatus, 'unread');
    check('exit cancels pending activity, lobby cannot capture, rejoin uses fresh membership and leaves history unread');

    const navigate = await send(a, [b, c], 'pending before soft navigation');
    await move(b, 45); assert.equal(await b.evaluate(() => window.__activity.timers.size), 1);
    b.once('dialog', dialog => dialog.accept());
    // Astro's own navigation exercises production cleanup without calling the
    // controller's disposer or a test-only substitute.
    await b.locator('.nav a[href="/"]').first().click();
    await b.waitForURL(base + '/');
    assert.equal(await b.evaluate(() => window.__activity.timers.size), 0);
    await b.mouse.move(350, 400); await flush(b);
    assert.equal((await receipt(a, navigate.id)).recipients.find(target => target.memberId === rejoinedId).readStatus, 'unread');
    check('Astro navigation cancels held flush and removes the old page activity lifecycle');

    const mobile = await open({ code, touch: true }); await connected([a, c, mobile]); const mid = await id(mobile);
    const tapMessage = await send(a, [c, mobile], 'tap alone is not a swipe');
    const stream = await mobile.locator('[data-message-stream]').boundingBox();
    await mobile.touchscreen.tap(stream.x + 40, stream.y + 80);
    await quiet(mobile, 0);
    assert.equal((await receipt(a, tapMessage.id)).recipients.find(target => target.memberId === mid).readStatus, 'unread');
    check('emulated trusted touch tap and compatibility mouse events do not imply a swipe');
    for (let n = 0; n < 6; n++) await send(a, [c, mobile], `touch history ${n}\n` + 'scroll line\n'.repeat(8));
    const touch = await mobile.context().newCDPSession(mobile);
    await mobile.evaluate(() => { window.__activity.hold = true; });
    const x = stream.x + stream.width / 2, y = stream.y + stream.height / 2;
    await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
    await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y + 50 }] });
    await mobile.waitForFunction(() => window.__activity.events.some(event => event.type === 'touchmove' && event.trusted)
      && window.__activity.timers.size === 1);
    const duringSwipe = await send(a, [c, mobile], 'arrived while pointer cancelled');
    await flush(mobile); await read(a, tapMessage.id, mid);
    assert.equal((await receipt(a, duringSwipe.id)).recipients.find(target => target.memberId === mid).readStatus, 'unread');
    await mobile.waitForFunction(() => window.__activity.events.some(event => event.type === 'pointercancel' && event.trusted));
    const movesBefore = await mobile.evaluate(() => window.__activity.events.filter(event => event.type === 'touchmove' && event.trusted).length);
    await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y + 100 }] });
    await mobile.waitForFunction(count => window.__activity.events.filter(event => event.type === 'touchmove' && event.trusted).length > count
      && window.__activity.timers.size === 1, movesBefore);
    await flush(mobile); await read(a, duringSwipe.id, mid);
    await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    const postSwipe = await send(a, [c, mobile], 'new arrival after touch end');
    await quiet(mobile, (await frames(mobile)).length);
    assert.equal((await receipt(a, postSwipe.id)).recipients.find(target => target.memberId === mid).readStatus, 'unread');
    assert.equal(await mobile.evaluate(() => window.__activity.timers.size), 0);
    check('emulated swipe captures before each move, including after native pointercancel; inertia and later arrivals stay unread');
    await touch.detach();

    const old = await open({ code, unknown: true }); await connected([a, c, mobile, old]);
    const oldId = await id(old);
    const unknownMessage = await send(a, [c, mobile, old], 'unnegotiated capability');
    await move(old); await quiet(old, 0);
    assert.equal((await receipt(a, unknownMessage.id)).recipients.find(target => target.memberId === oldId).readStatus, 'unknown');
    check('unnegotiated endpoint ignores activity without sending unknown read frames');

    report.events = await Promise.all(pages.map(page => page.evaluate(() => window.__activity.events)));
    for (const page of [a, mobile]) await page.screenshot({ path: path.join(out, page === a ? 'activity-desktop.png' : 'activity-touch-emulated.png') });
    assert.deepEqual(report.errors, []); report.passed = true;
    return report;
  } catch (error) {
    report.passed = false; report.failure = { message: error.message, stack: error.stack };
    report.observations = await Promise.all(pages.map(page => page.evaluate(() => ({ events: window.__activity?.events,
      heldTimers: window.__activity?.timers.size, view: window.__receiptOwner?.().view, frames: window.__mesh?.frames })).catch(() => null)));
    throw error;
  } finally {
    await Promise.all(contexts.map(context => context.close())); await browser.close(); report.browserClosed = true;
    await writeFile(path.join(out, 'text-read-activity.json'), JSON.stringify(report, null, 2) + '\n');
  }
}

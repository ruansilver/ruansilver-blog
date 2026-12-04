import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { startAndroidVerificationProcess as start } from './android-verification-process.mjs';

const out = resolve(process.argv[2] || 'output/text-read-android-' + Date.now());
await mkdir(out, { recursive: true });
const stateRoot = await mkdtemp(join(tmpdir(), 'transfer-read-android-'));
const readyPath = join(out, 'room-ready.json');
const report = { startedAt: new Date().toISOString(), checks: [], cleanup: {},
  scope: 'Current built product on Android Chrome/physical V1824A. Native ADB input types/sends text, taps receipt/details/outside and swipes; authenticated local Pages/DO and real RTC. Desktop mouse causes read updates. Portrait/landscape geometry and room exit are observed. No CDP touch simulation or explicit capture.' };
const exec = promisify(execFile), serial = process.env.ANDROID_SERIAL || '3a8ed65';
const adb = async (...args) => (await exec('adb', ['-s', serial, ...args], { timeout: 20000 })).stdout.trim();
const backend = start(['scripts/verify/verify-transfer-rooms.mjs', '--android-room'], {
  readyPrefix: 'TRANSFER_ANDROID_ROOM ', replyPrefix: 'TRANSFER_ANDROID_PEER ',
  onRun: run => { report.backendRun = run; }, env: { ...process.env, TRANSFER_VERIFY_STATE_ROOT: stateRoot },
});
const peer = (op, options) => backend.request({ op, ...options });
let driver, stage = 'launch';
const command = (op, options) => driver.request({ op, ...options });
const evaluate = expression => command('eval', { expression });
const call = (fn, ...args) => evaluate('(' + fn + ')(...' + JSON.stringify(args) + ')');
const wait = condition => call(async condition => {
  const end = performance.now() + 15000;
  do { if (eval(condition)) return true; await new Promise(resolve => setTimeout(resolve, 80)); } while (performance.now() < end);
  throw Error('Timed out: ' + condition);
}, condition);
const frames = () => call(() => window.__mesh.frames.filter(frame => frame.type === 'text-read' && frame.direction === 'sent'));
const lastText = () => call(() => window.__mesh.frames.filter(frame => frame.type === 'text' && frame.direction === 'received').at(-1)?.sequence);
const send = async text => {
  const previous = await lastText(); await peer('send', { text });
  await wait('window.__mesh.frames.filter(f => f.type === "text" && f.direction === "received").at(-1)?.sequence > ' + (previous ?? 0));
  return lastText();
};
const point = () => call(() => {
  const rect = document.querySelector('[data-message-stream]').getBoundingClientRect();
  return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
});
const swipe = async () => { const { x, y } = await point(); return command('nativeSwipeCss', { x1: x, y1: y - 50, x2: x, y2: y + 80, durationMs: 500 }); };
const nativeTap = async selector => {
  const { x, y } = await call(async selector => {
    const element = document.querySelector(selector);
    let previous, stableAt = performance.now();
    const deadline = performance.now() + 10000;
    while (performance.now() < deadline) {
      await new Promise(resolve => requestAnimationFrame(resolve));
      const rect = element.getBoundingClientRect();
      const current = [rect.x, rect.y, rect.width, rect.height, visualViewport.height, visualViewport.offsetTop];
      if (!previous || current.some((value, index) => Math.abs(value - previous[index]) > 0.25)) stableAt = performance.now();
      previous = current;
      if (performance.now() - stableAt >= 150) break;
    }
    if (performance.now() >= deadline) throw Error('Native target did not settle: ' + selector);
    const rect = element.getBoundingClientRect();
    const x = rect.x + rect.width / 2, y = rect.y + rect.height / 2;
    if (!element.contains(document.elementFromPoint(x, y))) throw Error('Native tap target is outside the viewport or covered: ' + selector);
    return { x, y };
  }, selector);
  return command('nativeTapCss', { x, y });
};
async function receivedRead(sequence) {
  const end = Date.now() + 15000;
  while (Date.now() < end) {
    const state = await peer('status');
    if (state.textReadFrames.some(frame => frame.direction === 'received' && frame.sequence === sequence)) return state;
    await delay(100);
  }
  throw Error('Desktop did not receive read sequence ' + sequence);
}
const check = text => { report.checks.push(text); console.log('PASS ANDROID READ: ' + text); };
try {
  report.device = { serial, model: await adb('shell', 'getprop', 'ro.product.model'), android: await adb('shell', 'getprop', 'ro.build.version.release'),
    chrome: (await adb('shell', 'dumpsys', 'package', 'com.android.chrome')).match(/versionName=(\S+)/)?.[1] };
  const ready = await backend.ready(180000);
  await writeFile(readyPath, JSON.stringify(ready), { mode: 0o600 });
  driver = start(['scripts/verify/verify-transfer-rooms-android.mjs', out, readyPath]);
  await driver.ready(120000);
  stage = 'join';
  await nativeTap('[data-action=join-shared]');
  await wait('document.querySelector("#transfer-app").dataset.connection === "connected" && __mesh.pairs.length === 1 && __mesh.validChannels(__mesh.pairs[0].channels)');
  await call(() => {
    window.__readActivity = [];
    for (const type of ['touchstart', 'touchmove', 'touchend', 'pointermove', 'pointercancel']) document.addEventListener(type,
      event => window.__readActivity.push({ type, trusted: event.isTrusted, pointerType: event.pointerType, visible: document.visibilityState }), true);
  });
  stage = 'stationary-and-tap';
  for (let n = 0; n < 8; n++) await send(`Android unread ${n}\n` + 'A received message waits for movement.\n'.repeat(6));
  const firstBoundary = await lastText(); await delay(400);
  assert.equal((await frames()).length, 0);
  await nativeTap('[data-room-code-value]'); await delay(400);
  assert.equal((await frames()).length, 0);
  check('Android native receipt/ACK and screen tap keep all messages unread');
  stage = 'first-swipe';
  report.firstSwipe = await swipe();
  await wait('__mesh.frames.some(f => f.type === "text-read" && f.direction === "sent" && f.sequence === ' + firstBoundary + ')');
  report.firstRead = (await receivedRead(firstBoundary)).textReadFrames;
  const events = await call(() => window.__readActivity);
  assert.ok(events.some(event => event.type === 'touchmove' && event.trusted));
  assert.ok(events.some(event => event.type === 'pointercancel' && event.trusted));
  check('ADB native swipe emits trusted touchmove/pointercancel and desktop receives the exact read boundary');
  stage = 'next-arrival';
  const later = await send('Arrived after the first native swipe');
  const frameCount = (await frames()).length; await delay(500);
  assert.equal((await frames()).length, frameCount);
  assert.ok(!(await frames()).some(frame => frame.sequence >= later));
  await call(() => {
    const root = document.querySelector('#transfer-app');
    root.dispatchEvent(new TouchEvent('touchmove', { bubbles: true }));
    root.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerType: 'mouse' }));
  });
  await delay(400); assert.equal((await frames()).length, frameCount);
  check('later arrival, scrolling inertia and synthetic DOM events cannot inherit the earlier native swipe');
  stage = 'next-swipe'; await swipe(); await receivedRead(later);
  const countAfterSecond = (await frames()).length;
  await swipe(); await delay(400); assert.equal((await frames()).length, countAfterSecond);
  check('next native swipe reads the new message; repeated swipe without new arrivals sends no duplicate');
  await command('snapshot', { name: 'native-android-read-activity' });
  stage = 'phone-send';
  await nativeTap('textarea');
  await adb('shell', 'input', 'text', 'Android_receipt_native_send');
  await wait('document.querySelector("textarea").value === "Android_receipt_native_send"');
  // The shared CSS-to-screen mapper assumes the IME is hidden. Native Back
  // retains the draft and restores that coordinate space before sending.
  if ((await adb('shell', 'dumpsys', 'input_method')).includes('mInputShown=true')) await command('back');
  await wait('visualViewport.height > 500');
  await nativeTap('[data-action=send]');
  await wait('document.querySelector(".is-own [data-receipt-ack=confirmed]")');
  if ((await adb('shell', 'dumpsys', 'input_method')).includes('mInputShown=true')) await command('back');
  await wait('visualViewport.height > 500');
  if (await call(() => !document.querySelector('[data-action=latest]').hidden)) await nativeTap('[data-action=latest]');
  await wait('(() => { const s = document.querySelector("[data-message-stream]"); return s.scrollHeight - s.scrollTop - s.clientHeight < 2; })()');
  // "Latest" restores composer focus and can reopen the native keyboard.
  if ((await adb('shell', 'dumpsys', 'input_method')).includes('mInputShown=true')) await command('back');
  await wait('visualViewport.height > 500');
  const receipt = '.is-own [data-receipt-trigger]';
  await call(() => {
    window.__receiptEvents = [];
    for (const type of ['focusin', 'focusout', 'click', 'pointerdown']) document.addEventListener(type, event => window.__receiptEvents.push({
      type, trusted: event.isTrusted, pointerType: event.pointerType, x: event.clientX, y: event.clientY, target: event.target.getAttribute?.('class') ?? null,
      receiptTrigger: Boolean(event.target.closest?.('[data-receipt-trigger]')),
      related: event.relatedTarget?.getAttribute?.('class') ?? null, expanded: document.querySelector('.is-own [data-receipt-trigger]')?.getAttribute('aria-expanded'),
    }), true);
  });
  assert.equal(await call(() => document.querySelector('.is-own [data-receipt-read]').dataset.receiptRead), 'unread');
  stage = 'receipt-native-toggle';
  await nativeTap(receipt);
  await wait('document.querySelector(".is-own [data-receipt-details]").matches(":popover-open")');
  await nativeTap('.is-own .transfer-receipt-name');
  assert.equal(await call(() => document.querySelector('.is-own').dataset.messageActionsOpen ?? null), null);
  await nativeTap(receipt);
  await wait('document.querySelector(".is-own [data-receipt-trigger]").getAttribute("aria-expanded") === "false"');
  check('phone sends native text; native open → tap member details → tap icon closes without opening message actions');
  stage = 'receipt-native-update';
  await nativeTap(receipt);
  await wait('document.querySelector(".is-own [data-receipt-details]").matches(":popover-open")');
  await call(() => { window.__receiptNodes = { row: document.querySelector('.is-own'), button: document.querySelector('.is-own [data-receipt-trigger]'), panel: document.querySelector('.is-own [data-receipt-details]'), member: document.querySelector('.is-own [data-receipt-target]'), top: document.querySelector('[data-message-stream]').scrollTop }; });
  report.desktopRead = await peer('read-text');
  await wait('document.querySelector(".is-own [data-receipt-read]").dataset.receiptRead === "read"');
  report.retainedReceipt = await call(() => {
    const n = window.__receiptNodes;
    return { row: n.row.isConnected, button: n.button.isConnected, panel: n.panel.matches(':popover-open'), member: n.member.isConnected,
      sameScroll: n.top === document.querySelector('[data-message-stream]').scrollTop, icon: n.button.querySelector('svg').dataset.receiptIcon };
  });
  assert.ok(report.retainedReceipt.row && report.retainedReceipt.button && report.retainedReceipt.panel && report.retainedReceipt.member && report.retainedReceipt.sameScroll);
  assert.equal(report.retainedReceipt.icon, 'read');
  await command('snapshot', { name: 'native-android-receipt-read' });
  check('desktop movement updates the open phone receipt to double-check; message/member DOM and scroll remain stable');
  stage = 'receipt-late-arrival';
  const afterPanel = await send('New incoming text while Android receipt is open');
  const beforeTapCount = (await frames()).length;
  await nativeTap('.is-own .transfer-receipt-name');
  await nativeTap('[data-room-code-value]');
  await wait('!document.querySelector("[data-receipt-details]:popover-open")');
  await delay(500);
  assert.equal((await frames()).length, beforeTapCount);
  assert.ok(!(await frames()).some(frame => frame.sequence >= afterPanel));
  check('native panel/outside taps dismiss details but cannot read a later incoming message through compatibility mouse events');
  await swipe(); await receivedRead(afterPanel);
  stage = 'receipt-rotation';
  await call(() => document.querySelector('.is-own [data-receipt-trigger]').scrollIntoView({ block: 'center', behavior: 'instant' }));
  await nativeTap(receipt);
  await wait('document.querySelector(".is-own [data-receipt-details]").matches(":popover-open")');
  report.rotation = await command('rotate', { value: 1 });
  await wait('innerWidth > innerHeight');
  report.rotationDismissed = await call(() => !document.querySelector('.is-own [data-receipt-details]').matches(':popover-open'));
  // Resizing may move the source out of the stream, which must dismiss it.
  // Bring that source into view and reopen with a physical landscape tap.
  if (report.rotationDismissed) {
    await call(() => document.querySelector('.is-own [data-receipt-trigger]').scrollIntoView({ block: 'center', behavior: 'instant' }));
    await nativeTap(receipt);
    await wait('document.querySelector(".is-own [data-receipt-details]").matches(":popover-open")');
  }
  report.landscapeReceipt = await call(() => {
    const panel = document.querySelector('.is-own [data-receipt-details]'), rect = panel.getBoundingClientRect(), v = visualViewport;
    return { open: panel.matches(':popover-open'), x: rect.x, y: rect.y, right: rect.right, bottom: rect.bottom,
      viewport: { width: v.width, height: v.height, top: v.offsetTop, left: v.offsetLeft },
      fits: rect.left >= v.offsetLeft && rect.top >= v.offsetTop && rect.right <= v.offsetLeft + v.width && rect.bottom <= v.offsetTop + v.height };
  });
  assert.ok(report.landscapeReceipt.open && report.landscapeReceipt.fits, JSON.stringify(report.landscapeReceipt));
  await command('snapshot', { name: 'native-android-receipt-landscape' });
  await command('rotate', { value: 0 });
  await wait('innerWidth < innerHeight');
  check('physical landscape receipt fits the visual viewport; an offscreen source dismisses and can be reopened with a native tap');
  stage = 'receipt-exit';
  assert.equal(await call(() => document.querySelectorAll('.transfer-chat-bar [data-action=more]').length), 0);
  await nativeTap('.transfer-chat-bar [data-action=exit]');
  await wait('document.querySelector("#transfer-app").dataset.screen === "lobby" && __mesh.pairs.every(p => p.pc.connectionState === "closed")');
  assert.equal(await call(() => document.querySelectorAll('.transfer-exit-dialog, [data-confirm-exit], [data-receipt-details]:popover-open').length), 0);
  report.receiptEvents = await call(() => window.__receiptEvents);
  assert.ok(report.receiptEvents.some(event => event.type === 'click' && event.trusted && event.receiptTrigger));
  assert.equal(await call(() => document.querySelectorAll('[data-receipt-details]').length), 0);
  check('native room exit dismisses details and closes every owned RTC connection before driver cleanup');
  report.events = await call(() => window.__readActivity);
  report.finalFrames = await frames();
  report.desktop = await peer('status');
  assert.deepEqual(report.desktop.errors, []); assert.deepEqual(report.desktop.pageErrors, []);
  report.passed = true;
} catch (error) {
  report.passed = false; report.failure = { stage, message: error.message, stack: error.stack }; console.error(stage, error);
  if (driver) try { report.failureEvents = await call(() => ({ activity: window.__readActivity, receipt: window.__receiptEvents })); await command('snapshot', { name: 'failure' }); } catch {}
} finally {
  if (driver) try { report.cleanup.driver = await driver.finish({ op: 'finish', passed: report.passed, review: 'Native activity and receipt interaction verification' }, 60000); }
  catch (error) { report.cleanup.driverError = error.message; }
  try { report.cleanup.backend = await backend.finish({ op: 'finish' }, 60000); } catch (error) { report.cleanup.backendError = error.message; }
  if (report.cleanup.backend?.code === 0) { await rm(stateRoot, { recursive: true, force: true }); report.cleanup.stateRootRemoved = true; }
  await rm(readyPath, { force: true }); report.cleanup.readyFileRemoved = true;
  if (report.cleanup.backend?.code !== 0 || report.cleanup.driver?.code !== 0) report.passed = false;
  report.finishedAt = new Date().toISOString();
  await writeFile(join(out, 'backend.log'), backend.log);
  if (driver) await writeFile(join(out, 'driver.log'), driver.log);
  await writeFile(join(out, 'activity.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify({ passed: report.passed, checks: report.checks.length, out, failure: report.failure }));
  process.exitCode = report.passed ? 0 : 1;
}

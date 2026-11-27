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
  scope: 'Current built product on Android Chrome/physical V1824A. Swipes/taps via ADB native screen input, authenticated local Pages/DO and real RTC; read frames observed at both endpoints. No CDP touch simulation, explicit capture or receipt icon claim.' };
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
  const { x, y } = await call(selector => { const rect = document.querySelector(selector).getBoundingClientRect(); return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }; }, selector);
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
  report.events = await call(() => window.__readActivity);
  report.finalFrames = await frames();
  report.desktop = await peer('status');
  assert.deepEqual(report.desktop.errors, []); assert.deepEqual(report.desktop.pageErrors, []);
  report.passed = true;
} catch (error) {
  report.passed = false; report.failure = { stage, message: error.message, stack: error.stack }; console.error(stage, error);
  if (driver) try { report.failureEvents = await call(() => window.__readActivity); await command('snapshot', { name: 'failure' }); } catch {}
} finally {
  if (driver) try { report.cleanup.driver = await driver.finish({ op: 'finish', passed: report.passed, review: 'S023 native activity boundary verification' }, 60000); }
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

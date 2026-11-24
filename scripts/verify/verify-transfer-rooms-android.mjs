import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket from 'ws';
import { meshObserverScript } from './transfer-rtc-mesh-observer.mjs';

const exec = promisify(execFile);
const serial = process.env.ANDROID_SERIAL || '3a8ed65';
const out = resolve(process.argv[2] || ('output/s089/device-' + Date.now()));
const readyPath = resolve(process.argv[3] || 'output/s089/android-room.json');
await mkdir(out, { recursive: true });
const ready = JSON.parse(await readFile(readyPath, 'utf8'));
const fixture = JSON.parse(await readFile(resolve(ready.fixturePath), 'utf8'));
assert.ok(fixture.headers && fixture.headers['Cf-Access-Jwt-Assertion']);
assert.ok(Number(fixture.expiresAtMs) > Date.now());
const report = { startedAt: new Date().toISOString(), serial, out, roomCode: ready.roomCode, androidUrl: ready.androidUrl, base: ready.base, boundary: 'Real local Pages/DO/RTC room with one Android Chrome target and one desktop peer; fixture token is never written.', controls: { evaluateUserGesture: false, nativeIme: 'ADB physical key/touch events; no fill, insertText, type_keys or synthetic composition' }, before: {}, cleanup: {}, observations: [], commands: [], events: [], sockets: [], rtc: [] };
let socket, forward, reversePort, target, keepAwake, sequence = 0;
const pending = new Map();
const adb = async (...args) => (await exec('adb', ['-s', serial, ...args], { timeout: 25000, maxBuffer: 8 * 1024 * 1024 })).stdout.trim();
const save = () => writeFile(join(out, 'report.json'), JSON.stringify(report, null, 2));
const until = async (fn, timeout = 30000) => { const end = Date.now() + timeout; do { try { const value = await fn(); if (value) return value; } catch {} await delay(150); } while (Date.now() < end); throw new Error('Condition timeout'); };
function send(method, params = {}) { return new Promise((resolve, reject) => { const id = ++sequence; const timer = setTimeout(() => { pending.delete(id); reject(new Error('CDP timeout ' + method)); }, 25000); pending.set(id, { resolve, reject, timer }); socket.send(JSON.stringify({ id, method, params })); }); }
async function evaluate(expression) { const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: false }); assert.equal(result.exceptionDetails, undefined, JSON.stringify(result.exceptionDetails)); return result.result.value; }
const rect = (e) => { if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height, bottom: r.bottom, right: r.right }; };
function traceSource() {
  window.__s089 = { events: [], sockets: [], rtc: [] };
  const record = (event) => {
    const target = event.target;
    if (!(target instanceof Element) || !target.closest('#transfer-app')) return;
    const entry = { type: event.type, atMs: performance.now(), trusted: event.isTrusted, id: target.id, action: target.dataset.action, key: event.key, keyCode: event.keyCode, isComposing: event.isComposing, inputType: event.inputType };
    const digest = (name, value) => {
      if (typeof value !== 'string') return;
      const bytes = new TextEncoder().encode(value);
      entry[name + 'Bytes'] = bytes.byteLength;
      void crypto.subtle.digest('SHA-256', bytes).then((hash) => {
        entry[name + 'Sha256'] = [...new Uint8Array(hash)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
      });
    };
    if ('value' in target) digest('value', target.value);
    digest('data', event.data);
    window.__s089.events.push(entry);
  };
  for (const type of ['pointerdown','click','focusin','beforeinput','input','change','compositionstart','compositionupdate','compositionend','keydown','keyup','cancel','close']) document.addEventListener(type, record, true);
  window.__s089.navigation = [];
  for (const type of ['astro:before-preparation', 'astro:before-swap', 'astro:page-load']) document.addEventListener(type, () => window.__s089.navigation.push({ type, atMs: performance.now() }));
  window.addEventListener('popstate', (event) => window.__s089.navigation.push({ type: event.type, trusted: event.isTrusted, panel: event.state?.__rsTransferPanel?.panel, atMs: performance.now() }), true);
  const OriginalWebSocket = window.WebSocket;
  window.WebSocket = class TracedWebSocket extends OriginalWebSocket { constructor(url, protocols) { super(url, protocols); const item = { url: String(url), atMs: performance.now(), state: 'created' }; window.__s089.sockets.push(item); this.addEventListener('open', () => { item.state = 'open'; }); this.addEventListener('close', () => { item.state = 'closed'; }); this.addEventListener('error', () => { item.state = 'error'; }); this.addEventListener('message', (event) => { let data; try { data = JSON.parse(event.data); } catch { data = {}; } window.__s089.sockets.push({ direction: 'in', url: String(url), atMs: performance.now(), type: data && data.type, ok: data && data.ok, error: data && data.error }); }); const originalSend = this.send.bind(this); this.send = (data) => { let parsed; try { parsed = JSON.parse(data); } catch { parsed = {}; } window.__s089.sockets.push({ direction: 'out', url: String(url), atMs: performance.now(), type: parsed && parsed.type, ok: parsed && parsed.ok, error: parsed && parsed.error }); return originalSend(data); }; } };
  const OriginalRtc = window.RTCPeerConnection;
  if (OriginalRtc) window.RTCPeerConnection = class TracedPeerConnection extends OriginalRtc { constructor(...args) { super(...args); const item = { atMs: performance.now(), state: 'new', ice: this.iceConnectionState }; window.__s089.rtc.push(item); for (const name of ['connectionstatechange','iceconnectionstatechange','signalingstatechange']) this.addEventListener(name, () => { item.state = this.connectionState; item.ice = this.iceConnectionState; item.signaling = this.signalingState; }); this.addEventListener('datachannel', (event) => window.__s089.rtc.push({ atMs: performance.now(), event: 'datachannel', label: event.channel && event.channel.label })); } };
}
async function measure() {
  const rect = (element) => { if (!element) return null; const r = element.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height, bottom: r.bottom, right: r.right }; };
  const input = document.querySelector('textarea[aria-label="输入消息"]'); const stream = document.querySelector('[data-message-stream]'); const sendButton = document.querySelector('[data-action="send"]'); const chat = document.querySelector('.transfer-chat'); const composer = document.querySelector('.transfer-composer'); const nav = document.querySelector('.nav');
  const probe = document.createElement('div'); probe.style.cssText = 'position:fixed;visibility:hidden;padding:env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left)'; document.body.append(probe); const ps = getComputedStyle(probe); const insets = [ps.paddingTop, ps.paddingRight, ps.paddingBottom, ps.paddingLeft]; probe.remove();
  const streamScroll = stream && { top: stream.scrollTop, height: stream.scrollHeight, viewport: stream.clientHeight };
  const draft = input && input.value;
  const draftBytes = draft === undefined ? undefined : new TextEncoder().encode(draft).byteLength;
  const draftSha256 = draft === undefined ? undefined : [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(draft)))].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  return { url: location.href, screen: document.querySelector('#transfer-app') && document.querySelector('#transfer-app').dataset.screen, connection: document.querySelector('#transfer-app') && document.querySelector('#transfer-app').dataset.connection, orientation: screen.orientation.type, innerWidth, innerHeight, scrollY, visualViewport: { width: visualViewport.width, height: visualViewport.height, scale: visualViewport.scale, offsetTop: visualViewport.offsetTop, offsetLeft: visualViewport.offsetLeft }, insets, focused: document.activeElement && document.activeElement.tagName === 'TEXTAREA', draftBytes, draftSha256, input: input && { rows: input.rows, height: getComputedStyle(input).height, fontSize: getComputedStyle(input).fontSize, rect: rect(input) }, sendDisabled: sendButton && sendButton.disabled, messageCount: document.querySelectorAll('[data-message-id]').length, streamScroll, rects: { chat: rect(chat), composer: rect(composer), nav: rect(nav), stream: rect(stream), input: rect(input), send: rect(sendButton) }, events: window.__s089 && window.__s089.events.slice(-100), sockets: window.__s089 && window.__s089.sockets.slice(-100), rtc: window.__s089 && window.__s089.rtc.slice(-50) };
}
async function snapshot(name) { await evaluate('document.fonts.ready.then(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))))'); const data = await evaluate('(' + measure.toString() + ')()'); const png = await exec('adb', ['-s', serial, 'exec-out', 'screencap', '-p'], { encoding: 'buffer', timeout: 25000, maxBuffer: 12 * 1024 * 1024 }); await writeFile(join(out, name + '.png'), png.stdout); const ime = await adb('shell', 'dumpsys', 'input_method'); const observation = { name, at: new Date().toISOString(), screenshot: name + '.png', data, ime: ime.split('\n').filter((line) => /mCurMethodId=|mInputShown=|mIsInputViewShown=|mShowRequested=|mImeWindowVis=/.test(line)) }; report.observations.push(observation); await save(); return observation; }
async function touch(selector) {
  const point = await evaluate('(async()=>{const e=document.querySelector(' + JSON.stringify(selector) + ');if(!e)return null;const dialog=e.closest("dialog[open]");if(dialog)await Promise.all(dialog.getAnimations().map(animation=>animation.finished.catch(()=>{})));if(!dialog)e.scrollIntoView({block:"nearest",inline:"nearest",behavior:"instant"});const vv=visualViewport,min=vv?.offsetTop??0,max=min+(vv?.height??innerHeight);let r=e.getBoundingClientRect();const scrollers=[];for(let a=e.parentElement;a;a=a.parentElement){if(a.scrollHeight>a.clientHeight+1&&getComputedStyle(a).overflowY!="visible")scrollers.push(a)}if(dialog&&!scrollers.includes(dialog)&&dialog.scrollHeight>dialog.clientHeight+1)scrollers.unshift(dialog);for(const a of scrollers){r=e.getBoundingClientRect();if(r.top<min+8)a.scrollTop+=r.top-(min+8);else if(r.bottom>max-8)a.scrollTop+=r.bottom-(max-8);r=e.getBoundingClientRect();if(r.top>=min+4&&r.bottom<=max-4)break}r=e.getBoundingClientRect();const x=Math.max(r.left+2,Math.min(r.right-2,(r.left+r.right)/2)),y=Math.max(min+2,Math.min(max-2,(r.top+r.bottom)/2)),hit=document.elementFromPoint(x,y);return{x,y,visible:e.checkVisibility(),disabled:!!e.disabled,hit:!!hit&&(hit===e||e.contains(hit)),hitName:hit?.tagName,viewport:{top:min,bottom:max},rect:{top:r.top,bottom:r.bottom},target:e.tagName,scrollers:scrollers.map(a=>({tag:a.tagName,cls:a.className,top:a.scrollTop,client:a.clientHeight,scroll:a.scrollHeight,overflow:getComputedStyle(a).overflowY,rect:{top:a.getBoundingClientRect().top,bottom:a.getBoundingClientRect().bottom}})),dialog:(()=>{const d=e.closest("dialog[open]");if(!d)return null;const s=getComputedStyle(d),q=d.getBoundingClientRect();return{top:q.top,bottom:q.bottom,height:q.height,client:d.clientHeight,scroll:d.scrollHeight,scrollTop:d.scrollTop,overflow:s.overflowY,maxHeight:s.maxHeight,styleHeight:d.style.height,vars:["--transfer-viewport-top","--transfer-viewport-height"].map(k=>[k,getComputedStyle(d).getPropertyValue(k).trim()]),innerHeight}})()}})()');
  assert.ok(point && point.visible && !point.disabled && point.hit && point.y >= point.viewport.top && point.y <= point.viewport.bottom, JSON.stringify(point));
  await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: point.x, y: point.y }] });
  await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  return point;
}
async function touchGesture({ x, y, x2 = x, y2 = y, durationMs }) {
  assert.ok([x, y, x2, y2, durationMs].every(Number.isFinite));
  assert.ok(durationMs >= 0 && durationMs <= 2000);
  const point = (x, y) => ({ touchPoints: [{ x, y }] });
  await send('Input.dispatchTouchEvent', { type: 'touchStart', ...point(x, y) });
  try {
    if (x === x2 && y === y2) await delay(durationMs);
    else {
      const steps = Math.max(1, Math.ceil(durationMs / 35));
      for (let n = 1; n <= steps; n++) {
        await delay(durationMs / steps);
        await send('Input.dispatchTouchEvent', { type: 'touchMove', ...point(x + (x2 - x) * n / steps, y + (y2 - y) * n / steps) });
      }
    }
  } finally { await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }); }
  return true;
}
async function clipboardRead() {
  const result = await send('Runtime.evaluate', { expression: '(async()=>{try{const items=await navigator.clipboard.read();return await Promise.all(items.map(async item=>Object.fromEntries(await Promise.all(item.types.map(async type=>[type,await (await item.getType(type)).text()])))));}catch(error){return {error:error.name,message:error.message};}})()',
    returnByValue: true, awaitPromise: true, userGesture: true });
  assert.equal(result.exceptionDetails, undefined, JSON.stringify(result.exceptionDetails));
  return result.result.value;
}
let translationFixture;
async function selectionTranslationFixture({ original, translated }) {
  if (original === undefined && translated === undefined) {
    if (translationFixture) await send('Fetch.disable');
    const matches = translationFixture?.matches ?? [];
    translationFixture = undefined;
    return matches;
  }
  assert.ok(!translationFixture && typeof original === 'string' && typeof translated === 'string');
  translationFixture = { original, translated, matches: [] };
  await send('Fetch.enable', { patterns: ['/api/transfer/translation', '/api/transfer/translate'].map(path => ({ urlPattern: ready.base + path })) });
  return true;
}
async function routeSelectionTranslation({ requestId, request }) {
  const fixture = translationFixture;
  const path = new URL(request.url).pathname;
  const body = request.postData && JSON.parse(request.postData);
  let result;
  if (fixture && path === '/api/transfer/translation' && request.method === 'GET') result = { revision: 1, available: true };
  if (fixture && path === '/api/transfer/translate' && request.method === 'POST' && body?.text === fixture.original && body?.targetLanguage === 'en') {
    result = { revision: 1, text: fixture.translated };
  }
  if (!result) return send('Fetch.continueRequest', { requestId });
  fixture.matches.push({ path, method: request.method });
  return send('Fetch.fulfillRequest', { requestId, responseCode: 200,
    responseHeaders: [{ name: 'Content-Type', value: 'application/json' }], body: Buffer.from(JSON.stringify(result)).toString('base64') });
}
async function nativeTap(x, y) { const ime = await adb('shell', 'dumpsys', 'input_method'); assert.match(ime, /mInputShown=true/, 'native IME must be visible'); assert.match(ime, /mIsInputViewShown=true/, 'native IME view must be visible'); return adb('shell', 'input', 'tap', String(x), String(y)); }
async function nativeScreenTap(x, y) { assert.ok(Number.isFinite(Number(x)) && Number.isFinite(Number(y)) && Number(x) >= 0 && Number(y) >= 0); return adb('shell', 'input', 'tap', String(x), String(y)); }
async function nativeSwipe(x1, y1, x2, y2, durationMs = 300) { return adb('shell', 'input', 'swipe', String(x1), String(y1), String(x2), String(y2), String(durationMs)); }
async function nativeLongPressCss(x, y, durationMs = 650) {
  assert.ok([x, y, durationMs].every(Number.isFinite));
  const viewport = await evaluate('({ width: innerWidth, height: visualViewport.height, offsetTop: visualViewport.offsetTop })');
  const size = await adb('shell', 'wm', 'size');
  const match = size.match(/(\d+)x(\d+)/);
  assert.ok(match, 'physical screen size is required for native long press');
  const physicalWidth = Number(match[1]), physicalHeight = Number(match[2]);
  const scale = physicalWidth / viewport.width;
  const screenX = Math.round(x * scale);
  const screenY = Math.round((y - viewport.offsetTop) * scale + physicalHeight - viewport.height * scale);
  return nativeSwipe(screenX, screenY, screenX, screenY, durationMs);
}
async function nativeSwipeCss(x1, y1, x2, y2, durationMs = 500) {
  assert.ok([x1, y1, x2, y2, durationMs].every(Number.isFinite));
  const viewport = await evaluate('({ width: innerWidth, height: visualViewport.height, offsetTop: visualViewport.offsetTop })');
  const size = await adb('shell', 'wm', 'size');
  const match = size.match(/(\d+)x(\d+)/);
  assert.ok(match, 'physical screen size is required for native swipe');
  const physicalWidth = Number(match[1]), physicalHeight = Number(match[2]);
  const scale = physicalWidth / viewport.width;
  const top = physicalHeight - viewport.height * scale;
  const physical = { x1: Math.round(x1 * scale), y1: Math.round((y1 - viewport.offsetTop) * scale + top), x2: Math.round(x2 * scale), y2: Math.round((y2 - viewport.offsetTop) * scale + top), durationMs };
  await nativeSwipe(physical.x1, physical.y1, physical.x2, physical.y2, durationMs);
  return physical;
}

async function nativeTapCss(x, y) {
  assert.ok([x, y].every(Number.isFinite));
  const viewport = await evaluate('({ width: innerWidth, height: visualViewport.height, offsetTop: visualViewport.offsetTop })');
  const size = await adb('shell', 'wm', 'size');
  const match = size.match(/(\d+)x(\d+)/);
  assert.ok(match, 'physical screen size is required for native tap');
  const physicalWidth = Number(match[1]), physicalHeight = Number(match[2]);
  const scale = physicalWidth / viewport.width;
  const screenX = Math.round(x * scale);
  const screenY = Math.round((y - viewport.offsetTop) * scale + physicalHeight - viewport.height * scale);
  await adb('shell', 'input', 'tap', String(screenX), String(screenY));
  return { x: screenX, y: screenY };
}async function rotate(value) { assert.ok([0,1,2,3].includes(Number(value))); await adb('shell', 'settings', 'put', 'system', 'accelerometer_rotation', '0'); await adb('shell', 'settings', 'put', 'system', 'user_rotation', String(value)); await delay(1000); return evaluate('({orientation:screen.orientation.type,innerWidth,innerHeight,visualHeight:visualViewport.height})'); }
async function nativePanelBack(imeVisible) {
  assert.equal(typeof imeVisible, 'boolean', 'declare expected IME visibility');
  const panel = await evaluate('({url:location.href,open:!!document.querySelector("#transfer-app dialog[open]"),owned:history.state?.__rsTransferPanel?.panel===true})');
  assert.equal(panel.url, ready.androidUrl, 'Back is restricted to the owned room URL');
  assert.ok(panel.open && panel.owned, 'Back requires an open panel and its history entry');
  const ime = await adb('shell', 'dumpsys', 'input_method');
  assert.ok(ime.includes('mInputShown=' + imeVisible), 'native IME visibility must match');
  // Sogou retains mIsInputViewShown=true after hiding its window.
  if (imeVisible) assert.match(ime, /mIsInputViewShown=true/);
  await adb('shell', 'input', 'keyevent', '4');
  return { nativeKeyCode: 4, imeVisibleBefore: imeVisible };
}
async function cancelProtectedReload() {
  const before = await evaluate('({url:location.href,screen:document.querySelector("#transfer-app")?.dataset.screen,activated:navigator.userActivation.hasBeenActive})');
  assert.equal(before.url, ready.androidUrl, 'Reload is restricted to the owned room URL');
  assert.equal(before.screen, 'chat');
  assert.equal(before.activated, true, 'Reload requires prior trusted room interaction');
  const mainFrame = (await send('Page.getFrameTree')).frameTree.frame;
  assert.equal(mainFrame.url, ready.androidUrl);
  const events = [];
  const recordDialog = raw => {
    const { method, params } = JSON.parse(raw);
    if (['Page.javascriptDialogOpening', 'Page.javascriptDialogClosed'].includes(method)) events.push({ method, params });
  };
  socket.on('message', recordDialog);
  const reload = send('Page.reload', { loaderId: mainFrame.loaderId });
  void reload.catch(() => {});
  try {
    const opened = await until(() => events.find(event => event.method === 'Page.javascriptDialogOpening'), 5000);
    assert.equal(opened.params.type, 'beforeunload');
    assert.equal(opened.params.url, ready.androidUrl);
    await send('Page.handleJavaScriptDialog', { accept: false });
    const closed = await until(() => events.find(event => event.method === 'Page.javascriptDialogClosed'), 5000);
    assert.equal(closed.params.result, false);
    await reload;
    const after = (await send('Page.getFrameTree')).frameTree.frame;
    assert.equal(after.loaderId, mainFrame.loaderId, 'Cancelling must retain the loaded document');
    return { type: opened.params.type, accepted: closed.params.result, sameDocument: true };
  } finally { socket.off('message', recordDialog); }
}
async function nativePanelTab(shift = false) {
  assert.ok(await evaluate('!!document.querySelector("#transfer-app dialog[open]")'));
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, modifiers: shift ? 8 : 0 });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, modifiers: shift ? 8 : 0 });
  return evaluate('({inPanel:!!document.activeElement?.closest("dialog[open]"),action:document.activeElement?.getAttribute("data-action")})');
}
async function closeOwnedTargets() {
  if (!forward) return;
  const debug = 'http://127.0.0.1:' + forward;
  const baselineIds = new Set((report.before.targets ?? []).map(({ id }) => id));
  const serviceWorkerUrl = new URL('/transfer/download/worker.js', ready.base).href;
  try {
    report.cleanup.downloadWorkerUnregistered = await evaluate('navigator.serviceWorker.getRegistrations().then(async registrations => { const scope = new URL("/transfer/download/", location.origin).href; const owned = registrations.filter(registration => registration.scope === scope); return { count: owned.length, results: await Promise.all(owned.map(registration => registration.unregister())) }; })');
  } catch (error) { report.cleanup.downloadWorkerUnregisterError = String(error); }
  const list = async () => fetch(debug + '/json/list').then(response => response.json());
  const ownedPages = items => items.filter(item => item.url === ready.androidUrl && !baselineIds.has(item.id));
  const ownedWorkers = items => items.filter(item => item.url === serviceWorkerUrl && !baselineIds.has(item.id));
  const close = async item => {
    const response = await fetch(debug + '/json/close/' + encodeURIComponent(item.id));
    report.cleanup.closedTargets ??= [];
    report.cleanup.closedTargets.push({ id: item.id, url: item.url, type: item.type, status: response.status });
  };
  for (const item of [...ownedPages(await list()), ...ownedWorkers(await list())]) {
    try { await close(item); } catch (error) { report.cleanup.targetCloseErrors ??= []; report.cleanup.targetCloseErrors.push({ id: item.id, error: String(error) }); }
  }
  const deadline = Date.now() + 10000;
  let remaining = [];
  do {
    const items = await list();
    remaining = [...ownedPages(items), ...ownedWorkers(items)];
    if (!remaining.length) break;
    for (const item of remaining) {
      try { await close(item); } catch (error) { report.cleanup.targetCloseErrors ??= []; report.cleanup.targetCloseErrors.push({ id: item.id, error: String(error) }); }
    }
    await delay(150);
  } while (Date.now() < deadline);
  report.cleanup.targetsAfter = await list();
  report.cleanup.ownedTargetsClosed = remaining.length === 0;
  assert.equal(report.cleanup.ownedTargetsClosed, true, 'All targets created by this room must close');
}
try {
  report.before.forward = await adb('forward', '--list'); report.before.reverse = await adb('reverse', '--list'); report.before.rotation = (await adb('shell', 'dumpsys', 'input')).split('\n').filter((line) => /SurfaceOrientation:|SurfaceWidth:|SurfaceHeight:/.test(line)); report.before.accelerometerRotation = await adb('shell', 'settings', 'get', 'system', 'accelerometer_rotation'); report.before.userRotation = await adb('shell', 'settings', 'get', 'system', 'user_rotation'); report.before.ime = await adb('shell', 'settings', 'get', 'secure', 'default_input_method'); report.before.power = (await adb('shell', 'dumpsys', 'power')).split('\n').filter((line) => /mWakefulness=|Display Power: state=/.test(line));
  const baseUrl = new URL(ready.base); reversePort = Number(baseUrl.port); assert.ok(reversePort > 0); await adb('shell', 'input', 'keyevent', '224'); await adb('shell', 'wm', 'dismiss-keyguard'); report.before.keyguardAfterDismiss = (await adb('shell', 'dumpsys', 'window')).split('\n').find(line => line.includes('isKeyguardShowing='))?.trim() ?? null; if (report.before.keyguardAfterDismiss?.includes('isKeyguardShowing=true')) { await adb('shell', 'input', 'swipe', '540', '1900', '540', '400', '500'); report.before.keyguardUnlockSwipe = 'credential-free upward screen gesture'; await adb('shell', 'wm', 'dismiss-keyguard'); } keepAwake = setInterval(() => adb('shell', 'input', 'keyevent', '224').catch(() => {}), 15000); await adb('reverse', 'tcp:' + reversePort, 'tcp:' + reversePort); report.ports = { reversePort, forward: null }; forward = Number(await adb('forward', 'tcp:0', 'localabstract:chrome_devtools_remote')); report.ports.forward = forward; const debug = 'http://127.0.0.1:' + forward;
  await adb('shell', 'am', 'start', '-W', '-a', 'android.intent.action.VIEW', '-d', 'about:blank', '-p', 'com.android.chrome'); const beforeTargets = (await until(async () => { try { return await fetch(debug + '/json/list').then((r) => r.json()); } catch { return null; } })).map((item) => ({ id: item.id, url: item.url, type: item.type })); report.before.targets = beforeTargets; await adb('shell', 'am', 'start', '-W', '-a', 'android.intent.action.VIEW', '-d', ready.androidUrl, '-p', 'com.android.chrome');
  const ownedUrl = ready.androidUrl; target = await until(async () => { const list = await fetch(debug + '/json/list').then((r) => r.json()); const matches = list.filter((item) => item.url === ownedUrl && !beforeTargets.some((old) => old.id === item.id)); assert.ok(matches.length <= 1); return matches[0]; }, 30000); report.target = { id: target.id, url: target.url, type: target.type };
  socket = new WebSocket(target.webSocketDebuggerUrl); socket.on('message', (raw) => { const message = JSON.parse(raw); if (message.method === 'Fetch.requestPaused') routeSelectionTranslation(message.params).catch(error => console.error(error)); if (message.id) { const item = pending.get(message.id); if (!item) return; pending.delete(message.id); clearTimeout(item.timer); message.error ? item.reject(new Error(message.error.message)) : item.resolve(message.result); } }); await new Promise((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject); });
  await send('Page.enable'); await send('Runtime.enable'); await send('Network.enable'); await send('Network.setExtraHTTPHeaders', { headers: fixture.headers }); await send('Page.addScriptToEvaluateOnNewDocument', { source: meshObserverScript + '\n(' + traceSource.toString() + ')()' }); await send('Page.reload'); await until(() => evaluate("document.querySelector('#transfer-app')?.dataset.controllerReady === 'true'")); await send('Page.bringToFront');
  report.initial = await snapshot('01-room'); await save(); console.log(JSON.stringify({ ready: true, out, roomCode: ready.roomCode, androidUrl: ready.androidUrl, initial: report.initial.data }));
  const input = createInterface({ input: process.stdin, terminal: false }); for await (const line of input) { let command; try { command = JSON.parse(line); const recorded = { at: new Date().toISOString(), op: command.op }; for (const key of ['selector', 'x', 'y', 'x1', 'y1', 'x2', 'y2', 'durationMs', 'name', 'value', 'imeVisible', 'shift']) if (command[key] !== undefined) recorded[key] = command[key]; if (typeof command.expression === 'string') recorded.expressionBytes = Buffer.byteLength(command.expression); if (typeof command.review === 'string') recorded.review = command.review; report.commands.push(recorded); let result; if (command.op === 'eval') result = await evaluate(command.expression); else if (command.op === 'touch') result = await touch(command.selector); else if (command.op === 'touchGesture') result = await touchGesture(command); else if (command.op === 'clipboardRead') result = await clipboardRead(); else if (command.op === 'selectionTranslationFixture') result = await selectionTranslationFixture(command); else if (command.op === 'nativeTap') result = await nativeTap(command.x, command.y); else if (command.op === 'nativeScreenTap') result = await nativeScreenTap(command.x, command.y); else if (command.op === 'nativeSwipe') result = await nativeSwipe(command.x1, command.y1, command.x2, command.y2, command.durationMs); else if (command.op === 'nativeLongPressCss') result = await nativeLongPressCss(command.x, command.y, command.durationMs); else if (command.op === 'nativeSwipeCss') result = await nativeSwipeCss(command.x1, command.y1, command.x2, command.y2, command.durationMs); else if (command.op === 'nativeTapCss') result = await nativeTapCss(command.x, command.y); else if (command.op === 'snapshot') result = await snapshot(command.name); else if (command.op === 'cancelReload') result = await cancelProtectedReload(); else if (command.op === 'reload') { await send('Page.reload'); await until(() => evaluate("document.querySelector('#transfer-app')?.dataset.controllerReady === 'true'")); result = true; } else if (command.op === 'back') { const ime = await adb('shell', 'dumpsys', 'input_method'); assert.match(ime, /mInputShown=true/, 'refuse Back unless native IME is visible'); assert.match(ime, /mIsInputViewShown=true/, 'refuse Back unless native IME view is visible'); result = await adb('shell', 'input', 'keyevent', '4'); } else if (command.op === 'panelBack') result = await nativePanelBack(command.imeVisible); else if (command.op === 'panelTab') result = await nativePanelTab(command.shift); else if (command.op === 'rotate') result = await rotate(command.value); else if (command.op === 'finish') { report.review = command.review; report.passed = command.passed; input.close(); break; } else throw new Error('Unknown operation ' + command.op); report.commands.at(-1).result = command.op === 'snapshot' ? { observation: result.name } : result; await save(); console.log(JSON.stringify({ ok: true, op: command.op, result })); } catch (error) { const recorded = report.commands.at(-1); if (recorded && recorded.op === command?.op) recorded.error = String(error); else report.commands.push({ at: new Date().toISOString(), op: command?.op ?? 'parse', error: 'Invalid command' }); await save(); console.log(JSON.stringify({ ok: false, error: String(error) })); } }
} catch (error) { report.passed = false; report.failure = { message: error.message, stack: error.stack }; console.error(error); process.exitCode = 1; }
finally {
  clearInterval(keepAwake);
  if (forward && target && socket?.readyState === WebSocket.OPEN) {
    try { await closeOwnedTargets(); }
    catch (error) { report.cleanup.targetError = String(error); report.passed = false; }
  }
  socket?.close();
  for (const item of pending.values()) { clearTimeout(item.timer); item.reject(new Error('closed')); }
  pending.clear();
  if (reversePort) try { await adb('reverse', '--remove', 'tcp:' + reversePort); }
  catch (error) { report.cleanup.reverseError = String(error); }
  if (forward) try { await adb('forward', '--remove', 'tcp:' + forward); }
  catch (error) { report.cleanup.forwardError = String(error); }
  if (report.before.accelerometerRotation !== undefined) {
    try {
      await adb('shell', 'settings', 'put', 'system', 'accelerometer_rotation', report.before.accelerometerRotation);
      if (report.before.userRotation !== undefined) await adb('shell', 'settings', 'put', 'system', 'user_rotation', report.before.userRotation);
    } catch (error) { report.cleanup.rotationError = String(error); }
  }
  report.cleanup.forward = await adb('forward', '--list').catch(() => '');
  report.cleanup.reverse = await adb('reverse', '--list').catch(() => '');
  report.cleanup.mappingsMatch = report.before.forward === report.cleanup.forward && report.before.reverse === report.cleanup.reverse;
  report.cleanup.rotation = (await adb('shell', 'dumpsys', 'input')).split('\n')
    .filter((line) => /SurfaceOrientation:|SurfaceWidth:|SurfaceHeight:/.test(line));
  if (report.before.power?.some((line) => /mWakefulness=Asleep|Display Power: state=OFF/.test(line))) {
    await adb('shell', 'input', 'keyevent', '223').catch((error) => { report.cleanup.sleepError = String(error); });
  }
  report.finishedAt = new Date().toISOString();
  await save();
  console.log(JSON.stringify({ finished: true, passed: report.passed, out, cleanup: report.cleanup }));
}

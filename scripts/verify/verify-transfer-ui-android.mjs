import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { startAndroidVerificationProcess as start } from './android-verification-process.mjs';
import { waitForProductObservation as until } from './transfer-file-product-inputs.mjs';
import { holdProductWriteSettlement } from './transfer-file-multi-product-browser.mjs';
import { observeAndroidRoomExit } from './transfer-android-observer.mjs';
import { observeRoomOwners, assertReleasedOwners } from './transfer-file-queue-room-product-browser.mjs';

// The phone's product actions use ADB. CDP only reads the page, installs
// observations/API gates, and runs the existing protected-reload control.
const exec = promisify(execFile);
const modes = ['ime', 'panels', 'protection', 'share'];

export function findNativeAndroidShareSurface(focus, activity) {
  if (/ChooserActivity|ResolverActivity|Share(?:Sheet|Chooser|Activity)/i.test(focus)) {
    return { kind: 'android-chooser', focus };
  }
  if (!/com\.android\.chrome\/.*ChromeTabbedActivity/.test(focus)) return null;
  const chrome = activity.split(/(?=^\s*ACTIVITY )/m).find(block => {
    const mainState = block.match(/^\s*mResumed=(true|false) mStopped=(true|false)\b/m);
    return /^\s*ACTIVITY com\.android\.chrome\/.*ChromeTabbedActivity\b/m.test(block)
      && mainState?.[1] === 'true' && mainState[2] === 'false';
  });
  if (!chrome) return null;
  // Chrome can host Web Share in its own native bottom sheet, without an
  // Android chooser Activity. The foreground Activity alone is not evidence.
  const ids = ['bottom_sheet', 'share_sheet_layout', 'title_preview', 'subtitle_preview'];
  const ancestors = [], views = new Map();
  for (const line of chrome.split('\n')) {
    const match = line.match(/^(\s+).*\{\S+ ([VIG])\S*\s/);
    if (!match) continue;
    const indent = match[1].length;
    while (ancestors.at(-1)?.indent >= indent) ancestors.pop();
    const id = line.match(/ app:id\/(\w+)(?:\s|})/)?.[1];
    const visible = match[2] === 'V' && ancestors.every(parent => parent.visible);
    if (id === 'bottom_sheet') views.clear();
    const inShareSheet = id === 'bottom_sheet' || ancestors.some(parent => parent.id === 'bottom_sheet');
    if (visible && inShareSheet && ids.includes(id)) views.set(id, line.trim());
    ancestors.push({ indent, id, visible });
    if (ids.every(id => views.has(id))) return { kind: 'chrome-share-sheet', focus, views: ids.map(id => views.get(id)) };
  }
  return null;
}

function observeUi() {
  window.__androidUi?.lifetime.abort();
  const root = document.querySelector('#transfer-app'), input = root.querySelector('textarea');
  const stream = root.querySelector('[data-message-stream]');
  const original = window.__androidUi = { root, input, stream, member: window.__mesh.selfId,
    sockets: window.__mesh.sockets.slice(), pairs: window.__mesh.pairs.slice(), inputs: [], swaps: 0, lifetime: new AbortController() };
  document.addEventListener('astro:before-swap', () => original.swaps++, { signal: original.lifetime.signal });
  for (const type of ['click', 'pointerdown', 'touchmove', 'keydown']) document.addEventListener(type, event => {
    original.inputs.push({ type, trusted: event.isTrusted, key: event.key, x: event.clientX, y: event.clientY,
      target: { tag: event.target.tagName, id: event.target.id, class: event.target.getAttribute?.('class') },
      action: event.target.closest?.('[data-action]')?.dataset.action,
      expected: Boolean(original.expected?.contains(event.target)), atMs: performance.now() });
  }, { capture: true, signal: original.lifetime.signal });
}

function readUi() {
  const original = window.__androidUi, root = document.querySelector('#transfer-app');
  const input = root.querySelector('textarea'), stream = root.querySelector('[data-message-stream]');
  const vv = visualViewport, area = stream?.getBoundingClientRect();
  const rows = [...root.querySelectorAll('[data-message-id]')];
  const anchor = rows.find(row => {
    const r = row.getBoundingClientRect(); return area && r.top >= area.top && r.bottom <= area.bottom;
  });
  const active = document.activeElement, r = active?.getBoundingClientRect();
  return { url: location.href, epoch: performance.timeOrigin, screen: root.dataset.screen,
    theme: document.documentElement.dataset.theme,
    connection: root.dataset.connection, member: window.__mesh.selfId, draft: input?.value ?? '',
    original: { root: root === original.root, input: input === original.input, stream: stream === original.stream,
      member: window.__mesh.selfId === original.member,
      sockets: original.sockets.length === window.__mesh.sockets.length && original.sockets.every((s, i) => s === window.__mesh.sockets[i]),
      pairs: original.pairs.length === window.__mesh.pairs.length && original.pairs.every((p, i) => p === window.__mesh.pairs[i]) },
    sockets: window.__mesh.sockets.map(s => s.readyState), channels: window.__mesh.pairs.flatMap(p => p.channels.map(c => c.readyState)),
    swaps: original.swaps, leaves: window.__s089.sockets.filter(e => e.direction === 'out' && e.type === 'leave').length,
    scrollTop: stream?.scrollTop, bottomGap: stream && stream.scrollHeight - stream.scrollTop - stream.clientHeight,
    anchor: anchor && { id: anchor.dataset.messageId, top: anchor.getBoundingClientRect().top - area.top },
    ownMessages: rows.filter(row => row.classList.contains('is-own')).length,
    textFrames: window.__mesh.frames.filter(f => f.type === 'text' && f.direction === 'sent'),
    viewport: { width: vv.width, height: vv.height, top: vv.offsetTop, left: vv.offsetLeft, scale: vv.scale,
      innerWidth, innerHeight, landscape: screen.orientation.type.startsWith('landscape') },
    focus: { action: active?.dataset.action, tag: active?.tagName, visible: !!active?.checkVisibility(),
      hit: !!r && active.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)) },
    panel: root.querySelector('dialog[open]')?.getAttribute('aria-labelledby') ?? null,
    panelOwner: history.state?.__rsTransferPanel ?? null, locked: document.documentElement.classList.contains('rs-lock'),
    receipt: Boolean(root.querySelector('[data-receipt-details]:popover-open')),
    protecting: window.__downloadProbe.beforeUnload.size,
  };
}

function retainRoom(before, after, { scroll = true, draft = true } = {}) {
  for (const key of ['url', 'epoch', 'member', 'swaps', 'leaves']) assert.deepEqual(after[key], before[key], key);
  assert.ok(Object.values(after.original).every(Boolean), 'Original room/document/RTC identities are retained');
  assert.equal(after.screen, 'chat'); assert.equal(after.connection, 'connected');
  assert.ok(after.sockets.every(state => state === 1)); assert.ok(after.channels.every(state => state === 'open'));
  if (draft) assert.equal(after.draft, before.draft);
  if (scroll) {
    assert.ok(Math.abs(after.scrollTop - before.scrollTop) <= 1, 'Reading scroll position must survive the panel');
    if (before.anchor) {
      assert.equal(after.anchor?.id, before.anchor.id);
      assert.ok(Math.abs(after.anchor.top - before.anchor.top) <= 1, 'Reading anchor must survive the panel');
    }
  }
}

export async function verifyAndroidUi(args = process.argv.slice(2)) {
  if (args.includes('--help')) {
    console.log('Usage: node scripts/verify/verify-transfer-ui-android.mjs [output-directory] [--mode=ime|panels|protection|share] [--theme=dark|light] [--ime-points=JSON-file]\nDefault runs all selected UI scenarios on physical Android in dark theme. The real site theme button is tapped through ADB when needed; the initial theme is restored on the owned task page before driver cleanup. The optional point file contains {width,height,methodPattern,points:{n:[x,y],i:[x,y],candidate:[x,y],enter:[x,y]},switchLanguage:{enabled:true,point:[x,y]}} for a reviewed portrait keyboard initially in English. switchLanguage is optional and defaults to no toggle; when explicitly enabled, one guarded ADB tap selects Chinese and the same button restores English, verified by a native Latin candidate probe. The built-in reference is V1824A 1080x2340 Sogou QWERTY; a changed layout must be reviewed, never counted as a product failure. Protected reload and native-dialog cancellation use the existing CDP control and are reported separately.');
    return;
  }
  assert.ok(args.every(a => !a.startsWith('--') || a.startsWith('--mode=') || a.startsWith('--theme=') || a.startsWith('--ime-points=')), 'Unknown option');
  const mode = args.find(a => a.startsWith('--mode='))?.slice(7);
  assert.ok(!mode || modes.includes(mode), 'Unknown UI scenario');
  const theme = args.find(a => a.startsWith('--theme='))?.slice(8) ?? 'dark';
  assert.ok(['dark', 'light'].includes(theme), 'Select dark or light theme');
  const selected = mode ? [mode] : modes;
  const pointsPath = args.find(a => a.startsWith('--ime-points='))?.slice(13);
  const out = resolve(args.find(a => !a.startsWith('--')) || 'output/v24-s011/android/ui-' + Date.now());
  const serial = process.env.ANDROID_SERIAL || '3a8ed65';
  const adb = async (...command) => (await exec('adb', ['-s', serial, ...command], { timeout: 25000, maxBuffer: 8 * 1024 * 1024 })).stdout.trim();
  const report = { startedAt: new Date().toISOString(), serial, selected, theme, checks: [], limitations: [], cleanup: {},
    boundary: 'Physical Android ADB product input, real local Pages/DO and one desktop RTC peer. Read-only CDP sampling; explicit native writer settlement gate. No simulated composition, fill or CDP touch.',
    protectionControls: 'Existing cancelReload initiates/cancels a real beforeunload via CDP; native-dialog observer cancels a real confirm after an ADB link click. These are not physical browser-menu/dialog actions.' };
  await mkdir(out, { recursive: true });
  const stateRoot = await mkdtemp(join(tmpdir(), 'transfer-ui-android-'));
  const readyPath = join(out, 'room-ready.json');
  let backend, driver, stage = 'preflight', fullViewport, originalTheme, languageSwitch;
  const command = (op, options = {}) => driver.request({ op, ...options });
  const read = (fn, arg = null) => command('eval', { expression: '(' + fn.toString() + ')(' + JSON.stringify(arg) + ')' });
  const state = () => read(readUi);
  const peer = (op, options = {}) => backend.request({ op, ...options });
  const wait = (fn, arg, label) => until(() => read(fn, arg), label);
  const ime = async () => {
    const text = await adb('shell', 'dumpsys', 'input_method');
    return { shown: /mInputShown=true/.test(text), view: /mIsInputViewShown=true/.test(text),
      method: text.match(/mCurMethodId=(\S+)/)?.[1], lines: text.split('\n').filter(s => /mCurMethodId=|mInputShown=|mIsInputViewShown=/.test(s)) };
  };
  const settle = () => read(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const rememberFullViewport = async () => {
    assert.equal((await ime()).shown, false);
    await settle();
    fullViewport = (await state()).viewport;
  };
  const hideIme = async () => {
    if ((await ime()).shown) {
      await command('back'); await until(async () => !(await ime()).shown, 'native IME hides');
      if (fullViewport) await wait(previous => screen.orientation.type.startsWith('landscape') !== previous.landscape
        || visualViewport.height >= previous.height - 1, fullViewport, 'visual viewport returns after native IME dismissal');
    }
    await rememberFullViewport();
  };
  const physicalDimensions = async landscape => {
    const text = await adb('shell', 'wm', 'size'), match = [...text.matchAll(/(\d+)x(\d+)/g)].at(-1);
    assert.ok(match); return { width: +match[landscape ? 2 : 1], height: +match[landscape ? 1 : 2] };
  };
  const tap = async selector => {
    const point = await read(async selector => {
      const e = [...document.querySelectorAll(selector)].find(node => node.checkVisibility());
      if (!e || e.disabled) throw Error('Missing/disabled ADB target: ' + selector);
      const dialog = e.closest('dialog[open]');
      if (dialog) await Promise.all(dialog.getAnimations().map(a => a.finished.catch(() => {})));
      const r = e.getBoundingClientRect(), v = visualViewport, x = r.x + r.width / 2, y = r.y + r.height / 2;
      if (x < v.offsetLeft || x > v.offsetLeft + v.width || y < v.offsetTop || y > v.offsetTop + v.height
        || !e.contains(document.elementFromPoint(x, y))) throw Error('ADB target is outside the visible viewport or covered: ' + selector);
      window.__androidUi.expected = e;
      const point = { x, y, width: r.width, height: r.height, index: window.__androidUi.inputs.length,
        viewport: { width: innerWidth, top: v.offsetTop, landscape: screen.orientation.type.startsWith('landscape') } };
      window.__androidUi.lastTap = { selector, ...point, focused: document.hasFocus(), visibility: document.visibilityState,
        hits: document.elementsFromPoint(x, y).map(e => ({ tag: e.tagName, id: e.id, class: e.getAttribute('class') })) };
      return point;
    }, selector);
    if ((await ime()).shown) {
      assert.ok(fullViewport && fullViewport.landscape === point.viewport.landscape, 'Capture the full viewport before opening IME');
      const physical = await physicalDimensions(point.viewport.landscape), scale = physical.width / point.viewport.width;
      const chromeTop = physical.height - fullViewport.height * scale;
      await command('nativeTap', { x: Math.round(point.x * scale), y: Math.round(chromeTop + (point.y - point.viewport.top) * scale) });
    } else await command('nativeTapCss', point);
    await wait(index => window.__androidUi.inputs.slice(index).some(e => e.type === 'click' && e.trusted && e.expected), point.index, 'trusted ADB click reaches ' + selector);
    return point;
  };
  const snapshot = name => command('snapshot', { name });
  const nativeScreenshot = async name => {
    const path = join(out, name + '.png');
    const result = await exec('adb', ['-s', serial, 'exec-out', 'screencap', '-p'],
      { encoding: 'buffer', timeout: 25000, maxBuffer: 12 * 1024 * 1024 });
    await writeFile(path, result.stdout);
    return { screenshot: path, method: 'ADB device screenshot; no background-page animation-frame wait' };
  };
  const check = (label, detail) => { report.checks.push({ label, detail }); console.log('PASS ANDROID UI: ' + label); };
  const geometry = async selectors => read(selectors => selectors.map(selector => {
    const elements = [...document.querySelectorAll(selector)].filter(e => e.checkVisibility());
    return { selector, elements: elements.map(e => {
      const r = e.getBoundingClientRect(), v = visualViewport, x = r.x + r.width / 2, y = r.y + r.height / 2;
      return { width: r.width, height: r.height, top: r.top, bottom: r.bottom,
        fits: r.left >= v.offsetLeft - 1 && r.top >= v.offsetTop - 1 && r.right <= v.offsetLeft + v.width + 1 && r.bottom <= v.offsetTop + v.height + 1,
        hit: e.contains(document.elementFromPoint(x, y)), disabled: !!e.disabled };
    }) };
  }), selectors);
  const assertGeometry = details => {
    for (const { selector, elements } of details) {
      assert.ok(elements.length, 'Visible control: ' + selector);
      assert.ok(elements.every(e => e.fits && e.hit && e.width >= 43 && e.height >= 43), JSON.stringify({ selector, elements }));
    }
  };
  const closePanel = async () => {
    await hideIme();
    await command('panelBack', { imeVisible: false });
    await wait(() => !document.querySelector('#transfer-app dialog[open]') && !history.state?.__rsTransferPanel?.panel, null, 'native Back closes the owned panel');
    await settle();
  };
  const rotate = async value => {
    await hideIme(); await command('rotate', { value });
    await wait(landscape => screen.orientation.type.startsWith('landscape') === landscape, value === 1, 'physical orientation');
    await rememberFullViewport();
  };
  const setThemeThroughButton = async target => {
    const before = await read(() => document.documentElement.dataset.theme);
    assert.ok(['dark', 'light'].includes(before), 'Recognized actual site theme');
    const changed = before !== target;
    const input = changed ? await tap('#themeBtn') : null;
    await wait(expected => document.documentElement.dataset.theme === expected, target, 'actual theme button applies ' + target);
    await settle();
    return { before, after: await read(() => document.documentElement.dataset.theme), changed,
      method: changed ? 'ADB click on the existing Nav #themeBtn; Base delegated theme handler' : 'Target theme already active', input,
      events: changed ? await read(index => window.__androidUi.inputs.slice(index).filter(event => event.type === 'click' && event.expected), input.index) : [] };
  };
  const restoreTheme = async () => {
    if (!originalTheme || report.cleanup.themeRestored) return;
    assert.ok(await read(() => document.visibilityState === 'visible' && document.hasFocus()), 'Restore theme only on the foreground task page');
    await hideIme();
    if ((await state()).panel) await closePanel();
    report.cleanup.theme = await setThemeThroughButton(originalTheme);
    report.cleanup.themeRestored = report.cleanup.theme.after === originalTheme;
    assert.equal(report.cleanup.themeRestored, true);
  };
  const guardLanguageSwitch = async ({ requireShown = true } = {}) => {
    const current = await ime();
    const page = await read(() => ({ url: location.href, epoch: performance.timeOrigin,
      visible: document.visibilityState === 'visible', focused: document.hasFocus(),
      landscape: screen.orientation.type.startsWith('landscape'),
      textareaFocused: document.activeElement === document.querySelector('#transfer-app textarea') }));
    const focus = (await adb('shell', 'dumpsys', 'window')).split('\n').find(line => /mCurrentFocus=/.test(line))?.trim();
    assert.equal(page.url, languageSwitch.page.url, 'Language toggle is restricted to the original task URL');
    assert.equal(page.epoch, languageSwitch.page.epoch, 'Language toggle is restricted to the original task document');
    assert.ok(page.visible && page.focused && !page.landscape, 'Review a changed foreground/orientation before an IME toggle');
    assert.match(focus ?? '', /com\.android\.chrome\//, 'Chrome must own the native foreground');
    assert.equal(current.method, languageSwitch.method, 'Review a changed native IME before a toggle');
    assert.deepEqual(await physicalDimensions(false), languageSwitch.dimensions, 'Review changed keyboard geometry before a toggle');
    if (requireShown) assert.ok(current.shown && current.view && page.textareaFocused, 'The task composer and native IME must be active');
    return { ime: current, page, focus };
  };
  const restoreImeLanguage = async () => {
    if (!languageSwitch || languageSwitch.phase === 'restored') return;
    assert.equal(languageSwitch.phase, 'switched', 'An ambiguous or already attempted IME toggle must not be repeated');
    await guardLanguageSwitch({ requireShown: false });
    if (!(await ime()).shown) {
      await tap('textarea'); await until(async () => (await ime()).shown, 'open original task IME for language restoration');
    }
    const restore = report.cleanup.imeLanguage = { before: await guardLanguageSwitch(), snapshotBefore: await snapshot('ime-language-before-restore') };
    languageSwitch.phase = 'restore-attempted';
    await command('nativeTap', { x: languageSwitch.point[0], y: languageSwitch.point[1] });
    languageSwitch.phase = 'restored-unverified';
    restore.afterTap = await guardLanguageSwitch();
    restore.snapshotAfter = await snapshot('ime-language-restored-english');
    // A returned ADB call is not evidence of the selected language. Commit a
    // real candidate and then remove only this owned probe from the draft.
    const before = await read(() => { const input = document.querySelector('textarea'); return {
      value: input.value, start: input.selectionStart, end: input.selectionEnd,
      events: window.__s089.events.length, sent: window.__mesh.frames.filter(f => f.type === 'text' && f.direction === 'sent').length,
    }; });
    assert.equal(before.start, before.value.length); assert.equal(before.end, before.value.length);
    for (const key of ['n', 'i', 'candidate']) {
      await guardLanguageSwitch();
      const point = languageSwitch.keyboard.points[key];
      await command('nativeTap', { x: point[0], y: point[1] });
    }
    await wait(value => document.querySelector('textarea').value !== value, before.value, 'native English candidate changes the task draft');
    const after = await read(offset => ({ value: document.querySelector('textarea').value,
      events: window.__s089.events.slice(offset), sent: window.__mesh.frames.filter(f => f.type === 'text' && f.direction === 'sent').length }), before.events);
    assert.ok(after.value.startsWith(before.value), 'English probe must append to the owned draft');
    const suffix = after.value.slice(before.value.length);
    restore.probe = { before, after, suffix, screenshot: await snapshot('ime-language-english-probe') };
    assert.match(suffix, /^[A-Za-z]+ *$/, 'Restoration must produce a Latin candidate, not Chinese');
    assert.equal(after.sent, before.sent); assert.ok(after.events.some(event => event.trusted && event.type === 'input'));
    await guardLanguageSwitch();
    await adb('shell', 'input', 'keyevent', ...Array(suffix.length).fill('67'));
    await wait(value => document.querySelector('textarea').value === value, before.value, 'remove only the owned English probe');
    restore.draftRestored = true; restore.verified = true;
    languageSwitch.phase = 'restored';
  };
  try {
    assert.equal(await adb('get-state'), 'device');
    report.device = { model: await adb('shell', 'getprop', 'ro.product.model'), android: await adb('shell', 'getprop', 'ro.build.version.release'),
      chrome: (await adb('shell', 'dumpsys', 'package', 'com.android.chrome')).match(/versionName=(\S+)/)?.[1] };
    backend = start(['scripts/verify/verify-transfer-rooms.mjs', '--android-room'], {
      readyPrefix: 'TRANSFER_ANDROID_ROOM ', replyPrefix: 'TRANSFER_ANDROID_PEER ',
      env: { ...process.env, TRANSFER_VERIFY_STATE_ROOT: stateRoot, TRANSFER_ANDROID_FILE_OBSERVER: '1' }, onRun: run => { report.backend = run; },
    });
    stage = 'backend'; const ready = await backend.ready(180000);
    report.observedScriptSha256 = ready.fileProduct.scriptSha256;
    await writeFile(readyPath, JSON.stringify(ready), { mode: 0o600 });
    driver = start(['scripts/verify/verify-transfer-rooms-android.mjs', out, readyPath]);
    await driver.ready(120000);
    // The tap observation is also needed for the initial join, before room refs exist.
    await read(observeUi);
    stage = 'theme'; originalTheme = await read(() => document.documentElement.dataset.theme); report.themeBefore = originalTheme;
    report.themeObservation = await setThemeThroughButton(theme);
    stage = 'join'; await tap('[data-action=join-shared]');
    await wait(() => document.querySelector('#transfer-app').dataset.connection === 'connected'
      && __mesh.pairs.length === 1 && __mesh.validChannels(__mesh.pairs[0].channels), null, 'native RTC room');
    await read(observeUi); await read(observeAndroidRoomExit);
    await wait(() => window.__productPeers().every(p => window.__catalogOwner().rtc.files.ready(p.memberId)), null, 'current v5 file handshake');
    await read(observeRoomOwners, 'ui'); await rotate(0); report.initial = await state();

    if (selected.includes('ime')) {
      stage = 'ime';
      const before = await state(); await tap('textarea');
      await until(async () => (await ime()).shown, 'native Chinese IME opens');
      report.ime = { before: await ime(), opening: await snapshot('ime-portrait-open') };
      const defaultPoints = { width: 1080, height: 2340, methodPattern: 'com\\.sohu\\.inputmethod\\.sogou\\.vivo/',
        points: { n: [750, 2070], i: [800, 1740], candidate: [140, 1575], enter: [980, 2245] } };
      const keyboard = pointsPath ? JSON.parse(await readFile(resolve(pointsPath), 'utf8')) : defaultPoints;
      assert.equal((await state()).viewport.landscape, false);
      assert.deepEqual(await physicalDimensions(false), { width: keyboard.width, height: keyboard.height }, 'Review changed physical keyboard geometry');
      assert.match(report.ime.before.method, new RegExp(keyboard.methodPattern), 'Review a changed input method');
      report.ime.keyboard = { ...keyboard, source: pointsPath ? 'explicit reviewed points' : 'S089 Sogou portrait QWERTY reference, checked by actual candidate/commit results' };
      for (const key of ['n', 'i', 'candidate', 'enter']) {
        const point = keyboard.points[key];
        assert.ok(Array.isArray(point) && point.length === 2 && point.every(Number.isFinite), 'Reviewed point required: ' + key);
        assert.ok(point[0] > 0 && point[0] < keyboard.width && point[1] > keyboard.height / 2 && point[1] < keyboard.height);
      }
      if (keyboard.switchLanguage !== undefined) assert.equal(typeof keyboard.switchLanguage.enabled, 'boolean');
      if (keyboard.switchLanguage?.enabled) {
        assert.ok(pointsPath, 'Language switching requires an explicit reviewed point file');
        const point = keyboard.switchLanguage.point;
        assert.ok(Array.isArray(point) && point.length === 2 && point.every(Number.isFinite));
        assert.ok(point[0] > 0 && point[0] < keyboard.width && point[1] > keyboard.height / 2 && point[1] < keyboard.height);
        languageSwitch = report.ime.languageSwitch = { phase: 'prepared', point, keyboard,
          method: report.ime.before.method, dimensions: { width: keyboard.width, height: keyboard.height },
          page: await read(() => ({ url: location.href, epoch: performance.timeOrigin })),
          boundary: 'Explicitly reviewed English-to-Chinese toggle; no default input method or system setting change' };
        languageSwitch.before = await guardLanguageSwitch();
        languageSwitch.eventsBefore = await read(() => window.__s089.events.length);
        languageSwitch.screenshotBefore = await snapshot('ime-language-before-chinese');
        languageSwitch.phase = 'switch-attempted';
        await command('nativeTap', { x: point[0], y: point[1] });
        languageSwitch.phase = 'switched';
        languageSwitch.after = await guardLanguageSwitch();
        languageSwitch.screenshotAfter = await snapshot('ime-language-after-chinese-toggle');
        languageSwitch.eventsAfter = await read(offset => window.__s089.events.slice(offset), languageSwitch.eventsBefore);
      }
      const keyboardTap = async key => {
        const point = keyboard.points[key];
        assert.ok(Array.isArray(point) && point.length === 2 && point.every(Number.isFinite));
        assert.ok(point[0] > 0 && point[0] < keyboard.width && point[1] > keyboard.height / 2 && point[1] < keyboard.height);
        if (languageSwitch) await guardLanguageSwitch();
        await command('nativeTap', { x: point[0], y: point[1] });
      };
      await keyboardTap('n'); await keyboardTap('i');
      report.ime.preedit = await snapshot('ime-native-preedit');
      const preedit = await state(); assert.equal(preedit.ownMessages, before.ownMessages);
      report.ime.preeditBoundary = { retainedComposer: preedit.draft === before.draft,
        domComposition: await read(() => window.__s089.events.some(e => e.trusted && (e.type.startsWith('composition') || e.isComposing))) };
      assert.ok(report.ime.preeditBoundary.retainedComposer || report.ime.preeditBoundary.domComposition,
        'Review the keyboard layout/language: the native key points did not retain Chinese preedit');
      // Sogou may keep preedit entirely in the native candidate bar. Never
      // invent DOM composition events to make that platform behavior uniform.
      await keyboardTap('enter');
      await settle();
      const afterPreeditEnter = await state();
      assert.equal(afterPreeditEnter.ownMessages, before.ownMessages);
      assert.equal(afterPreeditEnter.textFrames.length, before.textFrames.length);
      report.ime.preeditEnter = await snapshot('ime-preedit-enter-no-send');
      await keyboardTap('n'); await keyboardTap('i');
      const beforeCandidate = await read(() => ({ draft: document.querySelector('textarea').value, eventOffset: window.__s089.events.length }));
      report.ime.chineseCandidateBefore = await snapshot('ime-chinese-candidate-before-commit');
      await keyboardTap('candidate');
      await wait(previous => {
        const value = document.querySelector('textarea').value;
        return value !== previous && (value.match(/\p{Script=Han}/gu)?.length ?? 0) > (previous.match(/\p{Script=Han}/gu)?.length ?? 0);
      }, beforeCandidate.draft, 'actual Chinese candidate adds Han text to the composer');
      const committed = await state();
      report.ime.chineseCandidate = { before: beforeCandidate.draft, after: committed.draft,
        events: await read(offset => window.__s089.events.slice(offset), beforeCandidate.eventOffset),
        screenshot: await snapshot('ime-chinese-candidate-committed') };
      assert.ok(report.ime.chineseCandidate.events.some(event => event.trusted && event.type === 'input'));
      await adb('shell', 'input', 'keyevent', '66');
      await wait(() => document.querySelector('textarea').value.includes('\n'), null, 'coarse-pointer Enter inserts a line break');
      const afterEnter = await state(); assert.equal(afterEnter.ownMessages, before.ownMessages);
      assert.equal(afterEnter.textFrames.length, before.textFrames.length);
      report.ime.events = await read(() => window.__s089.events.filter(e => ['compositionstart', 'compositionupdate', 'compositionend', 'beforeinput', 'input', 'keydown', 'keyup'].includes(e.type)));
      assert.ok(report.ime.events.some(e => e.trusted && (e.keyCode === 229 || e.isComposing)), 'Native IME event evidence');
      assert.ok(report.ime.events.some(e => e.trusted && e.inputType === 'insertLineBreak'));
      report.ime.domCompositionObserved = report.ime.events.some(e => e.type.startsWith('composition') || e.isComposing);
      const inputGeometry = await geometry(['textarea', '[data-action=send]']); assertGeometry(inputGeometry);
      await snapshot('ime-portrait-enter'); await hideIme();
      await tap('[data-action=send]');
      await wait(count => document.querySelectorAll('[data-message-id].is-own').length === count + 1
        && !!document.querySelector('.is-own [data-receipt-ack=confirmed]'), before.ownMessages, 'one explicit send with target ACK');
      const sent = await state(); assert.equal(sent.textFrames.length, before.textFrames.length + 1); assert.equal(sent.draft, '');
      await hideIme(); check('Native Chinese candidate/Enter do not submit; one ADB Send produces one acknowledged message', { committed, afterEnter, sent, inputGeometry });
      await restoreImeLanguage(); await hideIme();
      await tap('textarea'); await adb('shell', 'input', 'text', 'S011_retained_native_draft'); await hideIme();
      const draft = (await state()).draft; assert.equal(draft, 'S011_retained_native_draft');
      await rotate(1); assert.ok((await state()).viewport.height < 400, 'Actual short landscape viewport');
      const shortGeometry = await geometry(['textarea', '[data-action=send]', '.transfer-chat-bar [data-action=exit]']); assertGeometry(shortGeometry);
      await tap('textarea'); await until(async () => (await ime()).shown, 'landscape IME opens');
      report.ime.landscape = await snapshot('ime-landscape-open');
      const landscapeInput = await geometry(['textarea', '[data-action=send]']); assertGeometry(landscapeInput);
      assert.equal((await state()).draft, draft); await hideIme(); await rotate(0);
      check('Portrait and short landscape IME preserve the native draft and reachable composer', { shortGeometry, landscapeInput });
    }

    if (selected.includes('panels')) {
      stage = 'panels';
      // A native send gives the phone its own exact receipt trigger.
      if (!(await state()).ownMessages) {
        await tap('textarea'); await adb('shell', 'input', 'text', 'S011_native_ui_receipt'); await hideIme(); await tap('[data-action=send]');
        await wait(() => !!document.querySelector('.is-own [data-receipt-ack=confirmed]'), null, 'native receipt source'); await hideIme();
      }
      const receipt = '.is-own [data-receipt-trigger]';
      await tap(receipt); await wait(() => !!document.querySelector('[data-receipt-details]:popover-open'), null, 'receipt opens');
      await snapshot('panels-receipt-portrait'); await tap(receipt);
      await wait(() => !document.querySelector('[data-receipt-details]:popover-open'), null, 'second native receipt tap closes');
      for (let index = 0; index < 10; index++) await peer('send', { text: 'S011 UI reading ' + index + '\n' + 'Native panel actions keep this reading anchor.\n'.repeat(3) });
      await wait(() => document.querySelectorAll('[data-message-id]').length >= 11, null, 'real reading history');
      const stream = await read(() => { const r = document.querySelector('[data-message-stream]').getBoundingClientRect(); return { x: r.x + r.width / 2, y1: r.y + r.height * 0.25, y2: r.y + r.height * 0.75 }; });
      await command('nativeSwipeCss', { x1: stream.x, y1: stream.y1, x2: stream.x, y2: stream.y2, durationMs: 600 });
      await wait(() => { const s = document.querySelector('[data-message-stream]'); return s.scrollTop > 1 && s.scrollHeight - s.scrollTop - s.clientHeight > 20; }, null, 'physical swipe establishes a historical reading position');
      for (const panel of [
        { name: 'language', trigger: '.transfer-chat-bar [data-action=language]', id: 'transfer-language-title' },
        { name: 'members', trigger: '.transfer-chat-bar [data-action=members]', id: 'transfer-member-title' },
        { name: 'attachments', trigger: '[data-action=attach]', id: 'transfer-attachment-title' },
      ]) {
        const before = await state(); await tap(panel.trigger);
        await wait(id => document.querySelector('dialog[open]')?.getAttribute('aria-labelledby') === id, panel.id, 'current ' + panel.name + ' panel');
        await snapshot('panels-' + panel.name + '-portrait');
        await closePanel(); const after = await state(); retainRoom(before, after);
        assert.ok(after.focus.visible && after.focus.hit, 'Panel return focus is visible and hittable');
        check('ADB ' + panel.name + ' panel and native Back retain room, draft and reading anchor', { before, after });
      }
      const beforeRename = await state(); await tap('.transfer-chat-bar [data-action=members]');
      await wait(() => !!document.querySelector('dialog[open] [data-action=edit-name]'), null, 'member nickname trigger');
      await tap('dialog[open] [data-action=edit-name]');
      await until(async () => (await ime()).shown, 'member rename opens native IME');
      const owner = (await state()).panelOwner;
      await snapshot('panels-members-ime'); await command('panelBack', { imeVisible: true });
      await until(async () => !(await ime()).shown, 'first Back hides IME');
      assert.equal((await state()).panel, 'transfer-member-title'); assert.deepEqual((await state()).panelOwner, owner);
      await command('panelBack', { imeVisible: false });
      await wait(() => !document.querySelector('dialog[open]') && !history.state?.__rsTransferPanel?.panel, null, 'second Back closes member panel');
      await rememberFullViewport(); retainRoom(beforeRename, await state());
      check('First physical Back hides the member IME; second Back closes the same owned panel', { beforeRename, after: await state() });
      const messageSelector = await read(() => {
        const stream = document.querySelector('[data-message-stream]').getBoundingClientRect();
        const row = [...document.querySelectorAll('[data-message-id]')].find(row => { const r = row.getBoundingClientRect(); return r.top >= stream.top && r.bottom <= stream.bottom && row.querySelector('.transfer-message-text'); });
        if (!row) throw Error('No complete message in the native reading viewport');
        return '[data-message-id=' + JSON.stringify(row.dataset.messageId) + ']';
      });
      await tap(messageSelector + ' .transfer-message-text');
      await wait(selector => document.querySelector(selector)?.dataset.messageActionsOpen !== undefined, messageSelector, 'native text tap opens its action bar');
      const messageBefore = await state(); await tap(messageSelector + ' [data-action=message-more]');
      await wait(() => document.querySelector('dialog[open]')?.getAttribute('aria-labelledby') === 'transfer-message-menu-title', null, 'message more');
      await snapshot('panels-message-more'); await closePanel(); retainRoom(messageBefore, await state());
      assert.ok((await state()).focus.visible && (await state()).focus.hit);
      check('Native message more and Back preserve its visible trigger and reading anchor', await state());
      // Open the narrow language panel before rotating, as the wide header uses
      // direct language segments. Both actual wide segments and the retained
      // short-screen panel are measured, without making up a hidden trigger.
      await tap('.transfer-chat-bar [data-action=language]'); await rotate(1);
      const shortPanel = await geometry(['dialog[open] [data-action=close-dialog]', 'dialog[open] [data-language]']); assertGeometry(shortPanel);
      await snapshot('panels-language-landscape'); await closePanel();
      const shortHeader = await geometry(['.transfer-chat-bar [data-language]', '.transfer-chat-bar [data-action=members]', '.transfer-chat-bar [data-action=share]', '.transfer-chat-bar [data-action=exit]']); assertGeometry(shortHeader);
      for (const item of [
        { trigger: '.transfer-chat-bar [data-action=members]', id: 'transfer-member-title', name: 'members' },
        { trigger: '[data-action=attach]', id: 'transfer-attachment-title', name: 'attachments' },
      ]) {
        await tap(item.trigger); await wait(id => document.querySelector('dialog[open]')?.getAttribute('aria-labelledby') === id, item.id, 'short ' + item.name);
        await snapshot('panels-' + item.name + '-landscape'); await closePanel();
      }
      await rotate(0); check('Actual short landscape retains the language panel and exposes current header controls', { shortPanel, shortHeader });
    }

    if (selected.includes('protection')) {
      stage = 'protection'; await hideIme();
      if (await read(() => !document.querySelector('[data-action=latest]').hidden)) { await tap('[data-action=latest]'); await hideIme(); }
      const batch = await peer('send-files', { count: 1 }); const source = batch.files[0];
      await wait(id => window.__catalogOwner().fileReceiver.records().some(r => r.source.sourceId === id), source.sourceId, 'real v5 source');
      const row = await read(id => { const m = window.__catalogOwner().view.messages.find(m => m.file?.sourceId === id && m.file.direction === 'receive'); return '[data-message-id=' + JSON.stringify(m.id) + ']'; }, source.sourceId);
      // A connected room owns its real control-channel budget even when no
      // file I/O is active. Cancellation must return to this measured baseline;
      // only final room disposal can require the entire page budget to be zero.
      const resources = () => read(() => {
        if (!window.__catalogSlots && (window.__catalogCounters.sinks !== 0 || document.querySelectorAll('iframe').length !== 0))
          throw Error('Missing slot observation after download resources were created');
        return { bytes: window.__catalogResources.usedBytes,
        busySlots: (window.__catalogSlots?.() ?? []).filter(slot => slot.busy).length,
        requests: window.__catalogOwner().requestActivity.size,
        activities: window.__catalogOwner().fileActivity.size,
        protecting: window.__downloadProbe.beforeUnload.size };
      });
      const baseline = await resources();
      assert.equal(baseline.protecting, 0); assert.equal(baseline.busySlots, 0);
      await read(holdProductWriteSettlement);
      await tap(row + ' [aria-label="接收文件"]');
      await wait(() => !!window.__releaseMultiWrite, null, 'actual native write result retained');
      const before = await state(); assert.equal(before.protecting, 1);
      report.protection = { source, baseline, before, reload: await command('cancelReload') };
      retainRoom(before, await state()); assert.equal((await state()).protecting, 1);
      // Chrome's native download banner can cover the site navigation without
      // affecting visualViewport or DOM hit testing. Observe its actual window
      // and wait for it to disappear; do not dismiss or alter the download.
      const hierarchyPath = '/data/local/tmp/transfer-ui-banner-' + process.pid + '.xml';
      report.protection.nativeNavigationSurface = [];
      try {
        await snapshot('protected-before-native-navigation');
        await until(async () => {
          await adb('shell', 'uiautomator', 'dump', hierarchyPath);
          const xml = await adb('shell', 'cat', hierarchyPath);
          const windows = await adb('shell', 'dumpsys', 'window');
          const banner = /正在下载|个文件已下载完毕|项下载失败|下载等待处理|message_banner|message_container/.test(xml);
          const focus = windows.split('\n').find(line => /mCurrentFocus=/.test(line));
          const sample = { at: new Date().toISOString(), banner, focus, keyguard: /isKeyguardShowing=true/.test(windows) };
          report.protection.nativeNavigationSurface.push(sample);
          await writeFile(join(out, 'protected-native-navigation-' + report.protection.nativeNavigationSurface.length + '.xml'), xml);
          return !banner && /com\.android\.chrome/.test(focus ?? '') && !sample.keyguard;
        }, 'Chrome download banner naturally leaves the navigation target', 20000);
      } finally { await adb('shell', 'rm', hierarchyPath); }
      await command('exitDialogObservation', { active: true });
      await tap('.nav a.mark[href="/"]');
      const dialogs = await command('exitDialogObservation');
      assert.equal(dialogs.length, 1); assert.equal(dialogs[0].type, 'confirm');
      retainRoom(before, await state()); assert.equal((await state()).protecting, 1);
      report.protection.navigation = { dialogs, after: await state() };
      await snapshot('protected-navigation-retained');
      check('Real active write retains native refresh and ADB site-navigation protection', report.protection);
      // End the retained write before unrelated system UI can consume a real
      // product timeout. The direct-exit matrix separately covers pending I/O.
      await tap(row + ' [aria-label="取消接收"]');
      await read(() => window.__releaseMultiWrite());
      await until(async () => {
        const current = await resources();
        return Object.keys(baseline).every(key => current[key] === baseline[key]);
      }, 'cancelled write returns to the connected-room resource baseline');
      report.protection.afterCancellation = await resources();
      assert.deepEqual(report.protection.afterCancellation, baseline);
    }

    if (selected.includes('share')) {
      stage = 'share'; await rotate(0); await hideIme();
      // Exercise the actual fallback panel with explicit API-boundary failure.
      // This is separate from the native share attempt below.
      await read(() => {
        const share = Object.getOwnPropertyDescriptor(navigator, 'share'), clipboard = navigator.clipboard;
        const write = Object.getOwnPropertyDescriptor(clipboard, 'writeText');
        window.__androidUiRestoreShare = () => { if (share) Object.defineProperty(navigator, 'share', share); else delete navigator.share;
          if (write) Object.defineProperty(clipboard, 'writeText', write); else delete clipboard.writeText; };
        Object.defineProperty(navigator, 'share', { configurable: true, value: undefined });
        Object.defineProperty(clipboard, 'writeText', { configurable: true, value: () => Promise.reject(new DOMException('Controlled share fallback', 'NotAllowedError')) });
      });
      const before = await state();
      try {
        await tap('.transfer-chat-bar [data-action=share]');
        await wait(() => document.querySelector('dialog[open]')?.getAttribute('aria-labelledby') === 'transfer-share-title', null, 'actual share fallback panel');
        const fallback = await read(() => { const input = document.querySelector('[data-share-fallback] input'); return { value: input.value, selected: input.selectionStart === 0 && input.selectionEnd === input.value.length, focused: document.activeElement === input }; });
        assert.ok(fallback.focused && fallback.selected); await snapshot('panels-share-fallback');
        await closePanel(); retainRoom(before, await state());
        check('ADB share fallback panel selects its link and restores header focus after native Back', { fallback, boundary: 'Explicit missing share API and NotAllowedError from clipboard' });
      } finally { await read(() => window.__androidUiRestoreShare?.()); }
      const nativeBefore = await state();
      await read(() => {
        const original = navigator.share, descriptor = Object.getOwnPropertyDescriptor(navigator, 'share');
        window.__androidUiNativeShare = { supported: typeof original === 'function' };
        if (typeof original !== 'function') return;
        Object.defineProperty(navigator, 'share', { configurable: true, value: async function(payload) {
          Object.assign(window.__androidUiNativeShare, { payload, active: navigator.userActivation.isActive, state: 'pending' });
          try { const result = await Reflect.apply(original, this, [payload]); window.__androidUiNativeShare.state = 'resolved'; return result; }
          catch (error) { Object.assign(window.__androidUiNativeShare, { state: 'rejected', error: error.name }); throw error; }
        } });
        window.__androidUiRestoreNativeShare = () => { if (descriptor) Object.defineProperty(navigator, 'share', descriptor); else delete navigator.share; };
      });
      await tap('.transfer-chat-bar [data-action=share]');
      let nativeSurface;
      report.nativeShareSamples = [];
      try {
        nativeSurface = await until(async () => {
          const [windows, activity] = await Promise.all([
            adb('shell', 'dumpsys', 'window'), adb('shell', 'dumpsys', 'activity', 'top'),
          ]);
          const focus = windows.split('\n').find(line => /mCurrentFocus=/.test(line)) ?? '';
          const call = await read(() => window.__androidUiNativeShare);
          const surface = call.state === 'pending' && call.active && call.payload?.url === nativeBefore.url
            ? findNativeAndroidShareSurface(focus, activity) : null;
          report.nativeShareSamples.push({ at: new Date().toISOString(), focus, surface, call });
          return surface;
        }, 'native share surface', 6000);
      } catch {
        report.limitations.push('No recognized Android chooser or Chrome share sheet was observed. The original Promise/payload, native samples and screenshot are retained for review.');
      }
      report.share = { nativeSurface: nativeSurface || null, observation: await read(() => window.__androidUiNativeShare),
        snapshot: await nativeScreenshot('share-native-observation') };
      if (nativeSurface) {
        await adb('shell', 'input', 'keyevent', '4');
        await wait(() => window.__androidUiNativeShare.state !== 'pending', null, 'native share Back settles the original call');
        report.share.after = await read(() => window.__androidUiNativeShare);
        assert.equal(report.share.after.error, 'AbortError'); retainRoom(nativeBefore, await state());
        check('Native Android or Chrome share surface cancels through physical Back and retains the room', report.share);
      } else if (report.share.observation.state === 'pending') {
        assert.equal(await read(() => location.href), nativeBefore.url);
        report.share.backWithoutObservedChooser = { before: await read(() => ({ focused: document.hasFocus(), share: window.__androidUiNativeShare })) };
        await adb('shell', 'input', 'keyevent', '4');
        await wait(() => window.__androidUiNativeShare.state !== 'pending', null, 'physical Back settles pending native share');
        report.share.backWithoutObservedChooser.after = await read(() => ({ url: location.href, focused: document.hasFocus(), share: window.__androidUiNativeShare }));
        assert.equal(report.share.backWithoutObservedChooser.after.share.error, 'AbortError');
        retainRoom(nativeBefore, await state());
        check('Physical Back cancels the original share call without changing the room; chooser appearance remains unverified', report.share.backWithoutObservedChooser);
      }
      await read(() => window.__androidUiRestoreNativeShare?.());
    }

    stage = 'exit'; await hideIme();
    if ((await state()).panel) await closePanel();
    const exitBefore = await state(); await command('exitDialogObservation', { active: true });
    await tap('.transfer-chat-bar [data-action=exit]');
    await wait(() => document.querySelector('#transfer-app').dataset.screen === 'lobby'
      && window.__mesh.pairs.every(p => p.pc.connectionState === 'closed'), null, 'single native direct exit');
    assert.deepEqual(await command('exitDialogObservation'), []);
    const exit = await read(() => window.__androidExit);
    assert.deepEqual(exit, { leaves: 1, pagehide: 0, swaps: 0, clicks: [{ trusted: true, active: true }], appConfirmations: 0 });
    await wait(() => ['sender', 'receiver', 'rtc'].every(key => window.__roomOwnerSamples.ui().disposals[key]?.state === 'complete'), null, 'original room owners finish');
    const owners = await read(() => window.__roomOwnerSamples.ui()); assertReleasedOwners([owners]);
    report.exit = { before: exitBefore, exit, owners };
    await snapshot('ui-direct-exit');
    stage = 'restore-theme'; await restoreTheme();
    report.inputs = await read(() => window.__androidUi.inputs); report.peer = await peer('status');
    assert.deepEqual(report.peer.errors, []); assert.deepEqual(report.peer.pageErrors, []);
    report.passed = true;
  } catch (error) {
    report.passed = false; report.failure = { stage, message: error.message, stack: error.stack }; console.error(stage, error);
    if (driver) {
      try { report.failureState = await state(); } catch {}
      try { report.failureInputs = await read(() => ({ inputs: window.__androidUi.inputs, lastTap: window.__androidUi.lastTap,
        focused: document.hasFocus(), visibility: document.visibilityState })); } catch {}
      try { await snapshot('ui-failure'); } catch {}
    }
  } finally {
    if (driver) {
      try { await restoreImeLanguage(); }
      catch (error) { report.cleanup.imeLanguageError = error.message; report.passed = false; }
      try { await read(() => { window.__releaseMultiWrite?.(); window.__androidUiRestoreShare?.(); window.__androidUiRestoreNativeShare?.(); }); }
      catch (error) { report.cleanup.releaseError = error.message; }
      try { await restoreTheme(); }
      catch (error) { report.cleanup.themeError = error.message; report.passed = false; }
      try { report.cleanup.driver = await driver.finish({ op: 'finish', passed: report.passed, review: 'Current v5 physical Android UI, native IME and protected navigation' }, 60000); }
      catch (error) { report.cleanup.driverError = error.message; }
    }
    if (backend) {
      try { report.cleanup.backend = await backend.finish({ op: 'finish' }, 60000); }
      catch (error) { report.cleanup.backendError = error.message; }
    }
    if (!backend || report.cleanup.backend?.code === 0) { await rm(stateRoot, { recursive: true, force: true }); report.cleanup.stateRootRemoved = true; }
    await rm(readyPath, { force: true }); report.cleanup.readyFileRemoved = true;
    if (driver && (report.cleanup.driver?.code !== 0 || report.cleanup.driver?.finished?.passed !== true)) report.passed = false;
    if (backend && report.cleanup.backend?.code !== 0) report.passed = false;
    if (report.cleanup.releaseError || report.cleanup.driverError || report.cleanup.backendError || report.cleanup.themeError || report.cleanup.imeLanguageError) report.passed = false;
    report.finishedAt = new Date().toISOString();
    if (driver) await writeFile(join(out, 'driver.log'), driver.log);
    if (backend) await writeFile(join(out, 'backend.log'), backend.log);
    await writeFile(join(out, 'ui-report.json'), JSON.stringify(report, null, 2) + '\n');
    console.log(JSON.stringify({ passed: report.passed, checks: report.checks.length, limitations: report.limitations, out, failure: report.failure }));
    process.exitCode = report.passed ? 0 : 1;
  }
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await verifyAndroidUi();

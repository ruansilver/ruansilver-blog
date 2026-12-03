import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

const ROOT = '#transfer-app';
const SHARE = ROOT + ' .transfer-chat-bar [data-action=share]';
const SHARE_FALLBACK = ROOT + ' dialog[open][aria-labelledby="transfer-share-title"]';
const ATTACH = ROOT + ' [data-action=attach]';
const PANEL = ROOT + ' dialog[open].transfer-attachment-dialog';
const CHROME = /com\.android\.chrome\//;
const SHARE_SHEET = /ChooserActivity|ResolverActivity|Share(?:Sheet|Chooser|Activity)/i;
const PICKER = /DocumentsUI|DocumentsActivity|Picker|ChooserActivity|ResolverActivity|GetContent|Gallery|Album|选择图片|摄像头|浏览|文件|相册/i;
const CAMERA = /Camera|Capture/i;

function installIntentProbe() {
  const root = document.querySelector('#transfer-app');
  const clipboard = navigator.clipboard;
  const share = navigator.share;
  const writeText = clipboard.writeText;
  const shareDescriptor = Object.getOwnPropertyDescriptor(navigator, 'share');
  const writeDescriptor = Object.getOwnPropertyDescriptor(clipboard, 'writeText');
  const listeners = new AbortController();
  const options = { capture: true, signal: listeners.signal };
  const trace = { shares: [], writes: [], clicks: [], inputs: [], shareButton: root.querySelector('.transfer-chat-bar [data-action=share]'), denyClipboard: false };
  Object.defineProperty(navigator, 'share', { configurable: true, value: async function (payload) {
    const entry = { ...payload, activated: navigator.userActivation.isActive };
    trace.shares.push(entry);
    try {
      const result = await Reflect.apply(share, this, [payload]);
      entry.settled = 'resolved';
      return result;
    } catch (error) {
      entry.settled = error.name;
      throw error;
    }
  } });
  Object.defineProperty(clipboard, 'writeText', { configurable: true, value: async function (text) {
    const entry = { text, activated: navigator.userActivation.isActive, controlled: trace.denyClipboard };
    trace.writes.push(entry);
    try {
      if (trace.denyClipboard) throw new DOMException('Verification capability denial', 'NotAllowedError');
      const result = await Reflect.apply(writeText, this, [text]);
      entry.settled = 'resolved';
      return result;
    } catch (error) {
      entry.settled = error.name;
      throw error;
    }
  } });
  root.addEventListener('click', event => {
    const button = event.target.closest?.('button');
    if (button?.dataset.action === 'share' || button?.dataset.attachment) {
      trace.clicks.push({ kind: button.dataset.attachment ?? 'share', trusted: event.isTrusted,
        activated: navigator.userActivation.isActive, focused: document.activeElement === button });
    }
  }, options);
  for (const type of ['click', 'cancel', 'change']) {
    root.addEventListener(type, event => {
      const input = event.target;
      if (!input.matches?.('[data-file-input]')) return;
      trace.inputs.push({ type, kind: input.dataset.fileInput, trusted: event.isTrusted,
        activated: navigator.userActivation.isActive, files: input.files.length,
        accept: input.accept, capture: input.getAttribute('capture'), multiple: input.multiple });
    }, options);
  }
  trace.restore = () => {
    listeners.abort();
    if (shareDescriptor) Object.defineProperty(navigator, 'share', shareDescriptor);
    else delete navigator.share;
    if (writeDescriptor) Object.defineProperty(clipboard, 'writeText', writeDescriptor);
    else delete clipboard.writeText;
    delete window.__s091Intents;
  };
  window.__s091Intents = trace;
  return typeof share === 'function' && typeof writeText === 'function';
}

function readIntentProbe() {
  const root = document.querySelector('#transfer-app');
  const trace = window.__s091Intents;
  if (!root || !trace) return { error: 'transfer intent probe lost its page root' };
  const share = root.querySelector('.transfer-chat-bar [data-action=share]');
  const fallback = root.querySelector('dialog[open][aria-labelledby="transfer-share-title"]');
  const feedback = root.querySelector('.transfer-chat-bar [data-action-feedback]');
  const link = fallback?.querySelector('[data-share-fallback] input[readonly]');
  const active = document.activeElement;
  return { shares: trace.shares, writes: trace.writes, clicks: trace.clicks, inputs: trace.inputs,
    owner: history.state?.__rsTransferPanel, sameShare: !!share && share === trace.shareButton,
    shareFocus: active === share && active.checkVisibility(), fallbackOpen: !!fallback,
    roomMoreCount: root.querySelectorAll('.transfer-chat-bar [data-action=more]').length,
    focus: active?.dataset.action ?? active?.getAttribute('aria-label') ?? active?.tagName,
    attachmentFocus: active === root.querySelector('[data-action=attach]') && active.checkVisibility(),
    locked: document.documentElement.classList.contains('rs-lock'), busy: share?.getAttribute('aria-busy'),
    shareDisabled: share?.disabled, hasDialog: !!root.querySelector('dialog[open]'),
    feedback: feedback && !feedback.hidden ? feedback.textContent ?? '' : '',
    pending: [...root.querySelectorAll('[data-pending-files] [data-remove-file]')].map(row => row.dataset.removeFile),
    inputFiles: [...root.querySelectorAll('[data-file-input]')].map(input => input.files.length),
    fallback: link && { value: link.value, focused: active === link, start: link.selectionStart, end: link.selectionEnd },
  };
}

export async function verifyIntents({ evaluate, call, touch, snapshot, wait, command, adb, nativeScreenshot, report, retained, probe }) {
  const evidence = report.intents = { share: [], attachments: [] };
  // The tester can provide a point on the backdrop after reviewing the Back-run screenshot.
  const backdrop = process.env.TRANSFER_ANDROID_SHARE_BACKDROP?.match(/^(\d+),(\d+)$/);
  assert.ok(!process.env.TRANSFER_ANDROID_SHARE_BACKDROP || backdrop, 'share backdrop must be x,y in device pixels');
  const read = () => call(readIntentProbe);
  const pointFor = selector => call(async selector => {
    const element = document.querySelector(selector);
    if (!element) return null;
    const dialog = element.closest('dialog[open]');
    if (dialog) await Promise.all(dialog.getAnimations().map(animation => animation.finished.catch(() => {})));
    const rect = element.getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  }, selector);
  const nativeTap = async selector => {
    const point = await pointFor(selector);
    assert.ok(point, 'native tap target missing: ' + selector);
    return command('nativeTapCss', point);
  };
  const locate = selector => 'document.querySelector(' + JSON.stringify(selector) + ')';
  const output = result => typeof result === 'string' ? result : String(result.stdout ?? '');
  async function foreground() {
    const [windows, activities] = await Promise.all([
      adb('shell', 'dumpsys', 'window'), adb('shell', 'dumpsys', 'activity', 'activities'),
    ]);
    return {
      focus: output(windows).split('\n').find(line => /\bmCurrentFocus=Window\{/.test(line))?.trim() ?? '',
      resumed: output(activities).split('\n').filter(line => /\b(?:mResumedActivity|topResumedActivity)\s*[:=]\s*ActivityRecord\{/.test(line)).map(line => line.trim()),
    };
  }
  async function waitForeground(predicate, label, uiPattern) {
    const end = Date.now() + 12000;
    let state;
    do {
      state = await foreground();
      if (predicate(state)) return state;
      if (uiPattern) {
        const ui = output(await adb('shell', 'uiautomator', 'dump', '/dev/tty').catch(() => ''));
        if (uiPattern.test(ui)) return { ...state, ui: ui.slice(-8000) };
      }
      await delay(180);
    } while (Date.now() < end);
    assert.fail(label + ': ' + JSON.stringify(state));
  }
  async function captureNative(name, chrome, pattern) {
    const observation = { initialScreenshot: await nativeScreenshot(name),
      initialPage: await read(), foregroundSamples: [] };
    for (let index = 0; index < 3; index++) {
      observation.foregroundSamples.push(await foreground());
      if (index < 2) await delay(180);
    }
    if (pattern === PICKER && observation.initialPage.inputs?.some(input => input.type === 'click')) {
      observation.surface = { focus: chrome.focus, overlay: 'Android picker screenshot with Chrome window focus retained' };
      return observation;
    }
    try {
      const surface = await waitForeground(state => state.focus && state.focus !== chrome.focus
        && pattern.test([state.focus, ...state.resumed].join(' ')), name, pattern === PICKER ? PICKER : undefined);
      observation.surface = surface;
    } catch (error) {
      observation.finalScreenshot = await nativeScreenshot(name + '-timeout');
      observation.finalPage = await read().catch(readError => ({ error: readError.message }));
      observation.foregroundAtTimeout = await foreground();
      observation.timeout = error.message;
      throw Object.assign(new Error(name + ': ' + JSON.stringify(observation)), { cause: error, observation });
    }
    const recent = output(await adb('shell', 'logcat', '-d', '-t', '75', '-s', 'ActivityTaskManager:I', 'ActivityManager:I'));
    const actions = recent.split('\n').filter(line => /\bSTART\b/.test(line) && pattern.test(line))
      .map(line => line.match(/\b(?:act|typ|cmp)=[^ }]+/g) ?? []).filter(fields => fields.length).slice(-4);
    observation.actions = actions;
    return observation;
  }
  function confirmShareContext(before, after, fallback = false) {
    assert.ok(after.sameShare, JSON.stringify(after));
    assert.equal(after.roomMoreCount, 0);
    assert.equal(after.hasDialog, fallback);
    assert.equal(after.fallbackOpen, fallback);
    assert.equal(after.locked, fallback);
    if (fallback) {
      assert.equal(after.owner?.panel, true);
      assert.equal(after.fallback?.focused, true);
    } else {
      assert.ok(after.shareFocus);
      assert.deepEqual(after.owner, before.owner);
    }
    assert.equal(after.busy, null);
    assert.equal(after.shareDisabled, false);
    assert.deepEqual(after.pending, before.pending);
  }
  function clicked(state, kind) {
    const click = state.clicks.at(-1);
    assert.equal(click?.kind, kind);
    assert.ok(click.trusted && click.activated, JSON.stringify(click));
  }

  const installed = await call(installIntentProbe);
  try {
    assert.ok(installed, 'Android native share and clipboard APIs are required');
    const initial = await probe();
    const roomLink = new URL('/transfer/', initial.url);
    roomLink.searchParams.set('room', new URL(initial.url).searchParams.get('room') ?? '');
    assert.match(roomLink.searchParams.get('room'), /^\d{6}$/);
    const chrome = await waitForeground(state => CHROME.test(state.focus), 'owned Chrome before native launch');
    await wait('!!' + locate(SHARE));
    const header = await read();
    assert.equal(header.roomMoreCount, 0);
    assert.equal(header.hasDialog, false);
    if (!backdrop) evidence.shareBackdrop = 'Review share-back-native.png to identify an empty backdrop point.';
    evidence.nativeShareSkipped = process.env.TRANSFER_ANDROID_SKIP_NATIVE_SHARE === '1';
    for (const method of process.env.TRANSFER_ANDROID_SKIP_NATIVE_SHARE === '1' ? [] : backdrop ? ['back', 'outside'] : ['back']) {
      const beforeRoom = await probe();
      const before = await read();
      const entry = { method, beforeRoom, before };
      evidence.share.push(entry);
      await nativeTap(SHARE);
      entry.native = await captureNative('share-' + method + '-native', chrome, SHARE_SHEET)
        .catch(error => { entry.native = error.observation; throw error; });
      if (method === 'outside') {
        const size = output(await adb('shell', 'wm', 'size'));
        const dimensions = [...size.matchAll(/(\d+)x(\d+)/g)].at(-1);
        assert.ok(dimensions && +dimensions[2] > +dimensions[1]
          && +backdrop[1] > 0 && +backdrop[1] < +dimensions[1] && +backdrop[2] > 0 && +backdrop[2] < +dimensions[2] / 3,
        'outside dismissal requires a reviewed point in the upper third of the portrait screen');
        entry.dismissal = { x: +backdrop[1], y: +backdrop[2] };
        await command('nativeScreenTap', entry.dismissal);
      } else {
        entry.dismissal = { nativeKeyCode: 4 };
        await adb('shell', 'input', 'keyevent', '4');
      }
      entry.returned = await waitForeground(state => state.focus === chrome.focus, 'Chrome after share ' + method);
      await wait('!!window.__s091Intents.shares.at(-1)?.settled && !' + locate(SHARE) + '?.disabled');
      entry.afterRoom = await probe();
      const after = entry.after = await read();
      retained(beforeRoom, entry.afterRoom);
      confirmShareContext(before, after);
      clicked(after, 'share');
      assert.equal(after.shares.length, before.shares.length + 1);
      assert.deepEqual(after.shares.at(-1), { title: 'Transfer 房间 ' + roomLink.searchParams.get('room'),
        url: roomLink.href, activated: true, settled: 'AbortError' });
      assert.equal(after.writes.length, before.writes.length);
      assert.equal(after.feedback, '');
      assert.equal(after.fallback ?? null, null);
      await snapshot('share-' + method + '-returned');
    }

    if (process.env.TRANSFER_ANDROID_SKIP_SHARE !== '1') {
      await call(() => Object.defineProperty(navigator, 'share', { configurable: true, value: undefined }) && true);
      assert.equal(await evaluate('typeof navigator.share'), 'undefined');
      for (const denied of [false, true]) {
      await call(value => { window.__s091Intents.denyClipboard = value; }, denied);
      const beforeRoom = await probe();
      const before = await read();
      const entry = { method: denied ? 'missing-share-clipboard-denied' : 'missing-share-native-clipboard', beforeRoom, before };
      evidence.share.push(entry);
      await nativeTap(SHARE);
      await wait('window.__s091Intents.writes.length > ' + before.writes.length + ' && !!window.__s091Intents.writes.at(-1)?.settled && !' + locate(SHARE) + '?.disabled');
      const after = entry.after = await read();
      entry.afterRoom = await probe();
      retained(beforeRoom, entry.afterRoom);
      confirmShareContext(before, after, denied);
      clicked(after, 'share');
      assert.equal(after.shares.length, before.shares.length);
      assert.equal(after.writes.length, before.writes.length + 1);
      assert.deepEqual(after.writes.at(-1), { text: roomLink.href, activated: true, controlled: denied,
        settled: denied ? 'NotAllowedError' : 'resolved' });
      if (denied) {
        assert.deepEqual(after.fallback, { value: roomLink.href, focused: true, start: 0, end: roomLink.href.length });
      } else {
        assert.equal(after.feedback, '房间链接已复制');
        assert.equal(after.fallback ?? null, null);
      }
        await snapshot('share-' + entry.method);
        if (denied) {
          await touch(SHARE_FALLBACK + ' [data-action=close-dialog]');
          await wait('!' + locate(SHARE_FALLBACK) + ' && !history.state?.__rsTransferPanel?.panel');
          const closed = entry.closed = await read();
          assert.ok(closed.sameShare && closed.shareFocus && !closed.locked && !closed.hasDialog);
          assert.equal(closed.owner?.id, after.owner.id);
          assert.equal(closed.owner?.panel, false);
        }
      }
    }
    assert.equal((await read()).hasDialog, false);

    for (const { kind, accept, capture, multiple, surface } of [
      { kind: 'file', accept: '', capture: null, multiple: true, surface: PICKER },
      { kind: 'album', accept: 'image/*', capture: null, multiple: true, surface: PICKER },
      { kind: 'camera', accept: 'image/*', capture: 'environment', multiple: false, surface: CAMERA },
    ]) {
      await touch(ATTACH);
      await wait('!!' + locate(PANEL) + ' && !!history.state?.__rsTransferPanel?.panel');
      const beforeRoom = await probe();
      const before = await read();
      const entry = { kind, beforeRoom, before };
      evidence.attachments.push(entry);
      const beforeChrome = await waitForeground(state => CHROME.test(state.focus), 'Chrome before ' + kind);
      await nativeTap(PANEL + ' [data-attachment=' + kind + ']');
      entry.native = await captureNative('attachment-' + kind + '-native', beforeChrome, surface);
      await adb('shell', 'input', 'keyevent', '4');
      entry.returned = await waitForeground(state => state.focus === beforeChrome.focus, 'Chrome after attachment ' + kind);
      await wait('!history.state?.__rsTransferPanel?.panel && !' + locate(PANEL));
      entry.afterRoom = await probe();
      const after = entry.after = await read();
      retained(beforeRoom, entry.afterRoom);
      clicked(after, kind);
      assert.ok(after.attachmentFocus && !after.hasDialog && !after.locked, JSON.stringify(after));
      assert.equal(after.owner?.id, before.owner.id);
      assert.equal(after.owner?.panel, false);
      assert.deepEqual(after.pending, before.pending);
      assert.deepEqual(after.inputFiles, [0, 0, 0]);
      const inputEvents = after.inputs.slice(before.inputs.length);
      assert.equal(inputEvents.filter(event => event.type === 'click').length, 1);
      assert.ok(inputEvents.every(event => event.kind === kind && event.type !== 'change' && event.files === 0));
      assert.deepEqual(inputEvents.find(event => event.type === 'click'), { type: 'click', kind, trusted: false,
        activated: true, files: 0, accept, capture, multiple });
      await snapshot('attachment-' + kind + '-returned');
    }
  } finally {
    await call(() => window.__s091Intents?.restore());
  }
}

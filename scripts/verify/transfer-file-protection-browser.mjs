import { exitTransferRoom, readTransferRoomCode } from './transfer-room-controls.mjs';
import assert from 'node:assert/strict';
import path from 'node:path';
import { writeFile } from 'node:fs/promises';
import { chromium } from 'playwright';

// Historical native-picker protection scenario. Its retained body assumes
// v2 offered/saved phases and native confirm on the in-room exit action.
// Current v5 activity/queue and navigation suites cover these responsibilities.
export async function verifyFileProtectionBrowser({ base, signed, out }) {
  throw new Error('Historical file-protection picker harness is unsupported for the current v5 product: offered/saved phases, showSaveFilePicker and exit confirmation are obsolete. Use --file-activity, --file-queue-exit-product, --file-queue-reload-product and --file-queue-navigation-product for current activity, direct exit and browser navigation protection. This historical function did not start Chrome.');

  const report = { passed: false, checks: [], dialogs: [], capabilities: [],
    boundary: 'Desktop Chrome, actual built Astro page/room/RTC. Injected small save stream, visibility and Wake Lock. No mobile, native disk or background-survival claim.' };
  const browser = await chromium.launch({ channel: 'chrome', headless: true,
    args: ['--no-proxy-server', '--proxy-bypass-list=<-loopback>'] });
  const pages = [], errors = [];
  const check = name => { report.checks.push(name); console.log(`PASS FILE PROTECTION ${name}`); };
  const blocked = page => page.evaluate(() => !window.dispatchEvent(new Event('beforeunload', { cancelable: true })));
  async function decide(page, type, accept, action) {
    const pending = page.waitForEvent('dialog');
    const work = action();
    const dialog = await pending;
    assert.equal(dialog.type(), type);
    report.dialogs.push({ type, accepted: accept, message: dialog.message() });
    if (accept) await dialog.accept(); else await dialog.dismiss();
    await work;
  }
  try {
    for (const sub of ['s008-source', 's008-receiver']) {
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 },
        extraHTTPHeaders: { 'Cf-Access-Jwt-Assertion': await signed({ sub }) } });
      context.setDefaultTimeout(20000);
      await context.addInitScript(() => {
        const native = { secure: isSecureContext, picker: typeof window.showSaveFilePicker,
          writable: typeof window.FileSystemFileHandle?.prototype?.createWritable,
          opfs: typeof navigator.storage?.getDirectory, wakeLock: typeof navigator.wakeLock,
          userAgent: navigator.userAgent };
        const state = window.__protection = { native, sinks: [], requests: 0, releases: 0,
          holdWake: false, denyWake: false, resolveWake: null, holdWrite: false, releaseWrite: null, traversals: [] };
        window.navigation?.addEventListener('navigate', event => {
          if (event.navigationType === 'traverse') state.traversals.push({ cancelable: event.cancelable,
            sameDocument: event.destination.sameDocument, hashChange: event.hashChange });
        });
        Object.defineProperty(navigator, 'wakeLock', { value: { async request() {
          state.requests++;
          if (state.denyWake) throw new DOMException('fixture', 'NotAllowedError');
          const sentinel = new EventTarget();
          sentinel.released = false;
          sentinel.release = async () => {
            if (!sentinel.released) { state.releases++; sentinel.released = true; sentinel.dispatchEvent(new Event('release')); }
          };
          if (state.holdWake) { state.holdWake = false; await new Promise(resolve => { state.resolveWake = resolve; }); }
          return sentinel;
        } } });
        window.showSaveFilePicker = async () => {
          const sink = { sizeBytes: 0, writes: 0, aborts: 0, closes: 0 };
          state.sinks.push(sink);
          return { async createWritable() { return {
            async write(bytes) {
              sink.writes++;
              if (state.holdWrite) { state.holdWrite = false; await new Promise(resolve => { state.releaseWrite = resolve; }); }
              sink.sizeBytes += bytes.byteLength;
            },
            async close() { sink.closes++; },
            async abort() { sink.aborts++; },
          }; }, async getFile() { return { size: sink.sizeBytes }; } };
        };
      });
      const page = await context.newPage(); pages.push(page);
      page.on('pageerror', error => errors.push(error.name));
      await page.goto(`${base}${sub.endsWith('receiver') ? '/about/' : '/transfer/'}`, { waitUntil: 'domcontentloaded' });
      if (sub.endsWith('receiver')) await page.locator('a[href="/transfer/"]').first().click();
      await page.waitForSelector('#transfer-app[data-controller-ready=true]');
      report.capabilities.push(await page.evaluate(() => window.__protection.native));
    }
    const [a, b] = pages;
    assert.equal(await blocked(a), false);
    async function joinRoom() {
      await a.getByRole('button', { name: '创建房间', exact: true }).click();
      await a.waitForSelector('#transfer-app[data-screen=chat]');
      const code = await readTransferRoomCode(a, { historical: true });
      await b.getByLabel('房间码', { exact: true }).fill(code);
      await Promise.all(pages.map(page => page.waitForSelector('#transfer-app[data-connection=connected]')));
    }
    async function offer() {
      await a.locator('input[type=file]').setInputFiles({ name: 'protection.bin', mimeType: 'application/octet-stream', buffer: Buffer.alloc(32719, 71) });
      await a.getByRole('button', { name: '发送', exact: true }).click();
      await b.getByRole('button', { name: '接收文件', exact: true }).waitFor();
    }
    await joinRoom();
    await offer();
    assert.equal(await blocked(a), true); assert.equal(await blocked(b), true);
    assert.deepEqual(await Promise.all(pages.map(page => page.evaluate(() => window.__protection.requests))), [0, 0]);
    await decide(a, 'confirm', false, () => exitTransferRoom(a));
    await a.waitForSelector('#transfer-app[data-screen=chat][data-connection=connected]');
    check('offered-files-protect-exit-without-wake-lock-and-cancel-keeps-room');

    await a.evaluate(() => { window.__protection.denyWake = true; });
    await b.evaluate(() => { window.__protection.holdWake = true; window.__protection.holdWrite = true; });
    await b.getByRole('button', { name: '接收文件', exact: true }).click();
    await b.waitForFunction(() => typeof window.__protection.releaseWrite === 'function');
    await Promise.all(pages.map(page => page.waitForFunction(() => window.__protection.requests === 1)));
    await b.evaluate(async () => {
      Object.defineProperty(document, 'hidden', { configurable: true, value: true });
      document.dispatchEvent(new Event('visibilitychange'));
      window.__protection.resolveWake();
    });
    await b.waitForFunction(() => window.__protection.releases === 1);
    await b.evaluate(() => {
      Object.defineProperty(document, 'hidden', { configurable: true, value: false });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await b.waitForFunction(() => window.__protection.requests === 2);
    assert.equal(await a.evaluate(() => window.__protection.requests), 1);
    await a.getByLabel('输入消息', { exact: true }).fill('wake-denied-text');
    await a.getByRole('button', { name: '发送', exact: true }).click();
    await b.getByText('wake-denied-text', { exact: true }).waitFor();
    await a.waitForFunction(() => document.querySelector('[data-message-delivery]')?.textContent.includes('已确认接收'));
    assert.equal(await a.evaluate(() => window.__protection.requests), 2);
    check('trusted-gesture-unlocks-asynchronous-sender-wake-denial-keeps-text-and-hidden-late-sentinel-releases');

    await decide(b, 'confirm', false, () => b.evaluate(() => { setTimeout(() => history.back(), 0); }));
    assert.equal(new URL(b.url()).pathname, '/transfer/');
    report.traversals = await b.evaluate(() => window.__protection.traversals);
    assert.equal(report.traversals.at(-1).cancelable, true);
    check('cancelable-native-history-back-keeps-original-URL-and-file-owner');
    const realm = await b.evaluate(() => performance.timeOrigin);
    await decide(b, 'beforeunload', false, () => b.evaluate(() => { setTimeout(() => location.reload(), 0); }));
    assert.equal(await b.evaluate(() => performance.timeOrigin), realm);
    const sameDocument = await b.evaluate(() => {
      const event = new Event('astro:before-preparation', { cancelable: true });
      Object.assign(event, { from: new URL(location.href), to: new URL('#file', location.href) });
      return document.dispatchEvent(event);
    });
    assert.equal(sameDocument, true);
    const extraDialog = b.waitForEvent('dialog', { predicate: dialog => dialog.type() === 'beforeunload', timeout: 3000 })
      .then(async dialog => { await dialog.dismiss(); return true; }, () => false);
    await decide(b, 'confirm', false, () => b.locator('a[href="/about/"]').first().click());
    assert.equal(await extraDialog, false, 'Declined Astro navigation must not fall back to a second unload prompt');
    assert.equal(new URL(b.url()).pathname, '/transfer/');
    await decide(b, 'beforeunload', false, () => b.getByRole('link', { name: 'RSS 订阅', exact: true }).click());
    assert.equal(new URL(b.url()).pathname, '/transfer/');
    await b.waitForSelector('#transfer-app[data-connection=connected]');
    check('real-reload-and-Astro-navigation-cancel-preserve-realm-and-RTC-hash-navigation-is-allowed');

    await b.getByRole('button', { name: '取消传输', exact: true }).click();
    await b.getByRole('button', { name: '关闭文件', exact: true }).click();
    await b.waitForFunction(() => window.__protection.releases === 2);
    assert.equal(await blocked(b), true);
    await decide(b, 'confirm', false, () => exitTransferRoom(b));
    check('closed-row-keeps-held-I/O-leave-protection-and-releases-wake-lock');

    await decide(b, 'confirm', true, () => exitTransferRoom(b));
    await b.waitForSelector('#transfer-app[data-screen=lobby]');
    await exitTransferRoom(a);
    await a.waitForSelector('#transfer-app[data-screen=lobby]');
    await joinRoom();
    await offer();
    await b.evaluate(() => window.__protection.releaseWrite());
    await b.waitForFunction(() => window.__protection.sinks[0].aborts === 1);
    assert.equal(await blocked(b), true);
    await b.getByRole('button', { name: '接收文件', exact: true }).click();
    await Promise.all(pages.map(page => page.waitForSelector('[data-file-phase=saved]')));
    await b.waitForFunction(() => window.__protection.releases === 3);
    assert.equal(await blocked(a), false); assert.equal(await blocked(b), false);
    report.finalSinks = await b.evaluate(() => window.__protection.sinks);
    assert.equal(report.finalSinks[1].sizeBytes, 32719);
    assert.equal(report.finalSinks[1].closes, 1);
    check('confirmed-exit-cancels-old-owner-late-cleanup-keeps-new-transfer-and-saved-removes-protection');
    await offer();
    await decide(b, 'confirm', true, () => b.locator('a[href="/about/"]').first().click());
    await b.waitForURL('**/about/');
    assert.equal(await blocked(b), false);
    await a.waitForFunction(() => window.dispatchEvent(new Event('beforeunload', { cancelable: true })));
    await exitTransferRoom(a);
    await a.waitForSelector('#transfer-app[data-screen=lobby]');
    assert.deepEqual(errors, []);
    report.passed = true;
  } finally {
    await browser.close();
    report.pageErrors = errors;
    await writeFile(path.join(out, 'file-protection-report.json'), JSON.stringify(report, null, 2));
  }
  return report;
}

import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { startTestDisplay } from './x11-test-display.mjs';
import { launchProductDownloadChrome } from './transfer-file-product-download-browser.mjs';
import { installAndroidFileProduct } from './transfer-android-file-product.mjs';
import { meshObserverScript } from './transfer-rtc-mesh-observer.mjs';
import { traceAndroidRoom } from './transfer-android-observer.mjs';

let display;
export async function closeAndroidExitDesktopDisplay() {
  if (!display) return;
  display.child.stdin.end();
  const result = await display.exited; display = undefined; return result;
}
// Explicit harness check only: this is a desktop mouse, never Android evidence.
export async function createAndroidExitDesktopDriver(ready, out) {
  await mkdir(path.resolve('output/transfer-rooms', 'run-' + process.pid), { recursive: true });
  display ??= startTestDisplay();
  const isolation = await display.ready;
  let chrome;
  try {
    chrome = await launchProductDownloadChrome({ profile: path.join(out, 'profile'),
      downloads: path.join(out, 'downloads'), display: isolation.display });
    const fixture = JSON.parse(await readFile(ready.fixturePath, 'utf8'));
    await chrome.context.setExtraHTTPHeaders(fixture.headers);
    await chrome.context.addInitScript({ content: meshObserverScript + '\n(' + traceAndroidRoom.toString() + ')();' });
    await installAndroidFileProduct(chrome.context, ready.fileProduct);
    const page = await chrome.context.newPage();
    const session = await chrome.context.newCDPSession(page);
    const dialogs = [], downloads = [], errors = [];
    page.on('pageerror', error => errors.push({ name: error.name, message: error.message }));
    page.on('dialog', async dialog => { dialogs.push(dialog.type()); await dialog.dismiss(); });
    session.on('Page.downloadWillBegin', event => downloads.push({ type: 'begin', ...event }));
    session.on('Page.downloadProgress', event => { if (event.state !== 'inProgress') downloads.push({ type: 'end', ...event }); });
    await session.send('Page.enable');
    await page.goto(ready.androidUrl);
    await page.locator('#transfer-app[data-controller-ready=true]').waitFor();
    return {
      async request(command) {
        if (command.op === 'eval') {
          const result = await session.send('Runtime.evaluate', { expression: command.expression,
            returnByValue: true, awaitPromise: true, userGesture: false });
          assert.equal(result.exceptionDetails, undefined, JSON.stringify(result.exceptionDetails));
          return result.result.value;
        }
        if (command.op === 'nativeTapCss') { await page.bringToFront(); await page.mouse.click(command.x, command.y); return { desktopMouse: true }; }
        if (command.op === 'typeText') { await page.keyboard.insertText(command.text); return { desktopKeyboard: true }; }
        if (command.op === 'exitDialogObservation') { if (command.active) dialogs.length = 0; return [...dialogs]; }
        if (command.op === 'snapshot') { await page.screenshot({ path: path.join(out, command.name + '.png') }); return { desktop: true }; }
        throw Error('Unsupported desktop harness command: ' + command.op);
      },
      async finish() {
        const result = { code: errors.length ? 1 : 0, desktopHarnessOnly: true, errors, downloads, chrome: await chrome.close() };
        result.finished = { passed: result.code === 0, cleanup: { profileRemoved: result.chrome.profileRemoved } };
        if (!result.chrome.profileRemoved) { result.code = 1; result.finished.passed = false; }
        return result;
      },
    };
  } catch (error) {
    if (chrome) await chrome.close();
    throw error;
  }
}

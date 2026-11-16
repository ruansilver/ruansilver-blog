import { readTransferRoomCode } from './transfer-room-controls.mjs';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { verifyProtectedPanelHistory } from './transfer-history-ui.mjs';

// The built page, controller, local room and RTC use their normal entry points.
// Only the download sink and Wake Lock are controlled failure boundaries.
export async function verifyFileActivityBrowser({ base, signed, out }) {
  const report = { checks: [], scenarios: [], pageErrors: [],
    scope: 'Current product controller/room/native RTC with injected sink I/O and Wake Lock. Actual SW files use the product download verifier.' };
  const pageSource = await readFile('src/pages/transfer.astro', 'utf8');
  const compiled = await build({
    stdin: { contents: pageSource.match(/<script>([\s\S]*?)<\/script>/)[1],
      resolveDir: path.resolve('src/pages'), sourcefile: 'transfer-entry.ts', loader: 'ts' },
    bundle: true, write: false, platform: 'browser', format: 'esm',
    plugins: [{ name: 'controlled-file-sink', setup(builder) {
      builder.onLoad({ filter: /\/file-download\.ts$/ }, () => ({ contents: `
        export const FILE_DOWNLOAD_WRITE_BYTES_MAX = 256 * 1024;
        export async function prepareFileDownload() {}
        export async function openFileDownload() {
          const s = window.fileActivityFixture;
          const sink = { writes: 0, aborts: 0, closes: 0, bytes: 0 };
          s.sinks.push(sink);
          return {
            get writtenBytes() { return sink.bytes; },
            async write(_offset, bytes) {
              sink.writes++;
              if (s.mode === 'failed') throw new DOMException('Injected write failure', 'QuotaExceededError');
              if (s.mode === 'held') await new Promise(resolve => { s.releaseWrite = resolve; });
              sink.bytes += bytes.length;
            },
            async close() { sink.closes++; return { sizeBytes: sink.bytes }; },
            async abort() { sink.aborts++;
              if (s.mode === 'failed') throw new DOMException('Injected cleanup failure', 'SecurityError');
            },
          };
        }`, loader: 'js' }));
    } }],
  });
  const browser = await chromium.launch({ channel: 'chrome', headless: true,
    args: ['--no-proxy-server', '--proxy-bypass-list=<-loopback>'] });
  const blocked = page => page.evaluate(() => !window.dispatchEvent(new Event('beforeunload', { cancelable: true })));
  try {
    for (const mode of ['held', 'failed']) {
      const contexts = [], pages = [];
      try {
        for (const role of ['source', 'receiver']) {
          const context = await browser.newContext({ extraHTTPHeaders: {
            'Cf-Access-Jwt-Assertion': await signed({ sub: `file-activity-${mode}-${role}` }),
          } });
          contexts.push(context);
          await context.addInitScript(({ mode }) => {
            const state = window.fileActivityFixture = { mode, sinks: [], failures: [], wakeRequests: 0, wakeReleases: 0 };
            const original = console.error;
            console.error = (...args) => {
              if (args[0] === 'Transfer file operation failed') state.failures.push(args[1]);
              original(...args);
            };
            Object.defineProperty(navigator, 'wakeLock', { value: { async request() {
              state.wakeRequests++;
              const sentinel = new EventTarget();
              sentinel.released = false;
              sentinel.release = async () => {
                if (sentinel.released) return;
                sentinel.released = true; state.wakeReleases++; sentinel.dispatchEvent(new Event('release'));
              };
              return sentinel;
            } } });
          }, { mode });
          await context.route('**/_astro/transfer.astro_astro_type_script_index_0_lang.*.js', route =>
            route.fulfill({ contentType: 'text/javascript', body: compiled.outputFiles[0].text }));
          const page = await context.newPage(); pages.push(page);
          page.setDefaultTimeout(20000);
          page.on('pageerror', error => report.pageErrors.push({ name: error.name, message: error.message }));
          await page.goto(base + '/transfer/');
          await page.waitForSelector('#transfer-app[data-controller-ready=true]');
        }
        const [source, receiver] = pages;
        await source.getByRole('button', { name: '创建房间', exact: true }).click();
        await source.waitForSelector('#transfer-app[data-screen=chat]');
        const code = await readTransferRoomCode(source);
        await receiver.getByLabel('房间码', { exact: true }).fill(code);
        await Promise.all(pages.map(page => page.waitForSelector('#transfer-app[data-connection=connected]')));
        await source.getByLabel('选择文件', { exact: true }).setInputFiles({
          name: `file-activity-${mode}.bin`, mimeType: 'application/octet-stream', buffer: Buffer.alloc(32769, 41),
        });
        await source.getByRole('button', { name: '发送', exact: true }).click();
        await receiver.getByRole('button', { name: '接收文件', exact: true }).click();
        if (mode === 'held') {
          await receiver.waitForFunction(() => typeof window.fileActivityFixture.releaseWrite === 'function');
          const activePanelHistory = await verifyProtectedPanelHistory(receiver);
          await receiver.getByRole('button', { name: '取消传输', exact: true }).click();
          assert.equal(await blocked(receiver), true);
          await receiver.waitForFunction(() => window.fileActivityFixture.wakeReleases > 0);
          const pendingPanelHistory = await verifyProtectedPanelHistory(receiver);
          const held = await receiver.evaluate(() => ({ ...window.fileActivityFixture, releaseWrite: undefined }));
          await receiver.evaluate(() => window.fileActivityFixture.releaseWrite());
          await receiver.waitForFunction(() => window.dispatchEvent(new Event('beforeunload', { cancelable: true })));
          report.scenarios.push({ mode, held, releasedProtection: true, activePanelHistory, pendingPanelHistory });
          report.checks.push('terminal-pending-I/O-protects-exit-and-releases-wake-lock');
          report.checks.push('successful-cleanup-releases-exit-protection');
        } else {
          await receiver.waitForFunction(() => window.fileActivityFixture.failures.some(error => error.name === 'SecurityError'));
          await receiver.waitForFunction(() => window.fileActivityFixture.wakeReleases > 0);
          assert.equal(await blocked(receiver), true);
          const failedPanelHistory = await verifyProtectedPanelHistory(receiver);
          const failed = await receiver.evaluate(() => ({ ...window.fileActivityFixture }));
          assert.ok(failed.failures.some(error => error.name === 'QuotaExceededError'));
          assert.ok(failed.failures.some(error => error.name === 'SecurityError'));
          report.scenarios.push({ mode, failed, retainedProtection: true, failedPanelHistory });
          report.checks.push('failed-cleanup-retains-exit-protection-original-and-cleanup-errors');
        }
      } finally {
        for (const page of pages) await page.evaluate(() => window.fileActivityFixture?.releaseWrite?.()).catch(() => {});
        for (const context of contexts) await context.close();
      }
    }
    assert.deepEqual(report.pageErrors, []);
    report.passed = true;
    for (const name of report.checks) console.log('PASS FILE ACTIVITY ' + name);
  } finally {
    await browser.close();
    await writeFile(path.join(out, 'file-activity-report.json'), JSON.stringify(report, null, 2));
  }
  return report;
}

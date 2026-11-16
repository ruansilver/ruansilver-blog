import { exitTransferRoom, readTransferRoomCode } from './transfer-room-controls.mjs';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { verifyProtectedPanelHistory } from './transfer-history-ui.mjs';
import { meshObserverScript } from './transfer-rtc-mesh-observer.mjs';
import { openExitConfirmation, verifyExitCancellation, verifyConfirmedExit, verifyNativeExitNavigation } from './transfer-exit-browser.mjs';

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
      builder.onLoad({ filter: /\/file-draft\.ts$/ }, async args => ({
        contents: (await readFile(args.path, 'utf8')).replace('const sources = new Map<string, File>();',
          'const sources = new Map<string, File>(); window.__readExitDraftReferences = () => Array.from(sources.values());'), loader: 'ts',
      }));
      builder.onLoad({ filter: /\/file-download\.ts$/ }, () => ({ contents: `
        export const FILE_DOWNLOAD_WRITE_BYTES_MAX = 256 * 1024;
        export async function prepareFileDownload() {}
        export async function openFileDownload() {
          const s = window.fileActivityFixture;
          const sink = { writes: 0, aborts: 0, closes: 0, bytes: 0 };
          s.sinks.push(sink);
          if (s.holdOpen) await new Promise(resolve => { s.releaseOpen = resolve; });
          return {
            get writtenBytes() { return sink.bytes; },
            async write(_offset, bytes) {
              sink.writes++;
              if (s.mode === 'failed') throw new DOMException('Injected write failure', 'QuotaExceededError');
              if (s.mode === 'held' || s.mode === 'settled') await new Promise(resolve => { s.releaseWrite = resolve; });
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
    for (const mode of ['held', 'failed', 'settled', 'link', 'traverse', 'reload']) {
      const contexts = [], pages = [];
      try {
        for (const role of ['source', 'receiver']) {
          const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, extraHTTPHeaders: {
            'Cf-Access-Jwt-Assertion': await signed({ sub: `file-activity-${mode}-${role}` }),
          } });
          contexts.push(context);
          await context.addInitScript({ content: meshObserverScript });
          await context.addInitScript(({ mode }) => {
            const state = window.fileActivityFixture = { mode, sinks: [], failures: [], wakeRequests: 0, wakeReleases: 0, leaves: 0 };
            const send = WebSocket.prototype.send;
            WebSocket.prototype.send = function(data) {
              if (JSON.parse(data).type === 'leave') state.leaves++;
              return Reflect.apply(send, this, [data]);
            };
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
          // Astro creates the preceding real page entry for traverse protection.
          if (mode === 'traverse') {
            await page.evaluate(() => {
              const link = document.createElement('a'); link.href = '/about/'; link.id = 'history-about'; link.textContent = '关于';
              document.body.append(link);
            });
            await page.locator('#history-about').click();
            await page.waitForURL(base + '/about/');
            await page.evaluate(() => {
              const link = document.createElement('a'); link.href = '/transfer/'; link.id = 'history-transfer'; link.textContent = '传输';
              document.body.append(link);
            });
            await page.locator('#history-transfer').click();
            await page.waitForSelector('#transfer-app[data-controller-ready=true]');
          }
        }
        const [source, receiver] = pages;
        await source.getByRole('button', { name: '创建房间', exact: true }).click();
        await source.waitForSelector('#transfer-app[data-screen=chat]');
        const code = await readTransferRoomCode(source);
        await receiver.getByLabel('房间码', { exact: true }).fill(code);
        await Promise.all(pages.map(page => page.waitForSelector('#transfer-app[data-connection=connected]')));
        await source.getByLabel('输入消息', { exact: true }).fill('阅读位置保留\n\n'.repeat(70));
        await source.getByRole('button', { name: '发送', exact: true }).click();
        await receiver.locator('.transfer-message-text').first().waitFor();
        await source.getByLabel('选择文件', { exact: true }).setInputFiles({
          name: `file-activity-${mode}.bin`, mimeType: 'application/octet-stream', buffer: Buffer.alloc(32769, 41),
        });
        await source.getByRole('button', { name: '发送', exact: true }).click();
        await receiver.getByRole('button', { name: '接收文件', exact: true }).waitFor();
        if (['link', 'traverse', 'reload'].includes(mode)) {
          const navigation = await verifyNativeExitNavigation(receiver, base, mode);
          report.scenarios.push({ mode, navigation });
          report.checks.push('native-' + mode + '-cancel-and-accept');
          continue;
        }
        if (mode === 'held') {
          const offered = await verifyExitCancellation(receiver, { out, matrix: true });
          report.scenarios.push({ mode: 'offered', offered });
          report.checks.push('offered-exit-five-cancel-paths-and-14-layouts');
          await receiver.evaluate(() => { window.fileActivityFixture.holdOpen = true; });
        }
        await receiver.getByRole('button', { name: '接收文件', exact: true }).click();
        if (mode === 'held' || mode === 'settled') {
          if (mode === 'held') {
            await receiver.waitForFunction(() => typeof window.fileActivityFixture.releaseOpen === 'function');
            const opening = await verifyExitCancellation(receiver);
            report.scenarios.push({ mode: 'opening', opening });
            report.checks.push('opening-exit-five-cancel-paths');
            await receiver.evaluate(() => window.fileActivityFixture.releaseOpen());
          }
          await receiver.waitForFunction(() => typeof window.fileActivityFixture.releaseWrite === 'function');
          const activePanelHistory = await verifyProtectedPanelHistory(receiver);
          const active = await verifyExitCancellation(receiver);
          await receiver.getByRole('button', { name: '取消传输', exact: true }).click();
          assert.equal(await blocked(receiver), true);
          await receiver.waitForFunction(() => window.fileActivityFixture.wakeReleases > 0);
          const pendingPanelHistory = await verifyProtectedPanelHistory(receiver);
          const pending = await verifyExitCancellation(receiver);
          const held = await receiver.evaluate(() => ({ ...window.fileActivityFixture, releaseWrite: undefined }));
          if (mode === 'settled') {
            await openExitConfirmation(receiver);
            await receiver.evaluate(() => window.fileActivityFixture.releaseWrite());
            await receiver.waitForFunction(() => window.dispatchEvent(new Event('beforeunload', { cancelable: true })));
            await receiver.getByRole('dialog', { name: '退出房间？', exact: true }).getByRole('button', { name: '取消', exact: true }).click();
            await receiver.getByRole('dialog', { name: '更多操作', exact: true }).waitFor();
            await receiver.keyboard.press('Escape');
            await exitTransferRoom(receiver);
            await receiver.waitForSelector('#transfer-app[data-screen=lobby]');
          }
          if (mode === 'held') {
            await openExitConfirmation(receiver);
            const extraContext = await browser.newContext({ extraHTTPHeaders: {
              'Cf-Access-Jwt-Assertion': await signed({ sub: 'file-activity-new-source' }),
            } });
            contexts.push(extraContext);
            await extraContext.addInitScript({ content: meshObserverScript });
            const extraSource = await extraContext.newPage(); pages.push(extraSource);
            await extraSource.goto(base + '/transfer/');
            await extraSource.getByLabel('房间码', { exact: true }).fill(code);
            await extraSource.waitForSelector('#transfer-app[data-connection=connected]');
            await extraSource.getByLabel('选择文件', { exact: true }).setInputFiles({
              name: 'during-confirmation.bin', mimeType: 'application/octet-stream', buffer: Buffer.from([12, 45]),
            });
            await extraSource.getByRole('button', { name: '发送', exact: true }).click();
            await receiver.locator('[data-file-phase="offered"]').filter({ hasText: 'during-confirmation.bin' }).waitFor();
          }
          const accepted = mode === 'held' ? await verifyConfirmedExit(receiver, { newRoom: true, double: true }) : null;
          report.scenarios.push({ mode, held, active, pending, accepted, activePanelHistory, pendingPanelHistory });
          report.checks.push(mode + '-terminal-pending-I/O-protects-exit-and-releases-wake-lock');
          report.checks.push(mode === 'settled' ? 'successful-cleanup-and-draft-only-direct-exit'
            : 'confirmed-exit-new-activity-single-leave-new-room-late-I/O');
        } else {
          await receiver.waitForFunction(() => window.fileActivityFixture.failures.some(error => error.name === 'SecurityError'));
          await receiver.waitForFunction(() => window.fileActivityFixture.wakeReleases > 0);
          assert.equal(await blocked(receiver), true);
          const failedPanelHistory = await verifyProtectedPanelHistory(receiver);
          const failedCancellation = await verifyExitCancellation(receiver);
          const failed = await receiver.evaluate(() => ({ ...window.fileActivityFixture }));
          assert.ok(failed.failures.some(error => error.name === 'QuotaExceededError'));
          assert.ok(failed.failures.some(error => error.name === 'SecurityError'));
          const accepted = await verifyConfirmedExit(receiver);
          report.scenarios.push({ mode, failed, retainedProtection: true, failedPanelHistory, failedCancellation, accepted });
          report.checks.push('failed-cleanup-retains-exit-protection-original-and-cleanup-errors');
        }
      } catch (error) {
        report.failure = { mode, name: error.name, message: error.message, stack: error.stack };
        report.failureSnapshots = await Promise.all(pages.map(page => page.evaluate(() => {
          const p = window.__historyProbe;
          return { screen: document.getElementById('transfer-app')?.dataset.screen, history: history.state,
            files: [...document.querySelectorAll('[data-file-phase]')].map(row => ({ phase: row.dataset.filePhase, text: row.textContent })),
            identity: p && { root: p.root === document.getElementById('transfer-app'), input: p.input === document.querySelector('textarea'),
              rows: p.rows.map(row => row.isConnected), scroll: [p.scrollTop, p.stream?.scrollTop],
              language: [p.language, document.querySelector('[data-language][aria-pressed="true"]')?.getAttribute('data-language')],
              preparations: p.preparations, swaps: p.swaps, events: p.events } };
        }).catch(failure => ({ error: failure.message }))));
        throw error;
      } finally {
        for (const page of pages) await page.evaluate(() => { window.fileActivityFixture?.releaseOpen?.(); window.fileActivityFixture?.releaseWrite?.(); }).catch(() => {});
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

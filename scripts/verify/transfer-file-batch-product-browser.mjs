import assert from 'node:assert/strict';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { startTestDisplay } from './x11-test-display.mjs';
import { readTransferRoomCode, exitTransferRoom } from './transfer-room-controls.mjs';
import { buildObservedFileProduct, observeFileProductReads, snapshotFileProduct } from './transfer-file-product-observer.mjs';
import { observeProduct, launchProductDownloadChrome, bounded } from './transfer-file-product-download-browser.mjs';
import { openProductFileChooser, assertNoSubmitNotice, createReadOnlyProductEvaluator, captureProductViewport, waitForProductObservation as until,
  observeProductInputsAndText, observeProductFiles, dispatchProductFileInput } from './transfer-file-product-inputs.mjs';

import { assertProductTextReceipt, receiveProductFile } from './transfer-file-product-receipts.mjs';

const sourceKeys = ['sourceId', 'sourceGeneration', 'sourceSequence', 'name', 'sizeBytes', 'mediaType'];
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
export async function verifyFileBatchProduct({ base, signed, out, inputEntries = false, appendBatches = false, composerSubmissions = false, retainedDrafts = false, multiRecipients = false, retryRecipients = false, queueActions = false, queueCancellation = false, senderCancellation = false, sourceClosure = false, sourceGeneration = false, roomReplacement = false, queueCleanup = false, queueExit = false, queueReload = false, queueNavigation = false, queueWaitUi = false, queueStateUi = false, queueInteraction = false, continuousTurnover = false }) {
  assert.ok([continuousTurnover, inputEntries, appendBatches, composerSubmissions, retainedDrafts, multiRecipients, retryRecipients, queueActions, queueCancellation, senderCancellation, sourceClosure, sourceGeneration, roomReplacement, queueCleanup, queueExit, queueReload, queueNavigation, queueWaitUi, queueStateUi, queueInteraction].filter(Boolean).length <= 1, 'Product submission modes run separately');
  const activeCancellation = queueCancellation || senderCancellation;
  const queueScenario = continuousTurnover || queueInteraction || queueStateUi || queueWaitUi || queueNavigation || queueReload || queueExit || queueCleanup || queueActions || activeCancellation || sourceClosure || sourceGeneration || roomReplacement;
  const root = path.join(out, continuousTurnover ? 'file-turnover-product' : queueInteraction ? 'file-queue-interaction-product' : queueStateUi ? 'file-queue-state-ui-product' : queueWaitUi ? 'file-queue-wait-ui-product' : queueNavigation ? 'file-queue-navigation-product' : queueReload ? 'file-queue-reload-product' : queueExit ? 'file-queue-wait-exit-product' : queueCleanup ? 'file-queue-cleanup-product' : roomReplacement ? 'file-queue-room-product' : sourceGeneration ? 'file-queue-generation-product' : sourceClosure ? 'file-queue-source-close-product' : senderCancellation ? 'file-queue-sender-cancellation-product' : queueCancellation ? 'file-queue-cancellation-product' : queueActions ? 'file-queue-actions-product' : retryRecipients ? 'file-retry-product' : multiRecipients ? 'file-multi-product' : retainedDrafts ? 'file-retained-product' : composerSubmissions ? 'file-composer-product' : appendBatches ? 'file-append-product' : inputEntries ? 'file-input-product' : 'file-batch-product'); await mkdir(root, { recursive: true });
  const report = { startedAt: new Date().toISOString(), checks: [], cases: [], errors: [], downloads: [], cleanup: [],
    scope: (appendBatches ? 'Three batches in one unchanged room; trusted consecutive Enter submits and empty repeats. ' : '') + (inputEntries ? 'Three input cases: filechooser paths, synthetic paste and drop (isTrusted:false; not OS clipboard/physical drag). ' : '') + 'Complete current page, real local Pages/DO/RTC/default SW; fresh pair of system Chrome/default contexts per case. Native delegate, read-only CDP userGesture:false. Trusted attachment button and filechooser.setFiles with distinct on-disk paths (automation, not a physical OS picker). Transparent File identity/read observations; no gates, owner calls, download behavior setting or deadline change.' };
  if (queueScenario) report.scope = 'Three independent system Chrome/default contexts, complete current page and real local Pages/DO/RTC/default SW with native download delegate. Trusted waiting or active receiver/specified sender-target cancel/close/reselect/head handoff and physical SHA; one actual writer.write completion gate, no owner mutation, timeout or download behavior override. Read-only CDP userGesture:false; trusted filechooser physical paths, not physical OS picker.';
  if (continuousTurnover) report.scope = 'Eight consecutive batches in one three-Chrome case, with 40 sources in the first batch, trusted queue operations, native SW downloads and physical SHA. A recoverable write failure, same-room source reload and same-document room replacement occur within the sequence. Per-round source, owner, catalog, token, slot and budget baselines; no download behavior override or product deadline change.';
  if (sourceClosure) report.scope += ' Source close additionally holds one actual catalog ACK and releases its original frame/channel; File reference, per-target ACK, sender owner and receiver writer cleanup are observed separately.';
  if (sourceGeneration) report.scope = 'Three independent system Chrome/default contexts, real local Pages/DO/RTC/default SW and native download delegate. Real source reloads replace RTC generations in the same room. Trusted filechooser paths and queue selections, original async results and channel closure, passive Page events, browser downloads list and physical SHA. Read-only observations use CDP userGesture:false.';
  if (queueInteraction) report.scope = 'Complete local product in 20 independent three-member rooms. Default system Chrome contexts and native Service Worker downloads. Both themes and five widths, each tested with mouse and keyboard or CDP touch. Real writer settlement, per-channel text receipts, historical rows and fingerprints of physical downloads.';
  if (queueStateUi) report.scope = 'Thirty three-member rooms. Each theme and width keeps its own native download and reading anchor across settlement. A second native write or writer cleanup is held at the original boundary. Default Chrome downloads, target receipts, measured fallback glyphs and full viewport images.';
  if (queueWaitUi) report.scope = 'One three-member room with queued and ready file choices. Both themes and five viewport widths are captured before and after releasing the original font stylesheet. Native Chrome downloads, actual glyphs and original message and file identities are verified.';
  if (queueNavigation) report.scope = 'Ten real three-member rooms. System Chrome traverses from a genuine Astro homepage entry or follows its home link. Each retained queue or writer is observed through panel dismissal, anchor navigation, cancelled and accepted leave, and a new selection in the same document.';
  if (queueReload) report.scope = 'Five independent three-member Chrome rooms with native downloads, local Pages/DO/RTC/default SW. Each receiver dismisses and accepts native reload protection. Old writer and cleanup observations end at pagehide. New file handshakes, physical downloads and original per-target text receipts are verified.';
  if (queueExit) report.scope = 'Four three-member rooms in independent system Chrome default contexts. Real RTC, default SW and native downloads. One trusted header click exits during local waits, pending cleanup, unhanded preparation and waiting requests. Also exits the sender with completed healthy delivery and outstanding catalog close ACK. Original owners, same-document rejoin, late results, disk SHA and per-target text receipts.';
  if (queueCleanup) report.scope = 'Two independent three-Chrome rooms, real local Pages/DO/RTC/default SW, native download delegate. Controlled receiver write/closed settlements and releaseLock failure. Per-member queued and ready intents, retained cleanup promises, failed-page admission, DOM actions, native files and text receipts.';
  if (roomReplacement) report.scope = 'Three independent system Chrome default contexts, real local Pages/DO/RTC and native SW downloads. One trusted header exit with no confirmation and new-room admission in the same document. Independent old and new native write settlements, page budgets, download slots, physical files and peer receipts.';
  if (composerSubmissions) report.scope += ' Same-room bidirectional text and multiple attachments in one trusted submission; real sender result observed.';
  if (multiRecipients) report.scope = 'Three independent system Chrome/default contexts, native download delegate, complete current page and real local Pages/DO/RTC/default SW. Read-only samples use userGesture:false. One actual catalog ACK is held and released unchanged on its original channel; one actual native write completion is held. No product timeout/owner mutation/download behavior override. Trusted attachment buttons and filechooser.setFiles use distinct physical same-name files, not a physical OS picker.';
  if (retryRecipients) report.scope = 'Four independent system Chrome/default contexts with native download delegate and real local Pages/DO/RTC/default SW. Three original members submit and reach real write failure/healthy delivery before the fourth joins. One explicit writer.write API failure, original cleanup, trusted target retry, frozen old targets and new-batch eligibility; passive Page download events, chrome://downloads and physical SHA. Read-only CDP userGesture:false; no deadlines or owner mutations.';
  if (retainedDrafts) report.scope += ' Paste/drop use explicit API File-name overrides with unchanged physical bytes; real metadata rejection, retained identity, repeat isolation and trusted removal/recovery. No GC claim.';
  const script = await buildObservedFileProduct(report, false, { activity: true, slots: true, preparations: queueExit, retirements: continuousTurnover, submissions: queueScenario || composerSubmissions || retainedDrafts || multiRecipients || retryRecipients, peers: queueScenario || multiRecipients || retryRecipients, errors: continuousTurnover || retryRecipients || queueStateUi || queueCleanup || queueReload || queueNavigation });
  report.bundleSha256 = sha256(script);
  const display = startTestDisplay();
  const check = (name, detail = {}) => { report.checks.push({ name, ...detail }); console.log('PASS ' + name); };
  try {
    report.isolation = await display.ready;
    const protectedPhases = ['waiting', 'active', 'cleanup-pending', 'cancel-cleanup', 'write-cleanup'];
    const viewports = ['dark', 'light'].flatMap(theme => [320, 359, 360, 640, 1280].map(width => ({ theme, width })));
    const interactionCases = viewports.flatMap(viewport => ['desktop', 'touch'].map(inputMode => ({ count: 20, entry: 'file', viewport, inputMode })));
    const selectedInteractionCase = queueInteraction && process.env.TRANSFER_VERIFY_QUEUE_INTERACTION_CASE;
    const cases = continuousTurnover ? [{ count: 40, entry: 'file' }] : queueInteraction ? interactionCases.filter(({ viewport: { theme, width }, inputMode }) => !selectedInteractionCase || selectedInteractionCase === `${theme}-${width}-${inputMode}`) : queueStateUi ? ['dark', 'light'].flatMap(theme => [320, 359, 360, 640, 1280].flatMap(width =>
      [undefined, 'cancel-cleanup', 'write-cleanup'].map(fault => ({ count: 5, entry: 'file', viewport: { theme, width }, fault }))))
      : queueWaitUi ? [{ count: 3, entry: 'file' }] : queueNavigation ? ['link', 'traverse'].flatMap(navigationKind => protectedPhases.map(navigationPhase =>
      ({ count: navigationPhase === 'waiting' ? 3 : 1, entry: 'file', navigationKind, navigationPhase })))
      : queueReload ? protectedPhases.map(reloadPhase => ({ count: reloadPhase === 'waiting' ? 3 : 1, entry: 'file', reloadPhase }))
      : queueExit ? ['waiting', 'cleanup-pending', 'preparing', 'waiting-request'].map(exitPhase => ({ count: 3, entry: 'file', exitPhase }))
      : queueCleanup ? ['cancel-cleanup', 'write-cleanup'].map(fault => ({ count: 5, entry: 'file', fault }))
      : (activeCancellation || sourceClosure || sourceGeneration || roomReplacement) ? [{ count: 5, entry: 'file' }] : queueActions ? [{ count: 8, entry: 'file' }] : retryRecipients ? [{ count: 3, entry: 'file' }] : multiRecipients ? [{ count: 4, entry: 'file' }] : retainedDrafts ? ['paste', 'drop'].map(entry => ({ count: 3, entry })) : (appendBatches || composerSubmissions) ? [{ count: 3, entry: 'file' }] : inputEntries ? ['file', 'paste', 'drop'].map(entry => ({ count: 3, entry }))
      : [2, 33, 40].map(count => ({ count, entry: 'file' }));
    assert.ok(cases.length, 'selected queue interaction case must exist');
    for (const { count, entry, fault, exitPhase, reloadPhase, navigationKind, navigationPhase, viewport, inputMode } of cases) {
      const prefix = continuousTurnover ? 'turnover' : viewport ? `${viewport.theme}-${viewport.width}-${inputMode ?? fault ?? 'active'}` : queueWaitUi ? 'wait-ui' : navigationKind ? navigationKind + '-' + navigationPhase : reloadPhase ?? exitPhase ?? fault ?? (roomReplacement ? 'queue-room' : sourceGeneration ? 'queue-generation' : sourceClosure ? 'queue-source-close' : senderCancellation ? 'queue-sender-cancellation' : queueCancellation ? 'queue-cancellation' : queueActions ? 'queue-actions' : retryRecipients ? 'retry' : multiRecipients ? 'multi' : retainedDrafts ? 'retained-' + entry : composerSubmissions ? 'composer' : appendBatches ? 'append' : inputEntries ? 'input-' + entry : 'batch-' + count);
      let fontGate;
      const result = { count, entry, batches: [], repeats: [], inputs: [], deliveries: [], textReceipts: [], cleanup: [], browsers: [] };
      if (navigationKind) Object.assign(result, { navigationKind, navigationPhase });
      if (reloadPhase) result.reloadPhase = reloadPhase;
      if (exitPhase) result.exitPhase = exitPhase;
      if (fault) result.fault = fault;
      if (viewport) result.viewport = viewport;
      if (inputMode) Object.assign(result, { inputMode, caseName: prefix });
      report.cases.push(result); report.stage = prefix;
      const owned = [], pages = [], reads = [], downloadReads = [];
      const snapshot = i => snapshotFileProduct({ evaluate: reads[i] });
      const record = sourceId => reads[1](id => window.__catalogOwner().fileReceiver.records().find(r => r.source.sourceId === id), sourceId);
      const row = (i, sourceId) => pages[i].locator('[data-message-id=' + JSON.stringify(result.rowIds[i][sourceId]) + ']');
      const items = () => downloadReads[1](() => Array.from(document.querySelector('downloads-manager')?.items_ ?? [])
        .map(item => ({ id: item.id, url: item.url, fileName: item.fileName, state: item.state, filePath: item.filePath })));
      try {
        for (let i = 0; i < (retryRecipients ? 4 : (multiRecipients || queueScenario) ? 3 : 2); i++) {
          const directory = path.join(root, prefix, 'downloads-' + i);
          const chrome = await launchProductDownloadChrome({ profile: '/tmp/ruansilver-batch-product-' + process.pid + '-' + prefix + '-' + i,
            downloads: directory, display: report.isolation.display });
          owned.push(chrome); result.browsers.push({ index: i, pid: chrome.chromePid, port: chrome.debuggingPort, version: chrome.browser.version(), directory });
          const downloads = await chrome.context.newPage(); await downloads.goto('chrome://downloads/');
          downloadReads.push(await createReadOnlyProductEvaluator(chrome.context, downloads));
          await chrome.context.setExtraHTTPHeaders({ 'Cf-Access-Jwt-Assertion': await signed({ sub: 'batch-product-' + process.pid + '-' + prefix + '-' + i }) });
          for (const observer of [observeProduct, observeFileProductReads, observeProductInputsAndText, observeProductFiles]) await chrome.context.addInitScript(observer);
          await chrome.context.route('**/_astro/transfer.astro_astro_type_script_index_0_lang.*.js', async route => {
            (result.loadedScripts ??= []).push({ index: i, url: new URL(route.request().url()).pathname, sha256: sha256(script) });
            await route.fulfill({ contentType: 'text/javascript', body: script });
          });
          const page = await chrome.context.newPage(); pages.push(page); page.setDefaultTimeout(30000);
          reads.push(await createReadOnlyProductEvaluator(chrome.context, page));
          if (viewport) {
            await page.setViewportSize({ width: viewport.width, height: 960 });
            await page.route('https://fonts.googleapis.com/**', route => route.abort());
          }
          if (continuousTurnover || queueInteraction || queueStateUi || queueWaitUi || queueNavigation || queueReload || queueExit || queueCleanup || retryRecipients || activeCancellation || sourceClosure || sourceGeneration || roomReplacement) {
            const session = await chrome.context.newCDPSession(page);
            for (const type of ['downloadWillBegin', 'downloadProgress']) session.on('Page.' + type, event => {
              (result.browserDownloadEvents ??= []).push({ index: i, type, ...event });
            });
            await session.send('Page.enable');
            if (queueReload || queueNavigation) {
              const { observeReloadSignaling } = await import('./transfer-file-protected-reload-product.mjs');
              await observeReloadSignaling(session, result, i);
            }
          }
          page.on('pageerror', error => report.errors.push({ count, index: i, message: error.message }));
          let entryResponse;
          page.on('response', response => {
            if (new URL(response.url()).pathname.startsWith('/_astro/transfer.astro_astro_type_script_index_0_lang.')) {
              entryResponse = response;
            }
          });
          if (queueWaitUi && i === 1) {
            const { holdQueueFontStylesheet } = await import('./transfer-file-queue-fonts.mjs');
            fontGate = await holdQueueFontStylesheet(page, result);
            await page.goto(base + '/transfer/', { waitUntil: 'domcontentloaded' });
            await page.waitForSelector('#transfer-app[data-controller-ready=true]');
          } else if (queueNavigation && i === 1) {
            const { enterTransferFromHome } = await import('./transfer-file-protected-navigation-product.mjs');
            result.historyHome = await enterTransferFromHome(page, reads[i], base);
          } else {
            await page.goto(base + '/transfer/'); await page.waitForSelector('#transfer-app[data-controller-ready=true]');
          }
          const entrySha256 = sha256(await entryResponse.body());
          assert.equal(entrySha256, report.bundleSha256);
          (result.initialResponses ??= []).push({ index: i, url: new URL(entryResponse.url()).pathname, sha256: entrySha256 });
        }
        if (viewport) for (const read of reads) await read(theme => { document.documentElement.dataset.theme = theme; }, viewport.theme);
        await pages[0].bringToFront(); await pages[0].getByRole('button', { name: '创建房间', exact: true }).click();
        await pages[0].waitForSelector('#transfer-app[data-screen=chat]');
        const code = await readTransferRoomCode(pages[0]);
        for (const page of pages.slice(1, retryRecipients ? 3 : pages.length)) { await page.bringToFront(); await page.getByLabel('房间码', { exact: true }).fill(code); }
        // Use the same live connection and handshake check as submitMessage.
        for (const read of reads.slice(0, retryRecipients ? 3 : reads.length)) await until(() => read(count => {
          const { view, rtc } = window.__catalogOwner();
          if (view.screen !== 'chat' || !rtc) return false;
          const others = view.members.filter(m => m.id !== view.selfId);
          return others.length === count - 1 && others.every(m => rtc.files.ready(m.id));
        }, retryRecipients ? 3 : pages.length), 'all peers ready');
        result.members = await Promise.all(reads.map(read => read(() => window.__catalogOwner().view.selfId)));
        result.readyBudgets = await Promise.all(reads.map(read => read(() => window.__catalogResources.usedBytes)));
        if (queueScenario) {
          if (queueInteraction) result.roomCode = code;
          const { verifyQueueActions } = await import('./transfer-file-queue-actions-product-browser.mjs');
          await verifyQueueActions({ pages, reads, downloadReads, result, report, root: viewport ? path.join(root, prefix) : root, check, fontGate, continuousTurnover, activeCancellation, cancellationFrom: senderCancellation ? 'sender' : 'receiver', sourceClosure, sourceGeneration, roomReplacement, cleanupFault: fault, roomCode: code });
          continue;
        }
        if (retryRecipients) {
          const { verifyRetryRecipientIsolation } = await import('./transfer-file-retry-product-browser.mjs');
          await verifyRetryRecipientIsolation({ pages, reads, downloadReads, result, report, root, check, roomCode: code });
          continue;
        }
        if (multiRecipients) {
          const { verifyMultiRecipientIsolation } = await import('./transfer-file-multi-product-browser.mjs');
          await verifyMultiRecipientIsolation({ pages, reads, downloadReads, result, report, root, check });
          continue;
        }
        if (retainedDrafts) {
          const { verifyRetainedDrafts } = await import('./transfer-file-retained-product-browser.mjs');
          await verifyRetainedDrafts({ pages, reads, downloadReads, context: owned[0].context, result, report, root, check });
          continue;
        }
        if (composerSubmissions) {
          const { verifyComposerSubmissions } = await import('./transfer-file-composer-product-browser.mjs');
          await verifyComposerSubmissions({ pages, reads, downloadReads, result, report, root, check });
          continue;
        }
        const sourceIds = [];
        async function submitBatch(cycle) {
          const offset = result.inputs.length, total = offset + count, label = prefix + '-cycle-' + cycle;
          const before = await Promise.all([0, 1].map(snapshot));
          const beforeReads = await reads[0](() => window.__batchFiles.reads);
          const beforeItems = await items(), beforeDisk = await readdir(result.browsers[1].directory);
          const eventOffset = await reads[0](() => window.__batchFiles.events.length);
          const batch = { cycle, before, beforeReads, beforeItems, beforeDisk }; result.batches.push(batch);
          const files = [];
          for (let i = offset; i < total; i++) {
            const directory = path.join(root, prefix, 'inputs', String(i)); await mkdir(directory, { recursive: true });
            const file = path.join(directory, 'same-name.bin'), bytes = Buffer.alloc(i ? 262147 + i : 0, 31 + i);
            await writeFile(file, bytes); files.push(file);
            result.inputs.push({ index: i, path: file, name: path.basename(file), sizeBytes: bytes.length, sha256: sha256(bytes) });
          }
          await pages[0].bringToFront();
          if (entry === 'file') {
            const chooser = await openProductFileChooser(pages[0]);
            await chooser.setFiles(files);
            result.inputBoundary = { method: 'trusted desktop attachment click and filechooser.setFiles with physical paths; not physical OS picker' };
            assert.equal(await pages[0].locator('[data-file-input="file"]').inputValue(), '');
          } else {
            result.inputBoundary = await dispatchProductFileInput({ context: owned[0].context, page: pages[0], files, entry,
              overlayScreenshot: path.join(root, prefix + '-overlay.png') });
          }
          batch.selected = await reads[0](() => ({ changes: window.__batchFiles.changes, events: window.__batchFiles.events,
            draft: window.__catalogOwner().fileDraft.entries().map(({ sourceId, file }) => ({ sourceId, ...window.__batchFiles.describe(file) })) }));
          const selected = batch.selected, events = selected.events.slice(eventOffset);
          result.selected ??= { draft: [] }; result.selected.draft.push(...selected.draft);
          assert.deepEqual(events.map(event => event.type), entry === 'file' ? ['change'] : entry === 'paste' ? ['paste'] : ['dragenter', 'dragover', 'drop']);
          assert.ok(events.every(event => event.trusted === (entry === 'file')));
          assert.equal(selected.changes.length, entry === 'file' ? cycle + 1 : 0);
          assert.equal(selected.draft.length, count);
          assert.equal(new Set(result.selected.draft.map(d => d.sourceId)).size, total);
          assert.equal(new Set(result.selected.draft.map(d => d.identity)).size, total);
          for (const event of events) assert.deepEqual(selected.draft.map(({ sourceId, ...file }) => file), event.files);
          assert.deepEqual(result.selected.draft.map(d => d.size), result.inputs.map(f => f.sizeBytes));
          if (inputEntries) {
            assert.equal(await pages[0].locator('[data-remove-file]').count(), count);
            assert.equal(await pages[1].locator('[data-direction=receive]').count(), 0);
            for (const [i, state] of (await Promise.all([0, 1].map(snapshot))).entries()) {
              assert.deepEqual(state.frames, before[i].frames);
              assert.deepEqual(state.counters, before[i].counters);
              assert.deepEqual(state.received, []); assert.deepEqual(state.sources, []);
              assert.equal(state.reservedBytes, before[i].reservedBytes);
            }
            assert.deepEqual(await reads[0](() => window.__batchFiles.reads), beforeReads);
            check(label + '-removable-draft-only-before-submit');
          }
          if (inputEntries || appendBatches) await captureProductViewport({ page: pages[0], path: path.join(root, label + '-draft.png'), evaluate: reads[0], captures: (result.captures ??= []) });
          sourceIds.push(...selected.draft.map(d => d.sourceId));
          check(label + '-' + entry + '-event-keeps-all-distinct-same-name-File-identities-and-sizes');
          if (appendBatches) batch.submitGestures = await enterBurst(0);
          else {
            await pages[0].getByRole('button', { name: '发送', exact: true }).click();
            result.submitGesture = await reads[0](() => window.__queueInputs.filter(e => e.type === 'click' && e.action === 'send').at(-1));
            assert.ok(result.submitGesture?.trusted && result.submitGesture.active);
          }
          await until(() => reads[0](count => window.__catalogOwner().fileSources.size === count && Array.from(window.__catalogOwner().fileSources.keys())
            .every(id => window.__catalogOwner().fileSender.get(id)?.targets.every(t => t.notification === 'notified')), total), 'all exact directory ACKs');
          batch.after = await Promise.all([0, 1].map(snapshot));
          result.initial ??= batch.after;
          result.rowIds = batch.after.map(s => Object.fromEntries(s.rows.map(r => [r.file.sourceId, r.id])));
          batch.directoryEvidence = [];
          for (let i = 0; i < total; i++) {
            const source = batch.after[0].sources.find(s => s.sourceId === sourceIds[i]);
            assert.equal(source.hasSource, true); assert.equal(source.targets.length, 1);
            const target = source.targets[0], received = batch.after[1].received.find(r => r.source.sourceId === sourceIds[i]);
            assert.equal(target.memberId, result.members[1]); assert.equal(received.memberId, result.members[0]);
            assert.deepEqual(received.source, target.source); assert.equal(received.source.name, 'same-name.bin');
            assert.equal(received.source.sizeBytes, result.inputs[i].sizeBytes); assert.equal(received.source.mediaType, result.selected.draft[i].type);
            const add = batch.after[0].frames.filter(f => f.type === 'file-source-add' && f.direction === 'sent' && f.sourceId === sourceIds[i]);
            const remoteAdd = batch.after[1].frames.filter(f => f.type === 'file-source-add' && f.direction === 'received' && f.sourceId === sourceIds[i]);
            assert.equal(add.length, 1); assert.equal(remoteAdd.length, 1);
            for (const key of [...sourceKeys, 'catalogSequence']) assert.equal(remoteAdd[0][key], add[0][key]);
            for (const key of sourceKeys) assert.equal(add[0][key], target.source[key]);
            const ack = batch.after[0].frames.filter(f => f.type === 'file-source-ack' && f.direction === 'received'
              && f.sourceGeneration === add[0].sourceGeneration && f.catalogSequence === add[0].catalogSequence && f.channelId === add[0].channelId);
            assert.equal(ack.length, 1); assert.equal(remoteAdd[0].trusted, true); assert.equal(ack[0].trusted, true);
            batch.directoryEvidence.push({ sourceId: sourceIds[i], target, received, add: add[0], remoteAdd: remoteAdd[0], ack: ack[0] });
          }
          for (const [i, s] of batch.after.entries()) {
            assert.deepEqual(s.counters, before[i].counters);
            if (!cycle) assert.deepEqual(s.counters, { slices: 0, wholeReads: 0, integrity: 0, sinks: 0 });
            assert.equal(s.rows.length, total); assert.equal(s.binaryBytes, before[i].binaryBytes);
            assert.equal(s.iframes, before[i].iframes); assert.deepEqual(s.downloads, before[i].downloads);
            assert.deepEqual(s.sources.slice(0, before[i].sources.length), before[i].sources);
            assert.deepEqual(s.received.slice(0, before[i].received.length), before[i].received);
            assert.deepEqual(s.rows.slice(0, before[i].rows.length), before[i].rows);
            assert.deepEqual(s.transfers, before[i].transfers);
            assert.ok(s.frames.slice(before[i].frames.length).every(f => ['file-source-add', 'file-source-ack'].includes(f.type)));
            assert.equal(new Set(s.rows.map(r => r.id)).size, total);
            assert.equal(s.requestActivity, 0); assert.equal(s.fileActivity, 0); assert.equal(s.protecting, 0);
            assert.equal(s.reservedBytes, result.readyBudgets[i]); assert.equal(s.reservedBytes, 32768);
            assert.deepEqual(await reads[i](() => window.__batchFiles.reads), i === 0 ? beforeReads : []);
            if (!cycle) assert.ok(!s.frames.some(f => ['file-source-request', 'file-offer'].includes(f.type)));
            assert.equal(await pages[i].locator('[data-message-id][data-direction]').count(), total);
          }
          assert.equal(batch.after[0].draft.length, 0); assert.equal(batch.after[1].received.length, total);
          await assertNoSubmitNotice(reads[0]);
          const rows = await reads[0](() => Array.from(document.querySelectorAll('[data-direction=send]'), element => ({
            details: Boolean(element.querySelector('details')),
            peer: element.querySelector('[data-file-peer]')?.textContent,
            visible: element.querySelector('[data-file-peer]')?.checkVisibility(),
          })));
          assert.deepEqual(rows, batch.after[0].rows.map(({ file }) => ({ details: false, peer: file.receivers[0].name, visible: true })));
          assert.deepEqual(await items(), beforeItems); assert.deepEqual(await readdir(result.browsers[1].directory), beforeDisk);
          for (const id of selected.draft.map(d => d.sourceId)) {
            assert.equal(await row(1, id).isVisible(), true);
            assert.equal(await row(1, id).getByRole('button', { name: '接收文件', exact: true }).isEnabled(), true);
          }
          for (let i = 0; i < 2; i++) await captureProductViewport({ page: pages[i], path: path.join(root, label + '-catalog-' + i + '.png'), evaluate: reads[i], captures: (result.captures ??= []) });
          check(label + '-all-directories-exact-add-ACKs-no-early-content-old-source-and-target-unchanged');
          if (appendBatches) await emptyRepeat(0, label + '-after-admission');
        }

        async function enterBurst(index) {
          await pages[index].bringToFront(); await pages[index].getByLabel('输入消息').focus();
          const offset = await reads[index](() => window.__queueInputs.length);
          for (let n = 0; n < 6; n++) await pages[index].keyboard.press('Enter');
          const events = await reads[index](offset => window.__queueInputs.slice(offset), offset);
          assert.equal(events.length, 6);
          assert.ok(events.every(e => e.type === 'keydown' && e.key === 'Enter' && e.code === 'Enter'
            && e.trusted && e.active && e.target.tag === 'TEXTAREA' && e.target.label === '输入消息'));
          assert.ok(events.slice(1).every((e, i) => e.at >= events[i].at));
          assert.equal(await pages[index].getByLabel('输入消息').inputValue(), '');
          assert.equal(await pages[index].getByRole('button', { name: '发送', exact: true }).isDisabled(), true);
          return events;
        }
        async function emptyRepeat(index, label) {
          const before = await Promise.all([0, 1].map(snapshot));
          const textBefore = await Promise.all(reads.map(read => read(() => window.__queueText)));
          const itemsBefore = await items(), diskBefore = await readdir(result.browsers[1].directory);
          const gestures = await enterBurst(index);
          const after = await Promise.all([0, 1].map(snapshot));
          assert.deepEqual(after, before);
          assert.deepEqual(await Promise.all(reads.map(read => read(() => window.__queueText))), textBefore);
          assert.deepEqual(await items(), itemsBefore); assert.deepEqual(await readdir(result.browsers[1].directory), diskBefore);
          assert.ok(gestures.every(e => e.valueLength === 0));
          result.repeats.push({ label, index, gestures, before, after, textBefore, itemsBefore, diskBefore });
          check(label + '-six-trusted-empty-Enters-preserve-sources-targets-frames-and-system-files');
        }
        async function receive(fileIndex, action = '接收文件') {
          const evidence = await receiveProductFile({ pages, reads, downloadReads, from: 0, sourceId: sourceIds[fileIndex],
            rowId: result.rowIds[1][sourceIds[fileIndex]], input: result.inputs[fileIndex],
            fileIdentity: result.selected.draft[fileIndex].identity, directory: result.browsers[1].directory,
            previousDeliveries: result.deliveries, action });
          result.deliveries.push({ fileIndex, action, ...evidence }); report.downloads.push({ count, entry, fileIndex, action, ...evidence });
          check(prefix + '-file-' + fileIndex + '-' + action + '-exact-request-native-system-SHA');
        }
        for (let cycle = 0; cycle < (appendBatches ? 3 : 1); cycle++) {
          await submitBatch(cycle);
          await receive(sourceIds.length - 1);
          assert.equal((await record(sourceIds[0])).intentId, undefined); assert.equal((await record(sourceIds[0])).state, 'idle');
          check(prefix + '-cycle-' + cycle + '-last-file-delivered-while-first-is-unselected');
          if (appendBatches) {
            await emptyRepeat(0, prefix + '-cycle-' + cycle + '-after-delivery');
            await row(1, sourceIds.at(-1)).scrollIntoViewIfNeeded();
            await captureProductViewport({ page: pages[1], path: path.join(root, prefix + '-cycle-' + cycle + '-delivered.png'), evaluate: reads[1], captures: (result.captures ??= []) });
          } else {
            if (count > 2) await receive(Math.floor(count / 2));
            await receive(0); await receive(count - 1, '再次下载文件');
          }
        }
        for (let from = 0; from < 2; from++) {
          const text = prefix + '-exact-message-' + from;
          await pages[from].bringToFront(); await pages[from].getByLabel('输入消息').fill(text); const gestures = appendBatches ? await enterBurst(from) : (await pages[from].getByLabel('输入消息').press('Enter'), undefined);
          const receipt = await assertProductTextReceipt({ pages, reads, from, text });
          if (gestures) {
            assert.equal(gestures[0].valueLength, text.length);
            assert.ok(gestures.slice(1).every(e => e.valueLength === 0));
          }
          await assertNoSubmitNotice(reads[from]);
          result.textReceipts.push({ ...receipt, gestures });
          if (appendBatches) await emptyRepeat(from, prefix + '-text-' + from + '-after-read');
        }
        check(prefix + '-both-directions-exact-text-ACK-read');
        result.final = await Promise.all([0, 1].map(snapshot));
        if (appendBatches) {
          for (const delivery of result.deliveries) {
            const id = sourceIds[delivery.fileIndex];
            assert.deepEqual(result.final[0].sources.find(s => s.sourceId === id).targets[0], delivery.senderTarget);
            assert.deepEqual(result.final[1].received.find(r => r.source.sourceId === id), delivery.received);
            for (const [type, direction, identity] of [['file-source-request', 'sent', 'requestId'],
              ['file-offer', 'received', 'transferId'], ['file-delivered', 'sent', 'transferId']]) {
              const value = identity === 'requestId' ? delivery.received.request.requestId : delivery.received.transferId;
              assert.equal(result.final[1].frames.filter(f => f.type === type && f.direction === direction && f[identity] === value).length, 1);
            }
          }
          check(prefix + '-all-original-delivered-targets-and-intents-unchanged-after-later-batches-and-text');
        }
        const selected = new Set(result.deliveries.map(d => sourceIds[d.fileIndex]));
        for (const r of result.final[1].received) if (!selected.has(r.source.sourceId)) {
          assert.equal(r.intentId, undefined); assert.equal(r.request, undefined); assert.equal(r.state, 'idle');
        }
        assert.equal(result.final[1].frames.filter(f => f.type === 'file-source-request' && f.direction === 'sent').length, result.deliveries.length);
        assert.equal((await readdir(result.browsers[1].directory)).length, result.deliveries.length);
        assert.equal((await readdir(result.browsers[0].directory)).length, 0);
        assert.equal(result.loadedScripts.length, 2);
        assert.deepEqual(await Promise.all(reads.map(read => read(() => window.__catalogOwner().view.selfId))), result.members);
        result.fileReads = await reads[0](() => window.__batchFiles.reads);
        assert.ok(result.fileReads.every(r => selected.has(result.selected.draft.find(d => d.identity === r.identity)?.sourceId)));
        await row(1, sourceIds[count - 1]).scrollIntoViewIfNeeded();
        await captureProductViewport({ page: pages[1], path: path.join(root, prefix + '-delivered.png'), evaluate: reads[1], captures: (result.captures ??= []) });
        for (const id of sourceIds) {
          await pages[0].bringToFront(); await row(0, id).getByRole('button', { name: '关闭文件', exact: true }).click();
          await until(() => reads[0](id => !window.__catalogOwner().fileSender.get(id), id), 'closed source released');
        }
        result.closed = await Promise.all([0, 1].map(snapshot));
        assert.equal(result.closed[0].sources.length, 0); assert.equal(result.closed[0].draft.length, 0);
        assert.ok(result.closed[1].received.every(r => !r.available && !['queued', 'ready'].includes(r.state)));
        check(prefix + '-unselected-files-never-start-and-all-File-sources-explicitly-close');
      } catch (error) {
        result.failure = { message: error.message, stack: error.stack };
        result.failureSnapshots = await Promise.all(reads.map((_, i) => snapshot(i).catch(() => null)));
        throw error;
      } finally {
        fontGate?.release();
        const closeOrder = fault ? [1, 0, 2].filter(i => pages[i]) : pages.keys();
        for (const i of closeOrder) {
          const page = pages[i];
          try {
            if (fault && i === 1) {
              const { exitFailedReceiver } = await import('./transfer-file-queue-cleanup-product-browser.mjs');
              result.cleanup.push(await exitFailedReceiver(page, reads[i], result));
              continue;
            }
            if (multiRecipients || queueScenario) await reads[i](() => { window.__releaseMultiAck?.(); window.__releaseMultiWrite?.(); });
            if (await page.locator('#transfer-app[data-screen=chat]').count()) await exitTransferRoom(page);
            if (i === 1 && ['cancel-cleanup', 'write-cleanup'].includes(navigationPhase)) {
              const retained = await until(() => reads[i](() => {
                const channels = window.__downloadProbe.channels.map(c => c.readyState);
                return channels.every(state => state === 'closed') && { channels, bytes: window.__catalogResources.usedBytes,
                  slots: window.__catalogSlots().filter(s => s.busy).length, protection: window.__downloadProbe.beforeUnload.size };
              }), 'retired and current room channels close');
              assert.equal(retained.bytes, result.payloadBytes); assert.equal(retained.slots, 1); assert.equal(retained.protection, 0);
              result.cleanup.push({ index: i, retainedCleanupFailure: true, ...retained }); continue;
            }
            await until(() => reads[i](() => window.__catalogResources.usedBytes === 0 && window.__downloadProbe.beforeUnload.size === 0
              && window.__downloadProbe.channels.every(c => c.readyState === 'closed')), 'page cleanup', 15000);
            result.cleanup.push({ index: i, resourcesZero: true });
          } catch (error) { result.cleanup.push({ index: i, error: error.message }); }
        }
        for (const [i, chrome] of owned.entries()) (result.chromeCleanup ??= []).push({ index: i, ...await chrome.close() });
        report.cleanup.push(...result.cleanup.map(c => ({ count, entry, ...(fault ? { fault } : {}), ...c })));
      }
    }
    if (continuousTurnover || queueInteraction || queueStateUi || queueWaitUi || queueReload || queueNavigation) for (const c of report.cases) {
      assert.equal(c.cleanup.length, 3); assert.equal(c.chromeCleanup.length, 3);
      for (const closed of c.chromeCleanup) {
        assert.equal(closed.chromeExit.code, 0); assert.equal(closed.profileRemoved, true);
        assert.deepEqual([...closed.remainingDownloads].sort(), c.finalFiles[closed.index]);
      }
    }
    assert.equal(report.downloads.length, continuousTurnover ? 41 : queueInteraction ? cases.length * 4 : queueStateUi ? 70 : queueWaitUi ? 4 : queueNavigation ? 32 : queueReload ? 11 : queueExit ? 16 : (queueCleanup || activeCancellation || sourceClosure || sourceGeneration || roomReplacement) ? 4 : queueActions ? 5 : retryRecipients ? 5 : multiRecipients ? 5 : retainedDrafts ? 6 : composerSubmissions ? 4 : appendBatches ? 3 : inputEntries ? 12 : 11); assert.deepEqual(report.errors, []); report.passed = true;
  } catch (error) {
    report.failure = { stage: report.stage, message: error.message, stack: error.stack }; throw error;
  } finally {
    display.child.stdin.end(); report.displayExit = await bounded(display.exited);
    report.displayCleanup = await readFile(path.join(out, 'file-product-native/isolation-closed.json'), 'utf8').then(JSON.parse)
      .catch(error => ({ error: error.message, output: display.output }));
    if (report.displayExit.code !== 0 || report.displayCleanup.error || !report.cleanup.every(c => c.resourcesZero || ((queueStateUi || queueCleanup || queueNavigation) && c.index === 1 && c.retainedCleanupFailure))) report.passed = false;
    report.finishedAt = new Date().toISOString(); await writeFile(path.join(root, 'report.json'), JSON.stringify(report, null, 2) + '\n');
  }
  assert.equal(report.passed, true);
  return { passed: true, checks: report.checks.length, report: path.relative(out, path.join(root, 'report.json')) };
}

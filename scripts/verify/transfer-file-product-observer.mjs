import assert from 'node:assert/strict';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { build } from 'esbuild';

// Subscribe before navigating each product page. Page notifications keep Chrome's
// native download delegate; the CDP session ends when its owning page closes.
export async function observeNativeProductDownloads(page, report, identity) {
  const session = await page.context().newCDPSession(page);
  session.on('Page.downloadWillBegin', event => (report.downloadEvents ??= []).push({
    ...identity, ...event, observedAtMs: Date.now(),
  }));
  session.on('Page.downloadProgress', event => {
    if (event.state !== 'inProgress') (report.downloadCompletions ??= []).push({
      ...identity, ...event, observedAtMs: Date.now(),
    });
  });
  await session.send('Page.enable');
  report.downloadObservation = 'Passive Page events on each product page; no download behavior override';
}

// Read-only observation of the complete product; owns no browser, display or report.
export function observeFileProductReads() {
  const counters = window.__catalogCounters = { slices: 0, wholeReads: 0, integrity: 0, sinks: 0 };
  for (const [method, counter] of [['slice', 'slices'], ['arrayBuffer', 'wholeReads']]) {
    const original = File.prototype[method];
    File.prototype[method] = function(...args) { counters[counter]++; return Reflect.apply(original, this, args); };
  }
}
export async function buildObservedFileProduct(report, before, { slots = false, errors = false, activity = false, submissions = false, peers = false, retirements = false, preparations = false, measure } = {}) {
  const page = await readFile('src/pages/transfer.astro', 'utf8');
  const entry = page.match(/<script>([\s\S]*?)<\/script>/)[1]
    + '\nimport { fileResources } from "../lib/transfer/file-resources"; window.__catalogResources = fileResources;';
  const bundle = await build({ stdin: { contents: entry, resolveDir: path.resolve('src/pages'), loader: 'ts' },
    bundle: true, write: false, format: 'esm', platform: 'browser', metafile: true,
    plugins: [{ name: 'observe-catalog-product', setup(build) {
      if (measure) build.onLoad({ filter: /(?:file-resources|transfer-view)\.ts$/ }, async args =>
        ({ contents: measure(args.path, await readFile(args.path, 'utf8')), loader: 'ts' }));
      build.onLoad({ filter: /(?:transfer-controller|file-protocol|file-download|file-session|file-receiver|rtc-session)\.ts$/ }, async args => {
        let contents = await readFile(args.path, 'utf8');
        if (measure) contents = measure(args.path, contents);
        if (args.path.endsWith('file-receiver.ts')) {
          if (preparations) {
            const opening = 'attempt.opening = new Promise<FileSink>((yes, no) => { resolve = yes; reject = no; });';
            const handed = 'attempt.handed = true;';
            assert.equal(contents.split(opening).length, 2); assert.equal(contents.split(handed).length, 2);
            contents = contents.replace(opening, opening + '\nconst observedPreparation = { intentId: attempt.intentId, source: { ...source.view.source }, state: "pending" }; (window.__catalogPreparations ??= []).push(observedPreparation); void attempt.opening.then(() => { observedPreparation.state = "fulfilled"; }, error => { observedPreparation.state = "rejected"; observedPreparation.errorName = error.name; });');
            contents = contents.replace(handed, handed + '\n(window.__catalogHandoffs ??= []).push({ intentId: attempt.intentId, source: { ...view.source }, request: { ...view.request }, transferId: view.transferId });');
          }
          return { loader: 'ts', contents };
        }
        if (args.path.endsWith('rtc-session.ts')) {
          if (retirements) {
            const anchor = 'let fileCleanupFailed = false;';
            assert.equal(contents.split(anchor).length, 2);
            contents = contents.replace(anchor, anchor + '\nwindow.__productFileCleanup = () => ({ pending: fileCleanups.size, failed: fileCleanupFailed });');
          }
          if (peers) {
            const anchor = 'const peers = new Map<string, Peer>();';
            assert.equal(contents.split(anchor).length, 2);
            contents = contents.replace(anchor, anchor + '\nwindow.__productPeers = () => Array.from(peers.values(), peer => ({ memberId: peer.id, rtcGeneration: peer.rtcGeneration, connectionId: peer.connectionId, textChannelId: window.__downloadProbe.channels.indexOf(peer.channel), fileChannelId: window.__downloadProbe.channels.indexOf(peer.fileChannel) }));');
          }
          return { loader: 'ts', contents };
        }
        const anchor = args.path.endsWith('transfer-controller.ts') ? 'const notices = createComposerNotices(root);'
          : args.path.endsWith('file-protocol.ts') ? 'export function createFileIntegrity(sizeBytes: number) {'
            : 'export async function openFileDownload(';
        if (args.path.endsWith('file-session.ts')) {
          if (errors) {
            const failure = 'function failed(t: Transfer, error: unknown, stage?: FileErrorStage): void {';
            assert.equal(contents.split(failure).length, 2);
            contents = contents.replace(failure, failure + '\n(window.__catalogSessionFailures ??= []).push({ transferId: t.offer.transferId, stage, name: error?.name, cause: error?.cause?.name, errors: error instanceof AggregateError ? error.errors.map(e => e?.name) : null });');
          }
        } else if (args.path.endsWith('transfer-controller.ts')) {
          assert.equal(contents.split(anchor).length, 2);
          contents = contents.replace(anchor, anchor + '\nwindow.__catalogOwner = () => ({ view, rtc: rtcSession, fileDraft, fileSources, fileCapabilities, fileActivity, requestActivity, '
            + (activity ? 'wakeDesired, protectingLeave, fileCleanupFailed, ' : '')
            + (before ? 'fileDispatch, fileRequests' : 'fileSender, fileReceiver') + ' });');
          if (submissions) {
            const start = "if (!input) return;\n    notices.set('text-submit', '');";
            const submit = 'const result = fileSender.submit(entries, recipients.map(({ id }) => id));';
            assert.equal(contents.split(start).length, 2); assert.equal(contents.split(submit).length, 2);
            contents = contents.replace(start, "if (!input) return;\n    const observedSubmission = { text: input.value, at: performance.now(), gesture: window.__queueInputs.at(-1), entries: fileDraft.entries().map(({ sourceId, file }) => ({ sourceId, ...window.__batchFiles.describe(file) })) };\n    notices.set('text-submit', '');");
            contents = contents.replace(submit, submit + '\n(window.__composerSubmissions ??= []).push({ ...observedSubmission, result: structuredClone(result), memberIds: recipients.map(({ id }) => id) });');
          }
        } else if (args.path.endsWith('file-protocol.ts')) {
          assert.equal(contents.split(anchor).length, 2);
          contents = contents.replace(anchor, anchor + '\nwindow.__catalogCounters.integrity++;');
        } else {
          const pattern = /(export async function openFileDownload\([^]*?\)\s*:\s*Promise<FileDownload>\s*\{)/;
          assert.equal(contents.split(pattern).length, 3, 'Unique download factory observation anchor');
          contents = contents.replace(pattern, '$1\nwindow.__catalogCounters.sinks++;');
          if (slots) contents = contents.replace(pattern, '$1\nwindow.__catalogSlots = () => frames.map(slot => ({ busy: slot.busy, src: slot.frame.getAttribute("src"), connected: slot.frame.isConnected }));');
        }
        return { loader: 'ts', contents };
      });
    } }],
  });
  report.inputs = await Promise.all(Object.keys(bundle.metafile.inputs).filter(file => !file.startsWith('<')).map(async file => ({
    file, sha256: createHash('sha256').update(await readFile(file)).digest('hex'),
  })));
  return bundle.outputFiles[0].text;
}
export async function snapshotFileProduct(page) {
  return page.evaluate(() => {
    const owner = window.__catalogOwner();
    return { draft: owner.fileDraft.entries().map(({ sourceId }) => sourceId),
      sources: Array.from(owner.fileSources.keys(), id => (owner.fileSender ?? owner.fileDispatch)?.get(id)),
      received: (owner.fileReceiver ?? owner.fileRequests)?.records(),
      rows: (owner.view.messages ?? []).filter(message => message.file).map(({ id, file }) => ({ id, file })),
      counters: { ...window.__catalogCounters }, frames: window.__downloadProbe.frames,
      binaryBytes: window.__downloadProbe.binaryBytes, transfers: window.__downloadProbe.transfers, downloads: window.__downloadProbe.downloads,
      pickerCalls: window.__downloadProbe.pickerCalls, iframes: document.querySelectorAll('iframe').length,
      protecting: window.__downloadProbe.beforeUnload.size, fileActivity: owner.fileActivity.size,
      requestActivity: owner.requestActivity.size, reservedBytes: window.__catalogResources.usedBytes };
  });
}

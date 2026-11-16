import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { build } from 'esbuild';
import { verifyFileV2MeasurementLayers } from './transfer-file-v2-measurement-layers.mjs';
import { messageVisibleText } from './message-markdown-text.mjs';

const exec = promisify(execFile);
const V1_CHECKPOINT = '6c5069dd2bd019a7b64afe02adb41fbf2e321663';
const HASH_SOURCE_SHA256 = {
  1: '450b3dfc5e5e92672a2bcc985ccebbfb06b0dab21363a0e9a85cc9e8e8077e34',
  2: 'a141677cf339a66c7fd506b3ee99506f8d263179ef9be8d5f15b25da41c569d8',
};
const WAIT_SOURCE_SHA256 = '67919e292aa197f4882a83b94acb778dc0a2d7eb18aa78704684d85aecf76fb1';
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const BUFFER_WATERMARKS = {
  production: { dataHighWaterBytes: 16 * 1024, dataLowWaterBytes: 0 },
  '1m': { dataHighWaterBytes: 1024 * 1024, dataLowWaterBytes: 256 * 1024 },
  '256k': { dataHighWaterBytes: 256 * 1024, dataLowWaterBytes: 64 * 1024 },
  '64k': { dataHighWaterBytes: 64 * 1024, dataLowWaterBytes: 16 * 1024 },
  '16k': { dataHighWaterBytes: 16 * 1024, dataLowWaterBytes: 4 * 1024 },
};

export function fileV2MeasurementConfiguration(env = process.env) {
  const configuration = {
    sizeBytes: Number(env.TRANSFER_FILE_MEASUREMENT_BYTES ?? 16777216),
    sourceFilePath: env.TRANSFER_FILE_MEASUREMENT_SOURCE ? path.resolve(env.TRANSFER_FILE_MEASUREMENT_SOURCE) : null,
    version: Number(env.TRANSFER_FILE_MEASUREMENT_VERSION ?? 2),
    recipientCount: Number(env.TRANSFER_FILE_MEASUREMENT_RECIPIENTS ?? 1),
    requireLeaseRotation: env.TRANSFER_FILE_MEASUREMENT_REQUIRE_LEASE_ROTATION === '1',
    writeDelayMs: Number(env.TRANSFER_FILE_MEASUREMENT_WRITE_DELAY_MS ?? 0),
    ackDelayMs: Number(env.TRANSFER_FILE_MEASUREMENT_ACK_DELAY_MS ?? 0),
    layers: env.TRANSFER_FILE_MEASUREMENT_LAYERS === '1',
    bufferProfile: env.TRANSFER_FILE_MEASUREMENT_BUFFER_PROFILE ?? 'production',
    liveTranslation: Boolean(env.TRANSFER_TRANSLATION_PROVIDER_FILE),
    budgetMs: Number(env.TRANSFER_FILE_MEASUREMENT_BUDGET_MS ?? 2400000),
    textIntervalMs: Number(env.TRANSFER_FILE_MEASUREMENT_TEXT_INTERVAL_MS ?? 500),
  };
  assert.ok(Number.isSafeInteger(configuration.sizeBytes) && configuration.sizeBytes > 0);
  if (configuration.layers) assert.ok(configuration.sizeBytes >= 16 * 1024 * 1024, 'A/B/C diagnostics require at least the 16MiB calibration sample');
  assert.ok([1, 2].includes(configuration.version));
  assert.ok([1, 5].includes(configuration.recipientCount));
  if (configuration.recipientCount === 5) {
    assert.equal(configuration.version, 2, 'five-receiver measurement uses the current credit protocol');
    assert.equal(configuration.layers, false, 'diagnostic layers use the single-receiver comparison');
  }
  if (configuration.requireLeaseRotation) {
    assert.equal(configuration.version, 2);
    assert.equal(configuration.recipientCount, 1, 'lease acceptance observes the two-endpoint long transfer');
    assert.ok(configuration.budgetMs > 3600000 + 120000, 'real lease rotation requires an elapsed-hour experiment budget');
  }
  assert.ok(Object.hasOwn(BUFFER_WATERMARKS, configuration.bufferProfile));
  assert.ok(Number.isSafeInteger(configuration.budgetMs) && configuration.budgetMs >= 120000 && configuration.budgetMs <= 7200000);
  assert.ok(Number.isSafeInteger(configuration.textIntervalMs) && configuration.textIntervalMs >= 500 && configuration.textIntervalMs <= 30000);
  if (configuration.bufferProfile !== 'production') assert.equal(configuration.version, 2, 'buffer experiment requires current v2');
  for (const delay of [configuration.writeDelayMs, configuration.ackDelayMs]) {
    assert.ok(Number.isSafeInteger(delay) && delay >= 0 && delay <= 1000);
  }
  const minimumInjectedMs = Math.ceil(configuration.sizeBytes / (configuration.version === 1 ? 16356 : 256 * 1024))
    * (configuration.writeDelayMs + (configuration.version === 1 ? configuration.ackDelayMs : 0));
  assert.ok(minimumInjectedMs + 120000 < configuration.budgetMs, 'injected minimum duration must fit the explicit experiment budget');
  return configuration;
}

export async function buildFileV2Measurement(root, configuration) {
  const historical = configuration.version === 1;
  const source = async file => historical
    ? (await exec('git', ['show', `${V1_CHECKPOINT}:${file}`], { maxBuffer: 8 * 1024 * 1024 })).stdout
    : readFile(file, 'utf8');
  const astro = await source('src/pages/transfer.astro');
  const scripts = [...astro.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  assert.equal(scripts.length, 1);
  const html = await readFile('dist/transfer/index.html', 'utf8');
  const assets = [...html.matchAll(/<script[^>]+src="([^"\s]*transfer\.astro_astro_type_script[^"\s]+)"/g)];
  assert.equal(assets.length, 1);
  const assetPath = assets[0][1];
  const sources = [];
  const experimentWatermarks = configuration.bufferProfile === 'production' ? null : BUFFER_WATERMARKS[configuration.bufferProfile];
  const bufferExperiment = experimentWatermarks ? {
    ...experimentWatermarks,
    productionDataHighWaterBytes: BUFFER_WATERMARKS.production.dataHighWaterBytes,
    productionDataLowWaterBytes: BUFFER_WATERMARKS.production.dataLowWaterBytes,
    sourceReservationDeltaBytes: experimentWatermarks.dataHighWaterBytes - BUFFER_WATERMARKS.production.dataHighWaterBytes,
    boundary: 'Test build overrides both file-session constants after an exact source SHA guard, using production credit, frame, write batch and fairness inputs. Source reservation delta is experiment minus production.',
  } : null;
  const instrument = { name: 'bounded-file-integrity-timing', setup(builder) {
    builder.onLoad({ filter: /\/src\/lib\/transfer\/[^/]+\.(?:ts|mjs)$/ }, async args => {
      const file = path.relative(process.cwd(), args.path).split(path.sep).join('/');
      let contents = await source(file);
      const sha256 = digest(contents);
      let sites = 0;
      if (file === 'src/lib/transfer/file-protocol.ts') {
        assert.equal(sha256, HASH_SOURCE_SHA256[configuration.version], 'review the exact hash source before updating its timing guard');
        for (const [anchor, replacement] of [
          ['hash!.update(bytes);', "((globalThis as any).__nativeProduct?.measureHash ? (globalThis as any).__nativeProduct.measureHash('update', hash!, bytes) : hash!.update(bytes));"],
          [historical ? 'hash!.digest()' : "hash!.digest('binary')",
            `((globalThis as any).__nativeProduct?.measureHash ? (globalThis as any).__nativeProduct.measureHash('digest', hash!) : ${historical ? 'hash!.digest()' : "hash!.digest('binary')"})`],
        ]) {
          assert.equal(contents.split(anchor).length, 2, `expected one integrity timing anchor ${anchor}`);
          contents = contents.replace(anchor, replacement); sites++;
        }
      }
      if (!historical && file === 'src/lib/transfer/file-session.ts') {
        assert.equal(sha256, WAIT_SOURCE_SHA256, 'review the exact session source before updating its wait timing guard');
        for (const [anchor, replacement] of [
          ['t.waitReason = reason; t.waitAtMs = performance.now();',
            'const observedWaitAtMs = performance.now(); t.waitReason = reason; t.waitAtMs = observedWaitAtMs;'],
          ['const elapsed = performance.now() - t.waitAtMs;',
            'const elapsed = performance.now() - t.waitAtMs; (globalThis as any).__nativeProduct?.measureWait(reason, yieldTask, performance.now() - observedWaitAtMs);'],
        ]) {
          assert.equal(contents.split(anchor).length, 2, `expected one wait timing anchor ${anchor}`);
          contents = contents.replace(anchor, replacement); sites++;
        }
        if (configuration.recipientCount === 5) {
          const anchor = "() => t.source!.slice(offset, offset + length).arrayBuffer(), (buffer) => {";
          const replacement = "() => (globalThis as any).__nativeProduct.measureRead(t.offer.transferId, () => t.source!.slice(offset, offset + length).arrayBuffer()), (buffer) => {";
          assert.equal(contents.split(anchor).length, 2, 'expected one synchronous source ownership anchor');
          contents = contents.replace(anchor, replacement); sites++;
        }
        if (bufferExperiment) {
          for (const [anchor, replacement] of [
            ['export const FILE_BUFFER_BYTES_MAX = 16 * 1024;', `export const FILE_BUFFER_BYTES_MAX = ${bufferExperiment.dataHighWaterBytes};`],
            ['const FILE_BUFFER_BYTES_LOW = 0;', `const FILE_BUFFER_BYTES_LOW = ${bufferExperiment.dataLowWaterBytes};`],
          ]) {
            assert.equal(contents.split(anchor).length, 2, `expected one buffer experiment anchor ${anchor}`);
            contents = contents.replace(anchor, replacement); sites++;
          }
        }
      }
      sources.push({ file, sha256, sites });
      return { contents, loader: file.endsWith('.ts') ? 'ts' : 'js', resolveDir: path.dirname(args.path) };
    });
  } };
  const options = { stdin: { contents: scripts[0][1], loader: 'ts', resolveDir: path.resolve('src/pages'), sourcefile: 'transfer-measurement-bootstrap.ts' },
    bundle: true, write: false, platform: 'browser', format: 'esm', plugins: [instrument] };
  const product = await build(options);
  assert.equal(sources.reduce((total, item) => total + item.sites, 0), historical ? 2 : 4 + Number(configuration.recipientCount === 5) + (bufferExperiment ? 2 : 0));
  const verificationSources = await Promise.all([
    'scripts/verify/transfer-file-v2-measurement.mjs',
    'scripts/verify/transfer-file-v2-measurement-observer.mjs',
    'scripts/verify/transfer-file-v2-measurement-layers.mjs',
  ].map(async file => ({ file, sha256: digest(await readFile(file)) })));
  const observer = await build({ stdin: { contents: `import { observeFileV2Measurement } from './scripts/verify/transfer-file-v2-measurement-observer.mjs';\nobserveFileV2Measurement(${JSON.stringify(configuration)});`,
    loader: 'js', resolveDir: process.cwd() }, bundle: true, write: false, platform: 'browser', format: 'iife' });
  const result = { productScript: product.outputFiles[0].text, observerScript: observer.outputFiles[0].text, assetPath,
    evidence: { configuration, historicalCheckpoint: historical ? V1_CHECKPOINT : null,
      htmlSha256: digest(html), astroSha256: digest(astro), bootstrapSha256: digest(scripts[0][1]),
      originalAsset: { path: assetPath, sha256: digest(await readFile(path.join('dist', assetPath))) },
      productSha256: digest(product.outputFiles[0].text), observerSha256: digest(observer.outputFiles[0].text),
      integrityTimingSites: 2, waitTimingSites: historical ? 0 : 2, sourceOwnershipSites: Number(configuration.recipientCount === 5), bufferExperiment,
      integrityImplementation: historical ? '@noble/hashes 2.4.0' : 'hash-wasm 4.12.0', sources, verificationSources,
      boundary: historical ? 'Historical complete product JavaScript from the exact v1 checkpoint, current static HTML, identical native observer and local machine. Two transparent integrity timing sites.'
        : 'Current complete Astro bootstrap and product JavaScript with two integrity and two wait timing anchors. Five-receiver mode adds one synchronous source-read identity boundary preserving the original Promise. Wait totals use an independent start time.' } };
  await writeFile(path.join(root, 'measurement-product.js'), result.productScript);
  await writeFile(path.join(root, 'measurement-observer.js'), result.observerScript);
  return result;
}

function percentileBucket(stats, quantile) {
  if (!stats.latencyCount) return null;
  const wanted = Math.ceil(stats.latencyCount * quantile);
  let total = 0;
  for (let index = 0; index < stats.histogram.length; index++) {
    total += stats.histogram[index];
    if (total >= wanted) return { lowerMs: index ? stats.upperBoundsMs[index - 1] : 0, upperMs: stats.upperBoundsMs[index],
      upperUnbounded: stats.upperBoundsMs[index] === null };
  }
  return null;
}

export async function verifyFileV2Measurement({ pages, report, root, row, fixture, diskHash, prepareReceive, capture, dialog,
  setStage, configuration }) {
  const [source, target] = pages;
  const targets = pages.slice(1), recipientCount = configuration.recipientCount ?? 1;
  assert.equal(targets.length, recipientCount);
  const sizeBytes = configuration.sizeBytes;
  const id = `v${configuration.version}-${sizeBytes}-w${configuration.writeDelayMs}-a${configuration.ackDelayMs}${recipientCount === 5 ? '-five-receivers' : ''}`;
  const sourcePath = configuration.sourceFilePath ?? path.join(root, `${id}-source.bin`);
  const measurement = report.measurement = { configuration, id, sourcePath, sourceGenerated: !configuration.sourceFilePath, targets: [],
    boundary: 'Complete product with caller-supplied service authentication, one disk FileChooser source, serialized native GTK authorization and concurrent real saves. Fixed-capacity per-direction counters and histograms, independent host SHA.' };
  setStage('measurement-fixture');
  if (!configuration.sourceFilePath) await fixture(sourcePath, sizeBytes);
  measurement.sourceBefore = await diskHash(sourcePath);
  assert.equal(measurement.sourceBefore.sizeBytes, sizeBytes);
  setStage('measurement-select');
  await source.bringToFront();
  const ready = source.waitForEvent('filechooser');
  await source.getByRole('button', { name: '添加附件', exact: true }).click();
  await source.getByRole('dialog', { name: '添加附件', exact: true }).getByRole('button', { name: '文件', exact: true }).click();
  await (await ready).setFiles(sourcePath);
  await source.waitForFunction(size => window.__nativeProduct.selected[0]?.sizeBytes === size, sizeBytes);
  const sourceSession = await source.context().newCDPSession(source);
  try {
    const file = await sourceSession.send('Runtime.evaluate', {
      expression: 'window.__nativeProduct.layerSource',
    });
    assert.ok(file.result.objectId);
    try {
      const info = await sourceSession.send('DOM.getFileInfo', { objectId: file.result.objectId });
      measurement.browserSourcePath = await realpath(info.path);
      assert.equal(measurement.browserSourcePath, await realpath(sourcePath));
    } finally { await sourceSession.send('Runtime.releaseObject', { objectId: file.result.objectId }); }
  } finally { await sourceSession.detach(); }
  measurement.selection = await source.evaluate(() => window.__nativeProduct.selected[0]);
  assert.equal(measurement.selection.nativeFile, true); assert.equal(measurement.selection.trusted, true);
  await source.getByRole('button', { name: '发送', exact: true }).click();
  const sourceId = await source.locator('[data-direction=send]').last().getAttribute('data-message-id');
  const sourceMemberId = await source.evaluate(() => window.__nativeProduct.memberId);
  for (const [index, page] of targets.entries()) {
    const offered = page.locator('[data-direction=receive][data-file-phase=offered]').last();
    await offered.waitFor();
    const record = { memberId: await page.evaluate(() => window.__nativeProduct.memberId),
      receiverId: await offered.getAttribute('data-message-id'), transferId: await offered.getAttribute('data-transfer-id'),
      targetPath: path.join(root, `${id}${recipientCount === 5 ? `-target-${index}` : ''}-saved.bin`) };
    measurement.targets.push(record);
    await page.evaluate(({ transferId, memberId }) => window.__nativeProduct.confirmPeers([{ transferId, memberId }]),
      { transferId: record.transferId, memberId: sourceMemberId });
  }
  assert.equal(new Set(measurement.targets.map(record => record.transferId)).size, recipientCount);
  await source.evaluate(entries => window.__nativeProduct.confirmPeers(entries),
    measurement.targets.map(({ transferId, memberId }) => ({ transferId, memberId })));
  const { receiverId, transferId, targetPath } = measurement.targets[0];
  measurement.identity = { sourceId, receiverId, transferId };
  measurement.targetPath = targetPath;
  for (const [index, page] of targets.entries()) {
    const record = measurement.targets[index], offered = row(page, record.receiverId);
    record.preflight = await prepareReceive(page, offered);
    await capture(page, `${id}-target-${index}-before-receive.png`);
    await offered.getByRole('button', { name: '接收文件', exact: true }).click();
    setStage('measurement-picker'); await dialog('save', record.targetPath, `${id}-target-${index}-save-picker.png`);
  }
  measurement.preflight = measurement.targets[0].preflight;
  setStage('measurement-transfer');
  if (configuration.liveTranslation) {
    setStage('measurement-live-translation');
    await target.waitForFunction(size => {
      const written = window.__nativeProduct.snapshot().calls?.[0]?.actualWrittenBytes ?? 0;
      return written > 0 && written < size;
    }, sizeBytes);
    const progress = () => target.evaluate(() => {
      const snapshot = window.__nativeProduct.snapshot();
      return { atMs: performance.timeOrigin + performance.now(), writtenBytes: snapshot.direction.writtenBytes,
        actualWrittenBytes: snapshot.calls[0].actualWrittenBytes, productWrittenBytes: snapshot.calls[0].productWrittenBytes,
        filePhase: document.querySelector('[data-direction=receive]')?.dataset.filePhase };
    });
    const before = await progress();
    const text = '今天的文件已经开始传输，请保留 roomCode 和 API 标识。';
    await target.getByLabel('翻译显示语言', { exact: true }).selectOption('en');
    const [response] = await Promise.all([
      target.waitForResponse(response => new URL(response.url()).pathname === '/api/transfer/translate'
        && response.request().method() === 'POST', { timeout: 35000 }),
      (async () => {
        await source.getByLabel('输入消息', { exact: true }).fill(text);
        await source.getByRole('button', { name: '发送', exact: true }).click();
      })(),
    ]);
    const messageId = await source.locator('[data-message-id].is-own').last().getAttribute('data-message-id');
    assert.equal(response.status(), 200);
    const result = await response.json();
    assert.equal(result.revision, 1); assert.ok(result.text?.trim()); assert.notEqual(result.text, text);
    assert.ok(result.text.includes('roomCode') && result.text.includes('API'));
    await target.waitForFunction(({ messageId, text, translated }) => {
      const row = document.querySelector(`[data-message-id="${messageId}"]`);
      const visible = (node) => node?.textContent.replace(/\s+/g, ' ').trim();
      return visible(row?.querySelector(':scope > .transfer-message-text')) === translated
        && visible(row?.querySelector('[data-translation-original] .transfer-message-text')) === text
        && !row.querySelector('[data-translation-status]');
    }, { messageId, text: messageVisibleText(text), translated: messageVisibleText(result.text) });
    await source.waitForFunction(id => document.querySelector(`[data-message-id="${id}"] [data-message-delivery]`)
      ?.textContent.endsWith('：已确认接收'), messageId);
    const after = await progress();
    for (const snapshot of [before, after]) {
      assert.equal(snapshot.filePhase, 'transferring');
      assert.ok(snapshot.actualWrittenBytes > 0 && snapshot.actualWrittenBytes < sizeBytes);
    }
    assert.ok(after.actualWrittenBytes > before.actualWrittenBytes);
    await capture(target, `${id}-live-translation.png`);
    measurement.liveTranslation = { sourceText: text, translatedText: result.text, messageId, status: response.status(),
      before, after, originalPreserved: true, textAcknowledged: true,
      boundary: 'Real Pages/DO translation endpoint and live provider while original native writes advance. No translation routes intercepted.' };
    await target.getByLabel('翻译显示语言', { exact: true }).selectOption('original');
    report.checks.push('live-provider-translation-during-native-written-progress');
    setStage('measurement-transfer');
  }
  let stopped = false, sequence = 0;
  const textWork = async () => {
    while (!stopped) {
      for (const sender of pages) {
        const text = `measurement-${id}-${++sequence} 原文 <>&\n第二行`;
        await sender.getByLabel('输入消息', { exact: true }).fill(text);
        await sender.getByRole('button', { name: '发送', exact: true }).click();
        await Promise.all(pages.filter(page => page !== sender).map(receiver => receiver.getByText(text, { exact: true }).waitFor()));
        await sender.waitForFunction(() => window.__nativeProduct.text.pending === null);
        await sender.waitForFunction(count => {
          const deliveries = [...document.querySelectorAll('[data-message-delivery]')].at(-1)?.textContent.split('；') ?? [];
          return deliveries.length === count && deliveries.every(value => value.endsWith('：已确认接收'));
        }, recipientCount);
      }
      if (!stopped) await new Promise(resolve => setTimeout(resolve, configuration.textIntervalMs));
    }
  };
  let textFailure;
  const textWorker = textWork().catch(error => { textFailure = error; });
  const workerFailed = textWorker.then(() => {
    if (textFailure) throw textFailure;
    return new Promise(() => {});
  });
  try {
    const endpoints = [{ page: source, messageId: sourceId }, ...targets.map((page, index) => ({ page, messageId: measurement.targets[index].receiverId }))];
    await Promise.race([workerFailed, Promise.all(endpoints.map(async ({ page, messageId }) => {
      await page.waitForFunction(id => ['saved', 'failed', 'cancelled', 'rejected'].includes(
        document.querySelector(`[data-message-id="${id}"]`)?.dataset.filePhase), messageId, { timeout: configuration.budgetMs });
      assert.equal(await row(page, messageId).getAttribute('data-file-phase'), 'saved', `Product transfer ${messageId} terminal`);
    }))]);
  } finally { stopped = true; await textWorker; }
  if (textFailure) throw textFailure;
  setStage('measurement-hash');
  measurement.sourceAfter = await diskHash(sourcePath);
  assert.deepEqual(measurement.sourceAfter, measurement.sourceBefore);
  for (const record of measurement.targets) {
    record.received = await diskHash(record.targetPath);
    assert.deepEqual(record.received, measurement.sourceBefore);
  }
  measurement.received = measurement.targets[0].received;
  measurement.realms = await Promise.all(pages.map(page => page.evaluate(() => {
    window.__nativeProduct.seal(); return window.__nativeProduct.snapshot();
  })));
  measurement.paths = await Promise.all(pages.map(page => page.evaluate(() => window.__nativeProduct.rtcPaths())));
  for (const endpoint of measurement.paths) {
    const peers = endpoint.peers.filter(peer => peer.channels.some(channel => channel.label === 'transfer-file-v1' && channel.state === 'open'));
    assert.equal(peers.length, recipientCount, 'live product file RTC associations');
    for (const peer of peers) {
      assert.ok(peer.selectedPairId); assert.equal(peer.state, 'succeeded');
      for (const candidate of [peer.local, peer.remote]) { assert.ok(candidate?.candidateType); assert.ok(candidate.protocol); }
    }
  }
  const local = measurement.realms[0];
  for (const [index, realm] of measurement.realms.entries()) {
    const expectedDirections = index === 0 ? recipientCount : 1;
    assert.equal(realm.directions.length, expectedDirections);
    assert.deepEqual(realm.failures, {});
    assert.deepEqual(realm.diagnostics, []); assert.equal(realm.unexpectedDiagnostics, 0); assert.deepEqual(realm.unhandled, []);
    assert.equal(realm.hash.updateBytes, sizeBytes * expectedDirections);
    assert.equal(realm.hash.digestCount, expectedDirections); assert.equal(realm.hash.failures, 0);
    assert.equal(realm.text.pending, null); assert.equal(realm.text.unmatched, 0);
    assert.equal(realm.text.sent, realm.text.acknowledged); assert.ok(realm.text.acknowledged > 0);
    assert.equal(realm.text.peers.length, recipientCount);
    for (const peer of realm.text.peers) {
      assert.equal(peer.sent, peer.acknowledged); assert.ok(peer.acknowledged > 0); assert.equal(peer.unmatched, 0);
    }
    assert.equal(realm.text.activeSent, realm.text.activeAcknowledged);
    if (sizeBytes >= 1000000000) assert.ok(realm.text.activeAcknowledged > 0, 'large sample text ACK during written progress');
    if (realm.text.activeAcknowledged) {
      const worst = realm.text.worstActive;
      assert.equal(worst.durationMs, realm.text.activeLatency.latencyMaxMs);
      assert.equal(worst.ackAtMs - worst.sentAtMs, worst.durationMs);
      assert.ok(worst.writtenAtSend > 0 && worst.writtenAtSend < sizeBytes);
      assert.ok(worst.writtenAtAck >= worst.writtenAtSend && worst.writtenAtAck <= sizeBytes);
      assert.ok(Number.isSafeInteger(worst.fileBufferedAtSend) && worst.fileBufferedAtSend >= 0);
    }
    for (const latency of [realm.text, realm.text.activeLatency, realm.text.completedLatency, realm.text.zeroWrittenLatency]) {
      latency.p50Bucket = percentileBucket(latency, 0.5); latency.p95Bucket = percentileBucket(latency, 0.95);
    }
    for (const direction of realm.directions) {
      assert.equal(direction.native.valid, true); assert.equal(direction.native.complete, true);
      assert.equal(direction.wireBytes, sizeBytes); assert.equal(direction.writtenBytes, sizeBytes);
      if (configuration.version === 2) {
        assert.ok(direction.maxCreditBytes <= 32 * 1024 * 1024);
        assert.ok(direction.maxOutstandingBytes <= 32 * 1024 * 1024);
        assert.ok(direction.maxBufferedAmountBytes <= BUFFER_WATERMARKS[configuration.bufferProfile].dataHighWaterBytes + 16 * 1024);
      }
    }
  }
  for (const [index, record] of measurement.targets.entries()) {
    const remote = measurement.realms[index + 1];
    const sent = local.directions.find(direction => direction.transferId === record.transferId), received = remote.directions[0];
    assert.equal(sent.native.identity.peerId, record.memberId);
    assert.equal(received.native.identity.peerId, sourceMemberId);
    assert.equal(sent.creditDigest, received.creditDigest); assert.equal(sent.wireDigest, received.wireDigest);
    assert.equal(received.trustedBinaryFrames, received.binaryFrames);
    assert.equal(sent.readBytes, sizeBytes); assert.equal(sent.readPending, 0);
    assert.equal(sent.maxReadPending, 1); assert.ok(sent.maxReadBytes <= 1024 * 1024);
    if (configuration.version === 2 && sizeBytes >= 16 * 1024 * 1024) assert.ok(sent.firstAckChunks > 1);
    if (configuration.version === 1) assert.equal(sent.firstAckChunks, 1);
    for (const [realm, outgoing] of [[local, true], [remote, false]]) {
      for (const [type, sourceDirection, receiverDirection] of [
        ['file-offer', 'sent', 'received'], ['file-end', 'sent', 'received'], ['file-saved', 'received', 'sent'],
      ]) {
        const controls = realm.controls.filter(frame => frame.type === type && frame.transferId === record.transferId);
        assert.equal(controls.length, 1); assert.equal(controls[0].version, configuration.version); assert.equal(controls[0].sizeBytes, sizeBytes);
        assert.equal(controls[0].direction, outgoing ? sourceDirection : receiverDirection);
        if (type !== 'file-offer') assert.equal(controls[0].sha256, record.received.sha256);
      }
    }
    const call = remote.calls[0];
    for (const name of ['trusted', 'active', 'nativeHandle', 'nativeStream', 'sameRow']) assert.equal(call[name], true);
    assert.equal(call.actualWrittenBytes, sizeBytes); assert.equal(call.productWrittenBytes, sizeBytes);
    assert.equal(call.finalSizeBytes, sizeBytes); assert.equal(call.pendingWrites, 0); assert.equal(call.maxPendingWrites, 1);
    assert.ok(call.maxWriteBytes > 0 && call.maxWriteBytes <= 256 * 1024);
    for (const name of ['picker', 'createWritable', 'close', 'getFile']) {
      for (const layer of ['actualNative', 'productExposed']) {
        assert.equal(call[layer][name].started, 1); assert.equal(call[layer][name].settled, 1); assert.equal(call[layer][name].rejected, 0);
      }
    }
    const payloadMs = remote.hash.finalHashAtMs - received.firstBinaryAtMs;
    const completeMs = sent.savedAtMs - sent.firstReadAtMs;
    assert.ok(payloadMs > 0 && completeMs >= payloadMs);
    record.timing = { clock: 'performance.timeOrigin + performance.now() within each realm, no cross-realm subtraction',
      payload: { start: 'receiver first binary callback', end: 'receiver final successful SHA update following product-exposed native write',
        startedAtMs: received.firstBinaryAtMs, finishedAtMs: remote.hash.finalHashAtMs, durationMs: payloadMs, megabytesPerSecond: sizeBytes / payloadMs / 1000 },
      complete: { start: 'source first original Blob.arrayBuffer invocation', end: 'source file-saved receive callback',
        startedAtMs: sent.firstReadAtMs, finishedAtMs: sent.savedAtMs, durationMs: completeMs, megabytesPerSecond: sizeBytes / completeMs / 1000 },
      nativeWriteProductAndHashBoundaries: { actualWrittenBytes: call.actualWrittenBytes, productWrittenBytes: call.productWrittenBytes,
        finalProductWriteAtMs: call.lastProductWriteAtMs, finalHashAtMs: remote.hash.finalHashAtMs, finalAckSentAtMs: received.finalWrittenAtMs } };
    assert.ok(received.finalWrittenAtMs >= remote.hash.finalHashAtMs);
    await capture(targets[index], `${id}-target-${index}-saved.png`);
    report.samples.push({ id, sizeBytes, transferId: record.transferId, sourcePath, targetPath: record.targetPath,
      sha256: record.received.sha256, timing: record.timing });
  }
  measurement.timing = measurement.targets[0].timing;
  if (recipientCount === 5) {
    const starts = measurement.targets.map(record => record.timing.complete.startedAtMs);
    const finishes = measurement.targets.map(record => record.timing.complete.finishedAtMs);
    measurement.concurrent = { clock: 'source realm only', startedAtMs: Math.max(...starts), finishedAtMs: Math.min(...finishes),
      directions: recipientCount, nativeDialogsSerialized: true };
    measurement.concurrent.durationMs = measurement.concurrent.finishedAtMs - measurement.concurrent.startedAtMs;
    assert.ok(measurement.concurrent.durationMs > 0, 'all five original product transfers overlap after serialized GTK authorization');
  }
  measurement.payloadMultiplier = measurement.targets.reduce((total, record) => total + record.received.sizeBytes, 0) / sizeBytes;
  assert.equal(measurement.payloadMultiplier, recipientCount);
  if (configuration.requireLeaseRotation) {
    measurement.lease = measurement.realms.map(realm => realm.lease);
    for (const lease of measurement.lease) {
      assert.equal(lease.captured, true); assert.equal(lease.sameMember, true);
      assert.equal(lease.samePcs, true); assert.equal(lease.sameChannels, true);
      assert.ok(Math.abs(lease.initial.authorizationExpiresAtMs - lease.initial.atMs - 3600000) < 5000);
      assert.equal(lease.sockets.find(socket => socket.socketIndex === lease.initial.socketIndex)?.readyState, 3);
      assert.ok(lease.acceptances.some(accepted => accepted.type === 'resume-accepted'
        && accepted.socketIndex > lease.initial.socketIndex && accepted.authorizationExpiresAtMs > lease.initial.authorizationExpiresAtMs));
      assert.ok(lease.firstAfterExpiry?.activeDirections > 0);
      assert.ok(lease.latestAfterExpiry.atMs > lease.initial.authorizationExpiresAtMs);
      assert.ok(lease.latestAfterExpiry.writtenBytes > lease.firstAfterExpiry.writtenBytes);
    }
    report.checks.push('real-hour-lease-rotation-preserves-file-and-native-associations');
  }
  measurement.passed = true;
  if (configuration.layers) {
    measurement.layers = await verifyFileV2MeasurementLayers({ source, target, root, diskHash, dialog, setStage,
      sizeBytes, expectedSha256: measurement.received.sha256, version: configuration.version });
    report.checks.push('bounded-diagnostic-layers-a-b-c');
  }
  report.checks.push('bounded-real-native-measurement');
  console.log(`PASS FILE PRODUCT MEASUREMENT ${JSON.stringify({ id, recipients: recipientCount, ...measurement.timing })}`);
}

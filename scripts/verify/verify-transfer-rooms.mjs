import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { generateKeyPair, exportJWK, SignJWT } from 'jose';
import WebSocket from 'ws';
import { RoomMembership } from '../../workers/transfer-room/room-membership.mjs';
import { hasEmptyRequestBody } from '../../server/transfer/request-body.mjs';
import { generateRoomCode, normalizeRoomCode } from '../../server/transfer/room-code.mjs';
import { verifyRoomBrowser } from './transfer-room-browser.mjs';
import { verifySignaling } from './transfer-signaling.mjs';
import { verifyRoomResume } from './transfer-room-resume.mjs';
import { verifyRoomResumeBrowser } from './transfer-room-resume-browser.mjs';
import { verifyRtcBrowser } from './transfer-rtc-browser.mjs';
import { verifyRtcMeshBrowser } from './transfer-rtc-mesh-browser.mjs';
import { verifyTranslationBrowser } from './transfer-translation-browser.mjs';
import { verifyRtcFaultsBrowser } from './transfer-rtc-faults-browser.mjs';
import { verifyRtcLimitsBrowser } from './transfer-rtc-limits-browser.mjs';
import { verifyRtcAcksBrowser } from './transfer-rtc-acks-browser.mjs';
import { verifyRtcLifecycleBrowser } from './transfer-rtc-lifecycle-browser.mjs';
import { verifyRtcUiBrowser } from './transfer-rtc-ui-browser.mjs';
import { verifyFileProtectionBrowser } from './transfer-file-protection-browser.mjs';
import { verifyFileActivityBrowser, fileActivityLifecycleModes, fileActivitySourceModes, requestActivityBasicModes, requestActivityReplacementModes, requestActivityAsyncModes } from './transfer-file-activity-browser.mjs';
import { verifyFileProductBrowser } from './transfer-file-product-browser.mjs';
import { verifyFileProductNativeBrowser } from './transfer-file-product-native-browser.mjs';
import { verifyFileProductDownloadBrowser } from './transfer-file-product-download-browser.mjs';
import { verifyFileProductDownloadDesktop } from './transfer-file-product-download-desktop.mjs';
import { verifyFileProductDownloadLarge } from './transfer-file-product-download-large.mjs';
import { verifyTransferProductBootstrapBrowser } from './transfer-product-bootstrap-browser.mjs';
import { verifyTransferProductMeasurementBrowser, TRANSFER_DELAY_CASES, TRANSFER_PROGRESSIVE_CASES } from './transfer-product-measurement-browser.mjs';
import { processIdentity } from './transfer-process-sampler-client.mjs';
import { createHash } from 'node:crypto';
import { createInterface } from 'node:readline';
import { chromium } from 'playwright';
import { meshObserverScript } from './transfer-rtc-mesh-observer.mjs';

let stage = 'setup';
async function runLauncher() {
const withFileTurnoverProduct = process.argv.includes('--file-turnover-product');
if (withFileTurnoverProduct && process.argv.slice(2).length !== 1)
  throw new Error('Continuous file turnover must run alone');
const withFileQueueInteractionProduct = process.argv.includes('--file-queue-interaction-product');
if (withFileQueueInteractionProduct && process.argv.slice(2).length !== 1)
  throw new Error('Queue interaction scenarios must run alone');
const withFileQueueStateUiProduct = process.argv.includes('--file-queue-state-ui-product');
if (withFileQueueStateUiProduct && process.argv.slice(2).length !== 1)
  throw new Error('Queue state UI scenarios must run alone');
const withFileQueueWaitUiProduct = process.argv.includes('--file-queue-wait-ui-product');
if (withFileQueueWaitUiProduct && process.argv.slice(2).length !== 1)
  throw new Error('Waiting queue UI must run alone');
const withFileQueueNavigationProduct = process.argv.includes('--file-queue-navigation-product');
if (withFileQueueNavigationProduct && process.argv.slice(2).length !== 1)
  throw new Error('Protected queue navigation scenarios must run alone');
const withFileQueueReloadProduct = process.argv.includes('--file-queue-reload-product');
if (withFileQueueReloadProduct && process.argv.slice(2).length !== 1)
  throw new Error('Native receiver reload scenarios must run alone');
const withFileQueueExitProduct = process.argv.includes('--file-queue-exit-product');
if (withFileQueueExitProduct && process.argv.slice(2).length !== 1)
  throw new Error('Native queue exit scenarios must run alone');
const withFileQueueCleanupProduct = process.argv.includes('--file-queue-cleanup-product');
if (withFileQueueCleanupProduct && process.argv.slice(2).length !== 1)
  throw new Error('Native queue cleanup scenarios must run alone');
const withFileQueueRoomProduct = process.argv.includes('--file-queue-room-product');
if (withFileQueueRoomProduct && process.argv.slice(2).some(argument => argument !== '--file-queue-room-product'))
  throw new Error('Complete cross-room queue verification must run alone');
const withFileQueueGenerationProduct = process.argv.includes('--file-queue-generation-product');
if (withFileQueueGenerationProduct && process.argv.slice(2).some(argument => argument !== '--file-queue-generation-product'))
  throw new Error('Complete same-room generation product verification must run alone');
const withFileQueueSourceCloseProduct = process.argv.includes('--file-queue-source-close-product');
if (withFileQueueSourceCloseProduct && process.argv.slice(2).some(argument => argument !== '--file-queue-source-close-product'))
  throw new Error('Complete source closure product verification must run alone');
const withFileQueueSenderCancellationProduct = process.argv.includes('--file-queue-sender-cancellation-product');
if (withFileQueueSenderCancellationProduct && process.argv.slice(2).some(argument => argument !== '--file-queue-sender-cancellation-product'))
  throw new Error('Complete active sender cancellation product verification must run alone');
const withFileQueueCancellationProduct = process.argv.includes('--file-queue-cancellation-product');
if (withFileQueueCancellationProduct && process.argv.slice(2).some(argument => argument !== '--file-queue-cancellation-product'))
  throw new Error('Complete active receiver cancellation product verification must run alone');
const withFileQueueActionsProduct = process.argv.includes('--file-queue-actions-product');
if (withFileQueueActionsProduct && process.argv.slice(2).some(argument => argument !== '--file-queue-actions-product'))
  throw new Error('Complete queue actions product verification must run alone');
const withFileRetryProduct = process.argv.includes('--file-retry-product');
if (withFileRetryProduct && process.argv.slice(2).some(argument => argument !== '--file-retry-product'))
  throw new Error('Complete retry recipient product verification must run alone');
const withFileMultiProduct = process.argv.includes('--file-multi-product');
if (withFileMultiProduct && process.argv.slice(2).some(argument => argument !== '--file-multi-product'))
  throw new Error('Complete multi-recipient file product verification must run alone');
const withFileRetainedProduct = process.argv.includes('--file-retained-product');
if (withFileRetainedProduct && process.argv.slice(2).some(argument => argument !== '--file-retained-product'))
  throw new Error('Complete retained file product verification must run alone');
const withFileComposerProduct = process.argv.includes('--file-composer-product');
if (withFileComposerProduct && process.argv.slice(2).some(argument => argument !== '--file-composer-product'))
  throw new Error('Complete file composer product verification must run alone');
const withFileAppendProduct = process.argv.includes('--file-append-product');
if (withFileAppendProduct && process.argv.slice(2).some(argument => argument !== '--file-append-product'))
  throw new Error('Complete file append product verification must run alone');
const withFileInputProduct = process.argv.includes('--file-input-product');
if (withFileInputProduct && process.argv.slice(2).some(argument => argument !== '--file-input-product'))
  throw new Error('Complete file input product verification must run alone');
const withFileBatchProduct = process.argv.includes('--file-batch-product');
if (withFileBatchProduct && process.argv.slice(2).some(argument => argument !== '--file-batch-product'))
  throw new Error('Complete file batch product verification must run alone');
const withFileQueueProduct = process.argv.includes('--file-queue-product');
const queuePromptFlag = process.argv.find(argument => ['--file-queue-product-prompt-save', '--file-queue-product-prompt-cancel'].includes(argument));
if (withFileQueueProduct && process.argv.slice(2).some(argument => argument !== '--file-queue-product'))
  throw new Error('Complete file queue product verification must run alone');
if (queuePromptFlag && process.argv.slice(2).some(argument => argument !== queuePromptFlag))
  throw new Error('File queue product prompt save or cancel must run alone');
const withFileQueuePolicyProbe = process.argv.includes('--file-queue-policy-probe');
if (withFileQueuePolicyProbe && process.argv.slice(2).some(argument => argument !== '--file-queue-policy-probe'))
  throw new Error('File queue policy probe must run alone');
const withFileV4Product = process.argv.includes('--file-v4-product');
if (withFileV4Product && process.argv.slice(2).some(argument => argument !== '--file-v4-product'))
  throw new Error('Complete v4 product verification must run alone');
const withBrowser = process.argv.includes('--browser');
const withAndroidRoom = process.argv.includes('--android-room');
const withResumeBrowser = process.argv.includes('--resume-browser');
const withProductBootstrap = process.argv.includes('--product-bootstrap');
const measurementModes = [...TRANSFER_DELAY_CASES.map(item => `--product-delay-${item.id}`),
  ...TRANSFER_PROGRESSIVE_CASES.map(item => `--product-progressive-${item.id}`), '--product-text-control', '--product-resume-long', '--product-resume-smoke',
  '--product-calibration', '--product-measurement', '--product-measurement-cancel', '--product-measurement-startup-failure'].filter(mode => process.argv.includes(mode));
const measurementReferences = process.argv.filter(argument => argument.startsWith('--measurement-reference='));
const withSignaling = process.argv.includes('--signaling');
const withRtc = process.argv.includes('--rtc');
const withMesh = process.argv.includes('--mesh');
const withTranslation = process.argv.includes('--translation');
const withFaults = process.argv.includes('--faults');
const withLimits = process.argv.includes('--limits');
const withAcks = process.argv.includes('--acks');
const withRtcLifecycle = process.argv.includes('--rtc-lifecycle');
const withRtcUi = process.argv.includes('--rtc-ui');
const withFileProtection = process.argv.includes('--file-protection');
const withFileActivity = process.argv.includes('--file-activity');
const withFileActivityLifecycle = process.argv.includes('--file-activity-lifecycle');
const withFileActivityS066 = process.argv.includes('--file-activity-s066'); // Historical three-button subset only.
const withFileActivitySources = process.argv.includes('--file-activity-sources');
const withFileActivityRequestsBasic = process.argv.includes('--file-activity-requests-basic');
const withFileActivityRequestsReplacement = process.argv.includes('--file-activity-requests-replacement');
const withFileActivityRequestsAsync = process.argv.includes('--file-activity-requests-async');
const withFileProduct = process.argv.includes('--file-product');
const withFileProductDownload = process.argv.includes('--file-product-download');
const withFileProductDownloadPolicies = process.argv.includes('--file-product-download-policies');
const withFileProductDownloadActions = process.argv.includes('--file-product-download-actions');
const withFileProductDownloadTimeouts = process.argv.includes('--file-product-download-timeouts');
const withFileProductDownloadCancellation = process.argv.includes('--file-product-download-cancellation');
const withFileProductDownloadAdmission = process.argv.includes('--file-product-download-admission');
const withFileProductDownloadClosure = process.argv.includes('--file-product-download-source-closure');
const withFileProductDownloadDelivery = process.argv.includes('--file-product-download-delivery');
const withFileProductDownloadReceive = process.argv.includes('--file-product-download-receive');
const withFileProductDownloadSourceRead = process.argv.includes('--file-product-download-source-read');
const withFileProductDownloadGeneration = process.argv.includes('--file-product-download-generation');
const withFileProductDownloadMixed = process.argv.includes('--file-product-download-mixed');
if ([withFileProductDownload, withFileProductDownloadPolicies, withFileProductDownloadActions, withFileProductDownloadTimeouts, withFileProductDownloadCancellation, withFileProductDownloadAdmission, withFileProductDownloadClosure, withFileProductDownloadGeneration, withFileProductDownloadSourceRead, withFileProductDownloadReceive, withFileProductDownloadDelivery, withFileProductDownloadMixed].filter(Boolean).length > 1)
  throw new Error('Choose complete download suite, policies-only, receive-actions-only, timeouts-and-actions-only, cancellation-and-actions-only, admission-and-actions-only, source-closure-and-actions-only, generation-and-actions-only, source-read-and-actions-only, receive-recovery-and-actions-only, delivery-recovery-and-actions-only, or mixed-v2-v3-only subset');
const withFileProductDownloadDesktop = process.argv.includes('--file-product-download-desktop');
const withFileProductDownloadLarge = process.argv.includes('--file-product-download-large');
const withFileProductDownloadLargeSmoke = process.argv.includes('--file-product-download-large-smoke');
const withFileProductNative = process.argv.includes('--file-product-native');
const withFileProductNativeV2Measurement = process.argv.includes('--file-product-native-v2-measurement');
const translationProviderFile = process.env.TRANSFER_TRANSLATION_PROVIDER_FILE;
if (translationProviderFile && !withFileProductNativeV2Measurement) throw new Error('Live translation requires the native v2 measurement mode');
const withFileProductNativeCancel = process.argv.includes('--file-product-native-cancel');
const withFileProductNativeFaults = process.argv.includes('--file-product-native-faults');
const withFileProductNativeActiveCancel = process.argv.includes('--file-product-native-active-cancel');
const withFileProductNativeNarrowUiDark320 = process.argv.includes('--file-product-native-narrow-ui-dark-320');
const withFileProductNativeNarrowUiDark390 = process.argv.includes('--file-product-native-narrow-ui-dark-390');
const withFileProductNativeNarrowUiLight320 = process.argv.includes('--file-product-native-narrow-ui-light-320');
const withFileProductNativeNarrowUiLight390 = process.argv.includes('--file-product-native-narrow-ui-light-390');
const fileMeshModes = ['--file-product-native-mesh-normal', '--file-product-native-mesh-faults'].filter(mode => process.argv.includes(mode));
const withFileProductNativeMultiTarget = process.argv.includes('--file-product-native-multi-target');
const withFileProductNativeMultiAttachment = process.argv.includes('--file-product-native-multi-attachment');
const withFileProductNativeRootRetiredIncoming = process.argv.includes('--file-product-native-root-retired-incoming');
const withFileProductNativeRootBidirectional = process.argv.includes('--file-product-native-root-bidirectional');
const withFileProductNativeOwnerPageClose = process.argv.includes('--file-product-native-owner-page-close');
const withFileProductNativeOwnerReload = process.argv.includes('--file-product-native-owner-reload');
const withFileProductNativeOwnerSoftNavigation = process.argv.includes('--file-product-native-owner-soft-navigation');
const withFileProductNativeOwnerCrossRoom = process.argv.includes('--file-product-native-owner-cross-room');
const withFileProductNativePeerLifecycle = process.argv.includes('--file-product-native-peer-lifecycle');
const out = path.resolve('output/transfer-rooms', `run-${process.pid}`);
// A command may place this run's disposable SQLite state on a local test disk.
// Reports keep their PID-owned output directory; production bindings are unchanged.
const stateRoot = process.env.TRANSFER_VERIFY_STATE_ROOT ? path.resolve(process.env.TRANSFER_VERIFY_STATE_ROOT) : out;
const stateDirectories = ['worker', 'pages'].map((mode) => path.join(stateRoot, `${mode}-state-${process.pid}`));
const reportPath = path.join(out, 'report.json');
console.log(`TRANSFER_RUN ${JSON.stringify({ launcherPid: process.pid, outputRoot: out, reportPath })}`);
await mkdir(path.dirname(out), { recursive: true });
await mkdir(out, translationProviderFile ? { mode: 0o700 } : undefined); // A reused OS PID must not inherit reports from an older run.
const results = [];
const processes = [];
const sockets = new Set();
const report = { results, cloud: { status: 'not-verified', reason: 'Local suite does not exercise Cloudflare Access or a cloud deployment.' } };
if (withFileV4Product) report.selectedScope = 'complete-current-product-versus-pinned-v4';
const androidRoomState = { browser: null, context: null, page: null, input: null, credentialPath: null };
const releaseAndroidFileProbe = (page) => page.evaluate(() => window.__androidFileProbe?.release() ?? false);

function installAndroidFileProbe({ name, sizeBytes, hold, remoteMemberId }) {
  const pair = window.__mesh.pairs.find((entry) => entry.remoteMemberId === remoteMemberId);
  const channel = pair?.fileChannel;
  const input = document.querySelector('[data-file-input="file"]');
  if (channel?.readyState !== 'open' || !input) throw new Error('File channel or input not ready');

  const wire = { offerFrames: 0, acceptFrames: 0, binaryFrames: 0, binaryBytes: 0, payloadBytes: 0,
    rejectFrames: 0, cancelFrames: 0, deliveredFrames: 0 };
  const gate = { armed: false, holding: false, released: false, reads: 0, nativeReadBytes: 0,
    heldOffset: null, heldBytes: null };
  let offerFrame = null, offerIdHex, file, originalSlice, ownSlice, slice;
  const releaseGate = Promise.withResolvers(), firstPayload = Promise.withResolvers();
  const send = channel.send;
  const parseControl = (data) => {
    if (typeof data !== 'string') return null;
    try { return JSON.parse(data); } catch { return null; }
  };
  const onFileChange = () => {
    file = input.files?.[0];
    if (!hold || file?.name !== name || file.size !== sizeBytes) return;
    originalSlice = file.slice;
    ownSlice = Object.getOwnPropertyDescriptor(file, 'slice');
    // Patch only the File selected by this input. The session prefetches the
    // second slice; keep its real native result pending after the first payload.
    slice = function (start, ...args) {
      const blob = Reflect.apply(originalSlice, this, [start, ...args]);
      if (this !== file || gate.released) return blob;
      const arrayBuffer = blob.arrayBuffer;
      blob.arrayBuffer = async function () {
        const read = ++gate.reads;
        const buffer = await Reflect.apply(arrayBuffer, this, []);
        gate.nativeReadBytes += buffer.byteLength;
        if (read === 2 && !gate.released) {
          await Promise.race([firstPayload.promise, releaseGate.promise]);
          if (!gate.released) {
            gate.holding = true;
            gate.heldOffset = start;
            gate.heldBytes = buffer.byteLength;
            await releaseGate.promise;
          }
        }
        return buffer;
      };
      return blob;
    };
    Object.defineProperty(file, 'slice', { configurable: true, writable: true, value: slice });
    gate.armed = true;
  };
  function recordControl(frame) {
    if (!offerFrame || frame?.transferId !== offerFrame.transferId) return;
    if (frame.type === 'file-accept') wire.acceptFrames++;
    if (frame.type === 'file-reject') wire.rejectFrames++;
    if (frame.type === 'file-cancel') wire.cancelFrames++;
    if (frame.type === 'file-delivered') wire.deliveredFrames++;
  }
  const onReceive = ({ data, isTrusted }) => { if (isTrusted) recordControl(parseControl(data)); };
  function observeSend(data) {
    Reflect.apply(send, this, [data]);
    const frame = parseControl(data);
    if (frame?.type === 'file-offer' && frame.name === name && frame.sizeBytes === sizeBytes) {
      const { version, transferId, sourceId, sourceGeneration } = frame;
      if (!offerFrame) {
        offerFrame = { type: 'file-offer', version, transferId, sourceId, sourceGeneration, sizeBytes,
          direction: 'sent', channelLabel: channel.label, channelProtocol: channel.protocol,
          remoteMemberId, outcome: 'native-send', atMs: Date.now() };
        offerIdHex = transferId.replaceAll('-', '');
      }
      wire.offerFrames++;
    } else if (offerFrame && data instanceof ArrayBuffer && data.byteLength > 28
      && new DataView(data).getUint32(0) === 0x52534631) {
      const id = Array.from(new Uint8Array(data, 4, 16), (byte) => byte.toString(16).padStart(2, '0')).join('');
      if (id !== offerIdHex) return;
      wire.binaryFrames++;
      wire.binaryBytes += data.byteLength;
      wire.payloadBytes += data.byteLength - 28;
      firstPayload.resolve();
    } else recordControl(frame);
  }
  channel.send = observeSend;
  channel.addEventListener('message', onReceive);
  if (hold) input.addEventListener('change', onFileChange, { capture: true, once: true });
  window.__androidFileProbe = {
    get offerFrame() { return offerFrame; },
    gate,
    status() {
      const id = 'file-source:' + offerFrame?.sourceId;
      const row = document.querySelector('[data-message-id="' + id + '"]');
      const receiver = row?.querySelector('[data-receiver-id="' + remoteMemberId + '"]');
      return { row: row ? { messageId: id, phase: row.dataset.filePhase,
        transferId: receiver?.dataset.transferId ?? null, progress: receiver?.querySelector('progress')?.value ?? null,
        hint: row.querySelector('[data-file-hint]')?.textContent ?? null } : null, wire, gate };
    },
    unhold() {
      gate.holding = false;
      gate.released = true;
      releaseGate.resolve();
      if (slice && file?.slice === slice) {
        if (ownSlice) Object.defineProperty(file, 'slice', ownSlice);
        else delete file.slice;
      }
      input.removeEventListener('change', onFileChange, true);
    },
    release() {
      this.unhold();
      if (channel.send === observeSend) channel.send = send;
      channel.removeEventListener('message', onReceive);
      delete window.__androidFileProbe;
      return true;
    },
  };
}
const event = (target, name, timeout = 10000) => once(target, name, { signal: AbortSignal.timeout(timeout) }).catch(() => { throw new Error(`Timed out awaiting ${name}; readyState=${target.readyState}; releaseStage=${report.releaseStage}`); });
const check = async (name, work) => {
  stage = name;
  await work();
  results.push({ name, passed: true });
  console.log(`PASS ${name}`);
};
const keys = await generateKeyPair('RS256', { extractable: true });
const other = await generateKeyPair('RS256');
const jwk = { ...await exportJWK(keys.publicKey), kid: 's023-fixture', alg: 'RS256', use: 'sig' };
let jwksStatus = 200;
let jwksBody = { keys: [jwk] };
const jwks = createServer((request, response) => {
  response.writeHead(jwksStatus, { 'content-type': 'application/json' });
  response.end(JSON.stringify(jwksBody));
});
await new Promise((resolve, reject) => { jwks.once('error', reject); jwks.listen(0, '127.0.0.1', resolve); });
report.runtime = { launcherPid: process.pid, outputRoot: out, reportPath, stateDirectories, ports: [jwks.address().port] };
const issuer = `http://127.0.0.1:${jwks.address().port}`;
const env = { ACCESS_ISSUER: issuer, ACCESS_AUD: 's023-isolated-fixture' };
const translationSecrets = [];
if (translationProviderFile) {
  const rootKey = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64');
  translationSecrets.push(rootKey);
  env.TRANSLATION_KEYRING = JSON.stringify({ active: 'fixture-live', keys: {
    'fixture-live': rootKey,
  } });
}
const signed = (claims = {}, options = {}) => new SignJWT({
  iss: issuer, aud: env.ACCESS_AUD, sub: 'fixture-a', exp: Math.floor(Date.now() / 1000) + 300, ...claims,
}).setProtectedHeader({ alg: 'RS256', kid: 's023-fixture', ...options.header }).sign(options.key ?? keys.privateKey);
const freePort = async () => {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
};
function start(name, args) {
  const child = spawn(process.execPath, ['node_modules/wrangler/bin/wrangler.js', ...args], {
    detached: true, env: { ...process.env, WRANGLER_SEND_METRICS: 'false', BROWSER: 'none' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', (data) => { log += data; });
  child.stderr.on('data', (data) => { log += data; });
  processes.push({ child, name, log: () => translationSecrets.reduce((value, secret) => value.replaceAll(secret, '[REDACTED]'), log), identity: (measurementModes.length || fileMeshModes.length || withFileProductNativeV2Measurement || withTranslation) ? processIdentity(child.pid, 'wrangler-workerd') : null });
  return child;
}
async function ready(url, child) {
  // Android room mode permits cold Wrangler/workerd startup; other verification
  // modes keep their existing bounded startup window.
  const deadline = Date.now() + (withAndroidRoom ? 120000 : 45000);
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) throw new Error('Runtime exited before ready');
    try { await fetch(url, { signal: AbortSignal.timeout(1000) }); return; } catch {}
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  const runtime = processes.find((item) => item.child === child);
  throw new Error('Runtime readiness timeout: ' + (runtime?.log().slice(-1200) || 'no runtime output'));
}
function connect(base, token, roomCode, extra = {}, observation) {
  return new Promise((resolve, reject) => {
    if (observation) observation.connectStartedAtMs = Date.now();
    const timeout = setTimeout(() => { socket.terminate(); reject(new Error('WebSocket first-frame timeout')); }, 10000);
    const socket = new WebSocket(`${base.replace('http:', 'ws:')}/api/transfer/rooms/${roomCode}/ws`, {
      headers: { ...(token ? { 'Cf-Access-Jwt-Assertion': token } : {}), ...extra }, handshakeTimeout: 10000,
    });
    sockets.add(socket);
    socket.frames = [];
    socket.on('message', (data) => socket.frames.push(JSON.parse(data.toString())));
    socket.on('error', () => { clearTimeout(timeout); reject(new Error('WebSocket connection failed')); });
    socket.on('close', (code, reason) => {
      sockets.delete(socket);
      if (observation) {
        observation.closedAtMs = Date.now(); observation.closeCode = code;
        const category = reason.toString();
        observation.closeCategory = ['join-timeout', 'authorization-expired', 'room-expired', 'left', 'connection-closed'].includes(category) ? category : 'other';
      }
    });
    socket.on('unexpected-response', (_, response) => { clearTimeout(timeout); response.resume(); resolve({ status: response.statusCode }); socket.terminate(); });
    socket.once('message', (data) => {
      clearTimeout(timeout);
      if (observation) observation.firstFrameAtMs = Date.now();
      resolve({ status: 101, socket, message: JSON.parse(data.toString()) });
    });
  });
}
async function frame(socket, type, predicate = () => true, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const index = socket.frames.findIndex((item) => item.type === type && predicate(item));
    if (index !== -1) return socket.frames.splice(index, 1)[0];
    if (socket.readyState === WebSocket.CLOSED) throw new Error(`Socket closed awaiting ${type}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Frame timeout: ${type}`);
}
function send(socket, data) { socket.send(JSON.stringify(data)); }
async function join(base, token, code, observation) {
  const result = await connect(base, token, code, {}, observation);
  assert.equal(result.status, 101);
  assert.equal(result.message.type, 'join-required');
  send(result.socket, { type: 'join' });
  if (observation) observation.joinSentAtMs = Date.now();
  const accepted = await frame(result.socket, 'join-accepted');
  if (observation) observation.joinAcceptedAtMs = Date.now();
  return { socket: result.socket, accepted };
}
async function leave(socket) {
  if (socket.readyState !== WebSocket.OPEN) return;
  const closed = event(socket, 'close');
  send(socket, { type: 'leave' });
  await closed;
}
async function createRoom(base, token, body) {
  const response = await fetch(`${base}/api/transfer/rooms`, {
    method: 'POST', headers: token ? { 'Cf-Access-Jwt-Assertion': token } : {}, ...(body ? { body } : {}),
  });
  return { status: response.status, body: await response.json() };
}

try {
  await check('empty workerd-style POST streams allowed; nonempty and stalled streams rejected with bounded read', async () => {
    const bodyRequest = (body) => new Request('http://127.0.0.1/api/transfer/rooms', { method: 'POST', body, duplex: 'half' });
    assert.equal(await hasEmptyRequestBody(bodyRequest(new ReadableStream({ start(controller) { controller.close(); } }))), true);
    assert.equal(await hasEmptyRequestBody(bodyRequest('client-selected-room')), false);
    const startedAtMs = Date.now();
    assert.equal(await hasEmptyRequestBody(bodyRequest(new ReadableStream())), false);
    assert.ok(Date.now() - startedAtMs < 3000);
  });
  await check('room-code normalization and CSPRNG output have one canonical rule', async () => {
    assert.equal(normalizeRoomCode(' 000000 '), '000000');
    assert.equal(normalizeRoomCode('012345'), '012345');
    for (const code of [0, 123456, null, '', '12345', '1234567', 'Room-123456', '１２３４５６',
      '123456789012', 'Room-123456789012', 'room-000000000000']) assert.equal(normalizeRoomCode(code), null);
    const nativeRandom = crypto.getRandomValues;
    let calls = 0;
    try {
      crypto.getRandomValues = bytes => {
        bytes.fill(255);
        if (++calls === 2) bytes.set([0, 10, 20, 30, 40, 50]);
        return bytes;
      };
      assert.equal(generateRoomCode(), '000000'); assert.equal(calls, 2, 'Rejected bytes do not become digits');
      crypto.getRandomValues = bytes => { bytes.set([0, 1, 2, 3, 4, 249]); return bytes; };
      assert.equal(generateRoomCode(), '012349');
    } finally { crypto.getRandomValues = nativeRandom; }
    assert.ok(Array.from({ length: 1000 }, generateRoomCode).every(code => /^\d{6}$/.test(code)));
  });
  await check('focused lifecycle/allocator branches: collision retry, live marker immutable, failed final broadcast cannot revive', async () => {
    const values = new Map();
    const context = {
      blockConcurrencyWhile: work => work(),
      storage: {
        transaction: async work => work(),
        get: async (key) => structuredClone(values.get(key)), put: async (key, value) => values.set(key, structuredClone(value)),
        setAlarm: async () => {}, deleteAlarm: async () => {}, deleteAll: async () => values.clear(),
      },
      getWebSockets: () => [],
    };
    let attempts = 0, forceCollision = false;
    const destinations = [];
    const fixture = new RoomMembership(context, { ...env, TRANSFER_ROOM: {
      idFromName: (name) => { assert.match(name, /^room:\d{6}$/); destinations.push(name); return name; },
      get: () => ({ fetch: async () => { attempts++; return new Response('{}', { status: forceCollision || attempts === 1 ? 409 : 201 }); } }),
    } });
    const token = await signed();
    const creation = new Request('http://127.0.0.1/api/transfer/rooms', { method: 'POST', headers: { 'Cf-Access-Jwt-Assertion': token } });
    assert.equal((await fixture.allocate(creation, 'fixture-hash')).status, 201);
    assert.equal(attempts, 2);
    assert.equal(destinations.length, 2);
    attempts = 0; forceCollision = true;
    const exhausted = await fixture.allocate(creation, 'fixture-hash');
    assert.equal(exhausted.status, 503);
    assert.deepEqual(await exhausted.json(), { error: 'room-allocation-unavailable' });
    assert.equal(attempts, 6);
    values.clear();
    const internal = new Request('http://127.0.0.1/internal/transfer/rooms/000000', { method: 'POST', headers: { 'Cf-Access-Jwt-Assertion': token } });
    assert.equal((await fixture.fetch(internal)).status, 201);
    assert.equal(values.get('room').roomCode, '000000');
    const marker = structuredClone(values.get('room'));
    const diagnostic = await fixture.fetch(new Request('http://127.0.0.1/api/transfer/rooms/000000/ws', {
      headers: { 'Cf-Access-Jwt-Assertion': token },
    }));
    assert.equal(diagnostic.status, 426);
    assert.equal(diagnostic.headers.get('Upgrade'), 'websocket');
    report.application426Upgrade = diagnostic.headers.get('Upgrade');
    assert.equal((await fixture.fetch(internal)).status, 409);
    assert.deepEqual(values.get('room'), marker);
    const socket = (expired, fails) => ({
      readyState: WebSocket.OPEN,
      state: { kind: 'room', phase: 'joined', expiresAtMs: Date.now() + (expired ? -1000 : 60000), memberId: expired ? 'early' : 'last', displayName: 'peer' },
      deserializeAttachment() { return this.state; }, serializeAttachment(state) { this.state = state; },
      close() { this.readyState = WebSocket.CLOSED; },
      send() { if (fails) throw new Error('fixture send failure'); },
    });
    const peers = [socket(true, false), socket(false, true)];
    context.getWebSockets = () => peers;
    const legacyMarker = { ...marker, hasJoined: true };
    delete legacyMarker.members;
    values.set('room', structuredClone(legacyMarker));
    assert.equal(await fixture.reconcile(), null);
    assert.equal(values.size, 0);
    assert.equal(fixture.members().length, 0);
    const expired = socket(true, false), live = socket(false, false);
    let expiredReplies = 0;
    expired.send = () => expiredReplies++;
    context.getWebSockets = () => [expired, live];
    values.set('room', structuredClone(legacyMarker));
    await fixture.webSocketMessage(expired, '{"type":"ping"}');
    assert.equal(expired.state.phase, 'left');
    assert.equal(expiredReplies, 0);
    assert.equal(fixture.members().length, 1);
    report.focusedBranches = 'Node fixtures; real binding/WS behavior tested separately below';
  });
  const workerPort = await freePort(), pagesPort = await freePort();
  const workerInspectorPort = await freePort(), pagesInspectorPort = await freePort();
  report.runtime.ports.push(workerPort, pagesPort, workerInspectorPort, pagesInspectorPort);
  const name = `s023-rooms-${process.pid}`;
  stage = 'prepare-runtime-state';
  for (const directory of stateDirectories) await mkdir(directory, translationProviderFile ? { mode: 0o700 } : undefined);
  const config = JSON.parse(await readFile('workers/transfer-room/wrangler.jsonc', 'utf8'));
  config.name = name; config.main = path.resolve('workers/transfer-room/index.mjs'); config.vars = env;
  if (process.argv.includes('--text-read-legacy-server')) {
    const { exportLegacyTextReadInputs } = await import('./transfer-text-read-capability-browser.mjs');
    const historical = await exportLegacyTextReadInputs(out);
    config.main = path.join(historical.directory, 'workers/transfer-room/index.mjs');
    report.legacyServer = { revision: historical.revision, inputs: historical.inputs };
  }
  if (translationProviderFile) {
    const githubFixturePath = path.join(out, 'worker-github-fixture.mjs');
    const productionModule = JSON.stringify(config.main);
    await writeFile(githubFixturePath, `import { TransferRoom as ProductionTransferRoom } from ${productionModule};
export { default } from ${productionModule};
export class TransferRoom extends ProductionTransferRoom {
  constructor(ctx, env) {
    super(ctx, env);
    this.translation.githubFetcher = async (url, init) => {
      if (url !== 'https://api.github.com/repos/ruansilver/ruansilver') throw new Error('unexpected GitHub URL');
      return Response.json({ permissions: { push: init.headers.Authorization === 'Bearer isolated-native-admin' } });
    };
  }
}
`);
    config.main = githubFixturePath;
  }
  const configPath = path.join(out, 'worker.local.json');
  await writeFile(configPath, JSON.stringify(config), translationProviderFile ? { mode: 0o600 } : undefined);
  const worker = start('worker', ['dev', '--config', configPath, '--ip', '127.0.0.1', '--port', String(workerPort), '--inspector-port', String(workerInspectorPort), '--persist-to', stateDirectories[0]]);
  const workerBase = `http://127.0.0.1:${workerPort}`;
  await ready(workerBase, worker);
  const pages = start('pages', ['pages', 'dev', 'dist', '--ip', '127.0.0.1', '--port', String(pagesPort), '--inspector-port', String(pagesInspectorPort), '--do', `TRANSFER_ROOM=TransferRoom@${name}`, '--binding', `ACCESS_ISSUER=${issuer}`, '--binding', `ACCESS_AUD=${env.ACCESS_AUD}`, '--persist-to', stateDirectories[1]]);
  const verificationHost = process.env.TRANSFER_VERIFY_HOST ?? '127.0.0.1';
  assert.match(verificationHost, /^[a-z0-9.-]+$/i, 'verification host must be a plain hostname');
  const base = `http://${verificationHost}:${pagesPort}`;
  await ready(base, pages);
  if (translationProviderFile) {
    stage = 'configure-live-translation';
    const provider = JSON.parse(await readFile(translationProviderFile, 'utf8'));
    translationSecrets.push(provider.apiKey);
    const response = await fetch(`${base}/api/transfer/admin/translation`, { method: 'PUT',
      headers: { Authorization: 'Bearer isolated-native-admin',
        Origin: base, 'Content-Type': 'application/json' },
      body: JSON.stringify({ revision: 0, ...provider, dailyLimit: 1000, minuteLimit: 600 }),
      signal: AbortSignal.timeout(10000) });
    assert.equal(response.status, 200);
    const settings = await response.json();
    report.liveTranslationProvider = { baseUrl: settings.baseUrl, model: settings.model, revision: settings.revision,
      boundary: 'Explicit private configuration sent through the real admin API with isolated GitHub permission responses. Translation calls use the actual provider.' };
  }
  if (withAndroidRoom) {
    stage = 'android-room-desktop-peer';
    if (process.argv.slice(2).some((argument) => argument.startsWith('--') && argument !== '--android-room')) throw new Error('Android room mode cannot be combined with suite scenarios');
    const androidSubject = 's089-android-' + process.pid;
    const desktopSubject = 's089-desktop-' + process.pid;
    const androidToken = await signed({ sub: androidSubject, exp: Math.floor(Date.now() / 1000) + 3600 });
    const desktopToken = await signed({ sub: desktopSubject, exp: Math.floor(Date.now() / 1000) + 3600 });
    const credentialDirectory = path.join(out, 'android');
    await mkdir(credentialDirectory, { recursive: true, mode: 0o700 });
    androidRoomState.credentialPath = path.join(credentialDirectory, 'headers.json');
    await writeFile(androidRoomState.credentialPath, JSON.stringify({ headers: { 'Cf-Access-Jwt-Assertion': androidToken }, expiresAtMs: Date.now() + 3600000 }) + '\n', { mode: 0o600 });
    const room = await createRoom(base, desktopToken);
    assert.equal(room.status, 201, JSON.stringify(room.body));
    const roomCode = room.body.roomCode;
    androidRoomState.browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--proxy-bypass-list=<-loopback>;127.0.0.1;localhost'] });
    const context = await androidRoomState.browser.newContext({ viewport: { width: 1440, height: 900 }, extraHTTPHeaders: { 'Cf-Access-Jwt-Assertion': desktopToken } });
    context.setDefaultTimeout(20000);
    await context.route('**/*', async (route) => {
      const requestUrl = new URL(route.request().url());
      if (requestUrl.origin === base) await route.continue();
      else await route.abort();
    });
    await context.addInitScript({ content: meshObserverScript });
    const page = await context.newPage();
    androidRoomState.page = page;
    const pageErrors = [];
    page.on('pageerror', (error) => pageErrors.push({ name: error.name }));
    await page.route(base + '/api/transfer/turn/credentials', async (route) => {
      const identity = route.request().postDataJSON();
      assert.equal(identity.roomCode, roomCode);
      assert.equal(typeof identity.memberId, 'string');
      assert.equal(typeof identity.rtcGeneration, 'string');
      const nowMs = Date.now();
      await route.fulfill({ status: 200, json: { available: true, iceServers: [{ urls: 'turn:turn.cloudflare.com:3478?transport=udp', username: 'isolated-s089', credential: 'isolated-s089' }], expiresAtMs: nowMs + 3000000, refreshAfterMs: 2400000 }, headers: { 'Cache-Control': 'no-store' } });
    });
    await page.goto(base + '/transfer/?room=' + roomCode, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#transfer-app[data-controller-ready="true"]');
    await page.locator('[data-action="join-shared"]').click();
    // The desktop peer is the room creator and has no RTC counterpart until
    // Android joins. Emit readiness after its real WS join, then let the
    // device establish the native RTC/text channels.
    await page.waitForFunction(() => document.querySelector('#transfer-app')?.dataset.screen === 'chat' && ['joined', 'connected'].includes(document.querySelector('#transfer-app')?.dataset.connection ?? '') && window.__mesh?.selfId);
    let sentFiles = 0, currentFile = null;
    androidRoomState.input = createInterface({ input: process.stdin, terminal: false });
    console.log('TRANSFER_ANDROID_ROOM ' + JSON.stringify({ base, pagesPort, roomCode, androidUrl: base + '/transfer/?room=' + roomCode, fixturePath: androidRoomState.credentialPath, subject: androidSubject, expiresAtMs: Date.now() + 3600000, desktop: 'Joined real local Pages/DO room through headless Chrome with native RTCPeerConnection and text channel.' }));
    for await (const raw of androidRoomState.input) {
      let command;
      try {
        command = JSON.parse(raw);
        let result;
        if (command.op === 'status') {
          result = await page.evaluate(() => ({ screen: document.querySelector('#transfer-app')?.dataset.screen, connection: document.querySelector('#transfer-app')?.dataset.connection, selfId: window.__mesh.selfId, members: window.__mesh.members.map(({ memberId, displayName }) => ({ memberId, displayName })), peers: window.__mesh.pairs.map(({ remoteMemberId, pc, textChannel }) => ({ remoteMemberId, connection: pc.connectionState, signaling: pc.signalingState, textChannel: textChannel?.readyState })), sockets: window.__mesh.sockets.map(({ readyState }) => readyState), errors: window.__mesh.errors, textReadFrames: window.__mesh.frames.filter(frame => frame.type === 'text-read') }));
          result.pageErrors = pageErrors;
        } else if (command.op === 'read-text') {
          const stream = await page.locator('[data-message-stream]').boundingBox();
          await page.mouse.move(stream.x + 20, stream.y + 20);
          await page.mouse.move(stream.x + 60, stream.y + 40, { steps: 5 });
          await page.waitForFunction(() => window.__mesh.frames.some(frame => frame.type === 'text-read' && frame.direction === 'sent'));
          result = { input: 'Playwright mouse movement in desktop room', frames: await page.evaluate(() => window.__mesh.frames.filter(frame => frame.type === 'text-read' && frame.direction === 'sent')) };
        } else if (command.op === 'send' && typeof command.text === 'string' && command.text.length > 0 && command.text.length <= 1000) {
          const text = command.text;
          const composer = page.getByLabel('输入消息', { exact: true });
          await composer.fill(text);
          await page.getByRole('button', { name: '发送', exact: true }).click();
          const expectedHash = createHash('sha256').update(JSON.stringify(text)).digest('hex');
          await page.waitForFunction((hash) => window.__mesh.frames.some((frame) => frame.channelKind === 'text' && frame.type === 'text' && frame.direction === 'sent' && frame.textSha256 === hash), expectedHash);
          await page.locator('[data-message-id].is-own:has(.transfer-message-text)').last().waitFor();
          result = { source: 'desktop-peer', textSha256: expectedHash, textBytes: Buffer.byteLength(text), sentFrame: true, ownMessageRendered: true, rtc: await page.evaluate(() => window.__mesh.pairs.filter(({ pc }) => pc.connectionState === 'connected').map(({ remoteMemberId, pc, textChannel }) => ({ remoteMemberId, connection: pc.connectionState, textChannel: textChannel?.readyState }))) };
        } else if (command.op === 'send-file') {
          assert.ok(command.hold === undefined || typeof command.hold === 'boolean');
          assert.ok(sentFiles < 4, 'Android file fixture limit reached');
          if (currentFile) {
            const { row, gate } = await page.evaluate(() => window.__androidFileProbe.status());
            assert.ok(['delivered', 'rejected', 'cancelled', 'failed'].includes(row?.phase)
              && !gate.holding && !row.hint?.includes('正在清理传输资源'), 'Previous Android file has not settled');
            await releaseAndroidFileProbe(page);
            currentFile = null;
          }
          const peerIds = await page.evaluate(() => window.__mesh.pairs.filter(({ pc, fileChannel }) =>
            pc.connectionState === 'connected' && fileChannel?.readyState === 'open').map(({ remoteMemberId }) => remoteMemberId));
          assert.equal(peerIds.length, 1, 'Expected one connected Android file peer');
          const [remoteMemberId] = peerIds;
          assert.ok(remoteMemberId);
          const hold = command.hold === true;
          const name = 's093-' + process.pid + '-' + Date.now() + '-' + (++sentFiles) + '.bin';
          const sizeBytes = hold ? 2 * 1024 * 1024 + 1 : 32769;
          const buffer = Buffer.alloc(sizeBytes, sentFiles + 40);
          await page.evaluate(installAndroidFileProbe, { name, sizeBytes, hold, remoteMemberId });
          try {
            await page.getByLabel('选择文件', { exact: true }).setInputFiles({ name, mimeType: 'application/octet-stream', buffer });
            if (hold) assert.equal(await page.evaluate(() => window.__androidFileProbe.gate.armed), true, 'Selected source File did not bind');
            await page.getByRole('button', { name: '发送', exact: true }).click();
            await page.waitForFunction(() => window.__androidFileProbe.offerFrame);
            const offerFrame = await page.evaluate(() => window.__androidFileProbe.offerFrame);
            const { transferId, sourceId, sourceGeneration } = offerFrame;
            assert.equal(offerFrame.version, 4);
            assert.ok(transferId && sourceId && sourceGeneration);
            await page.locator('[data-message-id="file-source:' + sourceId + '"][data-file-phase="offered"]').waitFor();
            currentFile = result = { name, sizeBytes, sha256: createHash('sha256').update(buffer).digest('hex'),
              transferId, sourceId, sourceGeneration, remoteMemberId, offerFrame, hold };
          } catch (error) {
            await releaseAndroidFileProbe(page).catch(() => {});
            throw error;
          }
        } else if (command.op === 'file-status') {
          assert.ok(currentFile, 'No Android file offer');
          result = { ...currentFile, ...await page.evaluate(() => window.__androidFileProbe.status()) };
        } else if (command.op === 'release-file') {
          assert.ok(currentFile?.hold, 'No Android file read gate');
          await page.evaluate(() => window.__androidFileProbe.unhold());
          result = { released: true };
        } else if (command.op === 'finish') {
          report.androidRoom = { boundary: 'Real local Pages/DO with two subjects and native RTC/text channel; Android device observations are recorded by the caller driver.', peerErrors: pageErrors, desktopSelfId: await page.evaluate(() => window.__mesh.selfId), androidSubject, credentialFile: path.basename(androidRoomState.credentialPath) };
          await releaseAndroidFileProbe(page);
          await androidRoomState.browser.close();
          androidRoomState.browser = null;
          await rm(androidRoomState.credentialPath, { force: true });
          androidRoomState.input.close();
          break;
        } else throw new Error('Unknown Android room command');
        console.log('TRANSFER_ANDROID_PEER ' + JSON.stringify({ ok: true, op: command.op, result }));
      } catch (error) {
        console.log('TRANSFER_ANDROID_PEER ' + JSON.stringify({ ok: false, op: command?.op ?? 'parse', name: error.name }));
      }
    }
    assert.equal(pageErrors.length, 0, JSON.stringify(pageErrors));
    report.passed = true;
    return;
  }
  if (process.argv.includes('--text-read-activity')) {
    stage = 'textReadActivity';
    const { verifyTextReadActivityBrowser } = await import('./transfer-text-read-activity-browser.mjs');
    report.textReadActivity = await verifyTextReadActivityBrowser({ base, signed, out });
    report.passed = true;
    return;
  }
  if (process.argv.includes('--text-read-state')) {
    stage = 'textReadState';
    const { verifyTextReadStateBrowser } = await import('./transfer-text-read-state-browser.mjs');
    report.textReadState = await verifyTextReadStateBrowser({ base, signed, out });
    report.passed = true;
    return;
  }
  if (process.argv.includes('--text-read-capability') || process.argv.includes('--text-read-legacy-server')) {
    stage = 'textReadCapability';
    const { verifyTextReadCapabilityBrowser } = await import('./transfer-text-read-capability-browser.mjs');
    report.textReadCapability = await verifyTextReadCapabilityBrowser({ base, signed, out,
      legacyServer: process.argv.includes('--text-read-legacy-server'), connect, frame, send, leave, createRoom, check });
    report.passed = true;
    return;
  }
  if (withFileTurnoverProduct) {
    stage = 'fileTurnoverProduct';
    const { verifyFileBatchProduct } = await import('./transfer-file-batch-product-browser.mjs');
    report[stage] = await verifyFileBatchProduct({ base, signed, out, continuousTurnover: true });
    report.passed = true;
    return;
  }
  if (withFileQueueInteractionProduct) {
    stage = 'fileQueueInteractionProduct';
    const { verifyFileBatchProduct } = await import('./transfer-file-batch-product-browser.mjs');
    report[stage] = await verifyFileBatchProduct({ base, signed, out, queueInteraction: true });
    report.passed = report[stage].passed;
    return;
  }
  if (withFileQueueStateUiProduct) {
    stage = 'fileQueueStateUiProduct';
    const { verifyFileBatchProduct } = await import('./transfer-file-batch-product-browser.mjs');
    report[stage] = await verifyFileBatchProduct({ base, signed, out, queueStateUi: true });
    report.passed = report[stage].passed;
    return;
  }
  if (withFileQueueWaitUiProduct || withFileQueueNavigationProduct || withFileQueueReloadProduct || withFileQueueExitProduct) {
    stage = withFileQueueWaitUiProduct ? 'fileQueueWaitUiProduct' : withFileQueueNavigationProduct ? 'fileQueueNavigationProduct' : withFileQueueReloadProduct ? 'fileQueueReloadProduct' : 'fileQueueWaitExitProduct';
    const { verifyFileBatchProduct } = await import('./transfer-file-batch-product-browser.mjs');
    report[stage] = await verifyFileBatchProduct({ base, signed, out, queueWaitUi: withFileQueueWaitUiProduct, queueNavigation: withFileQueueNavigationProduct, queueReload: withFileQueueReloadProduct, queueExit: withFileQueueExitProduct });
    report.passed = report[stage].passed;
    return;
  }
  if (withFileQueueCleanupProduct || withFileQueueRoomProduct || withFileQueueGenerationProduct || withFileQueueSourceCloseProduct || withFileQueueSenderCancellationProduct || withFileQueueCancellationProduct || withFileQueueActionsProduct || withFileRetryProduct || withFileMultiProduct || withFileRetainedProduct || withFileComposerProduct || withFileAppendProduct || withFileBatchProduct || withFileInputProduct) {
    stage = withFileQueueCleanupProduct ? 'fileQueueCleanupProduct' : withFileQueueRoomProduct ? 'fileQueueRoomProduct' : withFileQueueGenerationProduct ? 'fileQueueGenerationProduct' : withFileQueueSourceCloseProduct ? 'fileQueueSourceCloseProduct' : withFileQueueSenderCancellationProduct ? 'fileQueueSenderCancellationProduct' : withFileQueueCancellationProduct ? 'fileQueueCancellationProduct' : withFileQueueActionsProduct ? 'fileQueueActionsProduct' : withFileRetryProduct ? 'fileRetryProduct' : withFileMultiProduct ? 'fileMultiProduct' : withFileRetainedProduct ? 'fileRetainedProduct' : withFileComposerProduct ? 'fileComposerProduct' : withFileAppendProduct ? 'fileAppendProduct' : withFileInputProduct ? 'fileInputProduct' : 'fileBatchProduct';
    const { verifyFileBatchProduct } = await import('./transfer-file-batch-product-browser.mjs');
    report[stage] = await verifyFileBatchProduct({ base, signed, out, inputEntries: withFileInputProduct, appendBatches: withFileAppendProduct, composerSubmissions: withFileComposerProduct, retainedDrafts: withFileRetainedProduct, multiRecipients: withFileMultiProduct, retryRecipients: withFileRetryProduct, queueActions: withFileQueueActionsProduct, queueCancellation: withFileQueueCancellationProduct, senderCancellation: withFileQueueSenderCancellationProduct, sourceClosure: withFileQueueSourceCloseProduct, sourceGeneration: withFileQueueGenerationProduct, roomReplacement: withFileQueueRoomProduct, queueCleanup: withFileQueueCleanupProduct });
    report.passed = report[stage].passed;
    return;
  }
  if (withFileQueueProduct || queuePromptFlag) {
    stage = queuePromptFlag ? 'fileQueueProductPrompt' : 'fileQueueProduct';
    const { verifyFileQueueProduct } = await import('./transfer-file-queue-product-browser.mjs');
    report.fileQueueProduct = await verifyFileQueueProduct({ base, signed, out,
      promptPolicy: queuePromptFlag ? queuePromptFlag.endsWith('-save') ? 'save' : 'cancel' : null });
    report.passed = report.fileQueueProduct.passed;
    return;
  }
  if (withFileQueuePolicyProbe) {
    stage = 'fileQueuePolicyProbe';
    const { verifyFileQueuePolicyProbe } = await import('./transfer-file-queue-policy-probe.mjs');
    report.fileQueuePolicyProbe = await verifyFileQueuePolicyProbe({ base, signed, out });
    report.passed = report.fileQueuePolicyProbe.passed;
    return;
  }
  if (['--file-catalog-product', '--file-catalog-product-before', '--file-catalog-product-actions', '--file-catalog-product-ui', '--file-catalog-product-progress-ui', '--file-catalog-product-failure-ui', '--file-catalog-product-cleanup-ui', '--file-catalog-product-dual-errors', '--file-catalog-product-cleanup-failed-ui', '--file-catalog-product-desktop-ui', '--file-catalog-product-touch-ui', '--file-catalog-product-history-ui'].some(flag => process.argv.includes(flag))) {
    assert.equal(['--file-catalog-product', '--file-catalog-product-before', '--file-catalog-product-actions', '--file-catalog-product-ui', '--file-catalog-product-progress-ui', '--file-catalog-product-failure-ui', '--file-catalog-product-cleanup-ui', '--file-catalog-product-dual-errors', '--file-catalog-product-cleanup-failed-ui', '--file-catalog-product-desktop-ui', '--file-catalog-product-touch-ui', '--file-catalog-product-history-ui'].filter(flag => process.argv.includes(flag)).length, 1,
      'Catalog product modes are exclusive');
    stage = 'fileCatalogProduct';
    const { verifyFileCatalogProductBrowser } = await import('./transfer-file-catalog-product-browser.mjs');
    report.fileCatalogProduct = await verifyFileCatalogProductBrowser({ base, signed, out,
      before: process.argv.includes('--file-catalog-product-before'), actions: process.argv.includes('--file-catalog-product-actions'), ui: process.argv.includes('--file-catalog-product-ui'),
      progressUi: process.argv.includes('--file-catalog-product-progress-ui'), failureUi: process.argv.includes('--file-catalog-product-failure-ui'), cleanupUi: process.argv.includes('--file-catalog-product-cleanup-ui'), dualErrors: process.argv.includes('--file-catalog-product-dual-errors'), cleanupFailedUi: process.argv.includes('--file-catalog-product-cleanup-failed-ui'), desktopUi: process.argv.includes('--file-catalog-product-desktop-ui'), touchUi: process.argv.includes('--file-catalog-product-touch-ui'), historyUi: process.argv.includes('--file-catalog-product-history-ui') });
    report.passed = report.fileCatalogProduct.passed;
    return;
  }
  if (withFileV4Product) {
    stage = 'fileV4Product';
    const { verifyFileV4ProductBrowser } = await import('./transfer-file-v4-product-browser.mjs');
    report.fileV4Product = await verifyFileV4ProductBrowser({ base, signed, out });
    report.passed = report.fileV4Product.passed;
    return;
  }
  if (process.argv.includes('--file-catalog-mixed')) {
    stage = 'fileCatalogMixed';
    const { verifyFileCatalogMixedBrowser } = await import('./transfer-file-catalog-mixed-browser.mjs');
    report.fileCatalogMixed = await verifyFileCatalogMixedBrowser({ base, signed, out });
    report.passed = report.fileCatalogMixed.passed;
    return;
  }
  if (process.argv.includes('--file-catalog-baseline')) {
    stage = 'fileCatalogBaseline';
    const { verifyFileCatalogBaselineBrowser } = await import('./transfer-file-catalog-baseline-browser.mjs');
    report.fileCatalogBaseline = await verifyFileCatalogBaselineBrowser({ base, signed, out });
    report.passed = report.fileCatalogBaseline.passed;
    return;
  }
  if (['--file-channel-hints', '--file-channel-active', '--file-channel-waiting', '--file-channel-generation', '--file-channel-room'].some(flag => process.argv.includes(flag))) {
    assert.equal(['--file-channel-hints', '--file-channel-active', '--file-channel-waiting', '--file-channel-generation', '--file-channel-room'].filter(flag => process.argv.includes(flag)).length, 1,
      'Run channel hints, active, waiting, generation and room suites separately');
    if (process.argv.includes('--file-channel-room')) {
      stage = 'fileChannelRoom';
      const { verifyFileChannelRoomBrowser } = await import('./transfer-file-channel-room-browser.mjs');
      report[stage] = await verifyFileChannelRoomBrowser({ base, signed, out });
      report.passed = report[stage].passed;
      return;
    }
    if (process.argv.includes('--file-channel-generation')) {
      stage = 'fileChannelGeneration';
      const { verifyFileChannelGenerationBrowser } = await import('./transfer-file-channel-generation-browser.mjs');
      report[stage] = await verifyFileChannelGenerationBrowser({ base, signed, out });
      report.passed = report[stage].passed;
      return;
    }
    stage = process.argv.includes('--file-channel-waiting') ? 'fileChannelWaiting' : process.argv.includes('--file-channel-active') ? 'fileChannelActive' : 'fileChannelHints';
    const { verifyFileChannelHintsBrowser } = await import('./transfer-file-channel-hints-browser.mjs');
    report[stage] = await verifyFileChannelHintsBrowser({ base, signed, out, active: process.argv.includes('--file-channel-active'),
      waiting: process.argv.includes('--file-channel-waiting') });
    report.passed = report[stage].passed;
    return;
  }
  if (process.argv.includes('--file-download-hints')) {
    stage = 'fileDownloadHints';
    const { verifyFileDownloadHintsBrowser } = await import('./transfer-file-download-hints-browser.mjs');
    report.fileDownloadHints = await verifyFileDownloadHintsBrowser({ base, signed, out });
    report.passed = report.fileDownloadHints.passed;
    return;
  }
  if (process.argv.includes('--file-download-diagnosis')) {
    stage = 'fileDownloadDiagnosis';
    const { verifyFileDownloadDiagnosis } = await import('./transfer-file-download-diagnosis.mjs');
    report.fileDownloadDiagnosis = await verifyFileDownloadDiagnosis({ base, signed, out });
    report.passed = report.fileDownloadDiagnosis.passed;
    if (!report.passed) process.exitCode = 1;
    return;
  }
  // Run against the fresh allocator before optional browser suites. A burst at
  // the end of an existing global fixed window may legally use both windows.
  await check('creation rate survives separate gateway requests; durable per-subject bounded quota', async () => {
    const credential = await signed({ sub: 'creation-rate' });
    const startedAtMs = Date.now();
    const attempts = await Promise.all(Array.from({ length: 7 }, () => createRoom(base, credential)));
    report.creationQuota = { startedAtMs, finishedAtMs: Date.now(), statuses: attempts.map(({ status }) => status) };
    assert.ok(report.creationQuota.finishedAtMs - startedAtMs < 60000, 'Quota burst must remain within the fresh window');
    assert.equal(attempts.filter(({ status }) => status === 201).length, 6);
    assert.equal(attempts.filter(({ status }) => status === 429).length, 1);
  });
  if ([...measurementModes, ...fileMeshModes, withProductBootstrap, withFileProductDownload, withFileProductDownloadDesktop, withFileProductNative, withFileProductNativeV2Measurement, withFileProductNativeCancel, withFileProductNativeFaults, withFileProductNativeActiveCancel, withFileProductNativePeerLifecycle, withFileProductNativeOwnerCrossRoom, withFileProductNativeOwnerSoftNavigation, withFileProductNativeOwnerReload, withFileProductNativeOwnerPageClose, withFileProductNativeRootBidirectional, withFileProductNativeRootRetiredIncoming, withFileProductNativeMultiAttachment, withFileProductNativeMultiTarget, withFileProductNativeNarrowUiDark320, withFileProductNativeNarrowUiDark390, withFileProductNativeNarrowUiLight320, withFileProductNativeNarrowUiLight390].filter(Boolean).length > 1) throw new Error('Choose one native product scenario per owned display');
  if (withFileProductNativeV2Measurement) {
    stage = 'fileProductNativeV2Measurement';
    const runtimeRoots = await Promise.all(processes.map(item => item.identity));
    assert.ok(runtimeRoots.every(Boolean));
    report.runtime.processRoots = runtimeRoots;
    report.fileProductNative = await verifyFileProductNativeBrowser({ base, signed, out, runtimeRoots, scenario: 'v2-measurement' });
  }
  if (withFileProductNativeNarrowUiDark320) { stage = 'fileProductNativeNarrowUiDark320'; report.fileProductNative = await verifyFileProductNativeBrowser({ base, signed, out, scenario: 'narrow-ui-dark-320' }); }
  if (withFileProductNativeNarrowUiDark390) { stage = 'fileProductNativeNarrowUiDark390'; report.fileProductNative = await verifyFileProductNativeBrowser({ base, signed, out, scenario: 'narrow-ui-dark-390' }); }
  if (withFileProductNativeNarrowUiLight320) { stage = 'fileProductNativeNarrowUiLight320'; report.fileProductNative = await verifyFileProductNativeBrowser({ base, signed, out, scenario: 'narrow-ui-light-320' }); }
  if (withFileProductNativeNarrowUiLight390) { stage = 'fileProductNativeNarrowUiLight390'; report.fileProductNative = await verifyFileProductNativeBrowser({ base, signed, out, scenario: 'narrow-ui-light-390' }); }
  if (fileMeshModes.length) {
    stage = 'fileProductNativeMesh';
    const runtimeRoots = await Promise.all(processes.map(item => item.identity));
    assert.ok(runtimeRoots.every(Boolean));
    report.runtime.processRoots = runtimeRoots;
    report.fileProductNative = await verifyFileProductNativeBrowser({ base, signed, out, runtimeRoots,
      scenario: fileMeshModes[0].slice('--file-product-native-'.length) });
  }
  if (withFileProductNativeMultiTarget) { stage = 'fileProductNativeMultiTarget'; report.fileProductNative = await verifyFileProductNativeBrowser({ base, signed, out, scenario: 'multi-target' }); }
  if (withFileProductNativeMultiAttachment) { stage = 'fileProductNativeMultiAttachment'; report.fileProductNative = await verifyFileProductNativeBrowser({ base, signed, out, scenario: 'multi-attachment' }); }
  if (withFileProductNativeRootRetiredIncoming) { stage = 'fileProductNativeRootRetiredIncoming'; report.fileProductNative = await verifyFileProductNativeBrowser({ base, signed, out, scenario: 'root-retired-incoming' }); }
  if (withFileProductNativeRootBidirectional) { stage = 'fileProductNativeRootBidirectional'; report.fileProductNative = await verifyFileProductNativeBrowser({ base, signed, out, scenario: 'root-bidirectional' }); }
  if (withFileProductNativeOwnerPageClose) { stage = 'fileProductNativeOwnerPageClose'; report.fileProductNative = await verifyFileProductNativeBrowser({ base, signed, out, scenario: 'owner-page-close' }); }
  if (withFileProductNativeOwnerReload) { stage = 'fileProductNativeOwnerReload'; report.fileProductNative = await verifyFileProductNativeBrowser({ base, signed, out, scenario: 'owner-reload' }); }
  if (withFileProductNativeOwnerSoftNavigation) { stage = 'fileProductNativeOwnerSoftNavigation'; report.fileProductNative = await verifyFileProductNativeBrowser({ base, signed, out, scenario: 'owner-soft-navigation' }); }
  if (withFileProductNativeOwnerCrossRoom) { stage = 'fileProductNativeOwnerCrossRoom'; report.fileProductNative = await verifyFileProductNativeBrowser({ base, signed, out, scenario: 'owner-cross-room' }); }
  if (withFileProductNativePeerLifecycle) { stage = 'fileProductNativePeerLifecycle'; report.fileProductNative = await verifyFileProductNativeBrowser({ base, signed, out, scenario: 'peer-lifecycle' }); }
  if (withFileProductNativeActiveCancel) { stage = 'fileProductNativeActiveCancel'; report.fileProductNative = await verifyFileProductNativeBrowser({ base, signed, out, scenario: 'active-cancel' }); }
  if (withFileProductNativeFaults) { stage = 'fileProductNativeFaults'; report.fileProductNative = await verifyFileProductNativeBrowser({ base, signed, out, scenario: 'faults' }); }
  if (withFileProductNativeCancel) { stage = 'fileProductNativeCancel'; report.fileProductNative = await verifyFileProductNativeBrowser({ base, signed, out, scenario: 'cancel' }); }
  if (withFileProtection) { stage = 'fileProtection'; report.fileProtection = await verifyFileProtectionBrowser({ base, signed, out }); }
  if (withFileActivity || withFileActivityS066 || withFileActivityLifecycle || withFileActivitySources || withFileActivityRequestsBasic || withFileActivityRequestsReplacement || withFileActivityRequestsAsync) {
    stage = 'fileActivity';
    const selectedModes = [...new Set([
      ...(withFileActivityLifecycle ? fileActivityLifecycleModes : []),
      ...(withFileActivitySources ? fileActivitySourceModes : []),
      ...(withFileActivityRequestsBasic ? requestActivityBasicModes : []),
      ...(withFileActivityRequestsReplacement ? requestActivityReplacementModes : []),
      ...(withFileActivityRequestsAsync ? requestActivityAsyncModes : []),
      ...(withFileActivityS066 ? ['button-generation', 'button-new-mount', 'button-new-mount-failed'] : []),
    ])];
    report.fileActivity = await verifyFileActivityBrowser({ base, signed, out, ...(!withFileActivity ? { selectedModes } : {}) });
  }
  if (withFileProduct) { stage = 'fileProduct'; report.fileProduct = await verifyFileProductBrowser({ base, signed, out }); }
  if (withFileProductDownloadPolicies || withFileProductDownloadActions || withFileProductDownloadTimeouts || withFileProductDownloadCancellation || withFileProductDownloadAdmission || withFileProductDownloadClosure || withFileProductDownloadGeneration || withFileProductDownloadSourceRead || withFileProductDownloadReceive || withFileProductDownloadDelivery || withFileProductDownloadMixed) {
    stage = withFileProductDownloadMixed ? 'fileProductDownloadMixed' : withFileProductDownloadPolicies ? 'fileProductDownloadPolicies' : withFileProductDownloadActions ? 'fileProductDownloadActions' : withFileProductDownloadTimeouts ? 'fileProductDownloadTimeouts' : withFileProductDownloadCancellation ? 'fileProductDownloadCancellation' : withFileProductDownloadAdmission ? 'fileProductDownloadAdmission' : withFileProductDownloadClosure ? 'fileProductDownloadSourceClosure' : withFileProductDownloadGeneration ? 'fileProductDownloadGeneration' : withFileProductDownloadSourceRead ? 'fileProductDownloadSourceRead' : withFileProductDownloadReceive ? 'fileProductDownloadReceive' : 'fileProductDownloadDelivery';
    report.fileProductDownload = await verifyFileProductDownloadBrowser({ base, signed, policiesOnly: withFileProductDownloadPolicies, actionsOnly: withFileProductDownloadActions, timeoutsOnly: withFileProductDownloadTimeouts, cancellationOnly: withFileProductDownloadCancellation, admissionOnly: withFileProductDownloadAdmission, closureOnly: withFileProductDownloadClosure, generationOnly: withFileProductDownloadGeneration, sourceReadOnly: withFileProductDownloadSourceRead, receiveOnly: withFileProductDownloadReceive, deliveryOnly: withFileProductDownloadDelivery, mixedOnly: withFileProductDownloadMixed });
    report.passed = report.fileProductDownload.passed;
    return;
  }
  if (withFileProductDownloadDesktop) { stage = 'fileProductDownloadDesktop'; report.fileProductDownloadDesktop = await verifyFileProductDownloadDesktop({ base, signed, out }); }
  if (withFileProductDownloadLarge || withFileProductDownloadLargeSmoke) { stage = 'fileProductDownloadLarge'; report.fileProductDownloadLarge = await verifyFileProductDownloadLarge({ base, signed, out, smoke: withFileProductDownloadLargeSmoke }); }
  if (withFileProductDownload) { stage = 'fileProductDownload'; report.fileProductDownload = await verifyFileProductDownloadBrowser({ base, signed }); }
  if (withFileProductNative) { stage = 'fileProductNative'; report.fileProductNative = await verifyFileProductNativeBrowser({ base, signed, out }); }
  if (withProductBootstrap) { stage = 'productBootstrap'; report.productBootstrap = await verifyTransferProductBootstrapBrowser({ base, signed, out }); }
  if (measurementModes.length) {
    stage = 'productMeasurement';
    const runtimeRoots = await Promise.all(processes.map(item => item.identity));
    report.runtime.processRoots = runtimeRoots;
    assert.equal(measurementReferences.length, Number(measurementModes[0] === '--product-text-control'));
    report.productMeasurement = await verifyTransferProductMeasurementBrowser({ base, signed, out, runtimeRoots,
      referenceReport: measurementReferences[0]?.slice('--measurement-reference='.length),
      scenario: /^--product-(delay-|progressive-|resume-|text-control$)/.test(measurementModes[0]) ? measurementModes[0].slice('--product-'.length) : measurementModes[0] === '--product-calibration' ? 'calibration' : measurementModes[0].endsWith('startup-failure') ? 'startup-failure' : measurementModes[0].endsWith('cancel') ? 'cancel' : 'normal' });
  }
  if (withRtcUi) { stage = 'rtcUi'; report.rtcUi = await verifyRtcUiBrowser({ base, signed, out }); }
  if (withResumeBrowser) { stage = 'resumeBrowser'; report.resumeBrowser = await verifyRoomResumeBrowser({ base, signed, out }); }
  if (withRtcLifecycle) { stage = 'lifecycle'; report.lifecycle = await verifyRtcLifecycleBrowser({ base, signed, out }); }
  if (withLimits) { stage = 'limits'; report.limits = await verifyRtcLimitsBrowser({ base, signed, out }); }
  if (withBrowser) { stage = 'browser'; report.browser = await verifyRoomBrowser({ base, signed, out }); }
  if (withRtc) { stage = 'rtc'; report.rtc = await verifyRtcBrowser({ base, signed, out }); }
  if (withMesh) { stage = 'mesh'; report.mesh = await verifyRtcMeshBrowser({ base, signed, out }); }
  if (withTranslation) {
    stage = 'translation';
    report.runtime.processRoots = await Promise.all(processes.map(item => item.identity));
    report.translation = await verifyTranslationBrowser({ base, signed, out });
  }
  if (withFaults) { stage = 'faults'; report.faults = await verifyRtcFaultsBrowser({ base, signed, out }); }
  if (withAcks) { stage = 'acks'; report.acks = await verifyRtcAcksBrowser({ base, signed, out }); }
  if (withSignaling) { stage = 'signaling'; report.signaling = await verifySignaling({ base, signed, out, connect, frame, send, join, leave, createRoom, check }); }
  const token = await signed();
  let roomCode;
  let abandonedRoom;
  let expiredAuthorizationRoom;
  await check('real signed Pages POST allocates canonical random room codes; no client selection', async () => {
    const created = await createRoom(base, token);
    assert.equal(created.status, 201, JSON.stringify(created.body));
    roomCode = created.body.roomCode;
    assert.match(roomCode, /^\d{6}$/);
    assert.deepEqual(Object.keys(created.body), ['roomCode']);
    abandonedRoom = (await createRoom(base, await signed({ sub: 'empty-room' }))).body.roomCode;
    report.emptyRoomCreatedAtMs = Date.now();
    assert.equal((await createRoom(base, token, '{"roomCode":"000000"}')).status, 400);
    const another = await createRoom(base, token);
    assert.equal(another.status, 201);
    assert.notEqual(another.body.roomCode, roomCode);
  });
  await check('creation and room handshakes fail closed; no public initialization bypass', async () => {
    assert.equal((await createRoom(base)).status, 401);
    assert.equal((await createRoom(base, await signed({}, { key: other.privateKey }))).status, 401);
    assert.equal((await connect(base, null, roomCode)).status, 401);
    assert.equal((await connect(base, await signed({}, { key: other.privateKey }), roomCode)).status, 401);
    assert.equal((await fetch(`${workerBase}/api/transfer/rooms`, { method: 'POST', headers: { 'Cf-Access-Jwt-Assertion': token } })).status, 404);
    for (const [route, status] of [[`/internal/transfer/rooms/${roomCode}`, 405], [`/api/transfer/internal/transfer/rooms/${roomCode}`, 404]]) {
      assert.equal((await fetch(`${base}${route}`, { method: 'POST', headers: { 'Cf-Access-Jwt-Assertion': token } })).status, status);
    }
    assert.equal((await connect(base, token, roomCode, { Origin: 'https://untrusted.invalid' })).status, 403);
    assert.equal((await fetch(`${base}/api/transfer/rooms`, { headers: { 'Cf-Access-Jwt-Assertion': token } })).status, 405);
    assert.equal((await fetch(`${base}/api/transfer/rooms?token=fixture`, { method: 'POST', headers: { 'Cf-Access-Jwt-Assertion': token } })).status, 400);
    for (const code of ['Room-1', 'Room-abc', 'Room-123456', 'Room-1234567890123']) assert.equal((await connect(base, token, code)).status, 404);
  });
  await check('old bare/prefixed codes are expired at the gateway for already-loaded clients', async () => {
    for (const code of ['123456789012', 'Room-123456789012', 'room-000000000000']) {
      const response = await fetch(`${base}/api/transfer/rooms/${code}/ws`, { headers: { 'Cf-Access-Jwt-Assertion': token } });
      assert.equal(response.status, 410);
      assert.deepEqual(await response.json(), { error: 'room-expired' });
    }
  });
  await check('unknown room cannot be joined or implicitly created', async () => {
    assert.equal((await connect(base, token, '000000')).status, 410);
    assert.equal((await connect(base, token, '000000')).status, 410);
  });
  let members = [];
  await check('pending is not a member; same Access subject has five distinct authoritative sessions', async () => {
    for (let i = 0; i < 5; i++) members.push(await join(base, token, roomCode.toLowerCase()));
    assert.equal(new Set(members.map(({ accepted }) => accepted.memberId)).size, 5);
    assert.equal(new Set(members.map(({ accepted }) => accepted.memberId.slice(-4))).size, 5);
    assert.equal(members[4].accepted.members.length, 5);
    assert.equal(members[0].accepted.roomCode, roomCode);
    send(members[0].socket, { type: 'join' });
    assert.equal((await frame(members[0].socket, 'error')).error, 'already-joined');
  });
  await check('two simultaneous pending joins compete atomically for final place; seventh rejected', async () => {
    const pending = await Promise.all([connect(base, token, roomCode), connect(base, token, roomCode)]);
    for (const item of pending) send(item.socket, { type: 'join' });
    const outcomes = await Promise.all(pending.map(async ({ socket }) => {
      // Both accepted and rejected frames are captured even if close immediately follows.
      const deadline = Date.now() + 10000;
      while (!socket.frames.some((item) => ['join-accepted', 'error'].includes(item.type)) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
      return { socket, response: socket.frames.find((item) => ['join-accepted', 'error'].includes(item.type)) };
    }));
    assert.equal(outcomes.filter(({ response }) => response?.type === 'join-accepted').length, 1);
    assert.equal(outcomes.filter(({ response }) => response?.error === 'room-full').length, 1);
    const winner = outcomes.find(({ response }) => response.type === 'join-accepted');
    members.push({ socket: winner.socket, accepted: winner.response });
    assert.equal(winner.response.members.length, 6);
    await Promise.all(members.map(({ socket }) => frame(socket, 'peer-list', (item) => item.members.length === 6)));
  });
  await check('own rename only, duplicate suffixes, safe literal payload, invalid names and forged identity rejected', async () => {
    for (const member of members.slice(0, 2)) {
      send(member.socket, { type: 'rename', displayName: '相同昵称' });
      await frame(member.socket, 'peer-list', (item) => item.members.find((peer) => peer.memberId === member.accepted.memberId)?.displayName === '相同昵称');
    }
    send(members[2].socket, { type: 'rename', displayName: '<img src=x onerror=x>' });
    const list = await frame(members[2].socket, 'peer-list', (item) => item.members.filter((peer) => peer.displayName === '相同昵称').length === 2 && item.members.some((peer) => peer.displayName === '<img src=x onerror=x>'));
    const duplicates = list.members.filter((peer) => peer.displayName === '相同昵称');
    assert.equal(new Set(duplicates.map(({ label }) => label)).size, 2);
    assert.ok(duplicates.every((peer) => peer.label.endsWith(peer.memberId.slice(-4))));
    assert.ok(!JSON.stringify(list).includes('fixture-a'));
    send(members[0].socket, { type: 'rename', memberId: members[1].accepted.memberId, displayName: 'forged' });
    assert.equal((await frame(members[0].socket, 'error')).error, 'unsupported-message');
    for (const displayName of ['', 'a'.repeat(25), 'bad\nname', 'bad\u202ename']) {
      send(members[0].socket, { type: 'rename', displayName });
      assert.equal((await frame(members[0].socket, 'error')).error, 'invalid-display-name');
    }
    send(members[0].socket, { type: 'rename', displayName: 'e\u0301' });
    await frame(members[0].socket, 'peer-list', (item) => item.members.some((peer) => peer.displayName === 'é'));
  });
  await check('active room snapshot isolated from another room; chat/file and identity selectors cannot act', async () => {
    const code = (await createRoom(base, await signed({ sub: 'cross-room' }))).body.roomCode;
    const otherRoom = await join(base, token, code);
    assert.equal(otherRoom.accepted.members.length, 1);
    assert.ok(!otherRoom.accepted.members.some((peer) => peer.memberId === members[0].accepted.memberId));
    send(otherRoom.socket, { type: 'rename', memberId: members[0].accepted.memberId, displayName: 'forged' });
    assert.equal((await frame(otherRoom.socket, 'error')).error, 'unsupported-message');
    for (const type of ['chat', 'file', 'transfer-progress', 'resume']) {
      send(otherRoom.socket, { type });
      assert.equal((await frame(otherRoom.socket, 'error')).error, 'unsupported-message');
    }
    await leave(otherRoom.socket);
    assert.equal((await connect(base, token, code)).status, 410);
  });
  await verifyRoomResume({ base, signed, connect, frame, send, join, leave, createRoom, check, report });
  await check('explicit leave releases one place; final explicit exit invalidates code and closes pending', async () => {
    report.releaseStage = 'peer-close';
    const departed = members.pop().socket;
    await leave(departed);
    report.releaseStage = 'peer-close-snapshot';
    await frame(members[0].socket, 'peer-list', (item) => item.members.length === 5);
    report.releaseStage = 'replacement-join';
    const replacement = await join(base, token, roomCode); members.push(replacement);
    assert.equal(replacement.accepted.members.length, 6);
    for (const [index, member] of members.slice(1).entries()) { report.releaseStage = `explicit-leave-${index}`; await leave(member.socket); }
    report.releaseStage = 'late-pending-connect';
    const pending = await connect(base, await signed({ sub: 'late-pending' }), roomCode);
    const pendingClosedAtMs = Date.now();
    const pendingClosed = event(pending.socket, 'close', 45000);
    report.releaseStage = 'final-leave';
    await leave(members[0].socket);
    report.releaseStage = 'pending-closed-after-final';
    await pendingClosed;
    report.pendingTransportCloseDelayMs = Date.now() - pendingClosedAtMs;
    assert.equal((await connect(base, token, roomCode)).status, 410);
  });
  await check('bounded pending count, initial packet validation and pending timeout; no member slot consumed', async () => {
    const code = (await createRoom(base, await signed({ sub: 'pending-tests' }))).body.roomCode;
    const pending = await Promise.all(Array.from({ length: 13 }, (_, i) => connect(base, token, code)));
    report.pendingStatuses = pending.map(({ status }) => status);
    assert.equal(pending.filter(({ status }) => status === 101).length, 12);
    assert.equal(pending.filter(({ status }) => status === 429).length, 1);
    const opened = pending.filter(({ socket }) => socket);
    const closed = opened.map(({ socket }) => event(socket, 'close', 45000));
    send(opened[0].socket, { type: 'join', memberId: 'forged' });
    opened[1].socket.send('x'.repeat(1025));
    opened[2].socket.send(Buffer.from([1]));
    opened[3].socket.send('{invalid');
    send(opened[4].socket, { type: 'rename', displayName: 'before-join' });
    await Promise.all(closed);
    const admitted = await join(base, await signed({ sub: 'after-pending' }), code);
    report.admittedAfterPendingCount = admitted.accepted.members.length;
    assert.equal(admitted.accepted.members.length, 1);
    await leave(admitted.socket);
  });
  await check('joined oversized/binary/invalid JSON/rate violations release room resources', async () => {
    report.violationCases = [];
    for (const [sub, payload] of [['oversize', 'x'.repeat(1025)], ['binary', Buffer.from([1])], ['json', '{invalid'], ['rate', null]]) {
      const startedAtMs = performance.now();
      const observation = { sub, startedAtMs: Date.now(), sentCount: 0, pongCount: 0, closed: false };
      report.violationCases.push(observation);
      let joined;
      try {
        report.releaseStage = `violation-${sub}-setup`;
        const credential = await signed({ sub });
        const code = (await createRoom(base, credential)).body.roomCode;
        joined = await join(base, credential, code);
        const closed = event(joined.socket, 'close');
        observation.sentAtMs = Date.now();
        if (payload !== null) { joined.socket.send(payload); observation.sentCount++; }
        else for (let i = 0; i < 20; i++) { send(joined.socket, { type: 'ping' }); observation.sentCount++; }
        report.releaseStage = `violation-${sub}-close`;
        const [closeCode] = await closed;
        Object.assign(observation, { closed: true, closeCode, closedAtMs: Date.now() });
        report.releaseStage = `violation-${sub}-released`;
        observation.reconnectStatus = (await connect(base, credential, code)).status;
        assert.equal(observation.reconnectStatus, 410);
      } finally {
        observation.elapsedMs = performance.now() - startedAtMs;
        observation.pongCount = joined?.socket.frames.filter(frame => frame.type === 'pong').length ?? 0;
        observation.socketReadyState = joined?.socket.readyState ?? null;
      }
    }
  });
  await check('real idle JWT alarm expiry closes old sockets and gives only a finite reauthorization reservation', async () => {
    const credential = await signed({ sub: 'jwt-expiry' });
    const code = (await createRoom(base, credential)).body.roomCode;
    const now = Math.floor(Date.now() / 1000);
    const early = await join(base, await signed({ sub: 'early', exp: now + 8 }), code);
    const late = await join(base, await signed({ sub: 'late', exp: now + 24 }), code);
    const earlyClosed = event(early.socket, 'close', 30000);
    const lateClosed = event(late.socket, 'close', 45000);
    report.expiry = { issuedAtMs: now * 1000 };
    await earlyClosed; report.expiry.earlyClosedAtMs = Date.now();
    assert.equal(late.socket.readyState, WebSocket.OPEN);
    send(late.socket, { type: 'ping' });
    await frame(late.socket, 'pong');
    await lateClosed; report.expiry.lateClosedAtMs = Date.now();
    const retained = await fetch(`${base}/api/transfer/rooms/${code}/ws`, {
      headers: { 'Cf-Access-Jwt-Assertion': credential },
    });
    assert.equal(retained.status, 426);
    expiredAuthorizationRoom = code;
  });
  await check('new empty room expires after finite real TTL; first join prevents stale empty-room alarm', async () => {
    const observation = report.emptyRoomTtl = { phase: 'create', startedAtMs: Date.now() };
    const credential = await signed({ sub: 'active-past-empty-ttl' });
    const created = await createRoom(base, credential);
    observation.createdAtMs = Date.now(); observation.createStatus = created.status; observation.phase = 'join';
    const active = await join(base, credential, created.body.roomCode, observation);
    const createdAtMs = Date.now();
    observation.phase = 'real-ttl-wait'; observation.waitStartedAtMs = createdAtMs;
    // Wait in short intervals so the test records actual runtime behavior.
    while (Date.now() < createdAtMs + 122000) await new Promise((resolve) => setTimeout(resolve, 500));
    observation.phase = 'active-ping'; observation.waitFinishedAtMs = Date.now();
    send(active.socket, { type: 'ping' });
    await frame(active.socket, 'pong');
    observation.phase = 'abandoned-room'; observation.activePongAtMs = Date.now();
    assert.equal((await connect(base, token, abandonedRoom)).status, 410);
    assert.equal((await connect(base, token, abandonedRoom)).status, 410);
    assert.equal((await connect(base, token, expiredAuthorizationRoom)).status, 410);
    report.expiry.reservationReclaimedAtMs = Date.now();
    report.emptyRoomCheckedAtMs = Date.now();
    await leave(active.socket);
    observation.phase = 'complete';
  });
  report.passed = true;
} catch (error) {
  report.passed = false;
  const location = error.stack?.split('\n').slice(1).find(line => /\.mjs:\d+:\d+/.test(line))?.trim();
  const scalar = value => ['number', 'boolean'].includes(typeof value) ? value : undefined;
  report.failure = { stage, name: error.name, message: String(error.message ?? '').slice(0, 1600), location, actual: scalar(error.actual), expected: scalar(error.expected) };
  console.error(`RTC launcher failed at ${stage} (${error.name}); see metadata report`); process.exitCode = 1;
} finally {
  stage = 'launcher-cleanup';
  if (androidRoomState.page && !androidRoomState.page.isClosed()) await releaseAndroidFileProbe(androidRoomState.page).catch(() => {});
  if (androidRoomState.browser) await androidRoomState.browser.close().catch(() => {});
  if (androidRoomState.credentialPath) await rm(androidRoomState.credentialPath, { force: true }).catch(() => {});
  for (const socket of sockets) socket.terminate();
  for (const { child } of processes) { try { process.kill(-child.pid, 'SIGTERM'); } catch {} }
  await Promise.all(processes.map(({ child }) => child.exitCode === null && child.signalCode === null ? once(child, 'exit') : undefined));
  await new Promise((resolve) => jwks.close(resolve));
  if (translationProviderFile) {
    await rm(path.join(out, 'worker.local.json'), { force: true });
    report.liveTranslationRootConfigRemoved = true;
  }
  stage = 'write-reports';
  for (const item of processes) await writeFile(path.join(out, `${item.name}.log`), item.log());
  await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`);
  const reports = await Promise.all((await readdir(out)).filter((name) => name === 'report.json' || name.endsWith('-report.json')).sort().map(async (name) => {
    const filePath = path.join(out, name), info = await stat(filePath);
    return { path: filePath, mtimeUtc: info.mtime.toISOString(), sizeBytes: info.size };
  }));
  const result = { ...report.runtime, passed: report.passed, reports };
  await writeFile(path.join(out, 'run-result.json'), `${JSON.stringify(result, null, 2)}\n`);
  console.log(`TRANSFER_RESULT ${JSON.stringify(result)}`);
}

}
try { await runLauncher(); }
catch (error) { console.error(`RTC launcher failed at ${stage} (${error.name})`); process.exitCode = 1; }

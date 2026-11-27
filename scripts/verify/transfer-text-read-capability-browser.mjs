import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { RoomMembership } from '../../workers/transfer-room/room-membership.mjs';
import { isTextReadFrame } from '../../src/lib/transfer/text-read-protocol.mjs';

const exec = promisify(execFile);
const revision = '177784e8b8c830951c8d5ba11396f3cbbdba5f37';
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
export async function exportLegacyTextReadInputs(out) {
  const directory = path.join(out, 'legacy-text-read');
  const { stdout } = await exec('git', ['ls-tree', '-r', '--name-only', revision, 'src/lib/transfer', 'server/transfer', 'workers/transfer-room']);
  const inputs = [];
  for (const file of stdout.trim().split('\n')) {
    const { stdout: source } = await exec('git', ['show', `${revision}:${file}`], { encoding: 'buffer' });
    const target = path.join(directory, file);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, source);
    inputs.push({ file, sizeBytes: source.length, sha256: sha256(source) });
  }
  return { directory, revision, inputs };
}

// Test-only public-module host, without the controller's UI or activity policy.
// RoomSession -> authenticated Pages/DO -> native RTC are all production code.
function host() {
  const s = window.readTest = { text: [], sent: [], reads: [], files: [], frames: [], channels: [], errors: [], states: {}, commands: [] };
  const NativePC = window.RTCPeerConnection;
  window.RTCPeerConnection = class extends NativePC {
    constructor(...args) { super(...args); this.addEventListener('datachannel', event => observe(event.channel)); }
    createDataChannel(...args) { const channel = super.createDataChannel(...args); observe(channel); return channel; }
  };
  const NativeWS = window.WebSocket;
  window.WebSocket = class extends NativeWS {
    send(data) {
      const frame = JSON.parse(data);
      if (['join', 'resume'].includes(frame.type)) s.commands.push({ type: frame.type, textReadVersion: frame.textReadVersion, rebuildRtc: frame.rebuildRtc });
      return super.send(data);
    }
  };
  function observe(channel) {
    s.channels.push(channel);
    const send = channel.send.bind(channel);
    channel.send = data => {
      if (channel.label === 'transfer-text-v1') s.frames.push({ direction: 'sent', ...JSON.parse(data) });
      return send(data);
    };
    channel.addEventListener('message', event => {
      if (channel.label === 'transfer-text-v1') s.frames.push({ direction: 'received', trusted: event.isTrusted, ...JSON.parse(event.data) });
    });
  }
  const forRtc = members => s.suppressSelfEvidence
    ? members.map(member => member.memberId === s.id ? { ...member, textReadVersion: undefined } : member) : members;
  s.start = code => {
    s.room = window.modules.createRoomSession({
      joined(room) {
        s.id = room.memberId; s.code = room.roomCode; s.members = room.members;
        s.generation = room.members.find(member => member.memberId === room.memberId).rtcGeneration;
        s.rtc = window.modules.createRtcSession(s.id, (id, payload) => s.room.sendSignal(id, payload), {
          states: states => { s.states = Object.fromEntries(states); }, text: message => s.text.push(message),
          sent: message => s.sent.push(message), textRead: receipt => s.reads.push(receipt),
          file: event => s.files.push(event), sourceRequests: { control() {}, offered: () => true },
        }, s.generation);
        s.rtc.members(forRtc(room.members));
      },
      members(members) { s.members = members; s.rtc.members(forRtc(members)); },
      failed(reason) { s.errors.push(reason); },
      signal(signal) { s.rtc?.receive(signal); }, signalFailed(error) { s.rtc?.signalFailed(error); },
    }, code);
  };
  s.read = () => {
    const last = s.text.at(-1), remote = s.members.find(member => member.memberId === last?.senderId);
    return last && s.rtc.textReads?.send({ memberId: last.senderId, rtcGeneration: remote.rtcGeneration, sequence: Number(last.id.split(':').at(-1)) });
  };
  s.stop = async () => { s.room?.dispose(); await s.rtc?.dispose(); };
}

async function verifyServerCases(api, report) {
  const { base, signed, connect, frame, send, leave, createRoom } = api;
  const token = await signed({ sub: 'read-capability-resume' });
  const code = (await createRoom(base, token)).body.roomCode;
  const sockets = [];
  const pending = async () => {
    const result = await connect(base, token, code); sockets.push(result.socket);
    assert.equal(result.message.textReadVersion, 1); return result.socket;
  };
  let socket = await pending();
  try {
    send(socket, { type: 'join', textReadVersion: 1 });
    let accepted = await frame(socket, 'join-accepted');
    const self = value => value.members.find(member => member.memberId === value.memberId);
    assert.equal(self(accepted).textReadVersion, 1);
    for (const declaration of [undefined, 2, true, '1']) {
      const rejected = await pending();
      send(rejected, { type: 'resume', resumeToken: accepted.resumeToken, ...(declaration === undefined ? {} : { textReadVersion: declaration }) });
      await frame(rejected, 'resume-rejected'); rejected.close();
    }
    report.checks.push('same-generation capability removal and malformed versions rejected without consuming token');
    const previous = accepted, next = await pending();
    send(next, { type: 'resume', resumeToken: accepted.resumeToken, textReadVersion: 1 });
    accepted = await frame(next, 'resume-accepted'); socket = next;
    assert.equal(self(accepted).rtcGeneration, self(previous).rtcGeneration);
    assert.equal(self(accepted).textReadVersion, 1);
    const replay = await pending();
    send(replay, { type: 'resume', resumeToken: previous.resumeToken, textReadVersion: 1 });
    await frame(replay, 'resume-rejected'); replay.close();
    report.checks.push('same-owner resume keeps capability and generation; rotated token cannot replay');
    const rebuilt = await pending();
    send(rebuilt, { type: 'resume', resumeToken: accepted.resumeToken, rebuildRtc: true });
    accepted = await frame(rebuilt, 'resume-accepted'); socket = rebuilt;
    assert.notEqual(self(accepted).rtcGeneration, self(previous).rtcGeneration);
    assert.equal(self(accepted).textReadVersion, undefined);
    const upgrade = await pending();
    send(upgrade, { type: 'resume', resumeToken: accepted.resumeToken, textReadVersion: 1 });
    await frame(upgrade, 'resume-rejected'); upgrade.close();
    const upgraded = await pending();
    send(upgraded, { type: 'resume', resumeToken: accepted.resumeToken, rebuildRtc: true, textReadVersion: 1 });
    const final = await frame(upgraded, 'resume-accepted'); socket = upgraded;
    assert.equal(self(final).textReadVersion, 1);
    assert.notEqual(self(final).rtcGeneration, self(accepted).rtcGeneration);
    report.checks.push('capability changes require rebuild; legacy owner cannot silently upgrade');
  } finally { await leave(socket); for (const item of sockets) item.close(); }

  // These fixtures isolate persistent deployment migration branches. Native
  // HTTP/WS above supplies authentication/admission evidence separately.
  const member = { memberId: crypto.randomUUID(), rtcGeneration: crypto.randomUUID(), displayName: 'fixture', authorizationExpiresAtMs: Date.now() + 60000 };
  member.textRead = { version: 1, rtcGeneration: member.rtcGeneration };
  const room = { members: [member] };
  const membership = new RoomMembership({ getWebSockets: () => [] }, {});
  assert.equal(membership.memberList(room)[0].textReadVersion, 1);
  member.rtcGeneration = crypto.randomUUID();
  assert.equal(membership.memberList(room)[0].textReadVersion, undefined);
  report.checks.push('stale capability preserved by old DO is ignored after generation changes');
  const state = { phase: 'pending', kind: 'room', windowAtMs: Date.now(), count: 0 };
  const fake = { readyState: 1, deserializeAttachment: () => state, serializeAttachment: value => Object.assign(state, value) };
  let rejected = false;
  membership.reconcile = async () => room;
  membership.save = async () => {};
  membership.retire = () => { rejected = true; };
  await membership.receive(fake, JSON.stringify({ type: 'join', textReadVersion: 1 }));
  assert.equal(rejected, true);
  report.checks.push('pre-upgrade pending socket never offered negotiation and cannot opt in');
}

export async function verifyTextReadCapabilityBrowser(api) {
  const { base, signed, out, legacyServer = false } = api;
  const historical = await exportLegacyTextReadInputs(out);
  const report = { revision, legacyServer, inputs: [], legacyInputs: historical.inputs, checks: [], pairs: [],
    scope: 'Production RoomSession/RTC modules with explicit public API calls; real signed JWT -> Pages -> DO -> native Chrome RTC. Memory sink verifies transferred bytes, not browser download. No activity/UI/read-state or cloud claim.' };
  const bundles = {};
  for (const kind of ['current', 'legacy']) {
    const directory = kind === 'current' ? process.cwd() : historical.directory;
    const bundle = await build({ stdin: { contents: `export { createRoomSession } from './src/lib/transfer/room-session.ts'; export { createRtcSession } from './src/lib/transfer/rtc-session.ts';`, resolveDir: directory, loader: 'ts' },
      bundle: true, write: false, format: 'esm', platform: 'browser', metafile: true });
    bundles[kind] = bundle.outputFiles[0].text;
    if (kind === 'current') for (const file of Object.keys(bundle.metafile.inputs).filter(file => !file.startsWith('<'))) {
      const bytes = await readFile(file); report.inputs.push({ file, sizeBytes: bytes.length, sha256: sha256(bytes) });
    }
  }
  const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--no-proxy-server', '--proxy-bypass-list=<-loopback>'] });
  report.browser = browser.version();
  let stage = 'server';
  try {
    for (const value of [null, [], {}, { type: 'text-read', sequence: 0 }, { type: 'text-read', sequence: 1, extra: true }, { type: 'text-read', sequence: Number.MAX_SAFE_INTEGER + 1 }]) assert.equal(Boolean(isTextReadFrame(value)), false);
    assert.equal(isTextReadFrame({ type: 'text-read', sequence: 1 }), true);
    report.checks.push('text-read frame has exact fields and a positive safe sequence');
    if (!legacyServer) await verifyServerCases(api, report);
    const mixedRoles = new Set();
    const currentCases = legacyServer ? 1 : 3;
    for (let attempt = 0; attempt < 16 && (attempt < currentCases || mixedRoles.size < 2); attempt++) {
      const kinds = attempt < currentCases ? ['current', 'current'] : ['current', 'legacy'];
      stage = `${kinds.join('-')}-${attempt}`;
      const contexts = [], pages = [], pageErrors = [], network = [];
      try {
        for (const [index, kind] of kinds.entries()) {
          const context = await browser.newContext({ extraHTTPHeaders: { 'Cf-Access-Jwt-Assertion': await signed({ sub: `text-read-${process.pid}-${attempt}-${index}` }) } });
          contexts.push(context);
          // Keep a genuine local-network document response for Chrome's LNA checks.
          // Only the product entry is replaced; this host owns the public modules.
          await context.route('**/_astro/transfer.astro_astro_type_script_index_0_lang.*.js', route => route.fulfill({ contentType: 'text/javascript', body: '' }));
          await context.route(`${base}/text-read-module.js`, route => route.fulfill({ contentType: 'text/javascript', body: bundles[kind] }));
          const page = await context.newPage(); pages.push(page); page.setDefaultTimeout(15000);
          page.on('pageerror', error => pageErrors.push(error.message));
          page.on('console', event => { if (event.type() === 'error') network.push({ consoleError: event.text() }); });
          page.on('websocket', socket => {
            socket.on('socketerror', error => network.push({ websocketError: String(error) }));
            socket.on('framereceived', ({ payload }) => {
              let frame; try { frame = JSON.parse(payload); } catch { return; }
              network.push({ receivedType: frame.type, capability: frame.textReadVersion, memberCount: frame.members?.length });
            });
          });
          page.on('response', async response => { if (response.url().includes('/api/transfer/')) network.push({ path: new URL(response.url()).pathname, status: response.status() }); });
          page.on('requestfailed', request => network.push({ path: new URL(request.url()).pathname, failure: request.failure()?.errorText }));
          await page.goto(`${base}/transfer/`);
          await page.evaluate(async () => { window.modules = await import('/text-read-module.js'); });
          await page.evaluate(host);
          if (!legacyServer && attempt === 1) await page.evaluate(() => { window.readTest.suppressSelfEvidence = true; });
          const code = index ? await pages[0].evaluate(() => window.readTest.code) : undefined;
          await page.evaluate(code => window.readTest.start(code), code);
          await page.waitForFunction(() => window.readTest.id || window.readTest.errors.length);
          assert.deepEqual(await page.evaluate(() => window.readTest.errors), []);
        }
        for (const page of pages) await page.waitForFunction(() => {
          const s = window.readTest, remote = s.members?.find(member => member.memberId !== s.id);
          return remote && s.states[remote.memberId] === 'connected' && s.rtc.files.ready(remote.memberId);
        });
        const ids = await Promise.all(pages.map(page => page.evaluate(() => window.readTest.id)));
        const role = ids[0] < ids[1] ? 'offerer' : 'answerer';
        const enabled = !legacyServer && attempt < currentCases && attempt !== 1;
        for (const [index, page] of pages.entries()) {
          const observation = await page.evaluate(remoteId => {
            const s = window.readTest;
            return { ready: Boolean(s.rtc.textReads?.ready(remoteId)), command: s.commands[0], members: s.members };
          }, ids[1 - index]);
          assert.equal(observation.ready, enabled);
          assert.equal(observation.command.textReadVersion, !legacyServer && kinds[index] === 'current' ? 1 : undefined);
          for (const member of observation.members) {
            // Historical RoomSession intentionally drops unknown member fields.
            const expected = kinds[index] === 'current' && !legacyServer && kinds[ids.indexOf(member.memberId)] === 'current' ? 1 : undefined;
            assert.equal(member.textReadVersion, expected);
          }
        }
        // Actual bidirectional delivery/ACK remains available in every matrix.
        for (const [index, page] of pages.entries()) {
          const result = await page.evaluate(() => window.readTest.rtc.sendText('transport capability message'));
          assert.ok(result.message);
          await page.waitForFunction(id => window.readTest.sent.some(message => message.id === id && message.recipients.every(recipient => recipient.status === 'confirmed')), result.message.id);
          await pages[1 - index].waitForFunction(() => window.readTest.text.length === 1);
        }
        for (const page of pages) assert.equal(await page.evaluate(() => window.readTest.reads.length), 0);
        for (const page of pages) assert.equal(Boolean(await page.evaluate(() => window.readTest.read())), enabled);
        if (enabled) {
          for (const page of pages) await page.waitForFunction(() => window.readTest.reads.length === 1);
          for (const page of pages) {
            assert.equal(await page.evaluate(() => window.readTest.frames.filter(frame => frame.type === 'text-read' && frame.direction === 'received').every(frame => frame.trusted)), true);
            assert.equal(await page.evaluate(() => {
              const s = window.readTest, remote = s.members.find(member => member.memberId !== s.id);
              return s.rtc.textReads.send({ memberId: remote.memberId, rtcGeneration: 'wrong-generation', sequence: 1 });
            }), false);
            assert.equal(await page.evaluate(() => {
              const s = window.readTest, remote = s.members.find(member => member.memberId !== s.id);
              return s.rtc.textReads.send({ memberId: remote.memberId, rtcGeneration: remote.rtcGeneration, sequence: 2 });
            }), false);
          }
          assert.deepEqual(await pages[0].evaluate(() => {
            const s = window.readTest, dc = s.channels.find(channel => channel.label === 'transfer-text-v1');
            Object.defineProperty(dc, 'bufferedAmount', { configurable: true, get: () => 256 * 1024 });
            const blocked = s.read(); delete dc.bufferedAmount;
            const resumed = s.read(); return { blocked, resumed };
          }), { blocked: false, resumed: true });
          assert.equal(await pages[0].evaluate(() => {
            const s = window.readTest;
            s.rtc.members(s.members.map(member => ({ memberId: member.memberId, displayName: member.displayName, rtcGeneration: member.rtcGeneration })));
            return s.read();
          }), true);
          report.checks.push('negotiated native read delivery independent of ACK; wrong owner/future boundary/backpressure rejected; same-generation rollback preserves evidence');
        }
        // Existing protocol transfer, a bounded test-only sink and byte oracle.
        for (const [index, page] of pages.entries()) {
          const receiver = pages[1 - index];
          const transferId = await page.evaluate(remoteId => window.readTest.rtc.files.offer(remoteId, new File([new Uint8Array([4, 7, 19, 31])], 'compat.bin'), { sourceId: crypto.randomUUID(), sourceSlot: 0, sourceRevision: 1, requestId: null, requestSequence: null, requestGeneration: null }), ids[1 - index]);
          await receiver.waitForFunction(id => window.readTest.files.some(event => event.transferId === id && event.state === 'offered'), transferId);
          await receiver.evaluate(async ({ transferId, remoteId }) => {
            const s = window.readTest; s.bytes = [];
            await s.rtc.files.accept(remoteId, transferId, async () => ({
              get writtenBytes() { return s.bytes.length; }, async write(offset, bytes) { if (offset !== s.bytes.length) throw new Error('Nonsequential sink'); s.bytes.push(...bytes); },
              async close() { return { sizeBytes: s.bytes.length }; }, async abort() {},
            }));
          }, { transferId, remoteId: ids[index] });
          await page.waitForFunction(id => window.readTest.files.some(event => event.transferId === id && event.state === 'delivered'), transferId);
          assert.deepEqual(await receiver.evaluate(() => window.readTest.bytes), [4, 7, 19, 31]);
        }
        if (!enabled) for (const page of pages) assert.equal(await page.evaluate(() => window.readTest.frames.some(frame => frame.type === 'text-read')), false);
        if (!legacyServer && attempt === 1) report.checks.push('remote declaration alone without local authoritative evidence never enables or sends read frames');
        if (enabled && attempt === 2) {
          const before = await pages[0].evaluate(() => window.readTest.reads.length);
          await pages[1].evaluate(() => window.readTest.channels.find(channel => channel.label === 'transfer-text-v1').send(JSON.stringify({ type: 'text-read', sequence: 999 })));
          await pages[0].waitForFunction(() => Object.values(window.readTest.states).includes('failed'));
          assert.equal(await pages[0].evaluate(() => window.readTest.reads.length), before);
          report.checks.push('native out-of-range read frame is rejected without publishing a receipt');
        } else if (enabled) {
          const before = await pages[0].evaluate(() => window.readTest.reads.length);
          await pages[0].evaluate(() => {
            const s = window.readTest; s.oldChannel = s.channels.find(channel => channel.label === 'transfer-text-v1');
            s.rtc.members(s.members.filter(member => member.memberId === s.id));
            s.oldChannel.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'text-read', sequence: 1 }) }));
            const replacement = s.members.map(member => member.memberId === s.id ? member
              : { memberId: member.memberId, displayName: member.displayName, rtcGeneration: crypto.randomUUID() });
            s.rtc.members(replacement);
          });
          assert.equal(await pages[0].evaluate(() => window.readTest.reads.length), before);
          assert.equal(await pages[0].evaluate(() => Boolean(window.readTest.read())), false);
          report.checks.push('removed peer rejects queued receipt and old channel callbacks');
        }
        assert.deepEqual(pageErrors, []);
        for (const page of pages) assert.deepEqual(await page.evaluate(() => window.readTest.errors), []);
        report.pairs.push({ kinds, currentRole: role, enabled, textAckBothDirections: true, fileBytesBothDirections: true });
        if (attempt >= currentCases) mixedRoles.add(role);
      } catch (error) {
        report.failureSnapshots = await Promise.all(pages.map(page => page.evaluate(() => {
          const s = window.readTest;
          return { id: s?.id, members: s?.members, states: s?.states, errors: s?.errors, commands: s?.commands,
            files: s?.files, text: s?.text, sent: s?.sent, reads: s?.reads,
            channels: s?.channels.map(channel => ({ label: channel.label, state: channel.readyState })), frames: s?.frames };
        }).catch(() => null)));
        report.errorStack = error.stack; report.network = network;
        throw error;
      } finally {
        await Promise.all(pages.map(page => page.evaluate(() => window.readTest.stop()).catch(() => {})));
        await Promise.all(contexts.map(context => context.close()));
      }
    }
    assert.equal(mixedRoles.size, 2, 'Fixed historical client must cover both actual RTC roles');
    report.checks.push('fixed pre-read client covers both RTC roles; text ACK and file bytes remain available; no read frame to old endpoint');
    report.passed = true;
    return report;
  } catch (error) { report.passed = false; report.failure = { stage, message: error.message }; throw error; }
  finally {
    await browser.close(); report.browserClosed = true;
    await writeFile(path.join(out, 'text-read-capability.json'), JSON.stringify(report, null, 2) + '\n');
  }
}

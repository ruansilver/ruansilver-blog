import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { meshObserverScript } from './transfer-rtc-mesh-observer.mjs';
import { exitTransferRoom, readTransferRoomCode } from './transfer-room-controls.mjs';

// Public production modules, a test-owned message list (the controller owns
// this list in the product), native RTC and authenticated Pages/DO. Timer and
// API faults below are explicit; text sends are never silently discarded.
function host() {
  const s = window.readState = { messages: [], text: [], reads: [], changes: [], states: {}, errors: [], held: new Map(), hold: false };
  const setTimer = window.setTimeout.bind(window), clearTimer = window.clearTimeout.bind(window);
  let timerId = -1;
  window.setTimeout = (callback, delay, ...args) => {
    if (s.hold && [100, 250].includes(delay)) { const id = timerId--; s.held.set(id, () => callback(...args)); return id; }
    return setTimer(callback, delay, ...args);
  };
  window.clearTimeout = id => { s.held.delete(id); clearTimer(id); };
  s.flush = () => { const held = [...s.held.values()]; s.held.clear(); for (const callback of held) callback(); };
  s.channel = id => window.__mesh.pairs.findLast(pair => pair.remoteMemberId === id && pair.pc.connectionState !== 'closed')?.textChannel;
  s.backpressure = (id, blocked) => {
    const channel = s.channel(id);
    if (blocked) Object.defineProperty(channel, 'bufferedAmount', { configurable: true, get: () => 256 * 1024 });
    else delete channel.bufferedAmount;
  };
  const label = id => {
    const member = s.members.find(member => member.memberId === id);
    return `${member?.displayName ?? 'left'} · ${id.slice(-4)}`;
  };
  const save = delivery => {
    const index = s.messages.findIndex(message => message.id === delivery.id);
    const next = window.modules.mergeTextReceipt(s.messages[index], delivery, label);
    if (index < 0) s.messages.push(next); else s.messages[index] = next;
  };
  s.send = text => { const result = s.rtc.sendText(text); if (result.message) save(result.message); return result; };
  s.start = (code, suppressSelf = false) => {
    s.room = window.modules.createRoomSession({
      joined(room) {
        s.id = room.memberId; s.code = room.roomCode; s.members = room.members;
        s.generation = room.members.find(member => member.memberId === s.id).rtcGeneration;
        s.rtc = window.modules.createRtcSession(s.id, (id, signal) => s.room.sendSignal(id, signal), {
          states: states => { s.states = Object.fromEntries(states); }, text: message => s.text.push(message), sent: save,
          textRead: receipt => { s.reads.push(receipt); s.changes.push(window.modules.applyTextRead(s.messages, receipt).map(message => message.id)); },
        }, s.generation);
        s.rtc.members(suppressSelf ? room.members.map(member => member.memberId === s.id ? { ...member, textReadVersion: undefined } : member) : room.members);
      },
      members(members) { s.members = members; s.rtc.members(suppressSelf ? members.map(member => member.memberId === s.id ? { ...member, textReadVersion: undefined } : member) : members); },
      signal(signal) { s.rtc?.receive(signal); }, signalFailed(error) { s.rtc?.signalFailed(error); }, failed(reason) { s.errors.push(reason); },
    }, code);
  };
  s.stop = async () => { s.room?.dispose(); await s.rtc?.dispose(); };
}

export async function buildObservedTextReadController(report) {
  const source = await readFile('src/pages/transfer.astro', 'utf8');
  const entry = source.match(/<script>([\s\S]*?)<\/script>/)[1];
  const bundle = await build({ stdin: { contents: entry, resolveDir: path.resolve('src/pages'), loader: 'ts' },
    bundle: true, write: false, format: 'esm', platform: 'browser', plugins: [{ name: 'observe-message-owner', setup(build) {
      build.onLoad({ filter: /transfer-controller\.ts$/ }, async args => {
        const contents = await readFile(args.path, 'utf8');
        const anchor = 'const notices = createComposerNotices(root);';
        assert.equal(contents.split(anchor).length, 2);
        // Read-only observation of the real owner; no fabricated view, callback
        // or public production test hook. Captures call the real RTC API.
        return { loader: 'ts', contents: contents.replace(anchor, anchor + '\nwindow.__receiptOwner = () => ({ view, rtc: rtcSession });') };
      });
    } }], metafile: true });
  report.controllerInputs = await Promise.all(Object.keys(bundle.metafile.inputs).filter(file => !file.startsWith('<')).map(async file => ({ file,
    sha256: createHash('sha256').update(await readFile(file)).digest('hex') })));
  report.controllerObserver = 'Test bundle adds read-only closure access to actual view/RTC; original product events and callback path retained.';
  return bundle.outputFiles[0].text;
}

async function verifyController({ base, signed, browser, report }) {
  const controller = await buildObservedTextReadController(report);
  const contexts = [], pages = [];
  try {
    for (let index = 0; index < 2; index++) {
      const context = await browser.newContext({ extraHTTPHeaders: { 'Cf-Access-Jwt-Assertion': await signed({ sub: `read-controller-${process.pid}-${index}` }) } });
      contexts.push(context);
      await context.addInitScript({ content: meshObserverScript });
      await context.route('**/_astro/transfer.astro_astro_type_script_index_0_lang.*.js', route => route.fulfill({ contentType: 'text/javascript', body: controller }));
      const page = await context.newPage(); pages.push(page); page.setDefaultTimeout(20000);
      page.on('pageerror', error => report.errors.push(error.message));
      await page.goto(base + '/transfer/');
      await page.waitForSelector('#transfer-app[data-controller-ready=true]');
    }
    const [sender, receiver] = pages;
    await sender.getByRole('button', { name: '创建房间', exact: true }).click();
    await sender.waitForSelector('#transfer-app[data-screen=chat]');
    await receiver.getByLabel('房间码', { exact: true }).fill(await readTransferRoomCode(sender));
    for (const page of pages) await page.waitForSelector('#transfer-app[data-connection=connected]');
    await sender.getByLabel('输入消息').fill('controller receipt');
    await sender.getByLabel('输入消息').press('Enter');
    await sender.waitForFunction(() => window.__receiptOwner().view.messages.some(message => message.textReceipt?.recipients.every(target => target.status === 'confirmed')));
    const before = await sender.evaluate(() => window.__receiptOwner().view.messages.find(message => message.text === 'controller receipt'));
    assert.equal(before.textReceipt.recipients[0].readStatus, 'unread');
    await sender.locator(`[data-message-id="${before.id}"] [data-receipt-trigger]`).focus();
    await sender.locator(`[data-message-id="${before.id}"] [data-receipt-details]`).waitFor({ state: 'visible' });
    await sender.evaluate(id => {
      window.__openReceipt = { row: document.querySelector(`[data-message-id="${id}"]`), trigger: document.activeElement,
        panel: document.querySelector(`[data-message-id="${id}"] [data-receipt-details]`) };
    }, before.id);
    await receiver.mouse.move(400, 300);
    await sender.waitForFunction(() => window.__receiptOwner().view.messages.some(message => message.textReceipt?.recipients.every(target => target.readStatus === 'read')));
    const after = await sender.evaluate(() => window.__receiptOwner().view.messages.find(message => message.text === 'controller receipt'));
    assert.equal(before.delivery, undefined);
    assert.equal(after.delivery, undefined);
    const receiptRow = sender.locator(`[data-message-id="${after.id}"]`);
    assert.equal(await receiptRow.locator('[data-message-delivery]').getAttribute('data-receipt-state'), 'read');
    assert.equal(await receiptRow.locator('[data-receipt-ack]').textContent(), '已确认接收');
    assert.equal(await receiptRow.locator('[data-receipt-read]').textContent(), '已读');
    assert.equal(await sender.evaluate(id => window.__openReceipt.row === document.querySelector(`[data-message-id="${id}"]`)
      && window.__openReceipt.trigger === document.activeElement && window.__openReceipt.panel.matches(':popover-open'), after.id), true);
    assert.equal(after.textReceipt.recipients[0].status, 'confirmed');
    assert.equal(await receiver.evaluate(() => window.__receiptOwner().rtc.textReads.capture()), 0);
    // A real lost ACK must not erase a later interactive read in the product UI.
    const senderId = await sender.evaluate(() => window.__receiptOwner().view.selfId);
    await receiver.evaluate(id => { window.__mesh.faults[id] = { dropAcks: true }; }, senderId);
    await sender.getByLabel('输入消息').fill('controller lost ACK read');
    await sender.getByLabel('输入消息').press('Enter');
    await receiver.getByText('controller lost ACK read', { exact: true }).waitFor();
    await sender.waitForFunction(() => window.__receiptOwner().view.messages.find(message => message.text === 'controller lost ACK read')
      ?.textReceipt.recipients[0].status === 'unconfirmed', null, { timeout: 15000 });
    await receiver.mouse.move(480, 320);
    await sender.waitForFunction(() => window.__receiptOwner().view.messages.find(message => message.text === 'controller lost ACK read')
      ?.textReceipt.recipients[0].readStatus === 'read');
    const lostId = await sender.evaluate(() => window.__receiptOwner().view.messages.find(message => message.text === 'controller lost ACK read').id);
    const lostRow = sender.locator(`[data-message-id="${lostId}"]`);
    assert.equal(await lostRow.locator('[data-message-delivery]').getAttribute('data-receipt-state'), 'unconfirmed');
    assert.equal(await lostRow.locator('[data-receipt-ack]').textContent(), '未确认接收');
    assert.equal(await lostRow.locator('[data-receipt-read]').textContent(), '已读');
    await lostRow.locator('[data-receipt-trigger]').hover();
    await lostRow.locator('[data-receipt-details]').waitFor({ state: 'visible' });

    await sender.evaluate(() => { window.__retainedMessage = window.__receiptOwner().view.messages.find(message => message.textReceipt); });
    await exitTransferRoom(sender);
    await sender.waitForSelector('#transfer-app[data-screen=lobby]');
    assert.deepEqual(await sender.evaluate(() => ({ screen: window.__receiptOwner().view.screen, rtc: window.__receiptOwner().rtc,
      cleared: !window.__retainedMessage.textReceipt })), { screen: 'lobby', rtc: null, cleared: true });
  } finally { await Promise.all(contexts.map(context => context.close())); }
}

export async function verifyTextReadStateBrowser({ base, signed, out }) {
  const report = { checks: [], inputs: [], errors: [], scope: 'Production read-state rules and RTC public capture API, real signed JWT/Pages/DO/native Chrome. Test-owned message list plus actual controller mouse input; no real-device or responsive claim; actual controller icon/details checked, including real ACK timeout + read. Explicit ACK drops, send errors, backpressure, held timers and old-channel DOM callbacks.' };
  const bundle = await build({ stdin: { contents: `export { createRoomSession } from './src/lib/transfer/room-session.ts';
export { createRtcSession } from './src/lib/transfer/rtc-session.ts'; export * from './src/lib/transfer/text-receipts.ts';`, resolveDir: process.cwd() }, bundle: true, write: false, format: 'esm', platform: 'browser', metafile: true });
  for (const file of Object.keys(bundle.metafile.inputs).filter(file => !file.startsWith('<'))) {
    const bytes = await readFile(file); report.inputs.push({ file, sizeBytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
  }
  const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--no-proxy-server', '--proxy-bypass-list=<-loopback>'] });
  report.browser = browser.version();
  const pages = [], contexts = [];
  const check = text => { report.checks.push(text); console.log('PASS READ: ' + text); };
  const id = page => page.evaluate(() => window.readState.id);
  const state = (page, messageId) => page.evaluate(messageId => window.readState.messages.find(message => message.id === messageId), messageId);
  const read = (page, messageId, memberId, expected) => page.waitForFunction(({ messageId, memberId, expected }) => window.readState.messages.find(message => message.id === messageId)?.recipients.find(target => target.memberId === memberId)?.readStatus === expected, { messageId, memberId, expected });
  async function open(code, suppressSelf = false) {
    const context = await browser.newContext({ extraHTTPHeaders: { 'Cf-Access-Jwt-Assertion': await signed({ sub: `read-state-${process.pid}-${pages.length}` }) } });
    contexts.push(context);
    await context.addInitScript({ content: meshObserverScript });
    await context.route('**/_astro/transfer.astro_astro_type_script_index_0_lang.*.js', route => route.fulfill({ contentType: 'text/javascript', body: '' }));
    await context.route(`${base}/read-state-module.js`, route => route.fulfill({ contentType: 'text/javascript', body: bundle.outputFiles[0].text }));
    const page = await context.newPage(); pages.push(page); page.setDefaultTimeout(20000);
    page.on('pageerror', error => report.errors.push(error.message));
    await page.goto(base + '/transfer/');
    await page.evaluate(async () => { window.modules = await import('/read-state-module.js'); });
    await page.evaluate(host);
    await page.evaluate(({ code, suppressSelf }) => window.readState.start(code, suppressSelf), { code, suppressSelf });
    await page.waitForFunction(() => window.readState.id);
    return page;
  }
  async function connected(group) {
    await Promise.all(group.map(page => page.waitForFunction(count => {
      const s = window.readState;
      return Object.keys(s.states).length === count - 1 && Object.values(s.states).every(value => value === 'connected');
    }, group.length)));
  }
  async function send(page, targets, text) {
    const result = await page.evaluate(text => window.readState.send(text), text); assert.ok(result.message);
    await Promise.all(targets.map(target => target.waitForFunction(messageId => window.readState.text.some(message => message.id === messageId), result.message.id)));
    return result.message;
  }
  async function confirmed(page, messageId) {
    await page.waitForFunction(messageId => window.readState.messages.find(message => message.id === messageId)?.recipients.every(target => target.status === 'confirmed'), messageId);
  }
  async function rawRead(receiver, senderId, sequence) {
    await receiver.evaluate(({ senderId, sequence }) => window.readState.channel(senderId).send(JSON.stringify({ type: 'text-read', sequence })), { senderId, sequence });
  }
  try {
    const a = await open(), code = await a.evaluate(() => window.readState.code);
    assert.equal((await a.evaluate(() => window.readState.send('no targets'))).error, 'unavailable');
    assert.equal(await a.evaluate(() => window.readState.messages.length), 0);
    const b = await open(code); await connected([a, b]);
    const aid = await id(a), bid = await id(b);
    const first = await send(a, [b], 'before 1'), second = await send(a, [b], 'before 2');
    await confirmed(a, second.id);
    assert.equal(await b.evaluate(() => window.__mesh.frames.some(frame => frame.type === 'text-read')), false);
    assert.equal((await state(a, first.id)).recipients[0].readStatus, 'unread');
    check('receive/ACK alone never sets read; zero-target send creates no receipt');
    await b.evaluate(() => { const s = window.readState; s.hold = true; s.captureCount = s.rtc.textReads.capture(); });
    const after = await send(a, [b], 'after capture before flush');
    await b.evaluate(() => window.readState.flush());
    await read(a, second.id, bid, 'read');
    assert.equal((await state(a, first.id)).recipients[0].readStatus, 'read');
    assert.equal((await state(a, after.id)).recipients[0].readStatus, 'unread');
    check('synchronous capture covers earlier messages but excludes native arrivals before asynchronous flush');
    assert.equal(await b.evaluate(() => { const s = window.readState; const count = s.rtc.textReads.capture(); s.flush(); return count; }), 1);
    await read(a, after.id, bid, 'read');
    const countBefore = await b.evaluate(() => window.__mesh.frames.filter(frame => frame.type === 'text-read' && frame.direction === 'sent').length);
    assert.equal(countBefore, 2);
    assert.equal(await b.evaluate(() => Array.from({ length: 100 }, () => window.readState.rtc.textReads.capture()).reduce((sum, value) => sum + value, 0)), 0);
    assert.equal(await b.evaluate(() => window.readState.held.size), 0);
    assert.equal(await b.evaluate(() => window.__mesh.frames.filter(frame => frame.type === 'text-read' && frame.direction === 'sent').length), countBefore);
    check('next capture advances only new range; 100 unchanged captures create no timer or frame');

    const retry = await send(a, [b], 'captured for retry');
    await b.evaluate(aid => { const s = window.readState; s.backpressure(aid, true); s.rtc.textReads.capture(); s.flush(); }, aid);
    assert.equal(await b.evaluate(() => window.readState.held.size), 1);
    const later = await send(a, [b], 'arrived during retry');
    await b.evaluate(aid => { const s = window.readState; s.backpressure(aid, false); s.flush(); }, aid);
    await read(a, retry.id, bid, 'read');
    assert.equal((await state(a, later.id)).recipients[0].readStatus, 'unread');
    check('backpressure retry sends saved interaction boundary and cannot read a later arrival');
    await b.evaluate(() => { const s = window.readState; s.rtc.textReads.capture(); s.flush(); });
    await read(a, later.id, bid, 'read');
    const currentReads = await a.evaluate(() => window.readState.reads.length);
    await rawRead(b, aid, later.sequence);
    await a.waitForFunction(count => window.readState.reads.length > count, currentReads);
    assert.deepEqual(await a.evaluate(() => window.readState.changes.at(-1)), []);
    check('duplicate raw read is idempotent and emits no changed message');

    const c = await open(code); await connected([a, b, c]); const cid = await id(c);
    for (const page of [b, c]) assert.equal(await page.evaluate(() => window.readState.room.rename('同名')), 'accepted');
    await a.waitForFunction(() => window.readState.members.filter(member => member.displayName === '同名').length === 2);
    const shared = await send(a, [b, c], 'same names and partial read'); await confirmed(a, shared.id);
    await b.evaluate(() => { const s = window.readState; s.rtc.textReads.capture(); s.flush(); });
    await read(a, shared.id, bid, 'read');
    const sharedState = await state(a, shared.id);
    assert.equal(sharedState.recipients.find(target => target.memberId === cid).readStatus, 'unread');
    assert.equal(new Set(sharedState.recipients.map(target => target.label)).size, 2);
    assert.equal((await state(a, first.id)).recipients.length, 1);
    check('same-name targets retain distinct identity and labels; partial read and late join preserve original target set');

    const coalesced1 = await send(a, [b, c], 'coalesce first capture');
    await b.evaluate(() => window.readState.rtc.textReads.capture());
    const coalesced2 = await send(a, [b, c], 'coalesce second capture');
    const otherSender = await send(c, [a, b], 'second sender boundary');
    assert.equal(await b.evaluate(() => window.readState.rtc.textReads.capture()), 2);
    assert.equal(await b.evaluate(() => window.readState.held.size), 2);
    await b.evaluate(() => window.readState.flush());
    await read(a, coalesced2.id, bid, 'read'); await read(c, otherSender.id, bid, 'read');
    assert.equal((await state(a, coalesced1.id)).recipients.find(target => target.memberId === bid).readStatus, 'read');
    check('multiple captures merge to one timer per sender and one interaction captures every connected sender');

    const beforeGap = await send(a, [b, c], 'unread before gap');
    await a.evaluate(bid => window.readState.backpressure(bid, true), bid);
    const gap = await send(a, [c], 'not sent to B');
    await a.evaluate(bid => window.readState.backpressure(bid, false), bid);
    const readsBeforeGap = await a.evaluate(() => window.readState.reads.length);
    await rawRead(b, aid, gap.sequence);
    await a.waitForFunction(count => window.readState.reads.length > count, readsBeforeGap);
    assert.equal((await state(a, beforeGap.id)).recipients.find(target => target.memberId === bid).readStatus, 'unread');
    assert.deepEqual(await a.evaluate(() => window.readState.changes.at(-1)), []);
    const afterGap = await send(a, [b, c], 'valid boundary after gap');
    await b.evaluate(() => { const s = window.readState; s.rtc.textReads.capture(); s.flush(); });
    await read(a, afterGap.id, bid, 'read');
    assert.equal((await state(a, beforeGap.id)).recipients.find(target => target.memberId === bid).readStatus, 'read');
    assert.equal((await state(a, gap.id)).recipients.find(target => target.memberId === bid).status, 'unavailable');
    assert.equal((await state(a, gap.id)).recipients.find(target => target.memberId === bid).readStatus, 'unread');
    check('forged unsent boundary cannot read its prefix; later valid boundary skips per-target send gap');

    await b.evaluate(aid => { window.__mesh.faults[aid] = { dropAcks: true }; }, aid);
    const lost1 = await send(a, [b, c], 'lost ACK prefix'), lost2 = await send(a, [b, c], 'lost ACK boundary');
    await a.evaluate(bid => { window.readState.testBid = bid; }, bid);
    await a.waitForFunction(ids => ids.every(id => window.readState.messages.find(message => message.id === id)?.recipients.find(target => target.memberId === window.readState.testBid)?.status === 'unconfirmed'), [lost1.id, lost2.id], { timeout: 15000 });
    await b.evaluate(() => { const s = window.readState; s.rtc.textReads.capture(); s.flush(); });
    await read(a, lost2.id, bid, 'read');
    assert.equal((await state(a, lost1.id)).recipients.find(target => target.memberId === bid).readStatus, 'read');
    assert.equal((await state(a, lost1.id)).recipients.find(target => target.memberId === bid).status, 'unconfirmed');
    assert.equal((await state(a, lost2.id)).recipients.find(target => target.memberId === bid).status, 'unconfirmed');
    await b.evaluate(({ aid, sequence }) => { delete window.__mesh.faults[aid]; window.readState.channel(aid).send(JSON.stringify({ type: 'text-ack', sequence })); }, { aid, sequence: lost2.sequence });
    check('after real ACK timeout/pending deletion, ordered read proves lost-ACK prefix while ACK remains unconfirmed');

    const pendingRead = await send(a, [b, c], 'ACK merge preservation');
    // Direct rule checks use actual captured message/owner data; they do not
    // substitute for the native RTC and wire validation scenarios above.
    const pure = await a.evaluate(({ messageId, bid }) => {
      const s = window.readState, original = s.messages.find(message => message.id === messageId), target = original.recipients.find(target => target.memberId === bid);
      const input = { memberId: bid, rtcGeneration: target.rtcGeneration, peerConnectionId: target.peerConnectionId, sequence: original.sequence };
      const copy = () => structuredClone(original), current = copy();
      window.modules.applyTextRead([current], input);
      const merged = window.modules.mergeTextReceipt(current, { ...original, recipients: original.recipients.map(target => ({ ...target, status: 'confirmed' })) }, () => 'wrong label');
      const bad = [ { ...input, memberId: 'forged' }, { ...input, rtcGeneration: 'old-generation' }, { ...input, peerConnectionId: target.peerConnectionId + 100 }, { ...input, sequence: original.sequence + 1 }, { ...input, sequence: 0 }, { ...input, sequence: NaN } ];
      const rejected = bad.every(receipt => window.modules.applyTextRead([copy()], receipt).length === 0);
      const unknown = copy(); unknown.recipients.forEach(target => { target.textReadSupported = false; target.readStatus = 'unknown'; });
      return { preserved: merged.recipients.find(target => target.memberId === bid).readStatus === 'read', labels: merged.recipients.map(target => target.label), originalLabels: original.recipients.map(target => target.label), rejected,
        unknown: window.modules.applyTextRead([unknown], input).length === 0, empty: window.modules.applyTextRead([], input).length === 0 };
    }, { messageId: pendingRead.id, bid });
    assert.equal(pure.preserved && pure.rejected && pure.unknown && pure.empty, true);
    assert.deepEqual(pure.labels, pure.originalLabels);
    check('ACK merge preserves read and frozen labels; rule rejects wrong target/generation/native owner/future/invalid/unknown/empty');

    // Throwing send must not create a readable target even when another peer
    // receives a higher boundary. Then rejoin using the real room lifecycle.
    await a.evaluate(bid => { window.__mesh.faults[bid] = { throwText: true }; }, bid);
    const thrown = await send(a, [c], 'send threw to B');
    assert.equal((await state(a, thrown.id)).recipients.find(target => target.memberId === bid).status, 'unavailable');
    const frozen = await state(a, shared.id);
    await b.evaluate(() => window.readState.stop());
    await a.waitForFunction(bid => !window.readState.members.some(member => member.memberId === bid), bid);
    const rejoined = await open(code); await connected([a, c, rejoined]);
    const newId = await id(rejoined); assert.notEqual(newId, bid);
    const rejoinMessage = await send(a, [c, rejoined], 'new member must not inherit');
    await rejoined.evaluate(() => window.readState.rtc.textReads.capture());
    await read(a, rejoinMessage.id, newId, 'read');
    assert.deepEqual(await state(a, shared.id), frozen);
    assert.equal((await state(a, thrown.id)).recipients.find(target => target.memberId === bid).readStatus, 'unknown');
    check('send failure stays unavailable; real leave/rejoin retains departed historical results without inheritance');

    // Force native peers to be recreated inside the same room/RTC generation.
    // This isolates the same-generation owner-replacement branch.
    await c.evaluate(() => window.readState.stop());
    await connected([a, rejoined]);
    const old = await send(a, [rejoined], 'old native owner unread'); await confirmed(a, old.id);
    const oldReceipt = await state(a, old.id);
    await Promise.all([a, rejoined].map(page => page.evaluate(() => { const s = window.readState; s.old = s.channel(s.members.find(member => member.memberId !== s.id).memberId); })));
    await rejoined.evaluate(() => { const s = window.readState; s.hold = true; s.rtc.textReads.capture(); s.rtc.members(s.members.filter(member => member.memberId === s.id)); });
    assert.equal(await rejoined.evaluate(() => window.readState.held.size), 0);
    await a.evaluate(() => { const s = window.readState; s.oldReadCount = s.reads.length; s.rtc.members(s.members.filter(member => member.memberId === s.id)); s.old.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'text-read', sequence: 1 }) })); });
    assert.equal(await a.evaluate(() => window.readState.reads.length === window.readState.oldReadCount), true);
    await Promise.all([a, rejoined].map(page => page.evaluate(() => { const s = window.readState; s.rtc.members(s.members); })));
    await connected([a, rejoined]);
    const replacement = await send(a, [rejoined], 'new native owner'); await confirmed(a, replacement.id);
    await rejoined.evaluate(() => { const s = window.readState; s.rtc.textReads.capture(); s.flush(); });
    await read(a, replacement.id, newId, 'read');
    assert.deepEqual(await state(a, old.id), oldReceipt);
    assert.notEqual((await state(a, replacement.id)).recipients[0].peerConnectionId, oldReceipt.recipients[0].peerConnectionId);
    check('same-generation native replacement cancels capture and old callbacks; new boundary cannot read old channel history');

    const final = await send(a, [rejoined], 'dispose pending capture');
    await rejoined.evaluate(() => { const s = window.readState; s.rtc.textReads.capture(); s.stop(); s.flush(); });
    assert.equal(await rejoined.evaluate(() => window.readState.held.size), 0);
    assert.equal((await state(a, final.id)).recipients[0].readStatus, 'unread');
    check('room disposal cancels queued flush and leaves unread history unchanged');

    const unknownA = await open(), unknownB = await open(await unknownA.evaluate(() => window.readState.code), true);
    await connected([unknownA, unknownB]);
    const unknown = await send(unknownB, [unknownA], 'local capability unknown'); await confirmed(unknownB, unknown.id);
    assert.equal((await state(unknownB, unknown.id)).recipients[0].readStatus, 'unknown');
    assert.equal(await unknownB.evaluate(() => window.readState.rtc.textReads.capture()), 0);
    assert.equal(await unknownB.evaluate(() => window.__mesh.frames.some(frame => frame.type === 'text-read')), false);
    check('missing authoritative local capability stays unknown and sends no read frame');

    for (const [payload, name] of [[{ type: 'text-read', sequence: 99999 }, 'future'], [{ type: 'text-read', sequence: 1, memberId: 'forged' }, 'extra identity field']]) {
      const x = await open(), y = await open(await x.evaluate(() => window.readState.code)); await connected([x, y]);
      await send(x, [y], 'wire validation');
      await y.evaluate(({ target, payload }) => window.readState.channel(target).send(JSON.stringify(payload)), { target: await id(x), payload });
      await x.waitForFunction(() => Object.values(window.readState.states).includes('failed'));
      assert.equal(await x.evaluate(() => window.readState.reads.length), 0);
      check(`native ${name} read frame rejected before state callback`);
    }
    await verifyController({ base, signed, browser, report });
    check('actual controller updates open receipt without losing focus, preserves real ACK timeout + read, and releases receipts on exit');
    assert.deepEqual(report.errors, []);
    report.passed = true;
    return report;
  } catch (error) {
    report.passed = false; report.failure = { message: error.message, stack: error.stack };
    report.snapshots = await Promise.all(pages.map(page => page.evaluate(() => { const s = window.readState; return { id: s.id, messages: s.messages, reads: s.reads, changes: s.changes, states: s.states, errors: s.errors, heldTimers: s.held.size, attempts: window.__mesh.attempts }; }).catch(() => null)));
    throw error;
  } finally {
    await Promise.all(pages.map(page => page.evaluate(() => window.readState.stop()).catch(() => {})));
    await Promise.all(contexts.map(context => context.close()));
    await browser.close(); report.browserClosed = true;
    await writeFile(path.join(out, 'text-read-state.json'), JSON.stringify(report, null, 2) + '\n');
  }
}

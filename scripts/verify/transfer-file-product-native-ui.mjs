import { exitTransferRoom, readTransferRoomCode } from './transfer-room-controls.mjs';
import assert from 'node:assert/strict';
import path from 'node:path';
import { stat } from 'node:fs/promises';

// Keep event File references outside the product. The existing native observer's
// selectedId/read WeakMap independently identifies every production slice.
export function installNativeFileUiObservation() {
  window.__nativeFileUi = { files: [], retained: {} };
  document.addEventListener('change', (event) => {
    if (event.target instanceof HTMLInputElement && event.target.type === 'file') {
      window.__nativeFileUi.files.push(...event.target.files);
    }
  }, true);
}

export async function verifyNativeFileUi({ source, good, target, report, root, row, fixture, diskHash, capture, dialog, setStage, verifyNativeWindow, ui = { theme: 'dark', width: 320, height: 844 } }) {
  const evidence = report.narrowUi = { theme: ui.theme, width: ui.width, height: ui.height, states: [], retention: [], cleanupCases: [],
    boundary: 'Three headed independent contexts at an emulated viewport. Intercepted disk FileChooser source, actual GTK sinks. Native write settles before its product exposure hold. Failed abort rejects before the native method; only that exact sink may use original-native finally. No physical mobile claim.' };
  report.expectedFinallySinks = [];
  const all = [source, good, target], member = (page) => page.evaluate(() => window.__nativeProduct.memberId);
  setStage('narrow-ui-join');
  const code = await readTransferRoomCode(source, { historical: true });
  await target.getByLabel('房间码', { exact: true }).fill(code);
  for (const page of all) {
    await page.waitForFunction(() => window.__nativeProduct.members.length === 3
      && document.querySelector('#transfer-app')?.dataset.connection === 'connected');
    assert.deepEqual(await page.evaluate(() => ({ theme: document.documentElement.dataset.theme, width: innerWidth, height: innerHeight })),
      { theme: evidence.theme, width: evidence.width, height: evidence.height });
  }
  const name = '窄屏同名成员标签用于实际边界检查';
  for (const page of all) {
    await page.getByRole('button', { name: /^成员，/ }).click();
    await page.getByRole('button', { name: '修改我的昵称', exact: true }).click();
    await page.getByLabel('我的昵称', { exact: true }).fill(name);
    await page.getByRole('button', { name: '保存', exact: true }).click();
    await page.getByRole('button', { name: '关闭成员', exact: true }).click();
  }
  const [sourceMemberId, goodMemberId, targetMemberId] = await Promise.all(all.map(member));
  assert.equal(new Set([sourceMemberId, goodMemberId, targetMemberId]).size, 3);
  evidence.members = { sourceMemberId, goodMemberId, targetMemberId, name, nameCharacters: Array.from(name).length };
  // B sends text while A/C retain their unsent File and draft. Match each ACK to
  // the exact message sequence and the actual channel on which its peer got it.
  for (const page of all) await page.evaluate(() => {
    window.__nativeFileUi.textFrames = [];
    window.__nativeProduct.channels.forEach((channel, index) => {
      if (channel.label === 'transfer-text-v1') channel.addEventListener('message', (event) => {
        const frame = JSON.parse(event.data);
        window.__nativeFileUi.textFrames.push({ index, type: frame.type, sequence: frame.sequence, trusted: event.isTrusted });
      });
    });
  });
  evidence.textChannelMembers = {};
  for (const actor of [source, target]) {
    const actorId = await member(actor), receivers = all.filter((p) => p !== actor);
    const before = await good.evaluate(() => window.__nativeFileUi.textFrames.length);
    const value = `native-ui-channel-map-${actorId}`;
    await actor.getByLabel('输入消息').fill(value); await actor.getByRole('button', { name: '发送', exact: true }).click();
    const sent = actor.locator('[data-message-id]').filter({ has: actor.getByText(value, { exact: true }) });
    await sent.waitFor(); const messageId = await sent.getAttribute('data-message-id'), sequence = Number(messageId.split(':').at(-1));
    const receiverIds = await Promise.all(receivers.map(member));
    const expected = receiverIds.map((id) => `${name} · ${id.slice(-4)}：已确认接收`).sort();
    await actor.waitForFunction(({ messageId, expected }) => document.querySelector(`[data-message-id="${messageId}"] [data-message-delivery]`)
      ?.textContent.split('；').sort().join('\n') === expected.join('\n'), { messageId, expected });
    for (const page of receivers) { await row(page, messageId).waitFor(); assert.equal(await row(page, messageId).locator('.transfer-message-text').textContent(), value); }
    const incoming = await good.evaluate(({ before, sequence }) => window.__nativeFileUi.textFrames.slice(before).filter((f) => f.type === 'text' && f.sequence === sequence), { before, sequence });
    assert.equal(incoming.length, 1); assert.equal(incoming[0].trusted, true);
    evidence.textChannelMembers[incoming[0].index] = actorId;
    const acks = await actor.evaluate((sequence) => window.__nativeFileUi.textFrames.filter((f) => f.type === 'text-ack' && f.sequence === sequence), sequence);
    assert.equal(acks.length, 2); assert.equal(new Set(acks.map((f) => f.index)).size, 2); assert.ok(acks.every((f) => f.trusted));
    report.texts.push({ id: 'channel-map', actorId, messageId, sequence, received: receiverIds.map((memberId) => ({ memberId, messageId, exactText: true })), expectedDelivery: expected, acks, incoming, exactText: true, acknowledged: true });
  }
  assert.equal(Object.keys(evidence.textChannelMembers).length, 2);
  assert.deepEqual(Object.values(evidence.textChannelMembers).sort(), [sourceMemberId, targetMemberId].sort());
  async function ackText(label, filler = false) {
    const value = `native-ui-${label} 原文 <>&\n${filler ? '滚动观察行\n'.repeat(24) : '第二行'}`;
    await good.getByLabel('输入消息').fill(value);
    await good.getByRole('button', { name: '发送', exact: true }).click();
    const sent = good.locator('[data-message-id]').filter({ has: good.getByText(value, { exact: true }) });
    await sent.waitFor(); const messageId = await sent.getAttribute('data-message-id'), sequence = Number(messageId.split(':').at(-1));
    const expected = [sourceMemberId, targetMemberId].map((id) => `${name} · ${id.slice(-4)}：已确认接收`).sort();
    assert.equal(new Set(expected).size, 2);
    await good.waitForFunction(({ messageId, expected }) => document.querySelector(`[data-message-id="${messageId}"] [data-message-delivery]`)
      ?.textContent.split('；').sort().join('\n') === expected.join('\n'), { messageId, expected });
    const received = [];
    for (const page of [source, target]) {
      const incoming = row(page, messageId); await incoming.waitFor();
      assert.equal(await incoming.locator('.transfer-message-text').textContent(), value);
      received.push({ memberId: await member(page), messageId, exactText: true });
    }
    const acks = await good.evaluate((sequence) => window.__nativeFileUi.textFrames.filter((f) => f.type === 'text-ack' && f.sequence === sequence), sequence);
    assert.equal(acks.length, 2); assert.equal(new Set(acks.map((f) => f.index)).size, 2); assert.ok(acks.every((f) => f.trusted));
    assert.deepEqual(acks.map((f) => evidence.textChannelMembers[f.index]).sort(), [sourceMemberId, targetMemberId].sort());
    const result = { id: label, messageId, sequence, expectedDelivery: expected, received, acks, acknowledged: true, exactText: true };
    report.texts.push(result); return result;
  }
  await ackText('scroll-history', true);
  const fileName = `${'长文件名称边界-English-🌏-'.repeat(5)}.bin`, sourcePath = path.join(root, fileName);
  assert.ok(Buffer.byteLength(fileName) <= 255);
  await fixture(sourcePath, 16356 * 2 + 7); const sourceBefore = await diskHash(sourcePath);
  async function attach(page, file) {
    await page.bringToFront(); const ready = page.waitForEvent('filechooser');
    await page.getByRole('button', { name: '添加附件', exact: true }).click();
    await page.getByRole('dialog', { name: '添加附件', exact: true }).getByRole('button', { name: '文件', exact: true }).click();
    await (await ready).setFiles(file);
  }
  await attach(source, sourcePath);
  const selection = await source.evaluate(() => window.__nativeProduct.selected[0]);
  assert.equal(selection.nativeFile, true); assert.equal(selection.trusted, true);
  await source.getByRole('button', { name: '发送', exact: true }).click();
  const offered = (page) => page.locator('[data-direction=receive][data-file-phase=offered]');
  for (const page of [good, target]) await offered(page).waitFor();
  const sourceId = await source.locator('[data-direction=send]').getAttribute('data-message-id');
  const attempt = async (page) => ({ memberId: await member(page), receiverId: await offered(page).getAttribute('data-message-id'), transferId: await offered(page).getAttribute('data-transfer-id') });
  const b = await attempt(good), first = await attempt(target);
  for (const a of [b, first]) assert.equal(a.receiverId, `file-receive:${sourceMemberId}:${a.transferId}`);
  assert.notEqual(b.transferId, first.transferId);
  const sourceRow = row(source, sourceId); await sourceRow.locator('summary').click();
  await source.waitForFunction(({ sourceId, name }) => [...document.querySelectorAll(`[data-message-id="${sourceId}"] [data-receiver-id] > span:first-child`)]
    .every((n) => n.textContent.startsWith(name + ' · ')), { sourceId, name });
  evidence.file = { sourceId, sourcePath, fileName, fileNameCharacters: Array.from(fileName).length, fileNameUtf8Bytes: Buffer.byteLength(fileName), selection, sourceBefore, b, first };
  const pendingPath = path.join(root, 'ui-unsent.bin'); await fixture(pendingPath, 17);
  for (const page of [source, target]) {
    await attach(page, pendingPath); await page.getByLabel('输入消息').fill('保留草稿和选区，等待实际清理状态更新');
    assert.equal(await page.locator('[data-pending-files] li').count(), 1);
  }
  async function remember(page, id, key) {
    await page.evaluate(({ id, key }) => {
      const node = document.querySelector(`[data-message-id="${id}"]`), input = document.querySelector('textarea'), stream = document.querySelector('[data-message-stream]');
      input.focus({ preventScroll: true }); input.setSelectionRange(2, 9, 'backward'); stream.scrollTop = 0;
      window.__nativeFileUi.retained[key] = { row: node, nodes: [...node.querySelectorAll('[data-file-content],progress,details,summary,[data-receiver-id]')],
        detailsOpen: node.querySelector('details')?.open, input, stream, scrollTop: stream.scrollTop, value: input.value,
        start: input.selectionStart, end: input.selectionEnd, direction: input.selectionDirection,
        pending: [...document.querySelectorAll('[data-pending-files] li')], pendingText: document.querySelector('[data-pending-files]')?.textContent,
        files: [...window.__nativeFileUi.files] };
    }, { id, key });
  }
  async function retained(page, key, { focus = true, scroll = true } = {}) {
    const state = await page.evaluate((key) => {
      const r = window.__nativeFileUi.retained[key], node = document.querySelector(`[data-message-id="${r.row.dataset.messageId}"]`);
      const nodes = [...node.querySelectorAll('[data-file-content],progress,details,summary,[data-receiver-id]')], pending = [...document.querySelectorAll('[data-pending-files] li')];
      const input = document.querySelector('textarea'), stream = document.querySelector('[data-message-stream]'), active = document.activeElement;
      return { key, phase: node.dataset.filePhase, rowSame: node === r.row, nodeCount: nodes.length, originalNodeCount: r.nodes.length,
        nodesSame: nodes.length === r.nodes.length && nodes.every((n, i) => n === r.nodes[i]), detailsOpen: node.querySelector('details')?.open,
        originalDetailsOpen: r.detailsOpen, textareaSame: input === r.input, streamSame: stream === r.stream,
        draftRetained: input.value === r.value, selectionRetained: input.selectionStart === r.start && input.selectionEnd === r.end && input.selectionDirection === r.direction,
        pendingRetained: pending.length === r.pending.length && pending.every((n, i) => n === r.pending[i]) && document.querySelector('[data-pending-files]')?.textContent === r.pendingText,
        eventFileReferencesRetained: window.__nativeFileUi.files.length === r.files.length && r.files.every((f, i) => window.__nativeFileUi.files[i] === f && f instanceof File),
        textareaFocused: active === input, actionableFocus: active instanceof HTMLElement && active.isConnected && active !== document.body && !active.closest('[hidden]') && !active.matches(':disabled') && active.getClientRects().length > 0,
        focusAction: active?.dataset?.action, scrollTop: stream.scrollTop, originalScrollTop: r.scrollTop,
        awayFromBottom: stream.scrollHeight - stream.scrollTop - stream.clientHeight >= 48, latestVisible: !document.querySelector('[data-action=latest]').hidden };
    }, key);
    for (const k of ['rowSame', 'nodesSame', 'textareaSame', 'streamSame', 'draftRetained', 'selectionRetained', 'pendingRetained', 'eventFileReferencesRetained']) assert.equal(state[k], true, `${key} ${k}`);
    assert.equal(state.detailsOpen, state.originalDetailsOpen);
    if (focus) assert.equal(state.textareaFocused, true, key);
    if (scroll) { assert.equal(state.scrollTop, state.originalScrollTop, key); assert.equal(state.awayFromBottom, true); assert.equal(state.latestVisible, true); }
    evidence.retention.push(state); return state;
  }
  async function layout(page, id, label) {
    const item = row(page, id), record = { label, id, buttons: [] };
    evidence.states.push(record);
    for (const button of await item.locator('button:visible').all()) {
      await button.scrollIntoViewIfNeeded();
      const state = await button.evaluate((node) => ({ action: node.dataset.action, disabled: node.disabled, ...window.__fileVisibility(node) }));
      record.buttons.push(state); assert.equal(state.visible, true, `${label} ${state.action}: ${state.reasons}`);
    }
    if (await item.locator('[data-file-hint]').isVisible()) {
      await item.locator('[data-file-hint]').evaluate((hint) => {
        const stream = hint.closest('[data-message-stream]'), h = hint.getBoundingClientRect(), s = stream.getBoundingClientRect();
        stream.scrollTop += (h.top + h.bottom) / 2 - (s.top + s.bottom) / 2;
      });
      // Let the product's scroll handler update its latest button before hit
      // testing the painted hint, using the same frame boundary as captures.
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      record.hintVisibility = await item.locator('[data-file-hint]').evaluate((hint) => window.__fileVisibility(hint));
      assert.equal(record.hintVisibility.visible, true, `${label} hint: ${record.hintVisibility.reasons}`);
    }
    Object.assign(record, await item.evaluate((node) => {
      const stream = node.closest('[data-message-stream]'), content = node.querySelector('[data-file-content]'), box = content.getBoundingClientRect();
      return { phase: node.dataset.filePhase, transferId: node.dataset.transferId, theme: document.documentElement.dataset.theme,
        width: innerWidth, height: innerHeight, summary: node.querySelector('summary')?.textContent, hint: node.querySelector('[data-file-hint]').textContent,
        detailsOpen: node.querySelector('details')?.open, documentWidth: document.documentElement.scrollWidth, streamWidth: stream.clientWidth, streamScrollWidth: stream.scrollWidth,
        card: { left: box.left, right: box.right, clientWidth: content.clientWidth, scrollWidth: content.scrollWidth },
        horizontal: [...node.querySelectorAll('strong,[data-file-size],[data-receiver-id],.transfer-meta,button,summary,[data-file-hint]')]
          .filter((n) => n.getClientRects().length && !n.closest('[hidden]')).map((n) => { const r = n.getBoundingClientRect(); return {
            tag: n.tagName, action: n.dataset.action, left: r.left, right: r.right, clientWidth: n.clientWidth, scrollWidth: n.scrollWidth }; }), atMs: Date.now() };
    }));
    record.screenshot = `ui-${label}.png`; await capture(page, record.screenshot);
    assert.ok(record.documentWidth <= record.width && record.streamScrollWidth <= record.streamWidth + 1, label);
    assert.ok(record.card.left >= 0 && record.card.right <= record.width && record.card.scrollWidth <= record.card.clientWidth + 1, label);
    assert.ok(record.horizontal.every((r) => r.left >= record.card.left - 1 && r.right <= record.card.right + 1 && (!r.clientWidth || r.scrollWidth <= r.clientWidth + 1)), JSON.stringify(record.horizontal));
    return record;
  }
  evidence.visibilityControls = await target.evaluate(() => {
    const root = document.createElement('div'); root.style.cssText = 'position:fixed;left:30px;top:110px;width:200px;height:80px;z-index:2147483646;background:white;color:black;font:16px/24px sans-serif;overflow:visible';
    const warning = document.createElement('p'); warning.textContent = '立即清空且取消无法恢复'; warning.style.cssText = 'margin:0;width:190px'; root.append(warning); document.body.append(root);
    const results = [], read = (kind) => results.push({ kind, textPresent: warning.textContent.includes('立即清空'), ...window.__fileVisibility(warning) });
    try {
      read('visible-control'); root.hidden = true; read('hidden-ancestor'); root.hidden = false;
      root.style.display = 'none'; read('display-none-ancestor'); root.style.display = 'block';
      root.style.visibility = 'hidden'; read('visibility-hidden-ancestor'); root.style.visibility = 'visible';
      root.style.opacity = '0'; read('transparent-ancestor'); root.style.opacity = '1';
      root.style.top = '-200px'; read('outside-viewport'); root.style.top = '110px';
      root.style.overflow = 'auto'; root.style.height = '12px'; read('scroll-clipping'); root.style.height = '80px'; root.style.overflow = 'visible';
      const cover = document.createElement('div'); cover.style.cssText = 'position:absolute;inset:0;background:black;z-index:1'; root.append(cover); read('occluded');
      cover.style.height = '8px'; cover.style.bottom = 'auto'; read('partial-top-occlusion');
      cover.style.height = '80px'; cover.style.pointerEvents = 'none'; cover.dataset.dropOverlay = ''; read('product-pointer-none-overlay');
      cover.remove(); read('restored-control');
      const button = document.createElement('button'); button.textContent = '接收'; button.style.cssText = 'border:0;border-radius:8px;width:60px;height:44px'; root.append(button);
      results.push({ kind: 'rounded-button-control', textPresent: true, ...window.__fileVisibility(button) });
    } finally { root.remove(); }
    return results;
  });
  assert.ok(evidence.visibilityControls.every((c) => c.textPresent && c.visible === c.kind.endsWith('control')));
  async function receive(page, a, label, fault, approve = false) {
    setStage(label);
    await page.evaluate(({ id, fault }) => { if (fault) window.__nativeProduct.faults[id] = fault; }, { id: a.transferId, fault });
    await page.bringToFront();
    const beforePaint = await row(page, a.receiverId).evaluate((node) => {
      const hint = node.querySelector('[data-file-hint]'), button = node.querySelector('[data-action=accept-file]');
      const stream = node.closest('[data-message-stream]'), h = hint.getBoundingClientRect(), b = button.getBoundingClientRect(), s = stream.getBoundingClientRect();
      stream.scrollTop += (Math.min(h.top, b.top) + Math.max(h.bottom, b.bottom)) / 2 - (s.top + s.bottom) / 2;
      return { hint: window.__fileVisibility(hint), button: window.__fileVisibility(button) };
    });
    // Measure after the product scroll listener updates the latest control.
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const preflight = await row(page, a.receiverId).evaluate((node) => {
      const hint = node.querySelector('[data-file-hint]'), button = node.querySelector('[data-action=accept-file]');
      window.__nativeProduct.preflight = { row: node, hint, button };
      return { hint: window.__fileVisibility(hint), button: window.__fileVisibility(button), memberId: window.__nativeProduct.memberId };
    });
    (evidence.receivePaintBoundaries ??= []).push({ label, beforePaint, afterPaint: preflight });
    assert.equal(preflight.hint.visible, true); assert.equal(preflight.button.visible, true);
    const view = await page.evaluate(() => ({ theme: document.documentElement.dataset.theme, width: innerWidth, height: innerHeight, scrollTop: document.querySelector('[data-message-stream]').scrollTop }));
    await capture(page, `ui-${label}-before-receive.png`);
    await row(page, a.receiverId).getByRole('button', { name: '接收文件', exact: true }).click();
    await page.waitForFunction((id) => window.__nativeProduct.calls.some((c) => c.transferId === id), a.transferId);
    const identity = await page.evaluate((id) => { const c = window.__nativeProduct.calls.find((c) => c.transferId === id); return { memberId: c.memberId, transferId: c.transferId, sinkId: c.sinkId }; }, a.transferId);
    if (approve) {
      report.expectedFinallySinks.push(identity);
      evidence.finallyApproval = { ...identity, atMs: Date.now(), position: 'picker-created-before-GTK-save-and-createWritable' };
    }
    const targetPath = path.join(root, `ui-${label}-saved.bin`);
    await dialog('save', targetPath, `ui-${label}-picker.png`);
    return { ...a, label, targetPath, preflight, view, identity };
  }
  const calls = (page) => page.evaluate(() => window.__nativeProduct.calls);
  async function rememberStructure(page, id, key) {
    await page.evaluate(({ id, key }) => {
      const node = document.querySelector(`[data-message-id="${id}"]`);
      (window.__nativeFileUi.structure ??= {})[key] = { row: node, nodes: [...node.querySelectorAll('[data-file-content],progress,details,summary,[data-receiver-id]')] };
    }, { id, key });
  }
  async function stableStructure(page, key) {
    const result = await page.evaluate((key) => {
      const r = window.__nativeFileUi.structure[key], node = document.querySelector(`[data-message-id="${r.row.dataset.messageId}"]`);
      const nodes = [...node.querySelectorAll('[data-file-content],progress,details,summary,[data-receiver-id]')];
      return { key, rowSame: node === r.row, count: nodes.length, originalCount: r.nodes.length, nodesSame: nodes.length === r.nodes.length && nodes.every((n, i) => n === r.nodes[i]) };
    }, key);
    assert.equal(result.rowSame, true); assert.equal(result.nodesSame, true); (evidence.structural ??= []).push(result); return result;
  }
  const fileState = (page) => page.evaluate(() => ({ memberId: window.__nativeProduct.memberId, calls: window.__nativeProduct.calls,
    offers: window.__nativeProduct.frames.filter((f) => f.type === 'file-offer' && f.direction === 'received'),
    rows: [...document.querySelectorAll('[data-direction=receive]')].map((n) => ({ id: n.dataset.messageId, transferId: n.dataset.transferId, phase: n.dataset.filePhase })) }));
  function assertPicker(call) {
    for (const k of ['trusted', 'clickStack', 'active', 'sameRow', 'sameHint', 'sameButton', 'textComplete', 'nativeHandle', 'nativeStream']) assert.equal(call[k], true, k);
    assert.equal(call.hint.visible, true); assert.equal(call.button.visible, true); assert.equal(call.phase, 'offered'); assert.equal(call.keepExistingData, false);
  }
  await layout(target, first.receiverId, 'offered');
  await rememberStructure(source, sourceId, 'source-original'); await rememberStructure(good, b.receiverId, 'healthy-original'); await rememberStructure(target, first.receiverId, 'first-original');
  await remember(source, sourceId, 'source'); await remember(target, first.receiverId, 'first');
  const healthy = await receive(good, b, 'healthy');
  await good.waitForFunction((id) => document.querySelector(`[data-message-id="${id}"]`)?.dataset.filePhase === 'saved', b.receiverId);
  await source.waitForFunction(({ sourceId, id }) => document.querySelector(`[data-message-id="${sourceId}"] [data-receiver-id="${id}"] .transfer-meta`)?.textContent === '已保存', { sourceId, id: goodMemberId });
  await retained(source, 'source'); await retained(target, 'first');
  healthy.call = (await calls(good))[0]; assertPicker(healthy.call);
  assert.equal(healthy.call.injections, undefined); assert.equal(healthy.call.gate, undefined);
  healthy.saved = await diskHash(healthy.targetPath); healthy.sourceAfter = await diskHash(sourcePath);
  assert.deepEqual(healthy.saved, sourceBefore); assert.deepEqual(healthy.sourceAfter, sourceBefore);
  const offer = await source.evaluate((id) => window.__nativeProduct.frames.find((f) => f.type === 'file-offer' && f.transferId === id), b.transferId);
  for (const ledger of ['actualNative', 'productExposed']) {
    for (const [op, count] of [['picker', 1], ['createWritable', 1], ['close', 1], ['getFile', 1]]) {
      assert.equal(healthy.call[ledger][op].started, count); assert.equal(healthy.call[ledger][op].settled, count); assert.equal(healthy.call[ledger][op].rejected, 0);
    }
    assert.equal(healthy.call[ledger].abort, undefined);
  }
  assert.equal(healthy.call.actualWrittenBytes, sourceBefore.sizeBytes); assert.equal(healthy.call.finalSizeBytes, sourceBefore.sizeBytes);
  const frames = await source.evaluate((id) => window.__nativeProduct.frames.filter((f) => f.transferId === id), b.transferId);
  assert.equal(frames.filter((f) => f.type === 'file-saved' && f.direction === 'received' && f.trusted && f.sha256 === sourceBefore.sha256 && f.sizeBytes === sourceBefore.sizeBytes).length, 1);
  healthy.window = verifyNativeWindow({ sourceFrames: frames,
    receiverFrames: await good.evaluate((id) => window.__nativeProduct.frames.filter((frame) => frame.transferId === id), b.transferId),
    call: healthy.call, sizeBytes: sourceBefore.sizeBytes, chunkBytes: offer.chunkBytes,
    reads: await source.evaluate((selectedId) => window.__nativeProduct.reads.filter((read) => read.selectedId === selectedId), selection.selectedId) });
  healthy.frames = frames; healthy.sourceId = sourceId; healthy.sourcePath = sourcePath; healthy.sourceBefore = sourceBefore; healthy.selection = selection;
  report.samples.push(healthy); report.checks.push('narrow-ui-healthy-gtk-save'); evidence.healthy = healthy;
  const frozenB = evidence.frozenHealthy = await fileState(good);
  assert.equal(frozenB.calls.length, 1); assert.equal(frozenB.offers.length, 1); assert.equal(frozenB.rows.length, 1);
  const unchangedB = async () => {
    assert.deepEqual(await fileState(good), frozenB);
    await stableStructure(source, 'source-original'); await stableStructure(good, 'healthy-original'); await stableStructure(target, 'first-original');
    assert.equal(await sourceRow.locator(`[data-receiver-id="${goodMemberId}"]`).getAttribute('data-transfer-id'), b.transferId);
    assert.equal(await sourceRow.locator('summary').textContent(), '接收详情 · 1/2 完成');
    assert.equal(await sourceRow.locator('details').evaluate((n) => n.open), true);
  };
  await unchangedB(); await layout(source, sourceId, 'partial-saved'); await layout(good, b.receiverId, 'healthy-saved');
  for (const abortFails of [false, true]) {
    const label = abortFails ? 'abort-failed' : 'abort-complete'; let a = first;
    if (abortFails) {
      setStage('narrow-ui-retry'); await source.bringToFront();
      await sourceRow.getByRole('button', { name: '重试文件', exact: true }).click();
      await offered(target).waitFor(); a = await attempt(target);
      assert.notEqual(a.transferId, first.transferId); assert.notEqual(a.receiverId, first.receiverId); assert.notEqual(a.transferId, b.transferId);
      assert.equal(a.receiverId, `file-receive:${sourceMemberId}:${a.transferId}`);
      assert.equal(await sourceRow.locator(`[data-receiver-id="${targetMemberId}"]`).getAttribute('data-transfer-id'), a.transferId);
      assert.equal(await row(target, first.receiverId).getAttribute('data-file-phase'), 'cancelled');
    }
    const saved = await receive(target, a, label, { hold: 'write', ...(abortFails ? { abort: 'SecurityError' } : {}) }, abortFails);
    await target.waitForFunction((id) => Boolean(window.__nativeProduct.releases[id]), a.transferId);
    const held = (await calls(target)).find((c) => c.transferId === a.transferId); assertPicker(held);
    assert.equal(held.gate.position, 'after-native-settled-before-product-settled'); assert.equal(held.gate.operation, 'write');
    assert.equal(held.actualNative.write.started, 1); assert.equal(held.actualNative.write.settled, 1); assert.equal(held.productExposed.write.settled, 0);
    await remember(source, sourceId, 'source'); await remember(target, a.receiverId, label);
    await ackText(label + '-held'); await retained(source, 'source'); await retained(target, label);
    await layout(target, a.receiverId, label + '-transferring');
    // Enter on the real final button generates a trusted click. The phase update
    // hides this button and moves its focus to the surviving close control.
    const cancel = row(target, a.receiverId).getByRole('button', { name: '取消传输', exact: true });
    await cancel.scrollIntoViewIfNeeded(); await cancel.focus(); await cancel.press('Enter');
    await target.waitForFunction((id) => document.querySelector(`[data-message-id="${id}"] [data-file-hint]`)?.textContent.includes('正在清理传输资源'), a.receiverId);
    await source.waitForFunction((id) => { const b = document.querySelector(`[data-message-id="${id}"] [data-action=retry-file]`); return b && !b.hidden && !b.disabled; }, sourceId);
    const focused = await target.evaluate(() => ({ action: document.activeElement?.dataset.action, disabled: document.activeElement?.disabled }));
    assert.deepEqual(focused, { action: 'close-file', disabled: false });
    const pendingRetention = await retained(target, label, { focus: false, scroll: false }); assert.equal(pendingRetention.actionableFocus, true);
    const pending = await layout(target, a.receiverId, label + '-pending');
    assert.deepEqual(pending.buttons.map(({ action, disabled }) => ({ action, disabled })), [{ action: 'close-file', disabled: false }]);
    assert.equal(pending.phase, 'cancelled');
    const sourcePending = await layout(source, sourceId, label + '-source');
    assert.equal(sourcePending.summary, '接收详情 · 1/2 完成'); assert.ok(sourcePending.buttons.some((b) => b.action === 'retry-file' && !b.disabled));
    assert.equal(sourcePending.hint.includes('正在清理'), false);
    await retained(source, 'source', { focus: false, scroll: false });
    await unchangedB();
    const releasedAtMs = await target.evaluate((id) => { const atMs = Date.now(); window.__nativeProduct.releases[id](); return atMs; }, a.transferId);
    await target.waitForFunction(({ id, abortFails }) => { const hint = document.querySelector(`[data-message-id="${id}"] [data-file-hint]`)?.textContent; return abortFails ? hint?.includes('清理失败') : !hint?.includes('正在清理'); }, { id: a.receiverId, abortFails });
    const settled = await layout(target, a.receiverId, label + '-settled'), call = (await calls(target)).find((c) => c.transferId === a.transferId);
    await retained(source, 'source', { focus: false, scroll: false }); await retained(target, label, { focus: false, scroll: false });
    assert.equal(settled.phase, 'cancelled'); assert.equal(settled.hint.includes('清理失败'), abortFails);
    for (const ledger of ['actualNative', 'productExposed']) {
      assert.equal(call[ledger].write.started, 1); assert.equal(call[ledger].write.settled, 1); assert.equal(call[ledger].write.rejected, 0);
      assert.equal(call[ledger].close, undefined); assert.equal(call[ledger].getFile, undefined);
    }
    if (abortFails) {
      assert.equal(call.actualNative.abort.started, 0); assert.equal(call.productExposed.abort.started, 1); assert.equal(call.productExposed.abort.settled, 1); assert.equal(call.productExposed.abort.rejected, 1);
      assert.deepEqual(call.injections.map(({ operation, position, name }) => ({ operation, position, name })), [{ operation: 'abort', position: 'before-original-method', name: 'SecurityError' }]);
      assert.ok(evidence.finallyApproval.atMs <= call.actualNative.createWritable.startedAtMs);
    } else {
      assert.equal(call.actualNative.abort.started, 1); assert.equal(call.actualNative.abort.settled, 1); assert.equal(call.actualNative.abort.rejected, 0);
      assert.equal(call.productExposed.abort.settled, 1); assert.equal(call.injections, undefined);
    }
    const host = await stat(saved.targetPath); assert.equal(host.size, 0);
    const terminalFrames = await target.evaluate((id) => window.__nativeProduct.frames.filter((f) => f.transferId === id), a.transferId);
    assert.deepEqual(terminalFrames.filter((f) => f.type === 'file-saved'), []);
    const cancelAction = await target.evaluate((id) => window.__nativeProduct.actions.find((a) => a.action === 'cancel-file' && a.transferId === id), a.transferId);
    assert.equal(cancelAction.trusted, true);
    await unchangedB();
    evidence.cleanupCases.push({ ...saved, abortFails, held, focused, pendingRetention, pending, sourcePending, releasedAtMs, settled, call, host: { sizeBytes: host.size }, terminalFrames, cancelAction, healthyUnchanged: true });
    report.checks.push('narrow-ui-' + label);
    await remember(source, sourceId, 'source'); await remember(target, a.receiverId, label);
    await ackText(label + '-settled'); await retained(source, 'source'); await retained(target, label);
  }
  evidence.sourceAfter = await diskHash(sourcePath); assert.deepEqual(evidence.sourceAfter, sourceBefore);
  const reads = await source.evaluate((id) => window.__nativeProduct.reads.filter((r) => r.selectedId === id), selection.selectedId);
  assert.equal(reads.length, healthy.window.readCount + 2); assert.ok(reads.every((r) => r.settledAtMs && !r.rejected)); evidence.originalFileReads = reads;
  for (const page of [source, target]) {
    await page.locator('[data-action=latest]').click();
    const latest = await page.evaluate(() => { const s = document.querySelector('[data-message-stream]'); return { scrollTop: s.scrollTop, distance: s.scrollHeight - s.scrollTop - s.clientHeight, hidden: document.querySelector('[data-action=latest]').hidden }; });
    assert.ok(latest.distance < 48); assert.equal(latest.hidden, true); (evidence.latest ??= []).push(latest);
  }
  // Remove only these rows through actual product controls. Pending attachments
  // remain unsent, and later text must not recreate any historical file row.
  await sourceRow.getByRole('button', { name: '关闭文件', exact: true }).click();
  for (const a of [first, evidence.cleanupCases[1]]) await row(target, a.receiverId).getByRole('button', { name: '关闭文件', exact: true }).click();
  await ackText('after-close');
  assert.equal(await source.locator('[data-direction=send]').count(), 0); assert.equal(await target.locator('[data-direction=receive]').count(), 0);
  assert.equal(await source.locator('[data-pending-files] li').count(), 1); assert.equal(await target.locator('[data-pending-files] li').count(), 1);
  evidence.pendingFiles = await Promise.all([source, target].map((page) => page.evaluate(() => ({
    memberId: window.__nativeProduct.memberId, selected: window.__nativeProduct.selected, reads: window.__nativeProduct.reads,
    sendRows: [...document.querySelectorAll('[data-direction=send]')].map((n) => n.dataset.messageId),
    sentOffers: window.__nativeProduct.frames.filter((f) => f.type === 'file-offer' && f.direction === 'sent') }))));
  assert.deepEqual(evidence.pendingFiles[0].reads.map((r) => r.selectedId), Array(healthy.window.readCount + 2).fill(selection.selectedId));
  assert.equal(evidence.pendingFiles[0].selected.length, 2); assert.equal(evidence.pendingFiles[0].sentOffers.length, 3);
  assert.deepEqual(evidence.pendingFiles[1].reads, []); assert.deepEqual(evidence.pendingFiles[1].sentOffers, []);
  assert.equal(evidence.pendingFiles[1].selected.length, 1);
  assert.ok(evidence.pendingFiles.every((s) => s.sendRows.length === 0));
  evidence.pendingFileBoundary = 'Pending DOM, draft/selection and event File references stay identical; no pending selectedId is read or submitted. Original submitted source File identity is independently proved by native observer slice selectedId across retry. Product private draft Map is not directly inspected.';
  assert.deepEqual(await fileState(good), frozenB);
  evidence.postCloseDiagnostics = await Promise.all(all.map((page) => page.evaluate(() => ({ memberId: window.__nativeProduct.memberId,
    diagnostics: window.__nativeProduct.diagnostics, unexpectedDiagnostics: window.__nativeProduct.unexpectedDiagnostics,
    unhandled: window.__nativeProduct.unhandled, liveStreams: window.__nativeProduct.liveStreamCount }))));
  // This harness loads the current page. Its historical picker assertions do not
  // permit a room-menu fallback or establish current v5 file coverage.
  for (const page of all) await exitTransferRoom(page);
  await target.waitForFunction(() => window.__nativeProduct.diagnostics.some((d) => d.stage === 'rtc-dispose'));
  evidence.postExitDiagnostics = await Promise.all(all.map((page) => page.evaluate(() => ({ memberId: window.__nativeProduct.memberId,
    diagnostics: window.__nativeProduct.diagnostics, unexpectedDiagnostics: window.__nativeProduct.unexpectedDiagnostics,
    unhandled: window.__nativeProduct.unhandled, liveStreams: window.__nativeProduct.liveStreamCount }))));
  for (const [i, state] of evidence.postExitDiagnostics.entries()) {
    assert.equal(state.unexpectedDiagnostics, 0); assert.deepEqual(state.unhandled, []);
    assert.equal(state.liveStreams, i === 2 ? 1 : 0);
    const actual = state.diagnostics.map(({ stage, name }) => ({ stage, name })).sort((a, b) => a.stage.localeCompare(b.stage));
    const expected = i === 2 ? ['file-cleanup', 'receive-cancel', 'receive-cleanup', 'rtc-dispose'].map((stage) => ({ stage, name: 'SecurityError' })) : [];
    assert.deepEqual(actual, expected);
  }
}

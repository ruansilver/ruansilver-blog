import assert from 'node:assert/strict';
import { holdSecondWrite } from './transfer-file-catalog-product-progress-ui.mjs';
import { checkDiskDeliveries, checkNativeDownload } from './transfer-file-protected-receiver-product.mjs';
import { waitForProductObservation as until } from './transfer-file-product-inputs.mjs';
import { assertProductTextRecipients } from './transfer-file-product-receipts.mjs';
import { observeCancellationWriter } from './transfer-file-queue-cancellation-product-browser.mjs';
import { prepareCleanupQueue, verifyQueueCleanup } from './transfer-file-queue-cleanup-product-browser.mjs';
import { queueStateLayout } from './transfer-file-queue-state-layout.mjs';

const blocked = '传输资源清理失败，请退出房间后重试';
const waiting = (input, record) => ({ input, record, status: '已选择，正在排队', hint: '等待下载期间请保持此页面打开。', buttons: ['取消等待', '关闭文件'] });

async function verifySettlingWrite(context, ui) {
  const { pages, reads, result, check, row, snapshot, state, action, start, finish } = context;
  const { main, side, healthy } = await prepareCleanupQueue(context, 'active');
  const [active, head, second, third] = main.inputs;
  const read = reads[1];
  await holdSecondWrite({ evaluate: read });
  await read(observeCancellationWriter);
  try {
    await start(1, active, '接收文件');
    await until(() => read(() => window.__progressWrite.held), 'second native write completed');
    const original = result.original = await until(async () => {
      const record = await state(1, active.sourceId);
      return record?.state === 'transferring' && record.writtenBytes > 0 && record;
    }, 'first completed write published to receiver');
    assert.ok(original.intentId && original.request && original.transferId && original.writtenBytes > 0);
    for (const input of [head, second, third]) await action(1, input.sourceId, '接收文件');
    const waits = result.mainWaits = await Promise.all([head, second, third].map(f => state(1, f.sourceId)));
    assert.ok(waits.every(r => r.state === 'queued' && r.intentId && !r.request && !r.transferId));
    const before = await snapshot(1), registers = before.downloads.filter(e => e.type === 'register');
    assert.equal(registers.length, 2);
    const register = registers.find(e => e.token !== result.deliveries.find(d => d.to === 1).registered.token);
    const slots = await read(() => window.__catalogSlots()), slot = slots.findIndex(s => s.busy && s.src.endsWith('/' + register.token));
    assert.ok(slot >= 0); assert.equal(register.sizeBytes, active.sizeBytes); assert.ok(before.reservedBytes > result.readyBudgets[1]);
    result.binding = { register, slot, slots, activeBytes: before.reservedBytes, healthyTarget: healthy.senderTarget };
    await ui.capture(1, 'active-receiver', [{ input: active, record: original, status: '传输中', hint: '传输中请保持此页面打开',
      buttons: ['取消接收', '关闭文件'] }, waiting(head, waits[0])], '取消接收');
    await action(1, active.sourceId, '取消接收');
    await until(() => read(() => window.__cancellationWriter.closedError === 'AbortError'), 'cancelled writer closed');
    const pending = result.pending = await snapshot(1), cancelled = await state(1, active.sourceId);
    assert.equal(cancelled.state, 'cancelled'); assert.equal(cancelled.cleanup, 'pending');
    for (const key of ['memberId', 'source', 'intentId', 'request', 'transferId']) assert.deepEqual(cancelled[key], original[key]);
    result.binding.pendingSlots = await read(() => window.__catalogSlots());
    assert.deepEqual(result.binding.pendingSlots[slot], { ...slots[slot], src: 'about:blank' });
    assert.equal(pending.reservedBytes, before.reservedBytes); assert.equal(pending.protecting, 1);
    assert.deepEqual(await Promise.all([head, second, third].map(f => state(1, f.sourceId))), waits);
    await ui.capture(1, 'pending-receiver', [{ input: active, record: cancelled, status: '接收已取消', hint: '正在清理传输资源',
      buttons: ['关闭文件'] }, waiting(head, waits[0])], '关闭文件');
    await ui.rememberHistory(main.text);
    await read(() => window.__progressWrite.release());
    await until(async () => (await state(1, active.sourceId)).cleanup === 'complete' && (await state(1, head.sourceId)).state === 'ready', 'original cleanup completes and promotes head');
    await ui.checkHistory();
    const recovered = result.recovered = await snapshot(1);
    const headRecord = await state(1, head.sourceId);
    assert.deepEqual(headRecord, { ...waits[0], state: 'ready' });
    assert.deepEqual(await Promise.all([second, third].map(f => state(1, f.sourceId))), waits.slice(1));
    assert.deepEqual(await Promise.all([side.inputs[2], side.inputs[1]].map(f => state(1, f.sourceId))), result.sideWaits);
    assert.equal(recovered.reservedBytes, result.readyBudgets[1]);
    assert.equal(recovered.fileActivity, 0); assert.ok((await read(() => window.__catalogSlots())).every(s => !s.busy));
    result.writer = await read(() => ({ gate: { writes: window.__progressWrite.writes, nativeBytes: window.__progressWrite.nativeBytes,
      heldMs: window.__progressWrite.heldMs }, settlement: window.__cancellationWriter }));
    assert.equal(result.writer.gate.writes, 2); assert.ok(result.writer.gate.nativeBytes > original.writtenBytes);
    assert.equal(result.writer.settlement.releaseCalls, 1);
    assert.equal(await row(1, head.sourceId).getByRole('button', { name: '继续下载文件' }).isEnabled(), true);
    result.cancelledNative = await checkNativeDownload(result, context.items, register.token, 'canceled');
    const delivered = await finish(1, head, await start(1, head, '继续下载文件'));
    assert.equal(delivered.received.intentId, headRecord.intentId);
    for (const input of [second, third, side.inputs[2], side.inputs[1]]) await action(1, input.sourceId, '取消等待');
    for (const [from, recipients, text] of [[0, [1, 2], main.text], [2, [0, 1], side.text]])
      result.textReceipts.push(await assertProductTextRecipients({ pages, reads, from, recipients, text }));
    assert.deepEqual(await state(2, active.sourceId), healthy.received);
    const targets = (await snapshot(0)).sources.find(s => s.sourceId === active.sourceId).targets;
    assert.deepEqual(targets.find(t => t.memberId === result.members[2]), healthy.senderTarget);
    check('original-cancel-settlement-promotes-same-head-and-preserves-independent-peer-and-healthy-file');
  } finally { await read(() => window.__progressWrite?.release()); }
}

export async function verifyQueueStateUi(context) {
  const { pages, result, items } = context, ui = queueStateLayout(context);
  if (result.fault) {
    await verifyQueueCleanup(context, { ...ui, async captureFailure({ active, sideQueued, sideReady, healthy, failed, originalHint }) {
      const cancelled = result.fault === 'cancel-cleanup';
      const [receiver] = await ui.capture(1, 'failed-receiver', [{ input: active, record: failed, status: cancelled ? '接收已取消' : '传输失败',
        hint: originalHint, buttons: ['关闭文件'] }], '关闭文件');
      assert.equal(receiver.hint, `${blocked}；${originalHint}`);
      const [ready, queued] = result.sideWaits;
      await ui.capture(1, 'blocked-waits', [
        { input: sideReady, record: ready, status: '当前无法下载，可取消等待', hint: blocked, buttons: ['继续下载文件', '取消等待', '关闭文件'], disabled: '继续下载文件' },
        { input: sideQueued, record: queued, status: '当前无法下载，可取消等待', hint: blocked, buttons: ['取消等待', '关闭文件'] },
      ], '取消等待');
      const [sender] = await ui.capture(0, 'sender-details', [{ input: active }], '接收详情');
      assert.deepEqual(sender.targets.map(t => t.id).sort(), result.members.slice(1).sort());
      const good = sender.targets.find(t => t.id === result.members[2]), bad = sender.targets.find(t => t.id === result.members[1]);
      assert.deepEqual([good.transferId, good.status, good.hint], [healthy.received.transferId, '已交给对方浏览器', '']);
      assert.deepEqual([bad.transferId, bad.status, bad.hint], [failed.transferId, (cancelled ? '传输已取消' : '传输失败') + ' · 文件连接不可用', '文件连接已关闭，请双方退出房间后重新加入']);
    } });
  } else await verifySettlingWrite(context, ui);
  for (const delivery of result.deliveries)
    delivery.native = await checkNativeDownload(result, items, delivery.registered.token, 'completed', delivery.to);
  result.finalFiles = await Promise.all(pages.map((_, i) => checkDiskDeliveries(result, i)));
}

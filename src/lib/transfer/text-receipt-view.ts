import type { TextMessageReceipt } from './text-receipts';

const ACK_LABELS = { queued: '等待确认', confirmed: '已确认接收', unconfirmed: '未确认接收', unavailable: '未发送' };
const READ_LABELS = { unknown: '已读不可获知', unread: '未读', read: '已读' };
const ICONS = {
  pending: '<circle cx="12" cy="12" r="8"/><path d="M12 7v5l3 2"/>',
  received: '<path d="m5 12 4 4L19 6"/>',
  read: '<path d="m2 12 4 4L16 6m-4 9 2 2L24 7"/>',
  unknown: '<circle cx="12" cy="12" r="8"/><path d="M10 9a2 2 0 0 1 4 0c0 2-2 2-2 4m0 3h.01"/>',
  attention: '<path d="m12 3 10 18H2L12 3Zm0 6v5m0 3h.01"/>',
};

function setText(element: Element, value: string): void {
  if (element.textContent !== value) element.textContent = value;
}
function setAttribute(element: Element, name: string, value: string): void {
  if (element.getAttribute(name) !== value) element.setAttribute(name, value);
}

// ACK and read are independent facts, including unconfirmed + read. Warnings
// take precedence over the all-read icon, and an empty audience is never read.
function summarize(receipt: TextMessageReceipt) {
  const targets = receipt.recipients, total = targets.length;
  const count = (status: keyof typeof ACK_LABELS) => targets.filter(target => target.status === status).length;
  const read = targets.filter(target => target.readStatus === 'read').length;
  const unknown = targets.filter(target => target.readStatus === 'unknown').length;
  const unavailable = count('unavailable'), unconfirmed = count('unconfirmed'), queued = count('queued');
  const state = !total ? 'empty' : unavailable ? 'unavailable' : unconfirmed ? 'unconfirmed' : queued ? 'queued'
    : unknown ? 'unknown' : read === total ? 'read' : read ? 'partial-read' : 'received';
  const icon: keyof typeof ICONS = ['empty', 'unavailable', 'unconfirmed'].includes(state) ? 'attention'
    : state === 'queued' ? 'pending' : state === 'unknown' ? 'unknown' : state === 'read' ? 'read' : 'received';
  const label = !total ? '没有接收成员' : [
    `已读 ${read}/${total}`, `已确认接收 ${count('confirmed')}/${total}`,
    unavailable && `${unavailable} 人未发送`, unconfirmed && `${unconfirmed} 人未确认接收`,
    queued && `${queued} 人等待确认`, unknown && `${unknown} 人已读不可获知`,
  ].filter(Boolean).join('；');
  return { state, icon, label };
}

// One renderer for initial messages and incremental ACK/read changes. Keep the
// button, popover and member nodes alive while their facts change.
export function renderTextReceipt(row: HTMLElement, receipt?: TextMessageReceipt, legacyDelivery?: string): void {
  let delivery = row.querySelector<HTMLElement>(':scope > [data-message-delivery]');
  if (!receipt) {
    if (delivery?.querySelector('[data-receipt-trigger]')) { delivery.remove(); delivery = null; }
    if (!legacyDelivery) { delivery?.remove(); return; }
    // Only older isolated view fixtures supply strings. Never infer read from them.
    if (!delivery) {
      delivery = document.createElement('p'); delivery.className = 'transfer-meta'; delivery.dataset.messageDelivery = '';
      row.insertBefore(delivery, row.querySelector('[data-file-content]'));
    }
    setText(delivery, legacyDelivery);
    return;
  }
  if (delivery && !delivery.querySelector('[data-receipt-trigger]')) { delivery.remove(); delivery = null; }
  if (!delivery) {
    delivery = document.createElement('div'); delivery.className = 'transfer-text-receipt'; delivery.dataset.messageDelivery = '';
    const button = document.createElement('button'); button.type = 'button';
    button.className = 'transfer-icon-button transfer-receipt-trigger'; button.dataset.receiptTrigger = '';
    button.setAttribute('aria-expanded', 'false');
    button.innerHTML = '<svg width="20" height="20" viewBox="0 0 26 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"></svg>';
    const panel = document.createElement('div'); panel.className = 'transfer-receipt-details'; panel.dataset.receiptDetails = '';
    panel.id = `transfer-receipt-${crypto.randomUUID()}`; panel.popover = 'auto'; panel.setAttribute('role', 'tooltip');
    panel.innerHTML = '<p class="transfer-receipt-heading">消息回执</p><p class="transfer-receipt-summary"></p><ul></ul>';
    button.setAttribute('aria-describedby', panel.id); button.setAttribute('aria-controls', panel.id);
    button.setAttribute('popovertarget', panel.id);
    delivery.append(button, panel); row.insertBefore(delivery, row.querySelector('[data-file-content]'));
  }
  const { state, icon, label } = summarize(receipt);
  setAttribute(delivery, 'data-receipt-state', state);
  const button = delivery.querySelector<HTMLButtonElement>('[data-receipt-trigger]')!;
  setAttribute(button, 'aria-label', `消息回执：${label}`);
  const svg = button.querySelector('svg')!;
  if (svg.dataset.receiptIcon !== icon) { svg.innerHTML = ICONS[icon]; svg.dataset.receiptIcon = icon; }
  setText(delivery.querySelector('.transfer-receipt-summary')!, label);
  const list = delivery.querySelector('ul')!;
  const existing = new Map(Array.from(list.children, element => [(element as HTMLElement).dataset.receiptTarget, element as HTMLElement]));
  receipt.recipients.forEach((target, index) => {
    const key = JSON.stringify([target.memberId, target.rtcGeneration, target.peerConnectionId]);
    let item = existing.get(key);
    if (!item) {
      item = document.createElement('li'); item.dataset.receiptTarget = key; item.dataset.memberId = target.memberId;
      item.innerHTML = '<span class="transfer-receipt-name"></span><span class="transfer-receipt-member-id"></span><span data-receipt-ack></span><span data-receipt-read></span>';
    }
    // Frozen send-time label and identity never follow a later member/owner.
    setText(item.querySelector('.transfer-receipt-name')!, target.label);
    setText(item.querySelector('.transfer-receipt-member-id')!, `ID ${target.memberId.slice(-8)}`);
    const ack = item.querySelector('[data-receipt-ack]')!, read = item.querySelector('[data-receipt-read]')!;
    setText(ack, ACK_LABELS[target.status]); setAttribute(ack, 'data-receipt-ack', target.status);
    setText(read, READ_LABELS[target.readStatus]); setAttribute(read, 'data-receipt-read', target.readStatus);
    if (list.children[index] !== item) list.insertBefore(item, list.children[index] ?? null);
    existing.delete(key);
  });
  for (const item of existing.values()) item.remove();
}

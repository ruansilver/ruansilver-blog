import type { TextReadReceipt, TextRecipient, TextSend } from './rtc-session';

export type TextMessageReceipt = Omit<TextSend, 'recipients'> & {
  recipients: (TextRecipient & { label: string; readStatus: 'unknown' | 'unread' | 'read' })[];
};

// Owned by the retained message, not RTC's short-lived ACK pending table.
export function mergeTextReceipt(previous: TextMessageReceipt | undefined, delivery: TextSend,
  label: (memberId: string) => string): TextMessageReceipt {
  return { ...delivery, recipients: delivery.recipients.map(target => {
    const saved = previous?.recipients.find(recipient => recipient.memberId === target.memberId
      && recipient.rtcGeneration === target.rtcGeneration && recipient.peerConnectionId === target.peerConnectionId);
    return { ...target, label: saved?.label ?? label(target.memberId),
      readStatus: saved?.readStatus ?? (target.textReadSupported ? 'unread' : 'unknown') };
  }) };
}

export function applyTextRead(receipts: TextMessageReceipt[], read: TextReadReceipt): TextMessageReceipt[] {
  if (!Number.isSafeInteger(read.sequence) || read.sequence <= 0) return [];
  const targetOf = (message: TextMessageReceipt) => message.recipients.find(target => target.memberId === read.memberId
    && target.rtcGeneration === read.rtcGeneration && target.peerConnectionId === read.peerConnectionId
    && target.textReadSupported && target.status !== 'unavailable');
  // Global sequences may contain per-target gaps. The boundary itself must
  // name an actual send on THIS reliable ordered channel before its prefix
  // proves receipt. ACK loss/timeout does not erase that proof or change ACK.
  const boundary = receipts.find(message => message.sequence === read.sequence && targetOf(message));
  if (!boundary) return [];
  const changed: TextMessageReceipt[] = [];
  for (const message of receipts) {
    if (message.sequence > read.sequence) continue;
    const target = targetOf(message);
    if (!target || target.readStatus === 'read') continue;
    target.readStatus = 'read';
    changed.push(message);
  }
  return changed;
}

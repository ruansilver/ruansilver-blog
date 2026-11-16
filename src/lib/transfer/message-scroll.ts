interface MessageScrollState {
  top: number;
  height: number;
  viewport: number;
  following: boolean;
  unread: boolean;
}

const states = new WeakMap<HTMLElement, MessageScrollState>();
const scrollGestures = new WeakMap<HTMLElement, number>();

export function markMessageScrollGesture(root: HTMLElement): void {
  const stream = root.querySelector<HTMLElement>('[data-message-stream]');
  if (stream) scrollGestures.set(stream, performance.now());
}

function readState(stream: HTMLElement, unread = false): MessageScrollState {
  return { top: stream.scrollTop, height: stream.scrollHeight, viewport: stream.clientHeight,
    following: stream.scrollHeight - stream.scrollTop - stream.clientHeight < 80, unread };
}

// Layout events arrive after geometry changes. Keep the last stable reading
// state until that layout has been restored.
export function captureMessageScroll(root: HTMLElement): MessageScrollState | undefined {
  const stream = root.querySelector<HTMLElement>('[data-message-stream]');
  if (!stream) return;
  const previous = states.get(stream);
  if (previous && (previous.height !== stream.scrollHeight || previous.viewport !== stream.clientHeight)) {
    const clampedTop = Math.min(previous.top, Math.max(0, stream.scrollHeight - stream.clientHeight));
    const userScrolled = performance.now() - (scrollGestures.get(stream) ?? -Infinity) < 250
      && Math.abs(stream.scrollTop - clampedTop) > 1;
    if (!userScrolled) return previous;
  }
  const state = readState(stream, previous?.unread);
  states.set(stream, state);
  return state;
}

export function restoreMessageScroll(root: HTMLElement, state = captureMessageScroll(root), inserted = false): void {
  const stream = root.querySelector<HTMLElement>('[data-message-stream]');
  if (!stream || !state) return;
  stream.scrollTop = state.following ? stream.scrollHeight : state.top;
  const next = readState(stream, !state.following && (state.unread || inserted));
  states.set(stream, next);
  updateLatestButton(root, next);
}

function updateLatestButton(root: HTMLElement, next: MessageScrollState): void {
  const latest = root.querySelector<HTMLButtonElement>('[data-action="latest"]');
  if (!latest) return;
  latest.hidden = next.following;
  const label = next.unread ? '↓ 新消息' : '回到最新 ↓';
  if (latest.textContent !== label) latest.textContent = label;
}

export function recordMessageScroll(root: HTMLElement): void {
  const stream = root.querySelector<HTMLElement>('[data-message-stream]');
  if (!stream) return;
  const state = captureMessageScroll(root)!;
  if (state.height !== stream.scrollHeight || state.viewport !== stream.clientHeight) {
    restoreMessageScroll(root, state);
    return;
  }
  if (state.following) state.unread = false;
  states.set(stream, state);
  updateLatestButton(root, state);
}

export function scrollToLatestMessage(root: HTMLElement): void {
  const state = captureMessageScroll(root);
  if (state) restoreMessageScroll(root, { ...state, following: true, unread: false });
}

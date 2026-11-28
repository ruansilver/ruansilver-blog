import { captureMessageScroll, restoreMessageScroll } from './message-scroll';

type NoticeSource = 'turn' | 'signaling' | 'file-capability' | 'file-cleanup' | 'text-submit' | 'file-submit' | 'file-receive' | 'translation';
type NoticeLevel = 'info' | 'warn' | 'error';
const priority = { error: 0, warn: 1, info: 2 };
const labels = { error: '错误', warn: '注意', info: '提示' };
const sources: NoticeSource[] = ['file-cleanup', 'turn', 'signaling', 'file-capability', 'text-submit', 'file-submit', 'file-receive', 'translation'];

export function createComposerNotices(root: HTMLElement) {
  const notices = new Map<NoticeSource, { text: string; level: NoticeLevel }>();
  function refresh(): void {
    const panel = root.querySelector<HTMLElement>('[data-notice-panel]');
    const lines = root.querySelector<HTMLElement>('[data-notice-lines]');
    const toggle = root.querySelector<HTMLButtonElement>('[data-action="toggle-notices"]');
    if (!panel || !lines || !toggle) return;
    const mobile = matchMedia('(max-width: 640px)').matches;
    const expanded = panel.dataset.expanded === 'true';
    const hadFocus = document.activeElement === toggle;
    toggle.hidden = !mobile || (!expanded && lines.scrollHeight <= lines.clientHeight + 1);
    if (hadFocus && (panel.hidden || toggle.hidden)) root.querySelector<HTMLTextAreaElement>('textarea')?.focus({ preventScroll: true });
    toggle.setAttribute('aria-expanded', String(expanded));
    toggle.textContent = expanded ? '收起提示' : '展开提示';
  }
  function render(): void {
    const panel = root.querySelector<HTMLElement>('[data-notice-panel]');
    if (!panel) return;
    const scroll = captureMessageScroll(root);
    const active = sources.flatMap(source => notices.has(source) ? [{ source, ...notices.get(source)! }] : [])
      .sort((a, b) => priority[a.level] - priority[b.level]);
    panel.hidden = !active.length;
    if (!active.length) delete panel.dataset.expanded;
    const compose = panel.querySelector<HTMLElement>('[data-compose-notice]')!;
    for (const source of sources) {
      const notice = notices.get(source);
      let node = source === 'turn' ? panel.querySelector<HTMLElement>('[data-turn-protection]')
        : compose.querySelector<HTMLElement>('[data-notice-source="' + source + '"]');
      if (!notice && source !== 'turn') { node?.remove(); continue; }
      if (!node) {
        node = document.createElement('p');
        node.className = 'transfer-notice';
        node.dataset.noticeSource = source;
        node.setAttribute('role', 'status');
        node.setAttribute('aria-live', 'polite');
        compose.append(node);
      }
      const text = notice?.text ?? '';
      if (node.textContent !== text) node.textContent = text;
      node.hidden = !notice;
      const level = notice?.level ?? 'info';
      if (node.dataset.level !== level) {
        node.dataset.level = level;
        node.dataset.noticeLabel = labels[level];
      }
      node.style.order = String(active.findIndex(item => item.source === source));
      const label = text ? labels[level] + '，' + text : '';
      if (node.getAttribute('aria-label') !== label) node.setAttribute('aria-label', label);
    }
    refresh();
    restoreMessageScroll(root, scroll);
  }
  return {
    set(source: NoticeSource, text: string, level: NoticeLevel = 'info'): void {
      const previous = notices.get(source);
      if (text === (previous?.text ?? '') && (!text || level === previous?.level)) return;
      if (text) notices.set(source, { text, level });
      else notices.delete(source);
      render();
    },
    reset(): void { notices.clear(); },
    refresh,
    toggle(): void {
      const panel = root.querySelector<HTMLElement>('[data-notice-panel]');
      if (!panel) return;
      const scroll = captureMessageScroll(root);
      panel.dataset.expanded = String(panel.dataset.expanded !== 'true');
      refresh();
      restoreMessageScroll(root, scroll);
    },
  };
}

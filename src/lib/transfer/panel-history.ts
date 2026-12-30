const PANEL_STATE = '__rsTransferPanel';

type PanelEntry = { id: string; url: string; panel: boolean };
type NavigationTraversal = Event & {
  navigationType?: string;
  destination?: { key: string; url: string; sameDocument: boolean };
  signal?: AbortSignal;
};
type NavigationHistory = { currentEntry?: { key: string } };
let pendingReturn: { cancel: () => void } | null = null;

// Astro owns the page index. A panel adds one same-URL entry with that same
// index, and consumes only traversals between its own two marked entries.
export function createPanelHistory(signal: AbortSignal, dismiss: (panelTraversal: boolean) => void) {
  const navigation = (window as Window & { navigation?: NavigationHistory }).navigation;
  let previous = readEntry(history.state);
  let pair: { id: string; url: string; baseKey?: string; panelKey?: string } | null = null;
  let open = false;
  let returning = false;
  let backStarted = false;

  function readEntry(state: unknown): PanelEntry | null {
    const entry = (state as Record<string, unknown> | null)?.[PANEL_STATE] as Partial<PanelEntry> | undefined;
    return entry && typeof entry.id === 'string' && typeof entry.url === 'string' && typeof entry.panel === 'boolean'
      ? entry as PanelEntry : null;
  }
  function pushPanel(): void {
    const url = location.href;
    const baseKey = navigation?.currentEntry?.key;
    const id = crypto.randomUUID();
    history.replaceState({ ...history.state, [PANEL_STATE]: { id, url, panel: false } }, '');
    history.pushState({ ...history.state, [PANEL_STATE]: { id, url, panel: true } }, '');
    pair = { id, url, baseKey, panelKey: navigation?.currentEntry?.key };
    previous = readEntry(history.state);
  }
  function replaceUrl(url: URL): void {
    const entry = readEntry(history.state);
    if (pair && entry?.id === pair.id && location.href === pair.url) {
      // The other half of this pair can only be updated when visited.
      pair.url = url.href;
      if (backStarted) return;
    }
    history.replaceState(history.state, '', url);
  }
  function show(): void {
    if (signal.aborted) return;
    open = true;
    if (pendingReturn && !returning) return;
    if (returning) {
      // A synchronous replacement can reuse the entry before back is issued.
      if (!backStarted) returning = false;
      return;
    }
    const current = readEntry(history.state);
    if (pair && current?.id === pair.id && current.panel && location.href === pair.url) return;
    pushPanel();
  }
  function close(): void {
    open = false;
    if (signal.aborted || returning) return;
    const current = readEntry(history.state);
    if (!pair || current?.id !== pair.id || !current.panel || location.href !== pair.url) return;
    returning = true;
    // UI dismissal and attachment input.click remain in the trusted click stack.
    queueMicrotask(() => {
      if (signal.aborted || !returning || open || backStarted) return;
      backStarted = true;
      const ownedPair = pair!;
      // The browser can finish an issued Back after this mount is disposed.
      // Drain that one traversal without retaining a UI callback. A new mount
      // waits for the drain before assigning its own panel entry.
      const drain = (beforeEvent: Event) => {
        const nativeEvent = (beforeEvent as CustomEvent<PopStateEvent>).detail;
        if (!nativeEvent.isTrusted) return;
        const entry = readEntry(nativeEvent.state);
        if (entry?.id === ownedPair.id && !entry.panel && location.href === ownedPair.url) beforeEvent.preventDefault();
        pendingReturn?.cancel();
      };
      const cancel = () => {
        document.removeEventListener('rs:before-popstate', drain);
        if (pendingReturn?.cancel !== cancel) return;
        pendingReturn = null;
        returning = false;
        backStarted = false;
        document.dispatchEvent(new Event('rs:panel-history-ready'));
      };
      pendingReturn = { cancel };
      document.addEventListener('rs:before-popstate', drain);
      history.back();
    });
  }
  function isTraversal(event: NavigationTraversal): boolean {
    const destination = event.destination;
    if (!pair || event.navigationType !== 'traverse' || !destination?.sameDocument) return false;
    // A retired panel may still have the original invitation URL until its first traversal.
    if (destination.url !== pair.url && !(previous?.id === pair.id && destination.url === previous.url)) return false;
    const currentKey = navigation?.currentEntry?.key;
    const owned = Boolean(pair.baseKey && pair.panelKey && (
      currentKey === pair.panelKey && destination.key === pair.baseKey
      || currentKey === pair.baseKey && destination.key === pair.panelKey
    ));
    const pending = pendingReturn;
    if (owned && returning) event.signal?.addEventListener('abort', () => pending?.cancel(), { once: true });
    return owned;
  }
  document.addEventListener('rs:before-popstate', beforeEvent => {
    const event = (beforeEvent as CustomEvent<PopStateEvent>).detail;
    if (!event.isTrusted) return;
    const current = readEntry(event.state);
    if (beforeEvent.defaultPrevented) {
      previous = current;
      if (open) pushPanel();
      return;
    }
    const pairUrl = pair && current?.id === pair.id ? pair.url : current?.url;
    const panelTraversal = current && previous && current.id === previous.id && current.panel !== previous.panel
      && current.url === previous.url && (location.href === current.url || location.href === pairUrl);
    previous = current;
    const wasReturning = returning;
    returning = false;
    backStarted = false;
    if (!panelTraversal) {
      open = false;
      dismiss(false);
      return;
    }
    beforeEvent.preventDefault();
    if (pairUrl && location.href !== pairUrl) history.replaceState(history.state, '', pairUrl);
    if (wasReturning && open && !current.panel) pushPanel();
    else {
      open = false;
      dismiss(true);
    }
  }, { signal });
  document.addEventListener('rs:panel-history-ready', () => {
    queueMicrotask(() => { if (open && !signal.aborted) show(); });
  }, { signal });
  signal.addEventListener('abort', () => {
    open = false;
    returning = false;
    // An issued traversal owns the marked pair until its native event drains.
    // Replacing its source state here would cancel that traversal in Chrome.
    if (backStarted && pendingReturn) { pair = null; return; }
    const current = readEntry(history.state);
    if (!pair || current?.id !== pair.id || location.href !== pair.url) return;
    const state = { ...history.state };
    delete state[PANEL_STATE];
    history.replaceState(state, '');
    pair = null;
  }, { once: true });
  return { show, close, isTraversal, replaceUrl };
}

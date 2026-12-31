import { buildTree, planMove } from './content-tree-model.js';
import { readCmsUser as storedUser, readGitHubToken as tokenOf } from './github-auth.js';
import { readGitHub, readLocal, prepareChanges, commitGitHub, saveLocal, matchesSnapshot } from './content-tree-storage.js';

const REQUEST_TIMEOUT_MS = 15000;
const POSTS_COLLECTION_HEADING = '展示分析（博客长文）';

const elements = {
  panel: document.querySelector('#rs-admin-tree'),
  ncRoot: document.querySelector('#nc-root'),
  navLinks: [...document.querySelectorAll('[data-nav-route]')],
  mobileOpen: document.querySelector('#tree-mobile-open'),
  mobileClose: document.querySelector('#tree-mobile-close'),
  list: document.querySelector('#tree-list'),
  empty: document.querySelector('#tree-empty'),
  emptyText: document.querySelector('#tree-empty-text'),
  connect: document.querySelector('#tree-connect'),
  state: document.querySelector('#tree-state'),
  search: document.querySelector('#tree-search-input'),
  filters: [...document.querySelectorAll('[data-filter]')],
  refresh: document.querySelector('#tree-refresh'),
  confirm: document.querySelector('#tree-confirm'),
  confirmText: document.querySelector('#tree-confirm-text'),
  confirmButton: document.querySelector('#tree-confirm-button'),
  toast: document.querySelector('#tree-toast'),
  guide: document.querySelector('#rs-posts-guide'),
  guideTotal: document.querySelector('#posts-guide-total'),
  guidePublished: document.querySelector('#posts-guide-published'),
  guideDrafts: document.querySelector('#posts-guide-drafts'),
  guideNote: document.querySelector('#posts-guide-note'),
  guideOpenTree: document.querySelector('#posts-guide-open-tree'),
  guideNew: document.querySelector('#posts-guide-new'),
  guideNative: document.querySelector('#posts-guide-native'),
  nativeBar: document.querySelector('#rs-posts-native-bar'),
  guideReturn: document.querySelector('#posts-guide-return'),
  inspectorEmpty: document.querySelector('#tree-inspector-empty'),
  inspectorContent: document.querySelector('#tree-inspector-content'),
  inspectorType: document.querySelector('#inspector-type'),
  inspectorTitle: document.querySelector('#inspector-title'),
  inspectorPath: document.querySelector('#inspector-path'),
  inspectorParent: document.querySelector('#inspector-parent'),
  inspectorOrder: document.querySelector('#inspector-order'),
  inspectorDescendants: document.querySelector('#inspector-descendants'),
  inspectorEdit: document.querySelector('#inspector-edit'),
};

const state = {
  entries: [],
  tree: null,
  treeStatus: 'idle',
  treeError: '',
  session: null,
  head: null,
  task: null,
  unconfirmed: null,
  collapsedIds: new Set(),
  localRoot: null,
  openIds: new Set(),
  selectedId: null,
  activeFilter: 'all',
  draggedId: null,
  pendingMove: null,
  showNativeList: false,
  mobileTreeOpener: null,
  lastHash: '',
  toolbarWakeTimer: 0,
  guideSyncTimer: 0,
  toastTimer: 0,
};

function setStateMessage(message, tone = '') {
  if (!elements.state) return;
  elements.state.className = `tree-state${tone ? ` is-${tone}` : ''}`;
  elements.state.lastElementChild.textContent = message;
}

function showToast(message, tone = 'ok') {
  if (!elements.toast) return;
  window.clearTimeout(state.toastTimer);
  elements.toast.textContent = message;
  elements.toast.dataset.tone = tone;
  elements.toast.hidden = false;
  state.toastTimer = window.setTimeout(() => { elements.toast.hidden = true; }, tone === 'error' ? 7000 : 4200);
}

function setEmpty(message, connect = false) {
  if (!elements.empty || !elements.list) return;
  elements.list.replaceChildren();
  elements.emptyText.textContent = message;
  elements.connect.hidden = !connect;
  elements.empty.hidden = false;
}

function setMobileTreeOpen(open, { opener = null, focusDrawer = false, restoreFocus = false } = {}) {
  if (!elements.panel || !elements.mobileOpen) return;
  if (open && opener) state.mobileTreeOpener = opener;
  elements.panel.classList.toggle('is-open', open);
  elements.mobileOpen.setAttribute('aria-expanded', String(open));
  elements.guideOpenTree?.setAttribute('aria-expanded', String(open));
  if (open && focusDrawer) {
    elements.mobileClose?.focus();
  } else if (!open) {
    const target = restoreFocus ? state.mobileTreeOpener : null;
    state.mobileTreeOpener = null;
    if (target?.isConnected && target.getClientRects().length > 0) target.focus();
  }
}

const { readWorkbenchRoute, syncWorkbench, postEditorHash } = window.RSAdminNavigation;

function isPostsRootRoute(route = readWorkbenchRoute()) {
  return route.item?.id === 'posts' && !route.entryId && !route.isNew;
}

function hasConnectedSession(session = readSession()) {
  return (session.mode === 'github' && Boolean(session.token))
    || (session.mode === 'local' && Boolean(state.localRoot));
}

function isSveltiaPostsListMounted() {
  const pageRoot = document.querySelector('#nc-root > .sui.app-shell > .outer > .main > .page-root');
  if (!pageRoot || pageRoot.querySelector('.content-editor')) return false;
  const pageContainer = pageRoot.querySelector('#page-container');
  if (!pageContainer || pageContainer.getAttribute('aria-label') !== 'Content Library') return false;
  const heading = pageContainer.querySelector('[role="toolbar"] h2')?.textContent?.trim();
  return heading === POSTS_COLLECTION_HEADING;
}

function syncSveltiaChromeOffsets() {
  const main = document.querySelector('#nc-root > .sui.app-shell > .outer > .main');
  if (!main) return;
  const toolbar = main.querySelector(':scope > .toolbar-wrapper');
  const bottomNav = main.querySelector(':scope > .bottom-navigation');
  const topHeight = toolbar ? Math.round(toolbar.getBoundingClientRect().height) : 0;
  const bottomHeight = bottomNav ? Math.round(bottomNav.getBoundingClientRect().height) : 0;
  document.documentElement.style.setProperty('--rs-sveltia-top', `${topHeight}px`);
  document.documentElement.style.setProperty('--rs-sveltia-bottom', `${bottomHeight}px`);
}

function renderPostsGuideStats() {
  if (!elements.guideTotal || !elements.guidePublished || !elements.guideDrafts || !elements.guideNote) return;
  if (state.treeStatus === 'ready') {
    const total = state.entries.length;
    const drafts = state.entries.filter((entry) => entry.draft).length;
    const published = total - drafts;
    elements.guideTotal.textContent = String(total);
    elements.guidePublished.textContent = String(published);
    elements.guideDrafts.textContent = String(drafts);
    if (state.tree?.errors.length) {
      elements.guideNote.dataset.tone = 'error';
      elements.guideNote.textContent = `内容树存在 ${state.tree.errors.length} 项层级或标识问题，请先在内容树中检查修复。`;
      elements.guideNote.hidden = false;
    } else if (total === 0) {
      delete elements.guideNote.dataset.tone;
      elements.guideNote.textContent = '当前内容库还没有博客文章，可直接新建第一篇长文。';
      elements.guideNote.hidden = false;
    } else {
      delete elements.guideNote.dataset.tone;
      elements.guideNote.textContent = '';
      elements.guideNote.hidden = true;
    }
    return;
  }
  elements.guideTotal.textContent = '—';
  elements.guidePublished.textContent = '—';
  elements.guideDrafts.textContent = '—';
  elements.guideNote.hidden = false;
  if (state.treeStatus === 'error') {
    elements.guideNote.dataset.tone = 'error';
    elements.guideNote.textContent = `${state.treeError ? `${state.treeError} ` : ''}暂无法统计博客数量，可在内容树点击“同步”重试，或临时查看原生列表。`;
  } else {
    delete elements.guideNote.dataset.tone;
    elements.guideNote.textContent = '正在同步博客内容树，加载完成后显示准确统计。';
  }
}

function syncPostsGuide(route) {
  if (!elements.guide || !elements.nativeBar) return false;
  if (!route) {
    if (window.location.hash !== state.lastHash) {
      route = syncWorkbench();
      state.lastHash = window.location.hash;
      if (route.item?.id !== 'posts' || route.entryId || route.isNew) setMobileTreeOpen(false);
    } else {
      route = readWorkbenchRoute();
    }
  }
  const routeOk = isPostsRootRoute(route);
  const sessionOk = routeOk && hasConnectedSession();
  const sveltiaReady = sessionOk && isSveltiaPostsListMounted();
  if (sveltiaReady) syncSveltiaChromeOffsets();
  const guideActive = sveltiaReady && !state.showNativeList;
  const nativeActive = sveltiaReady && state.showNativeList;
  document.body.classList.toggle('rs-posts-guide-active', guideActive);
  document.body.classList.toggle('rs-posts-native-list', nativeActive);
  elements.guide.hidden = !guideActive;
  elements.nativeBar.hidden = !nativeActive;
  if (guideActive) renderPostsGuideStats();
  return sveltiaReady;
}

function schedulePostsViewSync() {
  window.clearTimeout(state.guideSyncTimer);
  let attempts = 0;
  const tick = () => {
    const route = readWorkbenchRoute();
    const ready = syncPostsGuide(route);
    if (!isPostsRootRoute(route) || !hasConnectedSession()) return;
    if (ready && attempts >= 6) return;
    if (attempts >= 50) return;
    attempts += 1;
    state.guideSyncTimer = window.setTimeout(tick, 60);
  };
  tick();
}

function navigateAdmin(event) {
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  const link = event.currentTarget;
  const target = new URL(link.href, window.location.href);
  if (target.origin !== window.location.origin || target.pathname !== window.location.pathname) return;
  event.preventDefault();
  link.closest('details')?.removeAttribute('open');
  if (window.location.hash !== target.hash) window.location.hash = target.hash;
  else syncSveltiaLayout();
}

function wakeGlobalToolbar() {
  if (!document.body.classList.contains('rs-unified-content')) return;
  const wrapper = document.querySelector('#nc-root > .sui.app-shell > .outer > .main > .toolbar-wrapper');
  if (wrapper?.hasAttribute('inert')) wrapper.removeAttribute('inert');
}

function scheduleGlobalToolbarWake() {
  window.clearTimeout(state.toolbarWakeTimer);
  let attempts = 0;
  const check = () => {
    if (!document.body.classList.contains('rs-unified-content')) return;
    wakeGlobalToolbar();
    const wrapper = document.querySelector('#nc-root > .sui.app-shell > .outer > .main > .toolbar-wrapper');
    if (wrapper && !wrapper.hasAttribute('inert') && attempts > 8) return;
    if (attempts >= 60) return;
    attempts += 1;
    state.toolbarWakeTimer = window.setTimeout(check, 250);
  };
  check();
}

function syncCurrentSelection({ scroll = false, route = readWorkbenchRoute() } = {}) {
  const id = route.item?.id === 'posts' ? route.entryId ?? null : null;
  state.selectedId = id;
  if (!state.tree) return;

  const node = id ? state.tree.byId.get(id) : null;
  let parentId = node?.parentId || null;
  const visited = new Set();
  while (parentId && !visited.has(parentId)) {
    visited.add(parentId);
    state.openIds.add(parentId);
    state.collapsedIds.delete(parentId);
    parentId = state.tree.byId.get(parentId)?.parentId || null;
  }
  document.querySelectorAll('[data-tree-row]').forEach((row) => {
    if (state.openIds.has(row.dataset.id)) {
      row.dataset.open = 'true';
      row.querySelector('[data-tree-toggle]')?.setAttribute('aria-expanded', 'true');
    }
    row.classList.toggle('is-selected', row.dataset.id === id);
  });
  if (node) selectNode(node.id);
  syncVisibility();
  if (scroll && node) {
    document.querySelector(`[data-tree-row][data-id="${CSS.escape(node.id)}"]`)?.scrollIntoView({ block: 'nearest' });
  }
}

function syncSveltiaLayout() {
  state.lastHash = window.location.hash;
  const route = syncWorkbench();
  if (route.item?.id !== 'posts' || route.entryId || route.isNew) setMobileTreeOpen(false);
  scheduleGlobalToolbarWake();
  syncCurrentSelection({ scroll: true, route });
  syncPostsGuide(route);
  schedulePostsViewSync();
}

function clearEmpty() {
  if (!elements.empty) return;
  elements.empty.hidden = true;
  elements.connect.hidden = false;
}

function selectNode(id) {
  state.selectedId = id;
  const node = state.tree?.byId.get(id);
  if (!node) return;
  document.querySelectorAll('[data-tree-row]').forEach((row) => row.classList.toggle('is-selected', row.dataset.id === id));
  if (!elements.inspectorEmpty || !elements.inspectorContent) return;
  const hasChildren = (state.tree.children.get(id) || []).length > 0;
  elements.inspectorEmpty.hidden = true;
  elements.inspectorContent.hidden = false;
  elements.inspectorType.textContent = hasChildren ? 'FOLDER / DOCUMENT' : 'ARTICLE';
  elements.inspectorTitle.textContent = node.title;
  elements.inspectorPath.textContent = node.path;
  elements.inspectorParent.textContent = node.parentId ? state.tree.byId.get(node.parentId)?.title || node.parentId : '顶层';
  elements.inspectorOrder.textContent = String(node.order);
  elements.inspectorDescendants.textContent = String(state.tree.descendants(node.id).length);
  elements.inspectorEdit.href = postEditorHash(node.id);
}

function ancestorsOf(row, rowById) {
  const result = [];
  let parentId = row.dataset.parent || '';
  while (parentId) {
    const parent = rowById.get(parentId);
    if (!parent) break;
    result.push(parent);
    parentId = parent.dataset.parent || '';
  }
  return result;
}

function syncVisibility() {
  if (!state.tree) return;
  const rows = [...document.querySelectorAll('[data-tree-row]')];
  const rowById = new Map(rows.map((row) => [row.dataset.id || '', row]));
  const term = elements.search.value.trim().toLocaleLowerCase();
  const wanted = new Set();
  const matches = (row) => {
    const filterPass = state.activeFilter === 'all' || row.dataset.draft === (state.activeFilter === 'draft' ? 'true' : 'false');
    return filterPass && (!term || (row.dataset.search || '').includes(term));
  };

  for (const row of rows) {
    if (!matches(row)) continue;
    wanted.add(row.dataset.id || '');
    for (const parent of ancestorsOf(row, rowById)) wanted.add(parent.dataset.id || '');
  }
  if (term) {
    for (const row of rows) {
      if (!matches(row)) continue;
      for (const parent of ancestorsOf(row, rowById)) {
        parent.dataset.open = 'true';
        parent.querySelector('[data-tree-toggle]')?.setAttribute('aria-expanded', 'true');
      }
    }
  }
  for (const row of rows) {
    const visibleByFilter = wanted.has(row.dataset.id || '');
    const visibleByTree = ancestorsOf(row, rowById).every((parent) => parent.dataset.open !== 'false');
    row.hidden = !visibleByFilter || !visibleByTree;
  }
  const count = rows.filter(matches).length;
  if (state.task) return;
  if (state.tree.errors.length) return setStateMessage('请先修正文章层级或重复标识', 'error');
  setStateMessage(term || state.activeFilter !== 'all' ? `显示 ${count} 个节点 · 筛选结果` : `${state.entries.length} 个节点 · 拖动调整层级`, 'ready');
}

function rowElement(entry, depth) {
  const hasChildren = (state.tree.children.get(entry.id) || []).length > 0;
  const row = document.createElement('li');
  row.className = `tree-row${entry.id === state.selectedId ? ' is-selected' : ''}`;
  row.draggable = true;
  row.dataset.treeRow = '';
  row.dataset.id = entry.id;
  row.dataset.parent = entry.parentId || '';
  row.dataset.order = String(entry.order);
  row.dataset.date = String(entry.date || 0);
  row.dataset.draft = entry.draft ? 'true' : 'false';
  row.dataset.path = entry.path;
  row.dataset.search = `${entry.title} ${entry.id} ${entry.category || ''} ${(entry.tags || []).join(' ')}`.toLocaleLowerCase();
  row.dataset.open = String(state.openIds.has(entry.id));
  row.style.setProperty('--depth', depth);

  const toggle = document.createElement('button');
  toggle.className = 'tree-toggle';
  toggle.type = 'button';
  toggle.dataset.treeToggle = '';
  toggle.disabled = !hasChildren;
  toggle.textContent = hasChildren ? '⌄' : '';
  toggle.setAttribute('aria-label', hasChildren ? `展开或收起 ${entry.title}` : '没有子文档');
  toggle.setAttribute('aria-expanded', hasChildren ? row.dataset.open : 'false');
  toggle.addEventListener('click', () => {
    if (!hasChildren) return;
    const open = row.dataset.open !== 'true';
    row.dataset.open = String(open);
    if (open) {
      state.openIds.add(entry.id);
      state.collapsedIds.delete(entry.id);
    } else {
      state.openIds.delete(entry.id);
      state.collapsedIds.add(entry.id);
    }
    toggle.setAttribute('aria-expanded', String(open));
    syncVisibility();
  });

  const grip = document.createElement('button');
  grip.className = 'tree-grip';
  grip.type = 'button';
  grip.draggable = true;
  grip.textContent = '⠿';
  grip.title = '拖动以移动或排序';
  grip.setAttribute('aria-label', `拖动 ${entry.title}`);

  const link = document.createElement('a');
  link.className = 'tree-entry';
  link.href = postEditorHash(entry.id);
  // 等路由确认后再由 syncCurrentSelection 选中，取消离开时仍指向当前草稿。
  const icon = document.createElement('span');
  icon.className = `tree-icon${hasChildren ? ' is-folder' : ''}`;
  icon.textContent = hasChildren ? '▰' : '·';
  icon.setAttribute('aria-hidden', 'true');
  const copy = document.createElement('span');
  copy.className = 'tree-entry-copy';
  const title = document.createElement('span');
  title.className = 'tree-title';
  title.textContent = entry.title;
  const meta = document.createElement('span');
  meta.className = 'tree-meta';
  meta.textContent = hasChildren ? `${state.tree.descendants(entry.id).length} 个后代` : '文章';
  if (entry.draft) {
    const draft = document.createElement('em');
    draft.textContent = '草稿';
    meta.append(' ', draft);
  }
  copy.append(title, meta);
  link.append(icon, copy);
  if (hasChildren) {
    const count = document.createElement('span');
    count.className = 'tree-count';
    count.textContent = String((state.tree.children.get(entry.id) || []).length);
    link.append(count);
  }

  row.append(toggle, grip, link);
  row.addEventListener('click', (event) => {
    if (event.target.closest('a,button')) return;
    selectNode(entry.id);
  });
  row.addEventListener('dragstart', (event) => {
    if (state.task || state.pendingMove || checkSession()) return event.preventDefault();
    state.draggedId = entry.id;
    row.classList.add('is-dragging');
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('text/plain', entry.id);
  });
  row.addEventListener('dragend', () => {
    state.draggedId = null;
    document.querySelectorAll('[data-tree-row]').forEach((item) => item.classList.remove('is-dragging', 'is-drop-inside', 'is-drop-before', 'is-drop-after', 'is-drop-invalid'));
  });
  row.addEventListener('dragover', (event) => {
    if (!state.draggedId || state.draggedId === entry.id) return;
    event.preventDefault();
    const rect = row.getBoundingClientRect();
    const ratio = (event.clientY - rect.top) / Math.max(rect.height, 1);
    const position = ratio < 0.3 ? 'before' : ratio > 0.7 ? 'after' : 'inside';
    const move = planMove(state.entries, state.draggedId, entry.id, position);
    document.querySelectorAll('[data-tree-row]').forEach((item) => item.classList.remove('is-drop-inside', 'is-drop-before', 'is-drop-after', 'is-drop-invalid'));
    row.classList.add(move.error ? 'is-drop-invalid' : `is-drop-${position}`);
    event.dataTransfer.dropEffect = move.error ? 'none' : 'move';
  });
  row.addEventListener('drop', (event) => {
    event.preventDefault();
    if (!state.draggedId || state.draggedId === entry.id) return;
    const rect = row.getBoundingClientRect();
    const ratio = (event.clientY - rect.top) / Math.max(rect.height, 1);
    const position = ratio < 0.3 ? 'before' : ratio > 0.7 ? 'after' : 'inside';
    const move = planMove(state.entries, state.draggedId, entry.id, position);
    state.draggedId = null;
    document.querySelectorAll('[data-tree-row]').forEach((item) => item.classList.remove('is-dragging', 'is-drop-inside', 'is-drop-before', 'is-drop-after', 'is-drop-invalid'));
    if (move.error) showToast(move.error, 'error');
    else openMoveConfirm(move);
  });
  return row;
}

function renderTree() {
  state.tree = buildTree(state.entries);
  state.treeStatus = 'ready';
  state.treeError = '';
  clearEmpty();
  elements.list.replaceChildren();
  if (!state.tree.roots.length) {
    setEmpty('没有可展示的博客节点。', false);
    setStateMessage('0 个节点', 'ready');
    syncPostsGuide();
    return;
  }
  for (const entry of state.tree.roots) {
    if (!state.collapsedIds.has(entry.id)) state.openIds.add(entry.id);
  }
  const appendBranch = (parentId, depth) => {
    for (const entry of state.tree.children.get(parentId) || []) {
      elements.list.append(rowElement(entry, depth));
      appendBranch(entry.id, depth + 1);
    }
  };
  appendBranch(null, 0);
  if (state.tree.errors.length) showToast(`层级有 ${state.tree.errors.length} 项需要检查，请先修正父级关系。`, 'error');
  syncCurrentSelection({ scroll: true });
  syncPostsGuide();
}

function readSession() {
  const user = storedUser();
  const mode = user?.backendName;
  return { mode, id: user?.id, login: user?.login, token: mode === 'github' ? tokenOf() : null };
}

function sameSession(a, b) {
  return a?.mode === b.mode && a?.id === b.id && a?.login === b.login && a?.token === b.token;
}

function begin(kind) {
  state.task?.controller.abort();
  const controller = new AbortController();
  const task = {
    kind, controller, signal: controller.signal, token: state.session.token, done: [],
    check() {
      controller.signal.throwIfAborted();
      if (!current(task)) throw new Error('登录状态已变化');
    },
  };
  state.task = task;
  elements.refresh.disabled = kind === 'save';
  elements.confirmButton.disabled = kind === 'save';
  elements.toast.hidden = true;
  state.draggedId = null;
  state.pendingMove = null;
  if (elements.confirm.open) elements.confirm.close('cancel');
  return task;
}

function current(task) {
  return state.task === task && sameSession(state.session, readSession());
}

// Bound the whole operation, including JSON decoding, directory iteration and non-abortable I/O.
async function timed(task, work) {
  const timeout = window.setTimeout(() => task.controller.abort(new Error('操作超时')), REQUEST_TIMEOUT_MS);
  const stopped = new Promise((_, reject) => {
    task.signal.addEventListener('abort', () => reject(task.signal.reason), { once: true });
  });
  try {
    return await Promise.race([work(), stopped]);
  } finally {
    window.clearTimeout(timeout);
    task.controller.abort();
  }
}

function finish(task) {
  if (state.task !== task) return;
  state.task = null;
  elements.refresh.disabled = false;
  elements.confirmButton.disabled = false;
  checkSession();
}

function clearTree(message, connect = false) {
  state.entries = [];
  state.tree = null;
  state.head = null;
  setEmpty(message, connect);
}

function openMoveConfirm(move) {
  if (!state.tree || state.task || state.pendingMove || checkSession()) return;
  const text = move.summary + '。将更新 ' + move.updates.length + ' 篇文章（含同级排序）。' +
    (state.localRoot ? '本地逐篇写入，中断时可能只保存一部分。' : '');
  elements.confirmText.textContent = text;
  if (elements.confirm.showModal) {
    state.pendingMove = move;
    elements.confirm.returnValue = '';
    elements.confirm.showModal();
  } else if (window.confirm(text)) void persistMove(move);
}

function localProgress(task, changes) {
  const remaining = changes.map(change => change.id).filter(id => !task.done.includes(id) && id !== task.closing);
  return '已写入：' + (task.done.join('、') || '无') + '。' +
    (task.closing ? '结果不明：' + task.closing + '。' : '') + '未写入：' + (remaining.join('、') || '无') + '。';
}

async function persistMove(move) {
  if (state.task || !state.tree || checkSession()) return;
  const task = begin('save');
  const local = state.localRoot;
  let changes;
  setStateMessage('正在核对版本并保存…');
  try {
    changes = prepareChanges(move);
    const head = await timed(task, () => local
      ? saveLocal(task, local, state.entries, changes)
      : commitGitHub(task, state.head, changes));
    if (!current(task)) return;
    state.head = head;
    const changed = new Map(changes.map(entry => [entry.path, entry]));
    state.entries = state.entries.map(entry => changed.get(entry.path) || entry);
    finish(task);
    renderTree();
    showToast((local ? '已保存：' : '已提交 ' + head.slice(0, 7) + '：') + move.summary);
  } catch (error) {
    if (!current(task)) return;
    let status = error.message.includes('冲突') ? '版本冲突' : '保存失败';
    let detail = error.message;
    if (task.sent) {
      status = '提交结果不明';
      detail = '回执缺失，请勿重复提交';
      const expected = new Map(state.entries.map(entry => [entry.path, entry.source]));
      for (const entry of changes) expected.set(entry.path, entry.source);
      state.unconfirmed = { head: state.head, expected };
    } else if (local && changes) {
      if (task.closing) status = '本地写入结果不明';
      else if (task.done.length) status = '本地写入中断';
      detail = localProgress(task, changes) + detail;
    }
    clearTree(detail + '。请同步重读全部文章，核对后再移动。', !!local);
    state.treeStatus = 'error';
    state.treeError = status + '。';
    setStateMessage(status + ' · 请同步', 'error');
    showToast(status + '。' + detail, 'error');
    syncPostsGuide();
  } finally {
    finish(task);
  }
}

function verifyReceipt(entries, head) {
  const last = state.unconfirmed;
  if (!last) return;
  state.unconfirmed = null;
  if (matchesSnapshot(entries, last.expected)) {
    showToast('已同步核实，移动已生效。');
  } else if (head === last.head) {
    showToast('已同步，当前版本未见本次移动。请核对后重新确认。');
  } else {
    showToast('仓库版本已变化，未能确认上次移动。请核对最新内容。', 'error');
  }
}

async function load({ pick = false } = {}) {
  const session = readSession();
  if (!sameSession(state.session, session)) {
    state.localRoot = null;
    state.unconfirmed = null;
    state.openIds.clear();
    state.collapsedIds.clear();
    state.showNativeList = false;
  } else if (state.task?.kind === 'save') return;
  state.session = session;
  const task = begin('read');
  const local = session.mode === 'local';
  try {
    if (local && !state.localRoot && !pick) {
      state.treeStatus = 'idle';
      state.treeError = '';
      clearTree('请点击下方按钮选择项目根目录。', true);
      setStateMessage('等待连接本地仓库');
      syncPostsGuide();
      return;
    }
    if (!local && !session.token) {
      state.treeStatus = 'idle';
      state.treeError = '';
      clearTree('请先在 Sveltia 内容库完成 GitHub 登录。');
      setStateMessage('未连接 GitHub 内容仓库', 'error');
      syncPostsGuide();
      return;
    }
    state.treeStatus = 'loading';
    state.treeError = '';
    clearTree('正在读取全部文章…');
    setStateMessage(local ? '正在读取本地文章…' : '正在读取 GitHub 内容仓库…');
    syncPostsGuide();
    if (pick && local) {
      if (!window.showDirectoryPicker) throw new Error('请使用支持本地目录的浏览器');
      const directory = await window.showDirectoryPicker({ mode: 'readwrite' });
      if (!current(task)) return;
      state.localRoot = directory;
      schedulePostsViewSync();
    }
    const { entries, head } = await timed(task, () => local ? readLocal(task, state.localRoot) : readGitHub(task));
    if (!current(task)) return;
    state.entries = entries;
    state.head = head;
    finish(task);
    renderTree();
    schedulePostsViewSync();
    verifyReceipt(entries, head);
    if (pick) showToast('本地仓库已连接，移动会直接写入工作区。');
  } catch (error) {
    if (!current(task)) return;
    const timeout = error.message === '操作超时';
    const message = error.name === 'AbortError' ? '已取消选择。' : error.message;
    state.treeStatus = 'error';
    state.treeError = timeout ? '读取超时。' : `${message}`;
    clearTree(message + ' 请点击“同步”重新读取。', local);
    setStateMessage((timeout ? '读取超时' : '读取失败') + (state.unconfirmed ? ' · 上次提交待核实' : ''), 'error');
    syncPostsGuide();
  } finally {
    finish(task);
  }
}

function checkSession() {
  if (state.session && !sameSession(state.session, readSession())) {
    void load();
    return true;
  }
  syncPostsGuide();
  return false;
}

function scheduleContentTreeLoad() {
  const start = () => { if (!state.session) void load(); };
  if (typeof window.requestIdleCallback === 'function') window.requestIdleCallback(start, { timeout: 1200 });
  else window.setTimeout(start, 250);
}

elements.connect?.addEventListener('click', () => load({ pick: true }));
elements.refresh?.addEventListener('click', () => load());
elements.navLinks.forEach((link) => link.addEventListener('click', navigateAdmin));
elements.mobileOpen?.addEventListener('click', () => setMobileTreeOpen(true, { opener: elements.mobileOpen, focusDrawer: true }));
elements.guideOpenTree?.addEventListener('click', () => setMobileTreeOpen(true, { opener: elements.guideOpenTree, focusDrawer: true }));
elements.mobileClose?.addEventListener('click', () => setMobileTreeOpen(false, { restoreFocus: true }));
elements.guideNative?.addEventListener('click', () => {
  state.showNativeList = true;
  syncPostsGuide();
  elements.guideReturn?.focus();
});
elements.guideReturn?.addEventListener('click', () => {
  state.showNativeList = false;
  syncPostsGuide();
  elements.guideNative?.focus();
});
elements.guideNew?.addEventListener('click', (event) => {
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  if (!isPostsRootRoute() || document.activeViewTransition) {
    event.preventDefault();
    window.dispatchEvent(new Event('rs-collection-changing'));
  }
});
elements.ncRoot?.addEventListener('click', () => {
  schedulePostsViewSync();
});
elements.ncRoot?.addEventListener('input', () => {
  schedulePostsViewSync();
});
elements.ncRoot?.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' || event.key === ' ') schedulePostsViewSync();
});
window.addEventListener('resize', () => {
  schedulePostsViewSync();
});
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && elements.panel?.classList.contains('is-open')) setMobileTreeOpen(false, { restoreFocus: true });
});
window.addEventListener('rs-collection-changing', () => showToast('栏目正在切换，请在目标列表出现后再点新建。'));
window.addEventListener('hashchange', syncSveltiaLayout);
window.addEventListener('popstate', syncSveltiaLayout);
elements.search?.addEventListener('input', syncVisibility);
elements.filters.forEach((filter) => {
  filter.addEventListener('click', () => {
    state.activeFilter = filter.dataset.filter || 'all';
    elements.filters.forEach((item) => item.classList.toggle('is-active', item === filter));
    syncVisibility();
  });
});
document.addEventListener('keydown', (event) => {
  if (event.key !== '/' || event.metaKey || event.ctrlKey || event.altKey) return;
  const target = event.target;
  if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target?.isContentEditable) return;
  event.preventDefault();
  elements.search?.focus();
});
elements.confirm?.addEventListener('cancel', () => { state.pendingMove = null; });
elements.confirm?.addEventListener('close', () => {
  if (elements.confirm.open) return;
  const move = state.pendingMove;
  state.pendingMove = null;
  if (elements.confirm.returnValue === 'confirm' && move) void persistMove(move);
});

syncSveltiaLayout();
scheduleContentTreeLoad();

window.addEventListener('storage', (event) => {
  if (event.key === 'sveltia-cms.user' || event.key === null) void load();
});
// Same-tab Sveltia login/logout has no storage event.
let sessionTimer;
function watchSession() {
  window.clearInterval(sessionTimer);
  if (document.hidden) return;
  checkSession();
  sessionTimer = window.setInterval(checkSession, 1000);
}
document.addEventListener('visibilitychange', watchSession);
window.addEventListener('pagehide', () => {
  window.clearInterval(sessionTimer);
  window.clearTimeout(state.toolbarWakeTimer);
  window.clearTimeout(state.guideSyncTimer);
  window.clearTimeout(state.toastTimer);
  state.task?.controller.abort();
  state.task = null;
});
window.addEventListener('pageshow', event => {
  if (event.persisted) void load();
  syncSveltiaLayout();
  watchSession();
});
watchSession();

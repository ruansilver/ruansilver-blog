import { buildTree, parsePostSource, planMove, updateFrontmatter } from './content-tree-model.js';

const CONFIG = {
  repo: 'ruansilver/ruansilver',
  branch: 'main',
  contentRoot: 'src/content/posts',
};
const REST_BASE = 'https://api.github.com';
const GRAPHQL_URL = 'https://api.github.com/graphql';
const REQUEST_TIMEOUT_MS = 15000;

const elements = {
  panel: document.querySelector('#rs-admin-tree'),
  tools: document.querySelector('#rs-admin-tools'),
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
  mode: null,
  localRoot: null,
  openIds: new Set(),
  selectedId: null,
  activeFilter: 'all',
  draggedId: null,
  pendingMove: null,
  toastTimer: 0,
  toolbarFrame: 0,
  toolbarTimer: 0,
};

function storedUser() {
  try {
    const value = localStorage.getItem('sveltia-cms.user');
    return value ? JSON.parse(value) : null;
  } catch {
    return null;
  }
}

function tokenOf() {
  const user = storedUser();
  return typeof user?.token === 'string' && user.token ? user.token : null;
}

function setStateMessage(message, tone = '') {
  if (!elements.state) return;
  elements.state.className = `tree-state${tone ? ` is-${tone}` : ''}`;
  elements.state.innerHTML = `<span class="state-dot"></span><span>${message}</span>`;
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

function setMobileTreeOpen(open) {
  if (!elements.panel || !elements.mobileOpen) return;
  elements.panel.classList.toggle('is-open', open);
  elements.mobileOpen.setAttribute('aria-expanded', String(open));
}

function entryIdFromHash() {
  const match = window.location.hash.match(/^#\/collections\/posts\/entries\/([^/?#]+)/);
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return null;
  }
}

function adminRouteFromHash() {
  const hash = window.location.hash;
  if (/^#\/collections\/posts(?:\/|$)/.test(hash)) return 'posts';
  if (/^#\/collections\/notes(?:\/|$)/.test(hash)) return 'notes';
  if (hash.includes('/entries/home')) return 'home';
  if (hash.includes('/entries/immersive_pages')) return 'immersive';
  if (hash.includes('/entries/focus_defaults')) return 'focus';
  if (hash.includes('/entries/clock_defaults')) return 'clock';
  return null;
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

function syncAdminNavigation() {
  const route = adminRouteFromHash();
  elements.navLinks.forEach((link) => {
    const isCurrent = link.dataset.navRoute === route;
    link.classList.toggle('is-active', isCurrent);
    if (isCurrent) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  });
  const context = document.querySelector('.rs-admin-context');
  const contexts = {
    posts: '博客内容工作台',
    notes: '随心记录',
    home: '首页设置',
    immersive: '沉浸页设置',
    focus: 'Focus 默认设置',
    clock: 'Clock 默认设置',
  };
  if (context && contexts[route]) context.textContent = contexts[route];
  if (contexts[route]) document.title = `ruansilver · ${contexts[route]}`;
}

function mountGlobalToolbar() {
  if (!elements.tools) return;
  const shouldPortal = document.body.classList.contains('rs-unified-content');
  const toolbar = elements.tools.querySelector('[data-rs-global-toolbar]')
    || document.querySelector('#nc-root [data-rs-global-toolbar]')
    || document.querySelector('#nc-root > .sui.app-shell > .outer > .main > .toolbar-wrapper > .sui.toolbar.primary');
  if (!toolbar) return;
  toolbar.dataset.rsGlobalToolbar = 'true';
  const originalParent = document.querySelector('#nc-root > .sui.app-shell > .outer > .main > .toolbar-wrapper');
  const target = shouldPortal ? elements.tools : originalParent;
  if (target && toolbar.parentElement !== target) target.append(toolbar);
}

function scheduleGlobalToolbarMount() {
  window.cancelAnimationFrame(state.toolbarFrame);
  window.clearTimeout(state.toolbarTimer);
  state.toolbarFrame = window.requestAnimationFrame(() => {
    mountGlobalToolbar();
    state.toolbarTimer = window.setTimeout(mountGlobalToolbar, 220);
  });
}

function syncCurrentSelection({ scroll = false } = {}) {
  const id = entryIdFromHash();
  state.selectedId = id;
  if (!state.tree) return;

  const node = id ? state.tree.byId.get(id) : null;
  let parentId = node?.parentId || null;
  const visited = new Set();
  while (parentId && !visited.has(parentId)) {
    visited.add(parentId);
    state.openIds.add(parentId);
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
  const isPostsMode = /^#\/collections\/posts(?:\/|$)/.test(window.location.hash);
  const isUnifiedContent = Boolean(adminRouteFromHash());
  document.body.classList.toggle('rs-posts-mode', isPostsMode);
  document.body.classList.toggle('rs-unified-content', isUnifiedContent);
  if (!isPostsMode) setMobileTreeOpen(false);
  syncAdminNavigation();
  scheduleGlobalToolbarMount();
  syncCurrentSelection({ scroll: true });
}

function clearEmpty() {
  if (!elements.empty) return;
  elements.empty.hidden = true;
}

function githubHeaders(token) {
  return {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  };
}

async function githubRequest(url, options = {}) {
  const token = tokenOf();
  if (!token) {
    const error = new Error('后台登录状态不存在，请先回到 Sveltia 登录。');
    error.code = 'AUTH';
    throw error;
  }
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      ...options,
      signal: controller.signal,
      headers: { ...githubHeaders(token), ...(options.headers || {}) },
    });
    if (!response.ok) {
      const error = new Error(`GitHub 请求失败（${response.status}）`);
      error.code = response.status === 401 || response.status === 403 ? 'AUTH' : 'REMOTE';
      throw error;
    }
    return response.json();
  } catch (error) {
    if (error?.name === 'AbortError') {
      const timeoutError = new Error('GitHub 内容读取超时，请点击“同步”重试。');
      timeoutError.code = 'TIMEOUT';
      throw timeoutError;
    }
    throw error;
  } finally {
    window.clearTimeout(timeout);
  }
}

function decodeBase64(value) {
  const binary = atob(String(value).replace(/\s/g, ''));
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

function encodeBase64(value) {
  const bytes = new TextEncoder().encode(value);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

async function listGitHubFiles(path) {
  const url = `${REST_BASE}/repos/${CONFIG.repo}/contents/${path}?ref=${encodeURIComponent(CONFIG.branch)}`;
  const items = await githubRequest(url);
  const files = [];
  for (const item of items) {
    if (item.type === 'dir') files.push(...await listGitHubFiles(item.path));
    else if (item.type === 'file' && /\.(?:md|mdoc)$/i.test(item.name)) files.push(item);
  }
  return files;
}

async function loadGitHub() {
  const files = await listGitHubFiles(CONFIG.contentRoot);
  const sources = await Promise.all(files.map(async (file) => {
    const url = `${REST_BASE}/repos/${CONFIG.repo}/contents/${file.path}?ref=${encodeURIComponent(CONFIG.branch)}`;
    const value = await githubRequest(url);
    return parsePostSource(decodeBase64(value.content), file.path);
  }));
  state.mode = 'github';
  state.localRoot = null;
  return sources;
}

async function directoryAt(root, parts) {
  let current = root;
  for (const part of parts) current = await current.getDirectoryHandle(part);
  return current;
}

async function loadLocalRoot(root) {
  const posts = await directoryAt(root, ['src', 'content', 'posts']);
  const sources = [];
  async function walk(directory, prefix) {
    for await (const [name, handle] of directory.entries()) {
      const path = `${prefix}/${name}`;
      if (handle.kind === 'directory') await walk(handle, path);
      else if (/\.(?:md|mdoc)$/i.test(name)) {
        const file = await handle.getFile();
        sources.push(parsePostSource(await file.text(), path));
      }
    }
  }
  await walk(posts, CONFIG.contentRoot);
  state.mode = 'local';
  state.localRoot = root;
  return sources;
}

function editUrl(id) {
  return `#/collections/posts/entries/${encodeURIComponent(id)}`;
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
  elements.inspectorEdit.href = editUrl(node.id);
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
  row.dataset.open = depth === 0 ? 'true' : 'false';
  row.style.setProperty('--depth', depth);

  const toggle = document.createElement('button');
  toggle.className = 'tree-toggle';
  toggle.type = 'button';
  toggle.disabled = !hasChildren;
  toggle.textContent = hasChildren ? '⌄' : '';
  toggle.setAttribute('aria-label', hasChildren ? `展开或收起 ${entry.title}` : '没有子文档');
  toggle.setAttribute('aria-expanded', hasChildren ? String(depth === 0) : 'false');
  toggle.addEventListener('click', () => {
    if (!hasChildren) return;
    const open = row.dataset.open !== 'true';
    row.dataset.open = String(open);
    if (open) state.openIds.add(entry.id);
    else state.openIds.delete(entry.id);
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
  link.href = editUrl(entry.id);
  link.addEventListener('click', () => selectNode(entry.id));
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
  clearEmpty();
  elements.list.replaceChildren();
  if (!state.tree.roots.length) {
    setEmpty('没有可展示的博客节点。', false);
    return;
  }
  const roots = state.tree.roots;
  const appendBranch = (parentId, depth) => {
    for (const entry of state.tree.children.get(parentId) || []) {
      elements.list.append(rowElement(entry, depth));
      appendBranch(entry.id, depth + 1);
    }
  };
  appendBranch(null, 0);
  state.openIds = new Set([...state.openIds].filter((id) => state.tree.byId.has(id)));
  state.tree.roots.forEach((entry) => state.openIds.add(entry.id));
  document.querySelectorAll('[data-tree-row]').forEach((row) => {
    if (state.openIds.has(row.dataset.id)) {
      row.dataset.open = 'true';
      row.querySelector('[data-tree-toggle]')?.setAttribute('aria-expanded', 'true');
    }
  });
  if (state.tree.errors.length) showToast(`层级有 ${state.tree.errors.length} 项需要检查，请先修正父级关系。`, 'error');
  syncCurrentSelection({ scroll: true });
}

function openMoveConfirm(move) {
  state.pendingMove = move;
  elements.confirmText.textContent = `${move.summary}。受影响的同级顺序也会一起更新。`;
  if (elements.confirm.showModal) elements.confirm.showModal();
  else if (window.confirm(`${move.summary}？`)) {
    state.pendingMove = null;
    void persistMove(move);
  }
}

async function writeLocalFile(path, contents) {
  const parts = path.split('/');
  const fileName = parts.pop();
  const directory = await directoryAt(state.localRoot, parts);
  const handle = await directory.getFileHandle(fileName);
  const writable = await handle.createWritable();
  await writable.write(contents);
  await writable.close();
}

async function commitGitHub(updates) {
  const token = tokenOf();
  if (!token) {
    const error = new Error('后台登录状态已失效，请回到 Sveltia 重新登录。');
    error.code = 'AUTH';
    throw error;
  }
  const ref = await githubRequest(`${REST_BASE}/repos/${CONFIG.repo}/git/ref/heads/${CONFIG.branch}`);
  const headOid = ref?.object?.sha;
  if (!headOid) throw new Error('无法确定 GitHub 当前版本。');
  const additions = updates.map((update) => {
    const entry = state.entries.find((item) => item.id === update.id);
    if (!entry) throw new Error(`找不到节点：${update.id}`);
    const next = updateFrontmatter(entry.source, update.parentId, update.order);
    return { path: update.path, contents: encodeBase64(next) };
  });
  const response = await fetch(GRAPHQL_URL, {
    method: 'POST',
    headers: { ...githubHeaders(token), 'content-type': 'application/json' },
    body: JSON.stringify({
      query: `mutation MoveContentTree($input: CreateCommitOnBranchInput!) { createCommitOnBranch(input: $input) { ref { target { ... on Commit { oid url } } } } }`,
      variables: {
        input: {
          branch: { repositoryNameWithOwner: CONFIG.repo, branchName: CONFIG.branch },
          expectedHeadOid: headOid,
          message: { headline: '调整博客内容树层级' },
          fileChanges: { additions },
        },
      },
    }),
  });
  const result = await response.json();
  if (!response.ok || result?.errors?.length) throw new Error(result?.errors?.[0]?.message || `GitHub 提交失败（${response.status}）`);
  const target = result?.data?.createCommitOnBranch?.ref?.target;
  if (!target?.oid) throw new Error('GitHub 没有返回提交结果。');
  return target;
}

function applyOptimisticUpdates(updates) {
  const byId = new Map(state.entries.map((entry) => [entry.id, entry]));
  for (const update of updates) {
    const entry = byId.get(update.id);
    if (!entry) continue;
    entry.parentId = update.parentId;
    entry.order = update.order;
    entry.source = updateFrontmatter(entry.source, update.parentId, update.order);
  }
  state.entries = [...byId.values()];
  renderTree();
}

async function persistMove(move) {
  elements.confirmButton.disabled = true;
  setStateMessage('正在保存内容树…');
  try {
    if (state.mode === 'local') {
      for (const update of move.updates) {
        const entry = state.entries.find((item) => item.id === update.id);
        if (!entry) throw new Error(`找不到节点：${update.id}`);
        await writeLocalFile(update.path, updateFrontmatter(entry.source, update.parentId, update.order));
      }
      applyOptimisticUpdates(move.updates);
      showToast(`已保存：${move.summary}`);
    } else if (state.mode === 'github') {
      const target = await commitGitHub(move.updates);
      applyOptimisticUpdates(move.updates);
      showToast(`已提交：${move.summary}。前台会在 Cloudflare 部署后更新。${target.url ? ` 提交 ${target.oid.slice(0, 7)}` : ''}`);
    } else {
      throw new Error('尚未连接内容仓库。');
    }
  } catch (error) {
    if (error?.code === 'AUTH') showToast(`${error.message} 可点击右上角返回内容库。`, 'error');
    else showToast(error instanceof Error ? error.message : '内容树保存失败。', 'error');
    setStateMessage('保存失败 · 原内容未在界面中应用', 'error');
  } finally {
    elements.confirmButton.disabled = false;
    state.pendingMove = null;
  }
}

async function connectLocal() {
  if (!window.showDirectoryPicker) {
    setEmpty('当前浏览器不支持本地仓库选择，请使用 Chrome 或 Edge。', false);
    setStateMessage('无法连接本地仓库', 'error');
    return;
  }
  try {
    const root = await window.showDirectoryPicker({ mode: 'readwrite' });
    setStateMessage('正在读取本地博客文件…');
    state.entries = await loadLocalRoot(root);
    state.openIds.clear();
    renderTree();
    showToast('本地仓库已连接；移动会直接写入工作区。');
  } catch (error) {
    if (error?.name !== 'AbortError') showToast('本地仓库连接失败，请确认选择的是项目根目录。', 'error');
  }
}

async function load() {
  elements.refresh.disabled = true;
  const user = storedUser();
  try {
    if (user?.backendName === 'local') {
      state.mode = 'local';
      setEmpty('本地仓库需要在此页面重新授权访问，请点击下方按钮选择项目根目录。', true);
      setStateMessage('等待连接本地仓库');
      return;
    }
    if (!tokenOf()) {
      state.mode = null;
      setEmpty('请先在 Sveltia 内容库完成 GitHub 登录，再打开内容树。', false);
      setStateMessage('未连接 GitHub 内容仓库', 'error');
      return;
    }
    setStateMessage('正在读取 GitHub 内容仓库…');
    state.entries = await loadGitHub();
    state.openIds.clear();
    renderTree();
  } catch (error) {
    state.mode = null;
    const isAuthError = error?.code === 'AUTH';
    const isTimeout = error?.code === 'TIMEOUT';
    setEmpty(
      isAuthError
        ? 'GitHub 登录已失效，请回到 Sveltia 重新登录。'
        : isTimeout
          ? '内容读取超时，请点击“同步”重试。'
          : '内容仓库读取失败，请检查登录状态和仓库权限。',
      false,
    );
    setStateMessage(isAuthError ? '登录状态已失效' : isTimeout ? '读取超时' : '读取失败', 'error');
  } finally {
    elements.refresh.disabled = false;
  }
}

function scheduleContentTreeLoad() {
  const start = () => { void load(); };
  if (typeof window.requestIdleCallback === 'function') window.requestIdleCallback(start, { timeout: 1200 });
  else window.setTimeout(start, 250);
}

elements.connect?.addEventListener('click', connectLocal);
elements.refresh?.addEventListener('click', load);
elements.navLinks.forEach((link) => link.addEventListener('click', navigateAdmin));
elements.mobileOpen?.addEventListener('click', () => setMobileTreeOpen(true));
elements.mobileClose?.addEventListener('click', () => setMobileTreeOpen(false));
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && elements.panel?.classList.contains('is-open')) setMobileTreeOpen(false);
});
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
elements.confirm?.addEventListener('close', () => {
  const move = state.pendingMove;
  state.pendingMove = null;
  if (elements.confirm.returnValue === 'confirm' && move) void persistMove(move);
});

syncSveltiaLayout();
window.setTimeout(scheduleGlobalToolbarMount, 800);
scheduleContentTreeLoad();

window.addEventListener('storage', (event) => {
  if (event.key === 'sveltia-cms.user') load();
});

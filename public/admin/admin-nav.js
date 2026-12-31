(() => {
  const script = document.currentScript;
  const navigation = {
    frontdoor: { label: '查看前台', href: '/' },
    groups: [
      {
        id: 'content',
        label: '内容',
        items: [
          { id: 'posts', label: '博客', title: '博客内容工作台', hash: '#/collections/posts' },
          { id: 'notes', label: '随心记录', hash: '#/collections/notes' },
        ],
      },
      {
        id: 'settings',
        label: '设置',
        items: [
          { id: 'home', label: '首页设置', hash: '#/collections/_singletons/entries/home' },
          { id: 'focus', label: 'Focus', title: 'Focus 默认设置', hash: '#/collections/_singletons/entries/focus_defaults' },
          { id: 'clock', label: 'Clock', title: 'Clock 默认设置', hash: '#/collections/_singletons/entries/clock_defaults' },
          { id: 'translation', label: '翻译设置', page: 'translation' },
          { id: 'turn', label: 'TURN 流量', page: 'turn' },
        ],
      },
    ],
  };
  const items = navigation.groups.flatMap(group => group.items);
  const posts = items.find(item => item.id === 'posts');
  const html = window.location.pathname.endsWith('.html');
  const workbenchPath = html ? '/admin/index.html' : '/admin/';
  for (const item of items) {
    item.href = item.hash ? workbenchPath + item.hash : '/admin/' + item.page + (html ? '.html' : '');
    Object.freeze(item);
  }

  function postEditorHash(id) {
    return posts.hash + (id === undefined ? '/new' : '/entries/' + encodeURIComponent(id));
  }

  // 只认完整的集合、条目和单例路径。文章名可以和设置名相同。
  function readWorkbenchRoute(hash = window.location.hash) {
    const path = hash.split('?')[0].replace(/\/$/, '');
    const editor = path.match(/^(#\/collections\/[^/]+)\/(new|entries\/([^/#]+))$/);
    const target = items.find(item => item.hash === path);
    if (target || !editor) return { item: target };
    const item = items.find(item => item.hash === editor[1]);
    if (!item) return {};
    if (editor[2] === 'new') return { item, isNew: true };
    try {
      return { item, entryId: decodeURIComponent(editor[3]) };
    } catch {
      return {};
    }
  }

  function syncWorkbench() {
    const route = readWorkbenchRoute();
    const { item } = route;
    const title = item?.title ?? item?.label ?? '内容工作台';
    document.body.classList.toggle('rs-posts-mode', item === posts);
    document.body.classList.toggle('rs-unified-content', Boolean(item));
    for (const link of document.querySelectorAll('[data-nav-route]')) {
      const current = link.dataset.navRoute === item?.id;
      link.classList.toggle('is-active', current);
      if (current) link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    }
    document.querySelector('.rs-admin-context').textContent = title;
    document.title = 'ruansilver · ' + title;
    return route;
  }

  function makeLink(item, className, currentPage = '') {
    const link = document.createElement('a');
    link.className = `rs-shell ${className}`;
    link.href = item.href;
    link.textContent = item.label;
    if (item.hash) {
      link.dataset.navRoute = item.id;
      link.dataset.adminNav = '';
      link.target = '_self';
    }
    if (item.page === currentPage) link.setAttribute('aria-current', 'page');
    return link;
  }

  function makeDesktopItems(group, currentPage = '') {
    const items = document.createElement('div');
    items.className = 'rs-shell rs-admin-nav-group';
    items.setAttribute('role', 'group');
    items.setAttribute('aria-label', group.label);
    for (const item of group.items) items.append(makeLink(item, 'rs-admin-link', currentPage));
    return items;
  }

  function makeDesktopSection(group, currentPage = '') {
    const section = document.createElement('div');
    section.className = 'rs-shell rs-admin-nav-section';
    const label = document.createElement('span');
    label.className = 'rs-shell rs-admin-nav-label';
    label.textContent = group.label;
    section.append(label, makeDesktopItems(group, currentPage));
    return section;
  }

  function makeMobileGroup(group, { standalone = false, currentPage = '' } = {}) {
    const container = document.createElement(standalone ? 'div' : 'span');
    container.className = standalone ? 'rs-shell rs-admin-nav-group' : 'rs-shell rs-admin-menu-label';
    if (standalone) {
      container.setAttribute('role', 'group');
      container.setAttribute('aria-label', group.label);
    } else {
      container.textContent = group.label;
    }
    const links = group.items.map((item) => makeLink(item, 'rs-admin-menu-link', currentPage));
    if (standalone) {
      const label = document.createElement('span');
      label.className = 'rs-shell rs-admin-menu-label';
      label.textContent = group.label;
      container.append(label, ...links);
      return [container];
    }
    return [container, ...links];
  }

  function makeBrand(currentPage, contextLabel) {
    const brandWrap = document.createElement('div');
    brandWrap.className = 'rs-shell rs-admin-brand-wrap';
    const brand = document.createElement('a');
    brand.className = 'rs-shell rs-admin-brand';
    brand.href = posts.href;
    brand.setAttribute('aria-label', currentPage === 'workbench' ? '返回博客工作台' : '返回内容工作台');
    const mark = document.createElement('span');
    mark.className = 'rs-shell rs-admin-mark';
    mark.setAttribute('aria-hidden', 'true');
    mark.textContent = 'r';
    const name = document.createElement('span');
    name.textContent = 'RUANSILVER';
    brand.append(mark, name);
    const divider = document.createElement('span');
    divider.className = 'rs-shell rs-admin-brand-divider';
    divider.setAttribute('aria-hidden', 'true');
    const context = document.createElement('span');
    context.className = 'rs-shell rs-admin-context';
    context.textContent = contextLabel;
    brandWrap.append(brand, divider, context);
    return brandWrap;
  }

  function makeFrontdoor({ mobile = false, showArrow = false } = {}) {
    const link = document.createElement('a');
    link.className = `rs-shell ${mobile ? 'mobile-frontdoor' : 'rs-admin-frontdoor'}`;
    link.href = navigation.frontdoor.href;
    link.target = '_blank';
    link.rel = 'noreferrer';
    link.append(document.createTextNode(navigation.frontdoor.label));
    if (showArrow) {
      const icon = document.createElement('span');
      icon.setAttribute('aria-hidden', 'true');
      icon.textContent = '↗';
      link.append(' ', icon);
    }
    return link;
  }

  function makeMobileActions({ workbench = false, currentPage = '' } = {}) {
    const actions = document.createElement('div');
    actions.className = 'rs-shell rs-admin-mobile-actions';
    if (workbench) {
      const treeButton = document.createElement('button');
      treeButton.className = 'rs-tree-mobile-open';
      treeButton.id = 'tree-mobile-open';
      treeButton.type = 'button';
      treeButton.setAttribute('aria-controls', 'rs-admin-tree');
      treeButton.setAttribute('aria-expanded', 'false');
      const icon = document.createElement('span');
      icon.className = 'rs-mobile-icon';
      icon.setAttribute('aria-hidden', 'true');
      icon.textContent = '☰';
      treeButton.append(icon, document.createTextNode('内容树'));
      actions.append(treeButton);
    }

    const menu = document.createElement('details');
    menu.className = 'rs-shell rs-admin-mobile-menu';
    const summary = document.createElement('summary');
    summary.setAttribute('aria-label', '打开后台导航');
    summary.textContent = '导航';
    const panel = document.createElement(workbench ? 'div' : 'nav');
    panel.className = 'rs-shell rs-admin-mobile-menu-panel';
    if (!workbench) panel.setAttribute('aria-label', '移动后台导航');
    for (const group of navigation.groups) {
      panel.append(...makeMobileGroup(group, { standalone: !workbench, currentPage }));
    }
    panel.append(makeFrontdoor({ mobile: true, showArrow: workbench }));
    menu.append(summary, panel);
    actions.append(menu);
    return actions;
  }

  function makeHeader(currentPage, contextLabel, workbench = false) {
    const header = document.createElement('header');
    header.className = 'rs-shell rs-admin-nav';
    header.setAttribute('aria-label', '后台');
    header.append(makeBrand(currentPage, contextLabel));
    const desktop = document.createElement('nav');
    desktop.className = 'rs-shell rs-admin-links';
    desktop.setAttribute('aria-label', '后台主导航');
    if (workbench) {
      for (const group of navigation.groups) {
        const label = document.createElement('span');
        label.className = 'rs-shell rs-admin-nav-label';
        label.textContent = group.label;
        desktop.append(label, makeDesktopItems(group));
        if (group.id === 'content') {
          const divider = document.createElement('span');
          divider.className = 'rs-shell rs-admin-nav-divider';
          divider.setAttribute('aria-hidden', 'true');
          desktop.append(divider);
        }
      }
    } else {
      desktop.append(makeDesktopSection(navigation.groups[0], currentPage));
      const divider = document.createElement('span');
      divider.className = 'rs-shell rs-admin-nav-divider';
      divider.setAttribute('aria-hidden', 'true');
      desktop.append(divider, makeDesktopSection(navigation.groups[1], currentPage));
    }
    desktop.append(makeFrontdoor({ showArrow: true }));
    header.append(desktop, makeMobileActions({ workbench, currentPage }));
    return header;
  }

  // Sveltia 0.182.0 在单例间直接切换会清空编辑面板。先让它退出旧表单，
  // 再交回原生 hashchange 挂载目标。两次 replaceState 不增加历史项。
  function leavePreviousSingleton(event) {
    if (!event.isTrusted || event.newURL !== window.location.href) return;
    const from = readWorkbenchRoute(new URL(event.oldURL).hash).item;
    const to = readWorkbenchRoute().item;
    const parent = '#/collections/_singletons';
    if (from === to || !from?.hash?.startsWith(parent + '/') || !to?.hash?.startsWith(parent + '/')) return;
    if (!document.querySelector('#nc-root .content-editor')) return;

    const state = history.state;
    history.replaceState(state, '', parent);
    try {
      window.dispatchEvent(new HashChangeEvent('hashchange', { oldURL: event.oldURL, newURL: window.location.href }));
    } finally {
      history.replaceState(state, '', event.newURL);
    }
  }

  function mountWorkbench() {
    if (!document.body || document.querySelector('.rs-admin-nav')) return;
    if (!window.location.hash || ['#/', '#/collections'].includes(window.location.hash)) {
      history.replaceState(history.state, '', posts.hash);
    }
    document.body.insertBefore(makeHeader('workbench', '内容工作台', true), document.body.firstChild);
    syncWorkbench();
    window.addEventListener('hashchange', leavePreviousSingleton);
  }

  function mountStandalone(slot) {
    const currentPage = slot?.dataset.adminPage;
    if (!currentPage) return;
    const activeItem = items.find(item => item.page === currentPage);
    if (!activeItem) return;
    const shell = document.createElement('div');
    shell.className = 'rs-shell rs-admin-shell';
    shell.append(makeHeader(currentPage, activeItem.label));
    slot.replaceWith(shell);
  }

  window.RSAdminNavigation = Object.freeze({
    items: Object.freeze(items), workbenchPath, mountWorkbench, readWorkbenchRoute, syncWorkbench, postEditorHash,
  });
  mountStandalone(script?.previousElementSibling);
})();

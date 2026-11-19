(() => {
  const script = document.currentScript;
  const slot = script?.previousElementSibling;
  const currentPage = slot?.dataset.adminPage;
  if (!slot) return;

  const navigation = {
    frontdoor: { label: '查看前台', href: '/' },
    groups: [
      {
        id: 'content',
        label: '内容',
        items: [
          { id: 'posts', label: '博客', hash: '#/collections/posts' },
          { id: 'notes', label: '随心记录', hash: '#/collections/notes' },
        ],
      },
      {
        id: 'settings',
        label: '设置',
        items: [
          { id: 'home', label: '首页设置', hash: '#/collections/_singletons/entries/home' },
          { id: 'immersive', label: '沉浸页', hash: '#/collections/_singletons/entries/immersive_pages' },
          { id: 'focus', label: 'Focus', hash: '#/collections/_singletons/entries/focus_defaults' },
          { id: 'clock', label: 'Clock', hash: '#/collections/_singletons/entries/clock_defaults' },
          { id: 'translation', label: '翻译设置', page: 'translation' },
          { id: 'turn', label: 'TURN 流量', page: 'turn' },
        ],
      },
    ],
  };
  const activeItem = navigation.groups.flatMap((group) => group.items).find((item) => item.id === currentPage && item.page);
  if (!activeItem) return;
  const localHtmlRoutes = ['/admin/index.html', '/admin/translation.html', '/admin/turn.html'].includes(window.location.pathname);
  const workbenchPath = localHtmlRoutes ? '/admin/index.html' : '/admin/';
  const standalonePath = {
    translation: localHtmlRoutes ? '/admin/translation.html' : '/admin/translation',
    turn: localHtmlRoutes ? '/admin/turn.html' : '/admin/turn',
  };

  function hrefFor(item) {
    if (item.hash) return workbenchPath + item.hash;
    return standalonePath[item.page];
  }

  function makeLink(item, className = 'rs-admin-link') {
    const link = document.createElement('a');
    link.className = 'rs-shell ' + className;
    link.href = hrefFor(item);
    link.textContent = item.label;
    if (item.hash) {
      link.dataset.navRoute = item.id;
      link.dataset.adminNav = '';
      link.target = '_self';
    }
    if (item.page === currentPage) link.setAttribute('aria-current', 'page');
    return link;
  }

  function makeGroup(group, mobile = false) {
    if (mobile) {
      const container = document.createElement('div');
      container.className = 'rs-shell rs-admin-nav-group';
      container.setAttribute('role', 'group');
      container.setAttribute('aria-label', group.label);
      const label = document.createElement('span');
      label.className = 'rs-shell rs-admin-menu-label';
      label.textContent = group.label;
      container.append(label, ...group.items.map((item) => makeLink(item, 'rs-admin-menu-link')));
      return container;
    }

    const label = document.createElement('span');
    label.className = 'rs-shell rs-admin-nav-label';
    label.textContent = group.label;
    const items = document.createElement('div');
    items.className = 'rs-shell rs-admin-nav-group';
    items.setAttribute('role', 'group');
    items.setAttribute('aria-label', group.label);
    for (const item of group.items) items.append(makeLink(item));
    const container = document.createElement('div');
    container.className = 'rs-shell rs-admin-nav-section';
    container.append(label, items);
    return container;
  }

  const shell = document.createElement('div');
  shell.className = 'rs-shell rs-admin-shell';
  const header = document.createElement('header');
  header.className = 'rs-shell rs-admin-nav';
  header.setAttribute('aria-label', '后台');

  const brandWrap = document.createElement('div');
  brandWrap.className = 'rs-shell rs-admin-brand-wrap';
  const brand = document.createElement('a');
  brand.className = 'rs-shell rs-admin-brand';
  brand.href = workbenchPath + '#/collections/posts';
  brand.setAttribute('aria-label', '返回内容工作台');
  const mark = document.createElement('span');
  mark.className = 'rs-shell rs-admin-mark';
  mark.setAttribute('aria-hidden', 'true');
  mark.textContent = 'r';
  const brandName = document.createElement('span');
  brandName.textContent = 'RUANSILVER';
  brand.append(mark, brandName);
  const divider = document.createElement('span');
  divider.className = 'rs-shell rs-admin-brand-divider';
  divider.setAttribute('aria-hidden', 'true');
  const context = document.createElement('span');
  context.className = 'rs-shell rs-admin-context';
  context.textContent = activeItem.label;
  brandWrap.append(brand, divider, context);

  const desktopNav = document.createElement('nav');
  desktopNav.className = 'rs-shell rs-admin-links';
  desktopNav.setAttribute('aria-label', '后台主导航');
  desktopNav.append(makeGroup(navigation.groups[0]));
  const groupDivider = document.createElement('span');
  groupDivider.className = 'rs-shell rs-admin-nav-divider';
  groupDivider.setAttribute('aria-hidden', 'true');
  desktopNav.append(groupDivider, makeGroup(navigation.groups[1]));
  const frontdoor = document.createElement('a');
  frontdoor.className = 'rs-shell rs-admin-frontdoor';
  frontdoor.href = navigation.frontdoor.href;
  frontdoor.target = '_blank';
  frontdoor.rel = 'noreferrer';
  frontdoor.append(document.createTextNode(navigation.frontdoor.label + ' '));
  const frontdoorIcon = document.createElement('span');
  frontdoorIcon.setAttribute('aria-hidden', 'true');
  frontdoorIcon.textContent = '↗';
  frontdoor.append(frontdoorIcon);
  desktopNav.append(frontdoor);

  const mobileActions = document.createElement('div');
  mobileActions.className = 'rs-shell rs-admin-mobile-actions';
  const menu = document.createElement('details');
  menu.className = 'rs-shell rs-admin-mobile-menu';
  const summary = document.createElement('summary');
  summary.setAttribute('aria-label', '打开后台导航');
  summary.textContent = '导航';
  const menuPanel = document.createElement('nav');
  menuPanel.className = 'rs-shell rs-admin-mobile-menu-panel';
  menuPanel.setAttribute('aria-label', '移动后台导航');
  menuPanel.append(makeGroup(navigation.groups[0], true), makeGroup(navigation.groups[1], true));
  const mobileFrontdoor = document.createElement('a');
  mobileFrontdoor.className = 'rs-shell mobile-frontdoor';
  mobileFrontdoor.href = navigation.frontdoor.href;
  mobileFrontdoor.target = '_blank';
  mobileFrontdoor.rel = 'noreferrer';
  mobileFrontdoor.textContent = navigation.frontdoor.label;
  menuPanel.append(mobileFrontdoor);
  menu.append(summary, menuPanel);
  mobileActions.append(menu);

  header.append(brandWrap, desktopNav, mobileActions);
  shell.append(header);
  slot.replaceWith(shell);
})();

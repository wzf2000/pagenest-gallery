// Dual-mode adaptive shell navigation (workspace sidebar, showcase mode & mobile drawer).

const SIDEBAR_STORAGE_KEY = 'pg-sidebar-collapsed';

function readCollapsedPreference() {
  try {
    return localStorage.getItem(SIDEBAR_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

function saveCollapsedPreference(collapsed) {
  try {
    localStorage.setItem(SIDEBAR_STORAGE_KEY, collapsed ? '1' : '0');
  } catch {}
}

function navIcon(name) {
  const icons = {
    grid: ['M3 3h7v7H3z', 'M14 3h7v7h-7z', 'M3 14h7v7H3z', 'M14 14h7v7h-7z'],
    image: ['M3 5h18v14H3z', 'm3 15 5-5 5 6 3-3 5 5', 'M16 8h.01'],
    folder: ['M3 7a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v9H3V7Z'],
    timeline: ['M3 5h18v14H3z', 'M8 2v4', 'M16 2v4', 'M3 10h18', 'M8 14h3', 'M13 14h3'],
    trash: ['M3 6h18', 'M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2', 'M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6', 'M10 11v6', 'M14 11v6'],
    tag: ['M20.59 13.41 13.42 20.58a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82Z', 'M7 7h.01'],
    search: ['M21 21l-5-5', 'M18 10a8 8 0 1 1-16 0 8 8 0 0 1 16 0'],
    code: ['m8 8-4 4 4 4', 'm16 8 4 4-4 4', 'm13 5-2 14'],
    plug: ['M12 22v-5', 'M9 8V2', 'M15 8V2', 'M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z'],
    settings: ['M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z', 'M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z'],
    shield: ['M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z'],
    link: ['M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71', 'M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71'],
    user: ['M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2', 'M12 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8Z'],
    logout: ['M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4', 'm16 17 5-5-5-5', 'M21 12H9'],
    login: ['M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4', 'm10 17 5-5-5-5', 'M15 12H3'],
    signup: ['M16 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2', 'M8.5 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8Z', 'M20 8v6', 'M23 11h-6'],
    consent: ['M9 11l3 3L22 4', 'M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11'],
    star: ['m12 2 3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2Z'],
    sparkles: ['m12 3-1.9 5.8a2 2 0 0 1-1.3 1.3L3 12l5.8 1.9a2 2 0 0 1 1.3 1.3L12 21l1.9-5.8a2 2 0 0 1 1.3-1.3L21 12l-5.8-1.9a2 2 0 0 1-1.3-1.3Z'],
    map: ['M12 21s-6-5.2-6-10a6 6 0 1 1 12 0c0 4.8-6 10-6 10Z', 'M12 13a2 2 0 1 0 0-4 2 2 0 0 0 0 4Z'],
    chart: ['M3 3v18h18', 'M7 16v-4', 'M12 16V8', 'M17 16v-6'],
    brand: ['M4 5h16a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1Z', 'm3 16 5-5 4 4 3-3 6 6', 'M15 9h.01'],
    close: ['M18 6 6 18', 'm6 6 12 12'],
  };
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  for (const [k, v] of Object.entries({
    viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
    'stroke-width': '1.65', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true',
  })) {
    svg.setAttribute(k, v);
  }
  for (const d of icons[name] || icons.image) {
    const path = document.createElementNS(svg.namespaceURI, 'path');
    path.setAttribute('d', d);
    svg.append(path);
  }
  return svg;
}

export function createShellNav({
  state, preferences = null, t, el, $, $$, routeLink, canonicalHere, canonicalPath, profilePath, logoutUser, openCommandPalette = null, openShortcutsDialog = null,
}) {
  let collapsed = preferences ? preferences.getSidebarCollapsed() : readCollapsedPreference();
  let drawerOpen = false;
  let touchStartX = null;
  let touchStartY = null;

  const desktopMQ = typeof matchMedia === 'function' ? matchMedia('(min-width: 1024px)') : { matches: true };

  function isDesktopViewport() {
    return desktopMQ.matches;
  }

  function resolveMode() {
    const path = canonicalHere().replace(/\/$/, '') || '/';
    if (document.body.classList.contains('page-auth') || path === '/consent') return 'auth';
    if (!state.booted && preferences) {
      if (path.startsWith('/image/') || path.startsWith('/s/') || path === '/login' || path === '/signup' || path.startsWith('/account/')) {
        return (path.startsWith('/image/') || path.startsWith('/s/')) ? 'showcase' : 'auth';
      }
      const hint = preferences.getShellHint();
      if (hint === 'workspace') return 'workspace';
    }
    if (path.startsWith('/s/')) return 'showcase';
    if (!state.user) return 'showcase';
    if (path.startsWith('/image/')) return 'showcase';
    if (path.startsWith('/album/') && state.album && !state.album.owned) {
      return 'showcase';
    }
    return 'workspace';
  }

  function isDesktopRailMode(mode = resolveMode()) {
    return mode === 'workspace' && isDesktopViewport();
  }

  function syncBodyAndAria() {
    const mode = resolveMode();
    const rail = isDesktopRailMode(mode);
    document.body.dataset.shellMode = mode;
    document.body.classList.toggle('sidebar-collapsed', mode === 'workspace' && collapsed);
    delete document.documentElement.dataset.pgBootShell;
    delete document.documentElement.dataset.pgBootCollapsed;

    if (rail && drawerOpen) drawerOpen = false;
    document.body.classList.toggle('menu-open', !rail && drawerOpen);

    const menu = $('#site-menu');
    const toggle = $('#top-left-toggle');
    const backdrop = $('#site-menu-backdrop');

    if (menu) {
      if (rail) {
        menu.removeAttribute('role');
        menu.removeAttribute('aria-modal');
        menu.setAttribute('aria-label', t('主导航'));
        menu.inert = collapsed;
      } else {
        menu.inert = !drawerOpen;
        if (drawerOpen) {
          menu.setAttribute('role', 'dialog');
          menu.setAttribute('aria-modal', 'true');
          menu.setAttribute('aria-label', t('主导航'));
        } else {
          menu.removeAttribute('role');
          menu.removeAttribute('aria-modal');
        }
      }
    }

    if (backdrop) {
      backdrop.hidden = rail || !drawerOpen;
    }

    const pageSiblings = ['#top-bar', '#site-banner-top', '#view', '#site-banner-bottom', '#cookie-notice', '#site-footer'];
    const drawerInert = !rail && drawerOpen;
    for (const selector of pageSiblings) {
      const node = $(selector);
      if (!node) continue;
      if (drawerInert) node.inert = true;
      else if (selector !== '#view' || node.getAttribute('aria-busy') !== 'true') node.inert = false;
    }

    if (toggle) {
      if (rail) {
        const expanded = !collapsed;
        toggle.setAttribute('aria-expanded', String(expanded));
        const label = t(expanded ? '收起侧边栏' : '展开侧边栏');
        toggle.setAttribute('aria-label', label);
        toggle.title = label;
      } else {
        toggle.setAttribute('aria-expanded', String(drawerOpen));
        const label = t(drawerOpen ? '关闭导航菜单' : '打开导航菜单');
        toggle.setAttribute('aria-label', label);
        toggle.title = label;
      }
    }
  }

  function setDrawerOpen(open, restoreFocus = false) {
    const mode = resolveMode();
    if (isDesktopRailMode(mode)) {
      drawerOpen = false;
      syncBodyAndAria();
      return;
    }
    const wasOpen = drawerOpen;
    drawerOpen = Boolean(open);
    syncBodyAndAria();
    if (drawerOpen && !wasOpen) {
      const firstInteractive = $('#site-menu a[href], #site-menu button:not(.pg-drawer-close), #site-menu .pg-drawer-close');
      firstInteractive?.focus({ preventScroll: true });
    } else if (!drawerOpen && wasOpen && restoreFocus) {
      $('#top-left-toggle')?.focus({ preventScroll: true });
    }
  }

  function setSidebarCollapsed(nextCollapsed) {
    collapsed = Boolean(nextCollapsed);
    if (preferences) preferences.setSidebarCollapsed(collapsed);
    else saveCollapsedPreference(collapsed);
    syncBodyAndAria();
    return collapsed;
  }

  function toggleSidebar() {
    return setSidebarCollapsed(!collapsed);
  }

  function togglePrimaryNav() {
    const mode = resolveMode();
    if (isDesktopRailMode(mode)) {
      toggleSidebar();
      return;
    }
    setDrawerOpen(!drawerOpen, true);
  }

  function buildNavItem(label, path, iconName, { i18n = true, drawerOnly = false } = {}) {
    const li = el('li');
    if (drawerOnly) li.className = 'pg-nav-drawer-only';
    const link = routeLink('', path);
    const icon = el('span', 'menu-icon');
    icon.setAttribute('aria-hidden', 'true');
    icon.append(navIcon(iconName));
    const text = el('span', '', t(label));
    if (i18n) text.dataset.i18n = label;
    link.append(icon, text);
    li.append(link);
    return li;
  }

  function buildNavGroup(label, items) {
    if (!items.length) return null;
    const group = el('div', 'pg-nav-group');
    const heading = el('p', 'pg-nav-label', t(label));
    heading.dataset.i18n = label;
    const list = el('ul', 'pg-nav-list');
    for (const item of items) list.append(item);
    group.append(heading, list);
    return group;
  }

  function renderMenu() {
    const menu = $('#site-menu');
    if (!menu) return;

    const existingLang = $('#site-language-selector');
    const header = el('div', 'pg-sidebar-header');
    const brand = routeLink('', '/', 'pg-sidebar-brand');
    const brandMark = el('span', 'menu-icon');
    brandMark.setAttribute('aria-hidden', 'true');
    brandMark.append(navIcon('brand'));
    const brandName = el('span', '', state.site?.name || 'PageNest Gallery');
    brandName.id = 'sidebar-site-name';
    brand.append(brandMark, brandName);

    const closeBtn = el('button', 'pg-drawer-close');
    closeBtn.type = 'button';
    closeBtn.setAttribute('aria-label', t('关闭导航菜单'));
    closeBtn.dataset.i18nAria = '关闭导航菜单';
    closeBtn.append(navIcon('close'));
    closeBtn.addEventListener('click', () => setDrawerOpen(false, true));
    header.append(brand, closeBtn);

    const nodes = [header];

    if (state.user) {
      const libraryItems = [
        buildNavItem('全部图片', '/mine', 'image'),
        buildNavItem('我的收藏', '/mine?favorite=1', 'star'),
      ];
      if (state.features.timeline) libraryItems.push(buildNavItem('时间轴', '/timeline', 'timeline'));
      if (state.features.photo_map !== false) libraryItems.push(buildNavItem('足迹地图', '/map', 'map'));
      if (state.features.albums) libraryItems.push(buildNavItem('相册', '/albums', 'folder'));
      if (state.features.smart_albums !== false && state.features.search !== false) libraryItems.push(buildNavItem('智能相册', '/smart-albums', 'sparkles'));
      if (state.features.trash) libraryItems.push(buildNavItem('回收站', '/trash', 'trash'));
      libraryItems.push(buildNavItem('探索', '/explore/recent', 'grid'));
      if (state.features.tags) libraryItems.push(buildNavItem('标签', '/explore/tags', 'tag'));
      if (state.features.search) libraryItems.push(buildNavItem('高级搜索', '/search/images', 'search'));

      const toolsItems = [];
      if (state.features.share_links) toolsItems.push(buildNavItem('分享管理', '/shares', 'link'));
      if (state.features.api_v1 || state.features.api_keys) toolsItems.push(buildNavItem('API 密钥', '/api-v1', 'code'));
      toolsItems.push(buildNavItem('嵌入插件', '/plugin', 'plug'));

      const adminItems = [
        buildNavItem('个人设置', '/settings/profile', 'settings'),
      ];
      if (state.features.management && ['admin', 'manager'].includes(state.user.role)) {
        adminItems.push(buildNavItem('站点管理', '/manage', 'shield'));
      }

      for (const group of [
        buildNavGroup('图库', libraryItems),
        buildNavGroup('协作与工具', toolsItems),
        buildNavGroup('治理与设置', adminItems),
      ]) {
        if (group) nodes.push(group);
      }

      const footer = el('div', 'pg-nav-footer');
      if (existingLang) footer.append(existingLang);
      if (typeof openShortcutsDialog === 'function') {
        const shortcutBtn = el('button', 'pg-nav-item pg-shortcuts-trigger');
        shortcutBtn.type = 'button';
        shortcutBtn.id = 'sidebar-shortcuts-btn';
        shortcutBtn.title = `${t('键盘快捷键速查')} (?)`;
        shortcutBtn.setAttribute('aria-label', `${t('键盘快捷键速查')} (?)`);
        const sIcon = el('span', 'menu-icon');
        sIcon.setAttribute('aria-hidden', 'true');
        sIcon.textContent = '?';
        const sText = el('span', '', t('快捷键速查'));
        sText.dataset.i18n = '快捷键速查';
        shortcutBtn.append(sIcon, sText);
        shortcutBtn.addEventListener('click', () => {
          setDrawerOpen(false);
          openShortcutsDialog();
        });
        footer.append(shortcutBtn);
      }

      const accountList = el('ul', 'pg-nav-list pg-nav-drawer-only');
      accountList.append(buildNavItem('个人主页', profilePath(state.user.username), 'user', { drawerOnly: true }));

      const logoutLi = el('li', 'pg-nav-drawer-only');
      const logoutBtn = el('button', 'pg-nav-item');
      logoutBtn.type = 'button';
      const logoutIcon = el('span', 'menu-icon');
      logoutIcon.setAttribute('aria-hidden', 'true');
      logoutIcon.append(navIcon('logout'));
      const logoutText = el('span', '', t('退出'));
      logoutText.dataset.i18n = '退出';
      logoutBtn.append(logoutIcon, logoutText);
      logoutBtn.addEventListener('click', () => {
        setDrawerOpen(false);
        logoutUser();
      });
      logoutLi.append(logoutBtn);
      accountList.append(logoutLi);

      footer.append(accountList);
      nodes.push(footer);
    } else {
      const browseItems = [
        buildNavItem('首页', '/', 'grid'),
        buildNavItem('最新图片', '/explore/recent', 'image'),
      ];
      if (state.features.timeline) browseItems.push(buildNavItem('时间轴', '/timeline', 'timeline'));
      if (state.features.albums) browseItems.push(buildNavItem('相册', '/explore/albums', 'folder'));
      if (state.features.search) browseItems.push(buildNavItem('搜索', '/search/images', 'search'));

      const guestGroup = buildNavGroup('探索', browseItems);
      if (guestGroup) nodes.push(guestGroup);

      const extraItems = [
        buildNavItem('API', '/api-v1', 'code', { i18n: false }),
        buildNavItem('插件', '/plugin', 'plug'),
      ];
      if (state.site?.consent?.enabled) extraItems.push(buildNavItem('访问确认', '/consent', 'consent'));
      if (state.features.accounts) {
        extraItems.push(buildNavItem('登录', '/login', 'login'));
        extraItems.push(buildNavItem('注册', '/signup', 'signup'));
      }
      const extraGroup = buildNavGroup('协作与工具', extraItems);
      if (extraGroup) nodes.push(extraGroup);

      const footer = el('div', 'pg-nav-footer');
      if (existingLang) footer.append(existingLang);
      if (typeof openShortcutsDialog === 'function') {
        const shortcutBtn = el('button', 'pg-nav-item pg-shortcuts-trigger');
        shortcutBtn.type = 'button';
        shortcutBtn.id = 'sidebar-shortcuts-btn';
        shortcutBtn.title = `${t('键盘快捷键速查')} (?)`;
        shortcutBtn.setAttribute('aria-label', `${t('键盘快捷键速查')} (?)`);
        const sIcon = el('span', 'menu-icon');
        sIcon.setAttribute('aria-hidden', 'true');
        sIcon.textContent = '?';
        const sText = el('span', '', t('快捷键速查'));
        sText.dataset.i18n = '快捷键速查';
        shortcutBtn.append(sIcon, sText);
        shortcutBtn.addEventListener('click', () => {
          setDrawerOpen(false);
          openShortcutsDialog();
        });
        footer.append(shortcutBtn);
      }
      nodes.push(footer);
    }

    menu.replaceChildren(...nodes);
    updateActive();
    syncBodyAndAria();
  }

  function viewBreadcrumbLabel(path) {
    if (path === '/mine') return new URLSearchParams(location.search).get('favorite') === '1' ? t('我的收藏') : t('全部图片');
    if (path === '/timeline') return t('时间轴');
    if (path === '/map') return t('足迹地图');
    if (path === '/albums') return t('相册');
    if (path === '/smart-albums' || path.startsWith('/smart-album/')) return t('智能相册');
    if (path === '/trash') return t('回收站');
    if (path === '/shares' || path === '/settings/shares') return t('分享管理');
    if (path === '/upload') return t('上传');
    if (path.startsWith('/explore/tags') || path.startsWith('/tag/')) return t('标签');
    if (path.startsWith('/explore/categories') || path.startsWith('/category/')) return t('分类');
    if (path.startsWith('/explore/albums')) return t('相册');
    if (path.startsWith('/explore')) return t('探索');
    if (path.startsWith('/search/')) return t('高级搜索');
    if (path.startsWith('/settings/api') || path === '/api-v1') return t('API 密钥');
    if (path === '/plugin') return t('嵌入插件');
    if (path.startsWith('/settings/')) return t('个人设置');
    if (path.startsWith('/manage')) return t('站点管理');
    if (path.startsWith('/album/') && state.album?.title) return state.album.title;
    if (path.startsWith('/user/')) {
      const own = state.user && path === profilePath(state.user.username);
      const ownAlbums = state.user && path === profilePath(state.user.username, true);
      if (own) return t('全部图片');
      if (ownAlbums) return t('相册');
      return t('个人主页');
    }
    return state.site?.name || 'PageNest Gallery';
  }

  function updateActive() {
    const here = canonicalHere().replace(/\/$/, '') || '/';
    const hereQuery = new URLSearchParams(location.search);
    const viewingFavorites = hereQuery.get('favorite') === '1';
    const ownProfile = state.user ? profilePath(state.user.username) : null;
    const ownAlbums = state.user ? profilePath(state.user.username, true) : null;

    for (const link of $$('#site-menu a[data-route], #explore-menu a[data-route]')) {
      const linkUrl = new URL(link.href);
      const target = canonicalPath(linkUrl.pathname, state.site).replace(/\/$/, '') || '/';
      const targetFav = linkUrl.searchParams.get('favorite') === '1';
      let active = target === here && targetFav === viewingFavorites;
      if (link.closest('.pg-nav-drawer-only') && ownProfile && here === ownProfile) {
        active = false;
      } else if (!active && link.closest('#site-menu')) {
        if (target === '/mine' && ownProfile && here === ownProfile && targetFav === viewingFavorites) active = true;
        else if (target === '/albums' && ownAlbums && here === ownAlbums) active = true;
        else if (target === '/smart-albums' && here.startsWith('/smart-album/')) active = true;
        else if (target === '/settings/profile' && here.startsWith('/settings/') && here !== '/settings/api' && here !== '/settings/shares') active = true;
        else if (target === '/manage' && here.startsWith('/manage')) active = true;
        else if (target === '/shares' && here === '/settings/shares') active = true;
        else if (target === '/api-v1' && here === '/settings/api') active = true;
        else if (target === '/search/images' && here.startsWith('/search/')) active = true;
        else if (target === '/explore/recent' && (here === '/explore' || (here === '/' && state.site?.home_mode !== 'landing'))) active = true;
      }
      link.classList.toggle('current', active);
      if (active) link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    }

    const titleNode = $('#topbar-view-title');
    if (titleNode) {
      titleNode.textContent = viewBreadcrumbLabel(here);
    }
    syncBodyAndAria();
  }

  function bindEvents({ closeAccountMenu, setExploreOpen, setSearchOpen, isEditingTarget }) {
    $('#top-left-toggle')?.addEventListener('click', (event) => {
      event.stopPropagation();
      closeAccountMenu();
      setSearchOpen(false);
      setExploreOpen(false);
      togglePrimaryNav();
    });

    $('#site-menu-backdrop')?.addEventListener('click', () => setDrawerOpen(false, true));

    const menu = $('#site-menu');
    if (menu) {
      menu.addEventListener('touchstart', (event) => {
        if (isDesktopRailMode() || !drawerOpen || event.touches.length !== 1) return;
        touchStartX = event.touches[0].clientX;
        touchStartY = event.touches[0].clientY;
      }, { passive: true });
      menu.addEventListener('touchend', (event) => {
        if (touchStartX === null || touchStartY === null || !event.changedTouches.length) return;
        const dx = event.changedTouches[0].clientX - touchStartX;
        const dy = event.changedTouches[0].clientY - touchStartY;
        touchStartX = null;
        touchStartY = null;
        if (dx < -48 && Math.abs(dx) > Math.abs(dy) * 1.4) {
          setDrawerOpen(false, true);
        }
      }, { passive: true });
    }

    document.addEventListener('keydown', (event) => {
      const path = canonicalHere().replace(/\/$/, '') || '/';
      const blockedSurface = document.body.classList.contains('page-auth') || path === '/consent';
      if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'k') {
        if (blockedSurface) return;
        const palette = $('#command-palette-dialog');
        const paletteOpen = Boolean(palette?.open);
        const otherOpenDialogs = $$('dialog[open]').some((dialog) => dialog.id !== 'command-palette-dialog');
        if (otherOpenDialogs) return;
        if (!paletteOpen && isEditingTarget(event.target)) return;
        event.preventDefault();
        closeAccountMenu();
        setExploreOpen(false);
        setDrawerOpen(false);
        if (typeof openCommandPalette === 'function') openCommandPalette();
        else setSearchOpen(true);
        return;
      }
      if (event.key === '/' && !event.metaKey && !event.ctrlKey && !event.altKey && !isEditingTarget(event.target)) {
        if (!state.features.search || blockedSurface || $$('dialog[open]').length) return;
        event.preventDefault();
        closeAccountMenu();
        setExploreOpen(false);
        setDrawerOpen(false);
        if (typeof openCommandPalette === 'function') openCommandPalette();
        else setSearchOpen(true);
      }
    });

    preferences?.subscribeKey?.('sidebarCollapsed', (nextCollapsed) => {
      collapsed = Boolean(nextCollapsed);
      syncBodyAndAria();
    });

    if (typeof desktopMQ.addEventListener === 'function') {
      desktopMQ.addEventListener('change', syncBodyAndAria);
    }
  }

  return {
    renderMenu,
    updateActive,
    sync: syncBodyAndAria,
    setDrawerOpen,
    setSidebarCollapsed,
    toggleSidebar,
    canCollapseSidebar: () => isDesktopRailMode(),
    isDrawerOpen: () => !isDesktopRailMode() && drawerOpen,
    bindEvents,
  };
}

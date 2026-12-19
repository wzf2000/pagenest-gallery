// Global ⌘K / Ctrl+K command palette and live debounced search across images, albums, and quick actions.

import { COPY_FORMAT_OPTIONS } from './preferences.js';

function iconSvg(name) {
  const paths = {
    search: ['M21 21l-5-5', 'M18 10a8 8 0 1 1-16 0 8 8 0 0 1 16 0'],
    upload: ['M12 16V4', 'm8 8 4-4 4 4', 'M4 15v5h16v-5'],
    folder: ['M3 7a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v9H3V7Z'],
    sun: ['M12 2v2', 'M12 20v2', 'M2 12h2', 'M20 12h2', 'M5 5l1.5 1.5', 'M17.5 17.5 19 19', 'M5 19l1.5-1.5', 'M17.5 6.5 19 5', 'M12 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8Z'],
    moon: ['M20 13a8 8 0 0 1-9-9 8 8 0 1 0 9 9Z'],
    copy: ['M9 9h11v11H9z', 'M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1'],
    grid: ['M3 3h7v7H3z', 'M14 3h7v7h-7z', 'M3 14h7v7H3z', 'M14 14h7v7h-7z'],
    sidebar: ['M3 4h18v16H3z', 'M9 4v16'],
    image: ['M3 5h18v14H3z', 'm3 15 5-5 5 6 3-3 5 5', 'M16 8h.01'],
    settings: ['M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z', 'M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z'],
    shield: ['M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z'],
    trash: ['M3 6h18', 'M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2', 'M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6', 'M10 11v6', 'M14 11v6'],
    database: ['M4 6c0 1.66 3.58 3 8 3s8-1.34 8-3-3.58-3-8-3-8 1.34-8 3Z', 'M4 6v6c0 1.66 3.58 3 8 3s8-1.34 8-3V6', 'M4 12v6c0 1.66 3.58 3 8 3s8-1.34 8-3v-6'],
    arrow: ['M5 12h14', 'm13 6 6 6-6 6'],
    close: ['M18 6 6 18', 'm6 6 12 12'],
    play: ['M8 5l11 7-11 7Z'],
    timeline: ['M3 5h18v14H3z', 'M8 2v4', 'M16 2v4', 'M3 10h18', 'M8 14h3', 'M13 14h3'],
    link: ['M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71', 'M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71'],
    webhook: ['M18 16.98h-5.99c-1.1 0-1.95.94-2.48 1.9A4 4 0 0 1 2 17c.01-.7.2-1.4.57-2', 'm6 17 3.13-5.78c.53-.97.1-2.18-.5-3.1a4 4 0 1 1 6.89-4.06', 'm12 6 3.13 5.73C15.66 12.7 16.9 13 18 13a4 4 0 0 1 0 8'],
    sparkles: ['m12 3-1.9 5.8a2 2 0 0 1-1.3 1.3L3 12l5.8 1.9a2 2 0 0 1 1.3 1.3L12 21l1.9-5.8a2 2 0 0 1 1.3-1.3L21 12l-5.8-1.9a2 2 0 0 1-1.3-1.3Z'],
    map: ['M12 21s-6-5.2-6-10a6 6 0 1 1 12 0c0 4.8-6 10-6 10Z', 'M12 13a2 2 0 1 0 0-4 2 2 0 0 0 0 4Z'],
    chart: ['M3 3v18h18', 'M7 16v-4', 'M12 16V8', 'M17 16v-6'],
    activity: ['M22 12h-4l-3 9L9 3l-3 9H2'],
    monitor: ['M3 4h18a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1Z', 'M8 21h8', 'M12 17v4'],
  };
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  for (const [k, v] of Object.entries({
    viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
    'stroke-width': '1.75', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true',
  })) {
    svg.setAttribute(k, v);
  }
  for (const d of paths[name] || paths.search) {
    const path = document.createElementNS(svg.namespaceURI, 'path');
    path.setAttribute('d', d);
    svg.append(path);
  }
  return svg;
}

function safeMediaURL(value) {
  if (typeof value !== 'string' || !value) return null;
  try {
    const url = new URL(value, location.origin);
    return url.origin === location.origin && ['http:', 'https:'].includes(url.protocol) ? url.href : null;
  } catch {
    return null;
  }
}

function dedupeById(primaryItems = [], secondaryItems = [], limit = 6) {
  const seen = new Set();
  const out = [];
  for (const list of [primaryItems, secondaryItems]) {
    for (const item of list || []) {
      if (!item || typeof item.id !== 'string' || seen.has(item.id)) continue;
      seen.add(item.id);
      out.push(item);
      if (out.length >= limit) return out;
    }
  }
  return out;
}

export function createCommandPalette({
  state,
  preferences,
  shellNav,
  t,
  el,
  $,
  api,
  notify,
  bytes,
  navigate,
  imageViewerPath,
  canUpload,
  openUpload,
  openAlbumForm,
  openShortcutsDialog,
  toggleTheme,
  applyGridMode,
}) {
  let dialog = null;
  let input = null;
  let clearBtn = null;
  let listNode = null;
  let statusNode = null;
  let footerLink = null;

  let opener = null;
  let query = '';
  let loading = false;
  let searchHint = '';
  let imageResults = [];
  let albumResults = [];
  let flatEntries = [];
  let activeIndex = 0;
  let debounceTimer = 0;
  let searchController = null;
  let searchSeq = 0;
  let suppressFocusRestore = false;
  let pointerMoved = false;

  function ensureDialog() {
    if (dialog && dialog.isConnected) return dialog;
    dialog = $('#command-palette-dialog');
    if (!dialog) {
      dialog = el('dialog', 'modal command-palette-dialog');
      dialog.id = 'command-palette-dialog';
      document.body.append(dialog);
    }
    dialog.className = 'modal command-palette-dialog';
    dialog.setAttribute('closedby', 'any');
    dialog.setAttribute('aria-labelledby', 'command-palette-title');
    dialog.setAttribute('aria-modal', 'true');

    if (!dialog.dataset.paletteMounted) {
      dialog.dataset.paletteMounted = 'true';
      buildStructure();
      bindDialogEvents();
    }
    return dialog;
  }

  function buildStructure() {
    const title = el('h1', 'screen-reader-only', t('命令面板与快速搜索'));
    title.id = 'command-palette-title';
    title.dataset.i18n = '命令面板与快速搜索';

    const head = el('div', 'pg-palette-head');
    const leadIcon = el('span', 'pg-palette-lead-icon');
    leadIcon.setAttribute('aria-hidden', 'true');
    leadIcon.append(iconSvg('search'));

    input = el('input', 'pg-palette-input');
    input.id = 'command-palette-input';
    input.type = 'text';
    input.setAttribute('inputmode', 'search');
    input.autocomplete = 'off';
    input.autocorrect = 'off';
    input.autocapitalize = 'none';
    input.spellcheck = false;
    input.setAttribute('enterkeyhint', 'go');
    input.setAttribute('role', 'combobox');
    input.setAttribute('aria-autocomplete', 'list');
    input.setAttribute('aria-expanded', 'true');
    input.setAttribute('aria-controls', 'command-palette-list');
    input.placeholder = t('搜索图片、相册，或输入命令…');
    input.dataset.i18nPlaceholder = '搜索图片、相册，或输入命令…';
    input.setAttribute('aria-label', t('搜索图片、相册或命令'));
    input.dataset.i18nAria = '搜索图片、相册或命令';

    clearBtn = el('button', 'pg-palette-clear');
    clearBtn.type = 'button';
    clearBtn.hidden = true;
    clearBtn.setAttribute('aria-label', t('清空输入'));
    clearBtn.dataset.i18nAria = '清空输入';
    const clearLabel = el('span', '', t('清空'));
    clearLabel.dataset.i18n = '清空';
    clearBtn.append(clearLabel);

    const closeBtn = el('button', 'close-button pg-palette-close');
    closeBtn.type = 'button';
    closeBtn.setAttribute('aria-label', t('关闭命令面板'));
    closeBtn.dataset.i18nAria = '关闭命令面板';
    closeBtn.append(iconSvg('close'));

    head.append(leadIcon, input, clearBtn, closeBtn);

    const body = el('div', 'pg-palette-body');
    statusNode = el('div', 'pg-palette-status screen-reader-only');
    statusNode.setAttribute('role', 'status');
    statusNode.setAttribute('aria-live', 'polite');

    listNode = el('div', 'pg-palette-list');
    listNode.id = 'command-palette-list';
    listNode.setAttribute('role', 'listbox');
    listNode.setAttribute('aria-label', t('搜索结果与快捷命令'));

    body.append(statusNode, listNode);

    const footer = el('div', 'pg-palette-footer');
    const hints = el('div', 'pg-palette-hints');
    const hintText = el('span', 'muted');
    const kUp = el('kbd', '', '↑');
    const kDown = el('kbd', '', '↓');
    const kEnter = el('kbd', '', 'Enter');
    const kEsc = el('kbd', '', 'Esc');
    hintText.append(
      kUp, kDown, document.createTextNode(' ' + t('选择') + ' · '),
      kEnter, document.createTextNode(' ' + t('执行') + ' · '),
      kEsc, document.createTextNode(' ' + t('关闭')),
    );
    hints.append(hintText);

    footerLink = el('button', 'button ghost small pg-palette-advanced');
    footerLink.type = 'button';
    const footerLinkText = el('span', '', t('高级搜索'));
    footerLinkText.dataset.i18n = '高级搜索';
    footerLink.append(footerLinkText, iconSvg('arrow'));
    footerLink.addEventListener('click', () => {
      const target = buildAdvancedSearchPath(query.trim());
      close({ restoreFocus: false });
      navigate(target);
    });

    footer.append(hints, footerLink);
    dialog.replaceChildren(title, head, body, footer);

    clearBtn.addEventListener('click', () => {
      input.value = '';
      handleQueryChange('');
      input.focus({ preventScroll: true });
    });

    closeBtn.addEventListener('click', () => close({ restoreFocus: true }));
  }

  function bindDialogEvents() {
    dialog.addEventListener('cancel', (event) => {
      event.preventDefault();
      close({ restoreFocus: true });
    });

    dialog.addEventListener('close', cleanupAfterClose);

    // Safari fallback for light-dismiss when HTMLDialogElement.prototype.closedBy is absent.
    if (typeof HTMLDialogElement !== 'undefined' && !('closedBy' in HTMLDialogElement.prototype)) {
      let pressedOutside = false;
      const isOutside = (event) => {
        const rect = dialog.getBoundingClientRect();
        return event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom;
      };
      dialog.addEventListener('pointerdown', (event) => {
        pressedOutside = event.target === dialog && isOutside(event);
      });
      dialog.addEventListener('pointerup', (event) => {
        if (pressedOutside && event.target === dialog && isOutside(event)) {
          close({ restoreFocus: true });
        }
        pressedOutside = false;
      });
    }

    listNode.addEventListener('pointermove', () => {
      pointerMoved = true;
    });

    input.addEventListener('input', () => {
      handleQueryChange(input.value);
    });

    dialog.addEventListener('keydown', (event) => {
      if (event.isComposing || event.keyCode === 229) return;

      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        close({ restoreFocus: true });
        return;
      }

      if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        event.stopPropagation();
        close({ restoreFocus: true });
        return;
      }

      if (event.key === 'ArrowDown') {
        if (!flatEntries.length) return;
        event.preventDefault();
        pointerMoved = false;
        setActiveIndex((activeIndex + 1) % flatEntries.length);
        return;
      }

      if (event.key === 'ArrowUp') {
        if (!flatEntries.length) return;
        event.preventDefault();
        pointerMoved = false;
        setActiveIndex((activeIndex - 1 + flatEntries.length) % flatEntries.length);
        return;
      }

      if (event.key === 'Enter') {
        if (document.activeElement !== input && document.activeElement instanceof HTMLButtonElement) {
          return;
        }
        event.preventDefault();
        if (flatEntries[activeIndex]) {
          executeEntry(flatEntries[activeIndex]);
        } else if (query.trim() && state.features.search !== false) {
          const target = buildAdvancedSearchPath(query.trim());
          close({ restoreFocus: false });
          navigate(target);
        }
      }
    });
  }

  function buildAdvancedSearchPath(q) {
    return '/search/images' + (q ? '?q=' + encodeURIComponent(q) : '');
  }

  function formatLabel(id) {
    return COPY_FORMAT_OPTIONS.find((item) => item.id === id)?.label || id;
  }

  function buildCommands() {
    const isDark = document.documentElement.dataset.theme === 'dark';
    const currentGrid = preferences.getGridMode();
    const currentFormat = preferences.getCopyFormat();
    const collapsed = preferences.getSidebarCollapsed();
    const commands = [];

    if (canUpload()) {
      commands.push({
        id: 'cmd-upload',
        group: 'action',
        icon: 'upload',
        title: t('上传图片'),
        subtitle: t('打开上传面板'),
        keywords: 'upload 上传 添加 传图 paste drop',
        run: () => {
          close({ restoreFocus: false });
          state.uploadReturnPath = location.pathname + location.search;
          openUpload().catch((error) => notify(error.message, 'error'));
        },
      });
    }

    if (state.user && state.features.albums) {
      commands.push({
        id: 'cmd-new-album',
        group: 'action',
        icon: 'folder',
        title: t('新建相册'),
        subtitle: t('创建新的整理相册'),
        keywords: 'new create album 新建 创建 相册',
        run: () => {
          close({ restoreFocus: false });
          openAlbumForm().catch((error) => notify(error.message, 'error'));
        },
      });
    }

    commands.push({
      id: 'cmd-theme',
      group: 'action',
      icon: isDark ? 'sun' : 'moon',
      title: isDark ? t('切换到浅色主题') : t('切换到深色主题'),
      subtitle: isDark ? t('暖纸松林浅色界面') : t('岩板松低疲劳深色界面'),
      badge: isDark ? t('深色') : t('浅色'),
      keywords: 'theme dark light appearance 主题 浅色 深色 夜间 日间',
      run: () => {
        toggleTheme();
        const nextDark = document.documentElement.dataset.theme === 'dark';
        close({ restoreFocus: true });
        notify(nextDark ? t('已切换到深色主题') : t('已切换到浅色主题'));
      },
    });

    const nextGrid = currentGrid === 'justified' ? 'square' : 'justified';
    commands.push({
      id: 'cmd-grid-mode',
      group: 'action',
      icon: 'grid',
      title: currentGrid === 'justified' ? t('切换图片墙为方形网格') : t('切换图片墙为自然拼图流'),
      subtitle: currentGrid === 'justified' ? t('当前：自然布局（等高拼图）') : t('当前：方形布局（1:1 网格）'),
      badge: currentGrid === 'justified' ? t('自然') : t('方形'),
      keywords: 'layout grid wall justified square natural 布局 图片墙 自然 方形 拼图 网格',
      run: () => {
        applyGridMode(nextGrid);
        close({ restoreFocus: true });
        notify(nextGrid === 'justified' ? t('已切换为自然布局') : t('已切换为方形布局'));
      },
    });

    if (typeof openShortcutsDialog === 'function') {
      commands.push({
        id: 'cmd-shortcuts',
        group: 'action',
        icon: 'settings',
        title: t('键盘快捷键速查'),
        subtitle: t('查看全局、图库与灯箱快捷键'),
        badge: '?',
        keywords: 'shortcut hotkey keyboard help ? 快捷键 帮助 键盘',
        run: () => {
          close({ restoreFocus: false });
          openShortcutsDialog();
        },
      });
    }

    if (shellNav?.canCollapseSidebar?.()) {
      commands.push({
        id: 'cmd-sidebar',
        group: 'action',
        icon: 'sidebar',
        title: collapsed ? t('展开侧边栏') : t('折叠侧边栏'),
        subtitle: t('切换工作台左侧导航栏'),
        badge: collapsed ? t('已折叠') : t('已展开'),
        keywords: 'sidebar nav collapse expand 侧栏 侧边栏 导航 折叠 展开 收起',
        run: () => {
          const nextCollapsed = shellNav.toggleSidebar();
          close({ restoreFocus: true });
          notify(nextCollapsed ? t('侧边栏已折叠') : t('侧边栏已展开'));
        },
      });
    }

    for (const option of COPY_FORMAT_OPTIONS) {
      const active = currentFormat === option.id;
      commands.push({
        id: `cmd-copy-format-${option.id}`,
        group: 'format',
        icon: 'copy',
        title: `${t('默认复制格式')}：${option.label}`,
        subtitle: active ? t('当前默认一键复制格式') : t('设为卡片一键复制默认格式'),
        badge: active ? t('当前') : option.short,
        active,
        keywords: `copy format default ${option.id} ${option.short} ${option.label} 复制 格式 默认`,
        run: () => {
          preferences.setCopyFormat(option.id);
          close({ restoreFocus: true });
          notify(`${t('默认复制格式已设为')} ${option.label}`);
        },
      });
    }

    const navRoutes = [
      {
        id: 'nav-images',
        title: state.user ? t('全部图片') : t('最新图片'),
        subtitle: state.user ? '/mine' : '/explore/recent',
        path: state.user ? '/mine' : '/explore/recent',
        icon: 'image',
        keywords: 'images gallery mine explore 图片 全部 最新 图库',
      },
    ];
    if (state.features.timeline) {
      navRoutes.push({
        id: 'nav-timeline',
        title: t('时间轴'),
        subtitle: '/timeline',
        path: '/timeline',
        icon: 'timeline',
        keywords: 'timeline history date capture 时间轴 时间线 拍摄时间',
      });
    }
    if (state.user && state.features.photo_map !== false) {
      navRoutes.push({
        id: 'nav-map',
        title: t('足迹地图'),
        subtitle: '/map',
        path: '/map',
        icon: 'map',
        keywords: 'map gps location footprints travel 地图 足迹 位置 经纬度',
      });
    }
    if (state.features.albums) {
      navRoutes.push({
        id: 'nav-albums',
        title: state.user ? t('我的相册') : t('相册'),
        subtitle: state.user ? '/albums' : '/explore/albums',
        path: state.user ? '/albums' : '/explore/albums',
        icon: 'folder',
        keywords: 'albums collection 相册',
      });
    }
    if (state.user) {
      navRoutes.push({
        id: 'nav-favorites',
        title: t('我的收藏'),
        subtitle: '/mine?favorite=1',
        path: '/mine?favorite=1',
        icon: 'sparkles',
        keywords: 'favorite star bookmark 收藏 星标 喜欢',
      });
    }
    if (state.features.smart_albums !== false && state.features.search !== false) {
      navRoutes.push({
        id: 'nav-smart-albums',
        title: t('智能相册'),
        subtitle: '/smart-albums',
        path: '/smart-albums',
        icon: 'sparkles',
        keywords: 'smart album dynamic filter 智能相册 动态相册',
      });
    }
    if (state.features.search !== false) {
      navRoutes.push({
        id: 'nav-search',
        title: t('高级搜索'),
        subtitle: '/search/images',
        path: '/search/images',
        icon: 'search',
        keywords: 'search filter query 搜索 高级搜索',
      });
    }
    if (state.user) {
      if (state.features.trash) {
        navRoutes.push({
          id: 'nav-trash',
          title: t('回收站'),
          subtitle: '/trash',
          path: '/trash',
          icon: 'trash',
          keywords: 'trash recycle bin restore 回收站 还原 删除',
        });
      }
      if (state.features.share_links) {
        navRoutes.push({
          id: 'nav-shares',
          title: t('分享管理'),
          subtitle: '/shares',
          path: '/shares',
          icon: 'link',
          keywords: 'shares link token revoke 分享 链接 外链 撤销',
        });
      }
      navRoutes.push({
        id: 'nav-stats',
        title: t('摄影统计'),
        subtitle: '/settings/stats',
        path: '/settings/stats',
        icon: 'chart',
        keywords: 'stats analytics camera exif gear iso focal aperture 统计 摄影 器材 焦段 光圈',
      });
      navRoutes.push({
        id: 'nav-storage',
        title: t('存储与配额'),
        subtitle: '/settings/storage',
        path: '/settings/storage',
        icon: 'database',
        keywords: 'storage quota space duplicate 存储 配额 空间 重复',
      });
      if (state.features.accounts) {
        navRoutes.push({
          id: 'nav-sessions',
          title: t('设备与会话'),
          subtitle: '/settings/sessions',
          path: '/settings/sessions',
          icon: 'monitor',
          keywords: 'sessions devices logout revoke api keys 设备 会话 下线 退出 登录 安全',
        });
      }
      navRoutes.push({
        id: 'nav-settings',
        title: t('个人设置'),
        subtitle: '/settings/profile',
        path: '/settings/profile',
        icon: 'settings',
        keywords: 'settings profile preferences account 设置 个人',
      });
      if (state.features.management && ['admin', 'manager'].includes(state.user.role)) {
        navRoutes.push({
          id: 'nav-manage',
          title: t('站点管理'),
          subtitle: '/manage',
          path: '/manage',
          icon: 'shield',
          keywords: 'manage admin moderation 管理 审核',
        });
        if (state.user.role === 'admin') {
          navRoutes.push({
            id: 'nav-diagnostics',
            title: t('系统诊断'),
            subtitle: '/manage/diagnostics',
            path: '/manage/diagnostics',
            icon: 'activity',
            keywords: 'diagnostics health queue sqlite disk php 诊断 健康 队列 数据库 磁盘 自检',
          });
        }
        if (state.user.role === 'admin' && state.features.webhooks) {
          navRoutes.push({
            id: 'nav-webhooks',
            title: t('Webhook 通知'),
            subtitle: '/manage/webhooks',
            path: '/manage/webhooks',
            icon: 'webhook',
            keywords: 'webhook feishu telegram discord notify 推送 通知 飞书',
          });
        }
        if (state.user.role === 'admin' && state.features.ai_tagging) {
          navRoutes.push({
            id: 'nav-ai',
            title: t('AI 识图与 OCR'),
            subtitle: '/manage/ai',
            path: '/manage/ai',
            icon: 'sparkles',
            keywords: 'ai vision ocr caption tag 识图 识别 文字',
          });
        }
      }
    }

    for (const nav of navRoutes) {
      commands.push({
        id: nav.id,
        group: 'nav',
        icon: nav.icon,
        title: nav.title,
        subtitle: nav.subtitle,
        keywords: nav.keywords,
        run: () => {
          close({ restoreFocus: false });
          navigate(nav.path);
        },
      });
    }

    return commands;
  }

  function matchScore(command, terms) {
    if (!terms.length) return 1;
    const haystack = `${command.title} ${command.subtitle || ''} ${command.keywords || ''}`.toLowerCase();
    let score = 0;
    for (const term of terms) {
      if (!haystack.includes(term)) return 0;
      if (command.title.toLowerCase().includes(term)) score += 3;
      else score += 1;
    }
    return score;
  }

  function handleQueryChange(next) {
    query = next;
    clearBtn.hidden = !query;
    clearTimeout(debounceTimer);
    searchController?.abort();
    searchController = null;
    searchHint = '';
    searchSeq++;

    const trimmed = query.trim();
    if (!trimmed) {
      loading = false;
      imageResults = [];
      albumResults = [];
      activeIndex = 0;
      renderList();
      return;
    }

    const searchAllowed = state.features.search !== false && (!state.site?.private || Boolean(state.user));
    if (!searchAllowed) {
      loading = false;
      imageResults = [];
      albumResults = [];
      activeIndex = 0;
      renderList();
      return;
    }

    loading = true;
    activeIndex = 0;
    renderList();

    const seq = searchSeq;
    debounceTimer = setTimeout(() => {
      runLiveSearch(trimmed, seq);
    }, 180);
  }

  async function runLiveSearch(trimmed, seq) {
    const controller = new AbortController();
    searchController = controller;
    const signal = controller.signal;
    const isAuthed = Boolean(state.user);

    const fetchSearch = (params) => {
      const qs = new URLSearchParams(params);
      return api('/api/search?' + qs.toString(), { signal }).catch((error) => {
        if (error?.name === 'AbortError') throw error;
        if (error?.status === 422) return { items: [], syntaxInvalid: true };
        return { items: [], failed: true };
      });
    };

    try {
      const tasks = [
        fetchSearch({ type: 'images', q: trimmed, per_page: '6', ...(isAuthed ? { scope: 'mine' } : {}) }),
      ];
      if (isAuthed) {
        tasks.push(fetchSearch({ type: 'images', q: trimmed, per_page: '6' }));
      }
      if (state.features.albums) {
        tasks.push(fetchSearch({ type: 'albums', q: trimmed, per_page: '4', ...(isAuthed ? { scope: 'mine' } : {}) }));
        if (isAuthed) {
          tasks.push(fetchSearch({ type: 'albums', q: trimmed, per_page: '4' }));
        }
      }

      const settled = await Promise.all(tasks);
      if (seq !== searchSeq || signal.aborted || !dialog?.open) return;

      let cursor = 0;
      const mineImages = settled[cursor++];
      const pubImages = isAuthed ? settled[cursor++] : { items: [] };
      const mineAlbums = state.features.albums ? settled[cursor++] : { items: [] };
      const pubAlbums = state.features.albums && isAuthed ? settled[cursor++] : { items: [] };

      imageResults = dedupeById(mineImages.items, pubImages.items, 6);
      albumResults = dedupeById(mineAlbums.items, pubAlbums.items, 4);
      searchHint = mineImages.syntaxInvalid || pubImages.syntaxInvalid
        ? t('输入完整检索语法，或按 Enter 前往高级搜索')
        : '';
      loading = false;
      activeIndex = 0;
      renderList();
    } catch (error) {
      if (error?.name === 'AbortError' || seq !== searchSeq) return;
      loading = false;
      renderList();
    }
  }

  function renderOption(entry, index) {
    const item = el('button', 'pg-palette-item');
    item.type = 'button';
    item.tabIndex = -1;
    item.id = `pg-palette-opt-${index}`;
    item.setAttribute('role', 'option');
    const selected = index === activeIndex;
    item.setAttribute('aria-selected', String(selected));
    if (selected) item.classList.add('is-active');

    if (entry.thumbUrl) {
      const thumb = el('span', 'pg-palette-thumb');
      const img = el('img');
      img.src = entry.thumbUrl;
      img.alt = '';
      img.decoding = 'async';
      if (entry.blurred) img.classList.add('sensitive-thumbnail');
      thumb.append(img);
      if (entry.isVideo) {
        const badge = el('span', 'pg-palette-thumb-video');
        badge.setAttribute('aria-hidden', 'true');
        badge.append(iconSvg('play'));
        thumb.append(badge);
      }
      item.append(thumb);
    } else {
      const iconBox = el('span', 'pg-palette-icon');
      iconBox.setAttribute('aria-hidden', 'true');
      iconBox.append(iconSvg(entry.icon || 'search'));
      item.append(iconBox);
    }

    const copy = el('span', 'pg-palette-item-copy');
    copy.append(el('span', 'pg-palette-item-title', entry.title));
    if (entry.subtitle) {
      copy.append(el('span', 'pg-palette-item-meta', entry.subtitle));
    }
    item.append(copy);

    if (entry.badge) {
      const badge = el('span', `pg-palette-badge${entry.active ? ' is-current' : ''}`, entry.badge);
      item.append(badge);
    }

    item.addEventListener('mouseenter', () => {
      if (!pointerMoved) return;
      if (activeIndex !== index) {
        updateActiveHighlight(index, false);
      }
    });
    item.addEventListener('click', () => executeEntry(entry));
    return item;
  }

  function buildSections() {
    const trimmed = query.trim();
    const terms = trimmed ? trimmed.toLowerCase().split(/\s+/).filter(Boolean) : [];
    const allCommands = buildCommands();
    const sections = [];

    if (trimmed) {
      if (imageResults.length) {
        sections.push({
          id: 'images',
          label: t('图片'),
          entries: imageResults.map((img) => ({
            id: `img-${img.id}`,
            title: img.title || img.filename || img.id,
            subtitle: `${img.width || 0} × ${img.height || 0} · ${bytes(img.size)}`,
            thumbUrl: safeMediaURL(img.thumb_url || img.medium_url || img.url),
            blurred: Boolean(img.sensitive_blurred),
            isVideo: typeof img.mime === 'string' && img.mime.startsWith('video/'),
            icon: 'image',
            badge: t('图片'),
            run: () => {
              close({ restoreFocus: false });
              navigate(imageViewerPath(img));
            },
          })),
        });
      }

      if (albumResults.length) {
        sections.push({
          id: 'albums',
          label: t('相册'),
          entries: albumResults.map((album) => ({
            id: `alb-${album.id}`,
            title: album.title || t('相册'),
            subtitle: album.locked ? t('密码保护') : `${Number(album.image_count) || 0} ${t('张图片')}`,
            thumbUrl: safeMediaURL(album.cover_url),
            blurred: Boolean(album.cover_sensitive_blurred),
            icon: 'folder',
            badge: t('相册'),
            run: () => {
              close({ restoreFocus: false });
              navigate('/album/' + encodeURIComponent(album.id));
            },
          })),
        });
      }

      const matchedCommands = allCommands
        .map((cmd) => ({ cmd, score: matchScore(cmd, terms) }))
        .filter((pair) => pair.score > 0)
        .sort((a, b) => b.score - a.score)
        .map((pair) => pair.cmd);

      if (matchedCommands.length) {
        sections.push({
          id: 'commands',
          label: t('快捷命令'),
          entries: matchedCommands,
        });
      }

      if (state.features.search !== false) {
        sections.push({
          id: 'advanced',
          label: t('搜索'),
          entries: [{
            id: 'cmd-advanced-query',
            icon: 'search',
            title: `${t('在高级搜索中查看')} “${trimmed}”`,
            subtitle: t('支持标签、作者、尺寸与时间等组合条件'),
            badge: 'Enter',
            run: () => {
              close({ restoreFocus: false });
              navigate(buildAdvancedSearchPath(trimmed));
            },
          }],
        });
      }
      return sections;
    }

    const actions = allCommands.filter((cmd) => cmd.group === 'action');
    const formats = allCommands.filter((cmd) => cmd.group === 'format');
    const navs = allCommands.filter((cmd) => cmd.group === 'nav');

    if (actions.length) sections.push({ id: 'actions', label: t('快捷操作'), entries: actions });
    if (formats.length) sections.push({ id: 'formats', label: t('默认复制格式'), entries: formats });
    if (navs.length) sections.push({ id: 'navs', label: t('快速跳转'), entries: navs });
    return sections;
  }

  function renderList() {
    if (!listNode) return;
    const sections = buildSections();
    flatEntries = [];
    const nodes = [];

    if (loading) {
      const loadingRow = el('div', 'pg-palette-loading');
      const spinner = el('span', 'spinner');
      spinner.setAttribute('aria-hidden', 'true');
      loadingRow.append(spinner, el('span', '', t('正在搜索…')));
      nodes.push(loadingRow);
    } else if (searchHint) {
      nodes.push(el('p', 'pg-palette-hint', searchHint));
    } else if (query.trim() && !imageResults.length && !albumResults.length && state.features.search !== false) {
      nodes.push(el('p', 'pg-palette-hint', t('未找到直接匹配的图片或相册，可尝试高级搜索。')));
    }

    const totalOptions = sections.reduce((sum, sec) => sum + sec.entries.length, 0);
    if (activeIndex >= totalOptions) activeIndex = Math.max(0, totalOptions - 1);

    let optionIndex = 0;
    for (const section of sections) {
      const group = el('div', 'pg-palette-group');
      group.setAttribute('role', 'group');
      const groupTitle = el('div', 'pg-palette-group-title', section.label);
      groupTitle.id = `pg-palette-group-${section.id}`;
      group.setAttribute('aria-labelledby', groupTitle.id);
      group.append(groupTitle);

      for (const entry of section.entries) {
        flatEntries.push(entry);
        group.append(renderOption(entry, optionIndex));
        optionIndex++;
      }
      nodes.push(group);
    }

    if (!nodes.length) {
      nodes.push(el('p', 'pg-palette-empty', t('没有匹配的命令或结果')));
    }

    listNode.replaceChildren(...nodes);
    syncActiveDescendant();

    if (footerLink) {
      footerLink.hidden = state.features.search === false;
    }

    if (statusNode) {
      if (loading) statusNode.textContent = t('正在搜索…');
      else if (query.trim()) statusNode.textContent = `${imageResults.length + albumResults.length} ${t('项匹配结果')}`;
      else statusNode.textContent = '';
    }
  }

  function syncActiveDescendant() {
    const activeEl = listNode?.querySelector(`#pg-palette-opt-${activeIndex}`);
    if (activeEl) {
      input?.setAttribute('aria-activedescendant', activeEl.id);
    } else {
      input?.removeAttribute('aria-activedescendant');
    }
  }

  function updateActiveHighlight(nextIndex, scroll = true) {
    if (!flatEntries.length || !listNode) return;
    const prevEl = listNode.querySelector(`#pg-palette-opt-${activeIndex}`);
    if (prevEl) {
      prevEl.classList.remove('is-active');
      prevEl.setAttribute('aria-selected', 'false');
    }
    activeIndex = Math.max(0, Math.min(flatEntries.length - 1, nextIndex));
    const nextEl = listNode.querySelector(`#pg-palette-opt-${activeIndex}`);
    if (nextEl) {
      nextEl.classList.add('is-active');
      nextEl.setAttribute('aria-selected', 'true');
      if (scroll) nextEl.scrollIntoView({ block: 'nearest' });
    }
    syncActiveDescendant();
  }

  function setActiveIndex(nextIndex) {
    updateActiveHighlight(nextIndex, true);
  }

  function executeEntry(entry) {
    if (!entry || typeof entry.run !== 'function') return;
    entry.run();
  }

  function cleanupAfterClose() {
    clearTimeout(debounceTimer);
    debounceTimer = 0;
    searchController?.abort();
    searchController = null;
    loading = false;

    const trigger = $('#top-search-toggle');
    trigger?.setAttribute('aria-expanded', 'false');

    if (!suppressFocusRestore) {
      const target = opener && opener.isConnected ? opener : trigger;
      requestAnimationFrame(() => {
        if (!document.querySelector('dialog[open]')) {
          target?.focus?.({ preventScroll: true });
        }
      });
    }
    suppressFocusRestore = false;
    pointerMoved = false;
    opener = null;
  }

  function open({ trigger = null } = {}) {
    if (document.body.classList.contains('page-auth')) return;
    ensureDialog();
    if (dialog.open) {
      close({ restoreFocus: true });
      return;
    }

    opener = trigger || (document.activeElement instanceof HTMLElement ? document.activeElement : $('#top-search-toggle'));
    suppressFocusRestore = false;
    pointerMoved = false;
    query = '';
    loading = false;
    searchHint = '';
    imageResults = [];
    albumResults = [];
    activeIndex = 0;
    input.value = '';
    clearBtn.hidden = true;
    listNode?.setAttribute('aria-label', t('搜索结果与快捷命令'));
    renderList();

    $('#top-search-toggle')?.setAttribute('aria-expanded', 'true');
    dialog.showModal();
    input.focus({ preventScroll: true });
  }

  function close({ restoreFocus = true } = {}) {
    if (!dialog || !dialog.open) return;
    suppressFocusRestore = !restoreFocus;
    dialog.close();
  }

  return {
    open,
    close,
    isOpen: () => Boolean(dialog?.open),
  };
}

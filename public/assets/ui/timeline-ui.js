// Chronological Timeline view (/timeline): sticky YYYY 年 MM 月 headers, media filter pills,
// Justified Grid layout, 1-Click Hover Copy, batch selection ZIP export, and Lightbox 0-refetch reuse.
import { createJustifiedGrid } from './justified-grid.js';

const PER_PAGE = 24;

function formatMonthHeading(monthKey, lang) {
  const m = String(monthKey || '').match(/^(\d{4})-(\d{2})$/);
  if (!m) return monthKey || (lang === 'en' ? 'Unknown date' : '未知月份');
  if (lang === 'en') return `${m[1]} · ${m[2]}`;
  return `${m[1]} 年 ${m[2]} 月`;
}

export async function renderTimelineView(ctx, view, version) {
  const {
    state, api, el, t, makeButton, routeLink,
    imageCard, updateCardPreview, columnCount, applyGridMode,
    setGalleryContext, renderBulkToolbar, emptyState, siteTitle,
    registerCleanup, canUpload, openUpload, currentLanguage,
  } = ctx;

  const active = () => view.isConnected && state.routeVersion === version;

  if (!state.features.timeline) {
    const box = el('section', 'content-width empty-state');
    box.append(
      el('h1', '', t('时间轴功能已关闭')),
      routeLink(t(state.user ? '全部图片' : '最新图片'), state.user ? '/mine' : '/explore/recent', 'button secondary')
    );
    view.replaceChildren(box);
    siteTitle(t('时间轴'));
    return;
  }

  siteTitle(t('时间轴'));
  const params = new URLSearchParams(location.search);
  const canMine = Boolean(state.user && state.features.accounts);
  let scope = canMine ? (params.get('scope') === 'public' ? 'public' : 'mine') : 'public';
  let media = ['all', 'image', 'video', 'panorama'].includes(params.get('media')) ? params.get('media') : 'all';
  let month = /^\d{4}-\d{2}$/.test(params.get('month') || '') ? params.get('month') : '';
  let page = /^[1-9][0-9]{0,5}$/.test(params.get('page') || '') ? Number(params.get('page')) : 1;

  const root = el('div', 'pg-timeline-page');
  view.replaceChildren(root);

  const subbar = el('div', 'top-sub-bar pg-timeline-subbar');
  const header = el('div', 'content-width listing-header pg-timeline-header');
  const heading = el('h1', 'listing-title pg-timeline-title', t('时间轴'));
  header.append(heading);

  const scopeGroup = canMine ? el('div', 'view-switch pg-timeline-scope') : null;
  if (scopeGroup) {
    scopeGroup.setAttribute('role', 'group');
    scopeGroup.setAttribute('aria-label', t('内容范围'));
  }

  const mediaBar = el('div', 'pg-timeline-filters');
  mediaBar.setAttribute('role', 'group');
  mediaBar.setAttribute('aria-label', t('媒体筛选'));

  const tools = el('div', 'listing-tools pg-timeline-tools');

  const monthSelect = el('select', 'pg-timeline-month-select');
  monthSelect.id = 'timeline-month';
  monthSelect.setAttribute('aria-label', t('月份'));

  const views = el('div', 'view-switch');
  state.listingView = ctx.preferences.getGridMode();
  for (const [value, label] of [['justified', '自然'], ['square', '方形']]) {
    const isActive = state.listingView === value;
    const btn = makeButton(t(label), `ghost small${isActive ? ' active' : ''}`, () => applyGridMode(value));
    btn.dataset.viewMode = value;
    btn.setAttribute('aria-label', t(label + '布局'));
    btn.setAttribute('aria-pressed', String(isActive));
    views.append(btn);
  }

  const chooseBtn = makeButton(t('选择'), 'ghost small selection-toggle', () => {
    state.selectionMode = !state.selectionMode;
    state.selected.clear();
    renderBulkToolbar();
  });
  chooseBtn.id = 'selection-toggle';
  chooseBtn.hidden = true;

  let timelineItems = [];
  const slideBtn = makeButton(t('幻灯片放映'), 'ghost small', async () => {
    if (!timelineItems.length) return;
    try {
      const { openSlideshow } = await import('./slideshow.js');
      openSlideshow(ctx, { items: timelineItems, startIndex: 0, title: t('时间轴') });
    } catch (error) {
      ctx.notify?.(error?.message || t('无法启动幻灯片放映'), 'error');
    }
  });
  slideBtn.id = 'timeline-slideshow-btn';
  slideBtn.hidden = true;

  tools.append(monthSelect, views, slideBtn, chooseBtn);
  header.append(...(scopeGroup ? [scopeGroup] : []), mediaBar, tools);
  subbar.append(header);

  const content = el('div', 'content-width listing-content pg-timeline-content');
  const bulk = el('div', 'bulk-toolbar');
  bulk.id = 'bulk-toolbar';
  bulk.hidden = true;
  const body = el('div', 'pg-timeline-sections');
  content.append(bulk, body);
  root.append(subbar, content);

  const syncBarHeight = () => {
    if (!subbar.isConnected || !root.isConnected) return;
    root.style.setProperty('--pg-timeline-bar-height', `${Math.ceil(subbar.getBoundingClientRect().height)}px`);
  };
  let barObserver = null;
  if (typeof ResizeObserver !== 'undefined') {
    barObserver = new ResizeObserver(syncBarHeight);
    barObserver.observe(subbar);
  }
  syncBarHeight();

  const gridEngines = [];
  const clearGrids = () => {
    while (gridEngines.length) {
      gridEngines.pop()?.disconnect();
    }
  };
  registerCleanup(() => {
    clearGrids();
    barObserver?.disconnect();
  });

  function buildScopeControls() {
    if (!scopeGroup) return;
    const nodes = [];
    for (const [val, label] of [['mine', '我的图片'], ['public', '公开图库']]) {
      const isCur = scope === val;
      const btn = makeButton(t(label), `ghost small${isCur ? ' active' : ''}`, () => {
        if (scope === val) return;
        scope = val;
        month = '';
        page = 1;
        void load();
      });
      btn.setAttribute('aria-pressed', String(isCur));
      btn.dataset.scope = val;
      nodes.push(btn);
    }
    scopeGroup.replaceChildren(...nodes);
  }

  function buildMediaFilters() {
    const nodes = [];
    for (const [val, label] of [['all', '全部'], ['image', '图片'], ['video', '视频'], ['panorama', '全景']]) {
      const isCur = media === val;
      const btn = makeButton(t(label), `pg-timeline-filter-pill${isCur ? ' active' : ''}`, () => {
        if (media === val) return;
        media = val;
        month = '';
        page = 1;
        void load();
      });
      btn.setAttribute('aria-pressed', String(isCur));
      btn.dataset.media = val;
      nodes.push(btn);
    }
    mediaBar.replaceChildren(...nodes);
  }

  function syncUrl() {
    const next = new URLSearchParams();
    if (canMine && scope === 'public') next.set('scope', 'public');
    if (media !== 'all') next.set('media', media);
    if (month) next.set('month', month);
    if (page > 1) next.set('page', String(page));
    const qs = next.toString();
    const target = '/timeline' + (qs ? '?' + qs : '');
    if (location.pathname + location.search !== target) {
      history.replaceState(history.state, '', target);
    }
  }

  monthSelect.addEventListener('change', () => {
    month = monthSelect.value;
    page = 1;
    void load();
  });

  async function load() {
    if (!active()) return;
    buildScopeControls();
    buildMediaFilters();
    syncUrl();
    state.selected.clear();
    state.selectionMode = false;
    renderBulkToolbar();

    body.setAttribute('aria-busy', 'true');
    if (!body.childElementCount) {
      body.replaceChildren(el('div', 'loading', t('正在读取时间轴…')));
    }

    const qs = new URLSearchParams({
      media,
      page: String(page),
      per_page: String(PER_PAGE),
    });
    if (canMine) qs.set('scope', scope);
    if (month) qs.set('month', month);

    try {
      const data = await api('/api/timeline?' + qs.toString(), { signal: state.routeController?.signal });
      if (!active()) return;
      if (data.total > 0 && page > data.pages) {
        page = Math.max(1, Number(data.pages) || 1);
        return load();
      }
      renderData(data, qs);
    } catch (error) {
      if (!active() || error?.name === 'AbortError') return;
      clearGrids();
      const errBox = el('div', 'error-box', error?.message || t('无法读取时间轴内容。'));
      errBox.setAttribute('role', 'alert');
      const retry = makeButton(t('重试'), 'secondary small', () => { void load(); });
      body.replaceChildren(el('div', 'pg-settings-card pg-settings-card-wide', errBox, retry));
    } finally {
      body.removeAttribute('aria-busy');
      syncBarHeight();
    }
  }

  function renderData(data, qs) {
    clearGrids();
    const items = Array.isArray(data.items) ? data.items : [];
    timelineItems = items;
    slideBtn.hidden = !items.length;
    const monthsMeta = Array.isArray(data.months) ? data.months : [];
    const total = Number(data.total || 0);
    const pages = Math.max(1, Number(data.pages || 1));
    const currentPage = Math.max(1, Number(data.page || 1));
    const lang = currentLanguage();

    heading.textContent = `${t('时间轴')} (${total})`;
    heading.title = heading.textContent;

    const monthOptions = [];
    const allOpt = el('option', '', t('全部月份'));
    allOpt.value = '';
    monthOptions.push(allOpt);
    const monthCountMap = new Map();
    for (const entry of monthsMeta) {
      if (!entry?.month) continue;
      monthCountMap.set(entry.month, Number(entry.count || 0));
      const opt = el('option', '', `${formatMonthHeading(entry.month, lang)} (${entry.count})`);
      opt.value = entry.month;
      monthOptions.push(opt);
    }
    monthSelect.replaceChildren(...monthOptions);
    monthSelect.value = monthCountMap.has(month) ? month : '';

    setGalleryContext(qs, data, '/api/timeline');

    const hasOwned = items.some((item) => item.owned);
    chooseBtn.hidden = !hasOwned;
    renderBulkToolbar();

    if (!items.length) {
      const box = emptyState(t('还没有符合条件的照片'), t('更换媒体筛选条件或先上传一张图片。'));
      if (media !== 'all' || month) {
        box.append(makeButton(t('清除筛选'), 'primary', () => {
          media = 'all';
          month = '';
          page = 1;
          void load();
        }));
      } else if (canUpload()) {
        box.append(makeButton(t('上传图片'), 'primary', () => openUpload()));
      } else {
        box.append(routeLink(t('浏览最新图片'), '/explore/recent', 'button secondary'));
      }
      body.replaceChildren(box);
      return;
    }

    const groups = [];
    let currentGroup = null;
    for (const item of items) {
      const mKey = String(item.timeline_month || (item.captured_at || item.created_at || '').slice(0, 7));
      if (!currentGroup || currentGroup.month !== mKey) {
        currentGroup = { month: mKey, items: [] };
        groups.push(currentGroup);
      }
      currentGroup.items.push(item);
    }

    const fragment = document.createDocumentFragment();
    let globalIndex = 0;
    for (const group of groups) {
      const section = el('section', 'pg-timeline-section');
      section.dataset.month = group.month;

      const monthHeader = el('header', 'pg-timeline-month-header');
      const monthTitle = el('h2', 'pg-timeline-month-title', formatMonthHeading(group.month, lang));
      const totalForMonth = monthCountMap.get(group.month) ?? group.items.length;
      const monthCount = el('span', 'pg-timeline-month-count', `${totalForMonth} ${t('张')}`);
      monthHeader.append(monthTitle, monthCount);

      const grid = el('div', 'image-grid pg-timeline-grid');
      grid.dataset.view = state.listingView || 'justified';
      grid.classList.toggle('selecting', state.selectionMode);

      const cards = group.items.map((item) => imageCard(item, globalIndex++));
      grid.galleryCards = cards;
      grid.galleryColumnCount = null;
      grid.galleryPlaced = 0;

      const engine = createJustifiedGrid({
        updateCardPreview,
        getColumns: columnCount,
      });
      gridEngines.push(engine);
      grid._arrange = (opts = {}) => engine.layout(grid, opts);

      section.append(monthHeader, grid);
      fragment.append(section);
    }

    if (pages > 1) {
      const pager = el('nav', 'listing-pager pg-timeline-pager');
      pager.setAttribute('aria-label', t('分页导航'));
      if (currentPage > 1) {
        pager.append(makeButton(t('上一页'), 'secondary small', () => {
          page = currentPage - 1;
          void load();
          scrollTo({ top: 0, behavior: 'smooth' });
        }));
      }
      pager.append(el('span', 'pager-info', `${currentPage} / ${pages}`));
      if (currentPage < pages) {
        pager.append(makeButton(t('下一页'), 'secondary small', () => {
          page = currentPage + 1;
          void load();
          scrollTo({ top: 0, behavior: 'smooth' });
        }));
      }
      fragment.append(pager);
    }

    body.replaceChildren(fragment);

    for (const grid of body.querySelectorAll('.pg-timeline-grid')) {
      grid._arrange?.({ updatePreviews: true });
    }
    syncBarHeight();
  }

  await load();
}

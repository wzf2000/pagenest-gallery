// Search and entity-tag controls use the application's existing horizontal layout.
// User-controlled labels are always DOM text, never HTML.
const TYPES = [['images', '图片'], ['albums', '相册'], ['users', '用户']];
const SORTS = [['newest', '最新'], ['oldest', '最早'], ['title', '名称'], ['size', '大小']];
const COLOR_SWATCHES = [
  ['red', '#dc3030', '红色'],
  ['orange', '#eb8228', '橙色'],
  ['yellow', '#f0d232', '黄色'],
  ['green', '#3caa4b', '绿色'],
  ['teal', '#28a09b', '青色'],
  ['blue', '#2d6ee1', '蓝色'],
  ['purple', '#8746c8', '紫色'],
  ['pink', '#e669a0', '粉色'],
  ['brown', '#82502d', '棕色'],
  ['gray', '#808080', '灰色'],
  ['black', '#141414', '黑色'],
  ['white', '#f2f2f2', '白色'],
];
const validId = (value) => typeof value === 'string' && /^[a-f0-9]{20}$/.test(value);
let sequence = 0;

function replaceColorToken(rawQuery, nextColor) {
  const cleaned = String(rawQuery || '').replace(/(?:^|\s)color:(?:"[^"]*"|\S+)/gi, ' ').replace(/\s+/g, ' ').trim();
  if (!nextColor) return cleaned;
  return (cleaned ? cleaned + ' ' : '') + 'color:' + nextColor;
}

function activeColorFromQuery(rawQuery) {
  const match = String(rawQuery || '').match(/(?:^|\s)color:([a-z]+|#?[a-f0-9]{6})(?=\s|$)/i);
  return match ? match[1].toLowerCase() : '';
}

function ui(ctx) {
  const el = (tag, className = '', text = '') => {
    if (typeof ctx.el === 'function') return ctx.el(tag, className, String(text));
    const node = document.createElement(tag); node.className = className; node.textContent = String(text); return node;
  };
  const link = (label, path, className = '') => {
    if (typeof ctx.routeLink === 'function') return ctx.routeLink(label, path, className);
    const node = el('a', className, label); node.href = path; node.dataset.route = ''; return node;
  };
  const button = (label, action, className = 'secondary small') => {
    if (typeof ctx.makeButton === 'function') return ctx.makeButton(label, className, action);
    const node = el('button', 'button ' + className, label); node.type = 'button'; node.addEventListener('click', action); return node;
  };
  return { el, link, button };
}

function safeMediaURL(value) {
  if (typeof value !== 'string' || !value) return null;
  try {
    const url = new URL(value, location.origin);
    return url.origin === location.origin && ['http:', 'https:'].includes(url.protocol) ? url.href : null;
  } catch { return null; }
}

function pageURL(type, params, changes = {}) {
  const next = new URLSearchParams(params);
  for (const [name, value] of Object.entries(changes)) {
    if (value === null || value === '' || value === undefined) next.delete(name); else next.set(name, String(value));
  }
  const query = next.toString(); return '/search/' + type + (query ? '?' + query : '');
}

function gridCards(ctx, el, items, factory) {
  const grid = el('div', 'image-grid'); grid.id = 'listing-grid'; grid.dataset.view = ctx.state?.listingView === 'square' ? 'square' : 'justified';
  grid.galleryCards = items.map((item, index) => factory(item, index));
  if (typeof ctx.arrangeGrid === 'function') { ctx.arrangeGrid(grid); return grid; }
  // Match the main gallery's breakpoints without installing a global listener.
  const width = globalThis.innerWidth || 390;
  const count = width >= 2180 ? 7 : width >= 1880 ? 6 : width >= 1200 ? 5 : width >= 992 ? 4 : width >= 768 ? 3 : 1;
  grid.style.setProperty('--columns', count);
  grid.append(...grid.galleryCards); return grid;
}

function imageCard(ctx, item, index = 99) {
  if (typeof ctx.imageCard === 'function') return ctx.imageCard(item, index, { selectable: false });
  const { el, link } = ui(ctx); const card = el('article', 'image-card'); card.galleryImage = item; card.dataset.id = item.id;
  const domColor = typeof item?.dominant_color === 'string' && /^#[0-9a-f]{6}$/i.test(item.dominant_color.trim()) ? item.dominant_color.trim().toLowerCase() : null;
  const pal = Array.isArray(item?.palette) ? item.palette.filter((c) => typeof c === 'string' && /^#[0-9a-f]{6}$/i.test(c.trim())).map((c) => c.trim().toLowerCase()) : [];
  if (pal.length >= 2) { card.dataset.lqip = 'palette'; card.style.backgroundColor = pal[0]; card.style.backgroundImage = `linear-gradient(135deg, ${pal[0]}, ${pal[1]})`; }
  else if (domColor || pal[0]) { card.dataset.lqip = 'solid'; card.style.backgroundColor = domColor || pal[0]; }
  const title = item.title || item.filename || '图片';
  const target = link('', '/image/' + encodeURIComponent(item.id), 'image-card-link');
  const source = safeMediaURL(item.medium_url || item.thumb_url || item.url);
  if (source) {
    const image = el('img'); if (typeof ctx.arrangeGrid !== 'function') image.src = source; image.alt = title; image.loading = 'lazy'; image.decoding = 'async';
    if (Number.isFinite(Number(item.width)) && Number(item.width) > 0) image.width = Number(item.width);
    if (Number.isFinite(Number(item.height)) && Number(item.height) > 0) image.height = Number(item.height);
    target.append(image);
  }
  const overlay = el('div', 'image-overlay'); overlay.append(el('strong', 'image-card-title', title));
  const size = typeof ctx.bytes === 'function' ? ctx.bytes(Number(item.size) || 0) : `${Number(item.size) || 0} 字节`;
  overlay.append(el('span', 'image-card-meta', `${Number(item.width) || 0} × ${Number(item.height) || 0} · ${size}`));
  target.append(overlay); card.append(target); if (typeof ctx.mountPreviewRecovery === 'function') { const photo = target.querySelector('img'); if (photo) ctx.mountPreviewRecovery(photo, card); }
  if (typeof ctx.coverSensitive === 'function') ctx.coverSensitive(card, item, 'sensitive-reveal-card');
  else if (item.sensitive_blurred) {
    card.classList.add('sensitive-covered');
    const reveal = ui(ctx).button('显示敏感内容', (event) => { event?.preventDefault(); event?.stopPropagation(); card.classList.remove('sensitive-covered'); reveal.remove(); }, 'sensitive-reveal sensitive-reveal-card');
    reveal.setAttribute('aria-label', '显示这张敏感图片'); card.append(reveal);
  }
  return card;
}

function albumCard(ctx, item) {
  const { el, link } = ui(ctx); const card = el('article', 'image-card album-card');
  const target = link('', '/album/' + encodeURIComponent(item.id), 'image-card-link');
  const source = safeMediaURL(item.cover_url);
  if (source) {
    const image = el('img');
    if (typeof ctx.arrangeGrid === 'function' && !item.cover_is_panorama && ['image/jpeg', 'image/png', 'image/webp'].includes(item.cover_mime)) card.galleryCover = item;
    else image.src = source;
    image.alt = item.title || '相册'; image.loading = 'lazy'; image.decoding = 'async'; image.width = 320; image.height = 320; target.append(image);
  } else target.append(el('div', 'album-cover-empty', '相册'));
  const overlay = el('div', 'image-overlay'); overlay.append(el('strong', '', item.title || '相册'));
  overlay.append(el('span', 'image-card-meta', item.locked ? '密码保护' : `${Number(item.image_count) || 0} 张图片`));
  target.append(overlay); card.append(target); if (typeof ctx.mountPreviewRecovery === 'function') { const photo = target.querySelector('img'); if (photo) ctx.mountPreviewRecovery(photo, card); }
  if (typeof ctx.coverSensitive === 'function') ctx.coverSensitive(card, item, 'sensitive-reveal-card');
  return card;
}

function userList(ctx, items) {
  const { el, link } = ui(ctx); const list = el('ul', 'taxonomy-list');
  for (const user of items) {
    const row = el('li'); const name = user.display_name || user.username || '用户';
    row.append(link(name, '/user/' + encodeURIComponent(user.username), 'profile-name'));
    if (user.display_name && user.username) row.append(el('span', 'muted', ' @' + user.username));
    if (user.bio) row.append(el('p', 'muted', user.bio));
    list.append(row);
  }
  return list;
}

/** Render /search/images, /search/albums or /search/users through the unified API. */
export async function renderSearch(ctx, root, version = ctx.state?.routeVersion) {
  const { el, link, button } = ui(ctx); const state = ctx.state || {}; const features = state.features || ctx.features || {};
  if (features.search === false) { root.replaceChildren(el('div', 'content-width empty-state', '搜索功能已关闭。')); return; }
  const type = location.pathname.match(/^\/search\/(images|albums|users)\/?$/)?.[1] || 'images';
  const params = new URLSearchParams(location.search); const q = params.get('q') || '';
  if ((type === 'albums' && features.albums === false) || (type === 'users' && features.accounts === false)) {
    root.replaceChildren(el('div', 'content-width empty-state', '此内容功能已关闭。')); return;
  }
  const active = () => root.isConnected && (version === undefined || state.routeVersion === version);
  const bar = el('div', 'top-sub-bar'); const header = el('div', 'content-width listing-header');
  header.append(el('h1', 'listing-title', '搜索')); const tabs = el('nav', 'listing-tabs'); tabs.setAttribute('aria-label', '搜索内容类型');
  for (const [key, label] of TYPES) {
    if (key === 'albums' && features.albums === false || key === 'users' && features.accounts === false) continue;
    const node = link(label, pageURL(key, params, { page: null, sort: key !== 'images' && params.get('sort') === 'size' ? null : params.get('sort'), scope: key === 'users' ? null : params.get('scope') }), key === type ? 'active' : '');
    if (key === type) node.setAttribute('aria-current', 'page'); tabs.append(node);
  }
  header.append(tabs); bar.append(header);
  const content = el('section', 'content-width listing-content');
  const form = el('form', 'management-filters'); form.id = 'advanced-search-form'; form.setAttribute('role', 'search');
  const input = el('input'); input.name = 'q'; input.type = 'search'; input.value = q; input.maxLength = 1000; input.placeholder = '关键词或高级条件'; input.setAttribute('aria-label', '搜索关键词与高级条件');
  const sort = el('select', 'sort-select'); sort.name = 'sort'; sort.setAttribute('aria-label', '搜索排序');
  for (const [key, label] of SORTS) {
    if (key === 'size' && type !== 'images') continue;
    const option = el('option', '', label); option.value = key; sort.append(option);
  }
  sort.value = params.get('sort') || 'newest'; if (!sort.value) sort.value = 'newest';
  const scope = el('select'); scope.name = 'scope'; scope.setAttribute('aria-label', '搜索范围');
  const publicOption = el('option', '', '公开内容'); publicOption.value = 'public'; scope.append(publicOption);
  if (state.user && type !== 'users') { const mine = el('option', '', '我的内容'); mine.value = 'mine'; scope.append(mine); }
  scope.value = params.get('scope') || 'public'; if (!scope.value) scope.value = 'public';
  if (type === 'users') scope.hidden = true;
  const submit = el('button', 'button primary', '搜索'); submit.type = 'submit';
  form.append(input, sort, scope, submit);
  if (type === 'images' && state.user && features.smart_albums !== false) {
    const saveSmartBtn = button(typeof ctx.t === 'function' ? ctx.t('保存为智能相册') : '保存为智能相册', async () => {
      try {
        const { openSmartAlbumDialog } = await import('./ui/smart-albums-ui.js');
        openSmartAlbumDialog(ctx, { initialQuery: input.value.trim(), initialSort: sort.value });
      } catch (error) {
        if (typeof ctx.notify === 'function') ctx.notify(error?.message || '无法打开智能相册弹窗', 'error');
      }
    }, 'secondary');
    saveSmartBtn.id = 'save-smart-album-btn';
    form.append(saveSmartBtn);
  }
  content.append(form);
  if (type === 'images') {
    const colorBar = el('div', 'pg-color-filter-bar');
    colorBar.id = 'search-color-filter-bar';
    colorBar.setAttribute('role', 'group');
    colorBar.setAttribute('aria-label', typeof ctx.t === 'function' ? ctx.t('按主色筛选') : '按主色筛选');
    const activeColor = activeColorFromQuery(q);
    for (const [name, hex, label] of COLOR_SWATCHES) {
      const dot = el('button', 'pg-color-dot' + (activeColor === name ? ' is-active' : ''));
      dot.type = 'button';
      dot.dataset.color = name;
      dot.style.backgroundColor = hex;
      const tip = typeof ctx.t === 'function' ? ctx.t(label) : label;
      dot.title = tip;
      dot.setAttribute('aria-label', tip);
      dot.setAttribute('aria-pressed', String(activeColor === name));
      dot.addEventListener('click', () => {
        const nextVal = activeColor === name ? '' : name;
        const nextQ = replaceColorToken(input.value, nextVal);
        ctx.navigate(pageURL(type, params, { q: nextQ || null, sort: sort.value, scope: scope.value === 'mine' ? 'mine' : null, page: null }));
      });
      colorBar.append(dot);
    }
    if (activeColor) {
      const clearColor = button(typeof ctx.t === 'function' ? ctx.t('清除颜色') : '清除颜色', () => {
        const nextQ = replaceColorToken(input.value, '');
        ctx.navigate(pageURL(type, params, { q: nextQ || null, sort: sort.value, scope: scope.value === 'mine' ? 'mine' : null, page: null }));
      }, 'ghost small pg-color-clear-btn');
      colorBar.append(clearColor);
    }
    content.append(colorBar);
  }
  const help = el('details'); const summary = el('summary', 'muted', '高级搜索说明');
  help.append(summary, el('p', 'muted form-hint', '多个条件取交集，带空格的值请加双引号。例如：title:"海边 日落" color:blue rating:>=4 flag:pick favorite:1 camera:Sony lens:35mm mime:image/webp panorama:1 album:旅行。'));
  help.append(el('p', 'muted form-hint', '支持 title、description、user、tag、category、album、color、favorite、rating、flag、camera、lens、mime、panorama、after、before、min_size、max_size、min_width、max_width、min_height、max_height、visibility。颜色支持常见颜色名或 #RRGGBB；favorite、rating、flag 仅匹配个人图片。'));
  content.append(help);
  const results = el('div'); results.setAttribute('aria-live', 'polite'); results.append(el('div', 'loading', '正在搜索…')); content.append(results);
  root.replaceChildren(bar, content);
  form.addEventListener('submit', (event) => {
    event.preventDefault(); ctx.navigate(pageURL(type, params, { q: input.value.trim(), sort: sort.value, scope: scope.value === 'mine' ? 'mine' : null, page: null }));
  });
  sort.addEventListener('change', () => form.requestSubmit()); scope.addEventListener('change', () => form.requestSubmit());
  const query = new URLSearchParams({ type, q, sort: sort.value, page: params.get('page') || '1', per_page: '24' });
  if (scope.value === 'mine') query.set('scope', 'mine');
  try {
    const result = await ctx.api('/api/search?' + query.toString(), { signal: state.routeController?.signal });
    if (!active()) return;
    if (!Array.isArray(result.items)) throw new Error('搜索结果格式无效，请重试。');
    results.replaceChildren(el('p', 'muted form-hint', `找到 ${Number(result.total) || 0} 项结果`));
    if (!result.items.length) { const empty = typeof ctx.emptyState === 'function' ? ctx.emptyState('没有符合条件的结果', '试试减少条件，或清空关键词浏览当前范围。', 'search') : el('div', 'empty-state', '没有符合条件的结果'); if (q) empty.append(button('清空关键词', () => ctx.navigate(pageURL(type, params, { q: null, page: null })), 'primary')); empty.append(link('浏览最新图片', '/explore/recent', 'button secondary')); results.append(empty); return; }
    if (type === 'images' && typeof ctx.setGalleryContext === 'function') ctx.setGalleryContext(query, result, '/api/search');
    const items = result.items.filter((item) => type === 'users' ? typeof item?.username === 'string' : validId(item?.id));
    if (type === 'users') results.append(userList(ctx, items));
    else { const grid = gridCards(ctx, el, items, (item, index) => type === 'albums' ? albumCard(ctx, item) : imageCard(ctx, item, index)); results.append(grid); if (typeof ctx.arrangeGrid === 'function') ctx.arrangeGrid(grid); }
    const pages = Number(result.pages) || 1; const current = Number(result.page) || 1;
    if (pages > 1) {
      const paging = el('nav', 'listing-pager'); paging.setAttribute('aria-label', '搜索结果分页');
      const previous = button('上一页', () => ctx.navigate(pageURL(type, params, { page: current - 1 })));
      const next = button('下一页', () => ctx.navigate(pageURL(type, params, { page: current + 1 })));
      previous.disabled = current <= 1; next.disabled = current >= pages;
      paging.append(previous, el('span', 'muted', `${current} / ${pages}`), next); results.append(paging);
    }
  } catch (error) {
    if (!active() || error?.name === 'AbortError') return;
    const box = el('div', 'error-box', error?.message || '搜索暂时不可用，请稍后重试。'); box.setAttribute('role', 'alert'); const retry = button('重新搜索', () => { retry.disabled = true; ctx.navigate(location.pathname + location.search, { replace: true }); }); results.replaceChildren(box, retry);
  }
}

/** Mount album/account tags; the API decides whether edits are permitted. */
export async function mountEntityTags(ctx, container, kind, id = null) {
  const features = ctx.state?.features || ctx.features || {};
  if (features.tags === false || !ctx.state?.user) return;
  if (kind !== 'account' && (kind !== 'album' || !validId(id))) throw new Error('标签编辑对象无效。');
  const { el, link } = ui(ctx); const endpoint = kind === 'album' ? '/api/albums/' + id + '/tags' : '/api/account/tags';
  const actor = ctx.state.user.id; const active = () => container.isConnected && ctx.state?.user?.id === actor;
  const field = el('form', 'settings-form'); field.dataset.entityTags = kind; let editable = false;
  const tagNames = (tags) => (Array.isArray(tags) ? tags : []).map((tag) => typeof tag === 'string' ? tag : tag?.name).filter((name) => typeof name === 'string');
  const readonlyTags = (tags) => {
    editable = false; const display = el('section', 'entity-tags-readonly'); display.dataset.entityTags = kind;
    display.append(el('h3', '', kind === 'album' ? '相册标签' : '个人标签'));
    const chips = el('div', 'content-tags');
    for (const name of tagNames(tags)) {
      const query = new URLSearchParams({ q: 'tag:' + JSON.stringify(name) });
      chips.append(link('#' + name, '/search/' + (kind === 'album' ? 'albums' : 'users') + '?' + query.toString(), 'metadata-tag'));
    }
    if (!chips.childNodes.length) chips.append(el('span', 'muted', '暂无标签'));
    display.append(chips); field.replaceWith(display);
  };
  const wrapper = el('div', 'field'); const input = el('input'); input.type = 'text'; input.name = 'tags'; input.id = 'entity-tags-' + (++sequence); input.maxLength = 1100; input.placeholder = '旅行, 风景'; input.disabled = true;
  const label = el('label', '', kind === 'album' ? '相册标签' : '个人标签'); label.htmlFor = input.id;
  const hint = el('span', 'muted form-hint', '逗号分隔，最多 20 个标签，每个不超过 50 个字符。');
  const error = el('div', 'error-box'); error.hidden = true; error.setAttribute('role', 'alert');
  const save = el('button', 'button secondary', '保存标签'); save.type = 'submit'; save.disabled = true;
  wrapper.append(label, input, hint); field.append(wrapper, error, save); container.append(field);
  try {
    const result = await ctx.api(endpoint); if (!active()) return;
    if (result.editable !== true) { readonlyTags(result.tags); return; }
    editable = true; input.value = tagNames(result.tags).join(', ');
    input.disabled = false; save.disabled = false;
  } catch (cause) { if (active()) { error.textContent = cause.message || '无法读取标签，请重新打开此页面。'; error.hidden = false; } return; }
  field.addEventListener('submit', async (event) => {
    event.preventDefault(); if (save.disabled || !editable) return;
    error.hidden = true; save.disabled = true; input.disabled = true;
    const names = input.value.split(/[,，]/u).map((name) => name.trim().normalize('NFKC')).filter(Boolean);
    const tags = [...new Set(names)];
    try {
      const result = await ctx.api(endpoint, { method: 'PATCH', body: { tags } });
      if (!active()) return;
      if (result.editable === false) { readonlyTags(result.tags); return; }
      const updated = Array.isArray(result.tags) ? result.tags : tags;
      input.value = tagNames(updated).join(', ');
      if (typeof ctx.notify === 'function') ctx.notify('标签已保存');
    } catch (cause) { if (active()) { error.textContent = cause.message || '标签保存失败，请重试。'; error.hidden = false; } }
    finally { if (active() && editable) { save.disabled = false; input.disabled = false; } }
  });
}

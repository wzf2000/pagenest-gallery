// Dynamic Smart Albums list (/smart-albums), detail view (/smart-album/:id), and create/edit dialog.

const SORT_OPTIONS = [
  ['newest', '最新'],
  ['oldest', '最早'],
  ['title', '名称'],
  ['size', '大小'],
];

const VISIBILITY_OPTIONS = [
  ['private', '私密'],
  ['unlisted', '仅链接可见'],
  ['public', '公开'],
];

function validId(value) {
  return typeof value === 'string' && /^[a-f0-9]{20}$/.test(value);
}

function safeThumbUrl(value) {
  if (typeof value !== 'string' || !value) return null;
  try {
    const url = new URL(value, location.origin);
    return url.origin === location.origin && ['http:', 'https:'].includes(url.protocol) ? url.href : null;
  } catch {
    return null;
  }
}

function visibilityLabel(t, value) {
  if (value === 'public') return t('公开');
  if (value === 'unlisted') return t('仅链接可见');
  return t('私密');
}

function tokenizeQuery(raw) {
  const text = String(raw || '').trim();
  if (!text) return [];
  const tokens = [];
  let token = '';
  let inQuote = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\\' && i + 1 < text.length) {
      token += text[i + 1];
      i++;
      continue;
    }
    if (ch === '"') {
      inQuote = !inQuote;
      continue;
    }
    if (!inQuote && /\s/.test(ch)) {
      if (token) {
        tokens.push(token);
        token = '';
      }
    } else {
      token += ch;
    }
  }
  if (token) tokens.push(token);
  return tokens;
}

function renderQueryChips(ctx, queryText) {
  const { el } = ctx;
  const tokens = tokenizeQuery(queryText);
  const wrap = el('div', 'pg-smart-chips');
  if (!tokens.length) {
    wrap.append(el('span', 'pg-badge', ctx.t('全部图片')));
    return wrap;
  }
  for (const tok of tokens) {
    wrap.append(el('code', 'pg-badge pg-mono pg-smart-chip', tok));
  }
  return wrap;
}

/** Open modal dialog to create or edit a Smart Album. */
export function openSmartAlbumDialog(ctx, {
  smartAlbum = null,
  initialQuery = '',
  initialSort = 'newest',
  onSaved = null,
} = {}) {
  const { el, t, api, notify, navigate, makeButton } = ctx;
  const editing = Boolean(smartAlbum && validId(smartAlbum.id));

  let dialog = document.getElementById('smart-album-dialog');
  if (!dialog) {
    dialog = el('dialog', 'modal pg-smart-album-dialog');
    dialog.id = 'smart-album-dialog';
    dialog.setAttribute('aria-labelledby', 'smart-album-dialog-title');
    document.body.append(dialog);
    dialog.addEventListener('click', (event) => {
      if (event.target === dialog) {
        const r = dialog.getBoundingClientRect();
        if (event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom) {
          dialog.close();
        }
      }
    });
  }

  const head = el('div', 'modal-header');
  const titleEl = el('h2', '', t(editing ? '编辑智能相册' : '保存为智能相册'));
  titleEl.id = 'smart-album-dialog-title';
  const closeBtn = el('button', 'close-button', '×');
  closeBtn.type = 'button';
  closeBtn.setAttribute('aria-label', t('关闭'));
  closeBtn.addEventListener('click', () => dialog.close());
  head.append(titleEl, closeBtn);

  const body = el('div', 'modal-body');
  const form = el('form', 'pg-smart-album-form');
  form.id = 'smart-album-form';

  const nameField = el('div', 'field');
  const nameLabel = el('label', '', t('智能相册名称'));
  nameLabel.htmlFor = 'smart-album-title-input';
  const nameInput = el('input');
  nameInput.id = 'smart-album-title-input';
  nameInput.name = 'title';
  nameInput.required = true;
  nameInput.maxLength = 200;
  nameInput.placeholder = t('例如：红色风景精选');
  nameInput.value = editing ? (smartAlbum.title || '') : '';
  nameField.append(nameLabel, nameInput);

  const queryField = el('div', 'field');
  const queryLabel = el('label', '', t('动态检索条件'));
  queryLabel.htmlFor = 'smart-album-query-input';
  const queryInput = el('input');
  queryInput.id = 'smart-album-query-input';
  queryInput.name = 'query_text';
  queryInput.maxLength = 1000;
  queryInput.placeholder = t('例如：color:red tag:旅行 favorite:1');
  queryInput.value = editing ? (smartAlbum.query_text || '') : String(initialQuery || '');
  const queryHint = el('small', 'muted form-hint', t('每次访问智能相册时都会按当前权限实时计算匹配图片，绝不泄漏私密图片。'));
  queryField.append(queryLabel, queryInput, queryHint);

  const descField = el('div', 'field');
  const descLabel = el('label', '', t('描述'));
  descLabel.htmlFor = 'smart-album-desc-input';
  const descInput = el('textarea');
  descInput.id = 'smart-album-desc-input';
  descInput.name = 'description';
  descInput.rows = 2;
  descInput.maxLength = 2000;
  descInput.value = editing ? (smartAlbum.description || '') : '';
  descField.append(descLabel, descInput);

  const gridRow = el('div', 'form-grid');
  const sortField = el('div', 'field');
  const sortLabel = el('label', '', t('默认排序'));
  sortLabel.htmlFor = 'smart-album-sort-input';
  const sortSelect = el('select');
  sortSelect.id = 'smart-album-sort-input';
  sortSelect.name = 'sort';
  for (const [val, label] of SORT_OPTIONS) {
    const opt = el('option', '', t(label));
    opt.value = val;
    sortSelect.append(opt);
  }
  const desiredSort = editing ? smartAlbum.sort : initialSort;
  sortSelect.value = SORT_OPTIONS.some(([v]) => v === desiredSort) ? desiredSort : 'newest';
  sortField.append(sortLabel, sortSelect);

  const visField = el('div', 'field');
  const visLabel = el('label', '', t('可见范围'));
  visLabel.htmlFor = 'smart-album-visibility-input';
  const visSelect = el('select');
  visSelect.id = 'smart-album-visibility-input';
  visSelect.name = 'visibility';
  for (const [val, label] of VISIBILITY_OPTIONS) {
    const opt = el('option', '', t(label));
    opt.value = val;
    visSelect.append(opt);
  }
  visSelect.value = editing ? (smartAlbum.visibility || 'private') : 'private';
  visField.append(visLabel, visSelect);
  gridRow.append(sortField, visField);

  const errBox = el('div', 'error-box');
  errBox.hidden = true;
  errBox.setAttribute('role', 'alert');

  const actions = el('div', 'form-actions');
  const cancelBtn = makeButton(t('取消'), 'secondary', () => dialog.close());
  const submitBtn = el('button', 'button primary', t(editing ? '保存修改' : '创建智能相册'));
  submitBtn.id = 'smart-album-submit';
  submitBtn.type = 'submit';
  actions.append(cancelBtn, submitBtn);

  form.append(nameField, queryField, descField, gridRow, errBox, actions);
  body.replaceChildren(form);
  dialog.replaceChildren(head, body);

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!form.reportValidity() || submitBtn.disabled) return;
    errBox.hidden = true;
    submitBtn.disabled = true;
    const payload = {
      title: nameInput.value.trim(),
      description: descInput.value.trim(),
      query_text: queryInput.value.trim(),
      sort: sortSelect.value,
      visibility: visSelect.value,
    };
    try {
      const result = await api(editing ? `/api/smart-albums/${smartAlbum.id}` : '/api/smart-albums', {
        method: editing ? 'PATCH' : 'POST',
        body: payload,
      });
      const saved = result?.smart_album;
      dialog.close();
      notify(t(editing ? '智能相册已更新' : '智能相册已创建'));
      if (typeof onSaved === 'function') {
        onSaved(saved);
      } else if (saved?.id) {
        navigate(`/smart-album/${saved.id}`);
      }
    } catch (error) {
      errBox.textContent = error?.message || t('保存智能相册失败');
      errBox.hidden = false;
    } finally {
      submitBtn.disabled = false;
    }
  });

  dialog.showModal();
  nameInput.focus({ preventScroll: true });
}

/** Render /smart-albums overview page. */
export async function renderSmartAlbumsList(ctx, root, version = ctx.state?.routeVersion) {
  const { el, t, api, state, routeLink, makeButton, notify, siteTitle, emptyState } = ctx;
  siteTitle(t('智能相册'));

  if (state.features?.smart_albums === false || state.features?.search === false) {
    root.replaceChildren(el('div', 'content-width empty-state', t('智能相册功能已关闭')));
    return;
  }

  const active = () => root.isConnected && state.routeVersion === version;
  const params = new URLSearchParams(location.search);
  const scope = state.user && params.get('scope') !== 'public' ? 'mine' : 'public';

  const bar = el('div', 'top-sub-bar');
  const header = el('div', 'content-width listing-header');
  header.append(el('h1', 'listing-title', t('智能相册')));

  const tabs = el('nav', 'listing-tabs');
  tabs.setAttribute('aria-label', t('智能相册范围'));
  if (state.user) {
    const mineTab = routeLink(t('我的智能相册'), '/smart-albums', scope === 'mine' ? 'active' : '');
    if (scope === 'mine') mineTab.setAttribute('aria-current', 'page');
    tabs.append(mineTab);
  }
  const pubTab = routeLink(t('公开智能相册'), '/smart-albums?scope=public', scope === 'public' ? 'active' : '');
  if (scope === 'public') pubTab.setAttribute('aria-current', 'page');
  tabs.append(pubTab);
  header.append(tabs);

  const tools = el('div', 'listing-tools');
  if (state.user) {
    const createBtn = makeButton(t('新建智能相册'), 'primary small', () => {
      openSmartAlbumDialog(ctx, {
        onSaved: () => renderSmartAlbumsList(ctx, root, version),
      });
    });
    createBtn.id = 'smart-album-create-btn';
    tools.append(createBtn);
  }
  header.append(tools);
  bar.append(header);

  const content = el('section', 'content-width listing-content pg-smart-albums-section');
  content.append(el('div', 'loading', t('正在读取智能相册…')));
  root.replaceChildren(bar, content);

  try {
    const res = await api(`/api/smart-albums?scope=${scope}`, { signal: state.routeController?.signal });
    if (!active()) return;
    const items = Array.isArray(res?.items) ? res.items : [];
    if (!items.length) {
      const empty = emptyState(
        t('还没有智能相册'),
        t('把颜色、标签、收藏或拍摄条件保存为智能相册，系统会自动动态汇总符合条件的图片。'),
        'folder'
      );
      if (state.user) {
        empty.append(makeButton(t('新建智能相册'), 'primary', () => openSmartAlbumDialog(ctx)));
      } else {
        empty.append(routeLink(t('前往高级搜索'), '/search/images', 'button secondary'));
      }
      content.replaceChildren(empty);
      return;
    }

    const grid = el('div', 'pg-smart-albums-grid');
    for (const album of items) {
      if (!validId(album?.id)) continue;
      const card = el('article', 'pg-smart-album-card');
      card.dataset.id = album.id;

      const coverLink = routeLink('', `/smart-album/${album.id}`, 'pg-smart-album-cover');
      const thumbSrc = safeThumbUrl(album.cover_url);
      if (thumbSrc) {
        const img = el('img');
        img.src = thumbSrc;
        img.alt = album.title || t('智能相册');
        img.loading = 'lazy';
        img.decoding = 'async';
        if (album.cover_sensitive_blurred) img.classList.add('sensitive-thumbnail');
        coverLink.append(img);
      } else {
        coverLink.append(el('span', 'pg-smart-album-cover-empty', t('智能相册')));
      }
      const countBadge = el('span', 'album-cover-count pg-tabular', String(Number(album.image_count) || 0));
      coverLink.append(countBadge);

      const body = el('div', 'pg-smart-album-body');
      const titleRow = el('div', 'pg-smart-album-title-row');
      titleRow.append(
        routeLink(album.title || t('智能相册'), `/smart-album/${album.id}`, 'pg-smart-album-title'),
        el('span', 'badge', visibilityLabel(t, album.visibility))
      );
      body.append(titleRow);
      if (album.description) {
        body.append(el('p', 'muted pg-smart-album-desc', album.description));
      }
      body.append(renderQueryChips(ctx, album.query_text));

      const cardFooter = el('div', 'pg-smart-album-actions');
      cardFooter.append(routeLink(t('查看'), `/smart-album/${album.id}`, 'button secondary small'));
      if (album.owned) {
        const editBtn = makeButton(t('编辑'), 'ghost small', () => {
          openSmartAlbumDialog(ctx, {
            smartAlbum: album,
            onSaved: () => renderSmartAlbumsList(ctx, root, version),
          });
        });
        const delBtn = makeButton(t('删除'), 'danger small', async () => {
          if (!confirm(t('确定删除此智能相册吗？原图不会被删除。'))) return;
          try {
            await api(`/api/smart-albums/${album.id}`, { method: 'DELETE', body: {} });
            notify(t('智能相册已删除'));
            await renderSmartAlbumsList(ctx, root, version);
          } catch (error) {
            notify(error?.message || t('操作失败，请稍后重试。'), 'error');
          }
        });
        cardFooter.append(editBtn, delBtn);
      }
      body.append(cardFooter);
      card.append(coverLink, body);
      grid.append(card);
    }
    content.replaceChildren(grid);
  } catch (error) {
    if (!active() || error?.name === 'AbortError') return;
    content.replaceChildren(el('div', 'error-box', error?.message || t('无法读取智能相册')));
  }
}

/** Render /smart-album/:id dynamic gallery view. */
export async function renderSmartAlbumDetail(ctx, root, id, version = ctx.state?.routeVersion) {
  const { el, t, api, state, routeLink, makeButton, notify, navigate, siteTitle, emptyState, fillGrid, arrangeGrid, setGalleryContext } = ctx;
  if (!validId(id)) {
    root.replaceChildren(el('div', 'content-width empty-state', t('未找到该智能相册')));
    return;
  }
  if (state.features?.smart_albums === false || state.features?.search === false) {
    root.replaceChildren(el('div', 'content-width empty-state', t('智能相册功能已关闭')));
    return;
  }

  const active = () => root.isConnected && state.routeVersion === version;
  const params = new URLSearchParams(location.search);
  const page = /^[1-9][0-9]{0,5}$/.test(params.get('page') || '') ? params.get('page') : '1';
  const sortOverride = params.get('sort') || '';

  root.replaceChildren(el('div', 'loading', t('正在读取智能相册…')));

  try {
    const qs = new URLSearchParams({ page, per_page: '24' });
    if (sortOverride) qs.set('sort', sortOverride);
    const res = await api(`/api/smart-albums/${id}?${qs.toString()}`, { signal: state.routeController?.signal });
    if (!active()) return;

    const album = res.smart_album;
    const items = Array.isArray(res.items) ? res.items : [];
    const total = Number(res.total) || 0;
    const currentPage = Number(res.page) || 1;
    const pages = Number(res.pages) || 1;
    siteTitle(album.title || t('智能相册'));

    const header = el('section', 'content-width pg-smart-detail-header');
    const headTop = el('div', 'pg-smart-detail-top');
    const back = routeLink('‹ ' + t('智能相册'), '/smart-albums', 'button ghost small');
    const actions = el('div', 'action-row');
    if (album.query_text) {
      actions.append(routeLink(t('在高级搜索中打开'), '/search/images?q=' + encodeURIComponent(album.query_text), 'button secondary small'));
    }
    if (items.length > 0) {
      const slideBtn = makeButton(t('幻灯片放映'), 'secondary small', async () => {
        try {
          const { openSlideshow } = await import('./slideshow.js');
          openSlideshow(ctx, { items, startIndex: 0, title: album.title || t('智能相册') });
        } catch (error) {
          notify?.(error?.message || t('无法启动幻灯片放映'), 'error');
        }
      });
      slideBtn.id = 'smart-album-slideshow-btn';
      actions.append(slideBtn);
    }
    if (album.owned) {
      const editBtn = makeButton(t('编辑'), 'secondary small', () => {
        openSmartAlbumDialog(ctx, {
          smartAlbum: album,
          onSaved: () => renderSmartAlbumDetail(ctx, root, id, version),
        });
      });
      editBtn.id = 'smart-album-edit-btn';
      const delBtn = makeButton(t('删除'), 'danger small', async () => {
        if (!confirm(t('确定删除此智能相册吗？原图不会被删除。'))) return;
        try {
          await api(`/api/smart-albums/${id}`, { method: 'DELETE', body: {} });
          notify(t('智能相册已删除'));
          navigate('/smart-albums');
        } catch (error) {
          notify(error?.message || t('操作失败，请稍后重试。'), 'error');
        }
      });
      actions.append(editBtn, delBtn);
    }
    headTop.append(back, actions);

    const titleLine = el('div', 'pg-smart-detail-title-row');
    titleLine.append(
      el('h1', '', album.title || t('智能相册')),
      el('span', 'badge', visibilityLabel(t, album.visibility)),
      el('span', 'muted pg-tabular', `${total} ${t('张图片')}`)
    );
    header.append(headTop, titleLine);
    if (album.description) header.append(el('p', 'muted pg-smart-album-desc', album.description));
    header.append(renderQueryChips(ctx, album.query_text));

    const bar = el('div', 'top-sub-bar');
    const barInner = el('div', 'content-width listing-header');
    barInner.append(el('span', 'listing-title pg-tabular', `${album.title} (${total})`));
    const tools = el('div', 'listing-tools');
    const sortSelect = el('select', 'sort-select');
    sortSelect.id = 'smart-album-sort';
    sortSelect.setAttribute('aria-label', t('排序'));
    for (const [val, label] of SORT_OPTIONS) {
      const opt = el('option', '', t(label));
      opt.value = val;
      sortSelect.append(opt);
    }
    sortSelect.value = res.sort || album.sort || 'newest';
    sortSelect.addEventListener('change', () => {
      const next = new URLSearchParams(location.search);
      next.set('sort', sortSelect.value);
      next.delete('page');
      navigate(`/smart-album/${id}?${next.toString()}`);
    });
    tools.append(sortSelect);
    barInner.append(tools);
    bar.append(barInner);

    const content = el('section', 'content-width listing-content');
    if (!items.length) {
      const empty = emptyState(t('没有符合条件的图片'), t('当前筛选条件下暂无可见图片，上传匹配图片后会自动出现在这里。'), 'search');
      if (album.owned) {
        empty.append(makeButton(t('编辑检索条件'), 'primary', () => openSmartAlbumDialog(ctx, {
          smartAlbum: album,
          onSaved: () => renderSmartAlbumDetail(ctx, root, id, version),
        })));
      }
      content.append(empty);
    } else {
      const grid = el('div', 'image-grid');
      grid.id = 'listing-grid';
      grid.dataset.view = state.listingView === 'square' ? 'square' : 'justified';
      content.append(grid);
      root.replaceChildren(header, bar, content);
      if (typeof setGalleryContext === 'function') {
        const ctxParams = new URLSearchParams({ type: 'images', q: album.query_text || '', sort: res.sort || 'newest', page: String(currentPage), per_page: '24' });
        if (album.owned) ctxParams.set('scope', 'mine');
        setGalleryContext(ctxParams, { items, page: currentPage, pages, total });
      }
      fillGrid(grid, items);
      arrangeGrid(grid);

      if (pages > 1) {
        const paging = el('nav', 'listing-pager');
        paging.setAttribute('aria-label', t('分页导航'));
        const prev = makeButton(t('上一页'), 'secondary small', () => {
          const next = new URLSearchParams(location.search);
          next.set('page', String(currentPage - 1));
          navigate(`/smart-album/${id}?${next.toString()}`);
        });
        const nextBtn = makeButton(t('下一页'), 'secondary small', () => {
          const next = new URLSearchParams(location.search);
          next.set('page', String(currentPage + 1));
          navigate(`/smart-album/${id}?${next.toString()}`);
        });
        prev.disabled = currentPage <= 1;
        nextBtn.disabled = currentPage >= pages;
        paging.append(prev, el('span', 'muted pg-tabular', `${currentPage} / ${pages}`), nextBtn);
        content.append(paging);
      }
      return;
    }

    root.replaceChildren(header, bar, content);
  } catch (error) {
    if (!active() || error?.name === 'AbortError') return;
    root.replaceChildren(el('div', 'content-width error-box', error?.message || t('无法读取智能相册')));
  }
}

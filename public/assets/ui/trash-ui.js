// Soft-delete Recycle Bin workspace view (/trash). All dynamic content renders via safe DOM text.
import { openConfirmModal } from './settings-shell.js';

function createFallbackThumb(ctx, item) {
  const box = ctx.el('div', 'pg-trash-thumb-fallback');
  const ext = String(item.extension || item.mime || 'FILE').split('/').pop().toUpperCase().slice(0, 6);
  box.append(ctx.el('span', 'pg-trash-thumb-ext', ext));
  return box;
}

export async function renderTrashView(ctx, view, version) {
  const { state, api, el, t, notify, bytes, dateText, navigate, makeButton } = ctx;
  const active = () => view.isConnected && state.routeVersion === version;

  if (!state.features.trash) {
    const box = el('section', 'content-width empty-state');
    box.append(el('h1', '', t('回收站功能已关闭')), ctx.routeLink(t('返回全部图片'), '/mine', 'button secondary'));
    view.replaceChildren(box);
    ctx.siteTitle(t('回收站'));
    return;
  }
  if (!state.user) {
    navigate('/login?next=' + encodeURIComponent('/trash'), { replace: true });
    return;
  }

  ctx.siteTitle(t('回收站'));
  const isAdmin = state.user.role === 'admin';
  const params = new URLSearchParams(location.search);
  let page = Math.max(1, Number(params.get('page')) || 1);
  let query = (params.get('q') || '').trim();
  let scope = isAdmin && params.get('scope') === 'all' ? 'all' : 'mine';
  const selected = new Set();

  const shell = el('section', 'content-width settings-content pg-trash-page');
  view.replaceChildren(shell);

  function syncUrl() {
    const next = new URLSearchParams();
    if (page > 1) next.set('page', String(page));
    if (query) next.set('q', query);
    if (isAdmin && scope === 'all') next.set('scope', 'all');
    const qs = next.toString();
    const target = '/trash' + (qs ? '?' + qs : '');
    if (location.pathname + location.search !== target) {
      history.replaceState(history.state, '', target);
    }
  }

  async function load() {
    if (!active()) return;
    syncUrl();
    shell.setAttribute('aria-busy', 'true');
    if (!shell.childElementCount) {
      shell.replaceChildren(el('div', 'loading', t('正在读取回收站…')));
    }
    try {
      const qs = new URLSearchParams({ page: String(page), scope });
      if (query) qs.set('q', query);
      const data = await api('/api/trash?' + qs.toString(), { signal: state.routeController?.signal });
      if (!active()) return;
      if (data.total > 0 && page > data.pages) {
        page = Math.max(1, Number(data.pages));
        return load();
      }
      renderContent(data);
    } catch (error) {
      if (!active() || error?.name === 'AbortError') return;
      const errBox = el('div', 'error-box', error?.message || t('无法加载回收站内容。'));
      errBox.setAttribute('role', 'alert');
      const retry = makeButton(t('重试'), 'secondary small', () => { void load(); });
      shell.replaceChildren(el('div', 'pg-settings-card pg-settings-card-wide', errBox, retry));
    } finally {
      shell.removeAttribute('aria-busy');
    }
  }

  function renderContent(data) {
    selected.clear();
    const items = Array.isArray(data.items) ? data.items : [];
    const total = Number(data.total || 0);
    const totalBytes = Number(data.total_bytes || 0);
    const retentionDays = Number(data.retention_days || 30);

    const header = el('header', 'pg-trash-header');
    const copy = el('div', 'pg-trash-header-copy');
    const title = el('h1', '', t('回收站'));
    const summaryText = `${total} ${t('张图片')} · ${t('占用')} ${bytes(totalBytes)} · ${t('自动清理周期')}: ${retentionDays} ${t('天')}`;
    const summary = el('p', 'muted pg-trash-summary', summaryText);
    copy.append(title, summary);

    const headerActions = el('div', 'pg-trash-header-actions');
    if (isAdmin) {
      const scopeNav = el('div', 'pg-trash-scope-tabs');
      scopeNav.setAttribute('role', 'group');
      scopeNav.setAttribute('aria-label', t('回收站范围'));
      const mineBtn = makeButton(t('我的回收站'), scope === 'mine' ? 'secondary small is-active' : 'ghost small', () => {
        if (scope === 'mine') return;
        scope = 'mine';
        page = 1;
        void load();
      });
      const allBtn = makeButton(t('全站回收站'), scope === 'all' ? 'secondary small is-active' : 'ghost small', () => {
        if (scope === 'all') return;
        scope = 'all';
        page = 1;
        void load();
      });
      scopeNav.append(mineBtn, allBtn);
      headerActions.append(scopeNav);
    }

    if (scope !== 'all') {
      const emptyBtn = makeButton(t('清空回收站'), 'danger small', async () => {
        if (!total) return;
        await openConfirmModal(ctx, {
          title: t('确认清空回收站'),
          message: t('此操作将彻底删除回收站中的所有图片并释放存储空间，删除后无法恢复。'),
          notice: `${t('待清理')}: ${total} ${t('张图片')}（${bytes(totalBytes)}）`,
          confirmLabel: t('确认清空'),
          danger: true,
          onConfirm: async () => {
            let removedTotal = 0;
            let remaining = total;
            while (remaining > 0) {
              const res = await api('/api/trash', { method: 'DELETE', body: {} });
              removedTotal += Number(res.count || 0);
              remaining = Number(res.remaining || 0);
              if (!Number(res.count)) break;
            }
            notify(`${t('已清空回收站')}（${removedTotal} ${t('张')}）`);
            page = 1;
            await load();
          },
        });
      });
      emptyBtn.id = 'trash-empty-btn';
      emptyBtn.disabled = total === 0;
      headerActions.append(emptyBtn);
    }
    header.append(copy, headerActions);

    const card = el('section', 'pg-settings-card pg-settings-card-wide pg-trash-panel');
    const filterForm = el('form', 'management-filters pg-trash-filters');
    const searchInput = el('input');
    searchInput.type = 'search';
    searchInput.name = 'q';
    searchInput.value = query;
    searchInput.placeholder = isAdmin && scope === 'all' ? t('搜索标题、文件名或上传者') : t('搜索标题或文件名');
    searchInput.setAttribute('aria-label', t('搜索回收站'));
    const submitBtn = el('button', 'button secondary', t('筛选'));
    submitBtn.type = 'submit';
    filterForm.append(searchInput, submitBtn);
    if (query) {
      filterForm.append(makeButton(t('重置'), 'ghost small', () => {
        query = '';
        page = 1;
        void load();
      }));
    }
    filterForm.addEventListener('submit', (event) => {
      event.preventDefault();
      query = searchInput.value.trim();
      page = 1;
      void load();
    });
    card.append(filterForm);

    if (!items.length) {
      const empty = el('div', 'empty-state pg-trash-empty');
      empty.append(
        el('p', '', query ? t('没有匹配当前关键词的回收站图片。') : t('回收站为空。')),
        ctx.routeLink(t('返回全部图片'), '/mine', 'button secondary'),
      );
      card.append(empty);
      shell.replaceChildren(header, card);
      return;
    }

    const selectAll = el('input');
    selectAll.type = 'checkbox';
    selectAll.id = 'trash-select-all';
    selectAll.setAttribute('aria-label', t('全选当前页'));
    const selectCount = el('span', 'muted pg-trash-selection-count');
    selectCount.setAttribute('role', 'status');

    let busy = false;
    const checkboxes = [];
    const restoreBatchBtn = makeButton(t('还原所选'), 'primary small', () => runBatchRestore([...selected]));
    restoreBatchBtn.id = 'trash-restore-selected';
    const purgeBatchBtn = makeButton(t('彻底删除所选'), 'danger small', () => runBatchPurge([...selected]));
    purgeBatchBtn.id = 'trash-purge-selected';
    const clearBtn = makeButton(t('清空选择'), 'ghost small', () => {
      selected.clear();
      syncSelection();
    });

    function syncSelection() {
      selectCount.textContent = `${t('已选')} ${selected.size} ${t('张')}`;
      selectAll.checked = items.length > 0 && selected.size === items.length;
      selectAll.indeterminate = selected.size > 0 && !selectAll.checked;
      selectAll.disabled = busy;
      for (const box of checkboxes) {
        const isChecked = selected.has(box.id);
        box.input.checked = isChecked;
        box.input.disabled = busy;
        box.card.classList.toggle('is-selected', isChecked);
        box.restoreBtn.disabled = busy;
        box.purgeBtn.disabled = busy;
      }
      restoreBatchBtn.disabled = busy || selected.size === 0;
      purgeBatchBtn.disabled = busy || selected.size === 0;
      clearBtn.disabled = busy || selected.size === 0;
    }

    selectAll.addEventListener('change', () => {
      selected.clear();
      if (selectAll.checked) items.forEach((item) => selected.add(item.id));
      syncSelection();
    });

    const toolbar = el('div', 'moderation-toolbar pg-trash-toolbar');
    const toolbarLeft = el('div', 'moderation-toolbar-left');
    const selectLabel = el('label', 'moderation-select-all');
    selectLabel.append(selectAll, el('span', '', t('全选本页')));
    toolbarLeft.append(selectLabel, selectCount);
    const toolbarRight = el('div', 'moderation-toolbar-right');
    toolbarRight.append(restoreBatchBtn, purgeBatchBtn, clearBtn);
    toolbar.append(toolbarLeft, toolbarRight);
    card.append(toolbar);

    async function runBatchRestore(ids) {
      if (!ids.length || busy) return;
      busy = true;
      syncSelection();
      try {
        const res = await api('/api/trash/restore', { method: 'POST', body: { ids } });
        notify(`${Number(res.count || ids.length)} ${t('张图片已还原')}`);
        await load();
      } catch (error) {
        notify(error?.message || t('还原失败'), 'error');
      } finally {
        busy = false;
        if (active()) syncSelection();
      }
    }

    async function runBatchPurge(ids) {
      if (!ids.length || busy) return;
      const single = ids.length === 1;
      await openConfirmModal(ctx, {
        title: single ? t('确认彻底删除图片') : t('确认批量彻底删除'),
        message: single
          ? t('彻底删除后将移除数据库记录并加入对象清理队列，无法再通过回收站还原。')
          : `${t('将彻底删除所选')} ${ids.length} ${t('张图片并加入清理队列，无法恢复。')}`,
        confirmLabel: t('确认彻底删除'),
        danger: true,
        onConfirm: async () => {
          busy = true;
          syncSelection();
          try {
            for (const id of ids) {
              await api('/api/trash/' + encodeURIComponent(id), { method: 'DELETE', body: {} });
            }
            notify(`${ids.length} ${t('张图片已彻底删除')}`);
            await load();
          } finally {
            busy = false;
            if (active()) syncSelection();
          }
        },
      });
    }

    const grid = el('div', 'moderation-queue-grid pg-trash-grid');
    for (const item of items) {
      const cardNode = el('article', 'moderation-card pg-trash-card');
      cardNode.dataset.id = item.id;
      const media = el('div', 'moderation-card-media');

      const box = el('input');
      box.type = 'checkbox';
      box.setAttribute('aria-label', `${t('选择')} ${item.title || item.filename}`);
      box.addEventListener('change', () => {
        if (box.checked) selected.add(item.id);
        else selected.delete(item.id);
        syncSelection();
      });

      const checkLabel = el('label', 'moderation-card-check');
      checkLabel.append(box);

      const thumb = el('img');
      thumb.src = `/api/trash/${encodeURIComponent(item.id)}/thumb`;
      thumb.alt = item.title || item.filename || item.id;
      thumb.loading = 'lazy';
      thumb.addEventListener('error', () => {
        if (thumb.isConnected) thumb.replaceWith(createFallbackThumb(ctx, item));
      });

      const days = item.days_remaining;
      const badgeClass = days !== null && days <= 3 ? 'pg-trash-expiry-badge is-urgent' : 'pg-trash-expiry-badge';
      const badgeText = days === null ? t('回收站') : days === 0 ? t('今日到期') : `${t('剩余')} ${days} ${t('天')}`;
      const expiryBadge = el('span', badgeClass, badgeText);

      media.append(thumb, checkLabel, expiryBadge);

      const body = el('div', 'pg-trash-card-body');
      const heading = el('strong', 'pg-trash-card-title', item.title || item.filename || item.id);
      const meta = el('p', 'muted pg-trash-card-meta', `${item.width || 0}×${item.height || 0} · ${bytes(item.size)}`);
      const timeline = el('p', 'muted pg-trash-card-time', `${t('删除于')} ${dateText(item.deleted_at)}`);
      body.append(heading, meta, timeline);
      if (item.album_title || (scope === 'all' && item.owner_username)) {
        const extra = [];
        if (item.album_title) extra.push(`${t('原相册')}: ${item.album_title}`);
        if (scope === 'all' && item.owner_username) extra.push(`@${item.owner_username}`);
        body.append(el('p', 'muted pg-trash-card-extra', extra.join(' · ')));
      }

      const actions = el('div', 'moderation-card-actions pg-trash-card-actions');
      const restoreBtn = makeButton(t('还原'), 'secondary small', () => runBatchRestore([item.id]));
      const purgeBtn = makeButton(t('彻底删除'), 'danger small', () => runBatchPurge([item.id]));
      actions.append(restoreBtn, purgeBtn);

      cardNode.append(media, body, actions);
      grid.append(cardNode);
      checkboxes.push({ id: item.id, input: box, card: cardNode, restoreBtn, purgeBtn });
    }
    card.append(grid);
    syncSelection();

    if (data.pages > 1) {
      const pager = el('nav', 'listing-pager');
      pager.setAttribute('aria-label', t('回收站分页'));
      const prev = makeButton(t('上一页'), 'secondary small', () => {
        page = Math.max(1, page - 1);
        void load();
      });
      prev.disabled = Number(data.page) <= 1;
      const next = makeButton(t('下一页'), 'secondary small', () => {
        page = Number(data.page) + 1;
        void load();
      });
      next.disabled = Number(data.page) >= Number(data.pages);
      pager.append(prev, el('span', 'muted pg-tabular', `${data.page} / ${data.pages}`), next);
      card.append(pager);
    }

    shell.replaceChildren(header, card);
  }

  await load();
}

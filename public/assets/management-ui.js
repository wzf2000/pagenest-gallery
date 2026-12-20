// Independently implemented management views. All dynamic content uses DOM text.
import { formatQuotaLabel } from './ui/storage-ui.js';
import { openConfirmModal } from './ui/settings-shell.js';

const statusNames = { approved: '已通过', pending: '待审核', rejected: '已拒绝' };
const roleNames = { user: '用户', manager: '内容管理员', admin: '管理员' };

function openUserQuotaModal(ctx, user, onSaved) {
  const { el, api, t, notify } = ctx;
  let dialog = document.getElementById('manage-user-quota-dialog');
  if (!dialog) {
    dialog = el('dialog', 'modal pg-quota-dialog');
    dialog.id = 'manage-user-quota-dialog';
    document.body.append(dialog);
  }
  dialog.className = 'modal pg-quota-dialog';
  dialog.setAttribute('aria-labelledby', 'manage-user-quota-title');

  const head = el('div', 'modal-header');
  const titleEl = el('h2', '', `${t('调整用户配额')} · @${user.username}`);
  titleEl.id = 'manage-user-quota-title';
  const closeBtn = el('button', 'close-button', '×');
  closeBtn.type = 'button';
  closeBtn.setAttribute('aria-label', t('关闭'));
  head.append(titleEl, closeBtn);

  const form = el('form', 'modal-body');
  const currentQuota = user.quota_bytes;
  const hasCustom = typeof currentQuota === 'number' && currentQuota >= 0;

  const toggleWrap = el('label', 'settings-checkbox check-option');
  const customCheck = el('input');
  customCheck.type = 'checkbox';
  customCheck.checked = hasCustom;
  toggleWrap.append(customCheck, el('span', '', t('为该用户设置独立配额（取消勾选则继承全站默认）')));

  const row = el('div', 'form-grid');
  const valField = el('div', 'field');
  const valLabel = el('label', '', t('配额数值'));
  valLabel.htmlFor = 'quota-modal-value';
  const valInput = el('input');
  valInput.type = 'number';
  valInput.id = 'quota-modal-value';
  valInput.min = '0';
  valInput.step = 'any';

  const unitField = el('div', 'field');
  const unitLabel = el('label', '', t('单位'));
  unitLabel.htmlFor = 'quota-modal-unit';
  const unitSelect = el('select');
  unitSelect.id = 'quota-modal-unit';
  for (const [mult, text] of [['1073741824', 'GiB'], ['1048576', 'MiB'], ['1024', 'KiB'], ['1', 'Bytes']]) {
    const opt = el('option', '', text);
    opt.value = mult;
    unitSelect.append(opt);
  }

  let initUnit = '1048576';
  let initVal = '512';
  if (hasCustom) {
    if (currentQuota === 0) {
      initUnit = '1048576';
      initVal = '0';
    } else if (currentQuota % 1073741824 === 0) {
      initUnit = '1073741824';
      initVal = String(currentQuota / 1073741824);
    } else if (currentQuota % 1048576 === 0) {
      initUnit = '1048576';
      initVal = String(currentQuota / 1048576);
    } else if (currentQuota % 1024 === 0) {
      initUnit = '1024';
      initVal = String(currentQuota / 1024);
    } else {
      initUnit = '1';
      initVal = String(currentQuota);
    }
  }
  unitSelect.value = initUnit;
  valInput.value = initVal;

  const syncDisabled = () => {
    valInput.disabled = !customCheck.checked;
    unitSelect.disabled = !customCheck.checked;
  };
  customCheck.addEventListener('change', syncDisabled);
  syncDisabled();

  valField.append(valLabel, valInput);
  unitField.append(unitLabel, unitSelect);
  row.append(valField, unitField);

  const hint = el('p', 'muted form-hint', `${t('当前已用')}: ${ctx.bytes(user.used_bytes || 0)}`);
  const errBox = el('div', 'error-box');
  errBox.hidden = true;
  errBox.setAttribute('role', 'alert');

  const actions = el('div', 'form-actions');
  const cancelBtn = el('button', 'button ghost', t('取消'));
  cancelBtn.type = 'button';
  const submitBtn = el('button', 'button primary', t('保存配额'));
  submitBtn.type = 'submit';
  actions.append(cancelBtn, submitBtn);

  form.append(toggleWrap, row, hint, errBox, actions);
  dialog.replaceChildren(head, form);

  const close = () => { if (dialog.open) dialog.close(); };
  closeBtn.addEventListener('click', close);
  cancelBtn.addEventListener('click', close);

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    errBox.hidden = true;
    let quotaBytes = null;
    if (customCheck.checked) {
      const rawNum = Number(valInput.value);
      const mult = Number(unitSelect.value);
      if (!Number.isFinite(rawNum) || rawNum < 0) {
        errBox.hidden = false;
        errBox.textContent = t('请输入非负有效配额数值。');
        return;
      }
      quotaBytes = Math.round(rawNum * mult);
    }
    submitBtn.disabled = true;
    try {
      await api('/api/manage/users/' + encodeURIComponent(user.id) + '/quota', {
        method: 'PATCH',
        body: { quota_bytes: quotaBytes },
      });
      close();
      notify(t('用户配额已更新'));
      await onSaved();
    } catch (caught) {
      errBox.hidden = false;
      errBox.textContent = caught?.message || t('更新配额失败');
      submitBtn.disabled = false;
    }
  });

  if (typeof dialog.showModal === 'function') dialog.showModal();
  else dialog.setAttribute('open', '');
}

function ui(ctx) {
  const el = ctx.el;
  const button = (label, action, kind = 'secondary small') => ctx.makeButton(label, kind, action);
  const field = (label, name, value = '', { type = 'text', multiline = false, required = false, maximum } = {}) => {
    const wrap = el('div', 'field'); const id = 'manage-' + name;
    const title = el('label', '', label); title.htmlFor = id;
    const input = el(multiline ? 'textarea' : 'input'); input.id = id; input.name = name;
    if (!multiline) input.type = type; else input.rows = 9;
    input.value = value ?? ''; input.required = required;
    if (maximum) input.maxLength = maximum;
    wrap.append(title, input); return { wrap, input };
  };
  const select = (values, value, name) => {
    const input = el('select'); if (name) input.name = name;
    for (const [key, label] of values) { const option = el('option', '', label); option.value = key; input.append(option); }
    input.value = value; return input;
  };
  const error = (root, caught) => {
    let box = root.querySelector('[data-manage-error]');
    if (!box) { box = el('div', 'error-box'); box.dataset.manageError = ''; root.prepend(box); }
    box.hidden = false; box.textContent = caught?.message || String(caught);
  };
  const clearError = (root) => { const box = root.querySelector('[data-manage-error]'); if (box) box.hidden = true; };
  const submit = (form, action, onFinally = null) => {
    form.addEventListener('submit', async (event) => {
      event.preventDefault(); if (form.dataset.busy === '1') return;
      form.dataset.busy = '1'; clearError(form);
      const controls = [...form.querySelectorAll('button')]; controls.forEach((item) => { item.disabled = true; });
      try { await action(new FormData(form)); }
      catch (caught) { if (form.isConnected) error(form, caught); }
      finally {
        delete form.dataset.busy;
        controls.forEach((item) => { item.disabled = false; });
        if (typeof onFinally === 'function') onFinally();
      }
    });
  };
  const cardHead = (title, description = '') => {
    const head = el('div', 'pg-settings-card-head');
    head.append(el('h2', '', title));
    if (description) head.append(el('p', 'muted', description));
    return head;
  };
  const save = (text = '保存修改') => { const control = el('button', 'button primary', text); control.type = 'submit'; return control; };
  const table = (headings) => {
    const wrapper = el('div', 'management-table-wrap manage-table-wrap'); const node = el('table', 'management-table manage-table');
    const head = el('thead'); const row = el('tr'); headings.forEach((text) => row.append(el('th', '', text)));
    head.append(row); const body = el('tbody'); node.append(head, body); wrapper.append(node); return { wrapper, body };
  };
  const cell = (content) => { const node = el('td'); node.append(content instanceof Node ? content : document.createTextNode(String(content ?? ''))); return node; };
  return { el, button, field, select, error, clearError, submit, cardHead, save, table, cell };
}

function paging(ctx, u, container, result, reload) {
  if (result.pages <= 1) return;
  const nav = u.el('nav', 'listing-pager'); nav.setAttribute('aria-label', '管理列表分页');
  const previous = u.button('上一页', () => reload(Number(result.page) - 1)); previous.disabled = result.page <= 1;
  const next = u.button('下一页', () => reload(Number(result.page) + 1)); next.disabled = result.page >= result.pages;
  nav.append(previous, u.el('span', 'muted', `${result.page} / ${result.pages}`), next); container.append(nav);
}

function frame(ctx, view, mode) {
  const u = ui(ctx); const admin = ctx.state.user?.role === 'admin'; const features = ctx.state.features;
  if (typeof ctx.managementFrame === 'function') {
    const content = ctx.managementFrame(mode);
    return { u, content, admin };
  }
  const bar = u.el('div', 'top-sub-bar'); const header = u.el('div', 'content-width listing-header management-header');
  const heading = u.el('h1', '', '管理'); const tabs = u.el('nav', 'listing-tabs management-tabs manage-tabs'); tabs.setAttribute('aria-label', '站点管理');
  const modes = [['overview', '概览'], ['images', '图片']];
  if (admin) {
    modes.push(['users', '用户'], ['settings', '设置'], ['storage', '存储治理'], ['audit', '审计日志']);
    if (features.categories) modes.push(['categories', '分类']);
    if (features.tags) modes.push(['tags', '标签']);
    if (features.custom_pages) modes.push(['pages', '页面']);
    if (features.ip_bans) modes.push(['ip-bans', 'IP 封禁']);
  }
  for (const [key, label] of modes) {
    const path = '/manage/' + key; const link = ctx.routeLink(label, path, mode === key ? 'active' : '');
    if (mode === key) link.setAttribute('aria-current', 'page'); tabs.append(link);
  }
  header.append(heading, tabs); bar.append(header);
  const content = u.el('section', 'content-width management-content settings-content'); content.id = 'management-content';
  view.replaceChildren(bar, content); return { u, content, admin };
}

export async function mountManagement(ctx, view, route = location.pathname) {
  const features = ctx.state.features; const actor = ctx.state.user?.id;
  const match = String(route).split('?')[0].replace(/\/$/, '').match(/^\/manage(?:\/([a-z-]+))?$/);
  const mode = match?.[1] || 'overview';
  if (!features.management || !['admin', 'manager'].includes(ctx.state.user?.role)) {
    view.replaceChildren(ctx.el('div', 'content-width empty-state', '当前账号没有管理权限。')); return;
  }
  const { u, content, admin } = frame(ctx, view, mode);
  const active = () => content.isConnected && ctx.state.user?.id === actor;
  if (!admin && !['overview', 'images'].includes(mode)) { content.append(u.el('div', 'error-box', '该页面需要管理员权限。')); return; }
  const request = (path, options = {}) => ctx.api(path, { signal: ctx.state.routeController?.signal, ...options });
  const safely = async (action) => { try { await action(); } catch (caught) { if (active() && caught.name !== 'AbortError') u.error(content, caught); } };

  async function overview() {
    const result = await request('/api/manage/overview'); if (!active()) return;
    const card = u.el('section', 'pg-settings-card pg-settings-card-wide');
    card.append(u.cardHead('站点概览', '查看当前注册用户、媒体库总量与待审核队列概况。'));
    const list = u.el('dl', 'management-totals');
    for (const [key, label] of [['users', '用户'], ['images', '图片'], ['albums', '相册'], ['pending', '待审核图片']]) {
      if (result.totals?.[key] === null || result.totals?.[key] === undefined) continue;
      const tile = u.el('div', 'management-total-card');
      tile.append(u.el('dt', '', label), u.el('dd', '', Number(result.totals?.[key] || 0)));
      list.append(tile);
    }
    const size = Number(result.totals?.bytes || 0);
    const sizeTile = u.el('div', 'management-total-card');
    sizeTile.append(u.el('dt', '', '原图体积'), u.el('dd', '', `${(size / 1048576).toFixed(2)} MiB`));
    list.append(sizeTile);
    card.append(list, u.el('p', 'muted form-hint', '原图体积是数据库记录的原文件字节数，不包含缩略图与中图。'));
    if (features.moderation) card.append(u.el('div', 'action-row', ctx.routeLink('查看待审核图片', '/manage/images?status=pending', 'button secondary')));
    content.replaceChildren(card);
  }

  let imageRequestVersion = 0;
  let imageKeyController = null;
  async function images(page = 1, status = new URLSearchParams(location.search).get('status') || 'all', query = '') {
    if (!['all', 'pending', 'approved', 'rejected'].includes(status)) status = 'all';
    imageKeyController?.abort(); imageKeyController = null;
    const intent = ++imageRequestVersion; content.setAttribute('aria-busy', 'true');
    content.querySelectorAll('.moderation-queue-grid input, .moderation-toolbar button, .moderation-card-actions button').forEach(control => { control.disabled = true; });
    let result;
    try { result = await request(`/api/manage/images?page=${page}&status=${status}&q=${encodeURIComponent(query)}`); }
    catch (caught) {
      if (!active() || intent !== imageRequestVersion) return; content.removeAttribute('aria-busy');
      if (caught?.name === 'AbortError') return;
      const failCard = u.el('section', 'pg-settings-card pg-settings-card-wide');
      const failure = u.el('div', 'error-box', caught?.message || '审核列表暂时无法读取。'); failure.setAttribute('role', 'alert');
      const scope = u.el('p', 'muted form-hint', `审核状态：${statusNames[status] || '全部状态'}${query ? ' · 关键词：' + query : ''}`);
      const retry = u.button('重新读取审核列表', () => { if (active()) safely(() => images(page, status, query)); });
      failCard.append(u.cardHead('审核列表暂时无法读取'), scope, failure, retry);
      content.replaceChildren(failCard); return;
    }
    if (!active() || intent !== imageRequestVersion) return;
    if (Number(result.total) > 0 && Number(result.page) > Number(result.pages)) return images(Math.max(1, Number(result.pages)), status, query);
    content.removeAttribute('aria-busy'); const currentList = () => active() && intent === imageRequestVersion;

    const card = u.el('section', 'pg-settings-card pg-settings-card-wide');
    card.append(u.cardHead(`图片 (${result.total})`, features.moderation ? '批量审核、快速筛选与单张查验；支持 j/k 切换、x 勾选、a 通过、r 拒绝。' : '按状态或关键词检索站点已上传图片。'));

    const filters = u.el('form', 'management-filters'); filters.id = 'management-image-filter';
    const statusInput = u.select([['all', '全部状态'], ['pending', '待审核'], ['approved', '已通过'], ['rejected', '已拒绝']], status, 'status'); statusInput.setAttribute('aria-label', '审核状态');
    if (!features.moderation) statusInput.hidden = true;
    const search = u.el('input'); search.type = 'search'; search.name = 'q'; search.value = query; search.placeholder = '搜索图片标题或文件名'; search.setAttribute('aria-label', '搜索管理图片');
    filters.append(statusInput, search, u.save('筛选')); u.submit(filters, (data) => images(1, String(data.get('status')), String(data.get('q')).trim()));
    card.append(filters);

    if (!result.items.length) {
      card.append(u.el('p', 'empty-state', '没有符合条件的图片。'));
      content.replaceChildren(card);
      return;
    }

    const selected = new Set(), choices = [];
    let focusedIndex = 0;
    let count, approve, reject, clear, moderating = false;
    const all = u.el('input'); all.type = 'checkbox'; all.id = 'management-select-page'; all.setAttribute('aria-label', '选择本页全部图片');

    if (features.moderation) {
      const toolbar = u.el('div', 'moderation-toolbar');
      const left = u.el('div', 'moderation-toolbar-left');
      const selectAllLabel = u.el('label', 'moderation-select-all');
      selectAllLabel.append(all, u.el('span', '', '全选本页'));
      count = u.el('span', 'muted'); count.id = 'management-selection-count'; count.setAttribute('role', 'status');
      left.append(selectAllLabel, count);

      const right = u.el('div', 'moderation-toolbar-right management-actions manage-actions');
      approve = u.button('批准所选', () => moderate([...selected], 'approve'), 'primary small'); approve.id = 'management-approve';
      reject = u.button('拒绝所选', () => moderate([...selected], 'reject'), 'danger small'); reject.id = 'management-reject';
      clear = u.button('清空选择', () => { selected.clear(); updateActions(); }); clear.id = 'management-clear-selection';
      right.append(approve, reject, clear);
      toolbar.append(left, right);

      const hints = u.el('div', 'moderation-shortcut-hints');
      hints.setAttribute('aria-label', '审核键盘快捷键提示');
      hints.innerHTML = '<span>快捷键（非输入态）：</span><span><kbd>j</kbd>/<kbd>k</kbd> 移动焦点</span><span><kbd>x</kbd> 勾选</span><span><kbd>a</kbd> 通过当前/已选</span><span><kbd>r</kbd> 拒绝当前/已选</span>';
      card.append(toolbar, hints);
    }

    const queueGrid = u.el('div', 'moderation-queue-grid');
    const privacy = { public: '公开', unlisted: '仅链接', private: '私密' };

    const setFocus = (nextIndex) => {
      if (!choices.length) return;
      focusedIndex = Math.max(0, Math.min(choices.length - 1, nextIndex));
      choices.forEach((choice, idx) => choice.card.classList.toggle('is-focused', idx === focusedIndex));
    };

    const updateActions = () => {
      const text = `已选 ${selected.size} 张`; if (count && count.textContent !== text) count.textContent = text;
      all.checked = selected.size === result.items.length; all.indeterminate = selected.size > 0 && !all.checked; all.disabled = moderating;
      choices.forEach((choice) => {
        const checked = selected.has(choice.id);
        choice.input.checked = checked;
        choice.input.disabled = moderating;
        choice.card.classList.toggle('is-selected', checked);
        for (const btn of choice.actionButtons) btn.disabled = moderating;
      });
      for (const control of [approve, reject, clear]) if (control) control.disabled = moderating || !selected.size;
    };

    const moderate = async (ids, action) => {
      const targetIds = Array.isArray(ids) ? ids.filter(Boolean) : [];
      if (!targetIds.length || moderating || !currentList()) return;
      moderating = true; updateActions();
      try {
        const res = await request('/api/manage/images/moderate', { method: 'POST', body: { ids: targetIds, action } });
        if (!currentList()) return;
        ctx.notify(`${res.count} 张图片已${action === 'approve' ? '通过' : '拒绝'}`);
        await images(page, status, query);
      } catch (caught) { if (currentList() && caught?.name !== 'AbortError') u.error(card, caught); }
      finally { moderating = false; if (currentList()) updateActions(); }
    };

    all.addEventListener('change', () => {
      selected.clear();
      if (all.checked) result.items.forEach((item) => selected.add(item.id));
      updateActions();
    });

    result.items.forEach((image, idx) => {
      const itemCard = u.el('article', 'moderation-card');
      itemCard.dataset.id = image.id;
      const media = u.el('div', 'moderation-card-media');

      const choose = u.el('input');
      choose.type = 'checkbox';
      choose.setAttribute('aria-label', '选择 ' + (image.title || image.filename));
      choose.addEventListener('change', () => {
        setFocus(idx);
        if (choose.checked) selected.add(image.id); else selected.delete(image.id);
        updateActions();
      });
      if (features.moderation) {
        const checkWrap = u.el('label', 'moderation-card-check');
        checkWrap.append(choose);
        media.append(checkWrap);
      }

      const preview = ctx.routeLink('', '/image/' + image.id, 'moderation-preview');
      preview.setAttribute('aria-label', '查看图片：' + (image.title || image.filename));
      let source = null;
      try {
        const url = new URL(image.thumb_url, location.origin);
        if (url.origin === location.origin && !url.username && !url.password && !url.search && !url.hash && url.pathname === '/media/' + image.id + '/thumb') source = url.pathname;
      } catch {}
      if (source) {
        const photo = u.el('img'); photo.src = source; photo.alt = image.title || image.filename; photo.loading = 'lazy'; photo.decoding = 'async'; photo.width = 240; photo.height = 180;
        photo.addEventListener('error', () => preview.replaceChildren(u.el('span', '', '查看图片')), { once: true });
        preview.append(photo);
      } else preview.append(u.el('span', '', '查看图片'));
      media.append(preview);

      const modStatus = image.moderation_status || 'approved';
      const statusBadge = u.el('span', `moderation-card-status moderation-badge-${modStatus}`, statusNames[modStatus] || '已通过');
      media.append(statusBadge);

      const body = u.el('div', 'moderation-card-body');
      const titleEl = u.el('div', 'moderation-card-title', image.title || image.filename);
      titleEl.title = image.title || image.filename || '';
      const metaEl = u.el('div', 'moderation-card-meta');
      const ownerName = image.owner?.display_name || image.owner?.username || image.username || '访客';
      const visText = privacy[image.effective_visibility || image.visibility] || '—';
      metaEl.append(u.el('span', '', ownerName), u.el('span', '', '·'), u.el('span', '', visText));
      body.append(titleEl, metaEl);

      const cardActions = u.el('div', 'moderation-card-actions');
      const actionButtons = [];
      if (features.moderation) {
        const cardApprove = u.button('通过', () => { setFocus(idx); moderate([image.id], 'approve'); }, 'secondary small');
        const cardReject = u.button('拒绝', () => { setFocus(idx); moderate([image.id], 'reject'); }, 'danger small');
        actionButtons.push(cardApprove, cardReject);
        cardActions.append(cardApprove, cardReject);
      }
      if (image.url_viewer) {
        cardActions.append(ctx.routeLink('查看', new URL(image.url_viewer, location.origin).pathname, 'button ghost small moderation-view-link'));
      } else {
        cardActions.append(ctx.routeLink('查看', '/image/' + image.id, 'button ghost small moderation-view-link'));
      }

      itemCard.addEventListener('click', (event) => {
        if (event.target.closest('button, a, input, label')) return;
        setFocus(idx);
      });

      itemCard.append(media, body, cardActions);
      queueGrid.append(itemCard);
      choices.push({ input: choose, card: itemCard, id: image.id, actionButtons });
    });

    card.append(queueGrid);
    content.replaceChildren(card);
    if (features.moderation) {
      updateActions();
      if (choices.length) setFocus(0);
      imageKeyController = new AbortController();
      const routeSig = ctx.state.routeController?.signal;
      if (routeSig) routeSig.addEventListener('abort', () => imageKeyController?.abort(), { once: true });
      document.addEventListener('keydown', (event) => {
        if (!currentList() || !queueGrid.isConnected || moderating) return;
        if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
        if (document.querySelector('dialog[open]')) return;
        const t = event.target;
        if (t && (['INPUT', 'TEXTAREA', 'SELECT', 'OPTION'].includes(t.tagName) || t.isContentEditable)) return;
        const key = event.key.toLowerCase();
        if (key === 'j' || event.key === 'ArrowDown') {
          event.preventDefault();
          setFocus(focusedIndex + 1);
          choices[focusedIndex]?.card.scrollIntoView({ block: 'nearest' });
        } else if (key === 'k' || event.key === 'ArrowUp') {
          event.preventDefault();
          setFocus(focusedIndex - 1);
          choices[focusedIndex]?.card.scrollIntoView({ block: 'nearest' });
        } else if (key === 'x') {
          event.preventDefault();
          const current = choices[focusedIndex];
          if (!current) return;
          if (selected.has(current.id)) selected.delete(current.id); else selected.add(current.id);
          updateActions();
        } else if (key === 'a') {
          event.preventDefault();
          const targets = selected.size ? [...selected] : [choices[focusedIndex]?.id].filter(Boolean);
          moderate(targets, 'approve');
        } else if (key === 'r') {
          event.preventDefault();
          const targets = selected.size ? [...selected] : [choices[focusedIndex]?.id].filter(Boolean);
          moderate(targets, 'reject');
        }
      }, { signal: imageKeyController.signal });
    }
    paging(ctx, u, card, result, (next) => safely(() => images(next, status, query)));
  }

  async function users(page = 1, query = new URLSearchParams(location.search).get('q') || '') {
    const result = await request(`/api/manage/users?page=${page}&q=${encodeURIComponent(query)}`); if (!active()) return;
    const card = u.el('section', 'pg-settings-card pg-settings-card-wide');
    card.append(u.cardHead(`用户 (${result.total})`, '管理注册用户的角色权限、启用状态与个人存储配额。'));
    const filters = u.el('form', 'management-filters'); const search = u.el('input'); search.type = 'search'; search.name = 'q'; search.value = query; search.placeholder = '用户名或邮箱'; search.setAttribute('aria-label', '搜索用户');
    filters.append(search, u.save('搜索')); u.submit(filters, (data) => users(1, String(data.get('q')).trim())); card.append(filters);
    const table = u.table(['用户', '邮箱', '存储配额', '角色', '状态', '操作']);
    for (const user of result.items) {
      const row = u.el('tr'); const role = u.select(Object.entries(roleNames), user.role, 'role'); role.setAttribute('aria-label', user.username + '的角色');
      const status = u.select([['active', '正常'], ['disabled', '已停用']], user.status, 'status'); status.setAttribute('aria-label', user.username + '的状态');
      const self = user.id === actor; if (self) { role.disabled = true; status.disabled = true; }

      const quotaBox = u.el('div', 'pg-user-quota-cell');
      const usedBytes = Number(user.used_bytes || 0);
      const limitBytes = user.effective_quota_bytes === null || user.effective_quota_bytes === undefined ? null : Number(user.effective_quota_bytes);
      const quotaLine = u.el('div', 'pg-tabular', limitBytes === null
        ? `${ctx.bytes(usedBytes)} / ${ctx.t('不限制')}`
        : `${ctx.bytes(usedBytes)} / ${formatQuotaLabel(limitBytes, user.quota_source, ctx)}`);
      quotaBox.append(quotaLine);
      if (limitBytes !== null) {
        const pct = limitBytes === 0 ? 100 : Math.min(100, Math.round((usedBytes / limitBytes) * 1000) / 10);
        const track = u.el('div', 'pg-quota-track is-inline');
        const fill = u.el('div', 'pg-quota-fill');
        if (pct >= 95) fill.classList.add('is-danger');
        else if (pct >= 80) fill.classList.add('is-warn');
        fill.style.width = `${pct}%`;
        track.append(fill);
        quotaBox.append(track);
      }

      const actions = u.el('div', 'action-row manage-actions');
      const quotaBtn = u.button('配额', () => {
        openUserQuotaModal(ctx, user, async () => { if (active()) await users(page, query); });
      }, 'ghost small');
      quotaBtn.dataset.userQuota = user.id;
      actions.append(quotaBtn);
      if (!self) {
        const update = u.button('保存', async () => {
          update.disabled = true;
          await safely(async () => { await request('/api/manage/users/' + user.id, { method: 'PATCH', body: { role: role.value, status: status.value } }); if (active()) ctx.notify('用户权限已更新'); });
          if (active()) update.disabled = false;
        });
        actions.append(update);
      } else {
        actions.append(u.el('span', 'muted', '当前账号'));
      }
      row.append(u.cell(ctx.routeLink(user.display_name || user.username, '/user/' + encodeURIComponent(user.username))), u.cell(user.email), u.cell(quotaBox), u.cell(role), u.cell(status), u.cell(actions)); table.body.append(row);
    }
    card.append(table.wrapper); paging(ctx, u, card, result, (next) => safely(() => users(next, query)));
    content.replaceChildren(card);
  }

  async function settings() {
    const result = await request('/api/manage/settings'); if (!active()) return;
    const values = result.settings || {}; content.replaceChildren();
    const policyCard = u.el('section', 'pg-settings-card');
    policyCard.append(u.cardHead('上传策略', '控制上传审核开关、默认水印处理与来源频率限制。'));
    const form = u.el('form', 'account-settings-form'); form.id = 'management-settings-form';
    const toggles = [];
    for (const [feature, key, label] of [['moderation', 'moderate_uploads', '新上传图片需要审核'], ['watermarks', 'watermark_enabled', '为新上传图片的缩略图和中图应用水印（原图保持原样）']]) {
      if (!features[feature]) continue;
      const wrap = u.el('label', 'settings-checkbox check-option'); const input = u.el('input'); input.type = 'checkbox'; input.name = key; input.checked = Boolean(values[key]);
      if (key === 'watermark_enabled' && !values.watermark_available) input.disabled = true;
      wrap.append(input, u.el('span', '', label)); form.append(wrap); toggles.push([key, input]);
    }
    let limit;
    if (features.upload_limits) {
      limit = u.field('每个来源每分钟最多上传图片数（0 表示不限制）', 'uploads_per_minute', values.uploads_per_minute || 0, { type: 'number' });
      limit.input.min = '0'; limit.input.max = '100000'; limit.input.step = '1'; form.append(limit.wrap);
    }
    let retention;
    if (features.trash) {
      retention = u.field('回收站自动清理周期（天，1–3650）', 'trash_retention_days', values.trash_retention_days ?? 30, { type: 'number' });
      retention.input.min = '1'; retention.input.max = '3650'; retention.input.step = '1'; form.append(retention.wrap);
    }
    let regModeSelect = null;
    if (features.accounts) {
      const regWrap = u.el('div', 'field');
      const regLbl = u.el('label', '', '注册开放策略');
      regLbl.htmlFor = 'manage-registration-mode';
      regModeSelect = u.select([
        ['open', '开放注册（任何人可注册）'],
        ['invite_only', '仅限邀请码注册'],
        ['closed', '暂停新用户注册'],
      ], values.registration_mode || 'open', 'registration_mode');
      regModeSelect.id = 'manage-registration-mode';
      regWrap.append(regLbl, regModeSelect);
      form.append(regWrap);
    }
    if (features.watermarks) form.append(u.el('p', 'muted form-hint', '水印图片、位置和透明度由服务器配置；启用前需要配置有效的水印图片。'));
    if (!toggles.length && !limit && !retention && !regModeSelect) policyCard.append(u.el('p', 'muted', '当前可选上传策略模块均已关闭。'));
    else {
      let policyDirtyBar = null;
      const saveBtn = u.save(); form.append(saveBtn);
      policyDirtyBar = ctx.attachDirtyBar?.(form, { label: '保存修改', cleanText: '上传策略已保存', existingSubmit: saveBtn });
      u.submit(form, async () => {
        const body = Object.fromEntries(toggles.filter(([, input]) => !input.disabled).map(([key, input]) => [key, input.checked]));
        if (limit) body.uploads_per_minute = Number(limit.input.value);
        if (retention) body.trash_retention_days = Number(retention.input.value);
        if (regModeSelect) body.registration_mode = regModeSelect.value;
        if (!Object.keys(body).length) return;
        const saved = await request('/api/manage/settings', { method: 'PATCH', body });
        if (active()) {
          if (regModeSelect && saved.settings?.registration_mode) {
            ctx.state.site = { ...ctx.state.site, registration_mode: saved.settings.registration_mode };
            ctx.state.providers = { ...ctx.state.providers, registration_mode: saved.settings.registration_mode };
          }
          policyDirtyBar?.markClean(true);
          ctx.notify('上传策略已保存');
        }
      }, () => { policyDirtyBar?.refresh(); });
      policyCard.append(form);
    }
    content.append(policyCard);

    const siteCard = u.el('section', 'pg-settings-card');
    siteCard.append(u.cardHead('首页与文字品牌', '设置站点名称、首页欢迎区文案与默认入口模式。'));
    const site = values.site || result.site || ctx.state.site || {};
    const siteForm = u.el('form', 'account-settings-form'); siteForm.id = 'management-site-form';
    const topGrid = u.el('div', 'form-grid');
    topGrid.append(
      u.field('站点名称', 'site-name', site.name || '', { maximum: 120, required: true, multiline: false }).wrap,
      u.field('首页按钮文字', 'site-home_cta', site.home_cta || '', { maximum: 80, required: true, multiline: false }).wrap,
    );
    siteForm.append(
      topGrid,
      u.field('首页标题', 'site-home_title', site.home_title || '', { maximum: 200, required: true, multiline: false }).wrap,
      u.field('首页说明', 'site-home_description', site.home_description || '', { maximum: 2000, required: false, multiline: true }).wrap,
    );
    const bottomGrid = u.el('div', 'form-grid');
    const modeField = u.el('div', 'field'); const modeLabel = u.el('label', '', '首页模式'); modeLabel.htmlFor = 'manage-site-home_mode';
    const mode = u.select([['landing', '欢迎页'], ['split', '欢迎页与图片墙'], ['gallery', '图片墙'], ['upload', '上传页']], site.home_mode || 'landing', 'site-home_mode'); mode.id = 'manage-site-home_mode';
    modeField.append(modeLabel, mode);
    bottomGrid.append(modeField, u.field('页脚文字', 'site-footer_text', site.footer_text ?? 'Gallery', { maximum: 500 }).wrap);
    siteForm.append(bottomGrid);
    const siteSave = u.save('保存首页与品牌'); siteForm.append(siteSave);
    const siteDirtyBar = ctx.attachDirtyBar?.(siteForm, { label: '保存首页与品牌', cleanText: '首页与品牌已保存', existingSubmit: siteSave });
    u.submit(siteForm, async (data) => {
      const siteValues = Object.fromEntries([...data].map(([key, value]) => [key.slice(5), value]));
      const changed = await request('/api/manage/settings', { method: 'PATCH', body: { site: siteValues } });
      if (!active()) return;
      const saved = changed.settings?.site || changed.site;
      if (saved && ctx.onSiteUpdate) ctx.onSiteUpdate({ ...ctx.state.site, ...saved });
      else if (ctx.refreshSite) await ctx.refreshSite();
      siteDirtyBar?.markClean(true);
      ctx.notify('首页与品牌已保存');
    }, () => { siteDirtyBar?.refresh(); });
    siteCard.append(siteForm); content.append(siteCard);
  }

  async function metadata(type) {
    if (!features[type]) { content.replaceChildren(u.el('section', 'pg-settings-card', u.el('p', 'muted', '该功能已关闭。'))); return; }
    const isTags = type === 'tags';
    const label = isTags ? '标签' : '分类';
    const result = await request('/api/' + type + (isTags ? '?include_empty=1' : '')); if (!active()) return;
    const items = Array.isArray(result.items) ? result.items : [];
    const card = u.el('section', 'pg-settings-card pg-settings-card-wide');
    card.append(u.cardHead(label + '管理', isTags ? '创建、编辑、合并与清理公开标签。' : `创建、编辑与整理公开${label}。`));
    const editor = u.el('div', 'management-page-editor'); editor.id = 'management-metadata-editor';
    const topActions = u.el('div', 'action-row pg-taxonomy-toolbar');
    const create = u.button('创建' + label, () => editMetadata(null), 'primary'); create.id = 'management-create-' + type;
    topActions.append(create);

    let pruneBtn = null;
    if (isTags) {
      pruneBtn = u.button(ctx.t('清理未使用标签'), async () => {
        if (!active()) return;
        pruneBtn.disabled = true;
        try {
          const preview = await request('/api/tags/prune-unused', { method: 'POST', body: { dry_run: true } });
          if (!active()) return;
          const count = Number(preview.count || 0);
          if (count === 0) {
            ctx.notify(ctx.t('没有可清理的未使用孤立标签'));
            return;
          }
          const namesPreview = Array.isArray(preview.names) ? preview.names.slice(0, 12).join('、') : '';
          const suffix = preview.names?.length > 12 ? ` …` : '';
          await openConfirmModal(ctx, {
            title: '清理未使用标签',
            message: `${ctx.t('检测到')} ${count} ${ctx.t('个未被任何图片、相册或用户引用的孤立标签')}：${namesPreview}${suffix}`,
            notice: ctx.t('确认后将永久移除这些孤立标签，不会影响任何图片或相册。'),
            confirmLabel: '确认清理',
            cancelLabel: '取消',
            danger: true,
            onConfirm: async () => {
              const done = await request('/api/tags/prune-unused', { method: 'POST', body: { dry_run: false } });
              ctx.notify(`${ctx.t('已清理')} ${Number(done.count || 0)} ${ctx.t('个未使用标签')}`);
              if (active()) await metadata('tags');
            },
          });
        } catch (caught) {
          if (active() && caught?.name !== 'AbortError') u.error(card, caught);
        } finally {
          if (pruneBtn.isConnected) pruneBtn.disabled = false;
        }
      }, 'secondary');
      pruneBtn.id = 'tag-prune-unused-btn';
      topActions.append(pruneBtn);
    }
    card.append(topActions, editor);

    const selectedIds = new Set();
    let mergeForm = null;
    let mergeTarget = null;
    let mergeSubmit = null;
    let mergeHint = null;
    let selectAll = null;
    const tagCheckboxes = [];

    function syncMergeControls() {
      if (!isTags || !mergeForm || !mergeTarget || !mergeSubmit) return;
      const targetId = mergeTarget.value;
      const effectiveSources = [...selectedIds].filter((id) => id !== targetId);
      const valid = Boolean(targetId) && effectiveSources.length >= 1;
      mergeSubmit.disabled = !valid;
      if (selectAll) {
        selectAll.checked = items.length > 0 && selectedIds.size === items.length;
        selectAll.indeterminate = selectedIds.size > 0 && selectedIds.size < items.length;
      }
      if (mergeHint) {
        if (!selectedIds.size) {
          mergeHint.textContent = ctx.t('在下方表格勾选至少一个源标签，再选择要保留的目标标签。');
        } else if (!targetId) {
          mergeHint.textContent = `${ctx.t('已选择')} ${selectedIds.size} ${ctx.t('个标签')}，${ctx.t('请选择目标标签。')}`;
        } else if (!effectiveSources.length) {
          mergeHint.textContent = ctx.t('源标签不能与目标标签相同，请另选目标标签。');
        } else {
          const targetName = items.find((item) => item.id === targetId)?.name || '';
          mergeHint.textContent = `${ctx.t('将合并')} ${effectiveSources.length} ${ctx.t('个源标签至')}「${targetName}」`;
        }
      }
    }

    if (isTags && items.length >= 2) {
      mergeForm = u.el('form', 'pg-tag-merge-form');
      mergeForm.id = 'tag-merge-form';
      const mergeRow = u.el('div', 'pg-tag-merge-row');
      const targetLabel = u.el('label', '', ctx.t('合并所选标签到目标标签'));
      targetLabel.htmlFor = 'tag-merge-target';
      mergeTarget = u.el('select');
      mergeTarget.id = 'tag-merge-target';
      mergeTarget.name = 'target_id';
      const emptyOpt = u.el('option', '', ctx.t('请选择目标标签…'));
      emptyOpt.value = '';
      mergeTarget.append(emptyOpt);
      for (const item of items) {
        const opt = u.el('option', '', `${item.name} (${Number(item.image_count || 0)})`);
        opt.value = item.id;
        mergeTarget.append(opt);
      }
      mergeTarget.addEventListener('change', syncMergeControls);
      mergeSubmit = u.el('button', 'button primary small', ctx.t('合并所选标签'));
      mergeSubmit.type = 'submit';
      mergeSubmit.id = 'tag-merge-submit';
      mergeSubmit.disabled = true;
      mergeRow.append(targetLabel, mergeTarget, mergeSubmit);
      mergeHint = u.el('p', 'muted form-hint pg-tag-merge-hint');
      mergeHint.id = 'tag-merge-hint';
      mergeHint.setAttribute('role', 'status');
      mergeForm.append(mergeRow, mergeHint);
      u.submit(mergeForm, async () => {
        const targetId = mergeTarget.value;
        const sourceIds = [...selectedIds].filter((id) => id !== targetId);
        if (!targetId || !sourceIds.length) {
          throw new Error(ctx.t('请选择至少一个源标签和不同的目标标签。'));
        }
        const merged = await request('/api/tags/merge', {
          method: 'POST',
          body: { source_ids: sourceIds, target_id: targetId },
        });
        if (!active()) return;
        ctx.notify(`${ctx.t('已合并')} ${Number(merged.merged_count || sourceIds.length)} ${ctx.t('个标签')}，${ctx.t('更新图片索引')} ${Number(merged.affected_images || 0)}`);
        await metadata('tags');
      }, syncMergeControls);
      card.append(mergeForm);
      syncMergeControls();
    }

    const headings = isTags ? ['', '名称', '描述', '公开图片数', '操作'] : ['名称', '描述', '公开图片数', '操作'];
    const table = u.table(headings);
    if (isTags) {
      const firstTh = table.wrapper.querySelector('thead th');
      if (firstTh) {
        firstTh.className = 'pg-tag-check-col';
        selectAll = u.el('input');
        selectAll.type = 'checkbox';
        selectAll.id = 'tag-select-all';
        selectAll.setAttribute('aria-label', ctx.t('全选标签'));
        selectAll.addEventListener('change', () => {
          selectedIds.clear();
          if (selectAll.checked) items.forEach((entry) => selectedIds.add(entry.id));
          tagCheckboxes.forEach((cb) => { cb.checked = selectedIds.has(cb.dataset.tagId); });
          syncMergeControls();
        });
        firstTh.append(selectAll);
      }
    }

    for (const item of items) {
      const row = u.el('tr');
      row.dataset.tagId = item.id;
      const actions = u.el('div', 'action-row manage-actions');
      actions.append(u.button('编辑', () => editMetadata(item)), u.button('删除', async () => {
        if (!confirm('确定删除此' + label + '？图片本身会保留。')) return;
        await safely(async () => {
          await request('/api/' + type + '/' + item.id, { method: 'DELETE' });
          if (active()) { ctx.notify(label + '已删除'); await metadata(type); }
        });
      }, 'danger small'));
      const link = isTags && !item.image_count ? u.el('span', '', item.name) : ctx.routeLink(item.name, '/' + (isTags ? 'tag' : 'category') + '/' + item.id);
      if (isTags) {
        const cb = u.el('input', 'tag-select-checkbox');
        cb.type = 'checkbox';
        cb.dataset.tagId = item.id;
        cb.setAttribute('aria-label', `${ctx.t('选择标签')}：${item.name}`);
        cb.addEventListener('change', () => {
          if (cb.checked) selectedIds.add(item.id);
          else selectedIds.delete(item.id);
          syncMergeControls();
        });
        tagCheckboxes.push(cb);
        const checkTd = u.cell(cb);
        checkTd.className = 'pg-tag-check-col';
        row.append(checkTd);
      }
      row.append(u.cell(link), u.cell(item.description), u.cell(item.image_count), u.cell(actions));
      table.body.append(row);
    }
    card.append(table.wrapper);
    if (!items.length) card.append(u.el('p', 'muted', '还没有' + label + '。'));
    content.replaceChildren(card);
    function editMetadata(item) {
      editor.replaceChildren(u.el('h3', '', (item ? '编辑' : '创建') + label));
      const form = u.el('form', 'account-settings-form'); form.id = 'management-metadata-form'; form.dataset.type = type;
      const name = u.field('名称', 'metadata-name', item?.name || '', { required: true, maximum: 50 });
      const description = u.field('描述', 'metadata-description', item?.description || '', { multiline: true, maximum: 1000 });
      const actions = u.el('div', 'form-actions'); actions.append(u.save(item ? '保存' + label : '创建' + label), u.button('取消', () => editor.replaceChildren()));
      form.append(name.wrap, description.wrap, actions); editor.append(form); name.input.focus();
      u.submit(form, async (data) => {
        await request('/api/' + type + (item ? '/' + item.id : ''), { method: item ? 'PATCH' : 'POST', body: { name: String(data.get('metadata-name')), description: String(data.get('metadata-description')) } });
        if (active()) { ctx.notify(label + '已保存'); await metadata(type); }
      });
    }
  }

  async function pages() {
    if (!features.custom_pages) { content.replaceChildren(u.el('section', 'pg-settings-card', u.el('p', 'muted', '自定义页面功能已关闭。'))); return; }
    const result = await request('/api/manage/pages'); if (!active()) return;
    const card = u.el('section', 'pg-settings-card pg-settings-card-wide');
    card.append(u.cardHead('自定义页面'));
    const editor = u.el('div', 'management-page-editor');
    card.append(u.el('div', 'action-row', u.button('创建页面', () => editPage(null), 'primary')), editor);
    const table = u.table(['页面', '路径', '状态', '操作']);
    for (const page of result.items) {
      const row = u.el('tr'); const actions = u.el('div', 'action-row');
      actions.append(u.button('编辑', () => editPage(page)), u.button('删除', async () => {
        if (!confirm('确定删除此页面？')) return;
        await safely(async () => { await request('/api/manage/pages/' + page.id, { method: 'DELETE' }); if (active()) { ctx.notify('页面已删除'); await pages(); } });
      }, 'danger small'));
      row.append(u.cell(page.title), u.cell(page.status === 'published' ? ctx.routeLink('/page/' + page.slug, '/page/' + page.slug) : '/page/' + page.slug), u.cell(page.status === 'published' ? '已发布' : '草稿'), u.cell(actions)); table.body.append(row);
    }
    card.append(table.wrapper);
    content.replaceChildren(card);
    function editPage(page) {
      editor.replaceChildren(u.el('h3', '', page ? '编辑页面' : '创建页面'));
      const form = u.el('form', 'account-settings-form'); form.id = 'management-page-form';
      const title = u.field('标题', 'title', page?.title || '', { required: true, maximum: 200 });
      const slug = u.field('网址标识', 'slug', page?.slug || '', { required: true, maximum: 80 }); slug.input.pattern = '[a-z0-9]+(?:-[a-z0-9]+)*';
      const body = u.field('正文（纯文本）', 'body', page?.body || '', { multiline: true, required: true, maximum: 30000 });
      const status = u.select([['draft', '草稿'], ['published', '已发布']], page?.status || 'draft', 'status'); status.setAttribute('aria-label', '页面状态');
      const actions = u.el('div', 'form-actions'); actions.append(u.save(page ? '保存页面' : '创建页面'), u.button('取消', () => editor.replaceChildren()));
      form.append(title.wrap, slug.wrap, body.wrap, status, u.el('p', 'muted form-hint', '正文按纯文本展示，不执行 HTML 或脚本。'), actions); editor.append(form);
      u.submit(form, async (data) => { await request('/api/manage/pages' + (page ? '/' + page.id : ''), { method: page ? 'PATCH' : 'POST', body: Object.fromEntries(data) }); if (active()) { ctx.notify('页面已保存'); await pages(); } }); title.input.focus();
    }
  }

  async function bans() {
    if (!features.ip_bans) { content.replaceChildren(u.el('section', 'pg-settings-card', u.el('p', 'muted', 'IP 封禁功能已关闭。'))); return; }
    const result = await request('/api/manage/ip-bans'); if (!active()) return;
    const formCard = u.el('section', 'pg-settings-card');
    formCard.append(u.cardHead('IP 封禁', '限制指定 IP 访问或上传媒体。'));
    const form = u.el('form', 'account-settings-form'); form.id = 'management-ban-form';
    const ip = u.field('IP 地址', 'ip', '', { required: true, maximum: 45 });
    const reason = u.field('原因', 'reason', '', { maximum: 500 });
    const expires = u.field('到期时间（留空为长期封禁）', 'expires_at', '', { type: 'datetime-local' });
    const banGrid = u.el('div', 'form-grid'); banGrid.append(ip.wrap, expires.wrap);
    form.append(banGrid, reason.wrap, u.save('添加封禁'));
    u.submit(form, async (data) => { const date = String(data.get('expires_at') || ''); await request('/api/manage/ip-bans', { method: 'POST', body: { ip: String(data.get('ip')).trim(), reason: String(data.get('reason')).trim(), expires_at: date ? new Date(date).toISOString() : null } }); if (active()) { ctx.notify('封禁已保存'); await bans(); } });
    formCard.append(form);
    const listCard = u.el('section', 'pg-settings-card pg-settings-card-wide');
    listCard.append(u.cardHead('当前封禁列表'));
    const table = u.table(['IP', '原因', '到期时间', '操作']);
    for (const ban of result.items) {
      const row = u.el('tr'); const remove = u.button('解除封禁', async () => safely(async () => { await request('/api/manage/ip-bans/' + encodeURIComponent(ban.ip), { method: 'DELETE' }); if (active()) { ctx.notify('封禁已解除'); await bans(); } }));
      row.append(u.cell(ban.ip), u.cell(ban.reason), u.cell(ban.expires_at ? new Date(ban.expires_at).toLocaleString() : '长期'), u.cell(remove)); table.body.append(row);
    }
    listCard.append(table.wrapper);
    content.replaceChildren(formCard, listCard);
  }

  const render = { overview, images, users, settings, categories: () => metadata('categories'), tags: () => metadata('tags'), pages, 'ip-bans': bans }[mode];
  if (!render) { content.append(u.el('div', 'error-box', '没有找到该管理页面。')); return; }
  content.append(u.el('div', 'loading', '正在读取…')); await safely(render);
}

export async function mountPublicPage(ctx, view, slug) {
  const version = ctx.state.routeVersion;
  const { page } = await ctx.api('/api/pages/' + encodeURIComponent(slug), { signal: ctx.state.routeController?.signal });
  if (version !== ctx.state.routeVersion) return;
  const content = ctx.el('article', 'content-width settings-content public-page');
  content.append(ctx.el('h1', '', page.title));
  for (const paragraph of String(page.body || '').split(/\n\s*\n/)) {
    const node = ctx.el('p', 'public-page-paragraph', paragraph); content.append(node);
  }
  view.replaceChildren(content);
  document.title = page.title + (ctx.state.site?.name ? ' - ' + ctx.state.site.name : '');
}

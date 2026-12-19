// Revocable multi-link shares (/s/:token Showcase view, target Share Manager modal, /shares overview).
import { createJustifiedGrid } from './justified-grid.js';
import { openConfirmModal } from './settings-shell.js';

function isVideoItem(item) {
  return String(item?.mime || '').startsWith('video/');
}

function formatDateTime(iso, ctx) {
  if (!iso) return '';
  try {
    const lang = (ctx.currentLanguage?.() || document.documentElement.lang) === 'en' ? 'en-US' : 'zh-CN';
    return new Intl.DateTimeFormat(lang, {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(iso));
  } catch {
    return String(iso);
  }
}

function createCloseButton(label) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'close-button';
  btn.dataset.close = '';
  btn.setAttribute('aria-label', label);
  btn.textContent = '×';
  return btn;
}

function setFormError(form, message) {
  const box = form?.querySelector('[data-error]');
  if (!box) return;
  if (!message) {
    box.hidden = true;
    box.textContent = '';
    return;
  }
  box.textContent = message;
  box.hidden = false;
}

function statusMeta(item, t) {
  if (item?.revoked) return { label: t('已撤销'), tone: 'danger' };
  if (item?.expired) return { label: t('已过期'), tone: 'warn' };
  if (item?.target?.deleted) return { label: t('目标已删除'), tone: 'muted' };
  return { label: t('生效中'), tone: 'ok' };
}

function createBadge(ctx, text, tone = '') {
  return ctx.el('span', tone ? `pg-badge is-${tone}` : 'pg-badge', text);
}

function buildCreateShareForm(ctx, { targetType, targetId, onCreated }) {
  const { el, t, api, notify } = ctx;
  const form = el('form', 'pg-share-create-form');
  form.id = 'share-create-form';

  const row = el('div', 'pg-share-form-grid');

  const labelField = el('div', 'field');
  const labelLbl = el('label', '', t('链接备注'));
  labelLbl.htmlFor = 'share-label';
  const labelInput = el('input');
  labelInput.id = 'share-label';
  labelInput.name = 'label';
  labelInput.maxLength = 120;
  labelInput.placeholder = t('例如：客户交付 / 内部审阅（可选）');
  labelField.append(labelLbl, labelInput);

  const expiryField = el('div', 'field');
  const expiryLbl = el('label', '', t('有效期'));
  expiryLbl.htmlFor = 'share-expires';
  const expirySelect = el('select');
  expirySelect.id = 'share-expires';
  expirySelect.name = 'expires_in';
  for (const [value, text] of [
    ['', t('永久有效')],
    ['1h', t('1 小时')],
    ['1d', t('1 天')],
    ['7d', t('7 天')],
    ['30d', t('30 天')],
    ['90d', t('90 天')],
  ]) {
    const opt = el('option', '', text);
    opt.value = value;
    expirySelect.append(opt);
  }
  expiryField.append(expiryLbl, expirySelect);

  const passField = el('div', 'field');
  const passLbl = el('label', '', t('访问密码'));
  passLbl.htmlFor = 'share-password';
  const passInput = el('input');
  passInput.id = 'share-password';
  passInput.name = 'password';
  passInput.type = 'password';
  passInput.maxLength = 256;
  passInput.autocomplete = 'new-password';
  passInput.placeholder = t('留空则公开访问（4–256 位）');
  passField.append(passLbl, passInput);

  row.append(labelField, expiryField, passField);

  const optionsRow = el('div', 'pg-share-options-row');
  const dlLabel = el('label', 'settings-checkbox check-option');
  const dlCheck = el('input');
  dlCheck.type = 'checkbox';
  dlCheck.id = 'share-allow-download';
  dlCheck.name = 'allow_download';
  dlCheck.checked = true;
  dlLabel.append(dlCheck, el('span', '', t('允许访客下载原图')));

  const submitBtn = el('button', 'button primary', t('创建分享链接'));
  submitBtn.type = 'submit';
  optionsRow.append(dlLabel, submitBtn);

  const errBox = el('div', 'error-box');
  errBox.dataset.error = '';
  errBox.hidden = true;

  form.append(row, optionsRow, errBox);

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (submitBtn.disabled) return;
    setFormError(form, '');
    submitBtn.disabled = true;
    try {
      const payload = {
        target_type: targetType,
        target_id: targetId,
        label: labelInput.value.trim(),
        allow_download: dlCheck.checked,
      };
      if (expirySelect.value) payload.expires_in = expirySelect.value;
      if (passInput.value !== '') payload.password = passInput.value;
      const res = await api('/api/shares', { method: 'POST', body: payload });
      labelInput.value = '';
      passInput.value = '';
      expirySelect.value = '';
      dlCheck.checked = true;
      notify?.(t('已创建新分享链接'));
      onCreated?.(res.share);
    } catch (error) {
      setFormError(form, error.message || t('创建分享链接失败'));
    } finally {
      submitBtn.disabled = false;
    }
  });

  return form;
}

function buildEmbedSnippetPanel(ctx, { embedPath, title = '' } = {}) {
  const { el, t, copyText, makeButton } = ctx;
  const panel = el('div', 'pg-share-embed-panel');
  panel.hidden = true;

  const controls = el('div', 'pg-share-embed-controls');

  const themeField = el('label', 'pg-share-embed-field');
  themeField.append(el('span', '', t('主题')));
  const themeSelect = el('select');
  themeSelect.name = 'embed_theme';
  for (const [val, label] of [['auto', t('跟随系统')], ['light', t('浅色')], ['dark', t('深色')]]) {
    const opt = el('option', '', label);
    opt.value = val;
    themeSelect.append(opt);
  }
  themeField.append(themeSelect);

  const layoutField = el('label', 'pg-share-embed-field');
  layoutField.append(el('span', '', t('布局')));
  const layoutSelect = el('select');
  layoutSelect.name = 'embed_layout';
  for (const [val, label] of [['justified', t('自适应')], ['grid', t('网格')], ['strip', t('胶片条')]]) {
    const opt = el('option', '', label);
    opt.value = val;
    layoutSelect.append(opt);
  }
  layoutField.append(layoutSelect);

  const colsField = el('label', 'pg-share-embed-field');
  colsField.append(el('span', '', t('列数')));
  const colsSelect = el('select');
  colsSelect.name = 'embed_cols';
  for (const c of ['2', '3', '4', '5', '6']) {
    const opt = el('option', '', `${c}`);
    opt.value = c;
    if (c === '3') opt.selected = true;
    colsSelect.append(opt);
  }
  colsField.append(colsSelect);

  const captionLabel = el('label', 'check-option pg-share-embed-caption-opt');
  const captionCheck = el('input');
  captionCheck.type = 'checkbox';
  captionCheck.checked = true;
  captionLabel.append(captionCheck, el('span', '', t('显示标题')));

  controls.append(themeField, layoutField, colsField, captionLabel);

  const textarea = el('textarea', 'code-output pg-share-embed-code');
  textarea.readOnly = true;
  textarea.rows = 3;
  textarea.setAttribute('aria-label', t('嵌入博客代码'));

  const escAttr = (val) => String(val || '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const updateCode = () => {
    const qs = new URLSearchParams({
      theme: themeSelect.value,
      layout: layoutSelect.value,
      cols: colsSelect.value,
      caption: captionCheck.checked ? '1' : '0',
    });
    const absUrl = `${location.origin}${embedPath}?${qs.toString()}`;
    const height = layoutSelect.value === 'strip' ? 250 : 420;
    const safeTitle = escAttr(title || t('嵌入式相册'));
    textarea.value = `<iframe src="${escAttr(absUrl)}" loading="lazy" width="100%" height="${height}" title="${safeTitle}" referrerpolicy="no-referrer" style="border:0;border-radius:10px;overflow:hidden"></iframe>`;
    colsSelect.disabled = layoutSelect.value === 'strip';
  };

  for (const ctrl of [themeSelect, layoutSelect, colsSelect, captionCheck]) {
    ctrl.addEventListener('change', updateCode);
  }
  updateCode();

  const copyRow = el('div', 'pg-share-embed-actions');
  const copyEmbedBtn = makeButton(t('复制嵌入代码'), 'primary small', () => copyText?.(textarea.value));
  const previewLink = el('a', 'button ghost small', t('预览嵌入页'));
  previewLink.target = '_blank';
  previewLink.rel = 'noopener noreferrer';
  const syncPreviewHref = () => {
    const qs = new URLSearchParams({
      theme: themeSelect.value,
      layout: layoutSelect.value,
      cols: colsSelect.value,
      caption: captionCheck.checked ? '1' : '0',
    });
    previewLink.href = `${embedPath}?${qs.toString()}`;
  };
  for (const ctrl of [themeSelect, layoutSelect, colsSelect, captionCheck]) {
    ctrl.addEventListener('change', syncPreviewHref);
  }
  syncPreviewHref();
  copyRow.append(copyEmbedBtn, previewLink);

  panel.append(controls, textarea, copyRow);
  return panel;
}

function renderShareCard(ctx, item, { showTarget = false, onUpdated, onDeleted } = {}) {
  const { el, t, api, notify, copyText, makeButton, routeLink } = ctx;
  const card = el('article', 'pg-share-card');
  card.dataset.shareId = item.id;
  if (item.revoked) card.classList.add('is-revoked');

  const top = el('div', 'pg-share-card-top');
  const info = el('div', 'pg-share-card-info');

  if (showTarget) {
    const targetRow = el('div', 'pg-share-target-row');
    const thumbUrl = item.target?.thumb_url || item.target?.cover_url;
    if (thumbUrl) {
      const thumb = el('img', 'pg-share-target-thumb');
      thumb.src = thumbUrl;
      thumb.alt = item.target?.title || '';
      thumb.loading = 'lazy';
      targetRow.append(thumb);
    } else {
      const fallback = el('span', 'pg-share-target-thumb is-empty', item.target_type === 'album' ? t('相册') : t('图片'));
      targetRow.append(fallback);
    }
    const targetText = el('div', 'pg-share-target-meta');
    const targetPath = item.target_type === 'album' ? `/album/${item.target_id}` : `/image/${item.target_id}`;
    const targetTitle = item.target?.deleted
      ? el('span', 'muted', item.target?.title || t('目标已删除'))
      : routeLink(item.target?.title || item.target_id, targetPath, 'pg-share-target-link');
    const typeLabel = item.target_type === 'album'
      ? `${t('相册')} · ${item.target?.image_count ?? 0} ${t('张图片')}`
      : t('单图');
    targetText.append(targetTitle, el('span', 'muted pg-share-target-sub', typeLabel));
    targetRow.append(targetText);
    info.append(targetRow);
  }

  const heading = el('div', 'pg-share-card-head');
  const titleEl = el('strong', 'pg-share-label', item.label || t('未命名分享链接'));
  const badges = el('div', 'pg-share-badges');
  const status = statusMeta(item, t);
  badges.append(createBadge(ctx, status.label, status.tone));
  if (item.has_password) badges.append(createBadge(ctx, t('需密码'), 'accent'));
  badges.append(createBadge(ctx, item.allow_download ? t('允许下载') : t('禁止下载'), item.allow_download ? 'neutral' : 'warn'));
  heading.append(titleEl, badges);

  const metaLine = el('div', 'pg-share-meta muted');
  const metaParts = [
    `${item.view_count ?? 0} ${t('次浏览')}`,
    `${t('创建于')} ${formatDateTime(item.created_at, ctx)}`,
  ];
  if (item.expires_at) {
    metaParts.push(`${t('到期')} ${formatDateTime(item.expires_at, ctx)}`);
  } else {
    metaParts.push(t('永久有效'));
  }
  if (item.last_viewed_at) {
    metaParts.push(`${t('最近访问')} ${formatDateTime(item.last_viewed_at, ctx)}`);
  }
  metaLine.textContent = metaParts.join(' · ');

  info.append(heading, metaLine);
  top.append(info);

  const urlRow = el('div', 'pg-share-url-row');
  const urlInput = el('input', 'pg-share-url-input');
  urlInput.type = 'text';
  urlInput.readOnly = true;
  urlInput.value = item.url || '';
  urlInput.setAttribute('aria-label', t('分享链接地址'));
  urlInput.addEventListener('focus', () => urlInput.select());

  const copyBtn = makeButton(t('复制链接'), 'secondary small', () => copyText?.(item.url));
  urlRow.append(urlInput, copyBtn);
  if (item.active) {
    const openAnchor = el('a', 'button ghost small', t('打开展示页'));
    openAnchor.href = item.url;
    openAnchor.target = '_blank';
    openAnchor.rel = 'noopener';
    urlRow.append(openAnchor);
  }

  const editForm = el('form', 'pg-share-edit-form');
  editForm.hidden = true;

  const editGrid = el('div', 'pg-share-form-grid');
  const eLabelField = el('div', 'field');
  const eLabelLbl = el('label', '', t('链接备注'));
  const eLabelInput = el('input');
  eLabelInput.name = 'label';
  eLabelInput.maxLength = 120;
  eLabelInput.value = item.label || '';
  eLabelField.append(eLabelLbl, eLabelInput);

  const eExpField = el('div', 'field');
  const eExpLbl = el('label', '', t('调整有效期'));
  const eExpSelect = el('select');
  eExpSelect.name = 'expires_in';
  for (const [value, text] of [
    ['keep', t('保持当前有效期')],
    ['none', t('设为永久有效')],
    ['1h', t('延长至 1 小时后')],
    ['1d', t('延长至 1 天后')],
    ['7d', t('延长至 7 天后')],
    ['30d', t('延长至 30 天后')],
    ['90d', t('延长至 90 天后')],
  ]) {
    const opt = el('option', '', text);
    opt.value = value;
    eExpSelect.append(opt);
  }
  eExpField.append(eExpLbl, eExpSelect);

  const ePassField = el('div', 'field');
  const ePassLbl = el('label', '', t('新访问密码'));
  const ePassInput = el('input');
  ePassInput.type = 'password';
  ePassInput.name = 'password';
  ePassInput.maxLength = 256;
  ePassInput.autocomplete = 'new-password';
  ePassInput.placeholder = t('留空保持原密码，填写则重设（4–256 位）');
  ePassField.append(ePassLbl, ePassInput);
  editGrid.append(eLabelField, eExpField, ePassField);

  const editChecks = el('div', 'pg-share-options-row');
  const eDlWrap = el('label', 'settings-checkbox check-option');
  const eDlCheck = el('input');
  eDlCheck.type = 'checkbox';
  eDlCheck.name = 'allow_download';
  eDlCheck.checked = Boolean(item.allow_download);
  eDlWrap.append(eDlCheck, el('span', '', t('允许访客下载原图')));
  editChecks.append(eDlWrap);

  let clearPassCheck = null;
  if (item.has_password) {
    const clearWrap = el('label', 'settings-checkbox check-option');
    clearPassCheck = el('input');
    clearPassCheck.type = 'checkbox';
    clearPassCheck.name = 'clear_password';
    clearWrap.append(clearPassCheck, el('span', '', t('移除密码保护')));
    editChecks.append(clearWrap);
  }

  const editErr = el('div', 'error-box');
  editErr.dataset.error = '';
  editErr.hidden = true;

  const editActions = el('div', 'pg-share-edit-actions');
  const saveEditBtn = el('button', 'button primary small', t('保存设置'));
  saveEditBtn.type = 'submit';
  const cancelEditBtn = makeButton(t('取消'), 'ghost small', () => {
    editForm.hidden = true;
  });
  editActions.append(saveEditBtn, cancelEditBtn);
  editForm.append(editGrid, editChecks, editErr, editActions);

  editForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (saveEditBtn.disabled) return;
    setFormError(editForm, '');
    saveEditBtn.disabled = true;
    try {
      const body = {
        label: eLabelInput.value.trim(),
        allow_download: eDlCheck.checked,
      };
      if (eExpSelect.value !== 'keep') {
        body.expires_in = eExpSelect.value;
      }
      if (clearPassCheck?.checked) {
        body.clear_password = true;
      } else if (ePassInput.value !== '') {
        body.password = ePassInput.value;
      }
      const res = await api(`/api/shares/${encodeURIComponent(item.id)}`, { method: 'PATCH', body });
      notify?.(t('分享设置已更新'));
      onUpdated?.(res.share);
    } catch (error) {
      setFormError(editForm, error.message || t('更新分享设置失败'));
    } finally {
      saveEditBtn.disabled = false;
    }
  });

  const actions = el('div', 'pg-share-card-actions');
  let embedPanel = null;
  const canEmbed = ctx.state?.features?.embed_widgets !== false && item.active && !item.has_password && item.token;
  if (canEmbed) {
    embedPanel = buildEmbedSnippetPanel(ctx, {
      embedPath: `/embed/s/${encodeURIComponent(item.token)}`,
      title: item.label || item.target?.title || '',
    });
    const embedToggleBtn = makeButton(t('嵌入博客'), 'secondary small pg-share-embed-toggle', () => {
      embedPanel.hidden = !embedPanel.hidden;
    });
    embedToggleBtn.setAttribute('aria-expanded', 'false');
    embedToggleBtn.addEventListener('click', () => {
      embedToggleBtn.setAttribute('aria-expanded', String(!embedPanel.hidden));
    });
    actions.append(embedToggleBtn);
  }
  const editToggleBtn = makeButton(t('编辑'), 'secondary small', () => {
    editForm.hidden = !editForm.hidden;
    if (!editForm.hidden) eLabelInput.focus();
  });
  const toggleRevokeBtn = makeButton(
    item.revoked ? t('恢复链接') : t('撤销链接'),
    item.revoked ? 'secondary small' : 'ghost small',
    async () => {
      toggleRevokeBtn.disabled = true;
      try {
        const res = await api(`/api/shares/${encodeURIComponent(item.id)}`, {
          method: 'PATCH',
          body: { revoked: !item.revoked },
        });
        notify?.(res.share?.revoked ? t('分享链接已撤销，立即失效') : t('分享链接已恢复'));
        onUpdated?.(res.share);
      } catch (error) {
        notify?.(error.message || t('操作失败'), 'error');
      } finally {
        toggleRevokeBtn.disabled = false;
      }
    }
  );
  toggleRevokeBtn.dataset.action = item.revoked ? 'restore' : 'revoke';

  const deleteBtn = makeButton(t('删除'), 'danger small', async () => {
    await openConfirmModal(ctx, {
      title: t('彻底删除分享链接'),
      message: t('删除后该分享链接将永久不可恢复，已拿到链接的访客将无法继续访问。'),
      confirmLabel: t('确认删除'),
      cancelLabel: t('取消'),
      danger: true,
      onConfirm: async () => {
        await api(`/api/shares/${encodeURIComponent(item.id)}`, { method: 'DELETE' });
        notify?.(t('分享链接已删除'));
        onDeleted?.(item.id);
      },
    });
  });
  deleteBtn.dataset.action = 'delete';

  actions.append(editToggleBtn, toggleRevokeBtn, deleteBtn);
  card.append(top, urlRow, actions, ...(embedPanel ? [embedPanel] : []), editForm);
  return card;
}

export async function openShareManagerDialog(ctx, { targetType, targetId, title = '', visibility = 'private', passwordProtected = false } = {}) {
  const { el, t, api, notify, copyText, makeButton } = ctx;
  if (!ctx.state.features.share_links) {
    notify?.(t('分享链接功能未开启'), 'error');
    return;
  }

  document.getElementById('share-manager-dialog')?.remove();
  const dialog = el('dialog', 'modal-card modal-wide pg-share-dialog');
  dialog.id = 'share-manager-dialog';

  const header = el('div', 'modal-header');
  header.append(el('h2', '', t('管理分享链接')), createCloseButton(t('关闭')));
  const body = el('div', 'modal-body');

  const subtitle = el(
    'p',
    'muted pg-share-dialog-target',
    `${targetType === 'album' ? t('相册') : t('图片')}：${title || targetId}`
  );

  const createdBanner = el('div', 'pg-share-created-banner');
  createdBanner.id = 'share-created-banner';
  createdBanner.hidden = true;

  let items = [];
  const listWrap = el('div', 'pg-share-modal-list');
  listWrap.id = 'share-modal-list';

  function renderList() {
    if (!items.length) {
      listWrap.replaceChildren(el('p', 'muted pg-share-empty-hint', t('暂无独立分享链接，可在上方按需创建。')));
      return;
    }
    const frag = document.createDocumentFragment();
    for (const share of items) {
      frag.append(
        renderShareCard(ctx, share, {
          showTarget: false,
          onUpdated: (updated) => {
            items = items.map((row) => (row.id === updated.id ? updated : row));
            renderList();
          },
          onDeleted: (deletedId) => {
            items = items.filter((row) => row.id !== deletedId);
            renderList();
          },
        })
      );
    }
    listWrap.replaceChildren(frag);
  }

  const form = buildCreateShareForm(ctx, {
    targetType,
    targetId,
    onCreated: (created) => {
      items = [created, ...items];
      createdBanner.hidden = false;
      const input = el('input', 'pg-share-url-input');
      input.readOnly = true;
      input.value = created.url;
      createdBanner.replaceChildren(
        el('strong', '', t('新链接已就绪')),
        input,
        makeButton(t('复制链接'), 'primary small', () => copyText?.(created.url))
      );
      renderList();
    },
  });

  listWrap.append(el('p', 'muted', t('正在读取分享链接…')));
  const extraEmbedNodes = [];
  if (targetType === 'album'
      && ctx.state?.features?.embed_widgets !== false
      && !ctx.state?.site?.private
      && (visibility === 'public' || visibility === 'unlisted')
      && !passwordProtected
      && /^[a-f0-9]{20}$/.test(targetId || '')) {
    const albumEmbedBox = el('section', 'pg-share-album-embed');
    const albumEmbedPanel = buildEmbedSnippetPanel(ctx, {
      embedPath: `/embed/album/${encodeURIComponent(targetId)}`,
      title,
    });
    albumEmbedPanel.hidden = false;
    const embedHeading = el('h3', 'pg-share-section-title', t('嵌入博客 (<iframe>)'));
    albumEmbedBox.append(embedHeading, el('p', 'muted form-hint', t('将此公开/仅链接可见且无密码的相册直接嵌入外部博客或文章。')), albumEmbedPanel);
    extraEmbedNodes.push(albumEmbedBox);
  }
  body.append(subtitle, form, createdBanner, ...extraEmbedNodes, el('h3', 'pg-share-section-title', t('已有分享链接')), listWrap);
  dialog.append(header, body);
  document.body.append(dialog);

  const cleanup = () => dialog.remove();
  dialog.addEventListener('close', cleanup, { once: true });
  header.querySelector('[data-close]').addEventListener('click', () => dialog.close());
  dialog.addEventListener('click', (event) => {
    if (event.target === dialog) dialog.close();
  });
  dialog.showModal();

  try {
    const data = await api(
      `/api/shares?target_type=${encodeURIComponent(targetType)}&target_id=${encodeURIComponent(targetId)}`
    );
    items = Array.isArray(data?.items) ? data.items : [];
    renderList();
  } catch (error) {
    listWrap.replaceChildren(el('div', 'error-box', error.message || t('无法加载分享链接')));
  }
}

export async function renderSharesOverview(ctx, container, version, { standalone = true } = {}) {
  const { el, t, api, siteTitle, emptyState, routeLink, state } = ctx;
  const active = () => container.isConnected && state.routeVersion === version;

  if (!state.features.share_links) {
    const box = emptyState(t('分享链接功能已关闭'), t('站点管理员未开启可撤销多链分享功能。'), 'link');
    box.append(routeLink(t('返回图库'), state.user ? '/mine' : '/explore/recent', 'button secondary'));
    container.replaceChildren(standalone ? el('section', 'content-width', box) : box);
    siteTitle(t('分享管理'));
    return;
  }

  siteTitle(t('分享管理'));
  const root = el('section', standalone ? 'content-width pg-shares-overview' : 'pg-shares-overview');

  const head = el('div', 'pg-shares-head');
  const titleWrap = el('div', 'pg-shares-title-wrap');
  titleWrap.append(
    el('h1', standalone ? '' : 'settings-section-title', t('分享链接管理')),
    el('p', 'muted', t('集中查看和管理你创建的图片与相册独立分享链接，可随时调整密码、下载权限或立即撤销。'))
  );
  head.append(titleWrap);

  const statsRow = el('div', 'pg-shares-stats');
  const filterBar = el('div', 'pg-shares-filters');
  const statusSelect = el('select');
  statusSelect.id = 'shares-filter-status';
  statusSelect.setAttribute('aria-label', t('按状态筛选'));
  for (const [value, text] of [
    ['all', t('全部状态')],
    ['active', t('生效中')],
    ['revoked', t('已撤销')],
    ['expired', t('已过期')],
  ]) {
    const opt = el('option', '', text);
    opt.value = value;
    statusSelect.append(opt);
  }

  const typeSelect = el('select');
  typeSelect.id = 'shares-filter-type';
  typeSelect.setAttribute('aria-label', t('按目标类型筛选'));
  for (const [value, text] of [
    ['all', t('全部目标')],
    ['image', t('单图分享')],
    ['album', t('相册分享')],
  ]) {
    const opt = el('option', '', text);
    opt.value = value;
    typeSelect.append(opt);
  }

  const searchInput = el('input');
  searchInput.id = 'shares-filter-query';
  searchInput.type = 'search';
  searchInput.placeholder = t('搜索备注或图片/相册名称');

  filterBar.append(statusSelect, typeSelect, searchInput);

  const listWrap = el('div', 'pg-shares-list');
  listWrap.id = 'shares-overview-list';
  listWrap.append(el('p', 'muted', t('正在加载分享链接…')));

  root.append(head, statsRow, filterBar, listWrap);
  container.replaceChildren(root);

  let items = [];

  function renderStats() {
    const totalCount = items.length;
    const activeCount = items.filter((i) => i.active).length;
    const totalViews = items.reduce((sum, i) => sum + Number(i.view_count || 0), 0);
    statsRow.replaceChildren(
      buildStatCard(ctx, String(totalCount), t('全部链接')),
      buildStatCard(ctx, String(activeCount), t('生效中')),
      buildStatCard(ctx, String(totalViews), t('累计访问'))
    );
  }

  function renderFiltered() {
    const statusFilter = statusSelect.value;
    const typeFilter = typeSelect.value;
    const q = searchInput.value.trim().toLowerCase();

    const visible = items.filter((item) => {
      if (statusFilter === 'active' && !item.active) return false;
      if (statusFilter === 'revoked' && !item.revoked) return false;
      if (statusFilter === 'expired' && !item.expired) return false;
      if (typeFilter !== 'all' && item.target_type !== typeFilter) return false;
      if (q) {
        const hay = `${item.label || ''} ${item.target?.title || ''} ${item.token || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    renderStats();
    if (!items.length) {
      const empty = emptyState(t('还没有创建分享链接'), t('在任意相册头部或图片详情弹窗中点击“管理分享链接”即可生成。'), 'link');
      empty.append(routeLink(t('前往我的相册'), '/albums', 'button secondary'));
      listWrap.replaceChildren(empty);
      return;
    }
    if (!visible.length) {
      listWrap.replaceChildren(emptyState(t('没有匹配的分享链接'), t('请更换筛选条件后重试。'), 'link'));
      return;
    }
    const frag = document.createDocumentFragment();
    for (const share of visible) {
      frag.append(
        renderShareCard(ctx, share, {
          showTarget: true,
          onUpdated: (updated) => {
            items = items.map((row) => (row.id === updated.id ? updated : row));
            renderFiltered();
          },
          onDeleted: (deletedId) => {
            items = items.filter((row) => row.id !== deletedId);
            renderFiltered();
          },
        })
      );
    }
    listWrap.replaceChildren(frag);
  }

  statusSelect.addEventListener('change', renderFiltered);
  typeSelect.addEventListener('change', renderFiltered);
  searchInput.addEventListener('input', renderFiltered);

  try {
    const data = await api('/api/shares');
    if (!active()) return;
    items = Array.isArray(data?.items) ? data.items : [];
    renderFiltered();
  } catch (error) {
    if (!active()) return;
    listWrap.replaceChildren(el('div', 'error-box', error.message || t('无法读取分享链接列表')));
  }
}

function buildStatCard(ctx, value, label) {
  const card = ctx.el('div', 'pg-share-stat-card');
  card.append(ctx.el('strong', 'pg-tabular pg-share-stat-value', value), ctx.el('span', 'muted pg-share-stat-label', label));
  return card;
}

function openShareLightbox(ctx, items, startIndex, allowDownload) {
  const { el, t, bytes } = ctx;
  if (!items.length) return;

  document.getElementById('share-lightbox-dialog')?.remove();
  const dialog = el('dialog', 'lightbox-dialog pg-share-lightbox');
  dialog.id = 'share-lightbox-dialog';

  let index = Math.max(0, Math.min(startIndex, items.length - 1));
  let zoom = 1;
  let panX = 0;
  let panY = 0;
  let activeImg = null;
  let panSession = null;
  let swipeSession = null;
  let pinchSession = null;
  let suppressClickUntil = 0;
  const activePointers = new Map();

  const shell = el('div', 'pg-share-lb-shell');
  const top = el('div', 'pg-share-lb-top');
  const topLeft = el('div', 'pg-share-lb-top-left');
  const counter = el('span', 'muted pg-tabular');
  const title = el('strong', 'pg-share-lb-title');
  topLeft.append(counter, title);

  const zoomBar = el('div', 'pg-share-lb-zoom');
  const zoomOutBtn = el('button', 'button ghost small', '−');
  zoomOutBtn.type = 'button';
  zoomOutBtn.id = 'share-lb-zoom-out';
  zoomOutBtn.setAttribute('aria-label', t('缩小图片'));
  const zoomLabel = el('span', 'pg-share-lb-zoom-label pg-tabular muted', '100%');
  zoomLabel.id = 'share-lb-zoom-label';
  const zoomInBtn = el('button', 'button ghost small', '+');
  zoomInBtn.type = 'button';
  zoomInBtn.id = 'share-lb-zoom-in';
  zoomInBtn.setAttribute('aria-label', t('放大图片'));
  const zoomResetBtn = el('button', 'button ghost small', t('适应'));
  zoomResetBtn.type = 'button';
  zoomResetBtn.id = 'share-lb-zoom-reset';
  zoomResetBtn.setAttribute('aria-label', t('适应窗口'));
  zoomBar.append(zoomOutBtn, zoomLabel, zoomInBtn, zoomResetBtn);

  const topRight = el('div', 'pg-share-lb-top-right');
  const closeBtn = createCloseButton(t('关闭预览'));
  topRight.append(zoomBar, closeBtn);
  top.append(topLeft, topRight);

  const stage = el('div', 'pg-share-lb-stage');
  const prevBtn = el('button', 'lightbox-nav prev', '‹');
  prevBtn.type = 'button';
  prevBtn.setAttribute('aria-label', t('上一张'));
  const mediaSlot = el('div', 'pg-share-lb-media');
  const nextBtn = el('button', 'lightbox-nav next', '›');
  nextBtn.type = 'button';
  nextBtn.setAttribute('aria-label', t('下一张'));
  stage.append(prevBtn, mediaSlot, nextBtn);

  const foot = el('div', 'pg-share-lb-foot');
  const meta = el('div', 'pg-share-lb-meta muted');
  const actionWrap = el('div', 'pg-share-lb-actions');
  foot.append(meta, actionWrap);

  shell.append(top, stage, foot);
  dialog.append(shell);
  document.body.append(dialog);

  const clampPan = (nx, ny, z) => {
    if (z <= 1 || !activeImg) return { x: 0, y: 0 };
    const stageW = stage.clientWidth || innerWidth;
    const stageH = stage.clientHeight || innerHeight;
    const baseW = activeImg.clientWidth || activeImg.naturalWidth || 320;
    const baseH = activeImg.clientHeight || activeImg.naturalHeight || 240;
    const maxX = Math.max(0, (baseW * z - stageW) / 2 + 80);
    const maxY = Math.max(0, (baseH * z - stageH) / 2 + 80);
    return {
      x: Math.max(-maxX, Math.min(maxX, nx)),
      y: Math.max(-maxY, Math.min(maxY, ny)),
    };
  };

  const applyTransform = () => {
    const isZoomed = zoom > 1.01;
    stage.classList.toggle('is-zoomed', isZoomed);
    zoomLabel.textContent = `${Math.round(zoom * 100)}%`;
    if (!activeImg) return;
    const clamped = clampPan(panX, panY, zoom);
    panX = clamped.x;
    panY = clamped.y;
    activeImg.style.transform = zoom === 1 && panX === 0 && panY === 0
      ? ''
      : `translate3d(${panX.toFixed(1)}px, ${panY.toFixed(1)}px, 0) scale(${zoom.toFixed(3)})`;
  };

  const setZoom = (nextZoom, anchorX = null, anchorY = null) => {
    if (!activeImg) return;
    let target = Math.max(1, Math.min(4, Number(nextZoom) || 1));
    if (Math.abs(target - 1) < 0.04) target = 1;
    if (target === 1) {
      zoom = 1;
      panX = 0;
      panY = 0;
      applyTransform();
      return;
    }
    if (anchorX !== null && anchorY !== null) {
      const rect = stage.getBoundingClientRect();
      const cx = anchorX - (rect.left + rect.width / 2);
      const cy = anchorY - (rect.top + rect.height / 2);
      panX = cx - ((cx - panX) / zoom) * target;
      panY = cy - ((cy - panY) / zoom) * target;
    }
    zoom = target;
    applyTransform();
  };

  const resetZoom = () => setZoom(1);

  function renderCurrent() {
    const item = items[index];
    zoom = 1;
    panX = 0;
    panY = 0;
    activeImg = null;
    panSession = null;
    swipeSession = null;
    pinchSession = null;
    activePointers.clear();
    stage.classList.remove('is-zoomed', 'is-dragging', 'is-swiping');

    counter.textContent = `${index + 1} / ${items.length}`;
    title.textContent = item.title || item.filename || t('分享图片');
    prevBtn.hidden = items.length <= 1;
    nextBtn.hidden = items.length <= 1;

    if (isVideoItem(item)) {
      zoomBar.hidden = true;
      const video = document.createElement('video');
      video.className = 'pg-share-lb-video';
      video.controls = true;
      video.playsInline = true;
      video.preload = 'metadata';
      video.src = item.url;
      if (!allowDownload) {
        video.setAttribute('controlsList', 'nodownload');
        video.addEventListener('contextmenu', (e) => e.preventDefault());
      }
      mediaSlot.replaceChildren(video);
    } else {
      zoomBar.hidden = false;
      const img = el('img', 'pg-share-lb-img');
      img.src = item.medium_url || item.url;
      img.alt = item.title || item.filename || '';
      img.draggable = false;
      if (!allowDownload) {
        img.addEventListener('contextmenu', (e) => e.preventDefault());
      }
      img.addEventListener('click', (event) => {
        if (performance.now() < suppressClickUntil) return;
        event.stopPropagation();
        if (zoom <= 1.01) setZoom(2, event.clientX, event.clientY);
        else resetZoom();
      });
      activeImg = img;
      mediaSlot.replaceChildren(img);
      applyTransform();
    }

    const parts = [];
    if (item.width && item.height) parts.push(`${item.width} × ${item.height}`);
    if (item.size) parts.push(bytes(item.size));
    if (item.extension) parts.push(String(item.extension).toUpperCase());
    if (item.captured_at) parts.push(`${t('拍摄')} ${formatDateTime(item.captured_at, ctx)}`);
    meta.textContent = parts.join(' · ');

    if (allowDownload && item.download_url) {
      const dl = el('a', 'button primary small', t('下载原图'));
      dl.id = 'share-lightbox-download';
      dl.href = item.download_url;
      dl.download = item.filename || '';
      const raw = el('a', 'button secondary small', t('查看原图'));
      raw.href = item.url;
      raw.target = '_blank';
      raw.rel = 'noopener';
      actionWrap.replaceChildren(raw, dl);
    } else {
      actionWrap.replaceChildren(createBadge(ctx, t('禁止下载原图'), 'warn'));
    }
  }

  zoomOutBtn.addEventListener('click', () => setZoom(zoom - 0.25));
  zoomInBtn.addEventListener('click', () => setZoom(zoom + 0.25));
  zoomResetBtn.addEventListener('click', resetZoom);

  stage.addEventListener('wheel', (event) => {
    if (!activeImg || Math.abs(event.deltaY) < 0.5) return;
    event.preventDefault();
    const factor = event.deltaY < 0 ? 1.15 : 1 / 1.15;
    setZoom(zoom * factor, event.clientX, event.clientY);
  }, { passive: false });

  stage.addEventListener('pointerdown', (event) => {
    if (!activeImg || event.button !== 0) return;
    if (event.target instanceof Element && event.target.closest('button, a')) return;
    activePointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (activePointers.size === 2) {
      const pts = [...activePointers.values()];
      pinchSession = { startDist: Math.max(10, Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y)), startZoom: zoom };
      panSession = null;
      swipeSession = null;
      return;
    }
    if (zoom > 1.01) {
      panSession = { id: event.pointerId, startX: event.clientX, startY: event.clientY, basePanX: panX, basePanY: panY, dragged: false };
      try { stage.setPointerCapture(event.pointerId); } catch {}
    } else if (event.pointerType === 'touch' && items.length > 1) {
      swipeSession = { id: event.pointerId, startX: event.clientX, startY: event.clientY, startTime: performance.now(), swiping: false, cancelled: false };
    }
  });

  stage.addEventListener('pointermove', (event) => {
    if (!activeImg) return;
    if (activePointers.has(event.pointerId)) {
      activePointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    }
    if (pinchSession && activePointers.size === 2) {
      event.preventDefault();
      const pts = [...activePointers.values()];
      const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
      setZoom(pinchSession.startZoom * (Math.max(10, dist) / pinchSession.startDist), (pts[0].x + pts[1].x) / 2, (pts[0].y + pts[1].y) / 2);
      suppressClickUntil = performance.now() + 180;
      return;
    }
    if (panSession && event.pointerId === panSession.id) {
      const dx = event.clientX - panSession.startX;
      const dy = event.clientY - panSession.startY;
      if (!panSession.dragged && Math.hypot(dx, dy) > 4) {
        panSession.dragged = true;
        stage.classList.add('is-dragging');
      }
      if (panSession.dragged) {
        event.preventDefault();
        panX = panSession.basePanX + dx;
        panY = panSession.basePanY + dy;
        applyTransform();
      }
      return;
    }
    if (swipeSession && event.pointerId === swipeSession.id && !swipeSession.cancelled) {
      const dx = event.clientX - swipeSession.startX;
      const dy = event.clientY - swipeSession.startY;
      if (!swipeSession.swiping) {
        if (Math.abs(dx) > 12 || Math.abs(dy) > 12) {
          if (Math.abs(dx) > Math.abs(dy) * 1.2) {
            swipeSession.swiping = true;
            stage.classList.add('is-swiping');
          } else {
            swipeSession.cancelled = true;
            return;
          }
        } else return;
      }
      if (swipeSession.swiping) {
        event.preventDefault();
        activeImg.style.transform = `translate3d(${Math.round(dx * 0.45)}px, 0, 0)`;
      }
    }
  });

  const endPointer = (event) => {
    activePointers.delete(event.pointerId);
    if (activePointers.size < 2) pinchSession = null;
    if (panSession && event.pointerId === panSession.id) {
      const wasDragged = panSession.dragged;
      panSession = null;
      stage.classList.remove('is-dragging');
      try { stage.releasePointerCapture(event.pointerId); } catch {}
      if (wasDragged) suppressClickUntil = performance.now() + 120;
    }
    if (swipeSession && event.pointerId === swipeSession.id) {
      const s = swipeSession;
      swipeSession = null;
      stage.classList.remove('is-swiping');
      if (s.swiping) {
        suppressClickUntil = performance.now() + 120;
        const dx = event.clientX - s.startX;
        const elapsed = Math.max(1, performance.now() - s.startTime);
        const triggered = event.type === 'pointerup' && (Math.abs(dx) >= 56 || (Math.abs(dx) >= 28 && Math.abs(dx) / elapsed > 0.35));
        if (triggered) {
          if (dx < 0) nextBtn.click();
          else prevBtn.click();
        } else {
          applyTransform();
        }
      }
    }
  };
  stage.addEventListener('pointerup', endPointer);
  stage.addEventListener('pointercancel', endPointer);
  stage.addEventListener('lostpointercapture', endPointer);

  prevBtn.addEventListener('click', () => {
    index = (index - 1 + items.length) % items.length;
    renderCurrent();
  });
  nextBtn.addEventListener('click', () => {
    index = (index + 1) % items.length;
    renderCurrent();
  });
  const onKey = (event) => {
    if (event.key === 'ArrowLeft' && items.length > 1) {
      event.preventDefault();
      prevBtn.click();
    } else if (event.key === 'ArrowRight' && items.length > 1) {
      event.preventDefault();
      nextBtn.click();
    } else if (event.key === '+' || event.key === '=') {
      event.preventDefault();
      setZoom(zoom + 0.25);
    } else if (event.key === '-' || event.key === '_') {
      event.preventDefault();
      setZoom(zoom - 0.25);
    } else if (event.key === '0') {
      event.preventDefault();
      resetZoom();
    }
  };
  dialog.addEventListener('keydown', onKey);
  closeBtn.addEventListener('click', () => dialog.close());
  dialog.addEventListener('click', (event) => {
    if (event.target === dialog || (event.target === stage && zoom <= 1.01)) dialog.close();
  });
  dialog.addEventListener('close', () => {
    dialog.removeEventListener('keydown', onKey);
    dialog.remove();
  }, { once: true });

  renderCurrent();
  dialog.showModal();
}

export async function renderShareVisitorView(ctx, view, token, version) {
  const { el, t, api, siteTitle, emptyState, routeLink, bytes, makeButton, navigate, registerCleanup, columnCount, state } = ctx;
  const active = () => view.isConnected && state.routeVersion === version;

  if (!state.features.share_links) {
    siteTitle(t('分享展示'));
    const box = emptyState(t('分享链接功能已关闭'), t('站点管理员已停用分享访问功能。'), 'link');
    box.append(routeLink(t('返回首页'), '/', 'button secondary'));
    view.replaceChildren(el('section', 'content-width', box));
    return;
  }

  siteTitle(t('分享展示'));
  const params = new URLSearchParams(location.search);
  let currentPage = /^[1-9][0-9]{0,5}$/.test(params.get('page') || '') ? Number(params.get('page')) : 1;
  let viewMode = state.listingView === 'square' ? 'square' : 'justified';
  let gridController = null;

  registerCleanup?.(() => {
    gridController?.disconnect?.();
    gridController = null;
    document.getElementById('share-lightbox-dialog')?.close?.();
  });

  const root = el('div', 'pg-share-showcase');
  root.append(el('section', 'content-width pg-share-loading', el('p', 'muted', t('正在加载分享内容…'))));
  view.replaceChildren(root);

  function renderLockedCard(payload) {
    siteTitle(payload.share?.label || t('受密码保护的分享'));
    const wrap = el('section', 'content-width pg-share-lock-wrap');
    const card = el('div', 'auth-card pg-share-lock-card');
    card.id = 'share-unlock-card';

    const badges = el('div', 'pg-share-badges');
    badges.append(createBadge(ctx, payload.share?.target_type === 'album' ? t('相册分享') : t('图片分享'), 'accent'));
    if (payload.share?.label) badges.append(createBadge(ctx, payload.share.label, 'neutral'));

    card.append(
      badges,
      el('h1', '', t('输入密码查看分享内容')),
      el('p', 'muted', t('创建者为该分享链接设置了独立访问密码。'))
    );

    const form = el('form');
    form.id = 'share-unlock-form';
    const field = el('div', 'field');
    const lbl = el('label', '', t('访问密码'));
    lbl.htmlFor = 'share-unlock-password';
    const input = el('input');
    input.id = 'share-unlock-password';
    input.name = 'password';
    input.type = 'password';
    input.required = true;
    input.autocomplete = 'current-password';
    input.placeholder = t('请输入访问密码');
    field.append(lbl, input);

    const errBox = el('div', 'error-box');
    errBox.dataset.error = '';
    errBox.hidden = true;

    const btn = el('button', 'button primary', t('解锁查看'));
    btn.type = 'submit';
    form.append(field, errBox, btn);
    card.append(form);
    wrap.append(card);
    root.replaceChildren(wrap);
    input.focus();

    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (btn.disabled) return;
      setFormError(form, '');
      btn.disabled = true;
      try {
        await api(`/api/s/${encodeURIComponent(token)}/unlock`, {
          method: 'POST',
          body: { password: input.value },
        });
        if (!active()) return;
        await loadShare(1);
      } catch (error) {
        if (!active()) return;
        setFormError(form, error.message || t('密码验证失败'));
        btn.disabled = false;
        input.select();
      }
    });
  }

  function renderUnlockedView(payload) {
    const share = payload.share || {};
    const allowDownload = Boolean(share.allow_download);
    const items = Array.isArray(payload.items) ? payload.items : [];
    const targetTitle = share.target_type === 'album'
      ? (payload.album?.title || share.label || t('分享相册'))
      : (payload.target?.title || payload.target?.filename || share.label || t('分享图片'));
    siteTitle(targetTitle);

    const container = el('section', 'content-width pg-share-showcase-content');
    const head = el('header', 'pg-share-showcase-head');
    const titleBlock = el('div', 'pg-share-showcase-titleblock');

    const pillRow = el('div', 'pg-share-badges');
    pillRow.append(createBadge(ctx, share.target_type === 'album' ? t('相册分享') : t('图片分享'), 'accent'));
    if (share.label) pillRow.append(createBadge(ctx, share.label, 'neutral'));
    if (!allowDownload) pillRow.append(createBadge(ctx, t('禁止下载原图'), 'warn'));
    if (share.expires_at) pillRow.append(createBadge(ctx, `${t('有效期至')} ${formatDateTime(share.expires_at, ctx)}`, 'neutral'));

    const h1 = el('h1', 'pg-share-showcase-title', targetTitle);
    titleBlock.append(pillRow, h1);
    if (share.target_type === 'album' && payload.album?.description) {
      titleBlock.append(el('p', 'muted pg-share-showcase-desc', payload.album.description));
    }

    const actions = el('div', 'pg-share-showcase-actions');

    if (share.target_type === 'image') {
      const item = items[0];
      head.append(titleBlock, actions);
      if (allowDownload && item?.download_url) {
        const dl = el('a', 'button primary small', t('下载原图'));
        dl.id = 'share-download-btn';
        dl.href = item.download_url;
        dl.download = item.filename || '';
        const raw = el('a', 'button secondary small', t('查看原图'));
        raw.href = item.url;
        raw.target = '_blank';
        raw.rel = 'noopener';
        actions.append(raw, dl);
      }

      container.append(head);

      if (!item) {
        container.append(emptyState(t('图片暂不可用'), '', 'image'));
        root.replaceChildren(container);
        return;
      }

      const stage = el('div', 'pg-share-single-stage');
      stage.id = 'share-single-stage';
      if (isVideoItem(item)) {
        const video = document.createElement('video');
        video.className = 'pg-share-single-video';
        video.controls = true;
        video.playsInline = true;
        video.preload = 'metadata';
        video.src = item.url;
        if (!allowDownload) {
          video.setAttribute('controlsList', 'nodownload');
          video.addEventListener('contextmenu', (e) => e.preventDefault());
        }
        stage.append(video);
      } else {
        const img = el('img', 'pg-share-single-img');
        img.id = 'share-single-img';
        img.src = item.medium_url || item.url;
        img.alt = item.title || item.filename || '';
        if (!allowDownload) {
          img.draggable = false;
          img.addEventListener('contextmenu', (e) => e.preventDefault());
        }
        img.addEventListener('click', () => openShareLightbox(ctx, [item], 0, allowDownload));
        stage.append(img);
      }

      const metaStrip = el('div', 'pg-share-single-meta');
      if (item.width && item.height) metaStrip.append(createBadge(ctx, `${item.width} × ${item.height}`, 'neutral'));
      if (item.size) metaStrip.append(createBadge(ctx, bytes(item.size), 'neutral'));
      if (item.extension) metaStrip.append(createBadge(ctx, String(item.extension).toUpperCase(), 'neutral'));
      if (item.captured_at) metaStrip.append(createBadge(ctx, `${t('拍摄')} ${formatDateTime(item.captured_at, ctx)}`, 'neutral'));

      container.append(stage, metaStrip);
      root.replaceChildren(container);
      return;
    }

    // Album showcase
    const subStats = el('span', 'muted pg-share-album-count', `${payload.total ?? items.length} ${t('张图片')}`);
    actions.append(subStats);

    if (items.length > 0) {
      const slideBtn = makeButton(t('幻灯片放映'), 'secondary small', async () => {
        try {
          const { openSlideshow } = await import('./slideshow.js');
          openSlideshow(ctx, { items, startIndex: 0, title: targetTitle });
        } catch (error) {
          ctx.notify?.(error?.message || t('无法启动幻灯片放映'), 'error');
        }
      });
      slideBtn.id = 'share-slideshow-btn';
      actions.append(slideBtn);
    }

    if (allowDownload && state.features.zip_export && (payload.total ?? items.length) > 0) {
      const zipBtn = makeButton(t('打包下载 ZIP'), 'secondary small', async () => {
        if (zipBtn.dataset.zipBusy === 'true') return;
        const originalText = zipBtn.textContent;
        zipBtn.dataset.zipBusy = 'true';
        zipBtn.disabled = true;
        zipBtn.textContent = t('正在打包…');
        try {
          const response = await fetch(`/api/s/${encodeURIComponent(token)}/zip`, {
            method: 'POST',
            credentials: 'same-origin',
            headers: {
              Accept: 'application/json',
              'Content-Type': 'application/json',
              'X-CSRF-Token': state.csrf || '',
            },
            body: '{}',
          });
          if (!response.ok) {
            const errData = await response.json().catch(() => null);
            throw new Error(errData?.error?.message || `${t('打包导出失败')}（${response.status}）`);
          }
          const blob = await response.blob();
          const disp = response.headers.get('Content-Disposition') || '';
          const utfMatch = disp.match(/filename\*=UTF-8''([^;]+)/i);
          const asciiMatch = disp.match(/filename="([^"]+)"/i);
          let filename = 'share-album.zip';
          try {
            if (utfMatch) filename = decodeURIComponent(utfMatch[1]);
            else if (asciiMatch) filename = asciiMatch[1];
          } catch {}
          const objectUrl = URL.createObjectURL(blob);
          const dlLink = document.createElement('a');
          dlLink.href = objectUrl;
          dlLink.download = filename;
          dlLink.style.display = 'none';
          document.body.append(dlLink);
          dlLink.click();
          dlLink.remove();
          setTimeout(() => URL.revokeObjectURL(objectUrl), 10000);
          ctx.notify?.(t('ZIP 归档已开始下载'));
        } catch (error) {
          ctx.notify?.(error?.message || t('打包导出失败'), 'error');
        } finally {
          if (zipBtn.isConnected) {
            delete zipBtn.dataset.zipBusy;
            zipBtn.disabled = false;
            zipBtn.textContent = originalText;
          }
        }
      });
      zipBtn.id = 'share-album-zip-btn';
      actions.append(zipBtn);
    }

    const viewSwitch = el('div', 'view-switch');
    for (const [mode, label] of [['justified', '自然'], ['square', '方形']]) {
      const btn = makeButton(t(label), `ghost small${viewMode === mode ? ' active' : ''}`, () => {
        viewMode = mode;
        for (const sibling of viewSwitch.querySelectorAll('button')) {
          const isCur = sibling.dataset.mode === mode;
          sibling.classList.toggle('active', isCur);
          sibling.setAttribute('aria-pressed', String(isCur));
        }
        grid.dataset.view = mode;
        gridController?.layout?.(grid, { updatePreviews: true });
      });
      btn.dataset.mode = mode;
      btn.setAttribute('aria-pressed', String(viewMode === mode));
      viewSwitch.append(btn);
    }
    actions.append(viewSwitch);

    head.append(titleBlock, actions);
    container.append(head);

    if (!items.length) {
      container.append(emptyState(t('相册暂无可展示图片'), t('该相册可能尚未添加公开图片。'), 'image'));
      root.replaceChildren(container);
      return;
    }

    const grid = el('div', 'image-grid pg-share-grid');
    grid.id = 'share-album-grid';
    grid.dataset.view = viewMode;
    grid.galleryCards = [];

    items.forEach((item, idx) => {
      const card = el('article', 'image-card pg-share-tile');
      card.galleryImage = item;

      const link = el('a', 'image-card-link');
      link.href = item.url;
      link.setAttribute('aria-label', item.title || item.filename || t('查看图片'));
      link.addEventListener('click', (event) => {
        event.preventDefault();
        openShareLightbox(ctx, items, idx, allowDownload);
      });

      const img = el('img');
      img.loading = 'lazy';
      img.alt = item.title || item.filename || '';
      img.src = item.thumb_url || item.medium_url || item.url;
      if (!allowDownload) {
        img.draggable = false;
        img.addEventListener('contextmenu', (e) => e.preventDefault());
      }
      link.append(img);
      card.append(link);

      if (isVideoItem(item)) {
        card.append(el('span', 'pg-share-tile-badge', t('视频')));
      }
      if (item.title) {
        const overlay = el('div', 'image-overlay');
        overlay.append(el('strong', 'image-card-title', item.title));
        card.append(overlay);
      }
      grid.galleryCards.push(card);
      grid.append(card);
    });

    container.append(grid);

    if ((payload.pages || 1) > 1) {
      const pager = el('nav', 'pagination pg-share-pager');
      pager.setAttribute('aria-label', t('分页导航'));
      if (payload.page > 1) {
        pager.append(makeButton(t('上一页'), 'secondary small', () => {
          navigate(`/s/${encodeURIComponent(token)}?page=${payload.page - 1}`);
        }));
      }
      pager.append(el('span', 'muted pg-tabular', `${payload.page} / ${payload.pages}`));
      if (payload.page < payload.pages) {
        pager.append(makeButton(t('下一页'), 'secondary small', () => {
          navigate(`/s/${encodeURIComponent(token)}?page=${payload.page + 1}`);
        }));
      }
      container.append(pager);
    }

    root.replaceChildren(container);

    gridController?.disconnect?.();
    gridController = createJustifiedGrid({
      getColumns: () => (columnCount ? columnCount() : 4),
      updateCardPreview: (card, width) => {
        const img = card.querySelector('img');
        const item = card.galleryImage;
        if (!img || !item) return;
        const targetSrc = width > 420 && item.medium_url ? item.medium_url : (item.thumb_url || item.url);
        if (img.getAttribute('src') !== targetSrc) {
          img.src = targetSrc;
        }
      },
    });
    gridController.layout(grid, { updatePreviews: true });
  }

  async function loadShare(pageNum) {
    currentPage = pageNum;
    try {
      const data = await api(`/api/s/${encodeURIComponent(token)}?page=${encodeURIComponent(String(pageNum))}`);
      if (!active()) return;
      if (data.locked) {
        renderLockedCard(data);
      } else {
        renderUnlockedView(data);
      }
    } catch (error) {
      if (!active()) return;
      siteTitle(t('分享链接不可用'));
      const box = emptyState(
        t('分享链接不可用'),
        error.message || t('该分享链接不存在、已过期或已被创建者撤销。'),
        'link'
      );
      box.id = 'share-unavailable';
      box.append(routeLink(t('返回首页'), '/', 'button secondary'));
      root.replaceChildren(el('section', 'content-width pg-share-lock-wrap', box));
    }
  }

  await loadShare(currentPage);
}

// Collaborative Drop Links (owner tab panel, album quick-create modal, and /drop/:token guest upload portal).
import { openConfirmModal } from './settings-shell.js';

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

function formatBytes(ctx, value) {
  const n = Number(value || 0);
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  if (n >= 1073741824) return `${(n / 1073741824).toFixed(2)} GB`;
  if (n >= 1048576) return `${(n / 1048576).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(n / 1024))} KB`;
}

function createBadge(ctx, text, tone = '') {
  return ctx.el('span', tone ? `pg-badge is-${tone}` : 'pg-badge', text);
}

function statusMeta(item, t) {
  if (item?.revoked) return { label: t('已吊销'), tone: 'danger' };
  if (item?.expired) return { label: t('已过期'), tone: 'warn' };
  if (item?.album_deleted) return { label: t('相册已删除'), tone: 'muted' };
  return { label: t('生效中'), tone: 'ok' };
}

function buildDropForm(ctx, { albums = [], fixedAlbumId = null, onCreated }) {
  const { el, t, api, notify } = ctx;
  const form = el('form', 'pg-drop-create-form');
  form.id = 'drop-create-form';

  const grid = el('div', 'pg-share-form-grid');

  let albumSelect = null;
  if (!fixedAlbumId) {
    const albField = el('div', 'field');
    const albLbl = el('label', '', t('目标相册'));
    albLbl.htmlFor = 'drop-album-id';
    albumSelect = el('select');
    albumSelect.id = 'drop-album-id';
    albumSelect.name = 'album_id';
    albumSelect.required = true;
    for (const alb of albums) {
      const opt = el('option', '', alb.title || alb.id);
      opt.value = alb.id;
      albumSelect.append(opt);
    }
    albField.append(albLbl, albumSelect);
    grid.append(albField);
  }

  const titleField = el('div', 'field');
  const titleLbl = el('label', '', t('收集箱标题'));
  titleLbl.htmlFor = 'drop-title';
  const titleInput = el('input');
  titleInput.id = 'drop-title';
  titleInput.name = 'title';
  titleInput.required = true;
  titleInput.maxLength = 120;
  titleInput.placeholder = t('例如：婚礼来宾原图投稿');
  titleField.append(titleLbl, titleInput);

  const expField = el('div', 'field');
  const expLbl = el('label', '', t('有效期'));
  expLbl.htmlFor = 'drop-expires';
  const expSelect = el('select');
  expSelect.id = 'drop-expires';
  expSelect.name = 'expires_in';
  for (const [val, text] of [
    ['7d', t('7 天')],
    ['1d', t('1 天')],
    ['30d', t('30 天')],
    ['90d', t('90 天')],
    ['', t('永久有效')],
  ]) {
    const opt = el('option', '', text);
    opt.value = val;
    expSelect.append(opt);
  }
  expField.append(expLbl, expSelect);

  const passField = el('div', 'field');
  const passLbl = el('label', '', t('访问密码（可选）'));
  passLbl.htmlFor = 'drop-password';
  const passInput = el('input');
  passInput.id = 'drop-password';
  passInput.name = 'password';
  passInput.type = 'password';
  passInput.maxLength = 256;
  passInput.autocomplete = 'new-password';
  passInput.placeholder = t('留空则凭链接上传（4–256 位）');
  passField.append(passLbl, passInput);

  const maxFilesField = el('div', 'field');
  const maxFilesLbl = el('label', '', t('最多接收文件数'));
  maxFilesLbl.htmlFor = 'drop-max-files';
  const maxFilesInput = el('input');
  maxFilesInput.id = 'drop-max-files';
  maxFilesInput.name = 'max_files';
  maxFilesInput.type = 'number';
  maxFilesInput.min = '1';
  maxFilesInput.max = '1000';
  maxFilesInput.value = '100';
  maxFilesField.append(maxFilesLbl, maxFilesInput);

  const maxMbField = el('div', 'field');
  const maxMbLbl = el('label', '', t('总容量上限 (MB)'));
  maxMbLbl.htmlFor = 'drop-max-mb';
  const maxMbInput = el('input');
  maxMbInput.id = 'drop-max-mb';
  maxMbInput.name = 'max_mb';
  maxMbInput.type = 'number';
  maxMbInput.min = '1';
  maxMbInput.max = '5120';
  maxMbInput.value = '512';
  maxMbField.append(maxMbLbl, maxMbInput);

  grid.append(titleField, expField, passField, maxFilesField, maxMbField);

  const descField = el('div', 'field');
  const descLbl = el('label', '', t('收集说明（可选）'));
  descLbl.htmlFor = 'drop-description';
  const descInput = el('textarea');
  descInput.id = 'drop-description';
  descInput.name = 'description';
  descInput.rows = 2;
  descInput.maxLength = 1000;
  descInput.placeholder = t('向投递者说明需要的照片主题、格式或截止时间');
  descField.append(descLbl, descInput);

  const optsRow = el('div', 'pg-share-options-row');
  const modLabel = el('label', 'settings-checkbox check-option');
  const modCheck = el('input');
  modCheck.type = 'checkbox';
  modCheck.id = 'drop-require-moderation';
  modCheck.name = 'require_moderation';
  modCheck.checked = true;
  modLabel.append(modCheck, el('span', '', t('投稿默认进入待审核队列（推荐）')));

  const submitBtn = el('button', 'button primary', t('创建收集链接'));
  submitBtn.type = 'submit';
  optsRow.append(modLabel, submitBtn);

  const errBox = el('div', 'error-box');
  errBox.dataset.error = '';
  errBox.hidden = true;

  form.append(grid, descField, optsRow, errBox);

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (submitBtn.disabled) return;
    setFormError(form, '');
    const targetAlbumId = fixedAlbumId || albumSelect?.value || '';
    if (!targetAlbumId) {
      setFormError(form, t('请先选择目标相册'));
      return;
    }
    const maxFiles = Math.max(1, Math.min(1000, Number.parseInt(maxFilesInput.value, 10) || 100));
    const maxMb = Math.max(1, Math.min(5120, Number.parseInt(maxMbInput.value, 10) || 512));
    submitBtn.disabled = true;
    try {
      const payload = {
        album_id: targetAlbumId,
        title: titleInput.value.trim(),
        description: descInput.value.trim(),
        max_files: maxFiles,
        max_bytes_total: maxMb * 1024 * 1024,
        require_moderation: modCheck.checked,
      };
      if (expSelect.value) payload.expires_in = expSelect.value;
      if (passInput.value !== '') payload.password = passInput.value;
      const res = await api('/api/drops', { method: 'POST', body: payload });
      titleInput.value = '';
      descInput.value = '';
      passInput.value = '';
      notify?.(t('已创建新的收集链接'));
      onCreated?.(res.drop);
    } catch (error) {
      setFormError(form, error.message || t('创建收集链接失败'));
    } finally {
      submitBtn.disabled = false;
    }
  });

  return form;
}

function renderDropCard(ctx, item, { onUpdated, onDeleted } = {}) {
  const { el, t, api, notify, copyText, makeButton, routeLink } = ctx;
  const card = el('article', 'pg-drop-card');
  card.dataset.dropId = item.id;
  if (item.revoked) card.classList.add('is-revoked');

  const head = el('div', 'pg-share-card-head');
  const titleEl = el('strong', 'pg-share-label', item.title);
  const badges = el('div', 'pg-share-badges');
  const status = statusMeta(item, t);
  badges.append(createBadge(ctx, status.label, status.tone));
  if (item.has_password) badges.append(createBadge(ctx, t('需密码'), 'accent'));
  badges.append(createBadge(ctx, item.require_moderation ? t('投稿需审核') : t('投稿免审'), item.require_moderation ? 'neutral' : 'warn'));
  head.append(titleEl, badges);

  const metaLine = el('div', 'pg-share-meta muted');
  const albumPart = item.album_deleted
    ? el('span', '', item.album_title || t('相册已删除'))
    : routeLink(item.album_title || item.album_id, `/album/${item.album_id}`);
  metaLine.append(
    el('span', '', `${t('接收相册')}：`),
    albumPart,
    el('span', '', ` · ${t('创建于')} ${formatDateTime(item.created_at, ctx)}`),
    el('span', '', item.expires_at ? ` · ${t('到期')} ${formatDateTime(item.expires_at, ctx)}` : ` · ${t('永久有效')}`)
  );

  const progressGrid = el('div', 'pg-drop-progress-grid');
  const filesMeter = el('div', 'pg-drop-meter');
  const filesHead = el('div', 'pg-drop-meter-head');
  filesHead.append(el('span', '', t('已收文件数')), el('span', '', `${item.uploaded_files} / ${item.max_files}`));
  const filesProg = document.createElement('progress');
  filesProg.className = 'pg-progress';
  filesProg.max = Math.max(1, Number(item.max_files || 1));
  filesProg.value = Math.min(filesProg.max, Number(item.uploaded_files || 0));
  filesMeter.append(filesHead, filesProg);

  const bytesMeter = el('div', 'pg-drop-meter');
  const bytesHead = el('div', 'pg-drop-meter-head');
  bytesHead.append(el('span', '', t('已收容量')), el('span', '', `${formatBytes(ctx, item.uploaded_bytes)} / ${formatBytes(ctx, item.max_bytes_total)}`));
  const bytesProg = document.createElement('progress');
  bytesProg.className = 'pg-progress';
  bytesProg.max = Math.max(1, Math.round(Number(item.max_bytes_total || 1) / 1024));
  bytesProg.value = Math.min(bytesProg.max, Math.round(Number(item.uploaded_bytes || 0) / 1024));
  bytesMeter.append(bytesHead, bytesProg);

  progressGrid.append(filesMeter, bytesMeter);

  const urlRow = el('div', 'pg-share-url-row');
  const urlInput = el('input', 'pg-share-url-input');
  urlInput.type = 'text';
  urlInput.readOnly = true;
  urlInput.value = item.url || '';
  urlInput.setAttribute('aria-label', t('收集链接地址'));
  urlInput.addEventListener('focus', () => urlInput.select());
  urlRow.append(urlInput, makeButton(t('复制链接'), 'secondary small', () => copyText?.(item.url)));
  if (item.active && item.url) {
    const openLink = el('a', 'button ghost small', t('打开投递页'));
    openLink.href = item.url;
    openLink.target = '_blank';
    openLink.rel = 'noopener noreferrer';
    urlRow.append(openLink);
  }

  const editForm = el('form', 'pg-share-edit-form');
  editForm.hidden = true;
  const editGrid = el('div', 'pg-share-form-grid');

  const eTitleField = el('div', 'field');
  eTitleField.append(el('label', '', t('收集箱标题')));
  const eTitleInput = el('input');
  eTitleInput.name = 'title';
  eTitleInput.required = true;
  eTitleInput.maxLength = 120;
  eTitleInput.value = item.title || '';
  eTitleField.append(eTitleInput);

  const eMaxFilesField = el('div', 'field');
  eMaxFilesField.append(el('label', '', t('最多接收文件数')));
  const eMaxFilesInput = el('input');
  eMaxFilesInput.type = 'number';
  eMaxFilesInput.min = '1';
  eMaxFilesInput.max = '1000';
  eMaxFilesInput.value = String(item.max_files || 100);
  eMaxFilesField.append(eMaxFilesInput);

  const ePassField = el('div', 'field');
  ePassField.append(el('label', '', t('新访问密码')));
  const ePassInput = el('input');
  ePassInput.type = 'password';
  ePassInput.autocomplete = 'new-password';
  ePassInput.placeholder = t('留空保持原密码，填写则重设（4–256 位）');
  ePassField.append(ePassInput);

  editGrid.append(eTitleField, eMaxFilesField, ePassField);

  const editOpts = el('div', 'pg-share-options-row');
  const eModWrap = el('label', 'settings-checkbox check-option');
  const eModCheck = el('input');
  eModCheck.type = 'checkbox';
  eModCheck.checked = Boolean(item.require_moderation);
  eModWrap.append(eModCheck, el('span', '', t('投稿默认进入待审核队列（推荐）')));
  editOpts.append(eModWrap);

  let clearPassCheck = null;
  if (item.has_password) {
    const clearWrap = el('label', 'settings-checkbox check-option');
    clearPassCheck = el('input');
    clearPassCheck.type = 'checkbox';
    clearWrap.append(clearPassCheck, el('span', '', t('移除密码保护')));
    editOpts.append(clearWrap);
  }

  const editErr = el('div', 'error-box');
  editErr.dataset.error = '';
  editErr.hidden = true;

  const editActions = el('div', 'pg-share-edit-actions');
  const saveBtn = el('button', 'button primary small', t('保存设置'));
  saveBtn.type = 'submit';
  editActions.append(saveBtn, makeButton(t('取消'), 'ghost small', () => { editForm.hidden = true; }));
  editForm.append(editGrid, editOpts, editErr, editActions);

  editForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (saveBtn.disabled) return;
    setFormError(editForm, '');
    saveBtn.disabled = true;
    try {
      const body = {
        title: eTitleInput.value.trim(),
        max_files: Math.max(1, Math.min(1000, Number.parseInt(eMaxFilesInput.value, 10) || 100)),
        require_moderation: eModCheck.checked,
      };
      if (clearPassCheck?.checked) body.clear_password = true;
      else if (ePassInput.value !== '') body.password = ePassInput.value;
      const res = await api(`/api/drops/${encodeURIComponent(item.id)}`, { method: 'PATCH', body });
      notify?.(t('收集链接设置已更新'));
      onUpdated?.(res.drop);
    } catch (error) {
      setFormError(editForm, error.message || t('更新失败'));
    } finally {
      saveBtn.disabled = false;
    }
  });

  const actions = el('div', 'pg-share-card-actions');
  const editBtn = makeButton(t('编辑'), 'secondary small', () => {
    editForm.hidden = !editForm.hidden;
    if (!editForm.hidden) eTitleInput.focus();
  });
  const toggleBtn = makeButton(
    item.revoked ? t('恢复链接') : t('吊销链接'),
    item.revoked ? 'secondary small' : 'ghost small',
    async () => {
      toggleBtn.disabled = true;
      try {
        const res = await api(`/api/drops/${encodeURIComponent(item.id)}`, {
          method: 'PATCH',
          body: { revoked: !item.revoked },
        });
        notify?.(res.drop?.revoked ? t('收集链接已吊销，外部无法继续投递') : t('收集链接已恢复'));
        onUpdated?.(res.drop);
      } catch (error) {
        notify?.(error.message || t('操作失败'), 'error');
      } finally {
        toggleBtn.disabled = false;
      }
    }
  );
  const deleteBtn = makeButton(t('删除'), 'danger small', async () => {
    await openConfirmModal(ctx, {
      title: t('彻底删除收集链接'),
      message: t('删除后外部投递链接将永久失效，已收到的照片会保留在相册中。'),
      confirmLabel: t('确认删除'),
      cancelLabel: t('取消'),
      danger: true,
      onConfirm: async () => {
        await api(`/api/drops/${encodeURIComponent(item.id)}?permanent=1`, { method: 'DELETE' });
        notify?.(t('收集链接已删除'));
        onDeleted?.(item.id);
      },
    });
  });
  actions.append(editBtn, toggleBtn, deleteBtn);

  card.append(head, metaLine, progressGrid, urlRow, actions, editForm);
  return card;
}

export async function renderDropLinksPanel(ctx, container, { active } = {}) {
  const { el, t, api, emptyState, routeLink } = ctx;
  const stillActive = () => container.isConnected && (!active || active());

  const wrap = el('div', 'pg-shares-list');
  wrap.id = 'drop-links-panel';
  wrap.append(el('p', 'muted', t('正在加载收集链接…')));
  container.replaceChildren(wrap);

  try {
    const [dropsData, albumsData] = await Promise.all([
      api('/api/drops'),
      api('/api/albums?scope=mine'),
    ]);
    if (!stillActive()) return;
    let items = Array.isArray(dropsData?.items) ? dropsData.items : [];
    const albums = Array.isArray(albumsData?.items) ? albumsData.items : [];

    const intro = el(
      'p',
      'muted',
      t('收集链接仅允许访客向指定相册单向投递文件（零读取相册内已有内容），默认进入待审核队列。')
    );

    const listWrap = el('div', 'pg-drop-list');
    listWrap.id = 'drop-links-list';

    function renderList() {
      if (!items.length) {
        listWrap.replaceChildren(emptyState(t('还没有收集链接'), t('在上方选择目标相册即可生成匿名投递链接。'), 'upload'));
        return;
      }
      const frag = document.createDocumentFragment();
      for (const drop of items) {
        frag.append(
          renderDropCard(ctx, drop, {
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

    if (!albums.length) {
      const box = emptyState(t('请先创建相册'), t('收集链接需要绑定到一个你拥有的相册。'), 'image');
      box.append(routeLink(t('前往我的相册'), '/albums', 'button secondary'));
      wrap.replaceChildren(intro, box);
      return;
    }

    const form = buildDropForm(ctx, {
      albums,
      onCreated: (created) => {
        items = [created, ...items];
        renderList();
      },
    });
    renderList();
    wrap.replaceChildren(intro, form, listWrap);
  } catch (error) {
    if (!stillActive()) return;
    wrap.replaceChildren(el('div', 'error-box', error.message || t('无法加载收集链接')));
  }
}

export async function openDropCreateDialog(ctx, { albumId, albumTitle = '' } = {}) {
  const { el, t, copyText, makeButton, notify } = ctx;
  if (!ctx.state?.features?.drop_links) {
    notify?.(t('收集链接功能未开启'), 'error');
    return;
  }
  document.getElementById('drop-create-dialog')?.remove();
  const dialog = el('dialog', 'modal-card modal-wide pg-share-dialog');
  dialog.id = 'drop-create-dialog';

  const header = el('div', 'modal-header');
  header.append(el('h2', '', t('发起收集链接')), createCloseButton(t('关闭')));
  const body = el('div', 'modal-body');

  const subtitle = el('p', 'muted pg-share-dialog-target', `${t('目标相册')}：${albumTitle || albumId}`);
  const createdBanner = el('div', 'pg-share-created-banner');
  createdBanner.id = 'drop-created-banner';
  createdBanner.hidden = true;

  const form = buildDropForm(ctx, {
    fixedAlbumId: albumId,
    onCreated: (created) => {
      createdBanner.hidden = false;
      const input = el('input', 'pg-share-url-input');
      input.readOnly = true;
      input.value = created.url || '';
      createdBanner.replaceChildren(
        el('strong', '', t('收集链接已就绪')),
        input,
        makeButton(t('复制链接'), 'primary small', () => copyText?.(created.url || ''))
      );
    },
  });

  body.append(subtitle, form, createdBanner);
  dialog.append(header, body);
  document.body.append(dialog);
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  header.querySelector('[data-close]').addEventListener('click', () => dialog.close());
  dialog.addEventListener('click', (event) => {
    if (event.target === dialog) dialog.close();
  });
  dialog.showModal();
}

export async function renderDropVisitorView(ctx, view, token, version) {
  const { el, t, api, siteTitle, emptyState, state, notify } = ctx;
  const active = () => view.isConnected && state.routeVersion === version;

  if (!state.features?.drop_links || !state.features?.uploads) {
    siteTitle(t('收集箱不可用'));
    view.replaceChildren(el('section', 'pg-drop-portal', el('div', 'pg-drop-card-public', emptyState(t('收集链接功能已关闭'), t('站点管理员已停用文件收集功能。'), 'upload'))));
    return;
  }

  siteTitle(t('文件收集箱'));
  const portal = el('section', 'pg-drop-portal');
  portal.id = 'drop-portal';
  const loadingCard = el('div', 'pg-drop-card-public', el('p', 'muted', t('正在加载收集箱信息…')));
  portal.replaceChildren(loadingCard);
  view.replaceChildren(portal);

  const receipts = [];

  function renderUnavailable(message) {
    siteTitle(t('收集链接不可用'));
    const card = el('div', 'pg-drop-card-public');
    card.id = 'drop-unavailable';
    card.append(
      el('div', 'pg-drop-brand', state.site?.name || 'PageNest Gallery'),
      el('h1', '', t('收集链接不可用')),
      el('p', 'muted', message || t('该收集链接不存在、已过期或已被所有者吊销。'))
    );
    portal.replaceChildren(card);
  }

  function renderUnlock(info) {
    siteTitle(info.title || t('受密码保护的收集箱'));
    const card = el('div', 'pg-drop-card-public');
    card.id = 'drop-unlock-card';
    card.append(
      el('div', 'pg-drop-brand', state.site?.name || 'PageNest Gallery'),
      el('h1', '', info.title || t('文件收集箱')),
      el('p', 'muted', t('所有者为此收集链接设置了访问密码，解锁后即可投递文件。'))
    );
    const form = el('form');
    form.id = 'drop-unlock-form';
    const field = el('div', 'field');
    const lbl = el('label', '', t('访问密码'));
    lbl.htmlFor = 'drop-unlock-password';
    const input = el('input');
    input.id = 'drop-unlock-password';
    input.type = 'password';
    input.required = true;
    input.autocomplete = 'current-password';
    input.placeholder = t('请输入访问密码');
    field.append(lbl, input);

    const errBox = el('div', 'error-box');
    errBox.dataset.error = '';
    errBox.hidden = true;

    const btn = el('button', 'button primary', t('解锁并继续'));
    btn.type = 'submit';
    form.append(field, errBox, btn);
    card.append(form);
    portal.replaceChildren(card);
    input.focus();

    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (btn.disabled) return;
      setFormError(form, '');
      btn.disabled = true;
      try {
        await api(`/api/drop/${encodeURIComponent(token)}/unlock`, {
          method: 'POST',
          body: { password: input.value },
        });
        if (!active()) return;
        await loadDrop();
      } catch (error) {
        if (!active()) return;
        setFormError(form, error.message || t('密码验证失败'));
        btn.disabled = false;
        input.select();
      }
    });
  }

  function renderPortal(info) {
    siteTitle(info.title || t('文件收集箱'));
    const card = el('div', 'pg-drop-card-public');
    card.id = 'drop-upload-card';

    const brand = el('div', 'pg-drop-brand', `${state.site?.name || 'PageNest Gallery'} · ${t('文件收集箱')}`);
    const head = el('div', 'pg-drop-public-head');
    head.append(el('h1', '', info.title || t('文件收集箱')));
    if (info.description) {
      head.append(el('p', 'pg-drop-public-desc', info.description));
    }
    const subBadges = el('div', 'pg-share-badges');
    if (info.owner_display_name) subBadges.append(createBadge(ctx, `${t('收集者')}：${info.owner_display_name}`, 'neutral'));
    if (info.require_moderation) subBadges.append(createBadge(ctx, t('上传后待所有者审核'), 'accent'));
    if (info.expires_at) subBadges.append(createBadge(ctx, `${t('截止')} ${formatDateTime(info.expires_at, ctx)}`, 'neutral'));
    head.append(subBadges);

    const quotaBox = el('div', 'pg-drop-quota');
    const filesMeta = el('div', 'pg-drop-meter-head');
    const filesText = el('span', '', `${info.remaining_files} / ${info.max_files}`);
    filesMeta.append(el('span', '', t('剩余可上传文件数')), filesText);
    const bytesMeta = el('div', 'pg-drop-meter-head');
    const bytesText = el('span', '', `${formatBytes(ctx, info.remaining_bytes)} / ${formatBytes(ctx, info.max_bytes_total)}`);
    bytesMeta.append(el('span', '', t('剩余可用容量')), bytesText);
    quotaBox.append(filesMeta, bytesMeta);

    const form = el('form');
    form.id = 'drop-upload-form';

    const metaGrid = el('div', 'pg-share-form-grid');
    const nameField = el('div', 'field');
    const nameLbl = el('label', '', t('您的称呼（可选）'));
    nameLbl.htmlFor = 'drop-submitter-name';
    const nameInput = el('input');
    nameInput.id = 'drop-submitter-name';
    nameInput.maxLength = 60;
    nameInput.placeholder = t('方便所有者识别来源');
    nameField.append(nameLbl, nameInput);

    const noteField = el('div', 'field');
    const noteLbl = el('label', '', t('简短备注（可选）'));
    noteLbl.htmlFor = 'drop-note';
    const noteInput = el('input');
    noteInput.id = 'drop-note';
    noteInput.maxLength = 300;
    noteInput.placeholder = t('例如：晚宴合影');
    noteField.append(noteLbl, noteInput);
    metaGrid.append(nameField, noteField);

    const zone = el('div', 'pg-drop-zone');
    const fileInput = document.createElement('input');
    fileInput.type = 'file';
    fileInput.id = 'drop-file-input';
    fileInput.className = 'pg-drop-file-input';
    fileInput.multiple = true;
    if (Array.isArray(info.accept_types) && info.accept_types.length > 0) {
      fileInput.accept = info.accept_types.join(',');
    }
    const zoneHint = el('strong', '', t('点击或拖拽文件到此投递'));
    const zoneSub = el('span', 'muted', `${t('单文件上限')} ${formatBytes(ctx, info.max_file_bytes)}`);
    zone.append(zoneHint, zoneSub, fileInput);

    const queueWrap = el('div', 'pg-drop-queue');
    queueWrap.id = 'drop-file-queue';

    const errBox = el('div', 'error-box');
    errBox.dataset.error = '';
    errBox.hidden = true;

    const uploadBtn = el('button', 'button primary large', t('上传所选文件'));
    uploadBtn.type = 'submit';
    uploadBtn.id = 'drop-upload-btn';
    uploadBtn.disabled = true;

    const receiptWrap = el('div', 'pg-drop-receipt');
    receiptWrap.id = 'drop-receipt-list';

    let selectedFiles = [];

    function renderReceipts() {
      if (!receipts.length) {
        receiptWrap.replaceChildren();
        return;
      }
      const frag = document.createDocumentFragment();
      frag.append(el('h3', 'pg-share-section-title', t('已投递回执')));
      for (const r of receipts) {
        const row = el('div', 'pg-drop-receipt-item');
        row.append(
          el('span', 'pg-drop-file-name', r.title || t('已上传文件')),
          el('span', 'muted', `${formatBytes(ctx, r.size)} · ${r.status === 'pending' ? t('待审核') : t('已入库')}`)
        );
        frag.append(row);
      }
      receiptWrap.replaceChildren(frag);
    }

    function renderQueue() {
      if (!selectedFiles.length) {
        queueWrap.replaceChildren();
        uploadBtn.disabled = true;
        return;
      }
      const frag = document.createDocumentFragment();
      selectedFiles.forEach((file, idx) => {
        const row = el('div', 'pg-drop-queue-item');
        const removeBtn = el('button', 'button ghost small', t('移除'));
        removeBtn.type = 'button';
        removeBtn.addEventListener('click', () => {
          selectedFiles.splice(idx, 1);
          renderQueue();
        });
        row.append(el('span', 'pg-drop-file-name', file.name), el('span', 'muted', formatBytes(ctx, file.size)), removeBtn);
        frag.append(row);
      });
      queueWrap.replaceChildren(frag);
      uploadBtn.disabled = false;
    }

    function addFiles(fileList) {
      for (const f of Array.from(fileList || [])) {
        if (f && f.size >= 0) selectedFiles.push(f);
      }
      renderQueue();
    }

    fileInput.addEventListener('change', () => {
      addFiles(fileInput.files);
      fileInput.value = '';
    });
    zone.addEventListener('dragover', (e) => {
      e.preventDefault();
      zone.classList.add('is-dragover');
    });
    zone.addEventListener('dragleave', () => zone.classList.remove('is-dragover'));
    zone.addEventListener('drop', (e) => {
      e.preventDefault();
      zone.classList.remove('is-dragover');
      addFiles(e.dataTransfer?.files);
    });

    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (!selectedFiles.length || uploadBtn.disabled) return;
      setFormError(form, '');
      uploadBtn.disabled = true;
      const originalLabel = uploadBtn.textContent;
      uploadBtn.textContent = t('正在上传…');

      const remaining = [...selectedFiles];
      let uploadedCount = 0;
      try {
        for (let i = 0; i < remaining.length; i++) {
          const file = remaining[i];
          const fd = new FormData();
          fd.append('file', file);
          if (nameInput.value.trim()) fd.append('submitter_name', nameInput.value.trim());
          if (noteInput.value.trim()) fd.append('note', noteInput.value.trim());
          const res = await fetch(`/api/drop/${encodeURIComponent(token)}/upload`, {
            method: 'POST',
            credentials: 'same-origin',
            headers: {
              Accept: 'application/json',
              'X-CSRF-Token': state.csrf || '',
            },
            body: fd,
          });
          const data = await res.json().catch(() => null);
          if (!res.ok) {
            throw new Error(data?.error?.message || data?.error || `${t('上传失败')}（${res.status}）`);
          }
          if (data?.upload) receipts.unshift(data.upload);
          if (typeof data?.remaining_files === 'number') {
            info.remaining_files = data.remaining_files;
            filesText.textContent = `${info.remaining_files} / ${info.max_files}`;
          }
          if (typeof data?.remaining_bytes === 'number') {
            info.remaining_bytes = data.remaining_bytes;
            bytesText.textContent = `${formatBytes(ctx, info.remaining_bytes)} / ${formatBytes(ctx, info.max_bytes_total)}`;
          }
          selectedFiles.shift();
          uploadedCount++;
          renderQueue();
          renderReceipts();
        }
        notify?.(t('文件已成功投递'));
      } catch (error) {
        if (active()) setFormError(form, error.message || t('上传失败'));
      } finally {
        if (active()) {
          uploadBtn.textContent = originalLabel;
          uploadBtn.disabled = !selectedFiles.length;
          if (uploadedCount > 0) renderReceipts();
        }
      }
    });

    form.append(metaGrid, zone, queueWrap, errBox, uploadBtn);
    const privacyNote = el('p', 'muted form-hint', t('本页面为单向投递通道，无法浏览目标相册中的其他文件。'));
    card.append(brand, head, quotaBox, form, receiptWrap, privacyNote);
    portal.replaceChildren(card);
  }

  async function loadDrop() {
    try {
      const info = await api(`/api/drop/${encodeURIComponent(token)}`);
      if (!active()) return;
      if (info.requires_password && !info.unlocked) renderUnlock(info);
      else renderPortal(info);
    } catch (error) {
      if (!active()) return;
      renderUnavailable(error.message);
    }
  }

  await loadDrop();
}

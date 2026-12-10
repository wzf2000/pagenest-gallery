// Optional administrator controls; all remote values are rendered as DOM text.
const MIME_NAMES = {
  'image/jpeg': 'JPEG', 'image/png': 'PNG', 'image/gif': 'GIF',
  'image/webp': 'WebP', 'image/avif': 'AVIF', 'image/bmp': 'BMP', 'image/x-ms-bmp': 'BMP',
  'video/mp4': 'MP4', 'video/quicktime': 'MOV', 'video/webm': 'WebM',
};
const TOTAL_NAMES = [['users', '用户'], ['albums', '相册'], ['images', '图片'], ['bytes', '原文件字节数'], ['pending', '待审核图片']];

function controls(ctx, container) {
  const actor = ctx.state.user?.id;
  const active = () => container.isConnected && ctx.state.user?.id === actor
    && ctx.state.user?.role === 'admin' && ctx.state.features.management;
  const request = (path, options = {}) => ctx.api(path, { signal: ctx.state.routeController?.signal, ...options });
  const error = (section, caught) => {
    if (!active() || caught?.name === 'AbortError') return;
    let box = section.querySelector('[data-admin-free-error]');
    if (!box) { box = ctx.el('p', 'error-box'); box.dataset.adminFreeError = ''; box.setAttribute('role', 'alert'); section.prepend(box); }
    box.hidden = false; box.textContent = caught?.message || '操作失败，请稍后重试。';
  };
  const clear = (section) => { const box = section.querySelector('[data-admin-free-error]'); if (box) box.hidden = true; };
  const section = (title, name, description) => {
    const node = ctx.el('section', 'pg-settings-card management-page-editor admin-free-section');
    node.dataset.adminFreePanel = name;
    const head = ctx.el('div', 'pg-settings-card-head');
    head.append(ctx.el('h2', '', title));
    if (description) head.append(ctx.el('p', 'muted', description));
    node.append(head);
    container.append(node); return node;
  };
  const button = (label, action, className = 'secondary small') => {
    const node = ctx.makeButton(label, className, action); node.type = 'button'; return node;
  };
  const table = (headers) => {
    const wrap = ctx.el('div', 'management-table-wrap manage-table-wrap');
    const node = ctx.el('table', 'management-table manage-table'); const head = ctx.el('thead');
    const row = ctx.el('tr'); for (const name of headers) row.append(ctx.el('th', '', name));
    const body = ctx.el('tbody'); head.append(row); node.append(head, body); wrap.append(node);
    return { wrap, body };
  };
  const number = (value) => Number.isSafeInteger(Number(value)) && Number(value) >= 0 ? Number(value).toLocaleString() : '—';
  return { active, request, error, clear, section, button, table, number };
}

function integerField(ctx, form, label, name, value, minimum, maximum) {
  const wrap = ctx.el('div', 'field'); const caption = ctx.el('label', '', label);
  const input = ctx.el('input'); input.type = 'number'; input.name = name; input.required = true;
  input.id = 'free-upload-' + name; caption.htmlFor = input.id;
  input.min = String(minimum); input.step = '1';
  if (Number.isSafeInteger(maximum)) input.max = String(maximum);
  input.value = String(value ?? minimum); wrap.append(caption, input);
  if (Number.isSafeInteger(maximum)) wrap.append(ctx.el('small', 'muted', '服务器允许的最高值：' + maximum.toLocaleString()));
  form.append(wrap); return input;
}

async function uploads(ctx, u) {
  const section = u.section('上传格式与容量', 'uploads', '保存后应用于新的上传；历史图片和相册保持原有状态。');
  const loading = ctx.el('p', 'muted', '正在读取上传设置…'); section.append(loading);
  try {
    const { settings } = await u.request('/api/manage/settings'); if (!u.active()) return;
    loading.remove(); const hard = settings?.upload_hard_limits || {};
    const form = ctx.el('form'); form.id = 'admin-free-upload-form';
    const limitsGrid = ctx.el('div', 'form-grid'); form.append(limitsGrid);
    const fields = {
      max_upload_bytes: integerField(ctx, limitsGrid, '单文件大小上限（字节）', 'max_upload_bytes', settings.max_upload_bytes, 1, hard.max_upload_bytes),
      max_pixels: integerField(ctx, limitsGrid, '图片像素总数上限', 'max_pixels', settings.max_pixels, 1, hard.max_pixels),
      max_batch: integerField(ctx, limitsGrid, '单批上传文件数', 'max_batch', settings.max_batch, 1, hard.max_batch),
    };
    const formats = ctx.el('fieldset', 'field admin-free-formats'); formats.append(ctx.el('legend', '', '允许的文件格式'));
    const available = hard.allowed_mimes || settings.available_mimes || settings.allowed_mimes || [];
    const choices = [];
    for (const mime of [...new Set(available)].filter((value) => typeof value === 'string')) {
      const label = ctx.el('label', 'check-option'); const input = ctx.el('input');
      input.type = 'checkbox'; input.name = 'allowed_mimes'; input.value = mime;
      input.checked = Array.isArray(settings.allowed_mimes) && settings.allowed_mimes.includes(mime);
      label.append(input, ctx.el('span', '', MIME_NAMES[mime] || mime)); formats.append(label); choices.push(input);
    }
    form.append(formats);
    const repeatLabel = ctx.el('label', 'check-option'); const repeat = ctx.el('input'); repeat.type = 'checkbox';
    repeat.name = 'deduplicate_uploads'; repeat.checked = settings.deduplicate_uploads === true;
    repeatLabel.append(repeat, ctx.el('span', '', '对本人重复上传的文件使用已有记录'));
    form.append(repeatLabel, ctx.el('p', 'muted form-hint', '重复检查仅限同一账号，不修改已有图片的权限、标题或相册。'));
    const status = ctx.el('p', 'muted'); status.setAttribute('role', 'status');
    const save = ctx.el('button', 'button primary', '保存上传设置'); save.type = 'submit';
    form.append(status, save);
    const dirtyBar = ctx.attachDirtyBar?.(form, {
      label: '保存上传设置',
      cleanText: '上传设置已保存。',
      existingSubmit: save,
    });
    form.addEventListener('submit', async (event) => {
      event.preventDefault(); if (!u.active() || form.dataset.busy === '1') return;
      u.clear(section); status.textContent = '';
      const payload = { allowed_mimes: choices.filter((input) => input.checked).map((input) => input.value), deduplicate_uploads: repeat.checked };
      try {
        if (!payload.allowed_mimes.length) throw new Error('请至少允许一种文件格式。');
        for (const [name, input] of Object.entries(fields)) {
          const value = Number(input.value);
          if (!/^\d+$/.test(input.value) || !Number.isSafeInteger(value) || value < Number(input.min) || input.max && value > Number(input.max)) {
            throw new Error('请填写服务器允许范围内的整数。');
          }
          payload[name] = value;
        }
        form.dataset.busy = '1'; dirtyBar?.setBusy(true);
        const editable = [...form.querySelectorAll('input,button')]; editable.forEach((input) => { input.disabled = true; });
        try {
          const result = await u.request('/api/manage/settings', { method: 'PATCH', body: payload });
          if (!u.active()) return;
          for (const [name, input] of Object.entries(fields)) if (result.settings?.[name] !== undefined) input.value = String(result.settings[name]);
          status.textContent = '上传设置已保存。'; dirtyBar?.markClean(true); ctx.notify?.('上传设置已保存');
        } finally { editable.forEach((input) => { input.disabled = false; }); delete form.dataset.busy; dirtyBar?.setBusy(false); dirtyBar?.refresh(); }
      } catch (caught) { u.error(section, caught); }
    });
    section.append(form);
  } catch (caught) { loading.remove(); u.error(section, caught); }
}

async function storage(ctx, u) {
  const section = u.section('存储配置状态', 'storage', '这里检查配置及图库引用，不会上传、删除或移动图片。');
  const body = ctx.el('div'); section.append(body); let busy = false;
  const refresh = u.button('刷新存储状态', () => { void load(); }); section.append(refresh);
  async function load() {
    if (busy || !u.active()) return; busy = true; refresh.disabled = true; u.clear(section);
    try {
      const result = await u.request('/api/manage/storage'); if (!u.active()) return;
      const value = result.storage || {}; const table = u.table(['配置', '类型', '配置状态', '图片引用']);
      for (const profile of value.profiles || []) {
        const row = ctx.el('tr');
        const label = String(profile.profile || '—') + (profile.active ? '（当前上传）' : '');
        const state = profile.configured ? (profile.profile_match === false ? '历史引用不匹配' : '可用') : '配置不可用';
        row.append(ctx.el('td', '', label), ctx.el('td', '', profile.driver || '—'), ctx.el('td', '', state), ctx.el('td', '', u.number(profile.pinned_images)));
        table.body.append(row);
      }
      body.replaceChildren(table.wrap, ctx.el('p', 'muted', '待处理存储清理：' + u.number(value.pending_cleanup)));
      if (!value.local_filesystem_ready) body.append(ctx.el('p', 'error-box', '本地运行目录暂不可用，请检查服务器目录权限。'));
      body.append(ctx.el('p', 'muted form-hint', '配置校验不等于云端连通性实测。此页面不会显示访问密钥或对象签名。'));
    } catch (caught) { u.error(section, caught); }
    finally { busy = false; refresh.disabled = false; }
  }
  await load();
}

async function maintenance(ctx, u) {
  const section = u.section('统计核对与重建', 'maintenance', '仅重算统计缓存，不删除图片、相册、用户或云端对象。');
  const body = ctx.el('div'); const status = ctx.el('p', 'muted'); status.setAttribute('role', 'status');
  const actions = ctx.el('div', 'action-row management-actions'); let busy = false;
  const preview = u.button('核对统计', () => { void load(false); });
  const rebuild = u.button('重建统计缓存', () => { void load(true); }); actions.append(preview, rebuild);
  section.append(body, actions, status);
  function paint(value) {
    const table = u.table(['统计项', '当前数据', '缓存数据']); const cached = value.cached?.totals || value.cached;
    for (const [key, label] of TOTAL_NAMES) {
      const row = ctx.el('tr'); row.append(ctx.el('td', '', label), ctx.el('td', '', u.number(value.totals?.[key])), ctx.el('td', '', cached ? u.number(cached[key]) : '尚未生成'));
      table.body.append(row);
    }
    body.replaceChildren(table.wrap, ctx.el('p', 'muted', value.needs_rebuild ? '当前缓存与数据不一致，可重建统计缓存。' : '统计缓存与当前数据一致。'));
    if (value.checked_at) body.append(ctx.el('p', 'muted', '核对时间：' + String(value.checked_at)));
  }
  async function load(execute, initial = false) {
    if (busy || !u.active()) return; busy = true; preview.disabled = true; rebuild.disabled = true; u.clear(section); status.textContent = '';
    try {
      const result = await u.request('/api/manage/maintenance', initial ? {} : { method: 'POST', body: { execute } });
      if (!u.active()) return; paint(result.maintenance || {});
      if (!initial) { status.textContent = execute ? '统计缓存已重建。' : '统计核对完成，未修改数据。'; if (execute) ctx.notify?.('统计缓存已重建'); }
    } catch (caught) { u.error(section, caught); }
    finally { busy = false; preview.disabled = false; rebuild.disabled = false; }
  }
  await load(false, true);
}

export async function mountAdminFree(ctx, container) {
  if (ctx.state.user?.role !== 'admin' || !ctx.state.features.management) return;
  const host = ctx.el('div', 'admin-free-settings'); host.dataset.adminFree = '';
  container.append(host); const u = controls(ctx, host);
  await Promise.all([uploads(ctx, u), storage(ctx, u), maintenance(ctx, u)]);
}

export async function renderAdminFree(ctx, root, mode = 'uploads') {
  if (ctx.state.user?.role !== 'admin' || !ctx.state.features.management) {
    root.replaceChildren(ctx.el('p', 'error-box', '该页面需要管理员权限。')); return;
  }
  const host = ctx.el('section', 'content-width management-content');
  host.append(ctx.el('h1', '', '站点设置')); root.replaceChildren(host); const u = controls(ctx, host);
  if (mode === 'storage') await storage(ctx, u);
  else if (mode === 'maintenance') await maintenance(ctx, u);
  else await uploads(ctx, u);
}

// Account-owned branding images; upload bytes never become image URLs in markup.
export function mountProfileMedia(context, container, initialProfile = {}) {
  const create = context.el || ((tag, className = '', text = '') => {
    const node = document.createElement(tag);
    node.className = className;
    node.textContent = text;
    return node;
  });
  const profile = { ...initialProfile };
  const actor = context.state?.user?.id;
  const section = create('section', 'pg-settings-card profile-media-settings');
  section.id = 'profile-media-settings';
  section.setAttribute('aria-labelledby', 'profile-media-heading');
  const head = create('div', 'pg-settings-card-head');
  const heading = create('h2', '', '头像与个人封面');
  heading.id = 'profile-media-heading';
  head.append(heading, create('p', 'muted', '支持 JPEG、PNG、WebP，每张不超过 5 MiB。上传后会重新编码并移除原图元数据。'));
  section.append(head);
  const error = create('div', 'error-box');
  error.hidden = true;
  error.setAttribute('role', 'alert');
  const status = create('p', 'muted form-hint');
  status.setAttribute('role', 'status');
  const controls = [];
  const rows = [];
  let busy = false;

  function currentActor() {
    return actor === undefined || context.state?.user?.id === actor;
  }
  function safeUrl(value) {
    if (typeof value !== 'string') return null;
    try {
      const url = new URL(value, location.origin);
      return url.origin === location.origin && /^\/profile-media\/[a-f0-9]{20}\/(?:avatar|cover)$/.test(url.pathname) ? url.href : null;
    } catch { return null; }
  }
  function renderPreviews() {
    for (const row of rows) {
      const url = safeUrl(profile[row.kind + '_url']);
      row.preview.replaceChildren();
      if (url) {
        const image = create('img');
        image.src = url;
        image.alt = row.kind === 'avatar' ? '当前头像' : '当前个人封面';
        image.width = row.kind === 'avatar' ? 96 : 240;
        image.height = row.kind === 'avatar' ? 96 : 135;
        row.preview.append(image);
      } else {
        row.preview.append(create('span', 'muted', row.kind === 'avatar' ? '使用默认头像' : '尚未设置封面'));
      }
      row.remove.disabled = busy || !url;
    }
  }
  function setBusy(value) {
    busy = value;
    section.setAttribute('aria-busy', String(value));
    controls.forEach((node) => { node.disabled = value; });
    renderPreviews();
  }
  async function mutate(kind, file = null) {
    if (busy || !currentActor()) return;
    error.hidden = true;
    status.textContent = '';
    if (file && (file.size === 0 || file.size > 5 * 1024 * 1024)) {
      error.textContent = '请选择非空且不超过 5 MiB 的图片。';
      error.hidden = false;
      return;
    }
    if (file && !['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) {
      error.textContent = '仅支持 JPEG、PNG 和 WebP 图片。';
      error.hidden = false;
      return;
    }
    setBusy(true);
    try {
      let result;
      if (file) {
        const body = new FormData();
        body.set('kind', kind);
        body.set('file', file, file.name);
        result = await context.api('/api/account/media', { method: 'POST', body });
      } else {
        result = await context.api('/api/account/media', { method: 'DELETE', body: { kind } });
      }
      if (!currentActor()) return;
      Object.assign(profile, result.profile || {});
      if (context.onUpdate) await context.onUpdate(result);
      else if (result.user && context.state) Object.assign(context.state.user, result.user);
      if (!section.isConnected) return;
      status.textContent = file ? '图片已更新。' : '图片已移除。';
      context.notify?.(status.textContent);
    } catch (failure) {
      if (!section.isConnected || !currentActor()) return;
      error.textContent = failure.message || '图片保存失败，请重试。';
      error.hidden = false;
    } finally {
      if (section.isConnected) setBusy(false);
    }
  }

  for (const [kind, title, hint] of [
    ['avatar', '头像', '头像会从中央裁剪为 256 × 256 像素。'],
    ['cover', '个人封面', '封面按原比例缩放，最大 1600 × 900 像素。'],
  ]) {
    const row = create('div', 'profile-media-row');
    const preview = create('div', `profile-media-preview profile-media-${kind}`);
    const field = create('div', 'profile-media-controls');
    const label = create('label', '', title);
    const input = create('input');
    input.id = `profile-${kind}-file`;
    input.type = 'file';
    input.accept = 'image/jpeg,image/png,image/webp';
    label.htmlFor = input.id;
    const help = create('p', 'muted form-hint', hint);
    help.id = `profile-${kind}-hint`;
    input.setAttribute('aria-describedby', help.id);
    input.addEventListener('change', () => {
      const file = input.files?.[0];
      input.value = '';
      if (file) mutate(kind, file);
    });
    const remove = create('button', 'button danger small', '移除' + title);
    remove.id = `profile-${kind}-remove`;
    remove.type = 'button';
    remove.addEventListener('click', () => mutate(kind));
    field.append(label, input, help, remove);
    row.append(preview, field);
    rows.push({ kind, preview, remove });
    controls.push(input, remove);
    section.append(row);
  }
  section.append(error, status);
  container.append(section);
  renderPreviews();
  return {
    element: section,
    update(nextProfile) { Object.assign(profile, nextProfile); renderPreviews(); },
    destroy() { section.remove(); },
  };
}

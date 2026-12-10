const KINDS = [['watermark', '图片水印'], ['logo', '站点标志'], ['favicon', '浏览器图标']];
const POSITIONS = [['top-left', '左上'], ['top-right', '右上'], ['bottom-left', '左下'], ['bottom-right', '右下'], ['center', '居中']];

function assetURL(value, kind) {
  if (!value || typeof value !== 'string') return null;
  try {
    const url = new URL(value, location.origin);
    const path = kind === 'watermark' ? '/api/manage/brand-assets/watermark' : '/brand-assets/' + kind;
    if (url.origin !== location.origin || url.username || url.password || url.pathname !== path || url.hash) return null;
    const version = url.searchParams.get('v');
    if (version !== null && !/^[a-f0-9]{12,64}$/.test(version)) return null;
    for (const name of url.searchParams.keys()) if (name !== 'v') return null;
    return url.pathname + url.search;
  } catch { return null; }
}

async function editor(ctx, host) {
  const actor = ctx.state.user?.id;
  const watermarkFeature = ctx.state.features.watermarks !== false;
  const signal = ctx.state.routeController?.signal;
  const active = () => host.isConnected && ctx.state.user?.id === actor && ctx.state.user?.role === 'admin' && ctx.state.features.management;
  const request = (path, options = {}) => ctx.api(path, { signal, ...options });
  const error = ctx.el('p', 'error-box'); error.hidden = true; error.setAttribute('role', 'alert');
  const status = ctx.el('p', 'muted'); status.setAttribute('role', 'status');
  host.append(error, status);
  const cards = new Map(); const objectURLs = new Map(); let busy = false; let value = null; let previewImage = null;
  const dispose = () => { for (const url of objectURLs.values()) URL.revokeObjectURL(url); objectURLs.clear(); window.removeEventListener('pagehide', dispose); };
  signal?.addEventListener('abort', dispose, { once: true });
  window.addEventListener('pagehide', dispose, { once: true });
  const fail = (caught) => { if (!active() || caught?.name === 'AbortError') return; error.hidden = false; error.textContent = caught?.message || '操作失败，请稍后重试。'; };
  const clear = () => { error.hidden = true; status.textContent = ''; };
  const textBytes = (bytes) => typeof ctx.bytes === 'function' ? ctx.bytes(bytes) : Number(bytes).toLocaleString() + ' 字节';
  const button = (text, className = 'secondary small') => { const b = ctx.el('button', 'button ' + className, text); b.type = 'button'; return b; };
  let dirtyBar = null;
  const setBusy = (on) => {
    busy = on;
    for (const field of host.querySelectorAll('input,select,button')) field.disabled = on;
    if (!on) for (const [kind, card] of cards) { card.remove.disabled = !value?.assets?.[kind]; card.upload.disabled = !card.file.files?.length; }
    dirtyBar?.setBusy(on);
    if (!on) dirtyBar?.refresh();
  };
  async function mutate(path, options, message) {
    if (busy || !active()) return;
    clear(); setBusy(true);
    try {
      const result = await request(path, options); if (!active()) return;
      paint(result); status.textContent = message; ctx.notify?.(message);
      if (typeof ctx.refreshSite === 'function') await ctx.refreshSite();
    } catch (caught) { fail(caught); }
    finally { if (active()) setBusy(false); }
  }

  const assetsCard = ctx.el('section', 'pg-settings-card pg-settings-card-wide');
  const assetsHead = ctx.el('div', 'pg-settings-card-head');
  assetsHead.append(ctx.el('h2', '', '品牌素材与水印'), ctx.el('p', 'muted', '配置站点标志、浏览器图标与图片水印素材，仅支持 PNG 或 JPEG。'));
  assetsCard.append(assetsHead);
  const grid = ctx.el('div', 'brand-assets-grid'); assetsCard.append(grid); host.append(assetsCard);
  for (const [kind, title] of KINDS) {
    const card = ctx.el('section', 'pg-subcard brand-asset-card'); card.dataset.brandAsset = kind; card.hidden = kind === 'watermark' && !watermarkFeature;
    card.append(ctx.el('h3', '', title));
    const current = ctx.el('div', 'brand-asset-preview'); const img = ctx.el('img'); img.alt = title + '预览'; img.hidden = true; img.loading = 'lazy';
    current.append(img); card.append(current);
    const detail = ctx.el('p', 'muted form-hint'); card.append(detail);
    const form = ctx.el('form'); form.id = 'brand-asset-' + kind + '-form';
    const label = ctx.el('label', '', '选择 PNG 或 JPEG'); const file = ctx.el('input'); file.type = 'file'; file.id = 'brand-asset-' + kind; file.name = 'file'; file.accept = 'image/png,image/jpeg'; label.htmlFor = file.id;
    const field = ctx.el('div', 'field'); field.append(label, file); form.append(field);
    const actions = ctx.el('div', 'action-row'); const upload = button('上传' + title, 'primary small'); upload.type = 'submit'; upload.disabled = true;
    const remove = button('移除', 'danger small'); remove.disabled = true; actions.append(upload, remove); form.append(actions);
    form.append(ctx.el('p', 'muted form-hint', kind === 'favicon' ? '自动生成 64 × 64 图标。最大 2 MiB，不接受 SVG。' : '最大 2 MiB，PNG 透明区域会保留，不接受 SVG。'));
    card.append(form); grid.append(card); cards.set(kind, { card, img, detail, file, upload, remove });
    file.addEventListener('change', () => {
      if (!active() || busy) return; clear();
      const previous = objectURLs.get(kind); if (previous) { URL.revokeObjectURL(previous); objectURLs.delete(kind); }
      const chosen = file.files?.[0]; upload.disabled = !chosen;
      if (!chosen) { paintAsset(kind); return; }
      if (!['image/png', 'image/jpeg'].includes(chosen.type) || chosen.size < 1 || chosen.size > 2 * 1024 * 1024) {
        file.value = ''; upload.disabled = true; paintAsset(kind); fail(new Error('请选择不超过 2 MiB 的 PNG 或 JPEG 图片。')); return;
      }
      const url = URL.createObjectURL(chosen); objectURLs.set(kind, url); img.src = url; img.hidden = false;
      detail.textContent = '待上传：' + chosen.name + ' · ' + textBytes(chosen.size);
      if (kind === 'watermark') loadMark(url);
    });
    form.addEventListener('submit', (event) => {
      event.preventDefault(); const chosen = file.files?.[0]; if (!chosen || busy || !active()) return;
      const body = new FormData(); body.append('kind', kind); body.append('file', chosen, chosen.name);
      void mutate('/api/manage/brand-assets', { method: 'POST', body }, title + '已上传。');
    });
    remove.addEventListener('click', () => { if (value?.assets?.[kind]) void mutate('/api/manage/brand-assets', { method: 'DELETE', body: { kind } }, title + '已移除。'); });
  }

  const section = ctx.el('section', 'pg-settings-card'); section.dataset.watermarkSettings = ''; section.hidden = !watermarkFeature;
  const wmHead = ctx.el('div', 'pg-settings-card-head');
  wmHead.append(ctx.el('h2', '', '新图片的水印效果'), ctx.el('p', 'muted', '仅作用于之后生成的缩略图和中图，原图保持原字节。历史派生图不会随设置自动重建。'));
  section.append(wmHead);
  const form = ctx.el('form', 'account-settings-form'); form.id = 'brand-watermark-form';
  const label = ctx.el('label', 'check-option'); const enabled = ctx.el('input'); enabled.type = 'checkbox'; enabled.name = 'enabled'; enabled.id = 'brand-watermark-enabled'; label.append(enabled, ctx.el('span', '', '启用水印')); form.append(label);
  const wmGrid = ctx.el('div', 'form-grid');
  const opacityField = ctx.el('div', 'field'); const opacityLabel = ctx.el('label', '', '透明度'); const opacity = ctx.el('input'); opacity.type = 'range'; opacity.min = '0'; opacity.max = '100'; opacity.step = '1'; opacity.name = 'opacity'; opacity.id = 'brand-watermark-opacity'; opacityLabel.htmlFor = opacity.id;
  const opacityValue = ctx.el('output'); opacityValue.htmlFor = opacity.id; opacityField.append(opacityLabel, opacity, opacityValue);
  const positionField = ctx.el('div', 'field'); const positionLabel = ctx.el('label', '', '位置'); const position = ctx.el('select'); position.name = 'position'; position.id = 'brand-watermark-position'; positionLabel.htmlFor = position.id;
  for (const [id, text] of POSITIONS) { const option = ctx.el('option', '', text); option.value = id; position.append(option); }
  positionField.append(positionLabel, position);
  wmGrid.append(opacityField, positionField); form.append(wmGrid);
  const canvas = ctx.el('canvas', 'brand-watermark-preview'); canvas.width = 480; canvas.height = 220; canvas.setAttribute('aria-label', '水印位置和透明度示例');
  form.append(canvas, ctx.el('p', 'muted form-hint', '位置与透明度预览；实际水印比例随图片尺寸变化。'));
  const save = button('保存水印设置', 'primary'); save.type = 'submit'; form.append(save);
  section.append(form); host.append(section);
  const applyWatermarkValues = (source) => {
    enabled.checked = source?.watermark?.enabled === true;
    opacity.value = String(Number.isInteger(source?.watermark?.opacity) ? source.watermark.opacity : 70);
    position.value = POSITIONS.some(([id]) => id === source?.watermark?.position) ? source.watermark.position : 'bottom-right';
  };
  dirtyBar = ctx.attachDirtyBar?.(form, {
    label: '保存水印设置',
    cleanText: '水印设置已保存。',
    existingSubmit: save,
    getSnapshot: () => JSON.stringify([enabled.checked, opacity.value, position.value]),
    onRevert: () => {
      if (!value) return;
      applyWatermarkValues(value);
      draw();
      dirtyBar?.markClean();
    },
  });
  const canvasContext = canvas.getContext('2d');
  function draw() {
    opacityValue.value = opacity.value + '%'; opacityValue.textContent = opacity.value + '%';
    const drawing = canvasContext; if (!drawing) return;
    const cs = getComputedStyle(canvas);
    drawing.clearRect(0, 0, canvas.width, canvas.height);
    drawing.fillStyle = cs.getPropertyValue('--pg-surface-soft').trim() || '#f0ede6'; drawing.fillRect(0, 0, canvas.width, canvas.height);
    drawing.fillStyle = cs.getPropertyValue('--pg-line').trim() || '#e2ddd3'; for (let x = 0; x < canvas.width; x += 40) drawing.fillRect(x, 0, 20, canvas.height);
    drawing.fillStyle = cs.getPropertyValue('--pg-ink-secondary').trim() || '#575d58'; drawing.font = '16px sans-serif'; drawing.textAlign = 'center'; drawing.fillText('图片预览', canvas.width / 2, canvas.height / 2);
    if (!previewImage?.complete || !previewImage.naturalWidth) return;
    const scale = Math.min(1, 120 / previewImage.naturalWidth, 80 / previewImage.naturalHeight);
    const width = Math.max(1, previewImage.naturalWidth * scale), height = Math.max(1, previewImage.naturalHeight * scale);
    const margin = 14; let x = canvas.width - width - margin, y = canvas.height - height - margin;
    if (position.value.includes('left')) x = margin;
    if (position.value.startsWith('top')) y = margin;
    if (position.value === 'center') { x = (canvas.width - width) / 2; y = (canvas.height - height) / 2; }
    drawing.globalAlpha = Number(opacity.value) / 100; drawing.drawImage(previewImage, x, y, width, height); drawing.globalAlpha = 1;
  }
  function loadMark(url) {
    if (!url) { previewImage = null; draw(); return; }
    const image = new Image(); previewImage = image;
    image.addEventListener('load', () => { if (active() && image === previewImage) draw(); }, { once: true });
    image.addEventListener('error', () => { if (active() && image === previewImage) { previewImage = null; draw(); } }, { once: true });
    image.src = url;
  }
  opacity.addEventListener('input', draw); position.addEventListener('change', draw);
  form.addEventListener('submit', (event) => {
    event.preventDefault(); if (busy || !active()) return;
    void mutate('/api/manage/watermark', { method: 'PATCH', body: { enabled: enabled.checked, opacity: Number(opacity.value), position: position.value } }, '水印设置已保存。');
  });
  function paintAsset(kind) {
    const card = cards.get(kind); const asset = kind === 'watermark' && !watermarkFeature ? null : value?.assets?.[kind]; const url = assetURL(asset?.url, kind);
    card.img.hidden = !url;
    if (url) card.img.src = url; else card.img.removeAttribute('src');
    card.detail.textContent = asset ? Number(asset.width) + ' × ' + Number(asset.height) + ' · ' + textBytes(asset.bytes) : '尚未上传';
    card.file.value = ''; card.upload.disabled = true; card.remove.disabled = !asset;
    const previous = objectURLs.get(kind); if (previous) { URL.revokeObjectURL(previous); objectURLs.delete(kind); }
    if (kind === 'watermark') loadMark(url);
  }
  function paint(result) {
    value = result;
    applyWatermarkValues(value);
    for (const [kind] of KINDS) paintAsset(kind);
    draw();
    dirtyBar?.markClean(true);
  }
  status.textContent = '正在读取品牌素材…'; setBusy(true);
  try { const result = await request('/api/manage/brand-assets'); if (!active()) return; paint(result); status.textContent = ''; }
  catch (caught) { status.textContent = ''; fail(caught); }
  finally { if (active()) setBusy(false); }
}

export async function mountBrandAssets(ctx, container) {
  if (ctx.state.user?.role !== 'admin' || !ctx.state.features.management) return;
  const host = ctx.el('section', 'brand-assets-management'); host.dataset.brandAssets = '';
  container.append(host); await editor(ctx, host);
}

export async function renderBrandAssets(ctx, root) {
  if (ctx.state.user?.role !== 'admin' || !ctx.state.features.management) {
    root.replaceChildren(ctx.el('p', 'error-box', '该页面需要管理员权限。')); return;
  }
  const host = ctx.el('div', 'brand-assets-management'); host.dataset.brandAssets = '';
  root.replaceChildren(host); await editor(ctx, host);
}

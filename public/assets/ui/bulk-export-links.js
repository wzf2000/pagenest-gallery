// Multi-Format Batch Link Exporter (<dialog id="bulk-links-dialog">).
// Zero external dependencies; safe HTML/Markdown/CSV/JSON escaping across 4 URL variants.

const EXPORT_FORMATS = [
  { id: 'url', label: 'URL' },
  { id: 'markdown', label: 'Markdown' },
  { id: 'html', label: 'HTML' },
  { id: 'bbcode', label: 'BBCode' },
  { id: 'json', label: 'JSON' },
  { id: 'csv', label: 'CSV' },
  { id: 'metadata_csv', label: '元数据 CSV' },
  { id: 'metadata_json', label: '元数据 JSON' },
];

const VARIANT_OPTIONS = [
  { id: 'original', label: '原图直链' },
  { id: 'medium', label: '中图预览' },
  { id: 'thumb', label: '缩略图' },
  { id: 'viewer', label: '查看页链接' },
];

const CSV_HEADER = 'id,title,url,viewer_url,width,height,size';
const META_CSV_BASE_HEADER = ['id', 'title', 'filename', 'width', 'height', 'mime', 'size', 'captured_at', 'camera', 'lens', 'tags', 'license', 'url', 'url_viewer'];

function normalizeUrl(raw, fallbackPath) {
  const origin = typeof location !== 'undefined' && location.origin ? location.origin : '';
  const candidate = typeof raw === 'string' && raw.trim() ? raw.trim() : fallbackPath;
  if (!candidate) return '';
  try {
    const parsed = new URL(candidate, origin || undefined);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.href;
    }
  } catch {}
  return fallbackPath ? (origin + fallbackPath) : '';
}

function resolveViewerUrl(item) {
  const id = typeof item?.id === 'string' ? item.id : '';
  const fallback = /^[a-f0-9]{20}$/.test(id) ? `/image/${encodeURIComponent(id)}` : '';
  return normalizeUrl(item?.url_viewer, fallback);
}

function resolveVariantUrl(item, variant) {
  const id = typeof item?.id === 'string' ? item.id : '';
  const encoded = /^[a-f0-9]{20}$/.test(id) ? encodeURIComponent(id) : '';
  if (variant === 'viewer') return resolveViewerUrl(item);
  if (variant === 'medium') return normalizeUrl(item?.medium_url, encoded ? `/media/${encoded}/medium` : '');
  if (variant === 'thumb') return normalizeUrl(item?.thumb_url, encoded ? `/media/${encoded}/thumb` : '');
  return normalizeUrl(item?.url, encoded ? `/media/${encoded}/original` : '');
}

function escapeHtmlAttr(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function escapeMarkdownTitle(value) {
  const cleaned = String(value ?? '').replace(/[\[\]\r\n]/g, ' ').replace(/\s+/g, ' ').trim();
  return cleaned || 'image';
}

function csvCell(value, { neutralizeFormula = false } = {}) {
  let str = String(value ?? '');
  if (neutralizeFormula && /^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  return /[",\r\n]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
}

function buildRows(items, variant) {
  return items.map((item) => {
    const id = String(item?.id ?? '');
    const title = String(item?.title || item?.filename || id || 'image');
    return {
      id,
      title,
      url: resolveVariantUrl(item, variant),
      viewer_url: resolveViewerUrl(item),
      width: Number.isFinite(Number(item?.width)) ? Math.max(0, Math.trunc(Number(item.width))) : 0,
      height: Number.isFinite(Number(item?.height)) ? Math.max(0, Math.trunc(Number(item.height))) : 0,
      size: Number.isFinite(Number(item?.size)) ? Math.max(0, Math.trunc(Number(item.size))) : 0,
    };
  });
}

function buildMetadataRows(items) {
  const includeOwnerFields = items.some((item) => Boolean(item?.owned));
  const rows = items.map((item) => {
    const id = String(item?.id ?? '');
    const exif = item?.exif && typeof item.exif === 'object' ? item.exif : {};
    const camera = String(exif.model || '').trim();
    const lens = String(exif.lens_model || '').trim();
    const tags = Array.isArray(item?.tags)
      ? item.tags.map((tag) => (typeof tag === 'string' ? tag : String(tag?.name || ''))).filter(Boolean).join(', ')
      : '';
    const base = {
      id,
      title: String(item?.title || item?.filename || id || ''),
      filename: String(item?.filename || ''),
      width: Number.isFinite(Number(item?.width)) ? Math.max(0, Math.trunc(Number(item.width))) : 0,
      height: Number.isFinite(Number(item?.height)) ? Math.max(0, Math.trunc(Number(item.height))) : 0,
      mime: String(item?.mime || ''),
      size: Number.isFinite(Number(item?.size)) ? Math.max(0, Math.trunc(Number(item.size))) : 0,
      captured_at: String(item?.captured_at || ''),
      camera,
      lens,
      tags,
      license: String(item?.license || ''),
      url: resolveVariantUrl(item, 'original'),
      url_viewer: resolveViewerUrl(item),
    };
    if (includeOwnerFields) {
      base.rating = item?.owned ? Math.max(0, Math.min(5, Math.trunc(Number(item?.rating || 0)))) : '';
      base.cull_flag = item?.owned ? String(item?.cull_flag || 'none') : '';
    }
    return base;
  });
  const headers = includeOwnerFields ? [...META_CSV_BASE_HEADER, 'rating', 'cull_flag'] : [...META_CSV_BASE_HEADER];
  return { headers, rows };
}

export function formatBulkLinks(items, format = 'url', variant = 'original') {
  if (format === 'metadata_json') {
    return JSON.stringify(buildMetadataRows(items).rows, null, 2);
  }
  if (format === 'metadata_csv') {
    const { headers, rows } = buildMetadataRows(items);
    return [
      headers.join(','),
      ...rows.map((row) => headers.map((key) => csvCell(row[key], { neutralizeFormula: true })).join(',')),
    ].join('\r\n');
  }
  const rows = buildRows(items, variant);
  switch (format) {
    case 'markdown':
      return rows.map((row) => `![${escapeMarkdownTitle(row.title)}](${row.url})`).join('\n');
    case 'html':
      return rows.map((row) => `<img src="${escapeHtmlAttr(row.url)}" alt="${escapeHtmlAttr(row.title)}" loading="lazy">`).join('\n');
    case 'bbcode':
      return rows.map((row) => `[img]${row.url}[/img]`).join('\n');
    case 'json':
      return JSON.stringify(rows, null, 2);
    case 'csv':
      return [
        CSV_HEADER,
        ...rows.map((row) => [
          csvCell(row.id, { neutralizeFormula: true }),
          csvCell(row.title, { neutralizeFormula: true }),
          csvCell(row.url, { neutralizeFormula: true }),
          csvCell(row.viewer_url, { neutralizeFormula: true }),
          csvCell(row.width),
          csvCell(row.height),
          csvCell(row.size),
        ].join(',')),
      ].join('\r\n');
    case 'url':
    default:
      return rows.map((row) => row.url).join('\n');
  }
}

function downloadMetaForFormat(format) {
  if (format === 'metadata_json') {
    return { filename: 'pagenest-metadata.json', mime: 'application/json;charset=utf-8' };
  }
  if (format === 'metadata_csv') {
    return { filename: 'pagenest-metadata.csv', mime: 'text/csv;charset=utf-8' };
  }
  if (format === 'json') {
    return { filename: 'pagenest-links.json', mime: 'application/json;charset=utf-8' };
  }
  if (format === 'csv') {
    return { filename: 'pagenest-links.csv', mime: 'text/csv;charset=utf-8' };
  }
  return { filename: 'pagenest-links.txt', mime: 'text/plain;charset=utf-8' };
}

export function openBulkLinksDialog(ctx, { items = [] } = {}) {
  const t = typeof ctx?.t === 'function' ? ctx.t : (s) => s;
  const el = typeof ctx?.el === 'function' ? ctx.el : (tag, cls = '', text) => {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = String(text);
    return node;
  };
  const notify = typeof ctx?.notify === 'function' ? ctx.notify : () => {};
  const copyText = typeof ctx?.copyText === 'function' ? ctx.copyText : async () => false;

  const list = Array.isArray(items) ? items.filter((item) => item && typeof item === 'object') : [];
  if (!list.length) {
    notify(t('没有可导出的图片'), 'error');
    return null;
  }

  document.getElementById('bulk-links-dialog')?.remove();

  let activeFormat = 'url';
  let activeVariant = 'original';
  const opener = document.activeElement;

  const dialog = el('dialog', 'modal modal-wide pg-bulk-links-dialog');
  dialog.id = 'bulk-links-dialog';
  dialog.setAttribute('aria-labelledby', 'bulk-links-title');
  dialog.setAttribute('aria-modal', 'true');

  // Header
  const header = el('div', 'modal-header pg-bulk-links-header');
  const titleWrap = el('div', 'pg-bulk-links-title-wrap');
  const titleEl = el('h2', '', t('批量导出链接'));
  titleEl.id = 'bulk-links-title';
  const countBadge = el('span', 'badge pg-bulk-links-count pg-tabular', `${list.length} ${t('项')}`);
  titleWrap.append(titleEl, countBadge);

  const closeBtn = el('button', 'close-button', '×');
  closeBtn.type = 'button';
  closeBtn.setAttribute('aria-label', t('关闭'));
  header.append(titleWrap, closeBtn);

  // Body
  const body = el('div', 'modal-body pg-bulk-links-body');
  const controls = el('div', 'pg-bulk-links-controls');

  const formatGroup = el('div', 'view-switch pg-bulk-links-formats');
  formatGroup.setAttribute('role', 'group');
  formatGroup.setAttribute('aria-label', t('导出格式'));

  const formatButtons = new Map();
  for (const fmt of EXPORT_FORMATS) {
    const btn = el('button', `button ghost small pg-bulk-links-format-btn${fmt.id === activeFormat ? ' active' : ''}`, t(fmt.label));
    btn.type = 'button';
    btn.dataset.exportFormat = fmt.id;
    btn.setAttribute('aria-pressed', String(fmt.id === activeFormat));
    btn.addEventListener('click', () => {
      activeFormat = fmt.id;
      syncPreview();
    });
    formatGroup.append(btn);
    formatButtons.set(fmt.id, btn);
  }

  const variantWrap = el('label', 'pg-bulk-links-variant-wrap');
  variantWrap.htmlFor = 'bulk-links-variant';
  variantWrap.append(el('span', 'muted', t('链接变体')));
  const variantSelect = el('select', 'pg-bulk-links-variant');
  variantSelect.id = 'bulk-links-variant';
  variantSelect.setAttribute('aria-label', t('链接变体'));
  for (const opt of VARIANT_OPTIONS) {
    const option = el('option', '', t(opt.label));
    option.value = opt.id;
    variantSelect.append(option);
  }
  variantSelect.value = activeVariant;
  variantSelect.addEventListener('change', () => {
    activeVariant = variantSelect.value;
    syncPreview();
  });
  variantWrap.append(variantSelect);

  controls.append(formatGroup, variantWrap);

  const preview = el('textarea', 'pg-bulk-links-preview');
  preview.id = 'bulk-links-preview';
  preview.readOnly = true;
  preview.spellcheck = false;
  preview.rows = 12;
  preview.setAttribute('aria-label', t('导出预览'));

  body.append(controls, preview);

  // Footer
  const footer = el('div', 'modal-footer pg-bulk-links-footer');
  const copyBtn = el('button', 'button primary', t('一键复制全部'));
  copyBtn.type = 'button';
  copyBtn.id = 'bulk-links-copy';
  copyBtn.addEventListener('click', () => {
    copyText(preview.value, { button: copyBtn });
  });

  const downloadBtn = el('button', 'button secondary', t('下载导出文件'));
  downloadBtn.type = 'button';
  downloadBtn.id = 'bulk-links-download';
  downloadBtn.addEventListener('click', () => {
    const content = formatBulkLinks(list, activeFormat, activeVariant);
    const { filename, mime } = downloadMetaForFormat(activeFormat);
    const blob = new Blob([content], { type: mime });
    const objectUrl = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = objectUrl;
    anchor.download = filename;
    anchor.hidden = true;
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
    notify(`${t('已开始下载导出文件')} (${filename})`);
  });

  const cancelBtn = el('button', 'button ghost', t('关闭'));
  cancelBtn.type = 'button';
  cancelBtn.addEventListener('click', () => dialog.close());

  footer.append(copyBtn, downloadBtn, cancelBtn);
  dialog.append(header, body, footer);
  document.body.append(dialog);

  const syncPreview = () => {
    for (const [id, btn] of formatButtons.entries()) {
      const selected = id === activeFormat;
      btn.classList.toggle('active', selected);
      btn.setAttribute('aria-pressed', String(selected));
    }
    const isMeta = activeFormat === 'metadata_csv' || activeFormat === 'metadata_json';
    variantWrap.hidden = isMeta;
    variantSelect.disabled = isMeta;
    preview.value = formatBulkLinks(list, activeFormat, activeVariant);
  };

  closeBtn.addEventListener('click', () => dialog.close());
  dialog.addEventListener('click', (event) => {
    if (event.target === dialog) dialog.close();
  });
  dialog.addEventListener('close', () => {
    dialog.remove();
    if (opener && opener.isConnected && typeof opener.focus === 'function') {
      opener.focus({ preventScroll: true });
    }
  }, { once: true });

  syncPreview();
  dialog.showModal();
  formatButtons.get(activeFormat)?.focus({ preventScroll: true });
  return dialog;
}

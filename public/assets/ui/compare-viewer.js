// Dual-image Curtain Split & Side-by-Side Comparison Viewer (<dialog id="compare-dialog">).
// Zero external dependencies; accessible range slider synced with pointer drag.
import { openConfirmModal } from './settings-shell.js';

function previewUrl(item) {
  if (!item || typeof item !== 'object') return '';
  if (typeof item.medium_url === 'string' && item.medium_url) return item.medium_url;
  if (typeof item.url === 'string' && item.url) return item.url;
  if (typeof item.id === 'string' && /^[a-f0-9]{20}$/.test(item.id)) {
    return `/media/${encodeURIComponent(item.id)}/medium`;
  }
  return item.thumb_url || '';
}

function itemLabel(item) {
  return item?.title || item?.filename || item?.id || '';
}

function formatByteDelta(leftBytes, rightBytes, bytesFn) {
  const a = Number(leftBytes) || 0;
  const b = Number(rightBytes) || 0;
  const diff = b - a;
  if (diff === 0) return '0 B (0%)';
  const sign = diff > 0 ? '+' : '−';
  const pct = a > 0 ? ` (${sign}${Math.abs((diff / a) * 100).toFixed(1)}%)` : '';
  return `${sign}${bytesFn(Math.abs(diff))}${pct}`;
}

function formatExifSummary(item) {
  const exif = item?.exif && typeof item.exif === 'object' ? item.exif : null;
  if (!exif) return '—';
  const parts = [];
  const camera = [exif.make, exif.model].filter(Boolean).join(' ').trim();
  if (camera) parts.push(camera);
  if (exif.lens) parts.push(exif.lens);
  if (exif.focal_length) parts.push(exif.focal_length);
  if (exif.aperture) parts.push(exif.aperture);
  if (exif.exposure) parts.push(exif.exposure);
  if (exif.iso) parts.push(`ISO ${exif.iso}`);
  return parts.length ? parts.join(' · ') : '—';
}

function formatFormat(item) {
  if (item?.extension) return String(item.extension).toUpperCase();
  if (typeof item?.mime === 'string' && item.mime.includes('/')) {
    return item.mime.split('/')[1].toUpperCase();
  }
  return '—';
}

export function openCompareViewer(ctx, {
  left,
  right,
  allowTrash = false,
  onChanged = null,
} = {}) {
  if (!left || !right) return null;
  const t = typeof ctx?.t === 'function' ? ctx.t : (s) => s;
  const el = typeof ctx?.el === 'function' ? ctx.el : (tag, cls = '', text) => {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = String(text);
    return node;
  };
  const bytes = typeof ctx?.bytes === 'function' ? ctx.bytes : (n) => `${n} B`;
  const api = ctx?.api;
  const notify = typeof ctx?.notify === 'function' ? ctx.notify : () => {};
  const state = ctx?.state || {};

  document.getElementById('compare-dialog')?.remove();

  let leftData = { ...left };
  let rightData = { ...right };
  let mode = 'curtain';
  let splitPct = 50;
  let dragging = false;
  let closed = false;
  const opener = document.activeElement;

  const dialog = el('dialog', 'modal modal-wide pg-compare-dialog');
  dialog.id = 'compare-dialog';
  dialog.setAttribute('aria-labelledby', 'compare-dialog-title');

  // Header
  const header = el('div', 'modal-header pg-compare-header');
  const titleEl = el('h2', '', t('双图对比'));
  titleEl.id = 'compare-dialog-title';

  const modeSwitch = el('div', 'view-switch pg-compare-mode-switch');
  modeSwitch.setAttribute('role', 'group');
  modeSwitch.setAttribute('aria-label', t('对比模式'));

  const curtainBtn = el('button', 'button ghost small active pg-compare-mode-btn', t('拉帘对比'));
  curtainBtn.type = 'button';
  curtainBtn.id = 'compare-mode-curtain';
  curtainBtn.dataset.mode = 'curtain';
  curtainBtn.setAttribute('aria-pressed', 'true');

  const sideBtn = el('button', 'button ghost small pg-compare-mode-btn', t('并排对比'));
  sideBtn.type = 'button';
  sideBtn.id = 'compare-mode-side';
  sideBtn.dataset.mode = 'side';
  sideBtn.setAttribute('aria-pressed', 'false');

  modeSwitch.append(curtainBtn, sideBtn);

  const closeBtn = el('button', 'close-button', '×');
  closeBtn.type = 'button';
  closeBtn.setAttribute('aria-label', t('关闭'));

  const headRight = el('div', 'pg-compare-header-right');
  headRight.append(modeSwitch, closeBtn);
  header.append(titleEl, headRight);

  const body = el('div', 'modal-body pg-compare-body');

  // Mode 1: Curtain split canvas
  const curtainPane = el('div', 'pg-compare-curtain-pane');
  const stage = el('div', 'pg-compare-stage');
  stage.id = 'compare-curtain-stage';
  stage.style.setProperty('--split', `${splitPct}%`);

  const leftImg = document.createElement('img');
  leftImg.className = 'pg-compare-img is-left';
  leftImg.src = previewUrl(leftData);
  leftImg.alt = itemLabel(leftData);
  leftImg.draggable = false;

  const rightImg = document.createElement('img');
  rightImg.className = 'pg-compare-img is-right';
  rightImg.src = previewUrl(rightData);
  rightImg.alt = itemLabel(rightData);
  rightImg.draggable = false;

  const divider = el('div', 'pg-compare-divider');
  divider.setAttribute('aria-hidden', 'true');
  const knob = el('span', 'pg-compare-knob', '↔');
  divider.append(knob);

  const badgeLeft = el('span', 'pg-compare-corner is-left', `A · ${itemLabel(leftData)}`);
  const badgeRight = el('span', 'pg-compare-corner is-right', `B · ${itemLabel(rightData)}`);

  stage.append(leftImg, rightImg, divider, badgeLeft, badgeRight);

  const sliderRow = el('div', 'pg-compare-slider-row');
  const sliderLabelLeft = el('span', 'muted pg-compare-slider-label', `A: ${bytes(leftData.size || 0)}`);
  const rangeInput = document.createElement('input');
  rangeInput.type = 'range';
  rangeInput.id = 'compare-split-range';
  rangeInput.className = 'pg-compare-range';
  rangeInput.min = '0';
  rangeInput.max = '100';
  rangeInput.step = '1';
  rangeInput.value = String(splitPct);
  rangeInput.setAttribute('aria-label', t('拉帘分割位置'));
  const sliderLabelRight = el('span', 'muted pg-compare-slider-label', `B: ${bytes(rightData.size || 0)}`);
  sliderRow.append(sliderLabelLeft, rangeInput, sliderLabelRight);

  curtainPane.append(stage, sliderRow);

  // Mode 2: Side-by-side + metadata diff table
  const sidePane = el('div', 'pg-compare-side-pane');
  sidePane.hidden = true;

  const sideGrid = el('div', 'pg-compare-side-grid');
  const sideCards = {};
  const canTrashBoth = () => Boolean(
    allowTrash
    && state.user?.id
    && (leftData.owned || leftData.user_id === state.user.id || (allowTrash && !leftData.user_id))
    && (rightData.owned || rightData.user_id === state.user.id || (allowTrash && !rightData.user_id))
  );

  const buildSideCard = (sideKey, tagText, item) => {
    const card = el('article', 'pg-compare-side-card');
    const frame = el('div', 'pg-compare-side-frame');
    const img = document.createElement('img');
    img.src = previewUrl(item);
    img.alt = itemLabel(item);
    img.loading = 'eager';
    frame.append(img);

    const meta = el('div', 'pg-compare-side-meta');
    const name = el('strong', 'pg-compare-side-title', `${tagText} · ${itemLabel(item)}`);
    const sub = el('span', 'muted pg-tabular', `${item.width || 0}×${item.height || 0} · ${bytes(item.size || 0)}`);
    meta.append(name, sub);

    const trashBtn = el('button', 'button danger small pg-compare-trash-btn', t('移入回收站'));
    trashBtn.type = 'button';
    trashBtn.dataset.side = sideKey;
    trashBtn.hidden = !canTrashBoth();
    trashBtn.addEventListener('click', async () => {
      const target = sideKey === 'left' ? leftData : rightData;
      await openConfirmModal(ctx, {
        title: t('确认移入回收站'),
        message: `${t('确定将')} “${itemLabel(target)}” ${t('移入回收站吗？')}`,
        confirmLabel: t('移入回收站'),
        danger: true,
        onConfirm: async () => {
          await api(`/api/images/${encodeURIComponent(target.id)}`, { method: 'DELETE', body: {} });
          notify(t('已移入回收站'));
          dialog.close();
          if (typeof onChanged === 'function') await onChanged();
        },
      });
    });

    card.append(frame, meta, trashBtn);
    sideCards[sideKey] = { card, img, name, sub, trashBtn };
    return card;
  };

  sideGrid.append(
    buildSideCard('left', 'A', leftData),
    buildSideCard('right', 'B', rightData)
  );

  const tableWrap = el('div', 'management-table-wrap pg-compare-table-wrap');
  const table = el('table', 'management-table pg-compare-table');
  const thead = el('thead');
  const headRow = el('tr');
  for (const label of [t('对比项'), `A · ${itemLabel(leftData)}`, `B · ${itemLabel(rightData)}`, t('差异')]) {
    headRow.append(el('th', '', label));
  }
  thead.append(headRow);
  const tbody = el('tbody');
  table.append(thead, tbody);
  tableWrap.append(table);

  sidePane.append(sideGrid, tableWrap);
  body.append(curtainPane, sidePane);
  dialog.append(header, body);
  document.body.append(dialog);

  const renderTable = () => {
    const rows = [
      [
        t('分辨率'),
        `${leftData.width || 0} × ${leftData.height || 0}`,
        `${rightData.width || 0} × ${rightData.height || 0}`,
        (() => {
          const pxA = (Number(leftData.width) || 0) * (Number(leftData.height) || 0);
          const pxB = (Number(rightData.width) || 0) * (Number(rightData.height) || 0);
          if (pxA === pxB) return t('相同');
          const diff = pxB - pxA;
          const pct = pxA > 0 ? ` (${diff > 0 ? '+' : '−'}${Math.abs((diff / pxA) * 100).toFixed(1)}%)` : '';
          return `${diff > 0 ? '+' : '−'}${Math.abs(diff).toLocaleString()} px${pct}`;
        })(),
      ],
      [
        t('文件大小'),
        bytes(leftData.size || 0),
        bytes(rightData.size || 0),
        formatByteDelta(leftData.size, rightData.size, bytes),
      ],
      [
        t('格式'),
        formatFormat(leftData),
        formatFormat(rightData),
        formatFormat(leftData) === formatFormat(rightData) ? t('相同') : t('不同'),
      ],
      [
        t('相机 EXIF'),
        formatExifSummary(leftData),
        formatExifSummary(rightData),
        formatExifSummary(leftData) === formatExifSummary(rightData) ? t('相同') : t('不同'),
      ],
    ];
    const frag = document.createDocumentFragment();
    for (const [label, valA, valB, diff] of rows) {
      const tr = document.createElement('tr');
      tr.append(
        el('th', '', label),
        el('td', 'pg-tabular', valA),
        el('td', 'pg-tabular', valB),
        el('td', 'pg-tabular muted', diff)
      );
      frag.append(tr);
    }
    tbody.replaceChildren(frag);
    const trashAllowed = canTrashBoth();
    sideCards.left.trashBtn.hidden = !trashAllowed;
    sideCards.right.trashBtn.hidden = !trashAllowed;
  };

  const applySplit = (nextPct) => {
    splitPct = Math.max(0, Math.min(100, Math.round(nextPct)));
    stage.style.setProperty('--split', `${splitPct}%`);
    rangeInput.value = String(splitPct);
  };

  const setMode = (nextMode) => {
    mode = nextMode === 'side' ? 'side' : 'curtain';
    curtainPane.hidden = mode !== 'curtain';
    sidePane.hidden = mode !== 'side';
    curtainBtn.classList.toggle('active', mode === 'curtain');
    curtainBtn.setAttribute('aria-pressed', String(mode === 'curtain'));
    sideBtn.classList.toggle('active', mode === 'side');
    sideBtn.setAttribute('aria-pressed', String(mode === 'side'));
    if (mode === 'side') renderTable();
  };

  const updateSplitFromPointer = (clientX) => {
    const rect = stage.getBoundingClientRect();
    if (!rect.width) return;
    const pct = ((clientX - rect.left) / rect.width) * 100;
    applySplit(pct);
  };

  const onPointerDown = (event) => {
    if (event.button !== 0 && event.pointerType === 'mouse') return;
    dragging = true;
    stage.classList.add('is-dragging');
    try { stage.setPointerCapture(event.pointerId); } catch {}
    updateSplitFromPointer(event.clientX);
  };
  const onPointerMove = (event) => {
    if (!dragging) return;
    updateSplitFromPointer(event.clientX);
  };
  const endDrag = (event) => {
    if (!dragging) return;
    dragging = false;
    stage.classList.remove('is-dragging');
    try { stage.releasePointerCapture(event.pointerId); } catch {}
  };

  stage.addEventListener('pointerdown', onPointerDown);
  stage.addEventListener('pointermove', onPointerMove);
  stage.addEventListener('pointerup', endDrag);
  stage.addEventListener('pointercancel', endDrag);

  rangeInput.addEventListener('input', () => applySplit(Number(rangeInput.value)));
  curtainBtn.addEventListener('click', () => setMode('curtain'));
  sideBtn.addEventListener('click', () => setMode('side'));
  closeBtn.addEventListener('click', () => dialog.close());
  dialog.addEventListener('click', (event) => {
    if (event.target === dialog) dialog.close();
  });

  const cleanup = () => {
    closed = true;
    stage.removeEventListener('pointerdown', onPointerDown);
    stage.removeEventListener('pointermove', onPointerMove);
    stage.removeEventListener('pointerup', endDrag);
    stage.removeEventListener('pointercancel', endDrag);
    dialog.remove();
    if (opener && opener.isConnected && typeof opener.focus === 'function') {
      opener.focus({ preventScroll: true });
    }
  };
  dialog.addEventListener('close', cleanup, { once: true });

  renderTable();
  dialog.showModal();

  // Enrich EXIF/metadata silently if items came from compact listings (e.g., near-duplicates).
  if (typeof api === 'function') {
    const enrich = async (sideKey, current) => {
      if (!current?.id || !/^[a-f0-9]{20}$/.test(current.id)) return;
      if (current.exif && current.medium_url) return;
      try {
        const res = await api(`/api/images/${encodeURIComponent(current.id)}`);
        if (closed || !res?.image) return;
        if (sideKey === 'left') {
          leftData = { ...leftData, ...res.image };
          leftImg.src = previewUrl(leftData);
          sideCards.left.img.src = previewUrl(leftData);
          sideCards.left.sub.textContent = `${leftData.width || 0}×${leftData.height || 0} · ${bytes(leftData.size || 0)}`;
          sliderLabelLeft.textContent = `A: ${bytes(leftData.size || 0)}`;
        } else {
          rightData = { ...rightData, ...res.image };
          rightImg.src = previewUrl(rightData);
          sideCards.right.img.src = previewUrl(rightData);
          sideCards.right.sub.textContent = `${rightData.width || 0}×${rightData.height || 0} · ${bytes(rightData.size || 0)}`;
          sliderLabelRight.textContent = `B: ${bytes(rightData.size || 0)}`;
        }
        renderTable();
      } catch {
        // Keep compact metadata already rendered.
      }
    };
    void enrich('left', leftData);
    void enrich('right', rightData);
  }

  return dialog;
}

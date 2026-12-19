// Zero-dependency native HTML5 Canvas image editor: crop, rotate/flip, mosaic brush, redaction box, arrow, highlight rect, multi-step undo/redo.

const EDITABLE_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/bmp', 'image/avif']);
const EDITABLE_EXTS = new Set(['jpg', 'jpeg', 'png', 'webp', 'bmp', 'avif']);
const SKIP_EXTS = new Set(['gif', 'svg', 'heic', 'heif', 'mp4', 'mov', 'webm', 'm4v', 'mkv', 'avi']);
const MAX_WORK_EDGE = 2560;
const MAX_HISTORY_STEPS = 15;
const MAX_HISTORY_PIXELS = 64_000_000;

const ASPECT_PRESETS = [
  { id: 'free', labelKey: '自由', ratio: null },
  { id: '1:1', label: '1:1', ratio: 1 },
  { id: '4:3', label: '4:3', ratio: 4 / 3 },
  { id: '16:9', label: '16:9', ratio: 16 / 9 },
  { id: '3:2', label: '3:2', ratio: 3 / 2 },
  { id: '9:16', label: '9:16', ratio: 9 / 16 },
];

const ANNOTATION_COLORS = [
  { hex: '#E5484D', label: 'Red' },
  { hex: '#F59E0B', label: 'Amber' },
  { hex: '#2E8B57', label: 'Green' },
  { hex: '#141816', label: 'Dark' },
  { hex: '#FFFFFF', label: 'White' },
];

function extOf(name) {
  const str = String(name || '');
  const idx = str.lastIndexOf('.');
  return idx > 0 ? str.slice(idx + 1).toLowerCase() : '';
}

function stemOf(name) {
  const str = String(name || 'image').trim() || 'image';
  const idx = str.lastIndexOf('.');
  return idx > 0 ? str.slice(0, idx) : str;
}

function extForMime(mime) {
  if (mime === 'image/jpeg') return 'jpg';
  if (mime === 'image/webp') return 'webp';
  return 'png';
}

export function isEditableRasterFile(file) {
  if (!(file instanceof File)) return false;
  const mime = String(file.type || '').toLowerCase();
  const ext = extOf(file.name);
  if (mime === 'image/gif' || mime === 'image/svg+xml' || mime.startsWith('video/')) return false;
  if (mime.includes('heic') || mime.includes('heif')) return false;
  if (SKIP_EXTS.has(ext)) return false;
  if (EDITABLE_MIMES.has(mime)) return true;
  if ((!mime || mime === 'application/octet-stream') && EDITABLE_EXTS.has(ext)) return true;
  return false;
}

export function isEditableRasterImage(image) {
  if (!image || typeof image !== 'object') return false;
  const mime = String(image.mime || '').toLowerCase();
  if (mime.startsWith('video/') || mime === 'image/gif' || mime === 'image/svg+xml') return false;
  return EDITABLE_MIMES.has(mime);
}

function editorIcon(name) {
  const paths = {
    crop: ['M6 2v14a2 2 0 0 0 2 2h14', 'M18 22V8a2 2 0 0 0-2-2H2'],
    mosaic: ['M3 3h7v7H3z', 'M14 3h7v7h-7z', 'M3 14h7v7H3z', 'M14 14h7v7h-7z'],
    redact: ['M3 5h18v14H3z'],
    arrow: ['M5 19 19 5', 'M11 5h8v8'],
    rect: ['M4 5h16v14H4z'],
    rotateLeft: ['M3 12a9 9 0 1 0 3-6.7L3 8', 'M3 3v5h5'],
    rotateRight: ['M21 12a9 9 0 1 1-3-6.7L21 8', 'M21 3v5h-5'],
    flipH: ['M12 3v18', 'M7 7 3 12l4 5z', 'M17 7l4 5-4 5z'],
    flipV: ['M3 12h18', 'M7 7l5-4 5 4z', 'M7 17l5 4 5-4z'],
    undo: ['M9 14 4 9l5-5', 'M4 9h10a5 5 0 0 1 0 10h-2'],
    redo: ['m15 14 5-5-5-5', 'M20 9H10a5 5 0 0 0 0 10h2'],
    reset: ['M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8', 'M3 3v5h5'],
    close: ['M18 6 6 18', 'm6 6 12 12'],
  };
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  for (const [k, v] of Object.entries({
    viewBox: '0 0 24 24',
    width: '16',
    height: '16',
    fill: name === 'redact' ? 'currentColor' : 'none',
    stroke: 'currentColor',
    'stroke-width': '1.8',
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
    'aria-hidden': 'true',
  })) {
    svg.setAttribute(k, v);
  }
  for (const d of paths[name] || paths.rect) {
    const p = document.createElementNS(svg.namespaceURI, 'path');
    p.setAttribute('d', d);
    svg.append(p);
  }
  return svg;
}

function makeEditorEl(tag, className = '', text = '') {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function releaseCanvas(c) {
  if (!c) return;
  c.width = 0;
  c.height = 0;
}

function cloneCanvas(source) {
  const copy = document.createElement('canvas');
  copy.width = source.width;
  copy.height = source.height;
  const ctx = copy.getContext('2d');
  if (ctx) ctx.drawImage(source, 0, 0);
  return copy;
}

async function fetchSourceBlob(source, fallbackUrl) {
  if (source instanceof Blob) return source;
  const urls = [source, fallbackUrl].filter((u) => typeof u === 'string' && u.length > 0);
  let lastErr = null;
  for (const url of urls) {
    try {
      const res = await fetch(url, { credentials: 'same-origin' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const blob = await res.blob();
      if (blob.size > 0) return blob;
    } catch (error) {
      lastErr = error;
    }
  }
  throw lastErr || new Error('Unable to load image');
}

async function decodeBlobToCanvas(blob) {
  const objectUrl = URL.createObjectURL(blob);
  try {
    let source = null;
    let width = 0;
    let height = 0;
    let release = () => {};
    if (typeof createImageBitmap === 'function') {
      try {
        const bitmap = await createImageBitmap(blob);
        source = bitmap;
        width = bitmap.width;
        height = bitmap.height;
        release = () => bitmap.close?.();
      } catch {
        source = null;
      }
    }
    if (!source) {
      const img = await new Promise((resolve, reject) => {
        const node = new Image();
        node.decoding = 'async';
        node.onload = () => resolve(node);
        node.onerror = () => reject(new Error('Decode failed'));
        node.src = objectUrl;
      });
      source = img;
      width = img.naturalWidth || img.width;
      height = img.naturalHeight || img.height;
    }
    try {
      const scale = Math.min(1, MAX_WORK_EDGE / Math.max(1, width, height));
      const targetW = Math.max(1, Math.round(width * scale));
      const targetH = Math.max(1, Math.round(height * scale));
      const out = document.createElement('canvas');
      out.width = targetW;
      out.height = targetH;
      const ctx = out.getContext('2d');
      if (!ctx) throw new Error('Canvas 2D unavailable');
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(source, 0, 0, targetW, targetH);
      return out;
    } finally {
      release();
    }
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

function encodeCanvas(canvas, preferredMime) {
  const wanted = preferredMime === 'image/jpeg' || preferredMime === 'image/webp' ? preferredMime : 'image/png';
  const quality = wanted === 'image/png' ? undefined : 0.92;
  const toBlob = (mime, q) => new Promise((resolve) => {
    canvas.toBlob((blob) => resolve(blob), mime, q);
  });
  return toBlob(wanted, quality).then(async (blob) => {
    if (blob && blob.size > 0 && (blob.type === wanted || wanted === 'image/png')) {
      return { blob, mime: blob.type || wanted };
    }
    const fallback = await toBlob('image/png');
    if (!fallback || fallback.size === 0) throw new Error('Export failed');
    return { blob: fallback, mime: 'image/png' };
  });
}

function computeCenteredCrop(cw, ch, ratio) {
  if (!ratio || !Number.isFinite(ratio) || ratio <= 0) {
    return { x: 0, y: 0, w: cw, h: ch };
  }
  const currentRatio = cw / Math.max(1, ch);
  let w = cw;
  let h = ch;
  if (currentRatio > ratio) {
    h = ch;
    w = Math.max(1, Math.round(h * ratio));
  } else {
    w = cw;
    h = Math.max(1, Math.round(w / ratio));
  }
  const x = Math.round((cw - w) / 2);
  const y = Math.round((ch - h) / 2);
  return { x, y, w, h };
}

function isFullCrop(crop, cw, ch) {
  if (!crop) return true;
  return crop.x <= 1 && crop.y <= 1 && crop.w >= cw - 2 && crop.h >= ch - 2;
}

function clampCrop(crop, cw, ch) {
  const minSide = Math.max(16, Math.min(cw, ch, Math.round(Math.min(cw, ch) * 0.05)));
  let w = Math.max(minSide, Math.min(cw, Math.round(crop.w)));
  let h = Math.max(minSide, Math.min(ch, Math.round(crop.h)));
  let x = Math.max(0, Math.min(cw - w, Math.round(crop.x)));
  let y = Math.max(0, Math.min(ch - h, Math.round(crop.y)));
  return { x, y, w, h };
}

export function openImageEditor({
  source,
  fallbackUrl = '',
  filename = 'image.png',
  mime = '',
  mode = 'replace',
  title = '',
  confirmLabel = '',
  t = (s) => s,
  el = makeEditorEl,
} = {}) {
  return new Promise((resolve) => {
    document.getElementById('image-editor-dialog')?.remove();

    const dialog = el('dialog', 'image-editor-dialog');
    dialog.id = 'image-editor-dialog';
    dialog.setAttribute('aria-labelledby', 'image-editor-title');
    dialog.setAttribute('aria-modal', 'true');

    let settled = false;
    let loading = true;
    let saving = false;
    let activeTool = 'crop';
    let activeAspect = 'free';
    let activeColor = ANNOTATION_COLORS[0].hex;
    let brushSize = 28;
    let originalCanvas = null;
    let cropRect = null;
    let undoStack = [];
    let redoStack = [];
    let dragState = null;

    const header = el('div', 'image-editor-header');
    const titleWrap = el('div', 'image-editor-title-wrap');
    const titleEl = el('h2', '', title || (mode === 'copy' ? t('编辑副本') : t('编辑 / 打码')));
    titleEl.id = 'image-editor-title';
    const dimsEl = el('span', 'image-editor-dims tabular-nums', '');
    titleWrap.append(titleEl, dimsEl);

    const headerActions = el('div', 'image-editor-header-actions');
    const undoBtn = el('button', 'button ghost small', '');
    undoBtn.id = 'image-editor-undo';
    undoBtn.type = 'button';
    undoBtn.disabled = true;
    undoBtn.title = `${t('撤销')} (Ctrl/Cmd+Z)`;
    undoBtn.setAttribute('aria-label', t('撤销'));
    undoBtn.append(editorIcon('undo'), el('span', 'ie-btn-label', t('撤销')));

    const redoBtn = el('button', 'button ghost small', '');
    redoBtn.id = 'image-editor-redo';
    redoBtn.type = 'button';
    redoBtn.disabled = true;
    redoBtn.title = `${t('重做')} (Ctrl/Cmd+Shift+Z)`;
    redoBtn.setAttribute('aria-label', t('重做'));
    redoBtn.append(editorIcon('redo'), el('span', 'ie-btn-label', t('重做')));

    const resetBtn = el('button', 'button ghost small', '');
    resetBtn.id = 'image-editor-reset';
    resetBtn.type = 'button';
    resetBtn.disabled = true;
    resetBtn.title = t('重置原图');
    resetBtn.setAttribute('aria-label', t('重置原图'));
    resetBtn.append(editorIcon('reset'), el('span', 'ie-btn-label', t('重置原图')));

    const closeBtn = el('button', 'close-button', '');
    closeBtn.id = 'image-editor-close';
    closeBtn.type = 'button';
    closeBtn.setAttribute('aria-label', t('关闭'));
    closeBtn.append(editorIcon('close'));

    headerActions.append(undoBtn, redoBtn, resetBtn, closeBtn);
    header.append(titleWrap, headerActions);

    // Primary tool rail
    const toolbar = el('div', 'image-editor-toolbar');
    toolbar.setAttribute('role', 'toolbar');
    toolbar.setAttribute('aria-label', t('编辑 / 打码'));
    const toolButtons = new Map();
    const tools = [
      { id: 'crop', label: t('裁剪'), icon: 'crop' },
      { id: 'mosaic', label: t('马赛克'), icon: 'mosaic' },
      { id: 'redact', label: t('遮挡框'), icon: 'redact' },
      { id: 'arrow', label: t('箭头'), icon: 'arrow' },
      { id: 'rect', label: t('高亮框'), icon: 'rect' },
    ];
    for (const def of tools) {
      const btn = el('button', 'image-editor-tool-btn');
      btn.type = 'button';
      btn.dataset.tool = def.id;
      btn.setAttribute('aria-pressed', String(def.id === activeTool));
      btn.append(editorIcon(def.icon), el('span', '', def.label));
      btn.addEventListener('click', () => setTool(def.id));
      toolButtons.set(def.id, btn);
      toolbar.append(btn);
    }

    // Sub-options strip (changes by active tool)
    const subbar = el('div', 'image-editor-subbar');

    const cropOptions = el('div', 'image-editor-options-group');
    const aspectLabel = el('span', 'ie-opt-label', t('比例'));
    cropOptions.append(aspectLabel);
    const aspectButtons = new Map();
    for (const preset of ASPECT_PRESETS) {
      const btn = el('button', 'button secondary small image-editor-aspect-btn', preset.labelKey ? t(preset.labelKey) : preset.label);
      btn.type = 'button';
      btn.dataset.aspect = preset.id;
      btn.setAttribute('aria-pressed', String(preset.id === activeAspect));
      btn.addEventListener('click', () => selectAspect(preset.id));
      aspectButtons.set(preset.id, btn);
      cropOptions.append(btn);
    }
    const applyCropBtn = el('button', 'button primary small image-editor-apply-crop', t('应用裁剪'));
    applyCropBtn.id = 'image-editor-apply-crop';
    applyCropBtn.type = 'button';
    applyCropBtn.disabled = true;
    applyCropBtn.addEventListener('click', () => {
      if (loading || saving || !cropRect) return;
      if (!isFullCrop(cropRect, canvas.width, canvas.height)) {
        commitCrop();
      }
    });
    cropOptions.append(applyCropBtn);

    const transformOptions = el('div', 'image-editor-options-group');
    const rotateLeftBtn = el('button', 'button secondary small image-editor-transform-btn');
    rotateLeftBtn.id = 'image-editor-rotate-left';
    rotateLeftBtn.type = 'button';
    rotateLeftBtn.title = t('向左旋转 90°');
    rotateLeftBtn.setAttribute('aria-label', t('向左旋转 90°'));
    rotateLeftBtn.append(editorIcon('rotateLeft'));
    rotateLeftBtn.addEventListener('click', () => applyTransform('rotateLeft'));

    const rotateRightBtn = el('button', 'button secondary small image-editor-transform-btn');
    rotateRightBtn.id = 'image-editor-rotate-right';
    rotateRightBtn.type = 'button';
    rotateRightBtn.title = t('向右旋转 90°');
    rotateRightBtn.setAttribute('aria-label', t('向右旋转 90°'));
    rotateRightBtn.append(editorIcon('rotateRight'));
    rotateRightBtn.addEventListener('click', () => applyTransform('rotateRight'));

    const flipHBtn = el('button', 'button secondary small image-editor-transform-btn');
    flipHBtn.id = 'image-editor-flip-h';
    flipHBtn.type = 'button';
    flipHBtn.title = t('水平翻转');
    flipHBtn.setAttribute('aria-label', t('水平翻转'));
    flipHBtn.append(editorIcon('flipH'));
    flipHBtn.addEventListener('click', () => applyTransform('flipH'));

    const flipVBtn = el('button', 'button secondary small image-editor-transform-btn');
    flipVBtn.id = 'image-editor-flip-v';
    flipVBtn.type = 'button';
    flipVBtn.title = t('垂直翻转');
    flipVBtn.setAttribute('aria-label', t('垂直翻转'));
    flipVBtn.append(editorIcon('flipV'));
    flipVBtn.addEventListener('click', () => applyTransform('flipV'));

    transformOptions.append(rotateLeftBtn, rotateRightBtn, flipHBtn, flipVBtn);

    const brushOptions = el('div', 'image-editor-options-group');
    brushOptions.hidden = true;
    const brushLabel = el('label', 'ie-opt-label', t('画笔粗细'));
    brushLabel.htmlFor = 'image-editor-brush-size';
    const brushInput = el('input', 'image-editor-brush-range');
    brushInput.id = 'image-editor-brush-size';
    brushInput.type = 'range';
    brushInput.min = '12';
    brushInput.max = '64';
    brushInput.step = '2';
    brushInput.value = String(brushSize);
    const brushValue = el('span', 'ie-brush-value tabular-nums', `${brushSize}px`);
    brushInput.addEventListener('input', () => {
      brushSize = Math.max(12, Math.min(64, Number(brushInput.value) || 28));
      brushValue.textContent = `${brushSize}px`;
    });
    brushOptions.append(brushLabel, brushInput, brushValue);

    const colorOptions = el('div', 'image-editor-options-group');
    colorOptions.hidden = true;
    colorOptions.append(el('span', 'ie-opt-label', t('标注颜色')));
    const colorButtons = new Map();
    for (const sw of ANNOTATION_COLORS) {
      const btn = el('button', 'image-editor-color-btn');
      btn.type = 'button';
      btn.dataset.color = sw.hex;
      btn.style.setProperty('--ie-swatch', sw.hex);
      btn.setAttribute('aria-label', `${t('标注颜色')} ${sw.hex}`);
      btn.setAttribute('aria-pressed', String(sw.hex === activeColor));
      btn.classList.toggle('active', sw.hex === activeColor);
      btn.addEventListener('click', () => {
        activeColor = sw.hex;
        for (const [hex, node] of colorButtons) {
          const active = hex === activeColor;
          node.classList.toggle('active', active);
          node.setAttribute('aria-pressed', String(active));
        }
      });
      colorButtons.set(sw.hex, btn);
      colorOptions.append(btn);
    }

    subbar.append(cropOptions, brushOptions, colorOptions, transformOptions);

    // Canvas stage
    const stage = el('div', 'image-editor-stage');
    const canvasWrap = el('div', 'image-editor-canvas-wrap');
    const canvas = el('canvas', 'image-editor-canvas');
    canvas.id = 'image-editor-canvas';
    const ctx = canvas.getContext('2d', { willReadFrequently: true });

    const cropOverlay = el('div', 'image-editor-crop-overlay');
    cropOverlay.id = 'image-editor-crop-overlay';
    const cropBox = el('div', 'image-editor-crop-box');
    cropBox.dataset.cropDrag = 'move';
    for (let i = 0; i < 4; i++) {
      cropBox.append(el('span', 'ie-crop-grid-line'));
    }
    for (const corner of ['nw', 'ne', 'sw', 'se']) {
      const handle = el('button', `ie-crop-handle is-${corner}`);
      handle.type = 'button';
      handle.dataset.handle = corner;
      handle.setAttribute('aria-label', corner.toUpperCase());
      cropBox.append(handle);
    }
    cropOverlay.append(cropBox);

    const statusOverlay = el('div', 'image-editor-status', t('正在加载原图…'));
    statusOverlay.id = 'image-editor-status';
    statusOverlay.setAttribute('role', 'status');

    canvasWrap.append(canvas, cropOverlay);
    stage.append(canvasWrap, statusOverlay);

    // Footer
    const footer = el('div', 'image-editor-footer');
    const hintEl = el('span', 'image-editor-hint muted', t('快捷键：Ctrl/Cmd+Z 撤销，Esc 关闭'));
    const errorEl = el('span', 'image-editor-error', '');
    errorEl.setAttribute('role', 'alert');
    errorEl.hidden = true;
    const footerBtns = el('div', 'image-editor-footer-actions');
    const cancelBtn = el('button', 'button secondary', t('取消'));
    cancelBtn.id = 'image-editor-cancel';
    cancelBtn.type = 'button';
    const saveBtn = el('button', 'button primary', confirmLabel || (mode === 'copy' ? t('保存为新副本') : t('保存修改')));
    saveBtn.id = 'image-editor-save';
    saveBtn.type = 'button';
    saveBtn.disabled = true;
    footerBtns.append(cancelBtn, saveBtn);
    footer.append(hintEl, errorEl, footerBtns);

    dialog.append(header, toolbar, subbar, stage, footer);
    document.body.append(dialog);

    function finish(result) {
      if (settled) return;
      settled = true;
      for (const c of undoStack) releaseCanvas(c);
      for (const c of redoStack) releaseCanvas(c);
      undoStack = [];
      redoStack = [];
      if (dragState?.preview) releaseCanvas(dragState.preview);
      dragState = null;
      releaseCanvas(originalCanvas);
      originalCanvas = null;
      releaseCanvas(canvas);
      if (dialog.open) dialog.close();
      dialog.remove();
      resolve(result);
    }

    function showError(msg) {
      errorEl.textContent = msg;
      errorEl.hidden = !msg;
    }

    function syncDims() {
      if (!canvas.width || !canvas.height) {
        dimsEl.textContent = '';
        return;
      }
      if (cropRect && !isFullCrop(cropRect, canvas.width, canvas.height)) {
        dimsEl.textContent = `${canvas.width} × ${canvas.height} → ${cropRect.w} × ${cropRect.h}`;
      } else {
        dimsEl.textContent = `${canvas.width} × ${canvas.height}`;
      }
      applyCropBtn.disabled = loading || saving || !cropRect || isFullCrop(cropRect, canvas.width, canvas.height);
    }

    function syncHistoryButtons() {
      undoBtn.disabled = loading || saving || undoStack.length === 0;
      redoBtn.disabled = loading || saving || redoStack.length === 0;
      resetBtn.disabled = loading || saving || !originalCanvas;
    }

    function renderCropOverlay() {
      const showCrop = !loading && activeTool === 'crop' && cropRect && canvas.width > 0 && canvas.height > 0;
      cropOverlay.hidden = !showCrop;
      if (showCrop) {
        cropBox.style.left = `${(cropRect.x / canvas.width) * 100}%`;
        cropBox.style.top = `${(cropRect.y / canvas.height) * 100}%`;
        cropBox.style.width = `${(cropRect.w / canvas.width) * 100}%`;
        cropBox.style.height = `${(cropRect.h / canvas.height) * 100}%`;
      }
      syncDims();
    }

    function resetCropToFull() {
      if (!canvas.width || !canvas.height) return;
      const preset = ASPECT_PRESETS.find((p) => p.id === activeAspect);
      cropRect = computeCenteredCrop(canvas.width, canvas.height, preset?.ratio || null);
      renderCropOverlay();
    }

    function pushUndoSnapshot() {
      if (!canvas.width || !canvas.height) return;
      for (const c of redoStack) releaseCanvas(c);
      redoStack = [];
      undoStack.push(cloneCanvas(canvas));
      let totalPixels = undoStack.reduce((sum, c) => sum + c.width * c.height, 0);
      while (undoStack.length > MAX_HISTORY_STEPS || (undoStack.length > 1 && totalPixels > MAX_HISTORY_PIXELS)) {
        const dropped = undoStack.shift();
        totalPixels -= dropped.width * dropped.height;
        releaseCanvas(dropped);
      }
      syncHistoryButtons();
    }

    function restoreCanvasFrom(snapshot) {
      canvas.width = snapshot.width;
      canvas.height = snapshot.height;
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(snapshot, 0, 0);
      activeAspect = 'free';
      for (const [id, btn] of aspectButtons) {
        btn.setAttribute('aria-pressed', String(id === 'free'));
        btn.classList.toggle('active', id === 'free');
      }
      cropRect = { x: 0, y: 0, w: canvas.width, h: canvas.height };
      renderCropOverlay();
      syncHistoryButtons();
    }

    function undo() {
      if (loading || saving || !undoStack.length) return;
      redoStack.push(cloneCanvas(canvas));
      const snap = undoStack.pop();
      restoreCanvasFrom(snap);
      releaseCanvas(snap);
    }

    function redo() {
      if (loading || saving || !redoStack.length) return;
      undoStack.push(cloneCanvas(canvas));
      const snap = redoStack.pop();
      restoreCanvasFrom(snap);
      releaseCanvas(snap);
    }

    function commitCrop() {
      if (!cropRect || isFullCrop(cropRect, canvas.width, canvas.height)) return false;
      const rect = clampCrop(cropRect, canvas.width, canvas.height);
      pushUndoSnapshot();
      const tmp = document.createElement('canvas');
      tmp.width = rect.w;
      tmp.height = rect.h;
      const tCtx = tmp.getContext('2d');
      tCtx.drawImage(canvas, rect.x, rect.y, rect.w, rect.h, 0, 0, rect.w, rect.h);
      canvas.width = rect.w;
      canvas.height = rect.h;
      ctx.clearRect(0, 0, rect.w, rect.h);
      ctx.drawImage(tmp, 0, 0);
      releaseCanvas(tmp);
      cropRect = { x: 0, y: 0, w: rect.w, h: rect.h };
      renderCropOverlay();
      syncHistoryButtons();
      return true;
    }

    function setTool(nextTool) {
      if (nextTool === activeTool) return;
      if (activeTool === 'crop' && nextTool !== 'crop' && cropRect && !isFullCrop(cropRect, canvas.width, canvas.height)) {
        // Commit pending crop seamlessly so drawing coordinates match the final output 1:1.
        commitCrop();
      }
      activeTool = nextTool;
      for (const [id, btn] of toolButtons) {
        const active = id === activeTool;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-pressed', String(active));
      }
      cropOptions.hidden = activeTool !== 'crop';
      brushOptions.hidden = activeTool === 'crop' || activeTool === 'redact';
      colorOptions.hidden = activeTool !== 'arrow' && activeTool !== 'rect';
      canvas.dataset.tool = activeTool;
      renderCropOverlay();
    }

    function selectAspect(aspectId) {
      activeAspect = aspectId;
      for (const [id, btn] of aspectButtons) {
        const active = id === activeAspect;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-pressed', String(active));
      }
      if (activeTool !== 'crop') setTool('crop');
      resetCropToFull();
    }

    function transformCropRect(kind, oldW, oldH) {
      if (!cropRect) return;
      const { x, y, w, h } = cropRect;
      if (kind === 'rotateRight') {
        cropRect = { x: oldH - (y + h), y: x, w: h, h: w };
      } else if (kind === 'rotateLeft') {
        cropRect = { x: y, y: oldW - (x + w), w: h, h: w };
      } else if (kind === 'flipH') {
        cropRect = { x: oldW - (x + w), y, w, h };
      } else if (kind === 'flipV') {
        cropRect = { x, y: oldH - (y + h), w, h };
      }
      cropRect = clampCrop(cropRect, canvas.width, canvas.height);
    }

    function applyTransform(kind) {
      if (loading || saving || !canvas.width || !canvas.height) return;
      const oldW = canvas.width;
      const oldH = canvas.height;
      pushUndoSnapshot();
      const src = cloneCanvas(canvas);
      const tmp = document.createElement('canvas');
      if (kind === 'rotateRight' || kind === 'rotateLeft') {
        tmp.width = oldH;
        tmp.height = oldW;
        const tCtx = tmp.getContext('2d');
        tCtx.translate(tmp.width / 2, tmp.height / 2);
        tCtx.rotate(kind === 'rotateRight' ? Math.PI / 2 : -Math.PI / 2);
        tCtx.drawImage(src, -oldW / 2, -oldH / 2);
      } else {
        tmp.width = oldW;
        tmp.height = oldH;
        const tCtx = tmp.getContext('2d');
        tCtx.translate(kind === 'flipH' ? oldW : 0, kind === 'flipV' ? oldH : 0);
        tCtx.scale(kind === 'flipH' ? -1 : 1, kind === 'flipV' ? -1 : 1);
        tCtx.drawImage(src, 0, 0);
      }
      releaseCanvas(src);
      canvas.width = tmp.width;
      canvas.height = tmp.height;
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(tmp, 0, 0);
      releaseCanvas(tmp);
      transformCropRect(kind, oldW, oldH);
      renderCropOverlay();
      syncHistoryButtons();
    }

    function canvasPoint(event) {
      const rect = canvas.getBoundingClientRect();
      const sx = canvas.width / Math.max(1, rect.width);
      const sy = canvas.height / Math.max(1, rect.height);
      return {
        x: Math.max(0, Math.min(canvas.width, (event.clientX - rect.left) * sx)),
        y: Math.max(0, Math.min(canvas.height, (event.clientY - rect.top) * sy)),
      };
    }

    function paintMosaicPoint(strokeData, blockSize, processed, cx, cy) {
      const cw = canvas.width;
      const ch = canvas.height;
      const r = brushSize / 2;
      const minBx = Math.max(0, Math.floor((cx - r) / blockSize));
      const maxBx = Math.min(Math.floor((cw - 1) / blockSize), Math.floor((cx + r) / blockSize));
      const minBy = Math.max(0, Math.floor((cy - r) / blockSize));
      const maxBy = Math.min(Math.floor((ch - 1) / blockSize), Math.floor((cy + r) / blockSize));
      const data = strokeData.data;

      for (let by = minBy; by <= maxBy; by++) {
        for (let bx = minBx; bx <= maxBx; bx++) {
          const x0 = bx * blockSize;
          const y0 = by * blockSize;
          const w = Math.min(blockSize, cw - x0);
          const h = Math.min(blockSize, ch - y0);
          const centerX = x0 + w / 2;
          const centerY = y0 + h / 2;
          if (Math.hypot(centerX - cx, centerY - cy) > r + blockSize * 0.35) continue;
          const key = `${bx},${by}`;
          if (processed.has(key)) continue;
          processed.add(key);

          let sr = 0;
          let sg = 0;
          let sb = 0;
          let sa = 0;
          let count = 0;
          for (let py = y0; py < y0 + h; py++) {
            let offset = (py * cw + x0) * 4;
            for (let px = 0; px < w; px++) {
              sr += data[offset];
              sg += data[offset + 1];
              sb += data[offset + 2];
              sa += data[offset + 3];
              count++;
              offset += 4;
            }
          }
          if (!count) continue;
          ctx.clearRect(x0, y0, w, h);
          ctx.fillStyle = `rgba(${Math.round(sr / count)}, ${Math.round(sg / count)}, ${Math.round(sb / count)}, ${(sa / count / 255).toFixed(3)})`;
          ctx.fillRect(x0, y0, w, h);
        }
      }
    }

    function drawArrow(start, end) {
      const dx = end.x - start.x;
      const dy = end.y - start.y;
      const dist = Math.hypot(dx, dy);
      if (dist < 4) return;
      const angle = Math.atan2(dy, dx);
      const baseScale = Math.min(canvas.width, canvas.height) * 0.008;
      const strokeW = Math.max(3, Math.round(baseScale + brushSize * 0.14));
      const headLen = Math.min(dist * 0.65, Math.max(14, strokeW * 3.8));
      const headHalfW = headLen * 0.56;
      const shaftEndX = end.x - Math.cos(angle) * (headLen * 0.68);
      const shaftEndY = end.y - Math.sin(angle) * (headLen * 0.68);

      ctx.save();
      ctx.strokeStyle = activeColor;
      ctx.fillStyle = activeColor;
      ctx.lineWidth = strokeW;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(start.x, start.y);
      ctx.lineTo(shaftEndX, shaftEndY);
      ctx.stroke();

      ctx.beginPath();
      ctx.moveTo(end.x, end.y);
      ctx.lineTo(
        end.x - headLen * Math.cos(angle) + headHalfW * Math.sin(angle),
        end.y - headLen * Math.sin(angle) - headHalfW * Math.cos(angle),
      );
      ctx.lineTo(
        end.x - headLen * Math.cos(angle) - headHalfW * Math.sin(angle),
        end.y - headLen * Math.sin(angle) + headHalfW * Math.cos(angle),
      );
      ctx.closePath();
      ctx.fill();
      ctx.restore();
    }

    function drawShape(tool, start, end) {
      if (tool === 'arrow') {
        drawArrow(start, end);
        return;
      }
      const x = Math.min(start.x, end.x);
      const y = Math.min(start.y, end.y);
      const w = Math.abs(end.x - start.x);
      const h = Math.abs(end.y - start.y);
      if (w < 2 || h < 2) return;
      ctx.save();
      if (tool === 'redact') {
        ctx.fillStyle = '#111412';
        ctx.fillRect(x, y, w, h);
      } else if (tool === 'rect') {
        const baseScale = Math.min(canvas.width, canvas.height) * 0.007;
        const strokeW = Math.max(3, Math.round(baseScale + brushSize * 0.12));
        ctx.strokeStyle = activeColor;
        ctx.lineWidth = strokeW;
        ctx.lineJoin = 'round';
        ctx.strokeRect(x, y, w, h);
      }
      ctx.restore();
    }

    // Crop overlay pointer dragging
    cropOverlay.addEventListener('pointerdown', (event) => {
      if (loading || saving || activeTool !== 'crop' || !cropRect) return;
      const target = event.target instanceof Element ? event.target : null;
      const handle = target?.closest('[data-handle]')?.dataset.handle || null;
      const inside = Boolean(target?.closest('.image-editor-crop-box'));
      if (!handle && !inside) return;
      event.preventDefault();
      event.stopPropagation();
      const pt = canvasPoint(event);
      dragState = {
        mode: handle ? 'crop-resize' : 'crop-move',
        handle,
        startPt: pt,
        origCrop: { ...cropRect },
        pointerId: event.pointerId,
      };
      try { cropOverlay.setPointerCapture(event.pointerId); } catch {}
    });

    cropOverlay.addEventListener('pointermove', (event) => {
      if (!dragState || dragState.pointerId !== event.pointerId) return;
      if (dragState.mode !== 'crop-move' && dragState.mode !== 'crop-resize') return;
      event.preventDefault();
      const pt = canvasPoint(event);
      const cw = canvas.width;
      const ch = canvas.height;
      const orig = dragState.origCrop;
      if (dragState.mode === 'crop-move') {
        const dx = pt.x - dragState.startPt.x;
        const dy = pt.y - dragState.startPt.y;
        cropRect = {
          x: Math.max(0, Math.min(cw - orig.w, Math.round(orig.x + dx))),
          y: Math.max(0, Math.min(ch - orig.h, Math.round(orig.y + dy))),
          w: orig.w,
          h: orig.h,
        };
      } else {
        const preset = ASPECT_PRESETS.find((p) => p.id === activeAspect);
        const ratio = preset?.ratio || null;
        const hdl = dragState.handle;
        const anchorX = hdl.includes('w') ? orig.x + orig.w : orig.x;
        const anchorY = hdl.includes('n') ? orig.y + orig.h : orig.y;
        const maxW = hdl.includes('w') ? anchorX : cw - anchorX;
        const maxH = hdl.includes('n') ? anchorY : ch - anchorY;
        const minSide = Math.max(16, Math.min(maxW, maxH, Math.round(Math.min(cw, ch) * 0.05)));

        let w = Math.max(minSide, Math.min(maxW, Math.abs(pt.x - anchorX)));
        let h = Math.max(minSide, Math.min(maxH, Math.abs(pt.y - anchorY)));
        if (ratio) {
          if (w / ratio > h) {
            h = w / ratio;
          } else {
            w = h * ratio;
          }
          if (w > maxW) {
            w = maxW;
            h = w / ratio;
          }
          if (h > maxH) {
            h = maxH;
            w = h * ratio;
          }
          if (w < minSide) {
            w = minSide;
            h = w / ratio;
          }
          if (h < minSide) {
            h = minSide;
            w = h * ratio;
          }
          if (w > maxW) { w = maxW; h = w / ratio; }
          if (h > maxH) { h = maxH; w = h * ratio; }
        }
        w = Math.round(w);
        h = Math.round(h);
        const x = hdl.includes('w') ? anchorX - w : anchorX;
        const y = hdl.includes('n') ? anchorY - h : anchorY;
        cropRect = clampCrop({ x, y, w, h }, cw, ch);
      }
      renderCropOverlay();
    });

    const endCropDrag = (event) => {
      if (!dragState || dragState.pointerId !== event.pointerId) return;
      if (dragState.mode !== 'crop-move' && dragState.mode !== 'crop-resize') return;
      try { cropOverlay.releasePointerCapture(event.pointerId); } catch {}
      dragState = null;
    };
    cropOverlay.addEventListener('pointerup', endCropDrag);
    cropOverlay.addEventListener('pointercancel', endCropDrag);

    // Drawing pointer events on canvas
    canvas.addEventListener('pointerdown', (event) => {
      if (loading || saving || activeTool === 'crop' || event.button !== 0) return;
      event.preventDefault();
      const pt = canvasPoint(event);
      pushUndoSnapshot();
      if (activeTool === 'mosaic') {
        const strokeData = ctx.getImageData(0, 0, canvas.width, canvas.height);
        const blockSize = Math.max(6, Math.round(brushSize * 0.42));
        const processed = new Set();
        dragState = {
          mode: 'mosaic',
          pointerId: event.pointerId,
          lastPt: pt,
          strokeData,
          blockSize,
          processed,
        };
        paintMosaicPoint(strokeData, blockSize, processed, pt.x, pt.y);
      } else {
        dragState = {
          mode: activeTool,
          pointerId: event.pointerId,
          startPt: pt,
          lastPt: pt,
          preview: cloneCanvas(canvas),
          moved: false,
        };
      }
      try { canvas.setPointerCapture(event.pointerId); } catch {}
    });

    canvas.addEventListener('pointermove', (event) => {
      if (!dragState || dragState.pointerId !== event.pointerId) return;
      if (dragState.mode === 'crop-move' || dragState.mode === 'crop-resize') return;
      event.preventDefault();
      const pt = canvasPoint(event);
      if (dragState.mode === 'mosaic') {
        const dx = pt.x - dragState.lastPt.x;
        const dy = pt.y - dragState.lastPt.y;
        const dist = Math.hypot(dx, dy);
        const step = Math.max(2, brushSize * 0.3);
        const steps = Math.max(1, Math.ceil(dist / step));
        for (let i = 1; i <= steps; i++) {
          const tFrac = i / steps;
          paintMosaicPoint(
            dragState.strokeData,
            dragState.blockSize,
            dragState.processed,
            dragState.lastPt.x + dx * tFrac,
            dragState.lastPt.y + dy * tFrac,
          );
        }
        dragState.lastPt = pt;
      } else {
        if (Math.hypot(pt.x - dragState.startPt.x, pt.y - dragState.startPt.y) >= 4) {
          dragState.moved = true;
        }
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(dragState.preview, 0, 0);
        drawShape(dragState.mode, dragState.startPt, pt);
        dragState.lastPt = pt;
      }
    });

    const endDrawDrag = (event) => {
      if (!dragState || dragState.pointerId !== event.pointerId) return;
      if (dragState.mode === 'crop-move' || dragState.mode === 'crop-resize') return;
      try { canvas.releasePointerCapture(event.pointerId); } catch {}
      const stateRef = dragState;
      dragState = null;
      if (stateRef.mode !== 'mosaic') {
        if (!stateRef.moved) {
          ctx.clearRect(0, 0, canvas.width, canvas.height);
          ctx.drawImage(stateRef.preview, 0, 0);
          const dropped = undoStack.pop();
          releaseCanvas(dropped);
          syncHistoryButtons();
        } else {
          ctx.clearRect(0, 0, canvas.width, canvas.height);
          ctx.drawImage(stateRef.preview, 0, 0);
          drawShape(stateRef.mode, stateRef.startPt, stateRef.lastPt);
        }
        releaseCanvas(stateRef.preview);
      }
    };
    canvas.addEventListener('pointerup', endDrawDrag);
    canvas.addEventListener('pointercancel', endDrawDrag);

    undoBtn.addEventListener('click', undo);
    redoBtn.addEventListener('click', redo);
    resetBtn.addEventListener('click', () => {
      if (loading || saving || !originalCanvas) return;
      pushUndoSnapshot();
      restoreCanvasFrom(originalCanvas);
    });
    closeBtn.addEventListener('click', () => finish(null));
    cancelBtn.addEventListener('click', () => finish(null));

    saveBtn.addEventListener('click', async () => {
      if (loading || saving || !canvas.width || !canvas.height) return;
      saving = true;
      saveBtn.disabled = true;
      cancelBtn.disabled = true;
      showError('');
      let exportCanvas = canvas;
      let tempCropCanvas = null;
      try {
        if (cropRect && !isFullCrop(cropRect, canvas.width, canvas.height)) {
          const rect = clampCrop(cropRect, canvas.width, canvas.height);
          tempCropCanvas = document.createElement('canvas');
          tempCropCanvas.width = rect.w;
          tempCropCanvas.height = rect.h;
          tempCropCanvas.getContext('2d').drawImage(canvas, rect.x, rect.y, rect.w, rect.h, 0, 0, rect.w, rect.h);
          exportCanvas = tempCropCanvas;
        }
        const preferred = (mime || (source instanceof Blob ? source.type : '') || '').toLowerCase();
        const { blob, mime: outMime } = await encodeCanvas(exportCanvas, preferred);
        const outExt = extForMime(outMime);
        const baseStem = stemOf(filename);
        const outName = mode === 'copy' ? `${baseStem}-edited.${outExt}` : `${baseStem}.${outExt}`;
        const outFile = new File([blob], outName, { type: outMime, lastModified: Date.now() });
        finish({ file: outFile, width: exportCanvas.width, height: exportCanvas.height, mime: outMime });
      } catch {
        saving = false;
        saveBtn.disabled = false;
        cancelBtn.disabled = false;
        showError(t('导出编辑结果失败'));
      } finally {
        releaseCanvas(tempCropCanvas);
      }
    });

    dialog.addEventListener('cancel', (event) => {
      event.preventDefault();
      event.stopPropagation();
      finish(null);
    });

    dialog.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        finish(null);
        return;
      }
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'z') {
        event.preventDefault();
        event.stopPropagation();
        if (event.shiftKey) redo();
        else undo();
        return;
      }
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'y') {
        event.preventDefault();
        event.stopPropagation();
        redo();
        return;
      }
      if (event.key === 'Enter' && activeTool === 'crop' && cropRect && !isFullCrop(cropRect, canvas.width, canvas.height)) {
        if (event.target instanceof HTMLButtonElement) return;
        event.preventDefault();
        commitCrop();
      }
    });

    toolButtons.get('crop')?.classList.add('active');
    aspectButtons.get('free')?.classList.add('active');
    canvas.dataset.tool = activeTool;
    dialog.showModal();

    (async () => {
      try {
        const blob = await fetchSourceBlob(source, fallbackUrl);
        if (settled) return;
        const decoded = await decodeBlobToCanvas(blob);
        if (settled) {
          releaseCanvas(decoded);
          return;
        }
        originalCanvas = cloneCanvas(decoded);
        canvas.width = decoded.width;
        canvas.height = decoded.height;
        ctx.drawImage(decoded, 0, 0);
        releaseCanvas(decoded);
        cropRect = { x: 0, y: 0, w: canvas.width, h: canvas.height };
        loading = false;
        statusOverlay.hidden = true;
        saveBtn.disabled = false;
        renderCropOverlay();
        syncHistoryButtons();
      } catch {
        if (!settled) {
          loading = false;
          statusOverlay.textContent = t('无法加载该图片进行编辑');
          statusOverlay.classList.add('is-error');
          showError(t('无法加载该图片进行编辑'));
        }
      }
    })();
  });
}

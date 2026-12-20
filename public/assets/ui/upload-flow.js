// Zero-friction upload flow: full-viewport drag-drop overlay, global Ctrl/Cmd+V paste,
// remembered defaults, honest transfer vs server-processing states, chunked resume, and batch copy bar.

import { canResumeUpload, resumableUpload, cancelResumableUpload } from '../resumable-upload.js';
import { COPY_FORMAT_OPTIONS, copyFormatMeta, formatMediaCode } from './preferences.js';
import {
  COMPRESS_MAX_EDGE_OPTIONS,
  COMPRESS_QUALITY_OPTIONS,
  availableCompressFormats,
  detectCanvasEncoders,
  formatCompressionSummary,
  isHeicFile,
  processUploadFile,
} from './upload-compress.js';
import { isEditableRasterFile, openImageEditor } from './image-editor.js';

const FOLDER_MAX_DEPTH = 4;
const ALBUM_TREE_MAX_DEPTH = 8;
const FOLDER_MAX_AUTO_ALBUMS = 20;
const FOLDER_MAX_SCAN_ENTRIES = 200;
const PREFLIGHT_MAX_HASH_BYTES = 64 * 1024 * 1024;
const QUEUE_DRAG_MIME = 'application/x-pg-queue-index';
const IGNORED_SYSTEM_FILES = new Set(['.ds_store', 'thumbs.db', 'desktop.ini']);

async function computeFileSha256(file) {
  const buffer = await file.arrayBuffer();
  const digest = await crypto.subtle.digest('SHA-256', buffer);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function isIgnoredSystemFile(name) {
  const base = String(name || '').trim();
  if (!base) return true;
  if (IGNORED_SYSTEM_FILES.has(base.toLowerCase())) return true;
  return base.startsWith('.') || base.startsWith('._');
}

function extractFolderSegments(rawPath) {
  const normalized = String(rawPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!normalized.includes('/')) return [];
  const parts = normalized.split('/');
  parts.pop();
  const segments = [];
  for (const part of parts) {
    const clean = part.trim();
    if (!clean || clean === '.' || clean === '..') continue;
    segments.push(clean.slice(0, 200));
  }
  return segments;
}

function albumLookupKey(parentId, title) {
  return `${parentId || ''}::${String(title || '').trim().toLowerCase()}`;
}

function computeAlbumDepth(albumId, byId) {
  let depth = 0;
  let current = albumId;
  const seen = new Set();
  while (current && !seen.has(current) && depth < ALBUM_TREE_MAX_DEPTH + 4) {
    seen.add(current);
    const node = byId.get(current);
    if (!node) return depth > 0 ? depth : 1;
    depth += 1;
    current = node.parent_id || null;
  }
  return depth;
}

function readAllDirEntries(dirReader) {
  return new Promise((resolve) => {
    const collected = [];
    const readNext = () => {
      dirReader.readEntries(
        (batch) => {
          if (!batch || !batch.length) {
            resolve(collected);
            return;
          }
          collected.push(...batch);
          if (collected.length >= FOLDER_MAX_SCAN_ENTRIES) {
            resolve(collected);
            return;
          }
          readNext();
        },
        () => resolve(collected),
      );
    };
    readNext();
  });
}

function entryToFile(fileEntry) {
  return new Promise((resolve) => {
    fileEntry.file((file) => resolve(file), () => resolve(null));
  });
}

function batchCopyButtonLabel(formatId, t) {
  const map = {
    markdown: t('复制全部 Markdown'),
    url: t('复制全部直链'),
    html: t('复制全部 HTML'),
    bbcode: t('复制全部 BBCode'),
  };
  return map[formatId] || t('复制全部 Markdown');
}

function shortFormatChipLabel(formatId, t) {
  if (formatId === 'url') return t('直链');
  return copyFormatMeta(formatId).label;
}

export function createUploadFlow({
  state,
  preferences,
  t,
  el,
  $,
  $$,
  api,
  ApiError,
  notify,
  bytes,
  navigate,
  imageViewerPath,
  isVideoMedia,
  safeShareTitle,
  profilePath,
  copyText,
  makeButton,
  errorArea,
  showDialog,
  invalidateViewCache,
  flushAccessConsent,
  requestAccessConsent,
  mountEditor,
  mountChallenge,
  openAlbumForm,
  openBulkDialog,
  mountUploadMediaControls,
  uploadMediaValues,
  albumPrivacyLabel,
  renderRoute,
  svgIcon,
  uiContext,
  isEditingTarget,
}) {
  let globalDragDepth = 0;
  let dropOverlay = null;
  let globalListenersBound = false;
  let folderAutoAlbumsTouched = false;
  let dragQueueIndex = null;

  function getRelativePath(file) {
    if (!file) return '';
    return state.uploadRelativePaths?.get(file) || (typeof file.webkitRelativePath === 'string' ? file.webkitRelativePath : '') || '';
  }

  function setRelativePath(file, relPath) {
    if (!file || !relPath) return;
    if (!state.uploadRelativePaths) state.uploadRelativePaths = new WeakMap();
    state.uploadRelativePaths.set(file, relPath);
  }

  function getFolderSegments(file) {
    return extractFolderSegments(getRelativePath(file));
  }

  async function extractDroppedItems(dataTransfer) {
    // Capture entries & files synchronously before any await invalidates dataTransfer.items.
    const items = [...(dataTransfer?.items || [])];
    const entries = items
      .map((item) => (item.kind === 'file' && typeof item.webkitGetAsEntry === 'function' ? item.webkitGetAsEntry() : null))
      .filter(Boolean);
    const plainFiles = [...(dataTransfer?.files || [])];
    if (!entries.some((entry) => entry.isDirectory)) {
      return { files: plainFiles, pathMap: null };
    }
    const collected = [];
    const pathMap = new WeakMap();
    let scanned = 0;
    const walk = async (entry, parentPath, depth) => {
      if (!entry || scanned >= FOLDER_MAX_SCAN_ENTRIES || depth > ALBUM_TREE_MAX_DEPTH) return;
      if (entry.isFile) {
        if (isIgnoredSystemFile(entry.name)) return;
        const file = await entryToFile(entry);
        if (!file || isIgnoredSystemFile(file.name) || uploadFileKind(file) === null) return;
        scanned += 1;
        const relPath = parentPath ? `${parentPath}/${file.name}` : (entry.fullPath ? entry.fullPath.replace(/^\/+/, '') : file.name);
        collected.push(file);
        pathMap.set(file, relPath);
      } else if (entry.isDirectory) {
        const dirName = String(entry.name || '').trim();
        if (dirName.startsWith('.')) return;
        const nextParent = parentPath ? `${parentPath}/${dirName}` : dirName;
        const reader = entry.createReader();
        const children = await readAllDirEntries(reader);
        for (const child of children) {
          if (scanned >= FOLDER_MAX_SCAN_ENTRIES) break;
          await walk(child, nextParent, depth + 1);
        }
      }
    };
    for (const entry of entries) {
      if (scanned >= FOLDER_MAX_SCAN_ENTRIES) break;
      await walk(entry, '', 0);
    }
    return { files: collected, pathMap };
  }

  function refreshFolderOptionsUI() {
    const dialog = $('#upload-dialog');
    if (!dialog) return;
    const box = $('#upload-folder-options', dialog);
    if (!box) return;
    const enabled = Boolean(state.user && state.features.albums);
    const folderKeys = new Set();
    let hasDeepFolder = false;
    for (const file of state.uploadFiles) {
      const segs = getFolderSegments(file);
      if (segs.length > 0) {
        folderKeys.add(segs.slice(0, FOLDER_MAX_DEPTH).join('/'));
        if (segs.length > FOLDER_MAX_DEPTH) hasDeepFolder = true;
      }
    }
    if (!enabled || folderKeys.size === 0) {
      box.hidden = true;
      return;
    }
    box.hidden = false;
    const checkbox = $('#upload-folder-albums', box);
    if (checkbox && !folderAutoAlbumsTouched) {
      checkbox.checked = true;
    }
    const countLabel = $('#upload-folder-summary', box);
    if (countLabel) {
      const baseText = `${folderKeys.size} ${t('个文件夹')} · ${t('最多 4 层 / 单批最多自动创建 20 个相册')}`;
      countLabel.textContent = hasDeepFolder ? `${baseText} · ${t('目录层级超过 4 层，已自动归入前 4 层')}` : baseText;
    }
  }

  function canUpload() {
    return !!state.features.uploads && !(state.site?.private && !state.user)
      && (!!state.user || !!state.features.guest_uploads);
  }

  function isAuthScreen() {
    if (document.body.classList.contains('page-auth')) return true;
    const p = location.pathname.replace(/\/$/, '') || '/';
    return p === '/login' || p === '/signup' || p === '/consent' || p.startsWith('/account/');
  }

  function hasBlockingDialog() {
    return $$('dialog[open]').some((dialog) => dialog.id !== 'upload-dialog');
  }

  function hasFileDrag(event) {
    if (dragQueueIndex !== null) return false;
    const types = [...(event.dataTransfer?.types || [])];
    return types.includes('Files');
  }

  function uploadMimes() {
    const images = Array.isArray(state.limits.supported_image_mimes)
      ? state.limits.supported_image_mimes
      : ['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/bmp'];
    const allowed = Array.isArray(state.limits.allowed_mimes) ? state.limits.allowed_mimes : null;
    const candidates = [...images, ...(state.features.video_uploads ? ['video/mp4', 'video/quicktime', 'video/webm'] : [])];
    return candidates.filter((mime) => !allowed || allowed.includes(mime));
  }

  function uploadFileKind(file) {
    if (!(file instanceof File)) return null;
    if (isHeicFile(file)) return 'image';
    let mime = file.type.toLowerCase();
    if (mime === 'image/x-ms-bmp') mime = 'image/bmp';
    if (!mime || mime === 'application/octet-stream') {
      const ext = file.name.split('.').pop()?.toLowerCase();
      mime = {
        jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif',
        webp: 'image/webp', bmp: 'image/bmp', avif: 'image/avif',
        heic: 'image/heic', heif: 'image/heif',
        mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm',
      }[ext] || '';
    }
    if (!uploadMimes().includes(mime)) return null;
    return mime.startsWith('image/') ? 'image' : mime.startsWith('video/') ? 'video' : null;
  }

  function uploadAccept() {
    const mimes = uploadMimes();
    return [
      ...mimes,
      ...(mimes.includes('image/bmp') ? ['image/x-ms-bmp'] : []),
      'image/heic',
      'image/heif',
      '.heic',
      '.heif',
    ].join(',');
  }

  async function refreshUploadLimits() {
    const result = await api('/api/features');
    state.limits = result.limits;
    state.features = result.features;
    if (result.media_capabilities) state.mediaCapabilities = result.media_capabilities;
    const input = $('#upload-files');
    if (input) input.accept = uploadAccept();
    return result;
  }

  function releaseUploadPreviews() {
    for (const url of state.previewUrls.values()) URL.revokeObjectURL(url);
    state.previewUrls.clear();
  }

  function ensureDropOverlay() {
    if (dropOverlay && dropOverlay.isConnected) return dropOverlay;
    dropOverlay = $('#pg-drop-overlay');
    if (!dropOverlay) {
      dropOverlay = el('div', 'pg-drop-overlay');
      dropOverlay.id = 'pg-drop-overlay';
      dropOverlay.hidden = true;
      dropOverlay.setAttribute('aria-hidden', 'true');
      const frame = el('div', 'pg-drop-frame');
      const icon = el('span', 'pg-drop-icon');
      icon.setAttribute('aria-hidden', 'true');
      icon.append(svgIcon('upload'));
      const title = el('strong', 'pg-drop-title', t('松开即可添加到上传队列'));
      title.dataset.i18n = '松开即可添加到上传队列';
      const subtitle = el('p', 'pg-drop-subtitle');
      frame.append(icon, title, subtitle);
      dropOverlay.append(frame);
      document.body.append(dropOverlay);
    }
    return dropOverlay;
  }

  function showDropOverlay() {
    const overlay = ensureDropOverlay();
    const subtitle = $('.pg-drop-subtitle', overlay);
    if (subtitle) {
      const limitText = state.limits.max_upload_bytes
        ? ` · ${t('最大')} ${bytes(state.limits.max_upload_bytes)} · ${t('每批')} ${state.limits.max_batch || 10} ${t('个文件')}`
        : '';
      subtitle.textContent = `JPG PNG GIF WEBP BMP${state.features.video_uploads ? ' · MP4 MOV WEBM' : ''}${limitText}`;
    }
    overlay.hidden = false;
    overlay.setAttribute('aria-hidden', 'false');
    overlay.classList.add('is-active');
  }

  function hideDropOverlay() {
    globalDragDepth = 0;
    if (!dropOverlay) return;
    dropOverlay.classList.remove('is-active');
    dropOverlay.hidden = true;
    dropOverlay.setAttribute('aria-hidden', 'true');
  }

  function isGlobalDropEligible(event) {
    if (!canUpload() || state.uploadBusy || isAuthScreen()) return false;
    if ($('#upload-dialog')?.open || hasBlockingDialog()) return false;
    return hasFileDrag(event);
  }

  function bindGlobalEvents() {
    if (globalListenersBound) return;
    globalListenersBound = true;

    document.addEventListener('paste', (event) => {
      if (event.defaultPrevented) return;
      if (!canUpload() || state.uploadBusy || isAuthScreen() || hasBlockingDialog()) return;
      if (isEditingTarget(event.target) || isEditingTarget(document.activeElement)) return;
      const items = [...(event.clipboardData?.items || [])];
      let files = items
        .filter((item) => item.kind === 'file')
        .map((item) => item.getAsFile())
        .filter((file) => file && uploadFileKind(file) !== null);
      if (!files.length && event.clipboardData?.files?.length) {
        files = [...event.clipboardData.files].filter((file) => uploadFileKind(file) !== null);
      }
      if (!files.length) return;
      event.preventDefault();
      openUpload(files).catch((error) => notify(error.message, 'error'));
    });

    document.addEventListener('dragenter', (event) => {
      if (!isGlobalDropEligible(event)) return;
      event.preventDefault();
      globalDragDepth += 1;
      if (globalDragDepth === 1) showDropOverlay();
    });

    document.addEventListener('dragover', (event) => {
      if (!canUpload() || !hasFileDrag(event)) return;
      if (isAuthScreen() || hasBlockingDialog()) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
      if (!$('#upload-dialog')?.open && globalDragDepth === 0 && isGlobalDropEligible(event)) {
        globalDragDepth = 1;
        showDropOverlay();
      }
    });

    document.addEventListener('dragleave', (event) => {
      if (globalDragDepth <= 0) return;
      globalDragDepth = Math.max(0, globalDragDepth - 1);
      if (globalDragDepth === 0) {
        hideDropOverlay();
      } else if (
        event.target === document.documentElement
        && event.relatedTarget === null
        && (event.clientX <= 0 || event.clientY <= 0 || event.clientX >= innerWidth || event.clientY >= innerHeight)
      ) {
        hideDropOverlay();
      }
    });

    document.addEventListener('drop', (event) => {
      const wasOverlayActive = globalDragDepth > 0;
      hideDropOverlay();
      if (!hasFileDrag(event) || !canUpload() || state.uploadBusy || isAuthScreen() || hasBlockingDialog()) return;
      if ($('#upload-dialog')?.open) return;
      event.preventDefault();
      const dt = event.dataTransfer;
      if ((dt?.files?.length || dt?.items?.length || wasOverlayActive)) {
        extractDroppedItems(dt)
          .then(({ files, pathMap }) => openUpload(files, pathMap))
          .catch((error) => notify(error.message, 'error'));
      }
    });

    window.addEventListener('dragend', hideDropOverlay);
    window.addEventListener('blur', hideDropOverlay);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'visible') hideDropOverlay();
    });
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && globalDragDepth > 0) hideDropOverlay();
    });
  }

  function bindFileDrop(node) {
    let depth = 0;
    node.addEventListener('dragenter', (event) => {
      if (!hasFileDrag(event) || !canUpload()) return;
      event.preventDefault();
      depth += 1;
      node.classList.add('dragover');
    });
    node.addEventListener('dragover', (event) => {
      if (hasFileDrag(event) && canUpload()) event.preventDefault();
    });
    node.addEventListener('dragleave', () => {
      depth = Math.max(0, depth - 1);
      if (!depth) node.classList.remove('dragover');
    });
    node.addEventListener('drop', (event) => {
      if (!hasFileDrag(event) || !canUpload()) return;
      event.preventDefault();
      event.stopPropagation();
      depth = 0;
      node.classList.remove('dragover');
      hideDropOverlay();
      extractDroppedItems(event.dataTransfer)
        .then(({ files, pathMap }) => openUpload(files, pathMap))
        .catch((error) => notify(error.message, 'error'));
    });
  }

  function confirmDiscardUpload(upload) {
    let dialog = $('#upload-discard-dialog');
    if (dialog?.open) return;
    dialog?.remove();
    dialog = el('dialog', 'modal modal-confirm');
    dialog.id = 'upload-discard-dialog';
    dialog.setAttribute('aria-labelledby', 'upload-discard-title');
    dialog.setAttribute('aria-describedby', 'upload-discard-description');
    const body = el('div', 'modal-body');
    const title = el('h2', '', '保留待上传的文件？');
    title.id = 'upload-discard-title';
    const description = el('p', 'muted', `还有 ${state.uploadFiles.length} 个文件尚未上传。继续操作可保留当前选图和上传选项；放弃后将清空队列。`);
    description.id = 'upload-discard-description';
    const actions = el('div', 'form-actions');
    const keep = makeButton('继续上传', 'primary', () => dialog.close());
    keep.autofocus = true;
    const discard = makeButton('放弃并关闭', 'danger', () => {
      state.uploadFiles = [];
      dialog.close();
      if (upload.open) upload.close();
    });
    actions.append(keep, discard);
    body.append(title, description, actions);
    dialog.append(body);
    document.body.append(dialog);
    dialog.addEventListener('close', () => dialog.remove(), { once: true });
    dialog.showModal();
  }

  function closeUploadDialog(dialog) {
    if (!dialog) return;
    if (dialog.id === 'upload-dialog' && state.uploadBusy) return;
    if (dialog.id === 'upload-dialog' && dialog.open && state.uploadFiles.length) {
      confirmDiscardUpload(dialog);
      return;
    }
    if (dialog.open) dialog.close();
  }

  function effectiveUploadFile(file) {
    return state.uploadCompressMap?.get(file)?.file || file;
  }

  function currentCompressionSettings(dialog = $('#upload-dialog')) {
    const saved = preferences.getUploadDefaults();
    const formatSel = dialog ? $('#upload-compress-format', dialog) : null;
    const edgeSel = dialog ? $('#upload-compress-max-edge', dialog) : null;
    const qualSel = dialog ? $('#upload-compress-quality', dialog) : null;
    return {
      compressFormat: formatSel?.value || saved.compressFormat || 'original',
      compressMaxEdge: edgeSel?.value || saved.compressMaxEdge || '0',
      compressQuality: qualSel?.value || saved.compressQuality || '85',
    };
  }

  function compressionKey(settings) {
    const caps = state.mediaCapabilities || {};
    return [
      settings.compressFormat,
      settings.compressMaxEdge,
      settings.compressQuality,
      Boolean(caps.webp !== false),
      Boolean(caps.avif === true),
      Boolean(caps.heic_server_transcode === true),
    ].join('|');
  }

  function syncCompressionSelectOptions(dialog, encoders) {
    const select = $('#upload-compress-format', dialog);
    if (!select) return;
    const caps = state.mediaCapabilities || { webp: true, avif: false, heic_server_transcode: false };
    const options = availableCompressFormats(caps, encoders);
    const saved = preferences.getUploadDefaults();
    const current = select.value || saved.compressFormat || 'original';
    select.replaceChildren();
    for (const opt of options) {
      const node = el('option', '', t(opt.labelKey));
      node.value = opt.id;
      select.append(node);
    }
    const target = options.some((item) => item.id === current) ? current : 'original';
    select.value = target;
    if (saved.compressFormat !== target && encoders) {
      preferences.setUploadDefaults({ compressFormat: target });
    }
  }

  function updateQueueCompressionUI() {
    const dialog = $('#upload-dialog');
    if (!dialog) return;
    const cards = $$('#upload-list .upload-queue-item', dialog);
    let totalEffectiveBytes = 0;
    let totalOriginalBytes = 0;
    let hasUnsupported = false;
    state.uploadFiles.forEach((file, index) => {
      const entry = state.uploadCompressMap?.get(file);
      const effective = entry?.file || file;
      totalOriginalBytes += file.size;
      totalEffectiveBytes += effective.size;
      if (entry?.unsupported) hasUnsupported = true;
      const card = cards[index];
      if (!card) return;
      card.classList.toggle('is-unsupported', Boolean(entry?.unsupported));
      const metaNode = $('.upload-card-compression', card);
      if (metaNode) {
        if (!entry) {
          metaNode.textContent = (uploadFileKind(file) === 'video' ? `${t('视频')} · ` : '') + bytes(file.size);
        } else {
          metaNode.textContent = formatCompressionSummary(entry, bytes, t);
        }
        metaNode.classList.toggle('is-savings', Boolean(entry?.status === 'compressed' && entry.processedSize < entry.originalSize));
        metaNode.classList.toggle('is-warning', Boolean(entry?.unsupported));
      }
      const chunkBadge = $('.upload-chunk-badge', card);
      const shouldChunk = canResumeUpload(state, effective);
      if (chunkBadge) chunkBadge.hidden = !shouldChunk;
    });
    const summaryCount = $('#upload-queue-summary .upload-batch-count', dialog);
    if (summaryCount) {
      const queued = state.uploadFiles.length;
      if (totalOriginalBytes > 0 && totalEffectiveBytes < totalOriginalBytes) {
        const pct = Math.max(1, Math.round(((totalOriginalBytes - totalEffectiveBytes) / totalOriginalBytes) * 100));
        summaryCount.textContent = `${queued} ${t('个文件')} · ${bytes(totalOriginalBytes)} → ${bytes(totalEffectiveBytes)} (-${pct}%)`;
      } else {
        summaryCount.textContent = `${queued} ${t('个文件')} · ${bytes(totalEffectiveBytes)}`;
      }
    }
    const submitBtn = $('#upload-submit', dialog);
    if (submitBtn) {
      submitBtn.disabled = !state.uploadFiles.length || hasUnsupported || state.uploadBusy || !!state.uploadAlbumsLoading || !!state.uploadAlbumFailed || !!state.uploadMetadataLoading || !!state.uploadMetadataFailed;
    }
  }

  async function prepareQueuedFiles() {
    const dialog = $('#upload-dialog');
    if (!dialog || !state.uploadFiles.length) {
      updateQueueCompressionUI();
      return [];
    }
    if (!state.uploadCompressMap) state.uploadCompressMap = new WeakMap();
    const settings = currentCompressionSettings(dialog);
    const key = compressionKey(settings);
    const rev = state.uploadCompressRevision = (state.uploadCompressRevision || 0) + 1;
    const encoders = await detectCanvasEncoders();
    if (rev !== state.uploadCompressRevision || !dialog.isConnected) return [];

    const tasks = state.uploadFiles.map(async (file) => {
      const cached = state.uploadCompressMap.get(file);
      if (cached && cached.key === key) return cached;
      const result = await processUploadFile(file, settings, {
        mediaCapabilities: state.mediaCapabilities || { webp: true, avif: false, heic_server_transcode: false },
        encoders,
        t,
      });
      const entry = { ...result, key };
      if (rev === state.uploadCompressRevision) {
        state.uploadCompressMap.set(file, entry);
      }
      return entry;
    });
    const results = await Promise.all(tasks);
    if (rev === state.uploadCompressRevision && dialog.isConnected) {
      updateQueueCompressionUI();
    }
    return results;
  }

  function addUploadFiles(files, pathMap = null) {
    if (state.uploadBusy) return;
    if (!state.uploadRelativePaths) state.uploadRelativePaths = new WeakMap();
    const accepted = [];
    const skipped = [];
    const limit = Number(state.limits.max_batch) || 10;
    const maximum = Number(state.limits.max_upload_bytes) || Infinity;
    const settings = currentCompressionSettings();
    const compressionActive = settings.compressFormat !== 'original' || Number(settings.compressMaxEdge) > 0;
    let addedFolderFile = false;
    for (const file of files) {
      const rawRel = pathMap?.get(file) || state.uploadRelativePaths.get(file) || (typeof file?.webkitRelativePath === 'string' ? file.webkitRelativePath : '') || '';
      if (rawRel && isIgnoredSystemFile(file?.name)) continue;
      let reason = '';
      const kind = uploadFileKind(file);
      const isGif = file instanceof File && (file.type.toLowerCase() === 'image/gif' || /\.gif$/i.test(file.name));
      const canShrink = compressionActive && kind === 'image' && !isGif;
      const preLimit = canShrink ? Math.max(maximum, 128 * 1024 * 1024) : maximum;
      if (!kind) {
        if (rawRel) continue;
        reason = '不支持的文件类型';
      } else if (!file.size) reason = '文件为空';
      else if (file.size > preLimit) reason = `超过单张 ${bytes(maximum)} 上限`;
      else if ([...state.uploadFiles, ...accepted].some((item) => item.name === file.name && item.size === file.size && item.lastModified === file.lastModified && getRelativePath(item) === rawRel)) reason = '已在队列中';
      else if (state.uploadFiles.length + accepted.length >= limit) reason = `本批最多 ${limit} 个文件`;
      if (reason) skipped.push({ name: file.name, reason });
      else {
        if (rawRel) {
          setRelativePath(file, rawRel);
          if (extractFolderSegments(rawRel).length > 0) addedFolderFile = true;
        }
        accepted.push(file);
      }
    }
    if (accepted.length && state.uploadResults.length) {
      state.uploadResults = [];
      $('#upload-results')?.replaceChildren();
      if ($('#upload-progress')) $('#upload-progress').hidden = true;
      if ($('#upload-progress-header')) $('#upload-progress-header').hidden = true;
      if ($('#upload-status')) $('#upload-status').textContent = '';
    }
    state.uploadFiles.push(...accepted);
    if (addedFolderFile && !folderAutoAlbumsTouched) {
      const box = $('#upload-folder-albums');
      if (box) box.checked = true;
    }
    $('#upload-selection-feedback')?.remove();
    if (skipped.length) {
      const feedback = el('details', 'upload-selection-feedback');
      feedback.id = 'upload-selection-feedback';
      feedback.open = skipped.length <= 3;
      feedback.setAttribute('role', 'status');
      feedback.setAttribute('aria-live', 'polite');
      feedback.append(el('summary', '', `已添加 ${accepted.length} 个文件，跳过 ${skipped.length} 个`));
      const list = el('ul');
      for (const item of skipped.slice(0, 10)) list.append(el('li', '', `${item.name}：${item.reason}`));
      if (skipped.length > 10) list.append(el('li', 'muted', `另有 ${skipped.length - 10} 个文件未加入，请分批选择。`));
      feedback.append(list);
      $('#upload-form')?.before(feedback);
    }
    renderUploadFiles();
    void prepareQueuedFiles();
  }

  function updateQueueCardsProgress(phase, percent = 0) {
    const cards = $$('#upload-list .upload-queue-item');
    for (const card of cards) {
      const bar = $('.upload-card-progress', card);
      const fill = $('.upload-card-progress-fill', card);
      const statusText = $('.upload-card-status', card);
      if (phase === 'idle') {
        if (bar) bar.hidden = true;
        if (fill) fill.style.width = '0%';
        if (statusText) statusText.textContent = '';
        card.classList.remove('is-transferring', 'is-processing');
      } else if (phase === 'transfer') {
        if (bar) bar.hidden = false;
        if (fill) fill.style.width = `${percent}%`;
        if (statusText) statusText.textContent = `${t('传输中')} ${percent}%`;
        card.classList.add('is-transferring');
        card.classList.remove('is-processing');
      } else if (phase === 'processing') {
        if (bar) bar.hidden = false;
        if (fill) fill.style.width = '100%';
        if (statusText) statusText.textContent = t('服务端处理中…');
        card.classList.remove('is-transferring');
        card.classList.add('is-processing');
      } else if (phase === 'paused') {
        if (bar) bar.hidden = true;
        if (statusText) statusText.textContent = t('已暂停');
        card.classList.remove('is-transferring', 'is-processing');
      }
    }
  }

  function refreshUploadDefaultsBadge() {
    const dialog = $('#upload-dialog');
    if (!dialog) return;
    const summary = $('#upload-options > summary', dialog);
    if (!summary) return;
    let badge = $('.upload-defaults-pill', summary);
    const vis = $('#upload-visibility', dialog)?.value || 'public';
    const albumSelect = $('#upload-album', dialog);
    const albumText = albumSelect?.value ? albumSelect.selectedOptions?.[0]?.textContent?.split(' · ')[0] : '';
    const exif = $('#upload-exif-mode', dialog)?.value || '';
    const parts = [];
    if (vis && vis !== 'public') parts.push(vis === 'unlisted' ? t('仅链接可见') : t('私密'));
    if (albumText) parts.push(albumText);
    if (exif === 'remove') parts.push(t('移除拍摄信息'));
    else if (exif === 'preserve') parts.push(t('保留拍摄信息'));
    if (!parts.length) {
      badge?.remove();
      return;
    }
    if (!badge) {
      badge = el('span', 'upload-defaults-pill');
      summary.append(badge);
    }
    badge.textContent = parts.join(' · ');
  }

  function refreshUploadStatus() {
    flushAccessConsent();
    const dialog = $('#upload-dialog');
    if (!dialog || !$('#upload-heading', dialog)) return;
    const queued = state.uploadFiles.length;
    const completed = state.uploadResults.length;
    const finished = !queued && completed > 0 && !state.uploadBusy;
    $('#upload-form', dialog).hidden = finished;
    const challenge = $('#upload-challenge', dialog);
    if (challenge) challenge.hidden = finished;
    const remoteSection = $('#upload-url-section', dialog);
    if (remoteSection) remoteSection.hidden = finished;
    const summary = $('#upload-queue-summary', dialog);
    if (summary) {
      summary.hidden = !queued;
      $('#upload-add-more', summary).disabled = state.uploadBusy;
    }
    const step = state.uploadBusy ? 'upload' : completed && !queued ? 'complete' : 'choose';
    $$('[data-upload-step]', dialog).forEach((node) => {
      node.classList.toggle('active', node.dataset.uploadStep === step);
      node.setAttribute('aria-current', node.dataset.uploadStep === step ? 'step' : 'false');
    });
    const remoteOpen = Boolean($('#upload-url-section', dialog)?.open);
    dialog.classList.toggle('queue-empty', !queued && !completed && !state.uploadBusy && !remoteOpen);
    dialog.classList.toggle('queue-ready', !!queued && !state.uploadBusy);
    dialog.classList.toggle('queue-uploading', state.uploadBusy);
    dialog.classList.toggle('queue-completed', !queued && !!completed && !state.uploadBusy);
    $('#upload-heading', dialog).textContent = state.uploadBusy
      ? (state.uploadSource === 'url' ? '正在获取网址图片' : (state.features.video_uploads ? '正在上传媒体文件' : '正在上传图片'))
      : queued ? `已选择 ${queued} 个文件`
        : completed ? '上传完成'
          : (state.features.video_uploads ? '拖放图片或视频，或粘贴图片上传' : '拖放或粘贴图片到这里上传');
    $('#upload-status-description', dialog).textContent = state.uploadBusy
      ? '正在处理上传队列，请稍候。'
      : queued ? '您可以继续添加图片，展开选项调整本批内容，然后开始上传。'
        : completed ? `已成功上传 ${completed} 个文件。下方可取得分享与嵌入代码。`
          : '您也可以从设备中选择图片。';
    $('#upload-limits', dialog).textContent = `JPG PNG GIF WEBP BMP${state.mediaCapabilities?.avif ? ' AVIF' : ''}${state.mediaCapabilities?.heic_server_transcode ? ' HEIC' : ''}${state.features.video_uploads ? ' · MP4 MOV WEBM' : ''} · 最大 ${bytes(state.limits.max_upload_bytes)} · 每批 ${state.limits.max_batch} 个文件`;
    $('#upload-options', dialog).hidden = !queued && !remoteOpen;
    $('#upload-panel-actions', dialog).hidden = !queued;
    $('#upload-submit', dialog).disabled = !queued || state.uploadBusy || !!state.uploadAlbumsLoading || !!state.uploadAlbumFailed || !!state.uploadMetadataLoading || !!state.uploadMetadataFailed;
    $('[data-close]', dialog).disabled = state.uploadBusy;
    const resumeControls = $('#upload-resume-controls', dialog);
    if (resumeControls) resumeControls.hidden = !state.chunkResume || state.chunkResume.user_id !== state.user?.id || state.uploadFiles.length !== 1 || effectiveUploadFile(state.uploadFiles[0]) !== state.chunkResume.file;
    const resumeCancel = $('#upload-resume-cancel', dialog);
    if (resumeCancel) resumeCancel.disabled = state.uploadBusy;
    const remoteInput = $('#upload-url-input', dialog);
    if (remoteInput) remoteInput.disabled = state.uploadBusy;
    const remoteSubmit = $('#upload-url-submit', dialog);
    if (remoteSubmit) remoteSubmit.disabled = state.uploadBusy || !!state.uploadAlbumsLoading || !!state.uploadAlbumFailed || !!state.uploadMetadataLoading || !!state.uploadMetadataFailed;
    refreshUploadDefaultsBadge();
    refreshFolderOptionsUI();
    updateQueueCompressionUI();
  }

  function initUploadPanelEvents(dialog) {
    if (dialog.dataset.uploadEventsBound) return;
    dialog.dataset.uploadEventsBound = 'true';
    dialog.addEventListener('cancel', (event) => {
      if (state.uploadBusy) event.preventDefault();
      else if (state.uploadFiles.length) {
        event.preventDefault();
        confirmDiscardUpload(dialog);
      }
    });
    dialog.addEventListener('close', () => {
      state.uploadChallenge?.destroy();
      state.uploadChallenge = null;
      state.uploadChallengeReady = null;
      state.uploadChallengeError = null;
      state.uploadChallengeVersion = null;
      if (state.uploadBusy) return;
      state.uploadGeneration = (state.uploadGeneration || 0) + 1;
      releaseUploadPreviews();
      state.uploadFiles = [];
      state.chunkResume = null;
      folderAutoAlbumsTouched = false;
      document.body.classList.remove('page-upload', 'upload-open');
      const here = location.pathname + location.search;
      const returnPath = state.uploadReturnPath && state.uploadReturnPath !== '/upload' ? state.uploadReturnPath : '/';
      if (location.pathname.replace(/\/$/, '') === '/upload') {
        state.uploadRefreshPending = false;
        navigate(returnPath, { replace: true });
      } else if (state.uploadRefreshPending && here === state.uploadOriginPath) {
        state.uploadRefreshPending = false;
        const view = $('#view');
        const wasInert = view.inert;
        const wasBusy = view.getAttribute('aria-busy');
        view.inert = true;
        view.setAttribute('aria-busy', 'true');
        renderRoute().catch((error) => { if (error.name !== 'AbortError') notify(error.message, 'error'); }).finally(() => {
          view.inert = wasInert;
          if (wasBusy === null) view.removeAttribute('aria-busy');
          else view.setAttribute('aria-busy', wasBusy);
        });
      }
    });
  }

  async function consumeSharedTargetFiles() {
    const params = new URLSearchParams(location.search);
    if (params.get('shared') !== '1') return { files: [], title: '' };
    if (typeof caches === 'undefined') return { files: [], title: '' };
    try {
      const cache = await caches.open('pagenest-share-target-v1');
      const metaRes = await cache.match('/__pagenest_share_target_meta__');
      if (!metaRes) {
        await caches.delete('pagenest-share-target-v1').catch(() => {});
        return { files: [], title: '' };
      }
      const meta = await metaRes.json().catch(() => null);
      const files = [];
      for (const item of meta?.files || []) {
        if (!item?.path) continue;
        const fileRes = await cache.match(item.path);
        if (!fileRes) continue;
        const blob = await fileRes.blob();
        if (blob.size > 0) {
          files.push(new File([blob], item.name || 'shared-media', {
            type: item.type || blob.type || 'application/octet-stream',
            lastModified: Number(item.lastModified) || Date.now(),
          }));
        }
      }
      await caches.delete('pagenest-share-target-v1').catch(() => {});
      history.replaceState({}, '', '/upload');
      return {
        files,
        title: typeof meta?.title === 'string' ? meta.title.trim() : '',
      };
    } catch {
      await caches.delete('pagenest-share-target-v1').catch(() => {});
      return { files: [], title: '' };
    }
  }

  async function renderUploadPage() {
    document.body.classList.add('page-upload');
    const view = $('#view');
    view.replaceChildren();
    const page = el('section', 'upload-page');
    page.append(el('h1', '', state.features.video_uploads ? '上传图片或视频' : '上传图片'), makeButton('选择文件', 'primary', () => openUpload()));
    view.append(page);
    if (!canUpload() && !state.user && state.features.accounts) {
      const nextPath = location.pathname + location.search;
      navigate('/login?next=' + encodeURIComponent(nextPath), { replace: true });
      return;
    }
    const shared = await consumeSharedTargetFiles();
    await openUpload(shared.files);
    if (shared.title && $('#upload-title-input') && !$('#upload-title-input').value) {
      $('#upload-title-input').value = shared.title.slice(0, 200);
    }
  }

  async function openUpload(initialFiles = [], initialPathMap = null) {
    hideDropOverlay();
    if (state.uploadBusy) {
      showDialog($('#upload-dialog'));
      return;
    }
    if (!canUpload()) {
      if (!state.user && state.features.accounts) navigate('/login?next=%2Fupload');
      else notify('当前无法上传文件。', 'error');
      return;
    }
    const dialog = $('#upload-dialog');
    initUploadPanelEvents(dialog);
    if (dialog.open) {
      mountUploadChallenge(dialog, state.uploadGeneration);
      addUploadFiles(initialFiles, initialPathMap);
      return;
    }
    const path = location.pathname + location.search;
    if (location.pathname.replace(/\/$/, '') !== '/upload') state.uploadReturnPath = path;
    state.uploadOriginPath = path;
    state.uploadRefreshPending = false;
    const targetAlbum = state.album?.owned ? state.album.id : null;
    const savedDefaults = preferences.getUploadDefaults();
    const actor = state.user?.id ?? null;
    const generation = state.uploadGeneration = (state.uploadGeneration || 0) + 1;
    releaseUploadPreviews();
    state.uploadFiles = [];
    state.uploadResults = [];
    state.uploadRelativePaths = new WeakMap();
    folderAutoAlbumsTouched = false;
    state.chunkResume = null;
    state.uploadAlbumsLoading = !!(state.user && state.features.albums);
    state.uploadMetadataLoading = true;
    state.uploadMetadataFailed = false;
    state.uploadAlbumFailed = false;
    dialog.className = 'upload-panel';
    dialog.classList.toggle('upload-page-panel', location.pathname.replace(/\/$/, '') === '/upload');
    dialog.setAttribute('aria-labelledby', 'upload-title');
    dialog.innerHTML = `
      <div class="upload-panel-header"><h2 id="upload-title">${state.features.video_uploads ? '上传图片或视频' : '上传图片'}</h2><nav class="upload-stepper" aria-label="上传步骤"><span data-upload-step="choose">选择图片</span><span data-upload-step="upload">上传</span><span data-upload-step="complete">获取链接</span></nav><button class="close-button" data-close type="button" aria-label="关闭上传">×</button></div>
      <div class="upload-panel-body">
        <div id="upload-quota-slot" class="upload-quota-slot" hidden></div>
        <form id="upload-form">
          <section class="upload-status" aria-live="polite">
            <span class="upload-status-icon" aria-hidden="true"></span>
            <h2 id="upload-heading">拖放或粘贴图片到这里上传</h2>
            <p id="upload-status-description"></p>
            <div class="upload-choose-row">
              <button class="upload-choose button secondary" type="button" id="upload-choose">从设备中选择图片</button>
              ${state.user && state.features.albums ? `<button class="upload-folder-btn button secondary" type="button" id="upload-folder-btn">${t('选择文件夹')}</button>` : ''}
            </div>
            <input id="upload-files" class="screen-reader-only" tabindex="-1" aria-label="选择要上传的文件" type="file" accept="${uploadAccept()}" multiple>
            ${state.user && state.features.albums ? `<input id="upload-folder-input" class="screen-reader-only" tabindex="-1" aria-label="${t('选择要上传的文件夹')}" type="file" webkitdirectory multiple>` : ''}
            <p id="upload-limits" class="upload-limits"></p>
          </section>
          <section id="upload-compress-bar" class="upload-compress-bar" aria-label="${t('上传前压缩')}">
            <div class="upload-compress-head">
              <strong class="upload-compress-title" data-i18n="上传前压缩">${t('上传前压缩')}</strong>
              <span class="muted upload-compress-hint" data-i18n="自动跳过 GIF 动图、SVG 与视频">${t('自动跳过 GIF 动图、SVG 与视频')}</span>
            </div>
            <div class="upload-compress-grid">
              <div class="field">
                <label for="upload-compress-format" data-i18n="转换模式">${t('转换模式')}</label>
                <select id="upload-compress-format"></select>
              </div>
              <div class="field">
                <label for="upload-compress-max-edge" data-i18n="最大边长">${t('最大边长')}</label>
                <select id="upload-compress-max-edge">
                  ${COMPRESS_MAX_EDGE_OPTIONS.map((item) => `<option value="${item.id}">${item.labelKey ? t(item.labelKey) : item.label}</option>`).join('')}
                </select>
              </div>
              <div class="field">
                <label for="upload-compress-quality" data-i18n="画质">${t('画质')}</label>
                <select id="upload-compress-quality">
                  ${COMPRESS_QUALITY_OPTIONS.map((item) => `<option value="${item.id}">${item.label}</option>`).join('')}
                </select>
              </div>
            </div>
          </section>
          <div id="upload-queue-summary" class="upload-queue-summary" hidden><span class="upload-batch-count"></span><div class="upload-queue-summary-actions">${state.user && globalThis.crypto?.subtle ? `<label class="upload-dedupe-check"><input type="checkbox" id="upload-preflight-dedupe"><span>${t('跳过重复文件（去重）')}</span></label>` : ''}<button class="button secondary small" id="upload-add-more" type="button">＋ 继续添加</button></div></div>
          ${state.user && state.features.albums ? `<div id="upload-folder-options" class="upload-folder-options" hidden><label class="upload-folder-check"><input type="checkbox" id="upload-folder-albums"><span>${t('按文件夹结构自动创建相册')}</span></label><span id="upload-folder-summary" class="muted"></span></div>` : ''}
          <ul id="upload-list" class="upload-queue"></ul>
          <details id="upload-options" class="upload-options" hidden>
            <summary>本批上传选项</summary>
            <div class="upload-options-fields">
              <div class="form-grid">
                <div class="field"><label for="upload-title-input">图片标题（可选）</label><input id="upload-title-input" name="title" maxlength="200" placeholder="留空则使用文件名"></div>
                <div class="field"><label for="upload-visibility">可见范围</label><select id="upload-visibility" name="visibility"><option value="public">公开</option><option value="unlisted">仅链接可见</option>${state.user ? '<option value="private">私密</option>' : ''}</select></div>
              </div>
              <div class="field" id="upload-album-field" hidden><label for="upload-album">添加到相册</label><select id="upload-album" name="album_id"><option value="">不添加到相册</option></select><span class="muted form-hint">图片仍受所在相册的访问权限约束。</span></div>
              <div class="field"><label for="upload-description">描述（可选）</label><textarea id="upload-description" name="description" rows="2" maxlength="5000"></textarea></div>
            </div>
          </details>
          <div class="error-box" data-error hidden></div>
          <div id="upload-progress-header" class="upload-progress-header" hidden><span id="upload-phase-badge" class="upload-phase-badge"></span></div>
          <div class="progress-track" id="upload-progress" role="progressbar" aria-label="文件上传进度" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0" hidden><div class="progress-fill"></div></div>
          <p class="upload-progress-status muted" id="upload-status" role="status"></p>
          <div class="upload-resume-controls" id="upload-resume-controls" hidden><span class="muted form-hint">分片进度已保留，再次点击上传可继续。</span><button class="button secondary small" id="upload-resume-cancel" type="button">取消分片任务</button></div>
          ${!state.user ? '<div class="notice upload-guest-notice">访客上传后，请保存一次性删除凭据，离开页面后无法重新查询。</div>' : ''}
          <div class="upload-panel-actions" id="upload-panel-actions" hidden><button class="button primary" id="upload-submit" type="submit">上传</button><button class="button secondary" id="upload-clear" type="button">清空队列</button></div>
        </form>
        <div id="upload-challenge" class="upload-challenge-slot"></div>
        <div id="upload-results"></div>
      </div>`;
    mountUploadMediaControls($('#upload-form', dialog));
    $('.upload-status-icon', dialog).append(svgIcon('upload'));

    // Restore remembered upload defaults (visibility & EXIF mode)
    const visSelect = $('#upload-visibility', dialog);
    if (visSelect && savedDefaults.visibility && [...visSelect.options].some((o) => o.value === savedDefaults.visibility)) {
      visSelect.value = savedDefaults.visibility;
    }
    visSelect?.addEventListener('change', () => {
      preferences.setUploadDefaults({ visibility: visSelect.value });
      refreshUploadDefaultsBadge();
    });

    const exifSelect = $('#upload-exif-mode', dialog);
    if (exifSelect && savedDefaults.exifMode && [...exifSelect.options].some((o) => o.value === savedDefaults.exifMode)) {
      exifSelect.value = savedDefaults.exifMode;
    }
    exifSelect?.addEventListener('change', () => {
      preferences.setUploadDefaults({ exifMode: exifSelect.value });
      refreshUploadDefaultsBadge();
    });

    state.uploadCompressMap = new WeakMap();
    const compressFormatSelect = $('#upload-compress-format', dialog);
    const compressEdgeSelect = $('#upload-compress-max-edge', dialog);
    const compressQualitySelect = $('#upload-compress-quality', dialog);
    syncCompressionSelectOptions(dialog, null);
    if (compressEdgeSelect && savedDefaults.compressMaxEdge && [...compressEdgeSelect.options].some((o) => o.value === savedDefaults.compressMaxEdge)) {
      compressEdgeSelect.value = savedDefaults.compressMaxEdge;
    }
    if (compressQualitySelect && savedDefaults.compressQuality && [...compressQualitySelect.options].some((o) => o.value === savedDefaults.compressQuality)) {
      compressQualitySelect.value = savedDefaults.compressQuality;
    }
    void detectCanvasEncoders().then((encoders) => {
      if (dialog.isConnected && state.uploadGeneration === generation) {
        syncCompressionSelectOptions(dialog, encoders);
        void prepareQueuedFiles();
      }
    });
    const onCompressSettingChange = () => {
      preferences.setUploadDefaults({
        compressFormat: compressFormatSelect?.value || 'original',
        compressMaxEdge: compressEdgeSelect?.value || '0',
        compressQuality: compressQualitySelect?.value || '85',
      });
      void prepareQueuedFiles();
    };
    compressFormatSelect?.addEventListener('change', onCompressSettingChange);
    compressEdgeSelect?.addEventListener('change', onCompressSettingChange);
    compressQualitySelect?.addEventListener('change', onCompressSettingChange);

    $('[data-close]', dialog).addEventListener('click', () => closeUploadDialog(dialog));
    $('#upload-choose', dialog).addEventListener('click', () => $('#upload-files', dialog).click());
    $('#upload-add-more', dialog).addEventListener('click', () => $('#upload-files', dialog).click());
    $('#upload-clear', dialog).addEventListener('click', () => {
      if (state.uploadBusy) return;
      state.uploadFiles = [];
      folderAutoAlbumsTouched = false;
      renderUploadFiles();
    });
    const input = $('#upload-files', dialog);
    input.addEventListener('change', () => {
      addUploadFiles([...input.files]);
      input.value = '';
    });
    const folderBtn = $('#upload-folder-btn', dialog);
    const folderInput = $('#upload-folder-input', dialog);
    if (folderBtn && folderInput) {
      folderBtn.addEventListener('click', () => folderInput.click());
      folderInput.addEventListener('change', () => {
        addUploadFiles([...folderInput.files]);
        folderInput.value = '';
      });
    }
    const folderAlbumsCheckbox = $('#upload-folder-albums', dialog);
    if (folderAlbumsCheckbox) {
      folderAlbumsCheckbox.addEventListener('change', () => {
        folderAutoAlbumsTouched = true;
      });
    }

    const panelBody = $('.upload-panel-body', dialog);
    let panelDragDepth = 0;
    panelBody.addEventListener('dragenter', (event) => {
      if (!hasFileDrag(event)) return;
      event.preventDefault();
      panelDragDepth += 1;
      panelBody.classList.add('dragover');
    });
    panelBody.addEventListener('dragover', (event) => {
      if (hasFileDrag(event)) event.preventDefault();
    });
    panelBody.addEventListener('dragleave', () => {
      panelDragDepth = Math.max(0, panelDragDepth - 1);
      if (!panelDragDepth) panelBody.classList.remove('dragover');
    });
    panelBody.addEventListener('drop', (event) => {
      if (!hasFileDrag(event)) return;
      event.preventDefault();
      event.stopPropagation();
      panelDragDepth = 0;
      panelBody.classList.remove('dragover');
      extractDroppedItems(event.dataTransfer)
        .then(({ files, pathMap }) => addUploadFiles(files, pathMap))
        .catch((error) => notify(error.message, 'error'));
    });

    const metadataContainer = el('div', 'metadata-editor');
    $('.upload-options-fields', dialog).append(metadataContainer);
    state.uploadMetadataEditor = mountEditor({ api, el, features: state.features }, metadataContainer);
    state.uploadMetadataEditor.ready.then(() => {
      if (generation === state.uploadGeneration) {
        state.uploadMetadataLoading = false;
        refreshUploadStatus();
      }
    }).catch((error) => {
      if (generation === state.uploadGeneration) {
        state.uploadMetadataLoading = false;
        state.uploadMetadataFailed = true;
        errorArea($('#upload-form', dialog), error);
        refreshUploadStatus();
      }
    });

    $('#upload-form', dialog).addEventListener('submit', submitUpload);
    mountRemoteUpload(dialog);
    mountUploadChallenge(dialog, generation);
    if (state.user) void refreshUploadQuotaBanner(dialog, generation, actor);
    $('#upload-resume-cancel', dialog).addEventListener('click', cancelCurrentResume);
    addUploadFiles(initialFiles, initialPathMap);
    document.body.classList.add('upload-open');
    showDialog(dialog);

    if (state.uploadAlbumsLoading) {
      try {
        const { items } = await api('/api/albums?scope=mine', { cache: false });
        if (!dialog.open || state.uploadGeneration !== generation || (state.user?.id ?? null) !== actor || !$('#upload-album', dialog)) return;
        const select = $('#upload-album', dialog);
        for (const album of items) {
          const option = el('option', '', `${album.title} · ${albumPrivacyLabel(album)}`);
          option.value = album.id;
          select.append(option);
        }
        $('#upload-album-field', dialog).hidden = false;
        if (targetAlbum) {
          if (!items.some((album) => album.id === targetAlbum)) throw new Error('当前相册不可用于上传，请关闭后重试。');
          select.value = targetAlbum;
          $('#upload-options', dialog).open = true;
        } else if (savedDefaults.albumId) {
          if (items.some((album) => album.id === savedDefaults.albumId)) {
            select.value = savedDefaults.albumId;
          } else {
            // Remembered album no longer exists; reset gracefully.
            preferences.setUploadDefaults({ albumId: null });
          }
        }
        select.addEventListener('change', () => {
          preferences.setUploadDefaults({ albumId: select.value || null });
          refreshUploadDefaultsBadge();
        });
      } catch (error) {
        if (dialog.open && state.uploadGeneration === generation && (state.user?.id ?? null) === actor) {
          state.uploadAlbumFailed = true;
          errorArea($('#upload-form', dialog), new Error(`未能读取相册，请关闭上传面板后重试：${error.message}`));
        }
      } finally {
        if (state.uploadGeneration === generation) {
          state.uploadAlbumsLoading = false;
          refreshUploadStatus();
        }
      }
    }
  }

  function moveQueueItem(fromIndex, toIndex, focusButtonClass = null) {
    if (state.uploadBusy) return;
    const len = state.uploadFiles.length;
    if (fromIndex < 0 || fromIndex >= len || toIndex < 0 || toIndex >= len || fromIndex === toIndex) return;
    const [moved] = state.uploadFiles.splice(fromIndex, 1);
    state.uploadFiles.splice(toIndex, 0, moved);
    renderUploadFiles();
    if (focusButtonClass) {
      const targetCard = $$('#upload-list .upload-queue-item')[toIndex];
      const preferred = targetCard?.querySelector(`.${focusButtonClass}:not(:disabled)`);
      const fallback = targetCard?.querySelector('.upload-move-up:not(:disabled), .upload-move-down:not(:disabled)');
      (preferred || fallback)?.focus({ preventScroll: true });
    }
  }

  function renderUploadFiles() {
    const list = $('#upload-list');
    if (!list) return;
    if (state.chunkResume && !state.uploadFiles.some((f) => f === state.chunkResume.file || effectiveUploadFile(f) === state.chunkResume.file)) {
      state.chunkResume = null;
    }
    for (const [file, url] of state.previewUrls) {
      if (!state.uploadFiles.includes(file)) {
        URL.revokeObjectURL(url);
        state.previewUrls.delete(file);
      }
    }
    list.replaceChildren();
    state.uploadFiles.forEach((file, index) => {
      const entry = state.uploadCompressMap?.get(file);
      const effective = entry?.file || file;
      const item = el('li', 'upload-queue-item');
      item.dataset.queueIndex = String(index);
      item.draggable = !state.uploadBusy && state.uploadFiles.length > 1;
      if (entry?.unsupported) item.classList.add('is-unsupported');
      if (item.draggable) {
        item.addEventListener('dragstart', (event) => {
          if (state.uploadBusy || event.target.closest('button, input, select, textarea, a')) {
            event.preventDefault();
            return;
          }
          dragQueueIndex = index;
          item.classList.add('is-drag-source');
          try {
            event.dataTransfer.effectAllowed = 'move';
            event.dataTransfer.setData(QUEUE_DRAG_MIME, String(index));
          } catch {}
        });
        item.addEventListener('dragover', (event) => {
          if (dragQueueIndex === null || dragQueueIndex === index) return;
          event.preventDefault();
          event.stopPropagation();
          if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
          item.classList.add('is-drag-over');
        });
        item.addEventListener('dragleave', () => {
          item.classList.remove('is-drag-over');
        });
        item.addEventListener('drop', (event) => {
          if (dragQueueIndex === null) return;
          event.preventDefault();
          event.stopPropagation();
          item.classList.remove('is-drag-over');
          const from = dragQueueIndex;
          dragQueueIndex = null;
          if (from !== index) moveQueueItem(from, index);
        });
        item.addEventListener('dragend', () => {
          dragQueueIndex = null;
          item.classList.remove('is-drag-source');
          $$('#upload-list .upload-queue-item.is-drag-over').forEach((n) => n.classList.remove('is-drag-over'));
        });
      }
      const preview = el('div', 'preview');
      preview.append(el('span', 'upload-file-index', String(index + 1).padStart(2, '0')));
      const chunkBadge = el('span', 'upload-chunk-badge', t('分片续传'));
      chunkBadge.hidden = !canResumeUpload(state, effective);
      preview.append(chunkBadge);
      if (uploadFileKind(file) === 'video') {
        const placeholder = el('span', 'upload-video-preview');
        placeholder.append(svgIcon('play'), el('span', '', '视频'));
        placeholder.setAttribute('aria-label', file.name + ' · 视频');
        preview.append(placeholder);
      } else {
        const photo = el('img', 'upload-file-preview');
        if (!state.previewUrls.has(file)) state.previewUrls.set(file, URL.createObjectURL(file));
        photo.src = state.previewUrls.get(file);
        photo.alt = file.name;
        photo.decoding = 'async';
        photo.onerror = () => {
          if (!photo.isConnected) return;
          const fallback = el('span', 'upload-video-preview upload-heic-preview');
          fallback.append(svgIcon('image'), el('span', '', isHeicFile(file) ? 'HEIC' : t('预览不可用')));
          photo.replaceWith(fallback);
        };
        preview.append(photo);
      }
      const info = el('div', 'info');
      const fileName = el('strong', 'upload-file-name', file.name);
      fileName.title = file.name;
      info.append(fileName);
      const folderSegs = getFolderSegments(file);
      if (folderSegs.length > 0) {
        const folderLabel = folderSegs.join(' / ');
        const folderTag = el('span', 'upload-folder-path', folderLabel);
        folderTag.title = folderLabel;
        info.append(folderTag);
      }
      const metaText = entry
        ? formatCompressionSummary(entry, bytes, t)
        : (uploadFileKind(file) === 'video' ? `${t('视频')} · ` : '') + bytes(file.size);
      const meta = el('span', 'muted upload-card-compression', metaText);
      if (entry?.status === 'compressed' && entry.processedSize < entry.originalSize) meta.classList.add('is-savings');
      if (entry?.unsupported) meta.classList.add('is-warning');
      const cardStatus = el('span', 'upload-card-status muted');
      info.append(meta, cardStatus);

      if (isEditableRasterFile(file)) {
        const cardActions = el('div', 'upload-card-actions');
        const editBtn = makeButton(t('编辑 / 打码'), 'secondary small upload-edit-btn', async () => {
          if (state.uploadBusy) return;
          const result = await openImageEditor({
            source: file,
            filename: file.name,
            mime: file.type,
            mode: 'replace',
            title: t('编辑 / 打码'),
            confirmLabel: t('保存修改'),
            t,
            el,
          });
          if (!result || !result.file) return;
          const idx = state.uploadFiles.indexOf(file);
          if (idx < 0) return;
          const relPath = getRelativePath(file);
          if (relPath) setRelativePath(result.file, relPath);
          const oldPreview = state.previewUrls.get(file);
          if (oldPreview) {
            URL.revokeObjectURL(oldPreview);
            state.previewUrls.delete(file);
          }
          state.uploadCompressMap?.delete(file);
          state.uploadFiles[idx] = result.file;
          renderUploadFiles();
          void prepareQueuedFiles();
          notify(t('图片编辑已应用'));
        });
        editBtn.setAttribute('aria-label', `${t('编辑 / 打码')}：${file.name}`);
        editBtn.disabled = state.uploadBusy;
        cardActions.append(editBtn);
        info.append(cardActions);
      }

      const cardProgress = el('div', 'upload-card-progress');
      cardProgress.hidden = true;
      cardProgress.append(el('div', 'upload-card-progress-fill'));

      const reorderControls = el('div', 'upload-reorder-controls');
      const moveUp = makeButton('↑', 'ghost small upload-move-up', () => moveQueueItem(index, index - 1, 'upload-move-up'));
      moveUp.title = t('上移');
      moveUp.setAttribute('aria-label', `${t('上移')}：${file.name}`);
      moveUp.disabled = state.uploadBusy || index === 0;
      const moveDown = makeButton('↓', 'ghost small upload-move-down', () => moveQueueItem(index, index + 1, 'upload-move-down'));
      moveDown.title = t('下移');
      moveDown.setAttribute('aria-label', `${t('下移')}：${file.name}`);
      moveDown.disabled = state.uploadBusy || index === state.uploadFiles.length - 1;
      reorderControls.append(moveUp, moveDown);

      const remove = makeButton('移除', 'ghost small remove', () => {
        const restoreFocus = document.activeElement === remove;
        state.uploadFiles.splice(index, 1);
        renderUploadFiles();
        if (restoreFocus) {
          const remaining = $$('#upload-list .remove');
          (remaining[Math.min(index, remaining.length - 1)] || $('#upload-choose'))?.focus({ preventScroll: true });
        }
      });
      remove.setAttribute('aria-label', `移除文件：${file.name}`);
      remove.disabled = state.uploadBusy;
      const footerActions = el('div', 'upload-queue-controls');
      footerActions.append(reorderControls, remove);
      item.append(preview, info, cardProgress, footerActions);
      list.append(item);
    });
    refreshUploadStatus();
  }

  function xhrUpload(formData, onProgress) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', '/api/images');
      xhr.setRequestHeader('X-CSRF-Token', state.csrf);
      xhr.setRequestHeader('Accept', 'application/json');
      xhr.responseType = 'json';
      xhr.upload.addEventListener('progress', (event) => {
        if (event.lengthComputable) onProgress(Math.round((event.loaded * 100) / event.total));
      });
      xhr.addEventListener('load', () => {
        const data = xhr.response;
        if (xhr.status >= 200 && xhr.status < 300 && data) {
          invalidateViewCache();
          resolve(data);
        } else {
          if (xhr.status === 451) requestAccessConsent();
          reject(new ApiError(data?.error?.message || `上传失败（${xhr.status}）`, xhr.status));
        }
      });
      xhr.addEventListener('error', () => reject(new Error('上传连接中断，请重试。')));
      xhr.send(formData);
    });
  }

  function mountRemoteUpload(dialog) {
    if (!state.features.remote_uploads) return;
    const details = el('details', 'upload-url-section');
    details.id = 'upload-url-section';
    const summary = el('summary', '', '从网址上传');
    details.append(summary);
    const form = el('form', 'upload-url-form');
    form.id = 'upload-url-form';
    const field = el('div', 'field');
    const label = el('label', '', '图片网址');
    label.htmlFor = 'upload-url-input';
    const input = el('input');
    input.id = 'upload-url-input';
    input.name = 'url';
    input.type = 'url';
    input.required = true;
    input.maxLength = 2048;
    input.autocomplete = 'url';
    input.placeholder = 'https://example.com/image.jpg';
    field.append(label, input);
    const hint = el('p', 'muted form-hint', '仅支持可公开访问的 HTTP 或 HTTPS 图片地址。标题、相册和可见范围沿用上方的本批上传选项。');
    const error = el('div', 'error-box');
    error.dataset.error = '';
    error.hidden = true;
    error.setAttribute('role', 'alert');
    const status = el('p', 'muted form-hint');
    status.id = 'upload-url-status';
    status.setAttribute('role', 'status');
    const submit = el('button', 'button primary', '上传网址图片');
    submit.id = 'upload-url-submit';
    submit.type = 'submit';
    form.append(field, hint, error, status, submit);
    details.append(form);
    $('#upload-results', dialog).before(details);
    dialog.classList.add('has-remote-upload');
    details.addEventListener('toggle', () => { refreshUploadStatus(); });
    form.addEventListener('submit', submitRemoteUpload);
  }

  function persistDefaultsFromForm(form) {
    const dialog = $('#upload-dialog');
    const patch = {
      visibility: $('#upload-visibility', form)?.value || '',
      exifMode: $('#upload-exif-mode', form)?.value || '',
      compressFormat: $('#upload-compress-format', dialog || form)?.value || 'original',
      compressMaxEdge: $('#upload-compress-max-edge', dialog || form)?.value || '0',
      compressQuality: $('#upload-compress-quality', dialog || form)?.value || '85',
    };
    const albumSelect = $('#upload-album', form);
    if (albumSelect && !$('#upload-album-field', form)?.hidden) {
      patch.albumId = albumSelect.value || null;
    }
    preferences.setUploadDefaults(patch);
  }

  async function submitRemoteUpload(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const dialog = $('#upload-dialog');
    const fileForm = $('#upload-form', dialog);
    if (state.uploadBusy || state.uploadAlbumsLoading || state.uploadAlbumFailed || state.uploadMetadataLoading || state.uploadMetadataFailed || !canUpload()) return;
    if (!form.reportValidity() || !fileForm.reportValidity()) return;
    $('[data-error]', form).hidden = true;
    const actor = state.user?.id ?? null;
    const generation = state.uploadGeneration;
    let payload;
    try {
      const url = new URL(form.elements.url.value.trim());
      if (!['http:', 'https:'].includes(url.protocol)) throw new Error('请填写 HTTP 或 HTTPS 图片网址。');
      payload = Object.fromEntries(new FormData(fileForm));
      delete payload.tags;
      delete payload.category_id;
      Object.assign(payload, state.uploadMetadataEditor?.read() || {}, uploadMediaValues(fileForm), { url: url.href });
      if (!payload.album_id) delete payload.album_id;
    } catch (error) {
      errorArea(form, error);
      return;
    }
    const controls = $$('input,select,textarea,button', dialog).map((node) => [node, node.disabled]);
    state.uploadBusy = true;
    state.uploadSource = 'url';
    for (const [node] of controls) node.disabled = true;
    $('#upload-url-status', form).textContent = '正在获取图片并生成预览…';
    refreshUploadStatus();
    try {
      const captchaToken = await requestUploadCaptchaToken();
      if (captchaToken) payload.captcha_token = captchaToken;
      if (!dialog.open || generation !== state.uploadGeneration || (state.user?.id ?? null) !== actor) return;
      const result = await api('/api/images/from-url', { method: 'POST', body: payload });
      if (!dialog.open || generation !== state.uploadGeneration || (state.user?.id ?? null) !== actor) return;
      persistDefaultsFromForm(fileForm);
      state.uploadResults = result.items || [];
      Object.entries(result.delete_tokens || {}).forEach(([id, token]) => state.deleteTokens.set(id, token));
      renderUploadResults(result);
      state.uploadRefreshPending = true;
      form.reset();
      $('#upload-url-status', form).textContent = '网址图片已上传，下方可取得分享与嵌入代码。';
      notify('网址图片上传完成');
    } catch (error) {
      if (form.isConnected && generation === state.uploadGeneration) {
        errorArea(form, error);
        $('#upload-url-status', form).textContent = '网址图片未上传，请检查地址后重试。';
      }
    } finally {
      state.uploadChallenge?.reset();
      state.uploadBusy = false;
      state.uploadSource = null;
      for (const [node, disabled] of controls) if (node.isConnected) node.disabled = disabled;
      refreshUploadStatus();
      if (state.user && dialog.open) void refreshUploadQuotaBanner(dialog, generation, actor);
    }
  }

  async function refreshUploadQuotaBanner(dialog, generation, actor) {
    const slot = $('#upload-quota-slot', dialog);
    if (!slot || !state.user) return;
    try {
      const [{ quota }, { buildQuotaMeterNode }] = await Promise.all([
        api('/api/account/storage', { cache: false }),
        import('./storage-ui.js'),
      ]);
      if (!dialog.open || state.uploadGeneration !== generation || (state.user?.id ?? null) !== actor || !slot.isConnected) return;
      if (!quota) { slot.hidden = true; return; }
      slot.replaceChildren(buildQuotaMeterNode(uiContext(), quota, { compact: true }));
      slot.hidden = false;
    } catch {
      if (slot.isConnected) slot.hidden = true;
    }
  }

  function setProgressPhase(form, phase, percent = 0, text = '') {
    const header = $('#upload-progress-header', form);
    const badge = $('#upload-phase-badge', form);
    const progress = $('#upload-progress', form);
    const status = $('#upload-status', form);
    if (!progress || !status) return;
    if (header) header.hidden = phase === 'hidden';
    if (badge) {
      badge.dataset.phase = phase;
      badge.textContent = phase === 'transfer' ? `${t('传输中')} ${percent}%`
        : phase === 'processing' ? t('服务端处理中')
          : phase === 'complete' ? t('上传完成')
            : phase === 'paused' ? t('已暂停')
              : phase === 'checking' ? t('校验中') : '';
    }
    if (text) status.textContent = text;
  }

  async function submitUpload(event) {
    event.preventDefault();
    const form = event.currentTarget;
    if (state.uploadBusy || state.uploadAlbumsLoading || state.uploadAlbumFailed || state.uploadMetadataLoading || state.uploadMetadataFailed) return;
    $('[data-error]', form).hidden = true;
    if (!state.uploadFiles.length) {
      errorArea(form, new Error('请先选择至少一个文件。'));
      return;
    }
    if (state.uploadFiles.length > state.limits.max_batch) {
      errorArea(form, new Error(`每批最多上传 ${state.limits.max_batch} 个文件。`));
      return;
    }
    await prepareQueuedFiles();
    const preparedFiles = state.uploadFiles.map((file) => effectiveUploadFile(file));
    const unsupportedItem = state.uploadFiles
      .map((file) => state.uploadCompressMap?.get(file))
      .find((entry) => entry?.unsupported);
    if (unsupportedItem) {
      errorArea(form, new Error(unsupportedItem.error || '队列中包含当前环境不支持的 HEIC/HEIF 文件，请先移除或转换格式。'));
      return;
    }
    const oversized = preparedFiles.find((file) => file.size > state.limits.max_upload_bytes);
    if (oversized) {
      errorArea(form, new Error(`“${oversized.name}”超过单张大小上限。`));
      return;
    }
    let metadata = {};
    try {
      metadata = state.uploadMetadataEditor?.read() || {};
    } catch (error) {
      errorArea(form, error);
      return;
    }
    const useFolderAlbums = Boolean(
      state.user
      && state.features.albums
      && $('#upload-folder-albums', form)?.checked
      && state.uploadFiles.some((f) => getFolderSegments(f).length > 0),
    );
    const baseFormEntries = [...new FormData(form).entries()];
    const baseMediaValues = uploadMediaValues(form);
    const buildBatchData = (batchFiles, albumIdOverride = undefined) => {
      const fd = new FormData();
      for (const [key, value] of baseFormEntries) {
        if (key === 'tags' || key === 'category_id' || key === 'files[]') continue;
        fd.append(key, value);
      }
      batchFiles.forEach((f) => fd.append('files[]', f));
      for (const [key, value] of Object.entries(baseMediaValues)) fd.set(key, String(value));
      const effectiveAlbum = albumIdOverride === undefined ? fd.get('album_id') : albumIdOverride;
      if (effectiveAlbum) fd.set('album_id', effectiveAlbum);
      else fd.delete('album_id');
      if (metadata.tags?.length) metadata.tags.forEach((tag) => fd.append('tags[]', tag));
      if (metadata.category_id) fd.set('category_id', metadata.category_id);
      return fd;
    };

    state.uploadBusy = true;
    state.uploadSource = 'files';
    $$('input,select,textarea,button,summary', form).forEach((node) => { if ('disabled' in node) node.disabled = true; });
    const progress = $('#upload-progress', form);
    $('.progress-fill', progress).style.width = '0%';
    progress.hidden = false;
    progress.setAttribute('aria-valuenow', '0');
    progress.setAttribute('aria-valuetext', '正在传输文件');
    progress.classList.remove('is-processing');
    setProgressPhase(form, 'transfer', 0, '正在上传 0%');
    updateQueueCardsProgress('transfer', 0);
    refreshUploadStatus();

    let succeededOrigFiles = new Set();
    try {
      const preflightEnabled = Boolean(
        state.user
        && globalThis.crypto?.subtle
        && $('#upload-preflight-dedupe', form)?.checked,
      );
      const reusedByIndex = new Map();
      const pendingIndices = [];
      const queueCards = $$('#upload-list .upload-queue-item', form);

      if (preflightEnabled) {
        setProgressPhase(form, 'checking', 0, t('正在计算文件指纹并执行秒传预检…'));
        const hashEntries = [];
        for (let idx = 0; idx < preparedFiles.length; idx++) {
          const candidate = preparedFiles[idx];
          if (candidate.size >= 1 && candidate.size <= PREFLIGHT_MAX_HASH_BYTES) {
            const sha256 = await computeFileSha256(candidate);
            hashEntries.push({ idx, sha256, size: candidate.size });
          }
        }
        const matchByHash = {};
        for (let offset = 0; offset < hashEntries.length; offset += 50) {
          const batch = hashEntries.slice(offset, offset + 50);
          const preflightRes = await api('/api/uploads/preflight', {
            method: 'POST',
            body: { hashes: batch.map((e) => ({ sha256: e.sha256, size: e.size })) },
          });
          Object.assign(matchByHash, preflightRes?.matches || {});
        }
        const hashByIndex = new Map(hashEntries.map((e) => [e.idx, e.sha256]));
        for (let idx = 0; idx < preparedFiles.length; idx++) {
          const hash = hashByIndex.get(idx);
          const matched = hash ? matchByHash[hash] : null;
          if (matched && matched.id) {
            reusedByIndex.set(idx, { ...matched, duplicate_reused: true, preflight_reused: true });
            const card = queueCards[idx];
            if (card) {
              card.classList.add('is-preflight-skipped');
              card.classList.remove('is-transferring', 'is-processing');
              const statusNode = $('.upload-card-status', card);
              if (statusNode) statusNode.textContent = t('秒传复用（已存在 · 节省 100% 流量）');
              const cardBar = $('.upload-card-progress', card);
              if (cardBar) cardBar.hidden = true;
            }
          } else {
            pendingIndices.push(idx);
          }
        }
      } else {
        for (let idx = 0; idx < preparedFiles.length; idx++) pendingIndices.push(idx);
      }

      if (pendingIndices.length === 0 && reusedByIndex.size > 0) {
        const orderedReused = state.uploadFiles
          .map((_, idx) => reusedByIndex.get(idx))
          .filter(Boolean);
        $('.progress-fill', progress).style.width = '100%';
        progress.setAttribute('aria-valuenow', '100');
        progress.setAttribute('aria-valuetext', t('秒传复用完成'));
        progress.classList.remove('is-processing');
        persistDefaultsFromForm(form);
        state.uploadResults = orderedReused;
        state.uploadFiles = [];
        folderAutoAlbumsTouched = false;
        renderUploadFiles();
        renderUploadResults({ items: orderedReused, delete_tokens: {} });
        state.uploadRefreshPending = true;
        setProgressPhase(form, 'complete', 100, `${t('秒传复用完成 · 零字节上传')} (${orderedReused.length})`);
        notify(`${t('秒传复用')} ${orderedReused.length} ${t('个文件，已跳过重复传输')}`);
        return;
      }

      const activeOrigFiles = pendingIndices.map((idx) => state.uploadFiles[idx]);
      const activePreparedFiles = pendingIndices.map((idx) => preparedFiles[idx]);
      const activeUseFolderAlbums = Boolean(
        useFolderAlbums && activeOrigFiles.some((f) => getFolderSegments(f).length > 0),
      );

      let announced = -1;
      const updateProgressUI = (value) => {
        const percent = Math.max(0, Math.min(100, Math.round(Number(value) || 0)));
        $('.progress-fill', progress).style.width = `${percent}%`;
        progress.classList.toggle('is-processing', percent === 100);
        if (percent < 100) {
          progress.setAttribute('aria-valuenow', String(percent));
          progress.setAttribute('aria-valuetext', `已传输 ${percent}%`);
          updateQueueCardsProgress('transfer', percent);
          const step = Math.floor(percent / 10) * 10;
          if (step !== announced) {
            announced = step;
            setProgressPhase(form, 'transfer', percent, `正在上传 ${step}%`);
          } else {
            const badge = $('#upload-phase-badge', form);
            if (badge) badge.textContent = `${t('传输中')} ${percent}%`;
          }
        } else {
          progress.removeAttribute('aria-valuenow');
          progress.setAttribute('aria-valuetext', '文件已传输，正在生成预览');
          updateQueueCardsProgress('processing', 100);
          if (announced !== 100) {
            announced = 100;
            setProgressPhase(form, 'processing', 100, '传输完成，服务端正在处理与生成预览…');
          }
        }
      };

      let result;
      let createdAlbumCount = 0;
      if (activeUseFolderAlbums) {
        setProgressPhase(form, 'checking', 0, t('正在创建嵌套相册…'));
        const { items: ownedAlbums } = await api('/api/albums?scope=mine', { cache: false });
        const byId = new Map();
        const childKeyMap = new Map();
        for (const alb of ownedAlbums || []) {
          byId.set(alb.id, alb);
          childKeyMap.set(albumLookupKey(alb.parent_id || null, alb.title), alb.id);
        }
        const baseAlbumId = $('#upload-album', form)?.value || null;
        const baseDepth = baseAlbumId ? computeAlbumDepth(baseAlbumId, byId) : 0;
        const maxRelDepth = Math.max(0, Math.min(FOLDER_MAX_DEPTH, ALBUM_TREE_MAX_DEPTH - baseDepth));
        const vis = $('#upload-visibility', form)?.value || 'public';

        const groups = new Map();
        activeOrigFiles.forEach((origFile, idx) => {
          const segs = getFolderSegments(origFile).slice(0, maxRelDepth);
          const key = segs.join('\0');
          if (!groups.has(key)) groups.set(key, { segs, origFiles: [], files: [], albumId: baseAlbumId });
          const g = groups.get(key);
          g.origFiles.push(origFile);
          g.files.push(activePreparedFiles[idx]);
        });

        for (const group of groups.values()) {
          let parentId = baseAlbumId;
          for (const seg of group.segs) {
            const k = albumLookupKey(parentId, seg);
            if (childKeyMap.has(k)) {
              parentId = childKeyMap.get(k);
              continue;
            }
            if (createdAlbumCount >= FOLDER_MAX_AUTO_ALBUMS) {
              throw new Error(t('单批最多自动创建 20 个相册，请分批上传或手动整理。'));
            }
            const created = await api('/api/albums', {
              method: 'POST',
              body: { title: seg.slice(0, 200), parent_id: parentId || null, visibility: vis },
            });
            const alb = created.album;
            byId.set(alb.id, alb);
            childKeyMap.set(k, alb.id);
            parentId = alb.id;
            createdAlbumCount += 1;
          }
          group.albumId = parentId;
        }

        const allItems = [];
        const allTokens = {};
        let uploadedCount = 0;
        const totalFiles = activePreparedFiles.length;
        for (const group of groups.values()) {
          const batchData = buildBatchData(group.files, group.albumId);
          const onGroupProgress = (groupPct) => {
            const scaled = Math.round(((uploadedCount + (Math.max(0, Math.min(100, Number(groupPct) || 0)) / 100) * group.files.length) / Math.max(1, totalFiles)) * 100);
            updateProgressUI(scaled);
          };
          const first = group.files[0];
          const chunked = group.files.length === 1 && canResumeUpload(state, first);
          if (!chunked) {
            const captchaToken = await requestUploadCaptchaToken();
            if (captchaToken) batchData.set('captcha_token', captchaToken);
          }
          const groupResult = chunked
            ? await resumableUpload(chunkContext(first), first, batchData, onGroupProgress)
            : await xhrUpload(batchData, onGroupProgress);
          allItems.push(...(groupResult.items || []));
          Object.assign(allTokens, groupResult.delete_tokens || {});
          group.origFiles.forEach((f) => succeededOrigFiles.add(f));
          uploadedCount += group.files.length;
        }
        result = { items: allItems, delete_tokens: allTokens };
      } else {
        const batchData = buildBatchData(activePreparedFiles);
        const file = activePreparedFiles[0];
        const chunked = activePreparedFiles.length === 1 && canResumeUpload(state, file);
        if (!chunked) {
          const captchaToken = await requestUploadCaptchaToken();
          if (captchaToken) batchData.set('captcha_token', captchaToken);
        }
        result = chunked
          ? await resumableUpload(chunkContext(file), file, batchData, updateProgressUI)
          : await xhrUpload(batchData, updateProgressUI);
      }

      if (reusedByIndex.size > 0) {
        const uploadedItems = result.items || [];
        let cursor = 0;
        const ordered = [];
        for (let idx = 0; idx < state.uploadFiles.length; idx++) {
          if (reusedByIndex.has(idx)) ordered.push(reusedByIndex.get(idx));
          else if (cursor < uploadedItems.length) ordered.push(uploadedItems[cursor++]);
        }
        while (cursor < uploadedItems.length) ordered.push(uploadedItems[cursor++]);
        result = { items: ordered, delete_tokens: result.delete_tokens || {} };
      }

      progress.setAttribute('aria-valuenow', '100');
      progress.setAttribute('aria-valuetext', '上传完成');
      progress.classList.remove('is-processing');
      persistDefaultsFromForm(form);
      state.uploadResults = result.items || [];
      Object.entries(result.delete_tokens || {}).forEach(([id, token]) => state.deleteTokens.set(id, token));
      state.uploadFiles = [];
      folderAutoAlbumsTouched = false;
      renderUploadFiles();
      renderUploadResults(result);
      state.uploadRefreshPending = true;
      setProgressPhase(form, 'complete', 100, `已完成 ${state.uploadResults.length} 个文件上传`);
      notify(createdAlbumCount > 0 ? `${t('上传完成')} · ${t('已自动创建相册')} (${createdAlbumCount})` : '上传完成');
    } catch (error) {
      if (succeededOrigFiles.size > 0) {
        state.uploadFiles = state.uploadFiles.filter((f) => !succeededOrigFiles.has(f));
        renderUploadFiles();
      }
      progress.classList.remove('is-processing');
      progress.setAttribute('aria-valuetext', '上传已暂停或未完成，请查看提示');
      errorArea(form, error);
      updateQueueCardsProgress(state.chunkResume ? 'paused' : 'idle');
      setProgressPhase(
        form,
        'paused',
        0,
        state.chunkResume ? '上传暂停，分片进度已保留。再次点击上传可继续。' : '上传未完成，请检查后重试。',
      );
    } finally {
      state.uploadChallenge?.reset();
      state.uploadBusy = false;
      $$('input,select,textarea,button', form).forEach((node) => { node.disabled = false; });
      refreshUploadStatus();
      const dialog = $('#upload-dialog');
      if (state.user && dialog?.open) void refreshUploadQuotaBanner(dialog, state.uploadGeneration, state.user?.id ?? null);
    }
  }

  function mountUploadChallenge(dialog, generation, force = false) {
    const version = state.routeVersion;
    if (!force && state.uploadChallengeGeneration === generation && state.uploadChallengeVersion === version && state.uploadChallengeReady) {
      return state.uploadChallengeReady;
    }
    const attempt = state.uploadChallengeAttempt = (state.uploadChallengeAttempt || 0) + 1;
    state.uploadChallenge?.destroy();
    state.uploadChallenge = null;
    state.uploadChallengeError = null;
    state.uploadChallengeVersion = version;
    state.uploadChallengeGeneration = generation;
    const slot = $('#upload-challenge', dialog);
    slot.replaceChildren();
    const active = () => state.uploadGeneration === generation && state.uploadChallengeVersion === version && state.routeVersion === version && state.uploadChallengeAttempt === attempt && slot.isConnected;
    state.uploadChallengeReady = mountChallenge(uiContext(), slot, 'upload').then((value) => {
      if (!active()) { value.destroy(); return null; }
      state.uploadChallenge = value;
      if (force) { slot.tabIndex = -1; slot.focus({ preventScroll: true }); }
      return value;
    }).catch((error) => {
      if (!active()) return null;
      state.uploadChallengeError = error;
      if (dialog.open) errorArea($('#upload-form', dialog), error);
      const retry = makeButton('重新加载安全验证', 'secondary small', () => {
        if (state.uploadBusy || !active()) return;
        retry.disabled = true;
        const errorBox = $('[data-error]', dialog);
        if (errorBox?.textContent === error.message) errorBox.hidden = true;
        mountUploadChallenge(dialog, generation, true);
      });
      slot.append(retry);
      return null;
    });
    return state.uploadChallengeReady;
  }

  async function requestUploadCaptchaToken() {
    const challenge = await state.uploadChallengeReady;
    if (state.uploadChallengeError) throw state.uploadChallengeError;
    return challenge ? await challenge.token() : '';
  }

  function chunkContext(file) {
    return {
      state,
      api,
      requestCaptchaToken: requestUploadCaptchaToken,
      onResumeChanged: (record) => {
        state.chunkResume = record ? { ...record, file } : null;
        refreshUploadStatus();
      },
      onStatus: (message) => {
        const status = $('#upload-status');
        if (status) status.textContent = message;
        const badge = $('#upload-phase-badge');
        if (badge && /校验|生成预览/.test(message)) {
          badge.dataset.phase = 'processing';
          badge.textContent = t('服务端处理中');
        }
      },
    };
  }

  async function cancelCurrentResume() {
    const record = state.chunkResume;
    const form = $('#upload-form');
    if (!record || state.uploadBusy || record.user_id !== state.user?.id) return;
    const controls = $$('input,select,textarea,button', $('#upload-dialog')).map((node) => [node, node.disabled]);
    state.uploadBusy = true;
    for (const [node] of controls) node.disabled = true;
    refreshUploadStatus();
    try {
      await cancelResumableUpload(chunkContext(record.file), record);
      notify('分片进度已取消，当前文件仍可重新上传。');
      $('#upload-status', form).textContent = '可重新上传当前文件。';
      updateQueueCardsProgress('idle');
    } catch (error) {
      if (form.isConnected) errorArea(form, error);
    } finally {
      state.uploadBusy = false;
      for (const [node, disabled] of controls) if (node.isConnected) node.disabled = disabled;
      refreshUploadStatus();
    }
  }

  function formatResultsFor(images, formatValue) {
    return images.map((image) => {
      if (formatValue === 'viewer') return image.url_viewer;
      return formatMediaCode(image, formatValue === 'direct' ? 'url' : formatValue, safeShareTitle);
    }).join('\n');
  }

  function syncCopyFormatUI() {
    const root = $('#upload-results');
    if (!root || !state.uploadResults.length) return;
    const activeFmt = preferences.getCopyFormat();
    const activeMeta = copyFormatMeta(activeFmt);
    const primaryBtn = $('.upload-batch-copy-primary', root);
    if (primaryBtn && !primaryBtn.dataset.copyPending) {
      primaryBtn.textContent = batchCopyButtonLabel(activeFmt, t);
      primaryBtn.dataset.copyFormat = activeFmt;
    }
    for (const btn of $$('.upload-batch-format-btn', root)) {
      btn.classList.toggle('active', btn.dataset.copyFormat === activeFmt);
    }
    for (const itemBtn of $$('.upload-item-copy-btn', root)) {
      if (!itemBtn.dataset.copyPending) {
        itemBtn.textContent = `${t('复制')} ${activeMeta.short}`;
      }
    }
    const select = $('#upload-code-format', root);
    const output = $('#upload-code-output', root);
    if (select && output && select.value !== 'viewer') {
      const mapped = activeFmt === 'url' ? 'direct' : activeFmt;
      if (select.value !== mapped) {
        select.value = mapped;
        output.value = formatResultsFor(state.uploadResults, mapped);
      }
    }
  }

  function renderUploadResults(result) {
    const root = $('#upload-results');
    root.replaceChildren();
    const images = result.items || [];
    if (!images.length) return;

    const preferredFormat = preferences.getCopyFormat();
    const preferredMeta = copyFormatMeta(preferredFormat);

    const queue = el('ul', 'upload-queue upload-results-queue');
    for (const image of images) {
      const item = el('li', 'upload-queue-item completed');
      const preview = el('div', 'preview');
      const pendingGuest = image.moderation_status && image.moderation_status !== 'approved' && !image.owned;
      const photo = el('img');
      if (!pendingGuest) {
        photo.src = image.thumb_url || (isVideoMedia(image) ? image.medium_url : image.url);
        photo.alt = image.title || image.filename;
        preview.append(photo);
      } else {
        preview.append(el('span', 'muted', '等待审核'));
      }
      const info = el('div', 'info');
      info.append(
        el('strong', '', image.title || image.filename),
        el('span', 'muted', `${isVideoMedia(image) ? '视频 · ' : ''}${image.width} × ${image.height} · ${bytes(image.size)}`),
      );
      if (image.moderation_status && image.moderation_status !== 'approved') {
        info.append(el('p', 'muted form-hint upload-moderation-status', image.moderation_status === 'pending' ? '待审核 · 审核通过后才会公开' : '未通过审核'));
      }
      if (image.preflight_reused) info.append(el('p', 'muted form-hint upload-preflight-badge', t('秒传复用（已存在 · 节省 100% 流量）')));
      else if (image.duplicate_reused) info.append(el('p', 'muted form-hint', '已找到相同的本人图片，复用原记录。'));
      item.append(preview, info);

      if (!pendingGuest) {
        const cardActions = el('div', 'upload-item-actions');
        const quickCopy = makeButton(`${t('复制')} ${preferredMeta.short}`, 'secondary small upload-item-copy-btn', () => {
          const fmt = preferences.getCopyFormat();
          copyText(formatMediaCode(image, fmt, safeShareTitle), { button: quickCopy });
        });
        const view = makeButton(isVideoMedia(image) ? '查看视频' : '查看图片', 'ghost small', () => {
          closeUploadDialog($('#upload-dialog'));
          navigate(imageViewerPath(image));
        });
        cardActions.append(quickCopy, view);
        item.append(cardActions);
      }

      const token = result.delete_tokens?.[image.id];
      if (token) {
        const credential = el('div', 'notice upload-delete-credential');
        credential.append(
          el('strong', '', '请保存一次性删除凭据'),
          el('code', 'secret-output', `${image.id}:${token}`),
          makeButton('复制删除凭据', 'secondary small', () => copyText(`${image.id}:${token}`)),
        );
        if (/^[a-f0-9]{48}$/.test(token)) {
          const deleteURL = new URL('/image/' + image.id + '/delete/' + token, location.origin).href;
          credential.append(
            makeButton('复制删除链接', 'secondary small', () => copyText(deleteURL)),
            el('p', 'muted form-hint', '删除链接可直接打开确认页，请勿公开分享。'),
          );
        }
        item.append(credential);
      }
      queue.append(item);
    }

    const done = el('div', 'upload-completed-heading');
    done.append(
      el('h3', '', `上传完成 · ${images.length} 个文件`),
      makeButton('继续上传', 'secondary small', () => $('#upload-files').click()),
    );

    const mixedMedia = images.some(isVideoMedia);
    const codeBox = el('section', 'upload-result-codes');
    const heading = el('h3', '', '嵌入代码');
    const select = el('select');
    select.id = 'upload-code-format';
    select.setAttribute('aria-label', '嵌入代码格式');
    for (const [value, label] of [
      ['direct', mixedMedia ? '文件直链' : '图片直链'],
      ['viewer', mixedMedia ? '文件页面' : '图片页面'],
      ['markdown', 'Markdown'],
      ['html', 'HTML'],
      ['bbcode', 'BBCode'],
    ]) {
      const option = el('option', '', label);
      option.value = value;
      select.append(option);
    }
    const output = el('textarea', 'code-output');
    output.id = 'upload-code-output';
    output.readOnly = true;
    output.rows = Math.min(8, images.length + 1);
    output.setAttribute('aria-label', '本批媒体的嵌入代码');
    const updateCodeBox = () => {
      output.value = formatResultsFor(images, select.value);
    };
    select.value = preferredFormat === 'url' ? 'direct' : preferredFormat;
    select.addEventListener('change', updateCodeBox);
    updateCodeBox();

    // Prominent Batch Copy Action Bar (synced with preferences.getCopyFormat)
    const batchBar = el('section', 'upload-batch-copy-bar');
    batchBar.id = 'upload-batch-copy-bar';
    batchBar.setAttribute('aria-label', t('批量复制链接'));

    const batchCopyFormat = (fmt, button) => {
      const text = formatResultsFor(images, fmt === 'url' ? 'direct' : fmt);
      copyText(text, { button });
      select.value = fmt === 'url' ? 'direct' : fmt;
      updateCodeBox();
    };

    const primaryBatchBtn = makeButton(
      batchCopyButtonLabel(preferredFormat, t),
      'primary upload-batch-copy-primary',
      () => batchCopyFormat(preferences.getCopyFormat(), primaryBatchBtn),
    );
    primaryBatchBtn.dataset.copyFormat = preferredFormat;

    const altGroup = el('div', 'upload-batch-copy-formats');
    for (const opt of COPY_FORMAT_OPTIONS) {
      const btn = makeButton(
        shortFormatChipLabel(opt.id, t),
        `secondary small upload-batch-format-btn${opt.id === preferredFormat ? ' active' : ''}`,
        () => {
          preferences.setCopyFormat(opt.id);
          batchCopyFormat(opt.id, btn);
        },
      );
      btn.dataset.copyFormat = opt.id;
      btn.title = batchCopyButtonLabel(opt.id, t);
      altGroup.append(btn);
    }
    batchBar.append(primaryBatchBtn, altGroup);

    const tools = el('div', 'upload-code-tools');
    tools.append(select, makeButton('复制代码', 'secondary small', () => copyText(output.value)));
    codeBox.append(heading, tools, output);
    codeBox.append(el('p', 'muted form-hint', '分享链接仍遵守图片和相册的访问权限，私密链接不会授予他人权限。'));
    if (images.some((image) => image.moderation_status && image.moderation_status !== 'approved')) {
      codeBox.append(el('p', 'notice', '本批包含待审核图片，审核通过前分享链接不会公开显示内容。'));
    }

    root.append(done, batchBar, queue, codeBox);

    if (state.user && state.features.albums) {
      const organize = el('section', 'upload-result-organize');
      organize.id = 'upload-result-organize';
      organize.append(el('span', 'upload-organize-caption', '添加到相册'));
      const actions = el('div', 'action-row');
      const ids = images.map((image) => image.id);
      const create = makeButton('创建相册并添加', 'secondary', () => openAlbumForm(null, { imageIds: ids, onSuccess: ({ album }) => finishUploadNavigation('/album/' + album.id) }));
      create.id = 'upload-create-album';
      const move = makeButton('移动到已有相册', 'secondary', () => openBulkDialog('move', { ids, onSuccess: (_, payload) => finishUploadNavigation(payload.album_id ? '/album/' + payload.album_id : profilePath(state.user.username)) }));
      move.id = 'upload-move-album';
      actions.append(create, move, makeButton('查看我的图片', 'ghost', () => finishUploadNavigation(profilePath(state.user.username))));
      organize.append(actions);
      root.append(organize);
    }
  }

  function finishUploadNavigation(path) {
    state.uploadRefreshPending = false;
    closeUploadDialog($('#upload-dialog'));
    navigate(path);
  }

  return {
    canUpload,
    uploadMimes,
    uploadFileKind,
    uploadAccept,
    refreshUploadLimits,
    releaseUploadPreviews,
    bindGlobalEvents,
    bindFileDrop,
    openUpload,
    renderUploadPage,
    closeUploadDialog,
    confirmDiscardUpload,
    cancelCurrentResume,
    syncCopyFormatUI,
  };
}

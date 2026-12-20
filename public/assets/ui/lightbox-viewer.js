// Dual-pane immersive lightbox & standalone media viewer with zoom/pan, Split Inspector, shortcuts, and swipe gestures.

import { COPY_FORMAT_OPTIONS, copyFormatMeta, formatMediaCode } from './preferences.js';
import { renderMetadataLinks } from '../metadata-ui.js';
import { isEditableRasterImage, openImageEditor } from './image-editor.js';
import { openConfirmModal } from './settings-shell.js';

const ZOOM_MIN = 0.5;
const ZOOM_MAX = 4;
const ZOOM_STEP = 0.25;

function viewerIcon(name) {
  const icons = {
    back: ['m15 18-6-6 6-6'],
    close: ['M18 6 6 18', 'm6 6 12 12'],
    minus: ['M5 12h14'],
    plus: ['M12 5v14', 'M5 12h14'],
    fit: ['M4 9V4h5', 'M20 9V4h-5', 'M4 15v5h5', 'M20 15v5h-5'],
    fullscreen: ['M8 3H5a2 2 0 0 0-2 2v3', 'M21 8V5a2 2 0 0 0-2-2h-3', 'M3 16v3a2 2 0 0 0 2 2h3', 'M16 21h3a2 2 0 0 0 2-2v-3'],
    inspector: ['M3 4h18v16H3z', 'M15 4v16'],
    copy: ['M9 9h11v11H9z', 'M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1'],
    check: ['M20 6 9 17l-5-5'],
    download: ['M12 3v12', 'm7 10 5 5 5-5', 'M4 19h16'],
    prev: ['m15 18-6-6 6-6'],
    next: ['m9 18 6-6-6-6'],
    sparkles: ['m12 3-1.9 5.8a2 2 0 0 1-1.3 1.3L3 12l5.8 1.9a2 2 0 0 1 1.3 1.3L12 21l1.9-5.8a2 2 0 0 1 1.3-1.3L21 12l-5.8-1.9a2 2 0 0 1-1.3-1.3Z'],
    star: ['m12 2 3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2Z'],
    play: ['M6 4l14 8-14 8V4Z'],
  };
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  for (const [k, v] of Object.entries({
    viewBox: '0 0 24 24', width: '16', height: '16', fill: 'none', stroke: 'currentColor',
    'stroke-width': '1.75', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true',
  })) {
    svg.setAttribute(k, v);
  }
  for (const d of icons[name] || icons.copy) {
    const path = document.createElementNS(svg.namespaceURI, 'path');
    path.setAttribute('d', d);
    svg.append(path);
  }
  return svg;
}

const normalizedTags = (value) => {
  const values = String(value).split(/[,，]/u).map((name) => name.trim().normalize('NFKC')).filter(Boolean);
  const seen = new Set();
  return values.filter((name) => {
    const key = name.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};

export function createLightboxViewer({
  state,
  preferences,
  t,
  el,
  $,
  $$,
  api,
  notify,
  bytes,
  dateText,
  privacyName,
  effectivePrivacy,
  isVideoMedia,
  safeShareTitle,
  copyText,
  makeButton,
  routeLink,
  siteTitle,
  stopVideos,
  coverSensitive,
  mountPreviewRecovery,
  appendMediaInformation,
  avatarNode,
  userLabel,
  profilePath,
  imageViewerPath,
  canonicalPath,
  navigationPath,
  navigate,
  renderRoute,
  handlePageError,
  setGalleryContext,
  contextPosition,
  contextPage,
  cloneGalleryContext,
  prefetchViewerBoundary,
  renderImageEdit,
  deleteImage,
  applyLanguage,
  currentLanguage,
  isEditingTarget,
  invalidateViewCache = () => {},
  onRestoreScroll = null,
}) {
  let inspectorCollapsed = false;
  let lastDirection = 0;
  let activeCopyBtn = null;
  let copyTimer = 0;
  let activeInspectorToggle = null;
  let activeZoomApi = null;
  let activeCullingApi = null;
  let activePageEl = null;

  function listingImageId(path) {
    return canonicalPath(String(path || '').split('?')[0], state.site).match(/^\/image\/([a-f0-9]{20})$/)?.[1] || null;
  }

  function syncInspectorState() {
    if (!activePageEl || !activePageEl.isConnected) return;
    activePageEl.classList.toggle('inspector-collapsed', inspectorCollapsed);
    if (activeInspectorToggle && activeInspectorToggle.isConnected) {
      activeInspectorToggle.setAttribute('aria-expanded', String(!inspectorCollapsed));
      activeInspectorToggle.setAttribute('aria-pressed', String(!inspectorCollapsed));
      const label = t(inspectorCollapsed ? '展开信息栏' : '收起信息栏');
      activeInspectorToggle.setAttribute('aria-label', `${label} (i)`);
      activeInspectorToggle.title = `${label} (i)`;
    }
    requestAnimationFrame(() => activeZoomApi?.apply?.());
  }

  function toggleInspector() {
    if (!activePageEl || !activePageEl.isConnected) return;
    inspectorCollapsed = !inspectorCollapsed;
    syncInspectorState();
  }

  function syncQuickCopyUI() {
    const image = state.currentImage;
    if (!image || !activePageEl || !activePageEl.isConnected) return;
    const fmt = preferences.getCopyFormat();
    const meta = copyFormatMeta(fmt);
    const snippet = formatMediaCode(image, fmt, safeShareTitle);
    const copyBtn = $('.inspector-copy-btn', activePageEl);
    if (copyBtn && !copyBtn.dataset.copyPending) {
      const labelSpan = $('.inspector-copy-label', copyBtn);
      if (labelSpan) labelSpan.textContent = `${t('复制')} ${meta.label}`;
      copyBtn.setAttribute('aria-label', `${t('一键复制')} ${meta.label} (c)`);
      copyBtn.title = `${t('一键复制')} ${meta.label} (c)`;
    }
    const preview = $('.inspector-copy-preview', activePageEl);
    if (preview) preview.value = snippet;
    for (const pill of $$('.inspector-format-pill', activePageEl)) {
      const active = pill.dataset.format === fmt;
      pill.classList.toggle('active', active);
      pill.setAttribute('aria-pressed', String(active));
    }
    const embedSelect = $('#image-embed-format', activePageEl);
    if (embedSelect && embedSelect.value !== fmt && ['url', 'markdown', 'html', 'bbcode'].includes(fmt)) {
      embedSelect.value = fmt;
      embedSelect.dispatchEvent(new Event('change'));
    }
  }

  async function triggerQuickCopy() {
    const image = state.currentImage;
    if (!image) return;
    const fmt = preferences.getCopyFormat();
    const snippet = formatMediaCode(image, fmt, safeShareTitle);
    if (!snippet) return;
    const btn = activeCopyBtn?.isConnected ? activeCopyBtn : $('.inspector-copy-btn', activePageEl);
    const ok = await copyText(snippet, { button: btn, manageButtonFeedback: false, showToast: true });
    if (btn && btn.isConnected) {
      clearTimeout(copyTimer);
      btn.classList.remove('copy-complete', 'copy-failed');
      delete btn.dataset.copyPending;
      const iconSlot = $('.inspector-copy-icon', btn);
      const labelSpan = $('.inspector-copy-label', btn);
      if (ok) {
        btn.dataset.copyPending = 'true';
        btn.classList.add('copy-complete');
        if (iconSlot) iconSlot.replaceChildren(viewerIcon('check'));
        if (labelSpan) labelSpan.textContent = t('已复制');
        copyTimer = setTimeout(() => {
          delete btn.dataset.copyPending;
          btn.classList.remove('copy-complete');
          if (iconSlot?.isConnected) iconSlot.replaceChildren(viewerIcon('copy'));
          syncQuickCopyUI();
        }, 1500);
      } else {
        btn.classList.add('copy-failed');
        copyTimer = setTimeout(() => btn.classList.remove('copy-failed'), 1600);
      }
    }
  }

  function restoreListingScroll(saved) {
    if (!saved) return;
    saved.opener?.isConnected && saved.opener.focus?.({ preventScroll: true });
    scrollTo({ top: saved.scroll, behavior: 'auto' });
    requestAnimationFrame(() => {
      if (!state.listingViewer) scrollTo({ top: saved.scroll, behavior: 'auto' });
    });
  }

  function openListingViewer(path, opener = null, { pushHistory = true } = {}) {
    if (state.listingViewer) return showListingImage(path);
    const id = listingImageId(path);
    if (!id) return navigate(path);
    const originPath = !pushHistory && history.state?.originPath ? history.state.originPath : location.pathname + location.search;
    const dialog = el('dialog', 'listing-viewer');
    dialog.id = 'listing-viewer';
    dialog.setAttribute('aria-label', t('图片预览'));
    const saved = {
      dialog,
      originPath,
      title: document.title,
      album: state.album,
      items: [...state.galleryItems],
      context: state.galleryContext,
      scroll: scrollY,
      opener: opener || document.activeElement,
      dirty: false,
      generation: 0,
    };
    state.listingViewer = saved;
    state.imageReturnPath = originPath;
    state.galleryContext = cloneGalleryContext(state.galleryContext);
    state.listingObserver?.disconnect();
    document.body.append(dialog);
    document.body.classList.add('listing-viewer-open');
    dialog.addEventListener('cancel', (event) => {
      event.preventDefault();
      closeListingViewer();
    });
    dialog.addEventListener('click', (event) => {
      if (event.target === dialog) {
        const r = dialog.getBoundingClientRect();
        if (event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom) {
          closeListingViewer();
        }
      }
    });
    if (pushHistory) history.pushState({ listingViewer: true, originPath }, '', navigationPath(path));
    dialog.showModal();
    return showListingImage(path, { replaceHistory: false });
  }

  async function showListingImage(path, { replaceHistory = true } = {}) {
    const saved = state.listingViewer;
    const id = listingImageId(path);
    if (!saved || !id) return;
    const generation = ++saved.generation;
    state.currentImage = null;
    state.viewerCleanup?.(); state.viewerCleanup = null;
    state.panoramaCleanup?.(); state.panoramaCleanup = null;
    state.routeController?.abort();
    state.routeController = new AbortController();
    if (replaceHistory) history.replaceState({ listingViewer: true, originPath: saved.originPath }, '', navigationPath(path));
    try {
      await renderImagePage(id, state.routeVersion, saved.dialog);
      if (state.listingViewer === saved && generation === saved.generation) {
        applyLanguage(saved.dialog, currentLanguage());
      }
    } catch (error) {
      if (error.name !== 'AbortError' && state.listingViewer === saved && generation === saved.generation) {
        const box = el('div', 'empty-state');
        box.append(el('p', '', error.message || '图片暂时无法读取'), makeButton('返回图库', 'secondary', () => closeListingViewer()));
        saved.dialog.replaceChildren(box);
      }
    }
  }

  function closeListingViewer({ fromHistory = false, skipHistory = false, discard = false } = {}) {
    const saved = state.listingViewer;
    if (!saved) return;
    state.listingViewer = null;
    saved.generation++;
    state.viewerCleanup?.(); state.viewerCleanup = null;
    state.panoramaCleanup?.(); state.panoramaCleanup = null;
    state.routeController?.abort();
    state.routeController = new AbortController();
    state.viewerNavigationBusy = false;
    activePageEl = null;
    activeCopyBtn = null;
    activeInspectorToggle = null;
    activeZoomApi = null;
    lastDirection = 0;
    stopVideos(saved.dialog);
    if (saved.dialog.open) saved.dialog.close();
    saved.dialog.remove();
    document.body.classList.remove('listing-viewer-open');
    state.currentImage = null;
    if (discard) {
      state.pendingViewerPop = null;
      $('#view').replaceChildren();
      state.galleryItems = [];
      state.galleryContext = null;
      state.album = null;
      return;
    }
    state.album = saved.album;
    state.galleryItems = saved.items;
    state.galleryContext = saved.dirty ? null : saved.context;
    document.title = saved.title;
    if (!fromHistory && !skipHistory) {
      state.pendingViewerPop = saved;
      history.back();
    } else if (!skipHistory && saved.dirty) {
      onRestoreScroll?.(saved.scroll);
      renderRoute().catch(handlePageError);
    }
    if (!saved.dirty) {
      restoreListingScroll(saved);
      const more = $('#gallery-load-more');
      if (more && !more.disabled) state.listingObserver?.observe(more);
    }
  }

  async function navigateImage(offset) {
    if ($('#image-dialog')?.open || !state.currentImage || state.viewerNavigationBusy) return;
    const current = state.currentImage;
    const version = state.routeVersion;
    const context = state.galleryContext;
    state.viewerNavigationBusy = true;
    context?.notify?.();
    lastDirection = offset > 0 ? 1 : -1;
    try {
      let index = state.galleryItems.findIndex((item) => item.id === current.id);
      let target = state.galleryItems[index + offset];
      if (!target) {
        const position = contextPosition(context, current.id);
        if (!position) return;
        await contextPage(context, position.page + offset, state.routeController.signal);
        if (version !== state.routeVersion || context !== state.galleryContext) return;
        index = state.galleryItems.findIndex((item) => item.id === current.id);
        target = state.galleryItems[index + offset];
      }
      if (version === state.routeVersion && target) {
        await navigate(imageViewerPath(target), { replace: true });
      }
    } catch (error) {
      if (error.name !== 'AbortError' && version === state.routeVersion) {
        notify('下一页图片暂时无法读取，请重试。', 'error');
      }
    } finally {
      state.viewerNavigationBusy = false;
      state.galleryContext?.notify?.();
    }
  }

  function createStageController(page, viewer, stage, photo, image, videoMedia, version) {
    let zoom = 1;
    let panX = 0;
    let panY = 0;
    let fitWidth = Math.max(120, Number(image.width) || 320);
    let fitHeight = Math.max(120, Number(image.height) || 240);
    let isPanoramaActive = false;
    let suppressClickUntil = 0;
    let originalSwapRequested = false;
    const activePointers = new Map();
    let panSession = null;
    let swipeSession = null;
    let pinchSession = null;

    const cleanups = [];
    const listen = (target, name, handler, opts) => {
      target.addEventListener(name, handler, opts);
      cleanups.push(() => target.removeEventListener(name, handler, opts));
    };

    const label = el('span', 'viewer-zoom-label', '—');
    label.setAttribute('aria-live', 'polite');

    const canInteractPhoto = () => !videoMedia && !isPanoramaActive && !viewer.classList.contains('sensitive-covered') && !viewer.classList.contains('image-failed');

    const clampPan = (nx, ny, z = zoom) => {
      if (z <= 1) return { x: 0, y: 0 };
      const stageW = stage.clientWidth || viewer.clientWidth || innerWidth;
      const stageH = stage.clientHeight || viewer.clientHeight || innerHeight;
      const maxX = Math.max(0, (fitWidth * z - stageW) / 2);
      const maxY = Math.max(0, (fitHeight * z - stageH) / 2);
      return {
        x: Math.max(-maxX, Math.min(maxX, nx)),
        y: Math.max(-maxY, Math.min(maxY, ny)),
      };
    };

    const maybeUpgradeOriginal = () => {
      if (videoMedia || isPanoramaActive || originalSwapRequested || !image.url) return;
      if (viewer.classList.contains('sensitive-covered')) return;
      const needsOriginal = zoom > 1.5 || (photo.naturalWidth > 0 && fitWidth * zoom > photo.naturalWidth * 1.05);
      if (!needsOriginal) return;
      let currentHref = '';
      let targetHref = '';
      try {
        currentHref = new URL(photo.currentSrc || photo.src, location.href).href;
        targetHref = new URL(image.url, location.href).href;
      } catch {
        return;
      }
      if (currentHref === targetHref) {
        originalSwapRequested = true;
        photo.dataset.fullresLoaded = '1';
        return;
      }
      originalSwapRequested = true;
      photo.dataset.fullresRequested = '1';
      const loader = new Image();
      loader.decoding = 'async';
      loader.onload = () => {
        if (version !== state.routeVersion || !photo.isConnected || videoMedia || isPanoramaActive) return;
        photo.src = image.url;
        photo.dataset.fullresLoaded = '1';
      };
      loader.src = image.url;
    };

    const applyTransform = () => {
      if (videoMedia || isPanoramaActive) {
        photo.style.transform = '';
        stage.classList.remove('zoomed', 'is-fit');
        return;
      }
      const clamped = clampPan(panX, panY, zoom);
      panX = clamped.x;
      panY = clamped.y;
      if (zoom === 1 && panX === 0 && panY === 0) {
        photo.style.transform = '';
      } else {
        photo.style.transform = `translate3d(${panX.toFixed(1)}px, ${panY.toFixed(1)}px, 0) scale(${zoom})`;
      }
      const isZoomed = zoom > 1.01;
      stage.classList.toggle('zoomed', isZoomed);
      stage.classList.toggle('is-fit', !isZoomed && !viewer.classList.contains('sensitive-covered'));
      label.textContent = `${Math.max(1, Math.round((fitWidth * zoom) / Math.max(1, image.width) * 100))}%`;
      maybeUpgradeOriginal();
    };

    const applyLayout = () => {
      if (version !== state.routeVersion || !stage.isConnected || videoMedia || isPanoramaActive) return;
      const ratio = Math.max(0.05, Number(image.width) / Math.max(1, Number(image.height)));
      const stageW = stage.clientWidth || viewer.clientWidth || innerWidth;
      const stageH = stage.clientHeight > 0 ? stage.clientHeight : (viewer.clientHeight > 0 ? viewer.clientHeight - 16 : innerHeight - 180);
      const mobile = matchMedia('(max-width: 767px)').matches;
      const padX = mobile ? 16 : 48;
      const padY = mobile ? 16 : 32;
      const availW = Math.max(120, stageW - padX);
      const availH = Math.max(120, stageH - padY);
      fitWidth = Math.min(Number(image.width) || availW, availW, availH * ratio);
      fitHeight = fitWidth / ratio;
      photo.style.width = `${Math.round(fitWidth)}px`;
      photo.style.height = `${Math.round(fitHeight)}px`;
      photo.style.maxWidth = 'none';
      photo.style.maxHeight = 'none';
      applyTransform();
    };

    const setZoom = (nextZoom, anchorClientX = null, anchorClientY = null) => {
      if (!canInteractPhoto()) return;
      let target = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, Number(nextZoom) || 1));
      if (Math.abs(target - 1) < 0.04) target = 1;
      if (target <= 1) {
        zoom = target;
        panX = 0;
        panY = 0;
        applyTransform();
        return;
      }
      if (anchorClientX !== null && anchorClientY !== null) {
        const rect = stage.getBoundingClientRect();
        const cx = anchorClientX - (rect.left + rect.width / 2);
        const cy = anchorClientY - (rect.top + rect.height / 2);
        const nx = cx - ((cx - panX) / zoom) * target;
        const ny = cy - ((cy - panY) / zoom) * target;
        zoom = target;
        panX = nx;
        panY = ny;
      } else {
        zoom = target;
      }
      applyTransform();
    };

    const zoomIn = () => setZoom(zoom + ZOOM_STEP);
    const zoomOut = () => setZoom(zoom - ZOOM_STEP);
    const resetZoom = () => {
      zoom = 1;
      panX = 0;
      panY = 0;
      stage.scrollTo(0, 0);
      applyLayout();
    };
    const toggleZoom = () => {
      if (!canInteractPhoto()) return;
      if (zoom <= 1.01) setZoom(2);
      else resetZoom();
    };

    if (!videoMedia) {
      listen(stage, 'wheel', (event) => {
        if (!canInteractPhoto()) return;
        if (Math.abs(event.deltaY) < 0.5) return;
        event.preventDefault();
        const delta = -event.deltaY;
        const factor = event.ctrlKey ? Math.exp(delta * 0.01) : (delta > 0 ? 1.15 : 1 / 1.15);
        setZoom(zoom * factor, event.clientX, event.clientY);
      }, { passive: false });

      listen(photo, 'click', (event) => {
        if (!canInteractPhoto()) return;
        if (performance.now() < suppressClickUntil) return;
        if (event.detail > 1) return;
        event.stopPropagation();
        if (zoom <= 1.01) setZoom(2, event.clientX, event.clientY);
        else resetZoom();
      });

      listen(stage, 'pointerdown', (event) => {
        if (!canInteractPhoto() || event.button !== 0) return;
        if (event.target instanceof Element && event.target.closest('button, a, .preview-error, .panorama-actions')) return;
        activePointers.set(event.pointerId, { x: event.clientX, y: event.clientY, type: event.pointerType });
        if (activePointers.size === 2) {
          const pts = [...activePointers.values()];
          const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
          pinchSession = {
            startDist: Math.max(10, dist),
            startZoom: zoom,
          };
          panSession = null;
          swipeSession = null;
          photo.style.transform = '';
          stage.classList.remove('is-dragging', 'is-swiping');
          return;
        }
        if (activePointers.size > 2) {
          panSession = null;
          swipeSession = null;
          stage.classList.remove('is-dragging', 'is-swiping');
          return;
        }
        if (zoom > 1.01) {
          panSession = {
            id: event.pointerId,
            startX: event.clientX,
            startY: event.clientY,
            basePanX: panX,
            basePanY: panY,
            dragged: false,
          };
          try { stage.setPointerCapture(event.pointerId); } catch {}
        } else if (event.pointerType === 'touch') {
          swipeSession = {
            id: event.pointerId,
            startX: event.clientX,
            startY: event.clientY,
            startTime: performance.now(),
            swiping: false,
            cancelled: false,
          };
        }
      });

      listen(stage, 'pointermove', (event) => {
        if (activePointers.has(event.pointerId)) {
          activePointers.set(event.pointerId, { x: event.clientX, y: event.clientY, type: event.pointerType });
        }
        if (pinchSession && activePointers.size === 2) {
          event.preventDefault();
          const pts = [...activePointers.values()];
          const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
          const midX = (pts[0].x + pts[1].x) / 2;
          const midY = (pts[0].y + pts[1].y) / 2;
          setZoom(pinchSession.startZoom * (Math.max(10, dist) / pinchSession.startDist), midX, midY);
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
            } else {
              return;
            }
          }
          if (swipeSession.swiping) {
            event.preventDefault();
            photo.style.transform = `translate3d(${Math.round(dx * 0.45)}px, 0, 0)`;
          }
        }
      });

      const finishPointer = (event) => {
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
          const session = swipeSession;
          swipeSession = null;
          stage.classList.remove('is-swiping');
          if (session.swiping) {
            suppressClickUntil = performance.now() + 120;
            const dx = event.clientX - session.startX;
            const elapsed = Math.max(1, performance.now() - session.startTime);
            const triggered = event.type === 'pointerup' && (Math.abs(dx) >= 56 || (Math.abs(dx) >= 28 && Math.abs(dx) / elapsed > 0.35));
            const dir = dx < 0 ? 1 : -1;
            const canGo = dir < 0
              ? !$('#image-prev', page)?.disabled
              : !$('#image-next', page)?.disabled;
            if (triggered && canGo) {
              photo.style.transform = '';
              navigateImage(dir);
            } else {
              photo.style.transform = '';
              applyTransform();
            }
          }
        }
      };

      listen(stage, 'pointerup', finishPointer);
      listen(stage, 'pointercancel', finishPointer);
      listen(stage, 'lostpointercapture', finishPointer);

      viewer.classList.add('viewer-loading');
      if (photo.complete && photo.naturalWidth > 0) {
        viewer.classList.remove('viewer-loading');
        photo.classList.add('is-ready');
      } else {
        listen(photo, 'load', () => {
          viewer.classList.remove('viewer-loading');
          photo.classList.add('is-ready');
          applyLayout();
        }, { once: true });
        listen(photo, 'error', () => {
          viewer.classList.remove('viewer-loading');
        }, { once: true });
      }
      if (!image.is_panorama) mountPreviewRecovery(photo, viewer);

      if (typeof ResizeObserver !== 'undefined') {
        const observer = new ResizeObserver(() => applyLayout());
        observer.observe(viewer);
        cleanups.push(() => observer.disconnect());
      } else {
        listen(window, 'resize', applyLayout, { passive: true });
      }
      requestAnimationFrame(applyLayout);
    }

    return {
      label,
      zoomIn,
      zoomOut,
      resetZoom,
      toggleZoom,
      apply: applyLayout,
      setPanoramaActive: (active) => {
        isPanoramaActive = Boolean(active);
        if (!isPanoramaActive) applyLayout();
      },
      destroy: () => {
        for (const fn of cleanups.splice(0)) fn();
      },
    };
  }

  function createViewerToolbar(page, viewer, stage, photo, image, videoMedia, version, stageCtrl) {
    const bar = el('div', 'viewer-toolbar');
    const context = el('div', 'viewer-toolbar-context');
    const back = routeLink('‹ 返回图库', state.imageReturnPath || '/explore/recent', 'viewer-return');
    const positionLabel = el('span', 'viewer-position');
    positionLabel.setAttribute('role', 'status');
    positionLabel.setAttribute('aria-live', 'polite');
    positionLabel.hidden = true;
    const titleSpan = el('span', 'viewer-toolbar-title', image.title || image.filename);
    titleSpan.title = image.title || image.filename;
    context.append(back, positionLabel, titleSpan);

    const actions = el('div', 'viewer-zoom-actions');
    if (!videoMedia) {
      const out = makeButton('', 'ghost small viewer-zoom-out', () => stageCtrl.zoomOut());
      out.append(viewerIcon('minus'));
      out.setAttribute('aria-label', '缩小图片');
      out.title = `${t('缩小图片')} (-)`;

      const fit = makeButton('适应窗口', 'ghost small viewer-fit', () => stageCtrl.resetZoom());
      fit.title = `${t('适应窗口')} (0)`;

      const plus = makeButton('', 'ghost small viewer-zoom-in', () => stageCtrl.zoomIn());
      plus.append(viewerIcon('plus'));
      plus.setAttribute('aria-label', '放大图片');
      plus.title = `${t('放大图片')} (+)`;

      actions.append(out, stageCtrl.label, plus, fit);

      if (image.mime === 'image/gif' && image.medium_url && image.medium_url !== image.url) {
        const play = makeButton('播放动图', 'ghost small viewer-play-gif', () => {
          photo.src = image.url;
          play.remove();
        });
        actions.append(play);
      }
    }

    const inspectorBtn = makeButton('', 'ghost small viewer-inspector-toggle', () => toggleInspector());
    inspectorBtn.append(viewerIcon('inspector'));
    const inspectorLabel = el('span', 'viewer-inspector-label', t('信息'));
    inspectorLabel.dataset.i18n = '信息';
    inspectorBtn.append(inspectorLabel);
    inspectorBtn.setAttribute('aria-expanded', String(!inspectorCollapsed));
    inspectorBtn.setAttribute('aria-pressed', String(!inspectorCollapsed));
    inspectorBtn.setAttribute('aria-label', `${t(inspectorCollapsed ? '展开信息栏' : '收起信息栏')} (i)`);
    inspectorBtn.title = `${t(inspectorCollapsed ? '展开信息栏' : '收起信息栏')} (i)`;
    activeInspectorToggle = inspectorBtn;

    if (image.owned && state.user && state.features.accounts !== false) {
      const favBtn = makeButton('', `ghost small viewer-favorite-btn${image.is_favorite ? ' is-favorite' : ''}`, async () => {
        if (favBtn.disabled) return;
        favBtn.disabled = true;
        const curFav = Boolean(state.currentImage?.is_favorite);
        try {
          const res = await api(`/api/images/${encodeURIComponent(image.id)}/favorite`, {
            method: 'POST',
            body: { favorite: !curFav },
          });
          const nextFav = Boolean(res?.favorite);
          const updated = res?.image || { ...state.currentImage, is_favorite: nextFav };
          state.currentImage = updated;
          favBtn.classList.toggle('is-favorite', nextFav);
          favBtn.setAttribute('aria-pressed', String(nextFav));
          favBtn.title = `${t(nextFav ? '取消收藏' : '收藏')} (s)`;
          favBtn.setAttribute('aria-label', `${t(nextFav ? '取消收藏' : '收藏')} (s)`);
          state.galleryItems = state.galleryItems.map((item) => (item.id === updated.id ? { ...item, is_favorite: nextFav } : item));
          if (state.listingViewer) {
            state.listingViewer.dirty = true;
            state.listingViewer.items = state.listingViewer.items.map((item) => (item.id === updated.id ? { ...item, is_favorite: nextFav } : item));
          }
          for (const card of $$(`.image-card[data-id="${updated.id}"]`)) {
            if (card.galleryImage) card.galleryImage = { ...card.galleryImage, is_favorite: nextFav };
            const cardFav = $('.card-fav-btn', card);
            if (cardFav) {
              cardFav.classList.toggle('is-favorite', nextFav);
              cardFav.setAttribute('aria-pressed', String(nextFav));
              cardFav.setAttribute('aria-label', t(nextFav ? '取消收藏' : '收藏'));
            }
          }
          invalidateViewCache();
          notify(t(nextFav ? '已加入收藏' : '已取消收藏'));
        } catch (error) {
          notify(error?.message || t('操作失败，请稍后重试。'), 'error');
        } finally {
          if (favBtn.isConnected) favBtn.disabled = false;
        }
      });
      favBtn.id = 'viewer-favorite-btn';
      favBtn.append(viewerIcon('star'));
      const isFav = Boolean(image.is_favorite);
      favBtn.setAttribute('aria-pressed', String(isFav));
      favBtn.setAttribute('aria-label', `${t(isFav ? '取消收藏' : '收藏')} (s)`);
      favBtn.title = `${t(isFav ? '取消收藏' : '收藏')} (s)`;
      actions.append(favBtn);
    }

    const launchSlideshow = async () => {
      const current = state.currentImage;
      if (!current) return;
      const pool = Array.isArray(state.galleryItems) && state.galleryItems.some((item) => item.id === current.id)
        ? state.galleryItems
        : [current];
      const startIndex = Math.max(0, pool.findIndex((item) => item.id === current.id));
      try {
        const { openSlideshow } = await import('./slideshow.js');
        openSlideshow({ t, el, notify, dateText }, { items: pool, startIndex, title: state.album?.title || current.title || '' });
      } catch (error) {
        notify(error?.message || t('无法启动幻灯片放映'), 'error');
      }
    };
    const slideBtn = makeButton('', 'ghost small viewer-slideshow-btn', launchSlideshow);
    slideBtn.id = 'viewer-slideshow-btn';
    slideBtn.append(viewerIcon('play'));
    slideBtn.setAttribute('aria-label', `${t('幻灯片放映')} (p)`);
    slideBtn.title = `${t('幻灯片放映')} (p)`;
    actions.append(slideBtn);

    actions.append(inspectorBtn);

    const fullscreen = makeButton('', 'ghost small viewer-fullscreen', async () => {
      try {
        if (document.fullscreenElement) await document.exitFullscreen();
        else await page.requestFullscreen();
      } catch {
        notify('此浏览器暂不支持全屏，请使用查看原图。');
      }
    });
    fullscreen.append(viewerIcon('fullscreen'));
    fullscreen.setAttribute('aria-label', t('全屏'));
    fullscreen.title = t('全屏');
    if (!state.listingViewer && typeof page.requestFullscreen === 'function') actions.append(fullscreen);

    if (state.listingViewer) {
      const close = makeButton('', 'listing-viewer-close', () => closeListingViewer());
      close.append(viewerIcon('close'));
      close.setAttribute('aria-label', '关闭图片预览');
      close.title = `${t('关闭')} (Esc)`;
      actions.append(close);
    }

    bar.append(context, actions);
    return { bar, positionLabel };
  }

  function buildQuickCopyBlock(image, videoMedia) {
    const card = el('section', 'inspector-quick-copy');
    card.setAttribute('aria-label', t('快捷复制与下载'));

    const formatRow = el('div', 'inspector-format-pills');
    formatRow.setAttribute('role', 'group');
    formatRow.setAttribute('aria-label', t('复制格式'));
    const activeFmt = preferences.getCopyFormat();

    for (const option of COPY_FORMAT_OPTIONS) {
      const pill = el('button', `inspector-format-pill${option.id === activeFmt ? ' active' : ''}`, option.short);
      pill.type = 'button';
      pill.dataset.format = option.id;
      pill.setAttribute('aria-pressed', String(option.id === activeFmt));
      pill.title = `${option.label} (${option.short})`;
      pill.addEventListener('click', () => {
        preferences.setCopyFormat(option.id);
        syncQuickCopyUI();
      });
      formatRow.append(pill);
    }

    const ctaRow = el('div', 'inspector-primary-actions');
    const copyBtn = el('button', 'button primary inspector-copy-btn');
    copyBtn.type = 'button';
    const iconSlot = el('span', 'inspector-copy-icon');
    iconSlot.setAttribute('aria-hidden', 'true');
    iconSlot.append(viewerIcon('copy'));
    const labelSpan = el('span', 'inspector-copy-label', `${t('复制')} ${copyFormatMeta(activeFmt).label}`);
    copyBtn.append(iconSlot, labelSpan);
    copyBtn.setAttribute('aria-label', `${t('一键复制')} ${copyFormatMeta(activeFmt).label} (c)`);
    copyBtn.title = `${t('一键复制')} ${copyFormatMeta(activeFmt).label} (c)`;
    copyBtn.addEventListener('click', () => triggerQuickCopy());
    activeCopyBtn = copyBtn;

    const download = el('a', 'button secondary inspector-download-btn');
    download.href = image.url + '?download=1';
    download.download = image.filename;
    download.append(viewerIcon('download'), el('span', '', videoMedia ? t('下载原视频') : t('下载原图')));

    ctaRow.append(copyBtn, download);

    const previewInput = el('input', 'inspector-copy-preview');
    previewInput.type = 'text';
    previewInput.readOnly = true;
    previewInput.value = formatMediaCode(image, activeFmt, safeShareTitle);
    previewInput.setAttribute('aria-label', t('当前格式代码预览'));
    previewInput.addEventListener('focus', () => previewInput.select());

    card.append(formatRow, ctaRow, previewInput);
    return card;
  }

  function buildInlineOrganize(image, version, onImageUpdated) {
    let current = image;
    if (!state.features.uploads || (!current.owned && current.user_id)) return null;
    if (!current.owned && !current.user_id) {
      const box = el('section', 'inspector-organize inspector-organize-guest');
      const del = makeButton(t('删除'), 'danger small', () => deleteImage(current));
      box.append(del);
      return box;
    }

    const section = el('section', 'inspector-organize');
    const title = el('h3', 'inspector-section-title', t('整理与权限'));
    section.append(title);

    const actor = state.user?.id;
    let busy = false;
    let visSelect = null;
    let albumSelect = null;
    let tagInput = null;

    const syncControlsFromImage = (updated) => {
      if (visSelect && updated.visibility) visSelect.value = updated.visibility;
      if (albumSelect) {
        const nextAlbumId = updated.album_id || '';
        if (nextAlbumId && ![...albumSelect.options].some((o) => o.value === nextAlbumId)) {
          const opt = el('option', '', updated.album_title || nextAlbumId);
          opt.value = nextAlbumId;
          albumSelect.append(opt);
        }
        albumSelect.value = nextAlbumId;
      }
      if (tagInput) {
        tagInput.value = (Array.isArray(updated.tags) ? updated.tags : []).map((tag) => tag.name).join(', ');
      }
    };

    const patchImage = async (patch, successText) => {
      if (busy || state.user?.id !== actor || version !== state.routeVersion) return;
      busy = true;
      section.classList.add('is-saving');
      try {
        const result = await api('/api/images/' + current.id, { method: 'PATCH', body: patch });
        if (version !== state.routeVersion || state.user?.id !== actor || !section.isConnected) return;
        const updated = result.image;
        current = updated;
        state.currentImage = updated;
        state.galleryItems = state.galleryItems.map((item) => (item.id === updated.id ? updated : item));
        if (state.listingViewer) {
          state.listingViewer.dirty = true;
          state.listingViewer.items = state.listingViewer.items.map((item) => (item.id === updated.id ? updated : item));
          if (state.listingViewer.context?.pageMap) {
            for (const [pageNo, items] of state.listingViewer.context.pageMap) {
              state.listingViewer.context.pageMap.set(pageNo, items.map((item) => (item.id === updated.id ? updated : item)));
            }
          }
        }
        syncControlsFromImage(updated);
        await onImageUpdated(updated);
        notify(successText);
      } catch (error) {
        syncControlsFromImage(current);
        if (section.isConnected) notify(error.message, 'error');
      } finally {
        busy = false;
        if (section.isConnected) section.classList.remove('is-saving');
      }
    };

    const grid = el('div', 'inspector-organize-grid');

    // Visibility inline selector
    const visField = el('div', 'field');
    const visLabel = el('label', '', t('可见范围'));
    visLabel.htmlFor = `inspector-visibility-${current.id}`;
    visSelect = el('select');
    visSelect.id = visLabel.htmlFor;
    for (const [val, label] of [['public', '公开'], ['unlisted', '仅链接可见'], ['private', '私密']]) {
      const opt = el('option', '', t(label));
      opt.value = val;
      visSelect.append(opt);
    }
    visSelect.value = current.visibility;
    visSelect.addEventListener('change', () => {
      if (visSelect.value !== current.visibility) {
        patchImage({ visibility: visSelect.value }, t('可见范围已更新'));
      }
    });
    visField.append(visLabel, visSelect);
    grid.append(visField);

    // Album inline selector
    if (state.features.albums) {
      const albumField = el('div', 'field');
      const albumLabel = el('label', '', t('所属相册'));
      albumLabel.htmlFor = `inspector-album-${current.id}`;
      albumSelect = el('select');
      albumSelect.id = albumLabel.htmlFor;
      const noneOpt = el('option', '', t('不属于相册'));
      noneOpt.value = '';
      albumSelect.append(noneOpt);
      if (current.album_id) {
        const curOpt = el('option', '', current.album_title || current.album_id);
        curOpt.value = current.album_id;
        albumSelect.append(curOpt);
        albumSelect.value = current.album_id;
      }
      albumField.append(albumLabel, albumSelect);
      grid.append(albumField);

      api('/api/albums?scope=mine', { signal: state.routeController.signal }).then(({ items }) => {
        if (!albumSelect.isConnected || version !== state.routeVersion || state.user?.id !== actor) return;
        const selected = current.album_id || albumSelect.value || '';
        const options = [noneOpt];
        for (const album of items || []) {
          const opt = el('option', '', album.title);
          opt.value = album.id;
          options.push(opt);
        }
        if (current.album_id && !options.some((o) => o.value === current.album_id)) {
          const fallbackOpt = el('option', '', current.album_title || current.album_id);
          fallbackOpt.value = current.album_id;
          options.push(fallbackOpt);
        }
        albumSelect.replaceChildren(...options);
        albumSelect.value = selected;
      }).catch(() => {});

      albumSelect.addEventListener('change', () => {
        const nextAlbumId = albumSelect.value || null;
        if (nextAlbumId !== (current.album_id || null)) {
          patchImage({ album_id: nextAlbumId }, t('相册归属已更新'));
        }
      });
    }

    section.append(grid);

    // Inline tags editor
    if (state.features.tags) {
      const tagForm = el('form', 'inspector-tags-form');
      const tagField = el('div', 'field');
      const tagLabel = el('label', '', t('标签'));
      tagInput = el('input');
      tagInput.id = `inspector-tags-${current.id}`;
      tagInput.type = 'text';
      tagInput.maxLength = 1100;
      tagInput.autocomplete = 'off';
      tagInput.placeholder = t('旅行, 风景');
      tagInput.value = (Array.isArray(current.tags) ? current.tags : []).map((tag) => tag.name).join(', ');
      tagLabel.htmlFor = tagInput.id;

      const datalist = el('datalist');
      datalist.id = `inspector-tags-list-${current.id}`;
      tagInput.setAttribute('list', datalist.id);

      let tagTimer = 0;
      let tagSeq = 0;
      tagInput.addEventListener('input', () => {
        clearTimeout(tagTimer);
        const seq = ++tagSeq;
        const parts = tagInput.value.split(/[,，]/u);
        const prefix = parts.pop().trim();
        datalist.replaceChildren();
        if (!prefix || [...prefix].length > 50) return;
        tagTimer = setTimeout(async () => {
          if (!tagInput.isConnected) return;
          try {
            const response = await api('/api/tags?q=' + encodeURIComponent(prefix));
            if (!tagInput.isConnected || seq !== tagSeq || !Array.isArray(response.items)) return;
            const head = parts.map((name) => name.trim()).filter(Boolean);
            for (const tag of response.items.slice(0, 15)) {
              if (typeof tag.name !== 'string') continue;
              const opt = el('option');
              opt.value = [...head, tag.name].join(', ');
              datalist.append(opt);
            }
          } catch {}
        }, 250);
      });

      const tagRow = el('div', 'inspector-tags-row');
      const saveTags = makeButton(t('保存标签'), 'secondary small', () => {});
      saveTags.type = 'submit';
      tagRow.append(tagInput, saveTags);
      tagField.append(tagLabel, tagRow, datalist);
      tagForm.append(tagField);
      tagForm.addEventListener('submit', (event) => {
        event.preventDefault();
        patchImage({ tags: normalizedTags(tagInput.value) }, t('标签已更新'));
      });
      section.append(tagForm);
    }

    const dangerRow = el('div', 'inspector-danger-row');
    const delBtn = makeButton(t('删除图片'), 'danger small', () => deleteImage(current));
    dangerRow.append(delBtn);
    section.append(dangerRow);

    return section;
  }

  async function renderImagePage(id, version = state.routeVersion, target = null) {
    target ||= state.listingViewer?.dialog || null;
    state.viewerCleanup?.(); state.viewerCleanup = null;
    state.panoramaCleanup?.(); state.panoramaCleanup = null;
    const sequence = state.viewerRenderSequence = (state.viewerRenderSequence || 0) + 1;
    const signal = state.routeController.signal;
    const lightbox = target !== null;
    const view = target || $('#view');
    const hadViewer = Boolean($('.viewer-page', view));
    const existingStage = $('.image-viewer', view);
    if (hadViewer && existingStage) {
      existingStage.classList.add('viewer-loading');
    } else {
      stopVideos(view);
      view.replaceChildren(el('div', 'loading', t('正在读取媒体…')));
    }

    const { image } = await api(`/api/images/${id}`, { signal });
    if (signal.aborted || version !== state.routeVersion || sequence !== state.viewerRenderSequence || !view.isConnected) return;

    stopVideos(view);
    let activeImage = image;
    state.currentImage = activeImage;
    state.album = null;
    siteTitle(image.title || image.filename);

    let neighbors = null;
    let neighborParams = null;
    if (!contextPosition(state.galleryContext, image.id)) {
      const query = new URLSearchParams({ page: '1', sort: 'recent' });
      if (image.album_id) query.set('album', image.album_id);
      else if (image.owned) query.set('scope', 'mine');
      neighborParams = query;
      state.galleryContext = null;
      neighbors = api('/api/images?' + query, { signal: state.routeController.signal }).catch(() => null);
      state.galleryItems = [image];
      if (!lightbox) state.imageReturnPath = image.album_id ? '/album/' + image.album_id : image.owned ? '/mine' : '/explore/recent';
    }

    const videoMedia = isVideoMedia(image);
    const page = el('article', 'viewer-page');
    page.classList.toggle('inspector-collapsed', inspectorCollapsed);
    if (lightbox) page.classList.add('listing-viewer-layout');
    else page.classList.add('viewer-split-layout');
    activePageEl = page;

    const viewer = el('div', 'image-viewer');
    viewer.id = 'image-viewer';
    const photo = el(videoMedia ? 'video' : 'img', 'media' + (videoMedia ? ' video-media' : ''));
    if (!videoMedia && hadViewer) {
      photo.classList.add('is-entering');
      if (lastDirection > 0) photo.dataset.enterDir = 'next';
      else if (lastDirection < 0) photo.dataset.enterDir = 'prev';
    }
    lastDirection = 0;

    let playbackNote = null;
    if (videoMedia) {
      photo.controls = true;
      photo.preload = 'metadata';
      photo.poster = image.medium_url || image.thumb_url;
      photo.src = image.url;
      photo.setAttribute('aria-label', image.title || image.filename);
      photo.textContent = '浏览器不支持播放时，请下载原视频查看。';
      playbackNote = el('p', 'content-width video-playback-note notice', '此浏览器暂时无法播放该视频。可以使用“下载”保存原文件后查看。');
      playbackNote.hidden = true;
      photo.addEventListener('error', () => {
        if (photo.isConnected && photo.error?.code !== 1) playbackNote.hidden = false;
      });
    } else {
      photo.src = image.medium_url || image.thumb_url || image.url;
      photo.alt = image.title || image.filename;
      photo.decoding = 'async';
      photo.fetchPriority = 'high';
    }
    photo.width = image.width;
    photo.height = image.height;

    const stage = el('div', 'viewer-stage');
    stage.append(photo);
    viewer.append(stage);
    coverSensitive(viewer, image);

    const stageCtrl = createStageController(page, viewer, stage, photo, image, videoMedia, version);
    activeZoomApi = stageCtrl;
    const { bar: tools, positionLabel } = createViewerToolbar(page, viewer, stage, photo, image, videoMedia, version, stageCtrl);

    if (image.is_panorama && !videoMedia) {
      const actions = el('div', 'panorama-actions');
      const panorama = makeButton('进入360全景', 'secondary small', async () => {
        panorama.disabled = true;
        try {
          const { mountPanorama } = await import('../panorama-viewer.js');
          if (version !== state.routeVersion || !viewer.isConnected) return;
          state.panoramaCleanup?.();
          stageCtrl.resetZoom();
          const result = mountPanorama(stage, image, {
            signal: state.routeController.signal,
            onModeChange: (mode) => {
              const active = mode === 'panorama';
              stageCtrl.setPanoramaActive(active);
              for (const button of $$('.viewer-zoom-out,.viewer-zoom-in,.viewer-fit,.viewer-play-gif', page)) {
                button.disabled = active;
              }
            },
          });
          state.panoramaCleanup = typeof result === 'function'
            ? result
            : typeof result?.cleanup === 'function'
              ? result.cleanup
              : typeof result?.destroy === 'function'
                ? result.destroy
                : null;
          if (result?.ready) {
            const ready = await result.ready;
            if (version === state.routeVersion && panorama.isConnected) {
              panorama.textContent = ready ? '重新打开360全景' : '重试360全景';
            }
          }
        } catch (error) {
          if (version === state.routeVersion && error.name !== 'AbortError') {
            notify('此浏览器暂不能显示全景，请查看普通图片。', 'error');
          }
        } finally {
          if (panorama.isConnected) panorama.disabled = false;
        }
      });
      actions.append(panorama);
      viewer.append(actions);
    }

    let index = state.galleryItems.findIndex((item) => item.id === image.id);
    const navigation = el('div', 'viewer-navigation');
    for (const [offset, iconName, label] of [[-1, 'prev', '上一张'], [1, 'next', '下一张']]) {
      const targetItem = state.galleryItems[index + offset];
      const button = makeButton('', 'viewer-arrow', () => navigateImage(offset));
      button.append(viewerIcon(iconName));
      button.id = offset < 0 ? 'image-prev' : 'image-next';
      button.disabled = index < 0 || !targetItem;
      button.setAttribute('aria-label', label);
      navigation.append(button);
    }
    viewer.append(navigation);

    const thumbs = el('nav', 'viewer-thumbnails');
    thumbs.setAttribute('aria-label', '相册图片');

    const updateNeighbors = () => {
      index = state.galleryItems.findIndex((item) => item.id === activeImage.id);
      const context = state.galleryContext;
      const position = contextPosition(context, activeImage.id);
      const positionText = position && context.total > 0 ? `${(position.page - 1) * context.pageSize + position.index + 1} / ${context.total}` : '';
      positionLabel.hidden = !positionText;
      if (positionLabel.textContent !== positionText) positionLabel.textContent = positionText;
      $('#image-prev', navigation).disabled = Boolean(state.viewerNavigationBusy) || (index <= 0 && !(position && position.page > 1));
      $('#image-next', navigation).disabled = Boolean(state.viewerNavigationBusy) || (index < 0 || index >= state.galleryItems.length - 1) && !(position && position.page < context.pages);
      if (context) context.notify = () => { if (version === state.routeVersion && page.isConnected) updateNeighbors(); };
      thumbs.replaceChildren();
      const stripItems = state.galleryItems;
      if (stripItems.length <= 1) { thumbs.hidden = true; return; }
      thumbs.setAttribute('aria-label', activeImage.album_id ? t('相册图片') : t('缩略图胶片条'));
      const activeIdx = Math.max(0, stripItems.findIndex((item) => item.id === activeImage.id));
      const firstThumb = Math.max(0, Math.min(stripItems.length - 24, activeIdx - 11));
      for (const item of stripItems.slice(firstThumb, firstThumb + 24)) {
        const link = routeLink('', imageViewerPath(item), item.id === activeImage.id ? 'active' : '');
        const thumb = el('img');
        thumb.src = item.thumb_url;
        thumb.alt = item.title || item.filename;
        thumb.loading = 'lazy';
        thumb.decoding = 'async';
        thumb.width = 72;
        thumb.height = 56;
        if (item.sensitive_blurred) thumb.classList.add('sensitive-thumbnail');
        link.append(thumb);
        thumbs.append(link);
      }
      thumbs.hidden = !thumbs.childElementCount;
      requestAnimationFrame(() => {
        const active = $('a.active', thumbs);
        if (!active || !page.isConnected) return;
        const itemRect = active.getBoundingClientRect();
        const stripRect = thumbs.getBoundingClientRect();
        thumbs.scrollTo({ left: thumbs.scrollLeft + itemRect.left - stripRect.left - (thumbs.clientWidth - itemRect.width) / 2, behavior: 'auto' });
      });
    };
    updateNeighbors();

    if (neighbors) {
      neighbors.then((result) => {
        if (result && version === state.routeVersion && page.isConnected && result.items.some((item) => item.id === image.id)) {
          setGalleryContext(neighborParams, result);
          updateNeighbors();
          prefetchViewerBoundary(image, version);
        }
      });
    }

    // Build Split Inspector
    const content = el('aside', 'viewer-content listing-viewer-sidebar');
    content.setAttribute('aria-label', t('图片详情与操作'));

    // Mobile bottom sheet drag/header bar
    const sheetBar = el('div', 'inspector-sheet-bar');
    const sheetHandle = el('button', 'inspector-sheet-handle');
    sheetHandle.type = 'button';
    sheetHandle.setAttribute('aria-label', t('展开或收起详情面板'));
    const handleGrip = el('span', 'inspector-sheet-grip');
    handleGrip.setAttribute('aria-hidden', 'true');
    const handleTitle = el('span', 'inspector-sheet-title', image.title || image.filename);
    handleTitle.setAttribute('aria-hidden', 'true');
    const handleMeta = el('span', 'inspector-sheet-meta tabular-nums', `${image.width} × ${image.height}`);
    sheetHandle.append(handleGrip, handleTitle, handleMeta);
    sheetHandle.addEventListener('click', () => toggleInspector());
    sheetBar.append(sheetHandle);
    content.append(sheetBar);

    const inspectorBody = el('div', 'inspector-body');

    const ownerRow = el('div', 'viewer-owner-row');
    const owner = el('div', 'viewer-owner');
    if (image.owner) owner.append(avatarNode(image.owner, 'account-avatar'), routeLink(userLabel(image.owner), image.owner.url || profilePath(image.owner.username)));
    else if (image.owned) owner.append(avatarNode(state.user, 'account-avatar'), routeLink(userLabel(state.user), profilePath(state.user.username)));
    else if (!image.user_id) owner.append(el('span', 'muted', '访客上传'));

    const actions = el('div', 'viewer-actions');
    const original = el('a', 'button secondary small', videoMedia ? '查看原视频' : '查看原图');
    original.href = image.url;
    original.target = '_blank';
    original.rel = 'noopener';
    actions.append(original, makeButton('设备分享', 'secondary small', async () => {
      try {
        const { shareMedia } = await import('../sharing-free-ui.js');
        await shareMedia(activeImage, { notify });
      } catch (error) {
        notify(error.message, 'error');
      }
    }));
    const openShareDlg = async () => {
      try {
        const { openShareManagerDialog } = await import('./shares-ui.js');
        await openShareManagerDialog(
          { state, t, el, api, notify, copyText, makeButton },
          { targetType: 'image', targetId: activeImage.id, title: activeImage.title || activeImage.filename }
        );
      } catch (error) {
        notify(error.message, 'error');
      }
    };
    if (activeImage.owned && state.features.share_links && state.features.accounts) {
      const shareMgrBtn = makeButton(t('管理分享链接'), 'secondary small', openShareDlg);
      shareMgrBtn.id = 'viewer-share-links';
      actions.append(shareMgrBtn);
    }
    if (image.owned && state.features.uploads) {
      actions.prepend(makeButton(t('编辑'), 'secondary small', () => renderImageEdit(activeImage)), makeButton(t('删除'), 'danger small', () => deleteImage(activeImage)));
    } else if (!image.user_id && state.features.uploads) {
      actions.prepend(makeButton(t('删除'), 'danger small', () => deleteImage(activeImage)));
    }
    if (state.features.uploads && state.user && (image.owned || state.user.role === 'admin') && isEditableRasterImage(image)) {
      const editCopyBtn = makeButton(t('编辑副本'), 'secondary small', async () => {
        editCopyBtn.disabled = true;
        try {
          const edited = await openImageEditor({
            source: activeImage.url,
            fallbackUrl: activeImage.medium_url || activeImage.thumb_url || '',
            filename: activeImage.filename || 'image.png',
            mime: activeImage.mime || 'image/png',
            mode: 'copy',
            title: t('编辑副本'),
            confirmLabel: t('保存为新副本'),
            t,
            el,
          });
          if (!edited || !edited.file) return;
          const fd = new FormData();
          fd.append('files[]', edited.file);
          const suffix = ` (${t('已编辑').replace(/^\(|\)$/g, '')})`;
          const rawTitle = String(activeImage.title || activeImage.filename || 'image').trim();
          const maxBase = Math.max(1, 200 - [...suffix].length);
          const nextTitle = `${[...rawTitle].slice(0, maxBase).join('')}${suffix}`;
          fd.append('title', nextTitle);
          fd.append('visibility', activeImage.visibility || 'private');
          fd.append('deduplicate', 'false');
          if (activeImage.description) fd.append('description', activeImage.description);
          if (activeImage.owned && activeImage.album_id && state.features.albums) {
            fd.append('album_id', activeImage.album_id);
          }
          if (state.features.tags && Array.isArray(activeImage.tags)) {
            for (const tag of activeImage.tags) {
              if (tag?.name) fd.append('tags[]', tag.name);
            }
          }
          if (state.features.categories && activeImage.category?.id) {
            fd.append('category_id', activeImage.category.id);
          }
          const res = await fetch('/api/images', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'X-CSRF-Token': state.csrf, Accept: 'application/json' },
            body: fd,
          });
          const payload = await res.json().catch(() => ({}));
          if (!res.ok || !payload?.items?.[0]) {
            throw new Error(payload?.error?.message || `${t('上传失败')} (${res.status})`);
          }
          const created = payload.items[0];
          invalidateViewCache();
          if (state.listingViewer) state.listingViewer.dirty = true;
          notify(t('已保存为新副本'));
          await navigate(imageViewerPath(created));
        } catch (error) {
          notify(error.message || t('无法保存新副本'), 'error');
        } finally {
          if (editCopyBtn.isConnected) editCopyBtn.disabled = false;
        }
      });
      editCopyBtn.id = 'viewer-edit-copy';
      actions.append(editCopyBtn);
    }
    if (videoMedia && state.features.video_uploads && state.user && (image.owned || state.user.role === 'admin')) {
      const posterBtn = makeButton(t('将当前画面设为封面帧'), 'secondary small', async () => {
        if (posterBtn.disabled) return;
        const posterAt = Number.isFinite(photo.currentTime) ? Math.max(0, Number(photo.currentTime)) : 0;
        posterBtn.disabled = true;
        const origLabel = posterBtn.textContent;
        posterBtn.textContent = t('正在提取封面帧…');
        try {
          const result = await api(`/api/images/${encodeURIComponent(activeImage.id)}/video-poster`, {
            method: 'POST',
            body: { poster_at: posterAt },
          });
          const updated = result?.image;
          if (!updated) throw new Error('Invalid response');
          const bustUrl = (raw) => {
            if (!raw) return raw;
            if (/[?&]v=/.test(raw)) return raw;
            return `${raw}${raw.includes('?') ? '&' : '?'}v=${Date.now()}`;
          };
          updated.thumb_url = bustUrl(updated.thumb_url);
          updated.medium_url = bustUrl(updated.medium_url);
          activeImage = updated;
          state.currentImage = updated;
          photo.poster = updated.medium_url || updated.thumb_url;
          state.galleryItems = state.galleryItems.map((item) => (item.id === updated.id ? { ...item, thumb_url: updated.thumb_url, medium_url: updated.medium_url } : item));
          if (state.listingViewer) {
            state.listingViewer.dirty = true;
            state.listingViewer.items = state.listingViewer.items.map((item) => (item.id === updated.id ? { ...item, thumb_url: updated.thumb_url, medium_url: updated.medium_url } : item));
            if (state.listingViewer.context?.pageMap) {
              for (const [pageNo, items] of state.listingViewer.context.pageMap) {
                state.listingViewer.context.pageMap.set(pageNo, items.map((item) => (item.id === updated.id ? { ...item, thumb_url: updated.thumb_url, medium_url: updated.medium_url } : item)));
              }
            }
          }
          for (const card of $$(`.image-card[data-id="${updated.id}"]`)) {
            if (card.galleryImage) {
              card.galleryImage = { ...card.galleryImage, thumb_url: updated.thumb_url, medium_url: updated.medium_url };
            }
            const cardImg = $('img', card);
            if (cardImg) cardImg.src = updated.thumb_url;
          }
          for (const thumbLink of $$('.viewer-thumbnails a', page)) {
            if (thumbLink.getAttribute('href')?.includes(`/image/${updated.id}`)) {
              const tImg = $('img', thumbLink);
              if (tImg) tImg.src = updated.thumb_url;
            }
          }
          invalidateViewCache();
          notify(t('视频封面帧已更新'));
        } catch (error) {
          notify(error.message || t('无法更新视频封面'), 'error');
        } finally {
          if (posterBtn.isConnected) {
            posterBtn.disabled = false;
            posterBtn.textContent = origLabel;
          }
        }
      });
      posterBtn.id = 'viewer-video-poster-btn';
      actions.append(posterBtn);
    }
    let coverBtn = null;
    if (image.owned && state.features.albums) {
      coverBtn = makeButton('设为相册封面', 'secondary small', async () => {
        if (!activeImage.album_id) return;
        try {
          await api('/api/albums/' + activeImage.album_id, { method: 'PATCH', body: { cover_image_id: activeImage.id } });
          notify('相册封面已更新');
        } catch (error) {
          notify(error.message, 'error');
        }
      });
      coverBtn.hidden = !activeImage.album_id;
      actions.append(coverBtn);
    }
    ownerRow.append(owner, actions);

    // Top-priority Quick Copy + Download Block
    const quickCopyBlock = buildQuickCopyBlock(image, videoMedia);

    const heading = el('h1', 'viewer-heading', image.title || image.filename);
    const formatMetaLine = (item) => `${videoMedia ? '视频 · ' : ''}${item.width} × ${item.height} · ${item.extension.toUpperCase()} · ${bytes(item.size)} · ${dateText(item.created_at)} · ${privacyName[effectivePrivacy(item)]}`;
    const meta = el('div', 'viewer-meta', formatMetaLine(activeImage));

    inspectorBody.append(quickCopyBlock, ownerRow, heading, meta);

    activeCullingApi = null;
    if (activeImage.owned && state.user && state.features.accounts !== false) {
      const cullPanel = el('div', 'viewer-cull-panel');
      cullPanel.id = 'viewer-cull-panel';
      const cullLabel = el('span', 'viewer-cull-label muted', t('个人选片'));
      const starsWrap = el('div', 'viewer-cull-stars');
      starsWrap.setAttribute('role', 'group');
      starsWrap.setAttribute('aria-label', t('个人评分'));
      const starButtons = [];
      const flagsWrap = el('div', 'viewer-cull-flags');
      flagsWrap.setAttribute('role', 'group');
      flagsWrap.setAttribute('aria-label', t('选片标记'));
      const flagButtons = new Map();
      let cullBusy = false;

      const syncCullUI = (item) => {
        const rating = Math.max(0, Math.min(5, Math.trunc(Number(item?.rating || 0))));
        const flag = ['pick', 'reject', 'none'].includes(item?.cull_flag) ? item.cull_flag : 'none';
        starButtons.forEach((btn, idx) => {
          const star = idx + 1;
          btn.classList.toggle('is-active', star <= rating);
          btn.setAttribute('aria-pressed', String(star === rating));
          btn.title = `${star} ${t('星')} (${star})`;
          btn.setAttribute('aria-label', `${star} ${t('星')} (${star})`);
        });
        for (const [val, btn] of flagButtons.entries()) {
          const active = flag === val;
          btn.classList.toggle('is-active', active);
          btn.setAttribute('aria-pressed', String(active));
        }
      };

      const syncCardCullBadges = (updated) => {
        const rating = Math.max(0, Math.min(5, Math.trunc(Number(updated?.rating || 0))));
        const flag = ['pick', 'reject', 'none'].includes(updated?.cull_flag) ? updated.cull_flag : 'none';
        for (const card of $$(`.image-card[data-id="${updated.id}"]`)) {
          if (card.galleryImage) card.galleryImage = { ...card.galleryImage, rating, cull_flag: flag };
          let badgeWrap = $('.card-cull-badges', card);
          if (rating <= 0 && flag === 'none') {
            badgeWrap?.remove();
            continue;
          }
          if (!badgeWrap) {
            badgeWrap = el('div', 'card-cull-badges');
            card.append(badgeWrap);
          }
          badgeWrap.replaceChildren();
          if (flag === 'pick') badgeWrap.append(el('span', 'card-cull-badge is-pick', t('精选')));
          else if (flag === 'reject') badgeWrap.append(el('span', 'card-cull-badge is-reject', t('淘汰')));
          if (rating > 0) badgeWrap.append(el('span', 'card-cull-badge is-rating tabular-nums', `${rating}★`));
        }
      };

      const applyCulling = async (patch) => {
        if (cullBusy || !state.currentImage?.owned) return;
        cullBusy = true;
        for (const b of starButtons) b.disabled = true;
        for (const b of flagButtons.values()) b.disabled = true;
        try {
          const res = await api(`/api/images/${encodeURIComponent(activeImage.id)}`, {
            method: 'PATCH',
            body: patch,
          });
          const updated = res?.image || { ...state.currentImage, ...patch };
          activeImage = updated;
          state.currentImage = updated;
          state.galleryItems = state.galleryItems.map((it) => (it.id === updated.id ? { ...it, rating: updated.rating, cull_flag: updated.cull_flag } : it));
          if (state.listingViewer) {
            state.listingViewer.dirty = true;
            state.listingViewer.items = state.listingViewer.items.map((it) => (it.id === updated.id ? { ...it, rating: updated.rating, cull_flag: updated.cull_flag } : it));
          }
          syncCullUI(updated);
          syncCardCullBadges(updated);
          invalidateViewCache();
          if (Object.prototype.hasOwnProperty.call(patch, 'rating')) {
            notify(patch.rating > 0 ? `${t('已设为')} ${patch.rating} ${t('星')}` : t('已清除评分'));
          } else if (patch.cull_flag === 'pick') {
            notify(t('已标记精选'));
          } else if (patch.cull_flag === 'reject') {
            notify(t('已标记淘汰'));
          } else {
            notify(t('已清除选片标记'));
          }
        } catch (error) {
          notify(error?.message || t('操作失败，请稍后重试。'), 'error');
        } finally {
          cullBusy = false;
          for (const b of starButtons) if (b.isConnected) b.disabled = false;
          for (const b of flagButtons.values()) if (b.isConnected) b.disabled = false;
        }
      };

      for (let s = 1; s <= 5; s++) {
        const starBtn = el('button', 'viewer-cull-star', '★');
        starBtn.type = 'button';
        starBtn.dataset.rating = String(s);
        starBtn.addEventListener('click', () => {
          const cur = Math.trunc(Number(state.currentImage?.rating || 0));
          applyCulling({ rating: cur === s ? 0 : s });
        });
        starButtons.push(starBtn);
        starsWrap.append(starBtn);
      }

      for (const [val, label, shortcut] of [['pick', '精选', 'y'], ['reject', '淘汰', 'x'], ['none', '清除', 'u']]) {
        const btn = el('button', `button ghost small viewer-cull-flag-btn is-${val}`, t(label));
        btn.type = 'button';
        btn.dataset.cullFlag = val;
        btn.title = `${t(label)} (${shortcut})`;
        btn.setAttribute('aria-label', `${t(label)} (${shortcut})`);
        btn.addEventListener('click', () => applyCulling({ cull_flag: val }));
        flagButtons.set(val, btn);
        flagsWrap.append(btn);
      }

      syncCullUI(activeImage);
      const controlsRow = el('div', 'viewer-cull-controls');
      controlsRow.append(starsWrap, flagsWrap);
      cullPanel.append(cullLabel, controlsRow);
      inspectorBody.append(cullPanel);

      activeCullingApi = {
        setRating(digit) {
          const cur = Math.trunc(Number(state.currentImage?.rating || 0));
          applyCulling({ rating: cur === digit ? 0 : digit });
        },
        setFlag(flag) {
          applyCulling({ cull_flag: flag });
        },
      };
    }

    const albumRow = el('p', 'viewer-album');
    const syncAlbumRow = (item) => {
      albumRow.replaceChildren();
      if (item.album_title && item.album_id) {
        albumRow.append(document.createTextNode('相册：'), routeLink(item.album_title, '/album/' + item.album_id));
        albumRow.hidden = false;
      } else {
        albumRow.hidden = true;
      }
    };
    syncAlbumRow(activeImage);
    inspectorBody.append(albumRow);
    if (image.description) inspectorBody.append(el('p', 'image-description', image.description));
    if (image.moderation_status && image.moderation_status !== 'approved') {
      inspectorBody.append(el('p', 'notice', image.moderation_status === 'pending' ? '此图片正在等待审核，尚未公开展示。' : '此图片未通过审核，仅你和内容管理员可见。'));
    }

    const metadataLinks = el('div', 'content-tags');
    const syncMetadataLinks = (item) => {
      metadataLinks.replaceChildren();
      renderMetadataLinks({
        el,
        features: state.features,
        routeLink: (label, path, className) => routeLink(label, path + (item.owned ? '?scope=mine' : ''), className),
      }, metadataLinks, item);
    };
    syncMetadataLinks(activeImage);
    inspectorBody.append(metadataLinks);

    const privacyNote = el('p', 'image-privacy-note');
    const syncPrivacyNote = (item) => {
      const nextPrivacy = effectivePrivacy(item);
      if (nextPrivacy === 'public') {
        privacyNote.textContent = '';
        privacyNote.hidden = true;
        return;
      }
      let message = nextPrivacy === 'private'
        ? (item.owned ? '此图片受私密或相册密码限制，复制链接不会授予他人访问权。' : '此图片受所在相册的访问权限约束。')
        : '仅链接可见，不会出现在公开图库中。';
      if (nextPrivacy !== item.visibility && item.album_title) message += ` 当前受相册“${item.album_title}”的权限约束。`;
      privacyNote.textContent = message;
      privacyNote.hidden = false;
    };
    syncPrivacyNote(activeImage);
    inspectorBody.append(privacyNote);

    const tabs = el('nav', 'viewer-tabs');
    tabs.setAttribute('role', 'tablist');
    tabs.setAttribute('aria-label', '图片信息');
    const panels = el('div', 'viewer-panels');

    const about = el('section', 'viewer-tab-panel');
    about.dataset.panel = 'about';
    const info = el('dl', 'viewer-info');
    let visibilityDd = null;
    for (const [label, value] of [
      ['类型', videoMedia ? '视频' : '图片'],
      ['文件名', image.filename],
      ['尺寸', `${image.width} × ${image.height}`],
      ['大小', bytes(image.size)],
      ['格式', image.mime],
      ['上传时间', dateText(image.created_at)],
      ['可见性', privacyName[effectivePrivacy(activeImage)]],
    ]) {
      const dd = el('dd', '', value);
      if (label === '可见性') visibilityDd = dd;
      info.append(el('dt', '', label), dd);
    }
    about.append(info);
    appendMediaInformation(about, image, {
      onGearSearch: (query) => {
        const targetUrl = '/search/images?q=' + encodeURIComponent(query);
        if (state.listingViewer) closeListingViewer({ skipHistory: true });
        navigate(targetUrl);
      },
    });
    if (state.features.uploads && (image.owned || ['admin', 'manager'].includes(state.user?.role)) && image.exif_mode !== 'remove' && ['image/jpeg', 'image/png', 'image/webp'].includes(image.mime) && !Object.keys(image.exif || {}).length) {
      const capture = makeButton('读取拍摄信息', 'secondary small', async () => {
        capture.disabled = true;
        try {
          const result = await api('/api/images/' + image.id + '/capture-info', { method: 'POST', body: {} });
          if (version !== state.routeVersion || !capture.isConnected) return;
          if (Object.keys(result.image?.exif || {}).length) {
            notify('拍摄信息已读取');
            await renderImagePage(image.id, version, target);
          } else {
            capture.replaceWith(el('p', 'muted', '此图片没有可展示的拍摄信息。'));
          }
        } catch (error) {
          if (version === state.routeVersion && capture.isConnected) notify(error.message, 'error');
        } finally {
          if (capture.isConnected) capture.disabled = false;
        }
      });
      about.append(capture, el('p', 'muted form-hint', '按需读取此图片的拍摄信息，不会批量下载整个图库。'));
    }
    const canStripExif = Boolean(
      state.features.uploads
      && state.user
      && !videoMedia
      && (activeImage.owned || state.user.role === 'admin')
      && ['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/bmp', 'image/avif'].includes(activeImage.mime)
      && (Object.keys(activeImage.exif || {}).length > 0 || Boolean(activeImage.has_location)),
    );
    if (canStripExif) {
      const stripBtn = makeButton(t('清除隐私 EXIF / GPS'), 'danger small', () => {
        openConfirmModal({ el, t }, {
          title: t('清除隐私 EXIF / GPS'),
          message: t('将安全移除原图中的 EXIF、GPS 位置、IPTC、XMP 与注释等隐私元数据，并生成新的存储文件指纹。'),
          notice: t('此操作不可撤销；不会影响其他共享同一原始文件的图片副本。'),
          confirmLabel: t('确认清除'),
          danger: true,
          onConfirm: async () => {
            const result = await api(`/api/images/${encodeURIComponent(activeImage.id)}/strip-exif`, {
              method: 'POST',
              body: {},
            });
            const updated = result?.image;
            if (updated) {
              activeImage = updated;
              state.currentImage = updated;
              state.galleryItems = state.galleryItems.map((it) => (it.id === updated.id ? { ...it, ...updated } : it));
              if (state.listingViewer) {
                state.listingViewer.dirty = true;
                state.listingViewer.items = state.listingViewer.items.map((it) => (it.id === updated.id ? { ...it, ...updated } : it));
              }
            }
            invalidateViewCache();
            notify(t('已清除原图 EXIF / GPS 隐私信息'));
            if (version === state.routeVersion) {
              await renderImagePage(activeImage.id, version, target);
            }
          },
        });
      });
      stripBtn.id = 'viewer-strip-exif-btn';
      const stripWrap = el('div', 'viewer-privacy-actions');
      stripWrap.append(stripBtn);
      about.append(stripWrap);
    }

    const aiCard = el('section', 'inspector-ai-card');
    aiCard.id = 'viewer-ai-card';
    const syncAiCard = (item) => {
      const caption = typeof item.ai_caption === 'string' ? item.ai_caption.trim() : '';
      const ocrText = typeof item.ocr_text === 'string' ? item.ocr_text.trim() : '';
      const canAnalyze = Boolean(
        state.features.ai_tagging
        && state.user
        && (item.owned || state.user.role === 'admin')
        && !isVideoMedia(item)
      );
      const jobState = item.ai_job?.state || '';
      if (!caption && !ocrText && !canAnalyze) {
        aiCard.replaceChildren();
        aiCard.hidden = true;
        return;
      }
      aiCard.hidden = false;

      const head = el('div', 'inspector-ai-head');
      const titleWrap = el('div', 'inspector-ai-title');
      titleWrap.append(viewerIcon('sparkles'), el('h3', 'inspector-section-title', t('AI 描述 / 识别文字')));
      head.append(titleWrap);

      const statusBadge = el('span', 'pg-badge');
      statusBadge.id = 'viewer-ai-status';
      if (jobState === 'pending') {
        statusBadge.className = 'pg-badge is-warn';
        statusBadge.textContent = t('排队分析中');
      } else if (jobState === 'processing') {
        statusBadge.className = 'pg-badge is-accent';
        statusBadge.textContent = t('正在分析');
      } else if (jobState === 'failed') {
        statusBadge.className = 'pg-badge is-danger';
        statusBadge.textContent = t('分析失败');
      } else if (caption || ocrText || jobState === 'done') {
        statusBadge.className = 'pg-badge is-ok';
        statusBadge.textContent = t('已完成');
      } else {
        statusBadge.hidden = true;
      }
      head.append(statusBadge);

      const nodes = [head];
      if (caption) {
        const capBlock = el('div', 'inspector-ai-block');
        const capText = el('p', 'inspector-ai-caption', caption);
        capText.id = 'viewer-ai-caption';
        capBlock.append(el('div', 'inspector-ai-label', t('AI 画面描述')), capText);
        nodes.push(capBlock);
      }
      if (ocrText) {
        const ocrBlock = el('div', 'inspector-ai-block');
        const ocrHead = el('div', 'inspector-ai-label-row');
        ocrHead.append(
          el('span', 'inspector-ai-label', t('识别文字 (OCR)')),
          makeButton(t('复制文字'), 'ghost small', () => copyText(ocrText))
        );
        const ocrPre = el('pre', 'inspector-ai-ocr', ocrText);
        ocrPre.id = 'viewer-ai-ocr';
        ocrBlock.append(ocrHead, ocrPre);
        nodes.push(ocrBlock);
      }
      if (canAnalyze) {
        const actionRow = el('div', 'inspector-ai-actions');
        const btnLabel = (caption || ocrText) ? t('重新 AI 分析 / 提取文字') : t('AI 分析 / 提取文字');
        const analyzeBtn = makeButton(btnLabel, 'secondary small', async () => {
          analyzeBtn.disabled = true;
          try {
            const res = await api(`/api/images/${encodeURIComponent(item.id)}/ai-analyze`, { method: 'POST', body: {} });
            if (!aiCard.isConnected || version !== state.routeVersion) return;
            const nextJob = res?.job || { state: 'pending' };
            item.ai_job = nextJob;
            activeImage.ai_job = nextJob;
            syncAiCard(activeImage);
            notify(res?.already_queued ? t('该图片已在 AI 分析队列中') : t('已加入 AI 分析队列，等待后台 Worker 处理'));
          } catch (error) {
            if (aiCard.isConnected && version === state.routeVersion) {
              notify(error.message || t('无法提交 AI 分析任务'), 'error');
            }
          } finally {
            if (analyzeBtn.isConnected) {
              analyzeBtn.disabled = (activeImage.ai_job?.state === 'pending' || activeImage.ai_job?.state === 'processing');
            }
          }
        });
        analyzeBtn.id = 'viewer-ai-analyze';
        analyzeBtn.disabled = jobState === 'pending' || jobState === 'processing';
        actionRow.append(analyzeBtn);
        nodes.push(actionRow);
      }
      aiCard.replaceChildren(...nodes);
    };
    syncAiCard(activeImage);
    about.append(aiCard);

    const colorCard = buildColorInspector(photo, viewer, videoMedia, version);
    if (colorCard) {
      about.append(colorCard.node);
    }

    const similarStrip = buildSimilarStrip(image, videoMedia, version);
    if (similarStrip) {
      about.append(similarStrip);
    }

    const embed = el('section', 'viewer-tab-panel');
    embed.dataset.panel = 'embed';
    embed.hidden = true;
    const select = el('select', 'embed-format');
    select.id = 'image-embed-format';
    const formats = {
      url: [videoMedia ? '视频链接' : '图片链接', formatMediaCode(activeImage, 'url', safeShareTitle)],
      markdown: ['Markdown', formatMediaCode(activeImage, 'markdown', safeShareTitle)],
      html: ['HTML', formatMediaCode(activeImage, 'html', safeShareTitle)],
      bbcode: ['BBCode', formatMediaCode(activeImage, 'bbcode', safeShareTitle)],
    };
    for (const [key, [label]] of Object.entries(formats)) {
      const option = el('option', '', label);
      option.value = key;
      select.append(option);
    }
    const preferredEmbed = preferences.getCopyFormat();
    select.value = formats[preferredEmbed] ? preferredEmbed : 'url';
    const code = el('textarea', 'code-output');
    code.readOnly = true;
    code.rows = 4;
    code.value = formatMediaCode(activeImage, select.value, safeShareTitle);
    code.setAttribute('aria-label', '嵌入代码');
    select.addEventListener('change', () => { code.value = formatMediaCode(activeImage, select.value, safeShareTitle); });
    embed.append(select, code, makeButton(t('复制'), 'secondary small', () => copyText(code.value)));

    const share = el('section', 'viewer-tab-panel');
    share.dataset.panel = 'share';
    share.hidden = true;
    const link = el('input');
    link.readOnly = true;
    link.value = image.url_viewer;
    share.append(el('label', '', '页面链接'), link, makeButton('复制页面链接', 'secondary small', () => copyText(image.url_viewer)));
    if (activeImage.owned && state.features.share_links && state.features.accounts) {
      const panelShareBtn = makeButton(t('管理独立分享链接'), 'primary small', openShareDlg);
      panelShareBtn.id = 'viewer-tab-share-links';
      share.append(panelShareBtn);
    }
    const oembedBlock = el('div', 'viewer-oembed-block');
    const syncOembedBlock = (item) => {
      oembedBlock.replaceChildren();
      const nextPrivacy = effectivePrivacy(item);
      if (state.features.oembed && nextPrivacy === 'public' && (!item.moderation_status || item.moderation_status === 'approved')) {
        const address = new URL('/oembed', location.origin);
        address.searchParams.set('url', item.url_viewer);
        address.searchParams.set('format', 'json');
        const input = el('input');
        input.id = 'image-oembed-url';
        input.readOnly = true;
        input.value = address.href;
        input.setAttribute('aria-label', 'oEmbed 地址');
        oembedBlock.append(el('label', '', 'oEmbed 地址'), input, makeButton('复制 oEmbed 地址', 'secondary small', () => copyText(address.href)));
        if (state.site.private) oembedBlock.append(el('p', 'muted form-hint', '本站的嵌入信息需要登录后读取。'));
        oembedBlock.hidden = false;
      } else {
        oembedBlock.hidden = true;
      }
    };
    syncOembedBlock(activeImage);
    share.append(oembedBlock);

    const syncInspectorFromImage = (updated) => {
      activeImage = updated;
      meta.textContent = formatMetaLine(updated);
      syncAlbumRow(updated);
      syncMetadataLinks(updated);
      syncPrivacyNote(updated);
      if (visibilityDd) visibilityDd.textContent = privacyName[effectivePrivacy(updated)];
      if (coverBtn) coverBtn.hidden = !updated.album_id;
      syncOembedBlock(updated);
      syncAiCard(updated);
      updateNeighbors();
      syncQuickCopyUI();
    };

    const inlineOrganize = buildInlineOrganize(image, version, syncInspectorFromImage);
    if (inlineOrganize) about.append(inlineOrganize);

    panels.append(about, embed, share);
    for (const [key, text] of [['about', '关于'], ['embed', '嵌入代码'], ['share', '分享']]) {
      const panel = $(`[data-panel="${key}"]`, panels);
      panel.id = `viewer-panel-${key}-${image.id}`;
      panel.setAttribute('role', 'tabpanel');
      panel.tabIndex = 0;
      const button = makeButton(text, key === 'about' ? 'active' : '', () => {
        for (const section of $$('[data-panel]', panels)) section.hidden = section.dataset.panel !== key;
        for (const tab of $$('[role="tab"]', tabs)) {
          const active = tab.dataset.tab === key;
          tab.classList.toggle('active', active);
          tab.setAttribute('aria-selected', String(active));
          tab.tabIndex = active ? 0 : -1;
        }
      });
      button.id = `viewer-tab-${key}-${image.id}`;
      button.dataset.tab = key;
      button.setAttribute('role', 'tab');
      button.setAttribute('aria-controls', panel.id);
      button.setAttribute('aria-selected', String(key === 'about'));
      button.tabIndex = key === 'about' ? 0 : -1;
      panel.setAttribute('aria-labelledby', button.id);
      tabs.append(button);
    }

    tabs.addEventListener('keydown', (event) => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      const items = $$('[role="tab"]', tabs);
      const current = items.indexOf(event.target);
      if (current < 0) return;
      event.preventDefault();
      event.stopPropagation();
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : (current + (event.key === 'ArrowRight' ? 1 : -1) + items.length) % items.length;
      items[next].focus({ preventScroll: true });
      items[next].click();
    });

    inspectorBody.append(tabs, panels);
    content.append(inspectorBody);

    const main = el('div', 'listing-viewer-main');
    main.append(tools, viewer);
    if (playbackNote) main.append(playbackNote);
    main.append(thumbs);
    page.replaceChildren(main, content);

    const prevCleanup = stageCtrl.destroy;
    state.viewerCleanup = () => {
      prevCleanup();
      colorCard?.destroy?.();
      if (activePageEl === page) activePageEl = null;
      if (activeZoomApi === stageCtrl) activeZoomApi = null;
    };

    view.replaceChildren(page);
    prefetchViewerBoundary(image, version);
  }

  function buildColorInspector(photo, viewer, videoMedia, version) {
    if (videoMedia) return null;
    const card = el('details', 'inspector-color-card');
    card.id = 'viewer-color-inspector';
    card.open = true;
    const summary = el('summary', 'inspector-color-summary', t('色彩分布与主色'));
    const body = el('div', 'inspector-color-body');
    const histWrap = el('div', 'inspector-histogram-wrap');
    histWrap.id = 'viewer-rgb-histogram';
    const swatchesWrap = el('div', 'inspector-color-swatches');
    swatchesWrap.id = 'viewer-color-swatches';
    body.append(histWrap, swatchesWrap);
    card.append(summary, body);
    card.hidden = true;

    let sampled = false;
    const toHex = (r, g, b) => '#' + [r, g, b].map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('').toUpperCase();

    const buildChannelPath = (bins, maxVal) => {
      const n = bins.length;
      if (!maxVal) return '';
      const step = 256 / (n - 1);
      let d = 'M0,62 ';
      for (let i = 0; i < n; i++) {
        const x = (i * step).toFixed(1);
        const y = (62 - (bins[i] / maxVal) * 56).toFixed(1);
        d += `L${x},${y} `;
      }
      d += 'L256,62 Z';
      return d;
    };

    const sample = () => {
      if (sampled || version !== state.routeVersion || !card.isConnected) return;
      if (!photo.complete || photo.naturalWidth <= 0 || viewer.classList.contains('image-failed')) return;
      sampled = true;
      try {
        const size = 64;
        const canvas = document.createElement('canvas');
        canvas.width = size;
        canvas.height = size;
        const ctx2d = canvas.getContext('2d', { willReadFrequently: true });
        if (!ctx2d) { card.hidden = true; return; }
        ctx2d.drawImage(photo, 0, 0, size, size);
        const data = ctx2d.getImageData(0, 0, size, size).data;

        const rBins = new Uint32Array(32);
        const gBins = new Uint32Array(32);
        const bBins = new Uint32Array(32);
        const buckets = new Map();
        let opaqueCount = 0;

        for (let i = 0; i < data.length; i += 4) {
          const a = data[i + 3];
          if (a < 128) continue;
          const r = data[i];
          const g = data[i + 1];
          const b = data[i + 2];
          opaqueCount++;
          rBins[r >> 3]++;
          gBins[g >> 3]++;
          bBins[b >> 3]++;
          const key = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
          let entry = buckets.get(key);
          if (!entry) { entry = { count: 0, r: 0, g: 0, b: 0 }; buckets.set(key, entry); }
          entry.count++;
          entry.r += r;
          entry.g += g;
          entry.b += b;
        }
        if (!opaqueCount) { card.hidden = true; return; }

        let maxBin = 1;
        for (let i = 0; i < 32; i++) {
          if (rBins[i] > maxBin) maxBin = rBins[i];
          if (gBins[i] > maxBin) maxBin = gBins[i];
          if (bBins[i] > maxBin) maxBin = bBins[i];
        }

        const svgNS = 'http://www.w3.org/2000/svg';
        const svg = document.createElementNS(svgNS, 'svg');
        svg.setAttribute('viewBox', '0 0 256 64');
        svg.setAttribute('class', 'inspector-histogram-svg');
        svg.setAttribute('aria-hidden', 'true');
        for (const [bins, color] of [[rBins, '#D95B4E'], [gBins, '#4A9E6D'], [bBins, '#4B7EC2']]) {
          const p = document.createElementNS(svgNS, 'path');
          p.setAttribute('d', buildChannelPath(bins, maxBin));
          p.setAttribute('fill', color);
          p.setAttribute('fill-opacity', '0.32');
          p.setAttribute('stroke', color);
          p.setAttribute('stroke-width', '1');
          svg.append(p);
        }
        histWrap.replaceChildren(svg);

        const ranked = [...buckets.values()].sort((a, b) => b.count - a.count).map((e) => ({
          r: e.r / e.count, g: e.g / e.count, b: e.b / e.count, count: e.count,
        }));
        const chosen = [];
        for (const cand of ranked) {
          if (chosen.length >= 5) break;
          const tooClose = chosen.some((c) => Math.hypot(c.r - cand.r, c.g - cand.g, c.b - cand.b) < 36);
          if (!tooClose) chosen.push(cand);
        }
        for (const cand of ranked) {
          if (chosen.length >= 5) break;
          if (!chosen.includes(cand)) chosen.push(cand);
        }

        const frag = document.createDocumentFragment();
        for (const c of chosen) {
          const hex = toHex(c.r, c.g, c.b);
          const btn = el('button', 'inspector-swatch-btn');
          btn.type = 'button';
          btn.dataset.hex = hex;
          btn.title = `${t('按此颜色搜索')} ${hex}`;
          btn.setAttribute('aria-label', `${t('按此颜色搜索')} ${hex}`);
          const chip = el('span', 'inspector-swatch-chip');
          chip.style.backgroundColor = hex;
          const codeSpan = el('span', 'inspector-swatch-hex pg-mono', hex);
          btn.append(chip, codeSpan);
          btn.addEventListener('click', () => {
            const targetUrl = '/search/images?q=' + encodeURIComponent('color:' + hex.toLowerCase());
            if (state.listingViewer) closeListingViewer({ skipHistory: true });
            navigate(targetUrl);
          });
          frag.append(btn);
        }
        swatchesWrap.replaceChildren(frag);
        card.hidden = false;
      } catch {
        card.hidden = true;
      }
    };

    const onLoad = () => sample();
    if (photo.complete && photo.naturalWidth > 0) {
      requestAnimationFrame(sample);
    } else {
      photo.addEventListener('load', onLoad, { once: true });
    }
    return {
      node: card,
      destroy: () => photo.removeEventListener('load', onLoad),
    };
  }

  function buildSimilarStrip(image, videoMedia, version) {
    if (videoMedia) return null;
    const section = el('section', 'inspector-similar-strip');
    section.id = 'viewer-similar-strip';
    const heading = el('h3', 'inspector-section-title', t('相似图片'));
    const body = el('div', 'inspector-similar-body');
    body.append(el('span', 'muted form-hint', t('正在查找相似图片…')));
    section.append(heading, body);

    if (image.has_dhash === false) {
      body.replaceChildren(el('span', 'muted form-hint', t('暂无相似图片')));
      return section;
    }

    const req = api(`/api/images/${encodeURIComponent(image.id)}/similar?threshold=10&limit=12`, {
      signal: state.routeController?.signal,
    });
    req.then((res) => {
      if (!section.isConnected || version !== state.routeVersion) return;
      const items = Array.isArray(res?.items) ? res.items : [];
      if (!items.length) {
        body.replaceChildren(el('span', 'muted form-hint', t('暂无视觉相似图片')));
        return;
      }
      const grid = el('div', 'inspector-similar-grid');
      for (const item of items) {
        const link = routeLink('', imageViewerPath(item), 'inspector-similar-tile');
        link.title = `${item.title || item.filename || item.id} · ${item.similarity ?? ''}%`;
        const img = el('img');
        img.src = item.thumb_url;
        img.alt = item.title || item.filename || '';
        img.loading = 'lazy';
        img.decoding = 'async';
        if (item.sensitive_blurred) img.classList.add('sensitive-thumbnail');
        const badge = el('span', 'inspector-similar-score pg-tabular', `${Math.round(Number(item.similarity || 0))}%`);
        link.append(img, badge);
        grid.append(link);
      }
      body.replaceChildren(grid);
    }).catch((error) => {
      if (!section.isConnected || error?.name === 'AbortError' || version !== state.routeVersion) return;
      body.replaceChildren(el('span', 'muted form-hint', t('暂无视觉相似图片')));
    });

    return section;
  }

  function handleKeyDown(event) {
    if (event.isComposing || event.keyCode === 229) return false;
    if (!canonicalPath(location.pathname, state.site).startsWith('/image/') || !state.currentImage) return false;
    if ($$('dialog[open]').some((dialog) => dialog.id !== 'listing-viewer')) return false;
    if (event.ctrlKey || event.metaKey || event.altKey) return false;
    if (isEditingTarget(event.target)) return false;
    if (event.target instanceof HTMLMediaElement || event.target instanceof HTMLCanvasElement) return false;
    if (event.target instanceof Element && event.target.closest('[role="tablist"]')) return false;

    if (event.key === 'Escape') {
      if (state.listingViewer) return false;
      if (!document.fullscreenElement) {
        event.preventDefault();
        navigate(state.imageReturnPath || '/explore/recent');
        return true;
      }
      return false;
    }

    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault();
      navigateImage(event.key === 'ArrowLeft' ? -1 : 1);
      return true;
    }

    const lower = event.key.toLowerCase();
    if (lower === 'i' && !event.shiftKey) {
      event.preventDefault();
      toggleInspector();
      return true;
    }
    if (lower === 'c' && !event.shiftKey) {
      event.preventDefault();
      triggerQuickCopy();
      return true;
    }
    if (lower === 's' && !event.shiftKey) {
      const favBtn = $('#viewer-favorite-btn', activePageEl);
      if (favBtn && !favBtn.disabled) {
        event.preventDefault();
        favBtn.click();
        return true;
      }
      return false;
    }
    if (lower === 'p' && !event.shiftKey) {
      const slideBtn = $('#viewer-slideshow-btn', activePageEl);
      if (slideBtn) {
        event.preventDefault();
        slideBtn.click();
        return true;
      }
      return false;
    }
    if (lower === 'f' && !event.shiftKey) {
      event.preventDefault();
      const targetEl = state.listingViewer?.dialog || activePageEl;
      if (document.fullscreenElement) {
        document.exitFullscreen?.().catch(() => {});
      } else if (typeof targetEl?.requestFullscreen === 'function') {
        targetEl.requestFullscreen().catch(() => notify(t('此浏览器暂不支持全屏，请使用查看原图。')));
      }
      return true;
    }
    if (lower === 'd' && !event.shiftKey) {
      const dl = $('.inspector-download-btn', activePageEl);
      if (dl?.href) {
        event.preventDefault();
        dl.click();
        return true;
      }
      return false;
    }
    if (!event.shiftKey && state.currentImage?.owned && activeCullingApi) {
      if (/^[1-5]$/.test(event.key)) {
        event.preventDefault();
        activeCullingApi.setRating(Number(event.key));
        return true;
      }
      if (lower === 'y') {
        event.preventDefault();
        activeCullingApi.setFlag('pick');
        return true;
      }
      if (lower === 'x') {
        event.preventDefault();
        activeCullingApi.setFlag('reject');
        return true;
      }
      if (lower === 'u') {
        event.preventDefault();
        activeCullingApi.setFlag('none');
        return true;
      }
    }
    if (event.key === ' ' && !event.shiftKey) {
      if (event.target instanceof HTMLButtonElement || event.target instanceof HTMLAnchorElement) return false;
      if (isVideoMedia(state.currentImage)) {
        const video = $('video.video-media', activePageEl);
        if (video) {
          event.preventDefault();
          if (video.paused) video.play().catch(() => {});
          else video.pause();
          return true;
        }
        return false;
      }
      event.preventDefault();
      activeZoomApi?.toggleZoom?.();
      return true;
    }
    if (event.key === '+' || event.key === '=') {
      event.preventDefault();
      activeZoomApi?.zoomIn?.();
      return true;
    }
    if (event.key === '-' || event.key === '_') {
      event.preventDefault();
      activeZoomApi?.zoomOut?.();
      return true;
    }
    if (event.key === '0') {
      event.preventDefault();
      activeZoomApi?.resetZoom?.();
      return true;
    }
    return false;
  }

  return {
    listingImagePath: listingImageId,
    openListingViewer,
    showListingImage,
    closeListingViewer,
    restoreListingScroll,
    renderImagePage,
    navigateImage,
    handleKeyDown,
    syncQuickCopyUI,
    toggleInspector,
  };
}

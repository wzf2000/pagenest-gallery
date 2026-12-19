// Full-screen ambient slideshow mode (<dialog id="slideshow-dialog">).
// Zero external dependencies; respects prefers-reduced-motion; auto-hides HUD after 3s idle.

const INTERVAL_OPTIONS = [3000, 5000, 8000, 15000];
const HUD_IDLE_MS = 3000;

function iconSvg(name) {
  const paths = {
    play: ['M6 4l14 8-14 8V4Z'],
    pause: ['M7 4h4v16H7z', 'M13 4h4v16h-4z'],
    prev: ['m15 18-6-6 6-6'],
    next: ['m9 18 6-6-6-6'],
    shuffle: ['M16 3h5v5', 'M4 20 21 3', 'M21 16v5h-5', 'M15 15l6 6', 'M4 4l5 5'],
    motion: ['M4 8V4h4', 'M20 8V4h-4', 'M4 16v4h4', 'M20 16v4h-4', 'M9 12h6', 'M12 9v6'],
    fullscreen: ['M8 3H5a2 2 0 0 0-2 2v3', 'M21 8V5a2 2 0 0 0-2-2h-3', 'M3 16v3a2 2 0 0 0 2 2h3', 'M16 21h3a2 2 0 0 0 2-2v-3'],
    close: ['M18 6 6 18', 'm6 6 12 12'],
  };
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  for (const [k, v] of Object.entries({
    viewBox: '0 0 24 24',
    width: '18',
    height: '18',
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': '1.8',
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
    'aria-hidden': 'true',
  })) {
    svg.setAttribute(k, v);
  }
  for (const d of paths[name] || paths.play) {
    const p = document.createElementNS(svg.namespaceURI, 'path');
    p.setAttribute('d', d);
    svg.append(p);
  }
  return svg;
}

function slideSrc(item) {
  if (!item || typeof item !== 'object') return '';
  const isVideo = typeof item.mime === 'string' && item.mime.startsWith('video/');
  if (isVideo) return item.medium_url || item.thumb_url || '';
  return item.medium_url || item.url || item.thumb_url || '';
}

function isPlayableItem(item) {
  return Boolean(slideSrc(item));
}

function buildOrder(length, startPos, shuffle) {
  const arr = Array.from({ length }, (_, i) => i);
  if (!shuffle || length <= 1) return arr;
  const rest = arr.filter((i) => i !== startPos);
  for (let i = rest.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [rest[i], rest[j]] = [rest[j], rest[i]];
  }
  return [startPos, ...rest];
}

function formatSlideDate(item, ctx) {
  const raw = item?.captured_at || item?.created_at || '';
  if (!raw) return '';
  if (typeof ctx?.dateText === 'function') return ctx.dateText(raw);
  return String(raw).slice(0, 10);
}

export function openSlideshow(ctx, { items = [], startIndex = 0, title = '' } = {}) {
  const t = typeof ctx?.t === 'function' ? ctx.t : (s) => s;
  const el = typeof ctx?.el === 'function' ? ctx.el : (tag, cls = '', text) => {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = String(text);
    return node;
  };
  const notify = typeof ctx?.notify === 'function' ? ctx.notify : () => {};

  const validItems = (Array.isArray(items) ? items : []).filter(isPlayableItem);
  if (!validItems.length) {
    notify(t('没有可放映的图片'), 'error');
    return null;
  }

  document.getElementById('slideshow-dialog')?.remove();

  const reducedMotion = typeof matchMedia === 'function'
    && matchMedia('(prefers-reduced-motion: reduce)').matches;

  let initialItemIdx = Math.max(0, Math.min(startIndex, validItems.length - 1));
  if (Array.isArray(items) && items[startIndex]) {
    const targetId = items[startIndex].id;
    const foundIdx = targetId ? validItems.findIndex((it) => it.id === targetId) : -1;
    if (foundIdx >= 0) initialItemIdx = foundIdx;
  }

  let playing = validItems.length > 1;
  let intervalMs = 5000;
  let shuffle = false;
  let kenBurns = !reducedMotion;
  let order = buildOrder(validItems.length, initialItemIdx, false);
  let cursor = order.indexOf(initialItemIdx);
  if (cursor < 0) cursor = 0;

  let slideTimer = 0;
  let hudTimer = 0;
  let activeLayerIdx = 0;
  let closed = false;
  const opener = document.activeElement;
  const preloaded = new Set();

  const dialog = el('dialog', 'pg-slideshow-dialog');
  dialog.id = 'slideshow-dialog';
  dialog.setAttribute('aria-label', t('幻灯片放映'));
  if (reducedMotion) dialog.classList.add('is-reduced-motion');

  const stage = el('div', 'pg-slideshow-stage');
  const layerA = el('div', 'pg-slideshow-layer is-active');
  const imgA = document.createElement('img');
  imgA.alt = '';
  imgA.decoding = 'async';
  layerA.append(imgA);

  const layerB = el('div', 'pg-slideshow-layer');
  const imgB = document.createElement('img');
  imgB.alt = '';
  imgB.decoding = 'async';
  layerB.append(imgB);

  const layers = [
    { wrap: layerA, img: imgA },
    { wrap: layerB, img: imgB },
  ];
  stage.append(layerA, layerB);

  // Top HUD
  const topHud = el('header', 'pg-slideshow-hud pg-slideshow-hud-top');
  const metaWrap = el('div', 'pg-slideshow-meta');
  const titleEl = el('strong', 'pg-slideshow-title', title || '');
  titleEl.id = 'slideshow-title';
  const subRow = el('div', 'pg-slideshow-sub');
  const counterEl = el('span', 'pg-slideshow-counter pg-tabular');
  counterEl.id = 'slideshow-counter';
  const dateEl = el('span', 'pg-slideshow-date');
  subRow.append(counterEl, dateEl);
  metaWrap.append(titleEl, subRow);

  const topActions = el('div', 'pg-slideshow-top-actions');
  const motionBtn = el('button', `pg-slideshow-btn${kenBurns ? ' is-active' : ''}`);
  motionBtn.type = 'button';
  motionBtn.id = 'slideshow-kenburns-btn';
  motionBtn.setAttribute('aria-pressed', String(kenBurns));
  motionBtn.setAttribute('aria-label', t('柔和慢推效果'));
  motionBtn.title = t('柔和慢推效果');
  motionBtn.append(iconSvg('motion'));

  const shuffleBtn = el('button', 'pg-slideshow-btn');
  shuffleBtn.type = 'button';
  shuffleBtn.id = 'slideshow-shuffle-btn';
  shuffleBtn.setAttribute('aria-pressed', 'false');
  shuffleBtn.setAttribute('aria-label', t('随机播放'));
  shuffleBtn.title = t('随机播放');
  shuffleBtn.append(iconSvg('shuffle'));

  const fsBtn = el('button', 'pg-slideshow-btn');
  fsBtn.type = 'button';
  fsBtn.id = 'slideshow-fullscreen-btn';
  fsBtn.setAttribute('aria-label', t('切换全屏'));
  fsBtn.title = `${t('切换全屏')} (f)`;
  fsBtn.append(iconSvg('fullscreen'));

  const closeBtn = el('button', 'pg-slideshow-btn pg-slideshow-close');
  closeBtn.type = 'button';
  closeBtn.id = 'slideshow-close-btn';
  closeBtn.setAttribute('aria-label', t('退出放映'));
  closeBtn.title = `${t('退出放映')} (Esc)`;
  closeBtn.append(iconSvg('close'));

  topActions.append(motionBtn, shuffleBtn, fsBtn, closeBtn);
  topHud.append(metaWrap, topActions);

  // Bottom HUD
  const bottomHud = el('footer', 'pg-slideshow-hud pg-slideshow-hud-bottom');
  const progressTrack = el('div', 'pg-slideshow-progress');
  progressTrack.setAttribute('role', 'progressbar');
  progressTrack.setAttribute('aria-valuemin', '1');
  progressTrack.setAttribute('aria-valuemax', String(validItems.length));
  const progressFill = el('div', 'pg-slideshow-progress-fill');
  progressTrack.append(progressFill);

  const controlsRow = el('div', 'pg-slideshow-controls');
  const navGroup = el('div', 'pg-slideshow-nav-group');

  const prevBtn = el('button', 'pg-slideshow-btn');
  prevBtn.type = 'button';
  prevBtn.id = 'slideshow-prev-btn';
  prevBtn.setAttribute('aria-label', t('上一张'));
  prevBtn.title = `${t('上一张')} (←)`;
  prevBtn.append(iconSvg('prev'));

  const playBtn = el('button', 'pg-slideshow-btn pg-slideshow-play');
  playBtn.type = 'button';
  playBtn.id = 'slideshow-play-btn';
  playBtn.setAttribute('aria-label', t(playing ? '暂停放映' : '继续放映'));
  playBtn.setAttribute('aria-pressed', String(playing));
  playBtn.title = `${t(playing ? '暂停放映' : '继续放映')} (Space)`;
  playBtn.append(iconSvg(playing ? 'pause' : 'play'));

  const nextBtn = el('button', 'pg-slideshow-btn');
  nextBtn.type = 'button';
  nextBtn.id = 'slideshow-next-btn';
  nextBtn.setAttribute('aria-label', t('下一张'));
  nextBtn.title = `${t('下一张')} (→)`;
  nextBtn.append(iconSvg('next'));

  navGroup.append(prevBtn, playBtn, nextBtn);

  const intervalGroup = el('div', 'pg-slideshow-interval');
  const intervalLabel = el('span', 'pg-slideshow-interval-label', t('切换间隔'));
  const intervalSelect = el('select', 'pg-slideshow-select');
  intervalSelect.id = 'slideshow-interval-select';
  intervalSelect.setAttribute('aria-label', t('切换间隔'));
  for (const ms of INTERVAL_OPTIONS) {
    const opt = document.createElement('option');
    opt.value = String(ms);
    opt.textContent = `${ms / 1000}s`;
    if (ms === intervalMs) opt.selected = true;
    intervalSelect.append(opt);
  }
  intervalGroup.append(intervalLabel, intervalSelect);

  controlsRow.append(navGroup, intervalGroup);
  bottomHud.append(progressTrack, controlsRow);

  dialog.append(stage, topHud, bottomHud);
  document.body.append(dialog);

  const clearTimers = () => {
    if (slideTimer) {
      clearTimeout(slideTimer);
      slideTimer = 0;
    }
    if (hudTimer) {
      clearTimeout(hudTimer);
      hudTimer = 0;
    }
  };

  const showHud = () => {
    if (closed) return;
    dialog.classList.remove('is-hud-hidden');
    if (hudTimer) clearTimeout(hudTimer);
    if (playing) {
      hudTimer = setTimeout(() => {
        if (!closed && playing && !dialog.contains(document.activeElement?.closest?.('select'))) {
          dialog.classList.add('is-hud-hidden');
        }
      }, HUD_IDLE_MS);
    }
  };

  const syncPlayButton = () => {
    playBtn.replaceChildren(iconSvg(playing ? 'pause' : 'play'));
    playBtn.setAttribute('aria-pressed', String(playing));
    playBtn.setAttribute('aria-label', t(playing ? '暂停放映' : '继续放映'));
    playBtn.title = `${t(playing ? '暂停放映' : '继续放映')} (Space)`;
    dialog.classList.toggle('is-paused', !playing);
  };

  const syncKenBurns = () => {
    dialog.classList.toggle('has-ken-burns', kenBurns && !reducedMotion);
    motionBtn.classList.toggle('is-active', kenBurns && !reducedMotion);
    motionBtn.setAttribute('aria-pressed', String(kenBurns && !reducedMotion));
    if (reducedMotion) motionBtn.disabled = true;
  };

  const scheduleNext = () => {
    if (slideTimer) {
      clearTimeout(slideTimer);
      slideTimer = 0;
    }
    if (closed || !playing || validItems.length <= 1) return;
    slideTimer = setTimeout(() => {
      go(1);
    }, intervalMs);
  };

  const preloadNext = () => {
    if (validItems.length <= 1) return;
    const nextCursor = (cursor + 1) % order.length;
    const nextItem = validItems[order[nextCursor]];
    const src = slideSrc(nextItem);
    if (!src || preloaded.has(src)) return;
    preloaded.add(src);
    const probe = new Image();
    probe.decoding = 'async';
    probe.src = src;
  };

  const showSlide = ({ immediate = false } = {}) => {
    const item = validItems[order[cursor]];
    if (!item) return;
    const src = slideSrc(item);
    if (!src) return;

    const nextLayerIdx = immediate ? activeLayerIdx : (activeLayerIdx === 0 ? 1 : 0);
    const outgoing = layers[activeLayerIdx];
    const incoming = layers[nextLayerIdx];

    incoming.img.alt = item.title || item.filename || '';
    incoming.img.src = src;
    incoming.wrap.classList.remove('is-kb-active');
    void incoming.wrap.offsetWidth;

    if (!immediate && outgoing !== incoming) {
      outgoing.wrap.classList.remove('is-active');
      incoming.wrap.classList.add('is-active');
      activeLayerIdx = nextLayerIdx;
    } else {
      incoming.wrap.classList.add('is-active');
    }
    if (kenBurns && !reducedMotion) {
      incoming.wrap.classList.add('is-kb-active');
    }

    titleEl.textContent = item.title || item.filename || title || t('幻灯片放映');
    counterEl.textContent = `${cursor + 1} / ${validItems.length}`;
    dateEl.textContent = formatSlideDate(item, ctx);
    progressTrack.setAttribute('aria-valuenow', String(cursor + 1));
    const pct = ((cursor + 1) / validItems.length) * 100;
    progressFill.style.setProperty('--pg-slide-progress', `${pct.toFixed(2)}%`);

    preloadNext();
    scheduleNext();
  };

  const go = (delta) => {
    if (closed || validItems.length <= 1) return;
    cursor = (cursor + delta + order.length) % order.length;
    showSlide();
    showHud();
  };

  const togglePlay = () => {
    if (validItems.length <= 1) return;
    playing = !playing;
    syncPlayButton();
    if (playing) {
      scheduleNext();
      showHud();
    } else {
      if (slideTimer) {
        clearTimeout(slideTimer);
        slideTimer = 0;
      }
      if (hudTimer) {
        clearTimeout(hudTimer);
        hudTimer = 0;
      }
      dialog.classList.remove('is-hud-hidden');
    }
  };

  const toggleFullscreen = async () => {
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen();
      } else if (typeof dialog.requestFullscreen === 'function') {
        await dialog.requestFullscreen();
      }
    } catch {
      notify(t('此浏览器暂不支持全屏放映'));
    }
  };

  const onKeyDown = (event) => {
    if (closed || event.isComposing || event.ctrlKey || event.metaKey || event.altKey) return;
    showHud();
    if (event.key === 'ArrowRight') {
      event.preventDefault();
      go(1);
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault();
      go(-1);
    } else if (event.key === ' ') {
      if (event.target instanceof HTMLSelectElement) return;
      event.preventDefault();
      togglePlay();
    } else if (event.key.toLowerCase() === 'f') {
      event.preventDefault();
      void toggleFullscreen();
    } else if (event.key === 'Escape') {
      if (document.fullscreenElement) return;
      event.preventDefault();
      dialog.close();
    }
  };

  const onPointerActivity = () => showHud();
  const onStageClick = (event) => {
    if (event.target === stage || event.target === layerA || event.target === layerB || event.target === imgA || event.target === imgB) {
      showHud();
    }
  };

  prevBtn.addEventListener('click', () => go(-1));
  nextBtn.addEventListener('click', () => go(1));
  playBtn.addEventListener('click', togglePlay);
  fsBtn.addEventListener('click', () => { void toggleFullscreen(); });
  closeBtn.addEventListener('click', () => dialog.close());
  motionBtn.addEventListener('click', () => {
    if (reducedMotion) return;
    kenBurns = !kenBurns;
    syncKenBurns();
    layers[activeLayerIdx].wrap.classList.toggle('is-kb-active', kenBurns);
    showHud();
  });
  shuffleBtn.addEventListener('click', () => {
    const currentItemIdx = order[cursor];
    shuffle = !shuffle;
    order = buildOrder(validItems.length, currentItemIdx, shuffle);
    cursor = 0;
    shuffleBtn.classList.toggle('is-active', shuffle);
    shuffleBtn.setAttribute('aria-pressed', String(shuffle));
    counterEl.textContent = `${cursor + 1} / ${validItems.length}`;
    preloadNext();
    showHud();
  });
  intervalSelect.addEventListener('change', () => {
    const nextMs = Number(intervalSelect.value);
    if (INTERVAL_OPTIONS.includes(nextMs)) {
      intervalMs = nextMs;
      scheduleNext();
    }
    showHud();
  });

  dialog.addEventListener('keydown', onKeyDown);
  dialog.addEventListener('pointermove', onPointerActivity);
  dialog.addEventListener('pointerdown', onPointerActivity);
  dialog.addEventListener('focusin', onPointerActivity);
  stage.addEventListener('click', onStageClick);

  const cleanup = () => {
    if (closed) return;
    closed = true;
    clearTimers();
    dialog.removeEventListener('keydown', onKeyDown);
    dialog.removeEventListener('pointermove', onPointerActivity);
    dialog.removeEventListener('pointerdown', onPointerActivity);
    dialog.removeEventListener('focusin', onPointerActivity);
    stage.removeEventListener('click', onStageClick);
    if (document.fullscreenElement === dialog) {
      document.exitFullscreen?.().catch(() => {});
    }
    dialog.remove();
    if (opener && opener.isConnected && typeof opener.focus === 'function') {
      opener.focus({ preventScroll: true });
    }
  };
  dialog.addEventListener('close', cleanup, { once: true });

  syncPlayButton();
  syncKenBurns();
  if (validItems.length <= 1) {
    prevBtn.disabled = true;
    nextBtn.disabled = true;
    playBtn.disabled = true;
    shuffleBtn.disabled = true;
  }

  dialog.showModal();
  showSlide({ immediate: true });
  showHud();
  return dialog;
}

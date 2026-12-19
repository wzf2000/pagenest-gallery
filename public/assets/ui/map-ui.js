// Zero-external-tile offline SVG footprints map (/map) with server-side clustering,
// pan/zoom, year/camera filters, and slide-over cluster photo drawer.

const SVG_NS = 'http://www.w3.org/2000/svg';
const MAP_W = 1000;
const MAP_H = 500;
const ZOOM_MIN = 1;
const ZOOM_MAX = 8;

// Simplified geographic [longitude, latitude] coastline rings for Equirectangular projection.
// Zero third-party tiles or external URLs — 100% self-hosted, offline, and CSP-clean.
const CONTINENT_RINGS = [
  // North America
  [[-168,66],[-162,70],[-140,70],[-125,70],[-110,69],[-94,69],[-80,63],[-76,58],[-64,59],[-55,51],[-64,45],[-70,42],[-75,35],[-81,25],[-83,30],[-94,29],[-97,22],[-88,21],[-84,10],[-79,8],[-83,10],[-87,13],[-95,16],[-105,20],[-111,26],[-117,32],[-123,38],[-124,48],[-135,57],[-152,60],[-162,56],[-166,61]],
  // Greenland
  [[-55,61],[-44,60],[-22,70],[-18,80],[-34,83],[-58,82],[-70,76],[-58,69]],
  // Cuba & Hispaniola
  [[-84,22],[-79,23],[-74,20],[-77,20],[-82,21]],
  // South America
  [[-78,9],[-72,12],[-62,10],[-50,0],[-35,-6],[-38,-14],[-43,-23],[-52,-33],[-63,-41],[-68,-54],[-73,-53],[-75,-43],[-71,-30],[-71,-18],[-81,-5],[-78,2]],
  // Europe (mainland)
  [[-9,37],[-9,43],[-2,43],[-4,48],[2,51],[8,54],[10,58],[5,60],[12,66],[22,70],[32,69],[35,66],[30,60],[28,55],[24,57],[21,55],[15,54],[12,54],[6,51],[4,48],[0,44],[3,42],[12,44],[16,40],[18,40],[15,38],[10,43],[5,43],[0,39],[-5,36]],
  // UK & Ireland
  [[-6,50],[1,51],[1,54],[-2,58],[-5,58],[-6,55],[-4,52]],
  [[-10,52],[-6,52],[-6,55],[-9,55]],
  // Iceland
  [[-24,64],[-14,64],[-14,66],[-23,66]],
  // Scandinavia / Balkans detail filler (Greece)
  [[19,40],[24,41],[26,38],[22,37],[20,39]],
  // Africa
  [[-17,15],[-13,28],[-6,36],[10,37],[15,32],[25,32],[32,31],[39,20],[43,12],[51,12],[45,2],[40,-5],[41,-15],[35,-24],[28,-33],[18,-34],[14,-22],[12,-6],[9,4],[2,6],[-8,5],[-14,10]],
  // Madagascar
  [[44,-25],[47,-25],[50,-14],[48,-12],[44,-18]],
  // Asia (mainland + Middle East + India + SE Asia)
  [[26,41],[35,42],[41,42],[45,40],[49,42],[53,45],[44,50],[32,58],[40,66],[60,69],[78,72],[105,74],[130,72],[152,70],[178,66],[170,60],[162,56],[156,50],[142,52],[135,44],[129,40],[126,35],[124,40],[120,38],[122,31],[120,25],[114,22],[108,21],[109,13],[104,10],[101,13],[103,2],[100,4],[98,16],[94,16],[89,22],[82,16],[77,8],[72,20],[67,25],[58,23],[55,26],[48,30],[50,24],[58,21],[52,15],[44,13],[39,22],[34,29],[36,36],[27,37]],
  // Sri Lanka
  [[80,6],[82,7],[81,10],[80,8]],
  // Japan (Honshu + Hokkaido + Kyushu simplified)
  [[130,31],[133,34],[137,35],[140,35],[141,38],[141,41],[140,42],[139,39],[136,36],[132,34],[129,33]],
  [[140,42],[145,43],[144,45],[141,44]],
  // Taiwan
  [[120,22],[122,25],[121,25],[120,23]],
  // Philippines
  [[120,14],[123,14],[122,19],[120,18]],
  [[122,7],[126,7],[126,10],[123,9]],
  // Indonesia (Sumatra, Java, Borneo, Sulawesi, New Guinea)
  [[95,5],[100,2],[105,-5],[102,-4],[96,2]],
  [[106,-6],[115,-8],[114,-9],[106,-7]],
  [[109,1],[115,5],[119,1],[116,-4],[110,-3]],
  [[120,-4],[122,1],[125,1],[122,-5]],
  [[132,-2],[141,-3],[150,-10],[146,-10],[138,-8],[134,-5]],
  // Australia
  [[114,-22],[122,-18],[130,-12],[136,-12],[142,-11],[146,-18],[153,-27],[151,-34],[148,-38],[140,-38],[131,-32],[122,-34],[115,-34],[113,-27]],
  // Tasmania
  [[145,-41],[148,-41],[147,-43],[145,-43]],
  // New Zealand
  [[172,-35],[178,-38],[175,-42],[173,-40]],
  [[167,-46],[172,-43],[174,-41],[170,-42],[167,-45]],
  // Antarctica (restrained bottom band)
  [[-180,-74],[-140,-73],[-100,-72],[-65,-65],[-55,-68],[-20,-71],[20,-70],[60,-68],[110,-67],[155,-69],[180,-73],[180,-86],[-180,-86]],
];

function project(lng, lat) {
  const x = ((lng + 180) / 360) * MAP_W;
  const y = ((90 - lat) / 180) * MAP_H;
  return [x, y];
}

function ringToPath(ring) {
  return ring.map(([lng, lat], idx) => {
    const [x, y] = project(lng, lat);
    return `${idx === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`;
  }).join('') + 'Z';
}

function svgEl(tag, attrs = {}) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    node.setAttribute(k, String(v));
  }
  return node;
}

function buildWorldSvg(t) {
  const svg = svgEl('svg', {
    viewBox: `0 0 ${MAP_W} ${MAP_H}`,
    class: 'pg-map-svg',
    role: 'img',
    'aria-label': t('离线世界矢量足迹地图'),
    preserveAspectRatio: 'xMidYMid meet',
  });

  // Subtle background ocean
  svg.append(svgEl('rect', {
    x: 0, y: 0, width: MAP_W, height: MAP_H,
    class: 'pg-map-ocean',
  }));

  // Graticule every 30°
  const grid = svgEl('g', { class: 'pg-map-graticule', 'aria-hidden': 'true' });
  for (let lng = -150; lng <= 150; lng += 30) {
    const [x] = project(lng, 0);
    grid.append(svgEl('line', {
      x1: x.toFixed(1), y1: 0, x2: x.toFixed(1), y2: MAP_H,
      class: lng === 0 ? 'is-axis' : '',
    }));
  }
  for (let lat = -60; lat <= 60; lat += 30) {
    const [, y] = project(0, lat);
    grid.append(svgEl('line', {
      x1: 0, y1: y.toFixed(1), x2: MAP_W, y2: y.toFixed(1),
      class: lat === 0 ? 'is-axis' : '',
    }));
  }
  svg.append(grid);

  const land = svgEl('g', { class: 'pg-map-continents', 'aria-hidden': 'true' });
  for (const ring of CONTINENT_RINGS) {
    land.append(svgEl('path', { d: ringToPath(ring), class: 'pg-map-land' }));
  }
  svg.append(land);
  return svg;
}

function formatCoord(lat, lng) {
  const ns = lat >= 0 ? 'N' : 'S';
  const ew = lng >= 0 ? 'E' : 'W';
  return `${Math.abs(Number(lat)).toFixed(2)}° ${ns}, ${Math.abs(Number(lng)).toFixed(2)}° ${ew}`;
}

function safeThumbUrl(raw) {
  if (typeof raw !== 'string' || !raw) return null;
  try {
    const url = new URL(raw, location.origin);
    return url.origin === location.origin && ['http:', 'https:'].includes(url.protocol) ? url.href : null;
  } catch {
    return null;
  }
}

function clusterSizeClass(count) {
  if (count >= 20) return 'is-lg';
  if (count >= 5) return 'is-md';
  return 'is-sm';
}

export async function renderMapView(ctx, view, version) {
  const { state, el, t, api, routeLink, makeButton, siteTitle, navigate, dateText } = ctx;
  if (!state.features?.photo_map) {
    view.replaceChildren(
      el('div', 'content-width empty-state', ''),
    );
    const box = view.firstElementChild;
    box.append(el('h1', '', t('足迹地图已关闭')), routeLink(t('返回首页'), '/', 'button secondary'));
    siteTitle(t('足迹地图'));
    return;
  }
  if (!state.user) {
    navigate('/login?next=' + encodeURIComponent('/map'), { replace: true });
    return;
  }

  siteTitle(t('足迹地图'));

  const page = el('section', 'content-width pg-map-page');
  const head = el('header', 'pg-map-header');
  const headCopy = el('div', 'pg-map-header-copy');
  headCopy.append(
    el('h1', '', t('足迹地图')),
    el('p', 'muted pg-map-subtitle', t('仅自己可见的私密拍摄足迹 · 离线矢量世界地图，零第三方瓦片请求。')),
  );
  const summaryBadge = el('span', 'badge pg-map-total tabular-nums', '—');
  summaryBadge.id = 'map-total-badge';
  head.append(headCopy, summaryBadge);

  const controls = el('div', 'pg-map-controls');
  const filters = el('div', 'pg-map-filters');

  const yearLabel = el('label', 'screen-reader-only', t('按年份筛选'));
  yearLabel.htmlFor = 'map-filter-year';
  const yearSelect = el('select', 'pg-map-select');
  yearSelect.id = 'map-filter-year';
  yearSelect.setAttribute('aria-label', t('按年份筛选'));
  yearSelect.append(Object.assign(el('option', '', t('全部年份')), { value: '' }));

  const cameraLabel = el('label', 'screen-reader-only', t('按相机筛选'));
  cameraLabel.htmlFor = 'map-filter-camera';
  const cameraSelect = el('select', 'pg-map-select');
  cameraSelect.id = 'map-filter-camera';
  cameraSelect.setAttribute('aria-label', t('按相机筛选'));
  cameraSelect.append(Object.assign(el('option', '', t('全部相机')), { value: '' }));

  const gridLabel = el('label', 'screen-reader-only', t('聚类粒度'));
  gridLabel.htmlFor = 'map-filter-grid';
  const gridSelect = el('select', 'pg-map-select');
  gridSelect.id = 'map-filter-grid';
  gridSelect.setAttribute('aria-label', t('聚类粒度'));
  for (const [val, label] of [
    ['12', t('宽范围聚类 (12°)')],
    ['6', t('默认聚类 (6°)')],
    ['2', t('城市级聚类 (2°)')],
    ['0.5', t('精细聚类 (0.5°)')],
  ]) {
    const opt = el('option', '', label);
    opt.value = val;
    if (val === '6') opt.selected = true;
    gridSelect.append(opt);
  }
  filters.append(yearLabel, yearSelect, cameraLabel, cameraSelect, gridLabel, gridSelect);

  const zoomBar = el('div', 'pg-map-zoom-bar');
  const zoomOutBtn = makeButton('−', 'button secondary small pg-map-zoom-btn', () => setZoom(scale / 1.4));
  zoomOutBtn.id = 'map-zoom-out';
  zoomOutBtn.setAttribute('aria-label', t('缩小地图'));
  const zoomLabel = el('span', 'pg-map-zoom-label tabular-nums', '100%');
  zoomLabel.id = 'map-zoom-level';
  const zoomInBtn = makeButton('+', 'button secondary small pg-map-zoom-btn', () => setZoom(scale * 1.4));
  zoomInBtn.id = 'map-zoom-in';
  zoomInBtn.setAttribute('aria-label', t('放大地图'));
  const zoomResetBtn = makeButton(t('重置'), 'button ghost small', () => resetView());
  zoomResetBtn.id = 'map-zoom-reset';
  zoomBar.append(zoomOutBtn, zoomLabel, zoomInBtn, zoomResetBtn);

  controls.append(filters, zoomBar);

  const workspace = el('div', 'pg-map-workspace');
  const stage = el('div', 'pg-map-stage');
  stage.id = 'map-stage';
  stage.tabIndex = 0;
  stage.setAttribute('aria-label', t('可拖拽缩放的足迹地图画布'));

  const inner = el('div', 'pg-map-stage-inner');
  inner.append(buildWorldSvg(t));
  const pinLayer = el('div', 'pg-map-pins');
  pinLayer.id = 'map-pins-layer';
  inner.append(pinLayer);

  const statusOverlay = el('div', 'pg-map-overlay-state');
  statusOverlay.id = 'map-empty-state';
  statusOverlay.hidden = true;

  stage.append(inner, statusOverlay);

  const drawer = el('aside', 'pg-map-drawer');
  drawer.id = 'map-cluster-drawer';
  drawer.hidden = true;
  drawer.setAttribute('aria-label', t('聚类照片列表'));
  drawer.setAttribute('aria-live', 'polite');

  const drawerHead = el('div', 'pg-map-drawer-head');
  const drawerTitleWrap = el('div', 'pg-map-drawer-title-wrap');
  const drawerTitle = el('h2', '', '');
  drawerTitle.id = 'map-drawer-title';
  const drawerMeta = el('p', 'muted pg-map-drawer-meta tabular-nums', '');
  drawerMeta.id = 'map-drawer-meta';
  drawerTitleWrap.append(drawerTitle, drawerMeta);
  const drawerClose = makeButton('×', 'close-button', () => closeDrawer());
  drawerClose.id = 'map-drawer-close';
  drawerClose.setAttribute('aria-label', t('关闭照片抽屉'));
  drawerHead.append(drawerTitleWrap, drawerClose);

  const drawerBody = el('div', 'pg-map-drawer-grid');
  drawerBody.id = 'map-drawer-grid';
  drawer.append(drawerHead, drawerBody);

  workspace.append(stage, drawer);
  page.append(head, controls, workspace);
  view.replaceChildren(page);

  let scale = 1;
  let tx = 0;
  let ty = 0;
  let activeClusterId = null;
  let lastClusters = [];
  let fetchSeq = 0;
  let abortCtrl = null;
  let dragging = false;
  let dragStartX = 0;
  let dragStartY = 0;
  let dragOriginX = 0;
  let dragOriginY = 0;
  let movedDistance = 0;

  function clampPan() {
    const rect = stage.getBoundingClientRect();
    const w = rect.width || MAP_W;
    const h = rect.height || MAP_H;
    const maxPanX = Math.max(0, (w * (scale - 1)) / 2);
    const maxPanY = Math.max(0, (h * (scale - 1)) / 2);
    tx = Math.max(-maxPanX, Math.min(maxPanX, tx));
    ty = Math.max(-maxPanY, Math.min(maxPanY, ty));
  }

  function applyTransform() {
    clampPan();
    inner.style.transform = `translate3d(${tx.toFixed(1)}px, ${ty.toFixed(1)}px, 0) scale(${scale.toFixed(3)})`;
    inner.style.setProperty('--map-scale', scale.toFixed(3));
    zoomLabel.textContent = `${Math.round(scale * 100)}%`;
    zoomOutBtn.disabled = scale <= ZOOM_MIN + 0.01;
    zoomInBtn.disabled = scale >= ZOOM_MAX - 0.01;
  }

  function setZoom(nextScale) {
    scale = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, Number(nextScale) || 1));
    applyTransform();
  }

  function resetView() {
    scale = 1;
    tx = 0;
    ty = 0;
    applyTransform();
  }

  function closeDrawer() {
    activeClusterId = null;
    drawer.hidden = true;
    workspace.classList.remove('has-drawer');
    for (const btn of pinLayer.querySelectorAll('.pg-map-cluster')) {
      btn.classList.remove('is-selected');
      btn.setAttribute('aria-expanded', 'false');
    }
  }

  function openClusterDrawer(cluster) {
    activeClusterId = cluster.id;
    drawerTitle.textContent = `${cluster.count} ${t('张照片')}`;
    drawerMeta.textContent = formatCoord(cluster.lat, cluster.lng);
    drawerBody.replaceChildren();

    const items = Array.isArray(cluster.items) ? cluster.items : [];
    for (const item of items) {
      const card = el('a', 'pg-map-drawer-card');
      card.href = '/image/' + encodeURIComponent(item.id);
      const src = safeThumbUrl(item.thumb_url);
      if (src) {
        const img = el('img', 'pg-map-drawer-thumb');
        img.src = src;
        img.alt = item.title || '';
        img.loading = 'lazy';
        img.decoding = 'async';
        card.append(img);
      }
      const caption = el('div', 'pg-map-drawer-cap');
      caption.append(el('span', 'pg-map-drawer-item-title', item.title || item.id));
      const metaParts = [];
      if (item.captured_at) metaParts.push(dateText(item.captured_at));
      if (item.camera) metaParts.push(item.camera);
      if (metaParts.length) {
        caption.append(el('span', 'muted pg-map-drawer-item-meta', metaParts.join(' · ')));
      }
      card.append(caption);
      card.addEventListener('click', (event) => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
        event.preventDefault();
        const targetPath = '/image/' + encodeURIComponent(item.id);
        if (typeof ctx.openListingViewer === 'function') {
          ctx.openListingViewer(targetPath, card);
        } else {
          navigate(targetPath);
        }
      });
      drawerBody.append(card);
    }

    if (cluster.count > items.length) {
      drawerBody.append(
        el('p', 'muted pg-map-drawer-more', `${t('已展示最近')} ${items.length} / ${cluster.count} ${t('张')}。`),
      );
    }

    for (const btn of pinLayer.querySelectorAll('.pg-map-cluster')) {
      const selected = btn.dataset.clusterId === cluster.id;
      btn.classList.toggle('is-selected', selected);
      btn.setAttribute('aria-expanded', String(selected));
    }

    drawer.hidden = false;
    workspace.classList.add('has-drawer');
  }

  function renderPins(clusters) {
    pinLayer.replaceChildren();
    lastClusters = Array.isArray(clusters) ? clusters : [];
    for (const cluster of lastClusters) {
      const [x, y] = project(Number(cluster.lng), Number(cluster.lat));
      const btn = el('button', `pg-map-cluster ${clusterSizeClass(cluster.count)}`);
      btn.type = 'button';
      btn.dataset.clusterId = cluster.id;
      btn.style.left = `${(x / MAP_W) * 100}%`;
      btn.style.top = `${(y / MAP_H) * 100}%`;
      btn.setAttribute('aria-expanded', String(activeClusterId === cluster.id));
      btn.setAttribute(
        'aria-label',
        `${cluster.count} ${t('张照片')} · ${formatCoord(cluster.lat, cluster.lng)}`,
      );
      btn.title = `${cluster.count} ${t('张照片')} (${formatCoord(cluster.lat, cluster.lng)})`;
      if (activeClusterId === cluster.id) btn.classList.add('is-selected');
      btn.append(el('span', 'pg-map-cluster-count tabular-nums', String(cluster.count)));
      btn.addEventListener('click', (event) => {
        event.stopPropagation();
        if (movedDistance > 6) return;
        openClusterDrawer(cluster);
      });
      pinLayer.append(btn);
    }
  }

  function syncFacetOptions(selectEl, defaultLabel, values, currentValue, formatLabel = (v) => v, getValue = (v) => v) {
    selectEl.replaceChildren();
    const def = el('option', '', defaultLabel);
    def.value = '';
    selectEl.append(def);
    for (const item of values || []) {
      const opt = el('option', '', formatLabel(item));
      opt.value = getValue(item);
      selectEl.append(opt);
    }
    selectEl.value = currentValue;
    if (selectEl.value !== currentValue) {
      selectEl.value = '';
    }
  }

  function renderEmptyState(mode) {
    statusOverlay.replaceChildren();
    const card = el('div', 'pg-map-empty-card');
    if (mode === 'no-geotagged') {
      card.append(
        el('h2', '', t('暂无带位置信息的照片')),
        el('p', 'muted', t('出于隐私保护，位置解析默认关闭。你可以按需前往偏好设置开启“保存个人拍摄位置”，新上传且保留 EXIF 的照片将显示在此私密地图上。')),
        routeLink(t('前往偏好设置'), '/settings/preferences', 'button primary small'),
      );
    } else if (mode === 'no-match') {
      card.append(
        el('h2', '', t('当前筛选条件下没有匹配位置')),
        el('p', 'muted', t('尝试放宽年份或相机筛选条件。')),
        makeButton(t('清除筛选'), 'button secondary small', () => {
          yearSelect.value = '';
          cameraSelect.value = '';
          loadPoints();
        }),
      );
    }
    statusOverlay.append(card);
    statusOverlay.hidden = false;
  }

  async function loadPoints() {
    abortCtrl?.abort();
    abortCtrl = new AbortController();
    const seq = ++fetchSeq;
    const qs = new URLSearchParams();
    if (yearSelect.value) qs.set('year', yearSelect.value);
    if (cameraSelect.value) qs.set('camera', cameraSelect.value);
    if (gridSelect.value) qs.set('grid', gridSelect.value);

    try {
      const data = await api('/api/map/points?' + qs.toString(), { signal: abortCtrl.signal });
      if (seq !== fetchSeq || version !== state.routeVersion || !page.isConnected) return;

      const total = Number(data.total_geotagged || 0);
      const matched = Number(data.matched_count || 0);
      summaryBadge.textContent = `${matched === total ? total : `${matched} / ${total}`} ${t('张定位照片')}`;

      syncFacetOptions(
        yearSelect,
        t('全部年份'),
        data.available_years || [],
        yearSelect.value,
        (y) => y,
        (y) => y,
      );
      syncFacetOptions(
        cameraSelect,
        t('全部相机'),
        data.available_cameras || [],
        cameraSelect.value,
        (c) => `${c.name} (${c.count})`,
        (c) => c.name,
      );

      renderPins(data.clusters || []);
      if (total === 0) {
        closeDrawer();
        renderEmptyState('no-geotagged');
      } else if (matched === 0) {
        closeDrawer();
        renderEmptyState('no-match');
      } else {
        statusOverlay.hidden = true;
        if (activeClusterId) {
          const found = lastClusters.find((c) => c.id === activeClusterId);
          if (found) openClusterDrawer(found);
          else closeDrawer();
        }
      }
    } catch (error) {
      if (error?.name === 'AbortError' || seq !== fetchSeq || version !== state.routeVersion || !page.isConnected) return;
      statusOverlay.replaceChildren(el('div', 'error-box', error.message || t('无法加载足迹地图数据')));
      statusOverlay.hidden = false;
    }
  }

  yearSelect.addEventListener('change', loadPoints);
  cameraSelect.addEventListener('change', loadPoints);
  gridSelect.addEventListener('change', loadPoints);

  stage.addEventListener('pointerdown', (event) => {
    if (event.target.closest('.pg-map-cluster') || event.target.closest('.pg-map-empty-card')) return;
    dragging = true;
    movedDistance = 0;
    dragStartX = event.clientX;
    dragStartY = event.clientY;
    dragOriginX = tx;
    dragOriginY = ty;
    stage.classList.add('is-dragging');
    stage.setPointerCapture?.(event.pointerId);
  });

  stage.addEventListener('pointermove', (event) => {
    if (!dragging) return;
    const dx = event.clientX - dragStartX;
    const dy = event.clientY - dragStartY;
    movedDistance = Math.hypot(dx, dy);
    tx = dragOriginX + dx;
    ty = dragOriginY + dy;
    applyTransform();
  });

  const endDrag = (event) => {
    if (!dragging) return;
    dragging = false;
    stage.classList.remove('is-dragging');
    if (event?.pointerId !== undefined) {
      try { stage.releasePointerCapture?.(event.pointerId); } catch {}
    }
    setTimeout(() => { movedDistance = 0; }, 0);
  };
  stage.addEventListener('pointerup', endDrag);
  stage.addEventListener('pointercancel', endDrag);

  stage.addEventListener('wheel', (event) => {
    if (event.ctrlKey || Math.abs(event.deltaY) > 0) {
      event.preventDefault();
      const factor = event.deltaY < 0 ? 1.18 : 1 / 1.18;
      setZoom(scale * factor);
    }
  }, { passive: false });

  const onKeyDown = (event) => {
    if (event.key === 'Escape' && !drawer.hidden) {
      event.preventDefault();
      closeDrawer();
    }
  };
  document.addEventListener('keydown', onKeyDown);

  state.pageCleanups.push(() => {
    abortCtrl?.abort();
    document.removeEventListener('keydown', onKeyDown);
  });

  applyTransform();
  await loadPoints();
}

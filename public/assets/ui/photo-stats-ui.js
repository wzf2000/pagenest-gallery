// Photography gear & EXIF analytics dashboard (/settings/stats) with pure native inline SVG charts.

const SVG_NS = 'http://www.w3.org/2000/svg';

function svgEl(tag, attrs = {}) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    node.setAttribute(k, String(v));
  }
  return node;
}

function buildCardHead(ctx, title, subtitle = '') {
  const head = ctx.el('div', 'pg-settings-card-head');
  head.append(ctx.el('h2', '', title));
  if (subtitle) head.append(ctx.el('p', 'muted', subtitle));
  return head;
}

function buildKpiCard(ctx, label, value, hint = '') {
  const card = ctx.el('div', 'pg-stats-kpi');
  card.append(
    ctx.el('span', 'muted pg-stats-kpi-label', label),
    ctx.el('strong', 'pg-stats-kpi-value tabular-nums', value),
  );
  if (hint) card.append(ctx.el('span', 'muted pg-stats-kpi-hint', hint));
  return card;
}

function buildHorizontalBars(ctx, items, { labelKey = 'label', emptyText = '', suffixFn = null } = {}) {
  const { el } = ctx;
  const list = Array.isArray(items) ? items : [];
  const maxCount = Math.max(0, ...list.map((it) => Number(it.count || 0)));
  if (!list.length || maxCount === 0) {
    return el('p', 'muted pg-stats-empty', emptyText);
  }
  const wrap = el('div', 'pg-stats-bars');
  for (const item of list) {
    const count = Number(item.count || 0);
    const pct = Number(item.percent || 0);
    const barRatio = maxCount > 0 ? Math.max(count > 0 ? 0.03 : 0, count / maxCount) : 0;

    const row = el('div', 'pg-stats-bar-row');
    const meta = el('div', 'pg-stats-bar-meta');
    const nameEl = el('span', 'pg-stats-bar-label', String(item[labelKey] || '—'));
    nameEl.title = String(item[labelKey] || '');
    const valText = suffixFn ? suffixFn(item) : `${count} (${pct}%)`;
    const valEl = el('span', 'muted pg-stats-bar-value tabular-nums', valText);
    meta.append(nameEl, valEl);

    const svg = svgEl('svg', {
      viewBox: '0 0 240 10',
      class: 'pg-stats-bar-svg',
      preserveAspectRatio: 'none',
      role: 'img',
      'aria-label': `${item[labelKey]}: ${valText}`,
    });
    svg.append(svgEl('rect', {
      x: 0, y: 0, width: 240, height: 10, rx: 5,
      class: 'pg-stats-bar-track',
    }));
    if (barRatio > 0) {
      svg.append(svgEl('rect', {
        x: 0, y: 0, width: (barRatio * 240).toFixed(2), height: 10, rx: 5,
        class: 'pg-stats-bar-fill',
      }));
    }

    row.append(meta, svg);
    wrap.append(row);
  }
  return wrap;
}

function buildMonthlyChart(ctx, monthly) {
  const { el, t } = ctx;
  const rows = Array.isArray(monthly) ? monthly : [];
  if (!rows.length) {
    return el('p', 'muted pg-stats-empty', t('暂无月度数据。'));
  }

  const W = 600;
  const H = 196;
  const padL = 32;
  const padR = 12;
  const padT = 22;
  const padB = 30;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const maxVal = Math.max(1, ...rows.map((r) => Number(r.count || 0)));
  const step = plotW / rows.length;
  const barW = Math.max(10, Math.min(28, step * 0.56));

  const svg = svgEl('svg', {
    viewBox: `0 0 ${W} ${H}`,
    class: 'pg-stats-monthly-svg',
    role: 'img',
    'aria-label': t('近 12 个月拍摄与上传活跃统计'),
  });

  // Gridlines
  for (const frac of [0, 0.5, 1]) {
    const y = padT + plotH * (1 - frac);
    svg.append(svgEl('line', {
      x1: padL, y1: y.toFixed(1), x2: W - padR, y2: y.toFixed(1),
      class: frac === 0 ? 'pg-stats-axis-line' : 'pg-stats-grid-line',
    }));
    const tick = svgEl('text', {
      x: padL - 6, y: (y + 3.5).toFixed(1),
      'text-anchor': 'end',
      class: 'pg-stats-axis-text',
    });
    tick.textContent = String(Math.round(maxVal * frac));
    svg.append(tick);
  }

  const points = [];
  rows.forEach((row, idx) => {
    const count = Number(row.count || 0);
    const cx = padL + step * idx + step / 2;
    const h = (count / maxVal) * plotH;
    const y = padT + plotH - h;
    points.push(`${cx.toFixed(1)},${y.toFixed(1)}`);

    const rect = svgEl('rect', {
      x: (cx - barW / 2).toFixed(1),
      y: y.toFixed(1),
      width: barW.toFixed(1),
      height: Math.max(count > 0 ? 2 : 0, h).toFixed(1),
      rx: 3,
      class: 'pg-stats-monthly-bar',
    });
    const title = svgEl('title');
    title.textContent = `${row.month}: ${count}`;
    rect.append(title);
    svg.append(rect);

    if (count > 0) {
      const valText = svgEl('text', {
        x: cx.toFixed(1),
        y: (y - 5).toFixed(1),
        'text-anchor': 'middle',
        class: 'pg-stats-bar-num',
      });
      valText.textContent = String(count);
      svg.append(valText);
    }

    const monthShort = String(row.month || '').slice(5);
    const label = svgEl('text', {
      x: cx.toFixed(1),
      y: H - 10,
      'text-anchor': 'middle',
      class: 'pg-stats-axis-text',
    });
    label.textContent = monthShort;
    svg.append(label);
  });

  if (points.length > 1 && rows.some((r) => Number(r.count || 0) > 0)) {
    svg.append(svgEl('polyline', {
      points: points.join(' '),
      class: 'pg-stats-monthly-line',
    }));
  }

  const wrap = el('div', 'pg-stats-chart-wrap');
  wrap.append(svg);
  return wrap;
}

export async function renderPhotoStats(ctx, body, version) {
  const { state, el, t, api, bytes, routeLink } = ctx;
  body.replaceChildren(el('div', 'loading', t('正在统计摄影与器材数据…')));

  let data;
  try {
    data = await api('/api/account/photo-stats', { signal: state.routeController?.signal });
  } catch (error) {
    if (error?.name === 'AbortError' || version !== state.routeVersion || !body.isConnected) return;
    body.replaceChildren(el('div', 'error-box', error.message || t('无法加载摄影统计数据')));
    return;
  }
  if (version !== state.routeVersion || !body.isConnected) return;

  const totals = data.totals || {};
  const root = el('div', 'pg-stats-page');

  const kpiGrid = el('section', 'pg-stats-kpi-grid');
  kpiGrid.setAttribute('aria-label', t('图库概览指标'));
  kpiGrid.append(
    buildKpiCard(ctx, t('图片总数'), String(totals.images || 0)),
    buildKpiCard(ctx, t('视频总数'), String(totals.videos || 0)),
    buildKpiCard(ctx, t('我的收藏'), String(totals.favorites || 0)),
    buildKpiCard(ctx, t('含 EXIF'), String(totals.with_exif || 0)),
    buildKpiCard(ctx, t('含拍摄位置'), String(totals.with_location || 0)),
    buildKpiCard(ctx, t('总占用空间'), bytes(totals.total_bytes || 0)),
  );
  root.append(kpiGrid);

  // Quick contextual link to private footprints map
  if (state.features?.photo_map !== false) {
    const mapBar = el('div', 'pg-stats-map-bar');
    if (Number(totals.with_location || 0) > 0) {
      mapBar.append(
        el('span', 'muted', `${t('已有')} ${totals.with_location} ${t('张照片记录了私密拍摄位置（仅自己可见）。')}`),
        routeLink(t('打开足迹地图'), '/map', 'button secondary small'),
      );
    } else {
      mapBar.append(
        el('span', 'muted', t('尚未保存拍摄位置；位置记录默认关闭，可在偏好设置中按需开启。')),
        routeLink(t('前往偏好设置'), '/settings/preferences', 'button ghost small'),
      );
    }
    root.append(mapBar);
  }

  // Monthly activity chart
  const monthlyCard = el('section', 'pg-settings-card pg-stats-card-wide');
  monthlyCard.append(
    buildCardHead(ctx, t('近 12 个月拍摄活跃度'), t('优先按拍摄时间 (EXIF) 统计，缺失时按上传时间归档。')),
    buildMonthlyChart(ctx, data.monthly),
  );
  root.append(monthlyCard);

  // Gear & exposure breakdown grid
  const grid = el('div', 'pg-stats-grid');

  const cameraCard = el('section', 'pg-settings-card');
  cameraCard.append(
    buildCardHead(ctx, t('常用相机 Top 10')),
    buildHorizontalBars(ctx, data.cameras, { labelKey: 'name', emptyText: t('暂无相机机身 EXIF 数据。') }),
  );

  const focalCard = el('section', 'pg-settings-card');
  focalCard.append(
    buildCardHead(ctx, t('焦段分布')),
    buildHorizontalBars(ctx, data.focal_lengths, { emptyText: t('暂无焦段 EXIF 数据。') }),
  );

  const apertureCard = el('section', 'pg-settings-card');
  apertureCard.append(
    buildCardHead(ctx, t('光圈分布')),
    buildHorizontalBars(ctx, data.apertures, { emptyText: t('暂无光圈 EXIF 数据。') }),
  );

  const isoCard = el('section', 'pg-settings-card');
  isoCard.append(
    buildCardHead(ctx, t('ISO 分布')),
    buildHorizontalBars(ctx, data.isos, { emptyText: t('暂无 ISO EXIF 数据。') }),
  );

  const formatCard = el('section', 'pg-settings-card');
  formatCard.append(
    buildCardHead(ctx, t('文件格式分布')),
    buildHorizontalBars(ctx, data.formats, {
      emptyText: t('暂无活跃媒体文件。'),
      suffixFn: (it) => `${it.count} · ${bytes(it.bytes || 0)} (${it.percent}%)`,
    }),
  );

  grid.append(cameraCard, focalCard, apertureCard, isoCard, formatCard);
  root.append(grid);

  body.replaceChildren(root);
}

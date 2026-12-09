// Deterministic zero-CLS justified image wall layout and responsive preview sizing.

const MIN_ASPECT_RATIO = 0.42;
const MAX_ASPECT_RATIO = 3.5;

export function targetRowHeightForViewport(viewportWidth = typeof window !== 'undefined' ? window.innerWidth : 1440) {
  if (viewportWidth >= 1024) return 240;
  if (viewportWidth >= 640) return 200;
  return 156;
}

export function clampAspectRatio(width, height) {
  const w = Number(width);
  const h = Number(height);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) {
    return 4 / 3;
  }
  return Math.min(MAX_ASPECT_RATIO, Math.max(MIN_ASPECT_RATIO, w / h));
}

/**
 * Partition image aspect ratios into balanced rows via dynamic programming.
 * Full rows align edge-to-edge; an incomplete final row stays left-aligned at <= targetHeight.
 */
export function computeJustifiedRows(ratios, containerWidth, { targetHeight = 240, gap = 6 } = {}) {
  const count = Array.isArray(ratios) ? ratios.length : 0;
  if (!count || !Number.isFinite(containerWidth) || containerWidth <= 0) return [];

  const safeTarget = Math.max(100, Number(targetHeight) || 240);
  const safeGap = Math.max(0, Number(gap) || 0);
  const maxRowHeight = safeTarget * 1.65;
  const minRowHeight = safeTarget * 0.52;
  const maxItemsPerRow = 16;

  const prefix = new Float64Array(count + 1);
  for (let i = 0; i < count; i++) {
    prefix[i + 1] = prefix[i] + ratios[i];
  }

  const dp = new Float64Array(count + 1).fill(Number.POSITIVE_INFINITY);
  const nextIndex = new Int32Array(count + 1).fill(-1);
  const rowMeta = new Array(count + 1);
  dp[count] = 0;

  for (let i = count - 1; i >= 0; i--) {
    const limit = Math.min(count, i + maxItemsPerRow);
    for (let j = i + 1; j <= limit; j++) {
      const rowCount = j - i;
      const totalGap = safeGap * (rowCount - 1);
      const avail = Math.max(40, containerWidth - totalGap);
      const sumRatios = prefix[j] - prefix[i];
      const justifiedHeight = avail / sumRatios;
      const isLast = j === count;

      let height;
      let justified;
      let cost;

      if (isLast) {
        const naturalWidth = sumRatios * safeTarget + totalGap;
        if (naturalWidth < containerWidth) {
          height = Math.min(safeTarget, justifiedHeight);
          justified = false;
          const fillRatio = Math.min(1, naturalWidth / containerWidth);
          const orphanPenalty = rowCount === 1 && fillRatio < 0.35 && count > 1 ? 0.18 : 0;
          cost = orphanPenalty + (1 - fillRatio) * 0.04;
        } else {
          height = justifiedHeight;
          justified = true;
          const diff = (height - safeTarget) / safeTarget;
          cost = diff * diff;
        }
      } else {
        if (rowCount > 1 && justifiedHeight < minRowHeight) break;
        if (rowCount > 1 && justifiedHeight > maxRowHeight) continue;
        height = justifiedHeight;
        justified = true;
        const diff = (height - safeTarget) / safeTarget;
        const singleTallPenalty = rowCount === 1 && height > maxRowHeight ? 10 : 0;
        cost = singleTallPenalty + diff * diff;
      }

      const candidate = cost + dp[j];
      if (candidate < dp[i]) {
        dp[i] = candidate;
        nextIndex[i] = j;
        rowMeta[i] = { start: i, end: j, height, justified };
      }
    }

    if (nextIndex[i] === -1) {
      const j = i + 1;
      const ratio = ratios[i];
      const height = Math.min(maxRowHeight, containerWidth / ratio);
      nextIndex[i] = j;
      rowMeta[i] = { start: i, end: j, height, justified: true };
      dp[i] = 100 + dp[j];
    }
  }

  const rows = [];
  let cursor = 0;
  while (cursor < count) {
    const meta = rowMeta[cursor];
    if (!meta) break;
    rows.push(meta);
    cursor = meta.end;
  }
  return rows;
}

export function createJustifiedGrid({ updateCardPreview, getColumns, onSquareColumnSync } = {}) {
  let observer = null;
  let observedGrid = null;
  let rafId = 0;
  let previewTimer = 0;
  let lastWidth = 0;
  let lastViewport = 0;
  let lastView = '';
  const cardWidths = new WeakMap();

  function measureContainer(grid) {
    const rectWidth = grid.getBoundingClientRect().width;
    const style = getComputedStyle(grid);
    const padX = (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0);
    const gap = parseFloat(style.columnGap) || parseFloat(style.gap) || 6;
    const width = Math.max(0, (rectWidth > 0 ? rectWidth : grid.clientWidth) - padX);
    return { width, gap };
  }

  function syncDirectChildren(grid, cards) {
    const existingCount = grid.children.length;
    if (existingCount === cards.length && cards.every((card, index) => grid.children[index] === card)) {
      return;
    }
    let prefixMatches = existingCount <= cards.length && existingCount > 0;
    if (prefixMatches) {
      for (let i = 0; i < existingCount; i++) {
        if (grid.children[i] !== cards[i]) {
          prefixMatches = false;
          break;
        }
      }
    }
    if (prefixMatches) {
      for (let i = existingCount; i < cards.length; i++) {
        grid.append(cards[i]);
      }
      return;
    }
    const focused = grid.contains(document.activeElement) ? document.activeElement : null;
    grid.replaceChildren(...cards);
    if (focused?.isConnected) focused.focus({ preventScroll: true });
  }

  function clearJustifiedInlineStyles(cards) {
    for (const card of cards) {
      card.style.flex = '';
      card.style.width = '';
      card.style.height = '';
    }
  }

  function refreshPreviews(grid) {
    if (!grid?.isConnected) return;
    const cards = grid.galleryCards || [...grid.querySelectorAll('.image-card')];
    for (const card of cards) {
      const width = cardWidths.get(card) || card.getBoundingClientRect().width;
      if (width > 0) updateCardPreview?.(card, width);
    }
  }

  function layout(grid, { updatePreviews = true } = {}) {
    if (!grid) return;
    const cards = grid.galleryCards || [...grid.querySelectorAll('.image-card')];
    const isAlbumGrid = grid.classList.contains('album-grid');
    const isJustified = !isAlbumGrid && grid.dataset.view === 'justified';

    if (!isJustified) {
      const count = typeof getColumns === 'function' ? getColumns() : 4;
      grid.style.setProperty('--columns', String(count));
      clearJustifiedInlineStyles(cards);
      syncDirectChildren(grid, cards);
      grid.galleryColumnCount = count;
      grid.galleryPlaced = cards.length;

      const { width, gap } = measureContainer(grid);
      const tileWidth = width > 0 ? Math.max(40, (width - gap * (count - 1)) / count) : (cards[0]?.getBoundingClientRect().width || 0);
      for (const card of cards) {
        if (tileWidth > 0) cardWidths.set(card, tileWidth);
        const img = card.querySelector('img');
        if (updatePreviews || !img?.getAttribute('src')) {
          if (tileWidth > 0) updateCardPreview?.(card, tileWidth);
        }
      }
      lastWidth = width;
      lastViewport = typeof window !== 'undefined' ? window.innerWidth : 0;
      lastView = grid.dataset.view || 'square';
      observe(grid);
      return;
    }

    grid.style.removeProperty('--columns');
    syncDirectChildren(grid, cards);
    grid.galleryColumnCount = null;
    grid.galleryPlaced = cards.length;

    const { width, gap } = measureContainer(grid);
    if (width <= 0 || !cards.length) {
      observe(grid);
      return;
    }

    const viewportWidth = typeof window !== 'undefined' ? window.innerWidth : 1440;
    const targetHeight = targetRowHeightForViewport(viewportWidth);
    const ratios = cards.map((card) => clampAspectRatio(card.galleryImage?.width, card.galleryImage?.height));
    const rows = computeJustifiedRows(ratios, width, { targetHeight, gap });

    for (const row of rows) {
      const rowCount = row.end - row.start;
      const rowHeight = Math.round(row.height * 100) / 100;

      if (row.justified) {
        const avail = Math.max(40, width - gap * (rowCount - 1) - 0.5);
        let totalRaw = 0;
        for (let i = row.start; i < row.end; i++) {
          totalRaw += ratios[i] * rowHeight;
        }
        const scale = totalRaw > 0 ? avail / totalRaw : 1;
        for (let i = row.start; i < row.end; i++) {
          const card = cards[i];
          const w = Math.max(32, Math.floor(ratios[i] * rowHeight * scale * 100) / 100);
          card.style.flex = `${ratios[i].toFixed(4)} 1 ${w}px`;
          card.style.width = `${w}px`;
          card.style.height = `${rowHeight}px`;
          cardWidths.set(card, w);
          const img = card.querySelector('img');
          if (updatePreviews || !img?.getAttribute('src')) {
            updateCardPreview?.(card, w);
          }
        }
      } else {
        for (let i = row.start; i < row.end; i++) {
          const card = cards[i];
          const w = Math.max(32, Math.round(ratios[i] * rowHeight * 100) / 100);
          card.style.flex = `0 1 ${w}px`;
          card.style.width = `${w}px`;
          card.style.height = `${rowHeight}px`;
          cardWidths.set(card, w);
          const img = card.querySelector('img');
          if (updatePreviews || !img?.getAttribute('src')) {
            updateCardPreview?.(card, w);
          }
        }
      }
    }

    lastWidth = width;
    lastViewport = viewportWidth;
    lastView = 'justified';
    observe(grid);
  }

  function observe(grid) {
    if (typeof ResizeObserver === 'undefined' || !grid || !grid.isConnected) return;
    if (observedGrid === grid && observer) return;
    disconnect();
    observedGrid = grid;
    observer = new ResizeObserver(() => {
      if (!grid.isConnected) {
        disconnect();
        return;
      }
      const { width } = measureContainer(grid);
      const viewportWidth = typeof window !== 'undefined' ? window.innerWidth : 0;
      const view = grid.dataset.view || 'square';
      if (width <= 0) return;
      if (Math.abs(width - lastWidth) < 0.5 && viewportWidth === lastViewport && view === lastView) return;

      if (rafId) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        if (!grid.isConnected) return;
        onSquareColumnSync?.();
        layout(grid, { updatePreviews: false });
      });

      clearTimeout(previewTimer);
      previewTimer = setTimeout(() => {
        previewTimer = 0;
        refreshPreviews(grid);
      }, 120);
    });
    observer.observe(grid);
  }

  function disconnect() {
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    if (previewTimer) {
      clearTimeout(previewTimer);
      previewTimer = 0;
    }
    observer?.disconnect();
    observer = null;
    observedGrid = null;
  }

  return {
    layout,
    observe,
    disconnect,
    refreshPreviews,
  };
}

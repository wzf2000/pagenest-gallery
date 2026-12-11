// Unified browser preference store with schema validation, safe storage I/O, and multi-tab sync.

export const COPY_FORMAT_OPTIONS = [
  { id: 'markdown', short: 'MD', label: 'Markdown' },
  { id: 'url', short: 'URL', label: '直链 URL' },
  { id: 'html', short: 'HTML', label: 'HTML' },
  { id: 'bbcode', short: 'BB', label: 'BBCode' },
];

const COPY_FORMATS = new Set(COPY_FORMAT_OPTIONS.map((item) => item.id));
const GRID_MODES = new Set(['justified', 'square']);
const PAGINATION_MODES = new Set(['pages', 'more', 'auto']);
const VISIBILITIES = new Set(['', 'public', 'unlisted', 'private']);
const EXIF_MODES = new Set(['', 'preserve', 'remove']);
const COMPRESS_FORMATS = new Set(['original', 'webp', 'avif']);
const COMPRESS_MAX_EDGES = new Set(['0', '3840', '2560', '1920']);
const COMPRESS_QUALITIES = new Set(['75', '85', '92']);

const SHELL_HINTS = new Set(['workspace', 'showcase']);

const STORAGE_KEYS = {
  copyFormat: 'pg-copy-format',
  gridMode: 'pg-grid-mode',
  legacyGridMode: 'gallery-view',
  sidebarCollapsed: 'pg-sidebar-collapsed',
  shellHint: 'pg-shell-hint',
  theme: 'gallery-theme',
  columnsDesktop: 'gallery-columns-desktop',
  columnsMobile: 'gallery-columns-mobile',
  pagination: 'gallery-pagination',
  uploadDefaults: 'pg-upload-defaults',
};

const DEFAULT_UPLOAD_DEFAULTS = Object.freeze({
  albumId: null,
  visibility: '',
  exifMode: '',
  compressFormat: 'original',
  compressMaxEdge: '0',
  compressQuality: '85',
});

export function normalizeCopyFormat(value) {
  return typeof value === 'string' && COPY_FORMATS.has(value) ? value : 'markdown';
}

export function normalizeGridMode(value) {
  if (value === 'square') return 'square';
  if (value === 'justified' || value === 'natural') return 'justified';
  return 'justified';
}

export function normalizeTheme(value) {
  return value === 'dark' || value === 'light' ? value : null;
}

export function normalizeShellHint(value) {
  return typeof value === 'string' && SHELL_HINTS.has(value) ? value : null;
}

export function normalizeColumns(value, mobile = false) {
  if (typeof value !== 'string') return 'auto';
  const limit = mobile ? 3 : 8;
  return /^[1-8]$/.test(value) && Number(value) <= limit ? value : 'auto';
}

export function normalizePagination(value) {
  return typeof value === 'string' && PAGINATION_MODES.has(value) ? value : 'pages';
}

export function normalizeUploadDefaults(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { ...DEFAULT_UPLOAD_DEFAULTS };
  }
  const albumId = typeof value.albumId === 'string' && /^[a-f0-9]{20}$/.test(value.albumId) ? value.albumId : null;
  const visibility = typeof value.visibility === 'string' && VISIBILITIES.has(value.visibility) ? value.visibility : '';
  const exifMode = typeof value.exifMode === 'string' && EXIF_MODES.has(value.exifMode) ? value.exifMode : '';
  const compressFormat = typeof value.compressFormat === 'string' && COMPRESS_FORMATS.has(value.compressFormat)
    ? value.compressFormat
    : 'original';
  const rawEdge = value.compressMaxEdge === undefined || value.compressMaxEdge === null ? '0' : String(value.compressMaxEdge);
  const compressMaxEdge = COMPRESS_MAX_EDGES.has(rawEdge) ? rawEdge : '0';
  const rawQuality = value.compressQuality === undefined || value.compressQuality === null ? '85' : String(value.compressQuality);
  const compressQuality = COMPRESS_QUALITIES.has(rawQuality) ? rawQuality : '85';
  return { albumId, visibility, exifMode, compressFormat, compressMaxEdge, compressQuality };
}

export function formatMediaCode(media, format = 'markdown', safeTitle = null) {
  if (!media || typeof media.url !== 'string') return '';
  const resolved = normalizeCopyFormat(format);
  const title = typeof safeTitle === 'function'
    ? safeTitle(media)
    : String(media.title || media.filename || '图片').replace(/[\[\]<>"'\n\r]/g, '');
  const video = typeof media.mime === 'string' && media.mime.startsWith('video/');
  if (resolved === 'url') return media.url;
  if (resolved === 'html') {
    if (video) {
      const poster = media.medium_url || media.thumb_url || '';
      return poster
        ? `<video controls preload="metadata" src="${media.url}" poster="${poster}"></video>`
        : `<video controls preload="metadata" src="${media.url}"></video>`;
    }
    return `<img src="${media.url}" alt="${title}">`;
  }
  if (resolved === 'bbcode') {
    return video ? `[url=${media.url}]${title}[/url]` : `[img]${media.url}[/img]`;
  }
  return video ? `[${title}](${media.url})` : `![${title}](${media.url})`;
}

export function copyFormatMeta(format) {
  const id = normalizeCopyFormat(format);
  return COPY_FORMAT_OPTIONS.find((item) => item.id === id) || COPY_FORMAT_OPTIONS[0];
}

function defaultStorage() {
  try {
    return typeof window !== 'undefined' && typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

export function createPreferences({ storage = defaultStorage(), targetWindow = typeof window !== 'undefined' ? window : null } = {}) {
  const listeners = new Set();

  function safeGet(key) {
    if (!storage) return null;
    try {
      return storage.getItem(key);
    } catch {
      return null;
    }
  }

  function safeSet(key, value) {
    if (!storage) return;
    try {
      storage.setItem(key, value);
    } catch {}
  }

  function safeRemove(key) {
    if (!storage) return;
    try {
      storage.removeItem(key);
    } catch {}
  }

  function readGridMode() {
    const primary = safeGet(STORAGE_KEYS.gridMode);
    if (primary !== null) return normalizeGridMode(primary);
    const legacy = safeGet(STORAGE_KEYS.legacyGridMode);
    if (legacy === 'square') return 'square';
    return 'justified';
  }

  function readUploadDefaults() {
    const raw = safeGet(STORAGE_KEYS.uploadDefaults);
    if (!raw) return { ...DEFAULT_UPLOAD_DEFAULTS };
    try {
      return normalizeUploadDefaults(JSON.parse(raw));
    } catch {
      return { ...DEFAULT_UPLOAD_DEFAULTS };
    }
  }

  function readAll() {
    return {
      copyFormat: normalizeCopyFormat(safeGet(STORAGE_KEYS.copyFormat)),
      gridMode: readGridMode(),
      sidebarCollapsed: safeGet(STORAGE_KEYS.sidebarCollapsed) === '1',
      shellHint: normalizeShellHint(safeGet(STORAGE_KEYS.shellHint)),
      theme: normalizeTheme(safeGet(STORAGE_KEYS.theme)),
      columnsDesktop: normalizeColumns(safeGet(STORAGE_KEYS.columnsDesktop), false),
      columnsMobile: normalizeColumns(safeGet(STORAGE_KEYS.columnsMobile), true),
      pagination: normalizePagination(safeGet(STORAGE_KEYS.pagination)),
      uploadDefaults: readUploadDefaults(),
    };
  }

  let cache = readAll();

  function sameValue(a, b) {
    if (a === b) return true;
    if (a && b && typeof a === 'object' && typeof b === 'object') {
      return a.albumId === b.albumId
        && a.visibility === b.visibility
        && a.exifMode === b.exifMode
        && a.compressFormat === b.compressFormat
        && a.compressMaxEdge === b.compressMaxEdge
        && a.compressQuality === b.compressQuality;
    }
    return false;
  }

  function emit(key, value, prev, source) {
    for (const listener of [...listeners]) {
      try {
        listener({ key, value, prev, source });
      } catch {}
    }
  }

  function update(key, nextValue, persistFn, source = 'local') {
    const prev = cache[key];
    if (sameValue(prev, nextValue)) return nextValue;
    cache = { ...cache, [key]: nextValue };
    persistFn?.();
    emit(key, nextValue, prev, source);
    return nextValue;
  }

  function setCopyFormat(value) {
    const next = normalizeCopyFormat(value);
    return update('copyFormat', next, () => safeSet(STORAGE_KEYS.copyFormat, next));
  }

  function setGridMode(value) {
    const next = normalizeGridMode(value);
    return update('gridMode', next, () => {
      safeSet(STORAGE_KEYS.gridMode, next);
      safeSet(STORAGE_KEYS.legacyGridMode, next === 'justified' ? 'natural' : 'square');
    });
  }

  function setSidebarCollapsed(collapsed) {
    const next = Boolean(collapsed);
    return update('sidebarCollapsed', next, () => safeSet(STORAGE_KEYS.sidebarCollapsed, next ? '1' : '0'));
  }

  function setShellHint(value) {
    const next = normalizeShellHint(value);
    return update('shellHint', next, () => {
      if (next === null) safeRemove(STORAGE_KEYS.shellHint);
      else safeSet(STORAGE_KEYS.shellHint, next);
    });
  }

  function setTheme(value) {
    const next = normalizeTheme(value);
    return update('theme', next, () => {
      if (next === null) safeRemove(STORAGE_KEYS.theme);
      else safeSet(STORAGE_KEYS.theme, next);
    });
  }

  function setColumns(mobile, value) {
    const key = mobile ? 'columnsMobile' : 'columnsDesktop';
    const storageKey = mobile ? STORAGE_KEYS.columnsMobile : STORAGE_KEYS.columnsDesktop;
    const next = normalizeColumns(value, Boolean(mobile));
    return update(key, next, () => safeSet(storageKey, next));
  }

  function setPagination(value) {
    const next = normalizePagination(value);
    return update('pagination', next, () => safeSet(STORAGE_KEYS.pagination, next));
  }

  function setUploadDefaults(patch) {
    const merged = normalizeUploadDefaults({ ...cache.uploadDefaults, ...(patch && typeof patch === 'object' ? patch : {}) });
    return update('uploadDefaults', merged, () => safeSet(STORAGE_KEYS.uploadDefaults, JSON.stringify(merged)));
  }

  function handleStorageEvent(event) {
    if (!event) return;
    if (storage && event.storageArea && event.storageArea !== storage) return;
    const affected = [];
    if (event.key === null) {
      affected.push('copyFormat', 'gridMode', 'sidebarCollapsed', 'theme', 'columnsDesktop', 'columnsMobile', 'pagination', 'uploadDefaults');
    } else {
      for (const [prefKey, storageKey] of Object.entries(STORAGE_KEYS)) {
        if (storageKey === event.key) {
          affected.push(prefKey === 'legacyGridMode' ? 'gridMode' : prefKey);
        }
      }
    }
    if (!affected.length) return;
    const fresh = readAll();
    for (const key of new Set(affected)) {
      const prev = cache[key];
      const next = fresh[key];
      if (!sameValue(prev, next)) {
        cache = { ...cache, [key]: next };
        emit(key, next, prev, 'storage');
      }
    }
  }

  if (targetWindow && typeof targetWindow.addEventListener === 'function') {
    targetWindow.addEventListener('storage', handleStorageEvent);
  }

  function subscribe(listener) {
    if (typeof listener !== 'function') return () => {};
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  function subscribeKey(key, listener) {
    if (typeof listener !== 'function') return () => {};
    return subscribe((event) => {
      if (event.key === key) listener(event.value, event);
    });
  }

  return {
    keys: STORAGE_KEYS,
    get: (key) => (Object.hasOwn(cache, key) ? cache[key] : undefined),
    snapshot: () => ({ ...cache, uploadDefaults: { ...cache.uploadDefaults } }),
    getCopyFormat: () => cache.copyFormat,
    setCopyFormat,
    getGridMode: () => cache.gridMode,
    setGridMode,
    getSidebarCollapsed: () => cache.sidebarCollapsed,
    setSidebarCollapsed,
    getShellHint: () => cache.shellHint,
    setShellHint,
    getTheme: () => cache.theme,
    setTheme,
    getColumns: (mobile = false) => (mobile ? cache.columnsMobile : cache.columnsDesktop),
    setColumns,
    getPagination: () => cache.pagination,
    setPagination,
    getUploadDefaults: () => ({ ...cache.uploadDefaults }),
    setUploadDefaults,
    subscribe,
    subscribeKey,
    destroy: () => {
      if (targetWindow && typeof targetWindow.removeEventListener === 'function') {
        targetWindow.removeEventListener('storage', handleStorageEvent);
      }
      listeners.clear();
    },
  };
}

export const preferences = createPreferences();

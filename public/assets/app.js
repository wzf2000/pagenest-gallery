import { createRequestCache } from './gallery-request-cache.js';
import { mountEditor } from './metadata-ui.js';
import { mountProfileMedia } from './profile-media-ui.js';
import { renderConnections, renderSecurity, renderTwoFactorChallenge } from './identity-ui.js';
import { renderAccountMail, mountAccountIdentity } from './account-mail-ui.js';
import { mountChallenge } from './abuse-ui.js';
import { canonicalPath, preferredPath, mountLanguageSelector, translateLabel, applyLanguage } from './site-routes-ui.js';
import { createShellNav } from './ui/shell-nav.js';
import { preferences, COPY_FORMAT_OPTIONS, copyFormatMeta, formatMediaCode, normalizeGridMode } from './ui/preferences.js';
import { createJustifiedGrid, targetRowHeightForViewport } from './ui/justified-grid.js';
import { createCommandPalette } from './ui/command-palette.js';
import { createLightboxViewer } from './ui/lightbox-viewer.js';
import { createUploadFlow } from './ui/upload-flow.js';
import { mountToolConfigsPanel } from './ui/tool-configs-ui.js';
import { renderTwoColumnShell, attachDirtySaveBar, openConfirmModal } from './ui/settings-shell.js';

const requestCache = createRequestCache();
const routeScroll = new Map();
const listingSnapshots = new Map();
let routeRestoreScroll = null;
const state = {
  uploadChallenge: null, uploadChallengeReady: null, uploadChallengeError: null, uploadChallengeVersion: null, siteDisplay: null, languageCleanup: null,
  mediaPreferences: { sensitive_mode: 'blur', exif_preference: 'preserve', profile_private: false, store_location: false }, listingObserver: null, panoramaCleanup: null, pendingConsentPath: null, consentRedirectQueued: false, booted: false,
  chunkResume: null, user: null, csrf: '', features: {}, limits: {}, mediaCapabilities: { webp: true, avif: false, heic_server_transcode: false }, page: 1, query: '', providers: {}, twoFactorPending: false,
  album: null, uploadFiles: [], uploadResults: [], deleteTokens: new Map(), uploadCompressMap: new WeakMap(), uploadCompressRevision: 0,
  currentImage: null, routeVersion: 0, uploadBusy: false, imageReturnPath: '/',
  galleryItems: [], selected: new Set(), selectionMode: false, sort: 'recent', sortExplicit: false, favorite: false, ratingMin: '', cullFlag: '',
  density: 'comfortable', previewUrls: new Map(), routeController: null, library: null,
  site: { name: 'PageNest Gallery', private: true, home_mode: 'landing' },
  uploadReturnPath: '/', listingView: 'justified', albumTarget: null,
  pageCleanups: [],
};

const currentLanguage = () => state.site?.presentation?.language === 'en' ? 'en' : 'zh-CN';
const t = (text) => translateLabel(text, currentLanguage());
const canonicalHere = () => canonicalPath(location.pathname, state.site);
const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
const el = (tag, className = '', text = '') => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text instanceof Node) node.append(text);
  else if (text !== '' && text !== null && text !== undefined) node.textContent = String(text);
  return node;
};
const bytes = (value) => {
  if (!Number.isFinite(Number(value))) return '—';
  const number = Number(value);
  if (number === 0) return '0 B';
  return number >= 1048576 ? `${(number / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(number / 1024))} KB`;
};
const dateText = (value) => {
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? '' : parsed.toLocaleDateString('zh-CN');
};
const privacyName = { public: '公开', unlisted: '仅链接可见', private: '私密' };
const featureNames = { chunked_uploads: '断点续传', video_uploads: '视频上传', remote_uploads: '网址上传', oembed: 'oEmbed 分享', github_login: 'GitHub 登录', two_factor: '双重验证', profile_media: '头像与封面', tags: '标签', categories: '分类', management: '内容管理', moderation: '上传审核', watermarks: '图片水印', upload_limits: '上传限流', ip_bans: 'IP 封禁', custom_pages: '自定义页面', accounts: '账号与登录', uploads: '图片上传', guest_uploads: '访客上传', albums: '相册管理', search: '图片搜索', api_v1: '上传 API v1', api_keys: 'API 密钥', trash: '回收站', zip_export: 'ZIP 批量导出', timeline: '时间线浏览', share_links: '独立分享链接', client_proofing: '客户选片', drop_links: '协作收集链接', webhooks: 'Webhook 事件通知', ai_tagging: 'AI 识图与 OCR', heic_server_transcode: 'HEIC 服务端转码', photo_map: '私密足迹地图', rss_feeds: 'RSS / Atom 订阅源' };
const featureDescriptions = {
  chunked_uploads: '登录后大文件分片上传，失败后可继续传输', video_uploads: '上传本机 MP4、MOV、WebM 视频并生成预览', remote_uploads: '通过公开图片网址上传并整理到图库', oembed: '公开图片的标准嵌入信息', github_login: '通过 GitHub 授权登录或关联已有账户', two_factor: '身份验证器动态码与一次性恢复码', profile_media: '个人头像和封面的安全上传', tags: '添加标签并按标签浏览图片', categories: '分类管理与分类图库', management: '管理员及内容管理者的管理入口', moderation: '可配置上传后先审核再公开', watermarks: '上传图片的可选水印处理', upload_limits: '可配置上传频率限制', ip_bans: '按来源 IP 设置访问限制', custom_pages: '发布帮助或说明页面',
  accounts: '注册、登录与个人内容管理', uploads: '原图、缩略图与中等尺寸预览',
  guest_uploads: '无需账号上传，保留一次性删除凭据', albums: '按相册组织图片并控制可见范围',
  search: '搜索图片、相册和用户，支持标签及组合条件', api_v1: '支持文件与 Base64 来源的兼容上传入口',
  api_keys: '独立生成、管理与撤销上传凭据',
  trash: '删除图片时默认保留至回收站，保留期内可还原，过期后彻底清理',
  zip_export: '将所选图片或相册打包导出为标准 ZIP 归档',
  timeline: '按拍摄与上传日期浏览照片时间线视图',
  share_links: '为图片或相册生成可撤销、限期或限次访问链接',
  client_proofing: '在分享链接上启用免登录客户选片、1–5 星评分与修图备注汇总',
  drop_links: '生成仅可写入、零读取的匿名文件收集链接，投稿默认进入待审核队列',
  webhooks: '在上传、删除与审核事件后推送签名 Webhook 回调',
  ai_tagging: '可选后台异步生成图片描述、智能标签与截图 OCR 文字',
  heic_server_transcode: '可选通过受控固定路径工具将 HEIC/HEIF 自动转码为 JPEG/WebP',
  photo_map: '仅所有者可见的离线矢量世界足迹地图，默认不保存拍摄位置',
  rss_feeds: '公开站点与公开用户主页的 Atom 1.0 订阅源（默认开启，私密站点自动隐藏）',
};

function storedTheme() {
  return preferences.getTheme();
}
function systemTheme() {
  return typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}
function themeToggleIcon(dark) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('fill', 'none'); svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.8'); svg.setAttribute('stroke-linecap', 'round'); svg.setAttribute('stroke-linejoin', 'round'); svg.setAttribute('aria-hidden', 'true');
  if (dark) {
    const circle = document.createElementNS(svg.namespaceURI, 'circle'); circle.setAttribute('cx', '12'); circle.setAttribute('cy', '12'); circle.setAttribute('r', '4');
    const rays = document.createElementNS(svg.namespaceURI, 'path'); rays.setAttribute('d', 'M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5');
    svg.append(circle, rays);
  } else {
    const moon = document.createElementNS(svg.namespaceURI, 'path'); moon.setAttribute('d', 'M20 13a8 8 0 0 1-9-9 8 8 0 1 0 9 9Z');
    svg.append(moon);
  }
  return svg;
}
function setTheme(theme) {
  const resolved = theme === 'dark' ? 'dark' : 'light';
  document.documentElement.dataset.theme = resolved;
  const dark = resolved === 'dark';
  for (const button of [$('#theme-toggle'), $('#auth-theme-toggle')]) {
    if (button) {
      button.setAttribute('aria-label', dark ? '切换浅色主题' : '切换深色主题');
      button.title = dark ? '切换浅色主题' : '切换深色主题';
      if (button.id === 'auth-theme-toggle') button.replaceChildren(themeToggleIcon(dark));
    }
  }
  $('meta[name="theme-color"]')?.setAttribute('content', dark ? '#141816' : '#F7F6F2');
  applyAccentTheme(state.site?.display?.theme_accent_meta);
}
function applyAccentTheme(meta) {
  const root = document.documentElement;
  if (!meta || typeof meta !== 'object') return;
  const preset = meta.is_custom ? 'custom' : (meta.preset || 'forest');
  root.dataset.accent = preset;
  const existingLink = document.getElementById('site-theme-css');
  const dark = root.dataset.theme === 'dark';
  if (meta.is_custom && typeof meta.hex === 'string' && /^#[0-9a-f]{6}$/i.test(meta.hex)) {
    const href = `/api/theme.css?a=${encodeURIComponent(meta.hex.slice(1).toLowerCase())}`;
    if (existingLink) {
      if (existingLink.getAttribute('href') !== href) existingLink.setAttribute('href', href);
    } else {
      const link = document.createElement('link');
      link.id = 'site-theme-css';
      link.rel = 'stylesheet';
      link.href = href;
      document.head.append(link);
    }
    root.style.setProperty('--pg-accent', dark ? meta.dark : meta.hex);
    root.style.setProperty('--pg-accent-hover', dark ? meta.dark_hover : meta.hover);
    root.style.setProperty('--pg-accent-tint', dark ? meta.dark_tint : meta.tint);
    root.style.setProperty('--pg-accent-dark', meta.dark);
    root.style.setProperty('--pg-accent-ink', dark ? meta.dark_ink : (meta.ink || '#ffffff'));
  } else {
    existingLink?.remove();
    for (const prop of ['--pg-accent', '--pg-accent-hover', '--pg-accent-tint', '--pg-accent-dark', '--pg-accent-ink']) {
      root.style.removeProperty(prop);
    }
  }
}
let themeSwitchFrame = 0;
function applyThemeAnimated(value) {
  const root = document.documentElement;
  if (themeSwitchFrame) {
    cancelAnimationFrame(themeSwitchFrame);
    themeSwitchFrame = 0;
  }
  root.classList.add('theme-switching');
  setTheme(value);
  void root.offsetHeight;
  themeSwitchFrame = requestAnimationFrame(() => {
    themeSwitchFrame = 0;
    root.classList.remove('theme-switching');
  });
}
function toggleTheme() {
  const value = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  applyThemeAnimated(value);
  preferences.setTheme(value);
}
let commandPalette = null;
const shellNav = createShellNav({
  state, preferences, t, el, $, $$,
  routeLink: (...args) => routeLink(...args),
  canonicalHere, canonicalPath,
  profilePath: (...args) => profilePath(...args),
  logoutUser: (...args) => logoutUser(...args),
  openCommandPalette: () => commandPalette?.open(),
  openShortcutsDialog: () => openShortcutsDialog(),
});
function setMenu(open, restoreFocus = false) {
  shellNav.setDrawerOpen(open, restoreFocus);
}
function closeAccountMenu(restoreFocus = false) {
  const menu = $('.account-menu[open]'); if (!menu) return false;
  menu.open = false; if (restoreFocus) $('summary', menu)?.focus(); return true;
}
function setExploreOpen(open, restoreFocus = false) {
  const menu = $('#explore-menu'), toggle = $('#explore-menu-toggle');
  if (menu) menu.hidden = !open;
  toggle?.setAttribute('aria-expanded', String(open));
  if (!open && restoreFocus) toggle?.focus();
}
function setSearchOpen(open, restoreFocus = false) {
  if (!commandPalette) return;
  if (open) commandPalette.open();
  else commandPalette.close({ restoreFocus });
}
function updateNavigationState() {
  shellNav.updateActive();
}
function resetLibraryState() {
  state.uploadFiles = []; releaseUploadPreviews();
  if (state.listingViewer) closeListingViewer({ skipHistory: true, discard: true });
  invalidateViewCache(); routeScroll.clear();
  state.selected.clear(); state.selectionMode = false; state.galleryItems = []; state.library = null;
  state.currentImage = null; state.deleteTokens.clear(); state.chunkResume = null; state.mediaPreferences = { sensitive_mode: 'blur', exif_preference: 'preserve' }; stopPageEnhancements();
  for (const dialog of $$('dialog[open]')) if (dialog.id !== 'auth-dialog') closeDialog(dialog);
  $('#key-secret')?.replaceChildren(); $('#key-list')?.replaceChildren();
}
function svgIcon(name) {
  const paths = {
    grid: ['M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z'],
    compact: ['M3 3h4v4H3zM10 3h4v4h-4zM17 3h4v4h-4zM3 10h4v4H3zM10 10h4v4h-4zM17 10h4v4h-4zM3 17h4v4H3zM10 17h4v4h-4zM17 17h4v4h-4z'],
    image: ['M3 5h18v14H3z', 'm3 15 5-5 5 6 3-3 5 5', 'M16 8h.01'],
    upload: ['M12 16V3m-4 4 4-4 4 4', 'M4 15v5h16v-5'],
    folder: ['M3 7V5h7l2 3h9v12H3z'],
    play: ['M8 4l13 8-13 8z'],
    copy: ['M9 9h11v11H9z', 'M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1'],
    check: ['M20 6 9 17l-5-5'],
    search: ['M21 21l-5-5', 'M18 10a8 8 0 1 1-16 0 8 8 0 0 1 16 0'],
    lock: ['M7 11V7a5 5 0 0 1 10 0v4', 'M5 11h14v10H5z'],
    star: ['m12 2 3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2Z'],
    rss: ['M4 11a9 9 0 0 1 9 9', 'M4 4a16 16 0 0 1 16 16', 'M5 19a1 1 0 1 0 0.01 0'],
  };
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  for (const [key, value] of Object.entries({ viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.6', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' })) svg.setAttribute(key, value);
  for (const d of paths[name] || paths.image) { const path = document.createElementNS(svg.namespaceURI, 'path'); path.setAttribute('d', d); svg.append(path); }
  return svg;
}
function imageViewerPath(image) {
  const id = typeof image?.id === 'string' && /^[a-f0-9]{20}$/.test(image.id) ? image.id : '';
  if (!id) return '/';
  try { const url = new URL(image.url_viewer || '/image/' + id, location.origin);
    if (url.origin === location.origin && !url.username && !url.password && !url.search && !url.hash && canonicalPath(url.pathname, state.site) === '/image/' + id) return url.pathname;
  } catch {}
  return '/image/' + id;
}
function safeShareTitle(image) { return (image.title || image.filename || '图片').replace(/[\[\]<>"'\n\r]/g, ''); }
function isVideoMedia(media) { return typeof media?.mime === 'string' && media.mime.startsWith('video/'); }
async function refreshUploadLimits() {
  const result = await uploadFlow.refreshUploadLimits();
  updateAccount();
  return result;
}
function markdownCode(media) { return formatMediaCode(media, 'markdown', safeShareTitle); }
function stopVideos(root = $('#view')) { if (!root) return; for (const video of $$('video', root)) { video.pause(); video.removeAttribute('src'); video.load(); } }

function effectivePrivacy(image) { return image.effective_visibility || image.visibility; }
const LICENSE_OPTIONS = [
  ['', '未设置'],
  ['all-rights-reserved', 'All Rights Reserved'],
  ['cc-by-4.0', 'CC BY 4.0'],
  ['cc-by-sa-4.0', 'CC BY-SA 4.0'],
  ['cc-by-nc-4.0', 'CC BY-NC 4.0'],
  ['cc0-1.0', 'CC0 1.0'],
];
function licenseLabel(code) {
  const hit = LICENSE_OPTIONS.find(([val]) => val === code);
  return hit && hit[0] ? hit[1] : '';
}
function profileLayoutToView(layout) {
  if (layout === 'grid') return 'square';
  if (layout === 'editorial') return 'editorial';
  return 'justified';
}
function focalPosition(item) {
  const x = Number.isFinite(Number(item?.cover_focal_x)) ? Math.max(0, Math.min(100, Math.round(Number(item.cover_focal_x)))) : 50;
  const y = Number.isFinite(Number(item?.cover_focal_y)) ? Math.max(0, Math.min(100, Math.round(Number(item.cover_focal_y)))) : 50;
  return `${x}% ${y}%`;
}
function renderRenamePreviewTitle(pattern, seq, item) {
  const rawDate = String((item?.exif_mode || 'preserve') === 'preserve' && item?.captured_at ? item.captured_at : (item?.created_at || ''));
  const dateMatch = rawDate.match(/^(\d{4}-\d{2}-\d{2})/);
  const date = dateMatch ? dateMatch[1] : '';
  const origTitle = String(item?.title || '');
  const camera = (item?.exif_mode || 'preserve') === 'preserve' && item?.exif && typeof item.exif.model === 'string'
    ? item.exif.model.trim()
    : '';
  let rendered = String(pattern || '').replace(/\{n(?::0([1-6]))?\}/g, (_, width) => {
    return width ? String(seq).padStart(Number(width), '0') : String(seq);
  });
  rendered = rendered.replace(/\{date\}/g, date).replace(/\{title\}/g, origTitle).replace(/\{camera\}/g, camera);
  rendered = rendered.replace(/\s+/gu, ' ').trim();
  if (!rendered) rendered = origTitle.trim() || String(item?.filename || item?.id || '');
  return [...rendered].slice(0, 140).join('');
}
function isEditingTarget(target) {
  return target instanceof Element && (Boolean(target.closest('input,textarea,select,[contenteditable]:not([contenteditable="false"])')) || (target instanceof HTMLElement && target.isContentEditable));
}
setTheme(storedTheme() || systemTheme());
state.listingView = preferences.getGridMode();
shellNav.sync();
const justifiedGrid = createJustifiedGrid({
  updateCardPreview: (card, width) => updateCardPreview(card, width),
  getColumns: () => columnCount(),
  onSquareColumnSync: () => syncColumnControl(),
});
let uploadFlow = null;
let lightboxViewer = null;
commandPalette = createCommandPalette({
  state, preferences, shellNav, t, el, $, api, notify, bytes, navigate, imageViewerPath,
  canUpload: () => uploadFlow?.canUpload() ?? false,
  openUpload: (...args) => uploadFlow?.openUpload(...args),
  openAlbumForm, openShortcutsDialog, toggleTheme,
  applyGridMode: (mode) => applyGridMode(mode),
});

class ApiError extends Error {
  constructor(message, status) { super(message); this.status = status; }
}

function invalidateViewCache() { requestCache.invalidate(); listingSnapshots.clear(); state.galleryContext = null; if (state.listingViewer) state.listingViewer.dirty = true; }
function cacheOwner() { return `${state.user?.id || 'guest'}:${state.user?.role || ''}:${state.csrf || ''}`; }
function listingSnapshot(key) {
  if (state.site?.private && !state.user) return null;
  const cached = listingSnapshots.get(key);
  if (!cached || cached.owner !== cacheOwner() || performance.now() - cached.at > 10000) { listingSnapshots.delete(key); return null; }
  return cached;
}
function rememberListing(key, result, items = result.items, loadedPage = result.page) {
  if (state.site?.private && !state.user) return;
  if (items.length > 240) return;
  listingSnapshots.delete(key); listingSnapshots.set(key, { owner: cacheOwner(), at: performance.now(), result: { ...result, items: [...items] }, loadedPage });
  while (listingSnapshots.size > 8) listingSnapshots.delete(listingSnapshots.keys().next().value);
}


function setGalleryContext(params, result, endpoint = '/api/images') {
  const query = new URLSearchParams(params); const first = Number(query.get('page') || result.page || 1);
  const context = { owner: cacheOwner(), endpoint, query, pages: Math.max(1, Number(result.pages) || 1), pageSize: Math.max(1, Number(result?.per_page) || 24), total: Number(result.total) || 0,
    pageMap: new Map(), pending: new Map(), notify: null, returnPath: location.pathname + location.search };
  for (let offset = 0; offset < result.items.length; offset += context.pageSize) context.pageMap.set(first + offset / context.pageSize, result.items.slice(offset, offset + context.pageSize));
  if (!result.items.length) context.pageMap.set(first, []);
  state.galleryContext = context; state.galleryItems = [...result.items]; return context;
}
function contextPosition(context, id) {
  if (!context || context.owner !== cacheOwner()) return null;
  for (const [page, items] of context.pageMap) { const index = items.findIndex(item => item.id === id); if (index >= 0) return { page, index, length: items.length }; }
  return null;
}
function rebuildContextItems(context, pivot) {
  // Keep a small contiguous window; browsing a large album never retains its
  // entire metadata collection or creates thousands of hidden image elements.
  while (context.pageMap.size > 5) {
    const farthest = [...context.pageMap.keys()].sort((a, b) => Math.abs(b - pivot) - Math.abs(a - pivot))[0]; context.pageMap.delete(farthest);
  }
  state.galleryItems = [...context.pageMap].sort(([a], [b]) => a - b).flatMap(([, items]) => items);
}
async function contextPage(context, number, signal) {
  if (context !== state.galleryContext || context.owner !== cacheOwner() || number < 1 || number > context.pages) return [];
  if (context.pageMap.has(number)) { rebuildContextItems(context, number); return context.pageMap.get(number); }
  const previous = context.pending.get(number);
  if (previous && !previous.routeSignal?.aborted) return previous;
  if (previous) context.pending.delete(number);
  const query = new URLSearchParams(context.query); query.set('page', String(number));
  const pending = api(context.endpoint + '?' + query, { signal }).then(result => {
    if (signal?.aborted || context !== state.galleryContext || context.owner !== cacheOwner()) throw new DOMException('Cancelled stale image navigation.', 'AbortError');
    context.pages = Math.max(1, Number(result.pages) || 1); context.total = Number(result.total) || 0; context.pageMap.set(number, result.items || []);
    rebuildContextItems(context, number); context.notify?.(); return context.pageMap.get(number);
  }).finally(() => { if (context.pending.get(number) === pending) context.pending.delete(number); });
  pending.routeSignal = signal; context.pending.set(number, pending); return pending;
}
function prefetchViewerBoundary(image, version) {
  const context = state.galleryContext; const position = contextPosition(context, image.id);
  if (!position || version !== state.routeVersion) return;
  const adjacent = position.index >= position.length - 2 ? position.page + 1 : position.index < 2 ? position.page - 1 : null;
  if (adjacent && adjacent >= 1 && adjacent <= context.pages && !context.pageMap.has(adjacent)) contextPage(context, adjacent, state.routeController.signal).catch(() => {});
}
async function contextApi(path, options = {}) {
  const version = state.routeVersion; const result = await api(path, options);
  if ((!options.method || options.method === 'GET') && path.startsWith('/api/search?') && canonicalHere() === '/search/images' && version === state.routeVersion) {
    const params = new URLSearchParams(path.split('?')[1]); if (params.get('type') === 'images' && Array.isArray(result.items)) setGalleryContext(params, result, '/api/search');
  }
  return result;
}

async function api(path, { method = 'GET', body, signal, cache = true } = {}) {
  requestCache.setScope(`${state.user?.id || 'guest'}:${state.user?.role || ''}:${state.csrf || ''}`);
  if (!['GET', 'HEAD'].includes(method)) invalidateViewCache();
  const privateGuestContent = state.site?.private && !state.user && /^\/api\/(?:images|albums)(?:[/?]|$)/.test(path);
  if (method === 'GET' && cache && !privateGuestContent) return requestCache.load(path, (requestSignal) => api(path, { method, signal: requestSignal, cache: false }), { signal });
  const headers = { Accept: 'application/json' };
  if (!['GET', 'HEAD'].includes(method)) headers['X-CSRF-Token'] = state.csrf;
  const options = { method, headers, credentials: 'same-origin', signal };
  if (body !== undefined) {
    if (body instanceof FormData) options.body = body;
    else if (body instanceof Blob) { headers['Content-Type'] = 'application/octet-stream'; options.body = body; }
    else { headers['Content-Type'] = 'application/json'; options.body = JSON.stringify(body); }
  }
  let response;
  try { response = await fetch(path, options); }
  catch (error) { if (error.name === 'AbortError') throw error; throw new ApiError('网络连接失败，请检查本地服务是否运行。', 0); }
  let data;
  try { data = await response.json(); }
  catch { throw new ApiError('服务返回了无法识别的响应。', response.status); }
  if (!response.ok) {
    const error = new ApiError(data.error?.message || `请求失败（${response.status}）`, response.status);
    if (response.status === 451 && location.pathname !== '/consent') {
      error.consentRedirected = true;
      requestAccessConsent();
    }
    throw error;
  }
  if (!['GET', 'HEAD'].includes(method)) invalidateViewCache();
  return data;
}

function requestAccessConsent() {
  if (location.pathname === '/consent') return;
  state.pendingConsentPath ||= safeReturnPath(location.pathname + location.search, '/');
  flushAccessConsent();
}
function flushAccessConsent() {
  if (!state.pendingConsentPath || state.uploadBusy || !state.booted || state.consentRedirectQueued) return;
  const next = state.pendingConsentPath; state.pendingConsentPath = null; state.consentRedirectQueued = true;
  const upload = $('#upload-dialog'); if (upload?.open) closeDialog(upload);
  queueMicrotask(() => {
    state.consentRedirectQueued = false; state.pendingConsentPath = null;
    if (location.pathname !== '/consent') navigate('/consent?next=' + encodeURIComponent(next), { replace: true });
  });
}

function notify(message, kind = 'success') {
  const stack = $('#toast-stack');
  if (!stack) return;
  while (stack.children.length >= 2) stack.firstElementChild?.remove();
  const toast = el('div', `toast ${kind}`, message);
  stack.append(toast);
  if (typeof stack.showPopover === 'function') {
    try {
      if (stack.matches(':popover-open')) stack.hidePopover();
    } catch {}
    try {
      stack.showPopover();
    } catch {}
  }
  setTimeout(() => {
    toast.remove();
    if (!stack.children.length && typeof stack.hidePopover === 'function') {
      try {
        if (stack.matches(':popover-open')) stack.hidePopover();
      } catch {}
    }
  }, kind === 'error' ? 8000 : 4200);
}

function emptyState(title, message, icon = 'image') {
  const box = el('div', 'empty-state'); box.append(svgIcon(icon), el('h2', '', title)); if (message) box.append(el('p', 'muted', message)); return box;
}
function showError(container, error) {
  if (container.id !== 'view') { const message = el('div', 'error-box', error.message || String(error)); message.setAttribute('role', 'alert'); container.replaceChildren(message); return; }
  const box = emptyState('暂时无法打开此页面', error.message || '请检查连接后重试。'); box.classList.add('route-error'); box.setAttribute('role', 'alert');
  const actions = el('div', 'form-actions'); const retry = makeButton('重新加载', 'primary', () => { retry.disabled = true; renderRoute().catch(handlePageError); });
  actions.append(retry, routeLink('返回图库', state.user ? profilePath(state.user.username) : '/explore/recent', 'button secondary')); box.append(actions); container.replaceChildren(box);
}

function errorArea(root, error) {
  const box = $('[data-error]', root);
  box.textContent = error.message || String(error);
  box.hidden = false;
}

function setBusy(form, busy) {
  $$('button[type="submit"]', form).forEach((button) => { button.disabled = busy; });
}

function showDialog(dialog) {
  if (!dialog.open) dialog.showModal();
}

function closeDialog(dialog) {
  if (dialog.id === 'upload-dialog') { uploadFlow.closeUploadDialog(dialog); return; }
  if (dialog.open) dialog.close();
}
function confirmDiscardUpload(upload) {
  uploadFlow.confirmDiscardUpload(upload);
}

function dialogFrame(dialog, title, bodyHtml, footerHtml = '') {
  dialog.innerHTML = `<div class="modal-header"><h2></h2><button type="button" class="close-button" data-close aria-label="关闭">×</button></div><div class="modal-body">${bodyHtml}</div>${footerHtml ? `<div class="modal-footer">${footerHtml}</div>` : ''}`;
  $('h2', dialog).textContent = title;
  $('[data-close]', dialog).addEventListener('click', () => closeDialog(dialog));
}



function safeReturnPath(value, fallback = '/') {
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//') || /[\\\u0000-\u001f\u007f]/.test(value)) return fallback;
  try {
    const decoded = decodeURIComponent(value);
    if (decoded.startsWith('//') || /[\\\u0000-\u001f\u007f]/.test(decoded)) return fallback;
    const url = new URL(value, location.origin);
    const path = canonicalPath(url.pathname, state.site).replace(/\/$/, '') || '/';
    if (url.origin !== location.origin || ['/login', '/signup', '/account/password-forgot', '/account/two-factor', '/account/password-reset', '/account/email-confirm', '/account/email-pending'].includes(path)) return fallback;
    const accepted = /^\/(?:api-v1|plugin|trash|timeline|shares|s\/[A-Za-z0-9_-]{8,64}|explore(?:\/(?:recent|albums|tags|categories))?|search\/(?:images|albums|users)|upload|settings\/(?:api|shares|modules|profile|password|connections|security|media|storage)|user\/[A-Za-z0-9_-]{3,32}(?:\/albums)?|manage(?:\/[A-Za-z0-9_-]+)?|consent|page\/[A-Za-z0-9_-]+|tag\/[a-f0-9]{20}|category\/[a-f0-9]{20}|mine|albums|modules|image\/[a-f0-9]{20}|album\/[a-f0-9]{20})?$/;
    return accepted.test(path) ? preferredPath(path + url.search + url.hash, state.site) : fallback;
  } catch { return fallback; }
}

function authIcon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('aria-hidden', 'true'); svg.setAttribute('focusable', 'false');
  if (name === 'github') {
    const path = document.createElementNS(svg.namespaceURI, 'path');
    path.setAttribute('fill', 'currentColor');
    path.setAttribute('d', 'M12 2C6.48 2 2 6.59 2 12.25c0 4.53 2.87 8.37 6.84 9.73.5.09.68-.22.68-.49 0-.24-.01-1.04-.01-1.88-2.78.62-3.37-1.21-3.37-1.21-.45-1.19-1.11-1.5-1.11-1.5-.91-.64.07-.63.07-.63 1 .07 1.53 1.06 1.53 1.06.89 1.57 2.34 1.12 2.91.86.09-.66.35-1.12.63-1.38-2.22-.26-4.55-1.14-4.55-5.08 0-1.12.39-2.03 1.03-2.75-.1-.26-.45-1.31.1-2.73 0 0 .84-.28 2.75 1.05A9.36 9.36 0 0 1 12 6.95c.85 0 1.71.12 2.51.35 1.91-1.33 2.75-1.05 2.75-1.05.55 1.42.2 2.47.1 2.73.64.72 1.03 1.63 1.03 2.75 0 3.95-2.34 4.82-4.57 5.07.36.32.68.94.68 1.9 0 1.37-.01 2.48-.01 2.82 0 .27.18.59.69.49A10.26 10.26 0 0 0 22 12.25C22 6.59 17.52 2 12 2Z');
    svg.append(path);
    return svg;
  }
  svg.setAttribute('fill', 'none'); svg.setAttribute('stroke', 'currentColor'); svg.setAttribute('stroke-width', '1.8'); svg.setAttribute('stroke-linecap', 'round'); svg.setAttribute('stroke-linejoin', 'round');
  const strokes = {
    login: ['M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4', 'm10 17 5-5-5-5', 'M15 12H3'],
    register: ['M16 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2', 'M8.5 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8Z', 'M20 8v6', 'M23 11h-6'],
    key: ['M21 2l-2 2m-7.61 7.61a5.5 5.5 0 1 1-7.778 7.778 5.5 5.5 0 0 1 7.777-7.777zm0 0L15.5 7.5m0 0l3 3L22 7l-3-3m-3.5 3.5L19 4'],
    eye: ['M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7-10-7-10-7Z', 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z'],
    eyeOff: ['M17.94 17.94A10.94 10.94 0 0 1 12 19c-6.4 0-10-7-10-7a18.45 18.45 0 0 1 5.06-5.94', 'M9.9 4.24A9.12 9.12 0 0 1 12 4c6.4 0 10 7 10 7a18.5 18.5 0 0 1-2.16 3.19', 'M1 1l22 22'],
    globe: ['M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20Z', 'M2 12h20', 'M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10Z'],
  };
  for (const d of strokes[name] || strokes.login) {
    const path = document.createElementNS(svg.namespaceURI, 'path');
    path.setAttribute('d', d);
    svg.append(path);
  }
  return svg;
}

function authLink(text, path, className = '') {
  const link = el('a', className, text); link.href = path; link.dataset.route = ''; return link;
}

async function renderAuthPage(mode = 'login') {
  if (mode === 'forgot') return renderAccountMail(uiContext(), $('#view'), 'forgot', state.routeVersion);
  mode = ['login', 'register'].includes(mode) ? mode : 'login';
  const authVersion = state.routeVersion; let mailStatus = null; let freshProviders = state.providers;
  if (mode === 'register') {
    const [mailRes, provRes] = await Promise.all([
      api('/api/auth/mail-status', { signal: state.routeController?.signal }).catch((error) => { if (error.name === 'AbortError') throw error; return null; }),
      api('/api/auth/providers', { signal: state.routeController?.signal }).catch((error) => { if (error.name === 'AbortError') throw error; return null; }),
    ]);
    if (authVersion !== state.routeVersion) return;
    mailStatus = mailRes;
    if (provRes) { state.providers = provRes; freshProviders = provRes; }
  }
  const registrationMode = freshProviders?.registration_mode || state.site?.registration_mode || 'open';
  const inviteParam = new URLSearchParams(location.search).get('invite') || '';
  document.body.classList.add('page-auth');
  shellNav.sync();
  const siteName = state.site?.name || 'PageNest Gallery';
  const heading = { login: t('使用您的帐户登录'), register: t('注册账户'), forgot: t('忘记密码?') }[mode];
  document.title = `${mode === 'login' ? t('登录') : heading} - ${siteName}`;
  const page = el('section', `auth-page auth-page-${mode}`);
  const background = state.site?.auth_background;
  if (typeof background === 'string' && /^\/assets\/[A-Za-z0-9_./-]+\.(?:jpe?g|png|webp)$/i.test(background)) page.style.setProperty('--auth-background', `url("${background}")`);
  const corner = el('div', 'auth-corner-actions');
  const dark = document.documentElement.dataset.theme === 'dark';
  const themeBtn = el('button', 'auth-theme-toggle');
  themeBtn.id = 'auth-theme-toggle'; themeBtn.type = 'button';
  themeBtn.setAttribute('aria-label', dark ? '切换浅色主题' : '切换深色主题');
  themeBtn.title = dark ? '切换浅色主题' : '切换深色主题';
  themeBtn.append(themeToggleIcon(dark));
  themeBtn.addEventListener('click', toggleTheme);
  corner.append(themeBtn);
  page.append(corner);

  const card = el('div', `auth-card auth-${mode}`);
  const title = el('h1', 'auth-title'); title.id = 'auth-title';
  const icon = el('span', 'auth-title-icon'); icon.append(authIcon(mode === 'forgot' ? 'key' : mode));
  title.append(icon, document.createTextNode(heading)); card.append(title);
  const subtitle = el('p', 'auth-subtitle');
  const requested = new URLSearchParams(location.search).get('next');
  const next = safeReturnPath(requested, '/');
  const nextQuery = next !== '/' ? '?next=' + encodeURIComponent(next) : '';
  if (mode === 'login') {
    subtitle.append(document.createTextNode(t('没有账户？现在 ')), authLink('注册', '/signup' + nextQuery), document.createTextNode('。'));
  } else if (mode === 'register') {
    subtitle.append(document.createTextNode(t('已经有账户了？现在 ')), authLink('登录', '/login' + nextQuery), document.createTextNode('。'));
    const regNote = registrationMode === 'closed'
      ? '站点当前已暂停新用户注册。'
      : registrationMode === 'invite_only'
        ? '本站仅限邀请码注册，请填写管理员签发的邀请码。'
        : mailStatus?.registration_confirmation ? '注册后请到邮箱确认账号，再登录本站。' : '注册后即可使用本站。';
    const note = el('span', 'auth-registration-note', t(regNote)); subtitle.append(el('br'), note);
  } else subtitle.textContent = '输入您的用户名或者电子邮箱地址以找回账户。';
  card.append(subtitle);
  let authChallenge = null, authChallengeError = null, authChallengeReady = Promise.resolve(null), authChallengeAttempt = 0, authSubmitting = false;
  const form = el('form', 'auth-form'); form.id = 'auth-form'; form.method = 'post'; form.noValidate = false; form.setAttribute('aria-labelledby', 'auth-title');
  const addInput = (name, type, labelText, attributes = {}, headerExtra = null) => {
    const field = el('div', 'auth-field');
    const header = el('div', 'auth-field-header');
    const label = el('label', '', t(labelText)); label.htmlFor = 'auth-' + name;
    header.append(label);
    if (headerExtra) header.append(headerExtra);
    const input = el('input');
    input.id = 'auth-' + name; input.name = name; input.type = type;
    for (const [key, value] of Object.entries(attributes)) { if (value === true) input.setAttribute(key, ''); else input.setAttribute(key, String(value)); }
    field.append(header);
    if (type === 'password') {
      const wrap = el('div', 'auth-input-wrap');
      const reveal = el('button', 'auth-password-toggle');
      reveal.type = 'button';
      reveal.setAttribute('aria-pressed', 'false');
      reveal.setAttribute('aria-label', t('显示密码'));
      reveal.append(authIcon('eye'));
      reveal.addEventListener('click', () => {
        const shown = input.type === 'text';
        input.type = shown ? 'password' : 'text';
        reveal.setAttribute('aria-pressed', String(!shown));
        reveal.setAttribute('aria-label', t(shown ? '显示密码' : '隐藏密码'));
        reveal.replaceChildren(authIcon(shown ? 'eye' : 'eyeOff'));
      });
      wrap.append(input, reveal);
      field.append(wrap);
    } else {
      field.append(input);
    }
    form.append(field);
    return { field, input };
  };
  {
    const userAttributes = { required: true, autocomplete: 'username', autocorrect: 'off', autocapitalize: 'none', spellcheck: 'false', enterkeyhint: 'next', maxlength: mode === 'login' ? 254 : 32 };
    if (mode === 'register') Object.assign(userAttributes, { minlength: 3, pattern: '[A-Za-z0-9_\\-]+' });
    addInput('username', 'text', mode === 'login' ? '用户名或电子邮件地址' : '用户名', userAttributes);
    if (mode === 'register') addInput('email', 'email', '电子邮件地址', { required: true, autocomplete: 'email', autocorrect: 'off', autocapitalize: 'none', spellcheck: 'false', enterkeyhint: 'next', maxlength: 254 });
    if (mode === 'register' && registrationMode === 'invite_only') {
      const inviteField = addInput('invite_code', 'text', '邀请码', { required: true, autocomplete: 'off', autocorrect: 'off', autocapitalize: 'characters', spellcheck: 'false', enterkeyhint: 'next', maxlength: 128, placeholder: 'PN-XXXX-XXXX-XXXX-XXXX-XXXX' });
      if (inviteParam) inviteField.input.value = inviteParam;
    }
    const forgotLink = mode === 'login' ? authLink('忘记密码?', '/account/password-forgot' + nextQuery, 'auth-forgot-link') : null;
    const password = addInput('password', 'password', '密码', {
      required: true, autocomplete: mode === 'login' ? 'current-password' : 'new-password',
      enterkeyhint: 'done', maxlength: 1024, ...(mode === 'register' ? { minlength: 12, 'aria-describedby': 'auth-password-hint' } : {}),
    }, forgotLink);
    if (mode === 'register') {
      const hint = el('span', 'form-hint', t('请使用至少 12 个字符的密码'));
      hint.id = 'auth-password-hint';
      password.field.append(hint);
      const terms = el('label', 'auth-terms'); terms.htmlFor = 'auth-accept-terms';
      const checkbox = el('input'); checkbox.type = 'checkbox'; checkbox.name = 'accept_terms'; checkbox.required = true; checkbox.id = 'auth-accept-terms';
      terms.append(checkbox, el('span', '', t('我同意本站服务条款和隐私说明'))); form.append(terms);
    }
    const error = el('div', 'error-box auth-error'); error.dataset.error = ''; error.hidden = true; error.setAttribute('role', 'alert'); form.append(error);
    const submit = el('button', mode === 'login' ? 'button primary auth-submit-btn' : 'button primary auth-register-submit', t(mode === 'login' ? '登录' : '注册账户'));
    submit.id = 'auth-submit'; submit.type = 'submit'; form.append(submit);
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (!form.reportValidity() || authSubmitting) return;
      authSubmitting = true; setBusy(form, true); error.hidden = true;
      const routeVersion = state.routeVersion;
      try {
        const values = Object.fromEntries(new FormData(form)); delete values.accept_terms; if (mode === 'login') values.next = next;
        const challenge = await authChallengeReady; if (authChallengeError) throw authChallengeError;
        const captchaToken = await challenge?.token(); if (captchaToken) values.captcha_token = captchaToken;
        if (routeVersion !== state.routeVersion || !form.isConnected) return;
        const response = await api(`/api/auth/${mode}`, { method: 'POST', body: values });
        state.routeController?.abort(); resetLibraryState(); state.user = response.user; state.csrf = response.csrf; state.twoFactorPending = Boolean(response.two_factor_required); updateAccount();
        if (response.verification_required) { navigate('/account/email-pending?email=' + encodeURIComponent(values.email || ''), { replace: true }); return; }
        if (response.two_factor_required) { navigate('/account/two-factor', { replace: true }); return; }
        await refreshMediaPreferences();
        if (routeVersion !== state.routeVersion || !form.isConnected) { navigate(next, { replace: true }); return; }
        notify(mode === 'register' ? '账号已创建' : '登录成功'); navigate(next, { replace: true });
      } catch (caught) { if (form.isConnected) errorArea(form, caught); }
      finally { authSubmitting = false; authChallenge?.reset(); if (form.isConnected) setBusy(form, false); }
    });
  }
  if (mode === 'register' && registrationMode === 'closed') {
    const closedBox = el('p', 'notice auth-closed-notice', t('管理员已暂停开放新账号注册，如有疑问请联系站点管理员。'));
    closedBox.id = 'auth-registration-closed';
    card.append(closedBox);
  } else {
    card.append(form);
  }
  const hasPasskeyLogin = mode === 'login' && state.features.accounts && state.features.passkeys && typeof window !== 'undefined' && typeof window.PublicKeyCredential !== 'undefined';
  const hasGitHub = mode !== 'forgot' && state.features.accounts && state.providers.github?.enabled && state.providers.github?.configured && !(mode === 'register' && registrationMode === 'closed');
  const hasOidc = mode !== 'forgot' && state.features.accounts && state.providers.oidc?.enabled && state.providers.oidc?.configured && !(mode === 'register' && registrationMode === 'closed');
  if (hasPasskeyLogin || hasGitHub || hasOidc) {
    const divider = el('div', 'auth-divider'); divider.append(el('span', '', t('或'))); card.append(divider);
    const provider = el('div', 'auth-provider-login');
    if (hasPasskeyLogin) {
      const passkeyBtn = makeButton('', 'secondary auth-passkey-button', async () => {
        passkeyBtn.disabled = true;
        const formErr = $('[data-error]', form); if (formErr) formErr.hidden = true;
        try {
          const { loginWithPasskey } = await import('./ui/passkeys-ui.js');
          const result = await loginWithPasskey(uiContext(), { username: form.username?.value || '', next });
          state.routeController?.abort(); resetLibraryState(); state.user = result.user; state.csrf = result.csrf; state.twoFactorPending = false; updateAccount();
          await refreshMediaPreferences();
          notify(t('登录成功')); navigate(safeReturnPath(result.next || next, '/'), { replace: true });
        } catch (error) {
          if (form.isConnected) errorArea(form, error);
          passkeyBtn.disabled = false;
        }
      }); passkeyBtn.id = 'auth-passkey';
      passkeyBtn.append(authIcon('key'), el('span', '', t('使用通行密钥登录')));
      provider.append(passkeyBtn);
    }
    if (hasGitHub) {
      const github = makeButton('', 'secondary auth-github-button', async () => {
        github.disabled = true;
        try { const result = await api('/api/auth/github/start', { method: 'POST', body: { mode: 'login', next } }); redirectGitHub(result.url); }
        catch (error) { if (form.isConnected) errorArea(form, error); github.disabled = false; }
      }); github.id = 'auth-github';
      github.append(authIcon('github'), el('span', '', t('使用 GitHub 登录')));
      provider.append(github);
    }
    if (hasOidc) {
      const oidcName = state.providers.oidc?.name || 'SSO';
      const oidcBtn = makeButton('', 'secondary auth-oidc-button', async () => {
        oidcBtn.disabled = true;
        try {
          const result = await api('/api/auth/oidc/start', { method: 'POST', body: { mode: 'login', next } });
          const target = new URL(result.url, location.origin);
          if (!['https:', 'http:'].includes(target.protocol)) throw new Error('OIDC 授权地址无效。');
          location.assign(target.href);
        } catch (error) { if (form.isConnected) errorArea(form, error); oidcBtn.disabled = false; }
      }); oidcBtn.id = 'auth-oidc';
      oidcBtn.append(authIcon('globe'), el('span', '', `${t('使用')} ${oidcName} ${t('登录')}`));
      provider.append(oidcBtn);
    }
    card.append(provider);
  }
  const oauthError = oauthErrorMessage(); if (oauthError) { const message = el('p', 'error-box auth-error', oauthError); message.setAttribute('role', 'alert'); card.append(message); }
  page.append(card);
  const footer = el('footer', 'auth-footer', state.site.footer_text ?? 'Powered by PageNest Gallery'); page.append(footer);
  $('#view').replaceChildren(page);
  const challengeRoot = el('div', 'auth-challenge-slot'); challengeRoot.id = 'auth-challenge'; $('[data-error]', form).before(challengeRoot);
  if (state.site.abuse?.captcha_enabled === true && state.site.abuse.captcha_actions?.includes(mode)) card.classList.add('auth-has-captcha');
  const challengeVersion = state.routeVersion, challengeActor = state.user?.id;
  const authChallengeActive = attempt => form.isConnected && state.routeVersion === challengeVersion && state.user?.id === challengeActor && attempt === authChallengeAttempt;
  const loadAuthChallenge = (restoreFocus = false) => {
    const attempt = ++authChallengeAttempt; authChallenge?.destroy(); authChallenge = null; authChallengeError = null; challengeRoot.replaceChildren();
    authChallengeReady = mountChallenge(uiContext(), challengeRoot, mode).then(value => {
      if (!authChallengeActive(attempt)) { value.destroy(); return null; } authChallenge = value;
      if (restoreFocus) { challengeRoot.tabIndex = -1; challengeRoot.focus({ preventScroll: true }); } return value;
    }).catch(caught => {
      if (!authChallengeActive(attempt)) return null; authChallengeError = caught; errorArea(form, caught);
      const retry = makeButton('重新加载安全验证', 'secondary small', () => { if (authSubmitting || !authChallengeActive(attempt)) return; retry.disabled = true; const failure = $('[data-error]', form); if (failure) failure.hidden = true; loadAuthChallenge(true); });
      challengeRoot.append(retry); return null;
    });
    return authChallengeReady;
  };
  loadAuthChallenge();
  if (mode !== 'forgot' && !state.features.accounts) {
    $$('input,button', form).forEach((input) => { input.disabled = true; });
    const notice = $('[data-error]', form); notice.hidden = false; notice.textContent = '账户登录与注册当前未开启。';
  }
}

function openAuth(mode = 'login') {
  if (!state.features.accounts) { notify('账户登录与注册当前未开启。', 'error'); return; }
  const current = location.pathname + location.search;
  const requested = new URLSearchParams(location.search).get('next');
  const next = safeReturnPath(requested || current, '/');
  navigate((mode === 'register' ? '/signup' : '/login') + (next !== '/' ? '?next=' + encodeURIComponent(next) : ''));
}

async function logoutUser() {
  if (state.uploadBusy) { notify('请等待当前上传完成后再退出。', 'error'); return; }
  try {
    state.routeController?.abort();
    const response = await api('/api/auth/logout', { method: 'POST', body: {} });
    resetLibraryState(); state.user = null; state.csrf = response.csrf; state.query = ''; preferences.setShellHint('showcase'); updateAccount();
    notify('已退出登录'); navigate(state.site?.private ? '/login' : '/', { replace: true });
  } catch (caught) { notify(caught.message, 'error'); }
}


uploadFlow = createUploadFlow({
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
  profilePath: (...args) => profilePath(...args),
  copyText: (...args) => copyText(...args),
  makeButton: (...args) => makeButton(...args),
  errorArea,
  showDialog,
  invalidateViewCache,
  flushAccessConsent,
  requestAccessConsent,
  mountEditor,
  mountChallenge,
  openAlbumForm: (...args) => openAlbumForm(...args),
  openBulkDialog: (...args) => openBulkDialog(...args),
  mountUploadMediaControls: (...args) => mountUploadMediaControls(...args),
  uploadMediaValues: (...args) => uploadMediaValues(...args),
  albumPrivacyLabel: (...args) => albumPrivacyLabel(...args),
  renderRoute: (...args) => renderRoute(...args),
  svgIcon,
  uiContext: (...args) => uiContext(...args),
  isEditingTarget,
});

const canUpload = () => uploadFlow.canUpload();
const releaseUploadPreviews = () => uploadFlow.releaseUploadPreviews();
const bindFileDrop = (node) => uploadFlow.bindFileDrop(node);
const renderUploadPage = () => uploadFlow.renderUploadPage();
const openUpload = (initialFiles = []) => uploadFlow.openUpload(initialFiles);

async function openBulkDialog(action, options = {}) {
  const ids = [...(options.ids || state.selected)]; if (!ids.length || !state.user) return;
  let dialog = $('#bulk-dialog');
  if (!dialog) { dialog = el('dialog', 'modal'); dialog.id = 'bulk-dialog'; dialog.setAttribute('aria-labelledby', 'bulk-title'); document.body.append(dialog); bindDialogBackdrop(dialog); }
  const titles = { move: '移动到相册', visibility: '调整可见范围', delete: state.features.trash ? '移入回收站' : '删除所选图片' };
  const deleteBody = state.features.trash
    ? '<div class="notice">所选图片将移入回收站，保留期内可随时还原；如需彻底清理请在回收站页面操作。</div>'
    : '<div class="notice">此操作会永久删除所选图片及其预览文件，无法撤销。</div>';
  const body = action === 'move' ? '<div class="field"><label for="bulk-target-album">目标相册</label><select id="bulk-target-album" name="album_id"><option value="">不属于相册</option></select></div><p class="muted form-hint">移出私密或仅链接相册后，会保留图片原有的访问限制。需要公开时，请另行调整可见范围。</p>' : action === 'visibility' ? '<div class="field"><label for="bulk-target-visibility">可见范围</label><select id="bulk-target-visibility" name="visibility"><option value="unlisted">仅链接可见</option><option value="private">私密 · 仅自己可见</option><option value="public">公开 · 可在图库发现</option></select></div><p class="muted form-hint">图片仍受所在相册权限约束，调整为公开不会解除私密相册限制。</p>' : deleteBody;
  dialogFrame(dialog, `${titles[action]} · ${ids.length} 张`, `<form id="bulk-action-form">${body}<div class="error-box" data-error hidden></div><div class="form-actions"><button class="button ${action === 'delete' ? 'danger' : 'primary'}" id="bulk-confirm" type="submit">${action === 'delete' ? (state.features.trash ? '确认移入回收站' : '确认永久删除') : '确认'}</button></div></form>`);
  $('h2', dialog).id = 'bulk-title'; const form = $('#bulk-action-form'); const actor = state.user?.id;
  form.addEventListener('submit', async (event) => {
    event.preventDefault(); const payload = { action, ids };
    if (action === 'move') payload.album_id = $('#bulk-target-album').value || null;
    if (action === 'visibility') payload.visibility = $('#bulk-target-visibility').value;
    setBusy(form, true); $('[data-error]', form).hidden = true;
    try {
      const result = await api('/api/images/bulk', { method: 'POST', body: payload });
      if (state.user?.id !== actor) return;
      closeDialog(dialog); if (!options.ids) state.selected.clear(); notify(`${result.count} 张图片已${action === 'delete' ? (result.trashed ? '移入回收站' : '永久删除') : action === 'move' ? '整理' : '更新'}`);
      if (options.onSuccess) options.onSuccess(result, payload); else await renderRoute();
    } catch (error) { if (form.isConnected) errorArea(form, error); }
    finally { if (form.isConnected) setBusy(form, false); }
  });
  showDialog(dialog);
  if (action === 'move') {
    setBusy(form, true); let ready = false;
    try { const { items } = await api('/api/albums?scope=mine'); if (!form.isConnected || state.user?.id !== actor) return; items.forEach((album) => { const option = el('option', '', `${album.title} · ${albumPrivacyLabel(album)}`); option.value = album.id; $('#bulk-target-album', form).append(option); }); ready = true; }
    catch (error) { if (form.isConnected) errorArea(form, error); }
    finally { if (form.isConnected) setBusy(form, !ready); }
  }
}

async function openAlbumForm(album = null, options = {}) {
  if (!state.user) { openAuth(); return; }
  const dialog = $('#album-dialog'); const actor = state.user.id; let ready = false;
  dialogFrame(dialog, album ? '编辑相册' : '创建相册', `
    <form id="album-form"><div class="field"><label for="album-title">相册名称</label><input id="album-title" name="title" required maxlength="200" placeholder="例如：旅行的片段"></div>
    <div class="field"><label for="album-description">相册描述</label><textarea id="album-description" name="description" rows="3" maxlength="5000" placeholder="这本相册记录了什么？"></textarea></div>
    <div class="field"><label for="album-visibility">可见范围</label><select id="album-visibility" name="visibility"><option value="public">公开 · 可在相册列表发现</option><option value="unlisted">仅链接可见 · 不出现在公开列表</option><option value="private">私密 · 仅自己可见</option></select></div>
    <label class="settings-checkbox album-featured-field"><input id="album-is-featured" name="is_featured" type="checkbox">${t('在个人作品集主页精选展示')}</label>
    ${album ? '<div class="field"><label for="album-default-sort">默认排序</label><select id="album-default-sort" name="default_sort"><option value="recent">最新</option><option value="oldest">最早</option><option value="captured">拍摄时间</option><option value="title">名称</option><option value="manual">手动排序</option></select></div>' : ''}
    <div class="field"><label for="album-parent">上级相册</label><select id="album-parent" name="parent_id"><option value="">无 · 顶层相册</option></select><small class="muted">子相册同时遵守上级相册的访问限制。</small></div>
    <div class="field album-password-fields"><label for="album-password">${album ? '设置新相册密码' : '相册密码（可选）'}</label><input id="album-password" name="password" type="password" minlength="8" maxlength="256" autocomplete="new-password"><small class="muted">至少 8 个字符。${album ? '留空保留现有设置。' : '留空不设置密码。'}</small></div>
    ${album?.password_protected ? '<label class="settings-checkbox"><input id="album-password-clear" type="checkbox">移除当前相册密码</label>' : ''}
    ${album ? `<div class="field"><label for="album-cover">封面图片</label><select id="album-cover" name="cover_image_id" class="screen-reader-only" tabindex="-1"><option value="">自动选取可见图片</option></select><div id="album-cover-picker" class="album-cover-picker" role="group" aria-label="选择相册封面"></div><div class="album-cover-picker-more"><button type="button" class="button ghost small" id="album-cover-load-more" hidden>加载更多图片</button></div></div>
    <div class="field album-focal-field" id="album-focal-wrap" hidden><label for="album-focal-preview">${t('封面焦点位置')}</label><div class="album-focal-preview" id="album-focal-preview" tabindex="0" role="slider" aria-label="${t('点击或使用方向键调整封面焦点')}" aria-valuetext="50% 50%"><img id="album-focal-img" alt=""><span class="album-focal-dot" id="album-focal-dot" aria-hidden="true"></span></div><div class="album-focal-meta"><span class="muted form-hint">${t('点击预览框或按方向键微调裁剪焦点。')}</span><span class="muted tabular-nums" id="album-focal-readout">50% × 50%</span></div><input type="hidden" id="album-focal-x" value="50"><input type="hidden" id="album-focal-y" value="50"></div>` : ''}
    <p class="muted form-hint">图片和子相册同时遵守自身、相册密码及上级相册的访问权限。</p>
    <div class="error-box" data-error hidden></div><div class="form-actions"><button type="submit" class="button primary">${album ? '保存修改' : '创建相册'}</button></div></form>`);
  $('h2', dialog).id = 'album-form-title'; const form = $('#album-form');
  let focalX = album ? Math.max(0, Math.min(100, Math.round(Number(album.cover_focal_x ?? 50)))) : 50;
  let focalY = album ? Math.max(0, Math.min(100, Math.round(Number(album.cover_focal_y ?? 50)))) : 50;
  if (album) {
    $('#album-title', form).value = album.title; $('#album-description', form).value = album.description || ''; $('#album-visibility', form).value = album.visibility;
    const featuredEl = $('#album-is-featured', form); if (featuredEl) featuredEl.checked = Boolean(album.is_featured);
    const defaultSortEl = $('#album-default-sort', form); if (defaultSortEl) defaultSortEl.value = album.default_sort || 'recent';
    const focalWrap = $('#album-focal-wrap', form);
    const focalPreview = $('#album-focal-preview', form);
    const focalImg = $('#album-focal-img', form);
    const focalDot = $('#album-focal-dot', form);
    const focalReadout = $('#album-focal-readout', form);
    const focalXInput = $('#album-focal-x', form);
    const focalYInput = $('#album-focal-y', form);
    const syncFocalUI = (x, y) => {
      focalX = Math.max(0, Math.min(100, Math.round(x)));
      focalY = Math.max(0, Math.min(100, Math.round(y)));
      if (focalXInput) focalXInput.value = String(focalX);
      if (focalYInput) focalYInput.value = String(focalY);
      if (focalImg) focalImg.style.objectPosition = `${focalX}% ${focalY}%`;
      if (focalDot) { focalDot.style.left = `${focalX}%`; focalDot.style.top = `${focalY}%`; }
      if (focalReadout) focalReadout.textContent = `${focalX}% × ${focalY}%`;
      if (focalPreview) focalPreview.setAttribute('aria-valuetext', `${focalX}% ${focalY}%`);
    };
    syncFocalUI(focalX, focalY);
    if (focalPreview && focalImg && album.cover_url) {
      focalImg.src = album.cover_url;
      focalWrap.hidden = false;
    }
    focalPreview?.addEventListener('click', (event) => {
      const rect = focalPreview.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const nx = ((event.clientX - rect.left) / rect.width) * 100;
      const ny = ((event.clientY - rect.top) / rect.height) * 100;
      syncFocalUI(nx, ny);
    });
    focalPreview?.addEventListener('keydown', (event) => {
      const step = event.shiftKey ? 10 : 5;
      if (event.key === 'ArrowLeft') { event.preventDefault(); syncFocalUI(focalX - step, focalY); }
      else if (event.key === 'ArrowRight') { event.preventDefault(); syncFocalUI(focalX + step, focalY); }
      else if (event.key === 'ArrowUp') { event.preventDefault(); syncFocalUI(focalX, focalY - step); }
      else if (event.key === 'ArrowDown') { event.preventDefault(); syncFocalUI(focalX, focalY + step); }
    });
    const remove = makeButton('删除相册', 'danger', async () => {
      if (!confirm('只有没有图片和子相册的空相册可以删除。确定删除此相册？')) return;
      try { await api(`/api/albums/${album.id}`, { method: 'DELETE', body: {} }); closeDialog(dialog); notify('相册已删除'); navigate('/albums'); }
      catch (error) { if (form.isConnected) errorArea(form, error); }
    }); $('.form-actions', dialog).prepend(remove);
    $('#album-password-clear', form)?.addEventListener('change', (event) => { $('#album-password', form).disabled = event.target.checked; });
  }
  form.addEventListener('submit', async (event) => {
    event.preventDefault(); if (!ready || !form.reportValidity() || state.user?.id !== actor) return; setBusy(form, true); $('[data-error]', form).hidden = true;
    try {
      const payload = Object.fromEntries(new FormData(form)); payload.parent_id = payload.parent_id || null;
      payload.is_featured = Boolean($('#album-is-featured', form)?.checked);
      if (album) {
        payload.cover_focal_x = focalX;
        payload.cover_focal_y = focalY;
      }
      if (album && payload.parent_id === (album.parent_id || null)) delete payload.parent_id;
      if ($('#album-password-clear', form)?.checked) payload.password = null; else if (!payload.password) delete payload.password;
      if (album) { payload.cover_image_id = payload.cover_image_id || null; if (payload.cover_image_id === (album.cover_image_id || null)) delete payload.cover_image_id; }
      if (!album && options.imageIds) payload.image_ids = [...options.imageIds];
      const result = await api(album ? `/api/albums/${album.id}` : '/api/albums', { method: album ? 'PATCH' : 'POST', body: payload });
      if (!form.isConnected || state.user?.id !== actor) return;
      closeDialog(dialog); notify(album ? '相册已更新' : '相册已创建');
      if (options.onSuccess) options.onSuccess(result); else navigate(`/album/${result.album.id}`);
    } catch (error) { if (form.isConnected) errorArea(form, error); }
    finally { if (form.isConnected) setBusy(form, false); }
  }); showDialog(dialog); setBusy(form, true);
  try {
    const [{ items }, covers] = await Promise.all([api('/api/albums?scope=mine'), album ? api('/api/images?album=' + album.id + '&scope=mine') : Promise.resolve({ items: [] })]);
    if (!form.isConnected || !dialog.open || state.user?.id !== actor) return;
    const byId = new Map(items.map((item) => [item.id, item]));
    const isDescendant = (candidate) => { const seen = new Set(); let current = candidate; while (current) { if (current.id === album?.id || seen.has(current.id)) return true; seen.add(current.id); current = byId.get(current.parent_id); } return false; };
    for (const item of items) { if (album && isDescendant(item)) continue; const option = el('option', '', item.title); option.value = item.id; $('#album-parent', form).append(option); }
    const selectedParent = album?.parent_id || options.parentId || '';
    if (selectedParent && !items.some((item) => item.id === selectedParent)) { const option = el('option', '', album?.parent?.title || '当前上级相册'); option.value = selectedParent; $('#album-parent', form).append(option); }
    $('#album-parent', form).value = selectedParent;
    if (album) {
      const select = $('#album-cover', form);
      const picker = $('#album-cover-picker', form);
      const loadMoreBtn = $('#album-cover-load-more', form);
      const loadedIds = new Set();
      let coverPage = Number(covers.page || 1);
      let coverPages = Number(covers.pages || 1);
      let selectedCoverId = album.cover_image_id || '';

      const syncCoverSelection = (nextId) => {
        selectedCoverId = nextId || '';
        select.value = selectedCoverId;
        let nextThumbUrl = '';
        for (const tile of $$('.album-cover-tile', picker)) {
          const active = (tile.dataset.coverId || '') === selectedCoverId;
          tile.classList.toggle('is-selected', active);
          tile.setAttribute('aria-pressed', String(active));
          if (active && tile.dataset.coverThumb) nextThumbUrl = tile.dataset.coverThumb;
        }
        const focalWrap = $('#album-focal-wrap', form);
        const focalImg = $('#album-focal-img', form);
        const resolvedUrl = nextThumbUrl || (selectedCoverId === '' ? (album.cover_url || '') : '');
        if (focalWrap && focalImg) {
          if (resolvedUrl) {
            focalImg.src = resolvedUrl;
            focalImg.style.objectPosition = `${focalX}% ${focalY}%`;
            focalWrap.hidden = false;
          } else {
            focalWrap.hidden = true;
          }
        }
      };

      const appendCoverTile = (image) => {
        const id = image.id;
        if (loadedIds.has(id)) return;
        loadedIds.add(id);
        if (![...select.options].some((o) => o.value === id)) {
          const opt = el('option', '', image.title || image.filename);
          opt.value = id;
          select.append(opt);
        }
        const tile = el('button', 'album-cover-tile');
        tile.type = 'button';
        tile.dataset.coverId = id;
        tile.title = image.title || image.filename || id;
        tile.setAttribute('aria-label', `${t('设为封面')}: ${image.title || image.filename || id}`);
        tile.setAttribute('aria-pressed', String(selectedCoverId === id));
        if (selectedCoverId === id) tile.classList.add('is-selected');
        if (image.thumb_url) {
          tile.dataset.coverThumb = image.thumb_url;
          const thumb = el('img');
          thumb.src = image.thumb_url;
          thumb.alt = image.title || image.filename || '';
          thumb.loading = 'lazy';
          thumb.decoding = 'async';
          if (image.sensitive_blurred) thumb.classList.add('sensitive-thumbnail');
          tile.append(thumb);
        }
        const caption = el('span', 'album-cover-tile-label', image.title || image.filename || id);
        tile.append(caption);
        tile.addEventListener('click', () => syncCoverSelection(id));
        picker.append(tile);
      };

      const autoTile = el('button', 'album-cover-tile is-auto');
      autoTile.type = 'button';
      autoTile.dataset.coverId = '';
      autoTile.setAttribute('aria-pressed', String(selectedCoverId === ''));
      if (selectedCoverId === '') autoTile.classList.add('is-selected');
      autoTile.append(el('span', 'album-cover-tile-label', t('自动选取')));
      autoTile.addEventListener('click', () => syncCoverSelection(''));
      picker.append(autoTile);

      const initialImages = covers.items || [];
      for (const image of initialImages) appendCoverTile(image);
      if (album.cover_image_id && !loadedIds.has(album.cover_image_id)) {
        const option = el('option', '', '当前封面');
        option.value = album.cover_image_id;
        select.append(option);
        appendCoverTile({
          id: album.cover_image_id,
          title: '当前封面',
          thumb_url: album.cover_url || `/media/${encodeURIComponent(album.cover_image_id)}/thumb`,
          sensitive_blurred: Boolean(album.cover_sensitive_blurred),
        });
      }
      select.value = selectedCoverId;
      select.addEventListener('change', () => syncCoverSelection(select.value));

      const syncLoadMore = () => {
        if (!loadMoreBtn) return;
        loadMoreBtn.hidden = coverPage >= coverPages;
        loadMoreBtn.textContent = `${t('加载更多图片')} (${coverPage}/${coverPages})`;
      };
      syncLoadMore();
      loadMoreBtn?.addEventListener('click', async () => {
        if (loadMoreBtn.disabled || coverPage >= coverPages) return;
        loadMoreBtn.disabled = true;
        try {
          const next = await api(`/api/images?album=${encodeURIComponent(album.id)}&scope=mine&page=${coverPage + 1}`);
          if (!form.isConnected || !dialog.open || state.user?.id !== actor) return;
          for (const image of next.items || []) appendCoverTile(image);
          coverPage = Number(next.page || coverPage + 1);
          coverPages = Number(next.pages || coverPages);
          syncCoverSelection(selectedCoverId);
          syncLoadMore();
        } catch (error) {
          if (form.isConnected) errorArea(form, error);
        } finally {
          if (loadMoreBtn.isConnected) loadMoreBtn.disabled = false;
        }
      });
    }
    ready = true;
  } catch (error) { if (form.isConnected) errorArea(form, error); }
  finally { if (form.isConnected) setBusy(form, !ready); }
}
async function copyText(text, { button = null, manageButtonFeedback = true, showToast = true } = {}) {
  const value = String(text), opener = button || document.activeElement;
  let copied = false;
  if (navigator.clipboard && window.isSecureContext) {
    try { await navigator.clipboard.writeText(value); copied = true; } catch { /* Try the local user-gesture fallback below. */ }
  }
  if (!copied) {
    const node = el('textarea', 'clipboard-helper'); node.value = value; node.style.position = 'fixed'; node.style.opacity = '0';
    ($$('dialog[open]').at(-1) || document.body).append(node);
    try { node.focus(); node.select(); copied = document.execCommand('copy'); } catch { copied = false; }
    finally { node.remove(); if (opener?.isConnected) opener.focus({ preventScroll: true }); }
  }
  if (copied) {
    if (manageButtonFeedback && opener instanceof HTMLButtonElement && opener.isConnected && !opener.dataset.copyPending && !opener.classList.contains('card-copy-btn')) {
      const label = opener.textContent, width = opener.style.minWidth; opener.dataset.copyPending = 'true';
      opener.style.minWidth = `${Math.ceil(opener.getBoundingClientRect().width)}px`; opener.textContent = '已复制'; opener.classList.add('copy-complete');
      setTimeout(() => { if (opener.isConnected) { opener.textContent = label; opener.style.minWidth = width; opener.classList.remove('copy-complete'); } delete opener.dataset.copyPending; }, 1500);
    }
    if (showToast) notify(t('已复制到剪贴板'));
    return true;
  }
  const scope = $$('dialog[open]').at(-1) || $('#view');
  const field = scope && $$('textarea[readonly],input[readonly]', scope).find(input => input.value === value);
  if (field) { field.focus(); field.select(); notify('自动复制不可用，内容已选中，请按 Ctrl/Cmd+C 或长按复制。', 'error'); }
  else if (showToast) notify('自动复制不可用，请选中代码手动复制。', 'error');
  return false;
}

function mountApiKeysPanel(panel, { onKeyCreated = null, onKeysLoaded = null } = {}) {
  if (!panel) return;
  const scopeOptions = [
    ['upload', 'upload · 上传媒体'],
    ['read', 'read · 只读查询'],
    ['manage', 'manage · 管理写入'],
  ];
  panel.innerHTML = `<p class="muted">为不同工具分别创建细粒度 API 密钥。密钥只展示一次，撤销或到期后立即失效。</p>
    <form id="key-form" class="pg-inline-key-form">
      <div class="field"><label for="key-name">密钥名称</label><input id="key-name" name="name" required maxlength="80" placeholder="例如：ShareX / 本地脚本"></div>
      <div class="field">
        <span class="pg-field-label">权限范围 (Scopes)</span>
        <div class="pg-key-scopes-row">${scopeOptions.map(([val, lbl]) => `<label class="settings-checkbox check-option"><input type="checkbox" name="scopes" value="${val}" checked><span>${lbl}</span></label>`).join('')}</div>
      </div>
      <div class="pg-key-meta-grid">
        ${state.features.albums ? '<div class="field"><label for="key-album">绑定目标相册（可选）</label><select id="key-album" name="album_id"><option value="">不限制相册</option></select></div>' : ''}
        <div class="field"><label for="key-expires">有效期</label><select id="key-expires" name="expires_days"><option value="">永久有效</option><option value="7">7 天</option><option value="30">30 天</option><option value="90">90 天</option><option value="365">365 天</option></select></div>
      </div>
      <div class="error-box" data-error hidden></div>
      <div class="form-actions"><button class="button primary" type="submit">创建密钥</button></div>
    </form>
    <div id="key-secret"></div><div id="key-list" class="key-list"></div>
    <div class="notice">${state.features.api_v1 ? '兼容上传入口：POST /api/1/upload，支持 multipart 文件或 Base64 source，使用 X-API-Key 或 key 凭据；format=json、txt 或 redirect。不支持远程 URL 来源。' : '使用 Authorization: Bearer 密钥 调用 /api/images。兼容上传 API v1 模块当前已关闭。'}</div>`;
  const form = $('#key-form', panel);
  const albumSelect = $('#key-album', form);
  if (albumSelect) {
    api('/api/albums?scope=mine').then((data) => {
      if (!albumSelect.isConnected) return;
      for (const alb of data?.items || []) {
        const opt = el('option', '', alb.title);
        opt.value = alb.id;
        albumSelect.append(opt);
      }
    }).catch(() => {});
  }
  form.addEventListener('submit', async (event) => {
    event.preventDefault(); setBusy(form, true); $('[data-error]', form).hidden = true;
    try {
      const scopes = $$('input[name="scopes"]:checked', form).map((cb) => cb.value);
      const body = { name: $('#key-name', form).value.trim(), scopes };
      if (albumSelect && albumSelect.value) body.album_id = albumSelect.value;
      const expVal = $('#key-expires', form)?.value || '';
      if (expVal) body.expires_days = Number(expVal);
      const data = await api('/api/keys', { method: 'POST', body });
      const secret = $('#key-secret', panel); secret.replaceChildren();
      const box = el('div', 'success-box');
      const scopeBadges = el('div', 'pg-key-badges');
      for (const s of data.scopes || scopes) scopeBadges.append(el('span', 'pg-badge is-accent', s));
      if (data.album_id) scopeBadges.append(el('span', 'pg-badge is-neutral', `${t('限定相册')}：${data.album_title || data.album_id}`));
      if (data.expires_at) scopeBadges.append(el('span', 'pg-badge is-neutral', `${t('到期')} ${dateText(data.expires_at)}`));
      box.append(el('strong', '', '请立即保存，此密钥不会再次展示。'), el('code', 'secret-output', data.key), scopeBadges, makeButton('复制密钥', 'secondary small', () => copyText(data.key)));
      secret.append(box); form.reset();
      if (typeof onKeyCreated === 'function') onKeyCreated(data);
      await loadKeys(panel, onKeysLoaded); notify('密钥已创建');
    } catch (error) { errorArea(form, error); }
    finally { setBusy(form, false); }
  });
  loadKeys(panel, onKeysLoaded);
}

async function openKeys() {
  if (!state.features.api_keys) return;
  if (!state.user) { openAuth(); return; }
  const dialog = $('#keys-dialog');
  dialogFrame(dialog, 'API 密钥', '<div data-keys-mount></div>');
  $('h2', dialog).id = 'keys-title'; showDialog(dialog);
  mountApiKeysPanel($('[data-keys-mount]', dialog));
}

async function loadKeys(scope = document, onKeysLoaded = null) {
  const list = $('#key-list', scope); if (!list) return;
  try {
    const { items } = await api('/api/keys'); list.replaceChildren(el('h3', '', '现有密钥'));
    if (typeof onKeysLoaded === 'function') onKeysLoaded(items);
    if (!items.length) { list.append(el('p', 'muted', '尚未创建任何密钥。')); return; }
    items.forEach((key) => {
      const row = el('div', 'key-item'); const copy = el('div', 'key-item-meta');
      const head = el('div', 'pg-key-item-head');
      head.append(el('strong', '', key.name));
      const badges = el('div', 'pg-key-badges');
      for (const s of key.scopes || ['upload', 'read', 'manage']) badges.append(el('span', 'pg-badge is-accent', s));
      if (key.album_id) badges.append(el('span', 'pg-badge is-neutral', `${t('限定相册')}：${key.album_title || key.album_id}`));
      if (key.expired) badges.append(el('span', 'pg-badge is-danger', t('已过期')));
      else if (key.expires_at) badges.append(el('span', 'pg-badge is-warn', `${t('到期')} ${dateText(key.expires_at)}`));
      else badges.append(el('span', 'pg-badge is-muted', t('永久有效')));
      head.append(badges);
      const usageParts = [`${t('创建于')} ${dateText(key.created_at)}`];
      if (key.last_used_at) usageParts.push(`${t('最近使用')} ${dateText(key.last_used_at)}${key.last_used_ip ? ' (' + key.last_used_ip + ')' : ''}`);
      else usageParts.push(t('尚未使用'));
      copy.append(head, el('span', 'muted pg-key-usage', usageParts.join(' · ')));
      row.append(copy, makeButton('撤销', 'danger small', async () => {
        if (!confirm('确定撤销此密钥？使用此密钥的工具将无法继续上传。')) return;
        try { await api(`/api/keys/${key.id}`, { method: 'DELETE', body: {} }); $('#key-secret', scope)?.replaceChildren(); await loadKeys(scope); notify('密钥已撤销'); }
        catch (error) { notify(error.message, 'error'); }
      })); list.append(row);
    });
  } catch (error) { showError(list, error); }
}

function renderModules() {
  const view = $('#view'); view.replaceChildren();
  const { heading } = pageHeading('保留需要的，逐步扩展。', '功能由独立模块提供。当前开关在服务器配置中设置，此页面展示实际生效状态。', 'MODULAR / BY DESIGN'); view.append(heading);
  const grid = el('div', 'module-grid');
  Object.entries(featureNames).forEach(([key, name]) => {
    const card = el('section', 'module-card'); const top = el('div', 'module-card-top');
    top.append(el('h2', '', name), el('span', `module-status ${state.features[key] ? 'enabled' : 'disabled'}`, state.features[key] ? '已启用' : '已关闭'));
    card.append(top, el('p', 'muted', featureDescriptions[key])); grid.append(card);
  }); view.append(grid);
  const note = el('section', 'notice'); note.append(el('strong', '', '当前阶段：可用原型'), el('p', '', '已接入图片、相册、身份、分类与管理模块。GitHub 和对象存储需要站点配置；已完成独立历史数据迁移演练；社交与协作功能暂缓。')); view.append(note);
}



function makeButton(text, className, action) {
  const button = el('button', `button ${className}`, text);
  button.type = 'button'; button.addEventListener('click', action); return button;
}
function routeLink(label, path, className = '') {
  const link = el('a', className, label); link.href = preferredPath(path, state.site); link.dataset.route = ''; return link;
}
function pageHeading(title, description) {
  const heading = el('div', 'page-heading'); const copy = el('div');
  copy.append(el('h1', '', title)); if (description) copy.append(el('p', 'muted', description));
  const actions = el('div', 'heading-actions'); heading.append(copy, actions); return { heading, actions };
}
function siteTitle(title) { document.title = title ? `${title} - ${state.site.name}` : state.site.name; }
function updateAccount() {
  preferences.setShellHint(state.user ? 'workspace' : 'showcase');
  document.body.classList.toggle('pg-private-guest', Boolean(state.site?.private && !state.user));
  $('#site-name') && ($('#site-name').textContent = state.site.name);
  $('#sidebar-site-name') && ($('#sidebar-site-name').textContent = state.site.name);
  applyBrandImages();
  const footer = $('#site-footer .content-width'); if (footer && typeof state.site.footer_text === 'string') footer.textContent = state.site.footer_text;
  const area = $('#account-area'); if (area) {
    area.replaceChildren();
    if (state.user) {
      const details = el('details', 'account-menu'); const summary = el('summary', 'account-menu-toggle');
      summary.setAttribute('aria-label', '账户菜单'); summary.setAttribute('aria-expanded', 'false');
      details.addEventListener('toggle', () => summary.setAttribute('aria-expanded', String(details.open)));
      summary.addEventListener('click', () => { if (!details.open) { setMenu(false); setExploreOpen(false); setSearchOpen(false); } });
      summary.append(avatarNode(state.user, 'account-avatar'), el('span', 'account-name', userLabel(state.user)));
      const menu = el('div', 'account-menu-content'); menu.append(routeLink(t('个人主页'), profilePath(state.user.username)), routeLink(t('我的图片'), '/mine'), routeLink(t('我的收藏'), '/mine?favorite=1'));
      if (state.features.albums) menu.append(routeLink(t('我的相册'), '/albums'));
      if (state.features.smart_albums !== false && state.features.search !== false) menu.append(routeLink(t('智能相册'), '/smart-albums'));
      if (state.features.trash) menu.append(routeLink(t('回收站'), '/trash'));
      if (state.features.share_links) menu.append(routeLink(t('分享管理'), '/shares'));
      menu.append(routeLink(t('存储与配额'), '/settings/storage'), routeLink(t('账户设置'), '/settings/profile'));
      if (state.features.api_keys) menu.append(routeLink(t('API 密钥'), '/settings/api'));
      if (state.features.management && ['admin', 'manager'].includes(state.user.role)) menu.append(routeLink(t('内容管理'), '/manage'));
      menu.append(routeLink('功能模块', '/settings/modules'), makeButton(t('退出'), 'ghost small', logoutUser)); details.append(summary, menu); area.append(details);
    } else if (state.features.accounts) area.append(routeLink(t('登录'), '/login', 'top-link account-login-link'), routeLink(t('注册'), '/signup', 'top-link account-signup-link'));
  }
  shellNav.renderMenu();
  const explore = $('#explore-menu'); if (explore) {
    explore.replaceChildren(routeLink(t('最新图片'), '/explore/recent'));
    if (state.features.albums) explore.append(routeLink(t('相册'), '/explore/albums'));
    if (state.features.tags) explore.append(routeLink(t('标签'), '/explore/tags'));
    if (state.features.categories) explore.append(routeLink(t('分类'), '/explore/categories'));
  }
  $$('[data-requires]').forEach((node) => { node.hidden = !state.features[node.dataset.requires]; });
  refreshLanguageControl();
  applyLanguage(document, currentLanguage());
  $('#top-upload')?.setAttribute('aria-label', t('上传图片'));
  updateNavigationState();
}
lightboxViewer = createLightboxViewer({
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
  copyText: (...args) => copyText(...args),
  makeButton: (...args) => makeButton(...args),
  routeLink: (...args) => routeLink(...args),
  siteTitle: (...args) => siteTitle(...args),
  stopVideos,
  coverSensitive: (...args) => coverSensitive(...args),
  mountPreviewRecovery: (...args) => mountPreviewRecovery(...args),
  appendMediaInformation: (...args) => appendMediaInformation(...args),
  avatarNode: (...args) => avatarNode(...args),
  userLabel,
  profilePath,
  imageViewerPath,
  canonicalPath,
  navigationPath: (...args) => navigationPath(...args),
  navigate: (...args) => navigate(...args),
  renderRoute: (...args) => renderRoute(...args),
  handlePageError: (...args) => handlePageError(...args),
  setGalleryContext,
  contextPosition,
  contextPage,
  cloneGalleryContext,
  prefetchViewerBoundary,
  renderImageEdit: (...args) => renderImageEdit(...args),
  deleteImage: (...args) => deleteImage(...args),
  applyLanguage,
  currentLanguage,
  isEditingTarget,
  invalidateViewCache,
  onRestoreScroll: (y) => { routeRestoreScroll = y; },
});

function cloneGalleryContext(context) {
  return context ? { ...context, query: new URLSearchParams(context.query), pageMap: new Map(context.pageMap), pending: new Map(), notify: null } : null;
}
const listingImagePath = (path) => lightboxViewer.listingImagePath(path);
const openListingViewer = (path, opener = null, options = {}) => lightboxViewer.openListingViewer(path, opener, options);
const showListingImage = (path, options = {}) => lightboxViewer.showListingImage(path, options);
const restoreListingScroll = (saved) => lightboxViewer.restoreListingScroll(saved);
const closeListingViewer = (options = {}) => lightboxViewer.closeListingViewer(options);
function handleBrowserHistory() {
  setMenu(false); const path = location.pathname + location.search;
  if (state.listingViewer) {
    if (listingImagePath(path)) { showListingImage(path, { replaceHistory: false }); return; }
    const returning = path === state.listingViewer.originPath;
    closeListingViewer({ fromHistory: true, skipHistory: !returning }); if (returning) return;
  }
  if (state.pendingViewerPop) {
    const saved = state.pendingViewerPop; state.pendingViewerPop = null;
    if (path === saved.originPath) { if (saved.dirty) { routeRestoreScroll = saved.scroll; renderRoute().catch(handlePageError); } else restoreListingScroll(saved); return; }
  }
  if (history.state?.listingViewer && listingImagePath(path) && state.renderedPath === history.state.originPath) { openListingViewer(path, null, { pushHistory: false }); return; }
  routeRestoreScroll = routeScroll.get(path) ?? 0; renderRoute().catch(handlePageError);
}
function navigationPath(value) {
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//') || /[\\\u0000-\u001f\u007f]/.test(value)) return '/';
  try { const url = new URL(value, location.origin); return url.origin === location.origin ? url.pathname + url.search + url.hash : '/'; } catch { return '/'; }
}
function navigate(path, { replace = false } = {}) {
  const next = navigationPath(preferredPath(path, state.site));
  if (state.listingViewer) {
    if (listingImagePath(next)) return showListingImage(next);
    if (next === state.listingViewer.originPath) return closeListingViewer();
    closeListingViewer({ skipHistory: true }); replace = true;
  }
  if (state.uploadBusy && !next.startsWith('/upload')) { notify('请等待当前上传完成。', 'error'); return; }
  if (canonicalPath(next, state.site).startsWith('/image/') && !canonicalHere().startsWith('/image/')) state.imageReturnPath = location.pathname + location.search;
  setMenu(false); setExploreOpen(false); setSearchOpen(false);
  for (const details of $$('details[open]')) details.open = false;
  const current = location.pathname + location.search;
  routeScroll.set(current, scrollY);
  if (routeScroll.size > 24) routeScroll.delete(routeScroll.keys().next().value);
  routeRestoreScroll = routeScroll.get(next) ?? 0;
  if (replace) history.replaceState({}, '', next); else history.pushState({}, '', next);
  return renderRoute().catch(handlePageError).then(() => { if (next === location.pathname + location.search && !state.listingViewer && !$$('dialog[open]').length && !isEditingTarget(document.activeElement)) $('#view')?.focus({ preventScroll: true }); });
}
async function handlePageError(error) {
  if (error.name === 'AbortError' || error.consentRedirected) return;
  if (error.status === 451) { requestAccessConsent(); return; }
  if (error.status === 401) {
    try { const session = await api('/api/session'); state.user = session.user; state.csrf = session.csrf; updateAccount(); } catch {}
    if (!state.user) { resetLibraryState(); navigate('/login?next=' + encodeURIComponent(location.pathname + location.search), { replace: true }); return; }
  }
  showError($('#view'), error);
}
function routeParameters() {
  const query = new URLSearchParams(location.search);
  state.page = /^[1-9][0-9]{0,5}$/.test(query.get('page') || '') ? Number(query.get('page')) : 1;
  state.query = query.get('q') || '';
  state.favorite = query.get('favorite') === '1';
  const rawRatingMin = query.get('rating_min') || '';
  state.ratingMin = /^[1-5]$/.test(rawRatingMin) ? rawRatingMin : '';
  const rawCullFlag = query.get('cull_flag') || '';
  state.cullFlag = ['pick', 'reject', 'none'].includes(rawCullFlag) ? rawCullFlag : '';
  const rawSort = query.get('sort') || '';
  state.sortExplicit = ['recent', 'oldest', 'captured', 'name', 'title', 'largest', 'manual'].includes(rawSort);
  state.sort = state.sortExplicit ? rawSort : 'recent';
}
function listingURL(changes = {}, path = location.pathname) {
  const query = new URLSearchParams(location.search);
  for (const [key, value] of Object.entries(changes)) { if (value === '' || value === null || value === undefined || (key === 'page' && Number(value) === 1)) query.delete(key); else query.set(key, String(value)); }
  return path + (query.size ? '?' + query.toString() : '');
}
async function renderRoute() {
  const here = location.pathname + location.search;
  if (routeRestoreScroll === null && state.renderedPath === here) routeRestoreScroll = scrollY;
  const expectedVersion = state.routeVersion + 1;
  await renderRouteContent();
  if (expectedVersion !== state.routeVersion || state.routeController?.signal.aborted) return;
  state.renderedPath = here;
  updateNavigationState();
  applyLanguage(document, currentLanguage());
  state.siteDisplay?.trackPage(canonicalHere());
  if (routeRestoreScroll !== null) {
    const y = routeRestoreScroll; routeRestoreScroll = null; let remaining = 10;
    const restore = () => { if (expectedVersion !== state.routeVersion || here !== location.pathname + location.search || state.listingViewer) return; scrollTo({ top: y, behavior: 'auto' }); if (remaining-- > 0 && document.documentElement.scrollHeight - innerHeight + 1 < y) requestAnimationFrame(restore); };
    requestAnimationFrame(restore);
  }
}
async function renderRouteContent() {
  stopPageEnhancements();
  stopVideos();
  state.routeController?.abort(); state.routeController = new AbortController();
  const version = ++state.routeVersion; const path = canonicalHere().replace(/\/$/, '') || '/';
  routeParameters(); setMenu(false); state.selected.clear();
  const accountMailMode = path.match(/^\/account\/(password-reset|email-confirm|email-pending)$/)?.[1] || null;
  const authMode = path === '/login' ? 'login' : path === '/signup' ? 'register' : path === '/account/password-forgot' ? 'forgot' : null;
  const image = path.match(/^\/image\/([a-f0-9]{20})$/);
  const album = path.match(/^\/album\/([a-f0-9]{20})$/);
  const share = path.match(/^\/s\/([A-Za-z0-9_-]{8,64})$/);
  const drop = path.match(/^\/drop\/([A-Za-z0-9_-]{8,64})$/);
  if (state.site.private && !state.user && !image && !album && !share && !drop && !authMode && !accountMailMode && path !== '/account/two-factor' && path !== '/consent') {
    history.replaceState({}, '', '/login' + (path === '/' ? '' : '?next=' + encodeURIComponent(path + location.search)));
    return renderRoute();
  }
  const consentExempt = path === '/consent' || Boolean(authMode || accountMailMode) || path === '/account/two-factor' || /^\/manage(?:\/|$)/.test(path);
  if (state.site.consent?.enabled === true && state.site.consent.accepted !== true && !consentExempt) {
    navigate('/consent?next=' + encodeURIComponent(safeReturnPath(path + location.search)), { replace: true }); return;
  }
  document.body.classList.toggle('pg-private-guest', Boolean(state.site?.private && !state.user));
  document.body.classList.toggle('page-auth', Boolean(authMode || accountMailMode) || path === '/account/two-factor'); document.body.classList.toggle('page-upload', path === '/upload');
  document.body.classList.toggle('page-viewer', path.startsWith('/image/'));
  document.body.classList.toggle('page-drop-portal', Boolean(drop));
  document.body.classList.remove('page-album-showcase');
  $('#view').className = '';
  state.album = null;
  shellNav.sync();
  if (path === '/consent') {
    state.pendingConsentPath = null;
    siteTitle('访问确认'); const { renderAccessConsent } = await import('./access-consent-ui.js');
    if (version === state.routeVersion) await renderAccessConsent(uiContext(), $('#view'), version); return;
  }
  if (accountMailMode) { await renderAccountMail(uiContext(), $('#view'), accountMailMode, version); shellNav.sync(); return; }
  if (authMode) { if (state.user) { navigate(safeReturnPath(new URLSearchParams(location.search).get('next'), '/'), { replace: true }); return; } await renderAuthPage(authMode); return; }
  if (path === '/account/two-factor') { await renderTwoFactorChallenge(uiContext(), $('#view'), version); shellNav.sync(); return; }
  if (!path.startsWith('/image/')) { state.currentImage = null; closeDialog($('#image-dialog')); }
  if (path === '/upload') { siteTitle('上传'); await renderUploadPage(); return; }
  if ($('#upload-dialog')?.open && !state.uploadBusy) closeDialog($('#upload-dialog'));
  if (image) { await renderImagePage(image[1], version); return; }
  if (album) {
    if (!state.features.albums) { renderDisabled('相册功能已关闭'); return; }
    const result = await api(`/api/albums/${album[1]}`, { signal: state.routeController.signal });
    if (version !== state.routeVersion) return; state.album = result.album;
    document.body.classList.toggle('page-album-showcase', !result.album.owned);
    shellNav.sync();
    if (result.album.locked) { renderAlbumUnlock(result.album, version); return; }
    await renderGallery(version, { album: result.album }); return;
  }
  if (path === '/mine' || path === '/albums') {
    if (!state.user) { navigate('/login?next=' + encodeURIComponent(path), { replace: true }); return; }
    navigate(profilePath(state.user.username, path === '/albums') + location.search, { replace: true }); return;
  }
  const profile = path.match(/^\/user\/([A-Za-z0-9_-]{3,32})(\/albums)?$/);
  if (profile) { await renderUserPage(profile[1], Boolean(profile[2]), version); return; }
  if (path === '/trash') {
    const { renderTrashView } = await import('./ui/trash-ui.js');
    if (version !== state.routeVersion) return;
    await renderTrashView(uiContext(), $('#view'), version);
    return;
  }
  if (path === '/timeline') {
    const { renderTimelineView } = await import('./ui/timeline-ui.js');
    if (version !== state.routeVersion) return;
    await renderTimelineView(uiContext(), $('#view'), version);
    return;
  }
  if (path === '/map') {
    const { renderMapView } = await import('./ui/map-ui.js');
    if (version !== state.routeVersion) return;
    await renderMapView(uiContext(), $('#view'), version);
    return;
  }
  if (path === '/smart-albums') {
    const { renderSmartAlbumsList } = await import('./ui/smart-albums-ui.js');
    if (version !== state.routeVersion) return;
    await renderSmartAlbumsList(uiContext(), $('#view'), version);
    return;
  }
  const smartAlbumMatch = path.match(/^\/smart-album\/([a-f0-9]{20})$/);
  if (smartAlbumMatch) {
    const { renderSmartAlbumDetail } = await import('./ui/smart-albums-ui.js');
    if (version !== state.routeVersion) return;
    await renderSmartAlbumDetail(uiContext(), $('#view'), smartAlbumMatch[1], version);
    return;
  }
  if (share) {
    const { renderShareVisitorView } = await import('./ui/shares-ui.js');
    if (version !== state.routeVersion) return;
    await renderShareVisitorView(uiContext(), $('#view'), share[1], version);
    return;
  }
  if (drop) {
    const { renderDropVisitorView } = await import('./ui/drops-ui.js');
    if (version !== state.routeVersion) return;
    await renderDropVisitorView(uiContext(), $('#view'), drop[1], version);
    return;
  }
  if (path === '/shares' || path === '/settings/shares') {
    if (!state.user) { navigate('/login?next=' + encodeURIComponent(path), { replace: true }); return; }
    const target = path === '/settings/shares' ? settingsFrame('shares') : $('#view');
    const { renderSharesOverview } = await import('./ui/shares-ui.js');
    if (version === state.routeVersion) await renderSharesOverview(uiContext(), target, version, { standalone: path === '/shares' });
    return;
  }
  if (path === '/settings/media' || path === '/settings/preferences') { await renderMediaSettings(version); return; }
  if (path === '/settings/stats') {
    if (!state.user) { navigate('/login?next=' + encodeURIComponent(path), { replace: true }); return; }
    const body = settingsFrame('stats');
    siteTitle(t('摄影统计'));
    const { renderPhotoStats } = await import('./ui/photo-stats-ui.js');
    if (version === state.routeVersion) await renderPhotoStats(uiContext(), body, version);
    return;
  }
  if (path === '/settings/storage') {
    if (!state.user) { navigate('/login?next=' + encodeURIComponent(path), { replace: true }); return; }
    const body = settingsFrame('storage');
    siteTitle(t('存储与配额'));
    const { renderPersonalStorage } = await import('./ui/storage-ui.js');
    if (version === state.routeVersion) await renderPersonalStorage(uiContext(), body, version);
    return;
  }
  if (path === '/settings/sessions') {
    if (!state.user) { navigate('/login?next=' + encodeURIComponent(path), { replace: true }); return; }
    const body = settingsFrame('sessions');
    siteTitle(t('设备与会话'));
    const { renderSessionsSettings } = await import('./ui/sessions-ui.js');
    if (version === state.routeVersion) await renderSessionsSettings(uiContext(), body, version);
    return;
  }
  if (path === '/settings/profile' || path === '/settings/password') { await renderAccountSettings(path.endsWith('/password') ? 'password' : 'profile', version); return; }
  if (path === '/settings/connections' || path === '/settings/security') {
    if (!state.user) { navigate('/login?next=' + encodeURIComponent(path), { replace: true }); return; }
    const mode = path.endsWith('/security') ? 'security' : 'connections'; const body = settingsFrame(mode); siteTitle(mode === 'security' ? '账户安全' : '关联账户');
    if (mode === 'security') await renderSecurity(uiContext(), body, version); else await renderConnections(uiContext(), body, version); return;
  }
  const taxonomy = path.match(/^\/(tag|category)\/([a-f0-9]{20})$/);
  if (taxonomy) { await renderTaxonomy(taxonomy[1], taxonomy[2], version); return; }
  if (/^\/manage(?:\/[A-Za-z0-9_-]+)?$/.test(path)) {
    if (!state.user) { navigate('/login?next=' + encodeURIComponent(path), { replace: true }); return; }
    if (!state.features.management || !['admin', 'manager'].includes(state.user.role)) { renderDisabled('没有内容管理权限'); return; }
    if (['/manage/storage', '/manage/audit', '/manage/diagnostics', '/manage/invites', '/manage/webhooks', '/manage/ai', '/manage/branding', '/manage/pages', '/manage/pages-editor', '/manage/consent', '/manage/abuse', '/manage/network', '/manage/routes', '/manage/display'].includes(path)) {
      await renderSharedAdministration(path, version); return;
    }
    const { mountManagement } = await import('./management-ui.js'); if (version !== state.routeVersion) return;
    siteTitle('内容管理'); await mountManagement(uiContext(), $('#view'), path);
    if (path === '/manage/settings' && state.user?.role === 'admin' && version === state.routeVersion) { const { mountAdminFree } = await import('./admin-free-ui.js'); if (version === state.routeVersion) await mountAdminFree(uiContext(), $('#management-content') || $('#view')); } return;
  }
  const page = path.match(/^\/page\/([A-Za-z0-9_-]+)$/); if (page) { await renderPublicPage(page[1], version); return; }
  if (path === '/explore/tags' || path === '/explore/categories') { await renderTaxonomyIndex(path.endsWith('/tags') ? 'tags' : 'categories', version); return; }
  if (path === '/explore/albums') { await renderAlbumsPage(version, false); return; }
  if (['/api-v1', '/settings/api'].includes(path)) { renderApiPage(); return; }
  if (path === '/plugin') { await renderPluginPage(version); return; }
  if (['/modules', '/settings/modules'].includes(path)) {
    renderModules();
    const nodes = [...$('#view').childNodes];
    if (path === '/settings/modules' && state.user) {
      const card = el('section', 'pg-settings-card pg-settings-card-wide');
      card.append(...nodes);
      settingsFrame('modules').append(card);
    } else {
      const box = el('div', 'content-width settings-content');
      box.append(...nodes);
      $('#view').append(box);
    }
    siteTitle('功能模块');
    return;
  }
  if (path === '/') {
    const mode = state.site.home_mode;
    if (mode === 'upload') { await renderUploadPage(); return; }
    if (mode === 'landing') { renderHome(); return; }
    if (mode === 'split') { renderHome(true); await renderGallery(version, { append: true }); return; }
    await renderGallery(version, {}); return;
  }
  if (/^\/search\/(images|albums|users)$/.test(path)) { siteTitle('搜索'); const { renderSearch } = await import('./search-ui.js'); if (version !== state.routeVersion) return; await renderSearch(uiContext(), $('#view'), version); return; }
  if (['/mine', '/explore', '/explore/recent'].includes(path)) {
    if (path === '/mine' && !state.user) { navigate('/login?next=/mine', { replace: true }); return; }
    await renderGallery(version, { mine: path === '/mine', search: path === '/search/images' }); return;
  }
  renderDisabled('没有找到这个页面');
}
function renderDisabled(message, description = '') {
  const box = el('div', 'content-width empty-state'); box.append(el('h1', '', message));
  if (description) box.append(el('p', 'muted', description)); box.append(routeLink('返回首页', '/', 'button secondary')); $('#view').replaceChildren(box); siteTitle(message);
}
function renderHome(split = false) {
  const hero = el('section', 'home-hero'); hero.classList.toggle('home-hero-split', split);
  const background = state.site?.auth_background;
  if (typeof background === 'string' && /^\/assets\/[A-Za-z0-9_./-]+\.(?:jpe?g|png|webp)$/i.test(background)) hero.style.setProperty('--auth-background', `url("${background}")`);
  const content = el('div', 'home-hero-content'); content.append(el('h1', '', state.site.home_title ?? '上传并分享您的图片'), el('p', '', state.site.home_description ?? '拖放图片或从剪贴板粘贴，获取可分享的链接和嵌入代码。'));
  const actions = el('div', 'home-buttons');
  if (canUpload()) actions.append(makeButton(state.site.home_cta ?? '开始上传', 'primary large', () => openUpload()));
  else if (!state.user && state.features.accounts && state.features.uploads) actions.append(routeLink('登录后上传', '/login?next=/upload', 'button primary large'));
  else actions.append(routeLink('浏览图片', '/explore/recent', 'button primary large'));
  if (state.user && canUpload()) actions.append(routeLink('浏览图片', '/explore/recent', 'button home-explore')); content.append(actions); hero.append(content); $('#view').replaceChildren(hero);
  if (canUpload()) bindFileDrop(hero); siteTitle('');
}
function albumPrivacyLabel(album) { if (album.password_protected) return '密码保护'; if (album.effective_visibility && album.effective_visibility !== album.visibility) return '受上级相册保护'; return privacyName[album.visibility] || '受限'; }
function userLabel(user) { return user?.display_name || user?.username || '用户'; }
function userInitial(user) { return [...userLabel(user)][0].toUpperCase(); }
function profilePath(username, albums = false) { return '/user/' + encodeURIComponent(username) + (albums ? '/albums' : ''); }
function externalWebsite(value) {
  try { const url = new URL(value); return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password ? url.href : null; } catch { return null; }
}
async function renderUserPage(username, albums, version) {
  const { user } = await api('/api/users/' + encodeURIComponent(username), { signal: state.routeController.signal });
  if (version !== state.routeVersion) return;
  const view = $('#view'); view.replaceChildren();
  const header = el('section', 'content-width profile-header'); header.id = 'profile-header';
  const avatar = routeLink('', profilePath(user.username), 'profile-avatar'); avatar.append(avatarNode(user, 'profile-avatar-content')); avatar.setAttribute('aria-label', userLabel(user) + '的主页');
  const credentials = el('div', 'profile-credentials'); const title = el('h1'); title.append(routeLink(userLabel(user), profilePath(user.username))); credentials.append(title, el('p', 'profile-username muted', '@' + user.username));
  const website = externalWebsite(user.website);
  if (website) { const link = el('a', 'profile-website', user.website); link.href = website; link.target = '_blank'; link.rel = 'nofollow noopener noreferrer'; credentials.append(link); }
  if (user.bio) credentials.append(el('p', 'profile-bio', user.bio));
  if (Array.isArray(user.social_links) && user.social_links.length > 0) {
    const socialNav = el('nav', 'profile-social-links');
    socialNav.id = 'profile-social-links';
    socialNav.setAttribute('aria-label', t('社交链接'));
    for (const item of user.social_links) {
      const safeHref = externalWebsite(item?.url);
      if (!safeHref || !item?.label) continue;
      const pill = el('a', 'profile-social-pill', item.label);
      pill.href = safeHref;
      pill.target = '_blank';
      pill.rel = 'nofollow noopener noreferrer';
      socialNav.append(pill);
    }
    if (socialNav.childElementCount > 0) credentials.append(socialNav);
  }
  credentials.append(el('p', 'profile-joined muted', dateText(user.created_at) + ' 加入'));
  const aside = el('div', 'profile-tools'); const counts = el('nav', 'profile-counts'); counts.setAttribute('aria-label', '个人内容数量');
  for (const [value, label, path] of [[user.images, '图片', profilePath(user.username)], [user.albums, '相册', profilePath(user.username, true)]]) {
    if (value === null || value === undefined) continue;
    const link = routeLink('', path); link.append(el('strong', '', value), document.createTextNode(' ' + label)); counts.append(link);
  }
  aside.append(counts);
  if (state.features.search && !albums) {
    const search = el('form', 'profile-search'); search.setAttribute('role', 'search');
    const input = el('input'); input.type = 'search'; input.name = 'q'; input.placeholder = '搜索此用户的图片'; input.setAttribute('aria-label', '搜索此用户的图片'); input.value = state.query;
    const submit = el('button', 'button ghost small', '搜索'); submit.type = 'submit'; search.append(input, submit);
    search.addEventListener('submit', (event) => { event.preventDefault(); navigate(listingURL({ q: input.value.trim(), page: 1 }, profilePath(user.username))); }); aside.append(search);
  }
  const actions = el('div', 'profile-actions');
  if (user.owned) {
    actions.append(routeLink('编辑资料', '/settings/profile', 'button secondary small'));
    if (state.features.albums) actions.append(makeButton('创建相册', 'secondary small', () => openAlbumForm()));
  }
  if (state.features.rss_feeds && !state.site?.private && typeof user.feed_url === 'string' && /^\/user\/[A-Za-z0-9_%-]+\/feed\.xml$/.test(user.feed_url)) {
    const rssLink = el('a', 'button secondary small pg-rss-link');
    rssLink.id = 'profile-rss-link';
    rssLink.href = user.feed_url;
    rssLink.target = '_blank';
    rssLink.rel = 'noopener';
    rssLink.setAttribute('aria-label', t('RSS 订阅'));
    rssLink.title = t('RSS 订阅');
    rssLink.append(svgIcon('rss'), el('span', '', t('RSS 订阅')));
    actions.append(rssLink);
  }
  if (actions.childElementCount > 0) aside.append(actions);
  const coverUrl = safeProfileMedia(user.cover_url); if (coverUrl) { const cover = el('div', 'profile-cover'); const image = el('img'); image.src = coverUrl; image.alt = ''; cover.append(image); view.append(cover); }
  header.append(avatar, credentials, aside); view.append(header);
  if (!albums && state.features.albums && Array.isArray(user.featured_albums) && user.featured_albums.length > 0) {
    const featured = el('section', 'content-width profile-featured-section');
    featured.id = 'profile-featured-albums';
    featured.append(el('h2', 'profile-featured-heading', t('精选作品集')));
    const strip = el('div', 'profile-featured-grid');
    for (const alb of user.featured_albums) {
      const card = routeLink('', '/album/' + encodeURIComponent(alb.id), 'profile-featured-card');
      const media = el('div', 'profile-featured-media');
      if (alb.cover_url) {
        const img = el('img');
        img.src = alb.cover_url;
        img.alt = alb.title || '';
        img.loading = 'lazy';
        img.decoding = 'async';
        img.style.objectPosition = focalPosition(alb);
        if (alb.cover_sensitive_blurred) img.classList.add('sensitive-thumbnail');
        media.append(img);
      } else {
        const emptyCover = el('div', 'album-cover-empty');
        emptyCover.append(svgIcon('folder'));
        media.append(emptyCover);
      }
      const meta = el('div', 'profile-featured-meta');
      meta.append(el('strong', 'profile-featured-title', alb.title || ''), el('span', 'muted', `${alb.image_count} ${t('张图片')}`));
      card.append(media, meta);
      strip.append(card);
    }
    featured.append(strip);
    view.append(featured);
  }
  if (albums) await renderAlbumsPage(version, false, user);
  else await renderGallery(version, { append: true, profile: user });
}
function settingsFrame(mode) {
  const prefItems = [
    { id: 'media', activeWhen: ['preferences'], label: '展示与上传', path: '/settings/media', icon: 'sliders' },
    { id: 'stats', label: '摄影统计', path: '/settings/stats', icon: 'chart' },
    { id: 'storage', label: '存储与配额', path: '/settings/storage', icon: 'database' },
  ];
  if (state.features.github_login || state.features.oidc_login) prefItems.push({ id: 'connections', label: '关联账户', path: '/settings/connections', icon: 'link' });
  if (state.features.two_factor || state.features.passkeys) prefItems.push({ id: 'security', label: '安全', path: '/settings/security', icon: 'shield' });
  if (state.features.accounts) prefItems.push({ id: 'sessions', label: '设备与会话', path: '/settings/sessions', icon: 'monitor' });
  if (state.features.api_keys) prefItems.push({ id: 'api', label: 'API 密钥', path: '/settings/api', icon: 'code' });
  if (state.features.share_links) prefItems.push({ id: 'shares', label: '分享管理', path: '/settings/shares', icon: 'link' });
  prefItems.push({ id: 'modules', label: '功能模块', path: '/settings/modules', icon: 'grid' });
  const { main } = renderTwoColumnShell(uiContext(), $('#view'), {
    kind: 'account',
    mode,
    title: '设置',
    subtitle: '管理个人资料、登录安全、展示偏好与开发者密钥。',
    groups: [
      {
        label: '账户',
        items: [
          { id: 'profile', label: '个人资料', path: '/settings/profile', icon: 'user' },
          { id: 'password', label: '密码', path: '/settings/password', icon: 'lock' },
        ],
      },
      {
        label: '偏好与扩展',
        items: prefItems,
      },
    ],
    returnLink: state.user ? { label: '返回个人主页', path: profilePath(state.user.username) } : null,
    contentId: 'account-settings-content',
    navLabel: '账户设置',
  });
  main.classList.add('account-settings-content');
  return main;
}
async function renderAccountSettings(mode, version) {
  if (!state.features.accounts) { renderDisabled('账号功能已关闭'); return; }
  if (!state.user) { navigate('/login?next=' + encodeURIComponent(location.pathname), { replace: true }); return; }
  const body = settingsFrame(mode); const actor = state.user.id; siteTitle(mode === 'password' ? '修改密码' : '个人资料');
  if (mode === 'profile') {
    body.append(el('div', 'loading', '正在读取个人资料…'));
    const { profile } = await api('/api/account/profile', { signal: state.routeController.signal }); if (version !== state.routeVersion) return;
    const card = el('section', 'pg-settings-card');
    card.innerHTML = `<div class="pg-settings-card-head"><h2>公开资料与简介</h2><p class="muted">设置显示名称、个人网站与简介信息。</p></div>
      <form id="profile-form" class="account-settings-form">
        <div class="settings-identity"><span class="profile-avatar settings-avatar" aria-hidden="true"></span><div><strong id="settings-username"></strong><p class="muted" id="settings-email"></p><p class="muted form-hint">可在下方修改用户名和登录邮箱。</p></div></div>
        <div class="field"><label for="profile-display-name">显示名称</label><input id="profile-display-name" name="display_name" maxlength="80" autocomplete="name" placeholder="留空则显示用户名"><span class="muted form-hint">显示在个人主页和图片作者处。</span></div>
        <div class="field"><label for="profile-website">个人网站</label><input id="profile-website" name="website" type="url" maxlength="2048" placeholder="https://example.com" autocomplete="url"></div>
        <div class="field"><label for="profile-bio">简介</label><textarea id="profile-bio" name="bio" rows="4" maxlength="1000" placeholder="简单介绍一下自己"></textarea></div>
        <div class="field"><label for="profile-portfolio-layout">${t('作品集布局偏好')}</label><select id="profile-portfolio-layout" name="portfolio_layout"><option value="justified">${t('等高瀑布流 (Justified)')}</option><option value="grid">${t('规整网格 (Grid)')}</option><option value="editorial">${t('画册留白 (Editorial)')}</option></select><span class="muted form-hint">${t('访客访问你的个人主页时默认采用此排版风格。')}</span></div>
        <div class="field"><label>${t('社交链接（最多 5 个）')}</label><div id="profile-social-links" class="profile-social-editor"></div><div><button type="button" class="button secondary small" id="profile-social-add">${t('添加社交链接')}</button></div><span class="muted form-hint">${t('仅支持完整的 HTTP 或 HTTPS 地址。')}</span></div>
        <div class="error-box" data-error role="alert" hidden></div>
        <button class="button primary" id="profile-save" type="submit">保存修改</button>
      </form>`;
    body.replaceChildren(card);
    const form = $('#profile-form', card); $('#settings-username', form).textContent = '@' + profile.username; $('#settings-email', form).textContent = profile.email;
    $('.settings-avatar', form).replaceChildren(avatarNode(profile, 'settings-avatar-content'));
    for (const key of ['display_name', 'website', 'bio']) form.elements.namedItem(key).value = profile[key] || '';
    const layoutSelect = $('#profile-portfolio-layout', form);
    layoutSelect.value = ['justified', 'grid', 'editorial'].includes(profile.portfolio_layout) ? profile.portfolio_layout : 'justified';
    const socialEditor = $('#profile-social-links', form);
    const socialAddBtn = $('#profile-social-add', form);
    let dirtyBar = null;
    const syncSocialAddState = () => {
      if (socialAddBtn) socialAddBtn.disabled = $$('.profile-social-row', socialEditor).length >= 5;
    };
    const appendSocialRow = (entry = { label: '', url: '' }) => {
      if ($$('.profile-social-row', socialEditor).length >= 5) return;
      const row = el('div', 'profile-social-row');
      const labelInput = el('input', 'profile-social-label');
      labelInput.type = 'text';
      labelInput.maxLength = 32;
      labelInput.placeholder = t('平台名称，如 GitHub');
      labelInput.setAttribute('aria-label', t('社交链接名称'));
      labelInput.value = entry?.label || '';
      const urlInput = el('input', 'profile-social-url');
      urlInput.type = 'url';
      urlInput.maxLength = 2048;
      urlInput.placeholder = 'https://example.com';
      urlInput.setAttribute('aria-label', t('社交链接地址'));
      urlInput.value = entry?.url || '';
      const removeBtn = makeButton(t('移除'), 'ghost small', () => {
        row.remove();
        syncSocialAddState();
        dirtyBar?.refresh();
      });
      labelInput.addEventListener('input', () => dirtyBar?.refresh());
      urlInput.addEventListener('input', () => dirtyBar?.refresh());
      row.append(labelInput, urlInput, removeBtn);
      socialEditor.append(row);
      syncSocialAddState();
    };
    for (const item of (Array.isArray(profile.social_links) ? profile.social_links : []).slice(0, 5)) {
      appendSocialRow(item);
    }
    socialAddBtn.addEventListener('click', () => {
      appendSocialRow({ label: '', url: '' });
      dirtyBar?.refresh();
    });
    dirtyBar = attachDirtySaveBar(form, {
      ctx: uiContext(),
      label: '保存修改',
      cleanText: '个人资料已保存',
      existingSubmit: $('#profile-save', form),
    });
    form.addEventListener('submit', async (event) => {
      event.preventDefault(); if (!form.reportValidity() || state.user?.id !== actor) return;
      const socialLinks = [];
      for (const row of $$('.profile-social-row', socialEditor)) {
        const labelVal = String($('.profile-social-label', row)?.value || '').trim();
        const urlVal = String($('.profile-social-url', row)?.value || '').trim();
        if (!labelVal && !urlVal) continue;
        if (!labelVal || !urlVal) {
          errorArea(form, new Error(t('请同时填写社交链接的名称和地址')));
          return;
        }
        socialLinks.push({ label: labelVal, url: urlVal });
      }
      setBusy(form, true); dirtyBar?.setBusy(true); $('[data-error]', form).hidden = true;
      try {
        const payload = {
          display_name: form.elements.namedItem('display_name').value,
          website: form.elements.namedItem('website').value,
          bio: form.elements.namedItem('bio').value,
          portfolio_layout: layoutSelect.value,
          social_links: socialLinks,
        };
        const result = await api('/api/account/profile', { method: 'PATCH', body: payload });
        if (state.user?.id !== actor) return; if (result.user) state.user = result.user; updateAccount();
        if (form.isConnected) {
          $('.settings-avatar', form).replaceChildren(avatarNode(state.user, 'settings-avatar-content'));
          dirtyBar?.markClean(true);
          notify('个人资料已保存');
        }
      } catch (error) { if (form.isConnected) errorArea(form, error); }
      finally {
        if (form.isConnected) {
          setBusy(form, false);
          dirtyBar?.setBusy(false);
          dirtyBar?.refresh();
        }
      }
    });
    mountAccountIdentity({ ...uiContext(), onIdentityUpdate: result => { if (state.user?.id !== actor || !form.isConnected) return; $('#settings-username', form).textContent = '@' + (result.profile?.username || state.user.username); $('#settings-email', form).textContent = result.profile?.email || profile.email; } }, body, profile, version).catch(error => { if (version === state.routeVersion && error.name !== 'AbortError') notify(error.message, 'error'); });
    if (state.features.tags) {
      const tagsCard = el('section', 'pg-settings-card');
      tagsCard.append(el('h2', '', '个人标签'));
      const tagsBody = el('div'); tagsCard.append(tagsBody); body.append(tagsCard);
      const { mountEntityTags } = await import('./search-ui.js');
      if (version === state.routeVersion) await mountEntityTags(uiContext(), tagsBody, 'account', actor);
    }
    if (state.features.profile_media) mountProfileMedia({ ...uiContext(), onUpdate: (result) => { if (state.user?.id !== actor) return; if (result.user) state.user = result.user; updateAccount(); $('.settings-avatar', form)?.replaceChildren(avatarNode(result.profile || state.user, 'settings-avatar-content')); } }, body, profile);
    return;
  }
  const card = el('section', 'pg-settings-card');
  card.innerHTML = `<div class="pg-settings-card-head"><h2>修改密码</h2><p class="muted">修改后，其他浏览器中的登录会话会退出，当前浏览器继续保持登录。</p></div>
    <form id="password-form" class="account-settings-form">
      <div class="field"><label for="current-password">当前密码</label><input id="current-password" name="current_password" type="password" autocomplete="current-password" required maxlength="1024"></div>
      <div class="field"><label for="new-password">新密码</label><input id="new-password" name="password" type="password" autocomplete="new-password" required minlength="12" maxlength="1024"><span class="muted form-hint">至少 12 个字符。</span></div>
      <div class="field"><label for="confirm-password">重复新密码</label><input id="confirm-password" name="password_confirm" type="password" autocomplete="new-password" required minlength="12" maxlength="1024"></div>
      <label class="settings-checkbox"><input id="password-revoke-keys" name="revoke_keys" type="checkbox">同时撤销全部 API 密钥</label>
      <p class="muted form-hint">勾选后，使用旧密钥的上传工具需要重新配置。</p>
      <div class="error-box" data-error role="alert" hidden></div><div class="success-box" id="password-success" role="status" hidden></div>
      <div class="settings-save-bar"><button class="button primary" id="password-save" type="submit">修改密码</button></div>
    </form>`;
  body.replaceChildren(card);
  const form = $('#password-form', card); const confirm = $('#confirm-password', form);
  for (const input of [$('#new-password', form), confirm]) input.addEventListener('input', () => confirm.setCustomValidity(''));
  if (!state.features.api_keys) { $('.settings-checkbox', form).hidden = true; $('.settings-checkbox', form).nextElementSibling.hidden = true; }
  form.addEventListener('submit', async (event) => {
    event.preventDefault(); confirm.setCustomValidity(confirm.value === $('#new-password', form).value ? '' : '两次输入的新密码不一致');
    if (!form.reportValidity() || state.user?.id !== actor) return;
    setBusy(form, true); $('[data-error]', form).hidden = true; $('#password-success', form).hidden = true;
    try {
      const data = Object.fromEntries(new FormData(form)); delete data.password_confirm; data.revoke_keys = $('#password-revoke-keys', form).checked;
      const result = await api('/api/auth/password', { method: 'POST', body: data }); if (state.user?.id !== actor) return;
      state.csrf = result.csrf; state.user = result.user; updateAccount(); $('#key-secret')?.replaceChildren(); $('#key-list')?.replaceChildren();
      if (form.isConnected) { form.reset(); const success = $('#password-success', form); success.textContent = result.revoked_keys ? '密码已修改，其他登录会话和全部 API 密钥已失效。' : '密码已修改，其他登录会话已退出。'; success.hidden = false; notify('密码已修改'); }
    } catch (error) { if (form.isConnected) errorArea(form, error); }
    finally { if (form.isConnected) setBusy(form, false); }
  });
}

function parseZipFilename(headerValue) {
  if (typeof headerValue !== 'string' || !headerValue) return 'pagenest-export.zip';
  const utf8Match = headerValue.match(/filename\*=UTF-8''([^;]+)/i);
  if (utf8Match) {
    try {
      const decoded = decodeURIComponent(utf8Match[1].trim()).replace(/[\\/\x00-\x1f\x7f]+/g, '_');
      if (decoded) return decoded;
    } catch {}
  }
  const basicMatch = headerValue.match(/filename="([^"]+)"/i) || headerValue.match(/filename=([^;\s]+)/i);
  if (basicMatch) {
    const clean = basicMatch[1].trim().replace(/^["']|["']$/g, '').replace(/[\\/\x00-\x1f\x7f]+/g, '_');
    if (clean) return clean;
  }
  return 'pagenest-export.zip';
}

async function exportZip({ albumId = null, imageIds = null, button = null } = {}) {
  if (button?.dataset.zipBusy === 'true') return;
  const payload = {};
  if (albumId) {
    payload.album_id = albumId;
  } else {
    const ids = [...(imageIds || [])].filter((id) => typeof id === 'string' && /^[a-f0-9]{20}$/.test(id));
    if (!ids.length) {
      notify(t('请选择至少一张图片'), 'error');
      return;
    }
    payload.image_ids = ids;
  }
  const originalText = button ? button.textContent : '';
  if (button) {
    button.dataset.zipBusy = 'true';
    button.disabled = true;
    button.textContent = t('正在打包…');
  }
  try {
    const response = await fetch('/api/export/zip', {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'X-CSRF-Token': state.csrf || '',
      },
      body: JSON.stringify(payload),
    });
    if (!response.ok) {
      const data = await response.json().catch(() => null);
      if (response.status === 451 && location.pathname !== '/consent') {
        requestAccessConsent();
        return;
      }
      throw new Error(data?.error?.message || `${t('打包导出失败')}（${response.status}）`);
    }
    const blob = await response.blob();
    const filename = parseZipFilename(response.headers.get('Content-Disposition'));
    const objectUrl = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = objectUrl;
    link.download = filename;
    link.style.display = 'none';
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(objectUrl), 10000);
    notify(t('ZIP 归档已开始下载'));
  } catch (error) {
    notify(error?.message || t('打包导出失败'), 'error');
  } finally {
    if (button) {
      delete button.dataset.zipBusy;
      if (button.isConnected) {
        button.textContent = originalText;
        button.disabled = button.hasAttribute('data-requires-selection') ? !state.selected.size : false;
      }
    }
  }
}

function arrangeListingGrids({ updatePreviews = true, onlySquare = false, nextView = null } = {}) {
  const grids = [$('#listing-grid'), ...$$('.pg-timeline-grid')].filter(Boolean);
  for (const grid of grids) {
    if (nextView && !grid.classList.contains('album-grid')) grid.dataset.view = nextView;
    if (onlySquare && grid.dataset.view !== 'square' && !grid.classList.contains('album-grid')) continue;
    if (grid.classList.contains('pg-timeline-grid')) grid._arrange?.({ updatePreviews });
    else if (!grid.classList.contains('album-grid') || onlySquare) arrangeGrid(grid, { updatePreviews });
  }
}

function applyGridMode(mode) {
  const next = normalizeGridMode(mode);
  preferences.setGridMode(next);
  state.listingView = next;
  $$('[data-view-mode]').forEach((node) => {
    const active = node.dataset.viewMode === next;
    node.classList.toggle('active', active);
    node.setAttribute('aria-pressed', String(active));
  });
  const colSelect = $('#gallery-columns');
  if (colSelect) colSelect.hidden = next === 'justified';
  arrangeListingGrids({ updatePreviews: true, nextView: next });
}
function listingBar(title, { mine = false, album = null, albums = false, search = false, profile = null } = {}) {
  const showcaseAlbum = Boolean(album && !album.owned);
  const bar = el('div', showcaseAlbum ? 'top-sub-bar is-album-showcase' : 'top-sub-bar');
  const header = el('div', 'content-width listing-header');
  const heading = el(album ? 'h2' : 'h1', showcaseAlbum ? 'listing-title album-showcase-count' : 'listing-title', title);
  heading.title = title; header.append(heading);
  const tabs = el('nav', 'listing-tabs'); tabs.setAttribute('aria-label', '内容分类');
  const pictures = routeLink(t('图片'), profile ? profilePath(profile.username) : mine ? '/mine' : '/explore/recent', !albums ? 'active' : '');
  const collections = routeLink(t('相册'), profile ? profilePath(profile.username, true) : mine ? '/albums' : '/explore/albums', albums ? 'active' : '');
  if (!album && !search) { tabs.append(pictures); if (state.features.albums) tabs.append(collections); }
  else if (!showcaseAlbum) tabs.append(el('span', 'active', search ? '搜索结果' : '图片'));
  if (!showcaseAlbum) header.append(tabs);
  const tools = el('div', 'listing-tools'); const sort = el('select', 'sort-select'); sort.id = 'gallery-sort'; sort.setAttribute('aria-label', '排序');
  const sortItems = album
    ? [['recent', '最新'], ['captured', '拍摄时间'], ['oldest', '最早'], ['title', '名称'], ['largest', '大小'], ['manual', '手动排序']]
    : [['recent', '最新'], ['captured', '拍摄时间'], ['oldest', '最早'], ['name', '名称'], ['largest', '大小']];
  for (const [value, label] of sortItems) { const option = el('option', '', t(label)); option.value = value; sort.append(option); }
  sort.value = sortItems.some(([v]) => v === state.sort) ? state.sort : 'recent';
  sort.addEventListener('change', () => navigate(listingURL({ sort: sort.value, page: 1 })));
  if (!albums) tools.append(sort);
  const views = el('div', 'view-switch');
  state.listingView = preferences.getGridMode();
  for (const [value, label] of [['justified', '自然'], ['square', '方形']]) {
    const active = state.listingView === value;
    const button = makeButton(t(label), `ghost small${active ? ' active' : ''}`, () => applyGridMode(value));
    button.dataset.viewMode = value; button.setAttribute('aria-label', t(label + '布局')); button.setAttribute('aria-pressed', String(active)); views.append(button);
  }
  if (!albums) { tools.append(views); mountListingPreferences(tools); } header.append(tools); bar.append(header); return { bar, tools, title: heading };
}
function columnCount() {
  const mobile = innerWidth < 768;
  const chosen = preferences.getColumns(mobile);
  if (/^[1-8]$/.test(chosen) && (!mobile || Number(chosen) <= 3)) return Number(chosen);
  const width = innerWidth;
  return width >= 1440 ? 6 : width >= 1024 ? 5 : width >= 768 ? 4 : width >= 481 ? 3 : 1;
}
function arrangeGrid(grid, options = {}) {
  justifiedGrid.layout(grid, options);
}
function fillGrid(grid, items, factory = imageCard) {
  grid.galleryCards = items.map((item, index) => factory(item, index)); grid.galleryColumnCount = null; grid.galleryPlaced = 0;
  arrangeGrid(grid, { updatePreviews: true });
}
function gallerySkeleton(grid) {
  grid.setAttribute('aria-busy', 'true');
  const isJustified = !grid.classList.contains('album-grid') && grid.dataset.view === 'justified';
  const count = isJustified ? 16 : 12;
  const height = targetRowHeightForViewport(innerWidth);
  const ratios = [1.35, 0.78, 1.5, 1.0, 0.72, 1.33, 1.75, 0.85];
  const nodes = [];
  for (let i = 0; i < count; i++) {
    const card = el('div', 'image-card image-skeleton');
    card.setAttribute('aria-hidden', 'true');
    if (isJustified) {
      const ratio = ratios[i % ratios.length];
      const w = Math.round(ratio * height);
      card.style.flex = `${ratio} 1 ${w}px`;
      card.style.width = `${w}px`;
      card.style.height = `${height}px`;
    } else {
      card.style.aspectRatio = '1';
    }
    nodes.push(card);
  }
  if (!isJustified) grid.style.setProperty('--columns', String(columnCount()));
  else grid.style.removeProperty('--columns');
  grid.replaceChildren(...nodes);
}
function safeHexColor(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return /^#[0-9a-f]{6}$/i.test(trimmed) ? trimmed.toLowerCase() : null;
}
function applyPlaceholderBackground(card, image) {
  if (!card || !image) return;
  const dominant = safeHexColor(image.dominant_color);
  const palette = Array.isArray(image.palette)
    ? image.palette.map(safeHexColor).filter(Boolean)
    : [];
  const primary = dominant || palette[0] || null;
  if (!primary) return;
  if (palette.length >= 2) {
    card.dataset.lqip = 'palette';
    card.style.backgroundColor = palette[0];
    card.style.backgroundImage = `linear-gradient(135deg, ${palette[0]}, ${palette[1]})`;
  } else {
    card.dataset.lqip = 'solid';
    card.style.backgroundColor = primary;
  }
}
function isAnimatedPosterCandidate(image) {
  if (!image || typeof image.url !== 'string') return false;
  const poster = image.medium_url || image.thumb_url;
  if (typeof poster !== 'string' || !poster || poster === image.url) return false;
  return image.mime === 'image/gif' || image.is_animated === true;
}
function safeSameOriginMediaUrl(value) {
  if (typeof value !== 'string' || !value) return null;
  try {
    const parsed = new URL(value, location.origin);
    return parsed.origin === location.origin && ['http:', 'https:'].includes(parsed.protocol) ? parsed.href : null;
  } catch {
    return null;
  }
}
function prefersReducedMotion() {
  return Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
}
function updateCardPreview(card, width = card.getBoundingClientRect().width) {
  const photo = $('img', card); const cover = card.galleryCover;
  const image = card.galleryImage || (cover ? { mime: cover.cover_mime, width: cover.cover_width, height: cover.cover_height, is_panorama: cover.cover_is_panorama,
    medium_url: cover.cover_url?.replace(/\/thumb(?=\?|$)/, '/medium'), thumb_url: cover.cover_url } : null);
  if (!image || !photo || width <= 0 || !card.isConnected) return;
  const physicalWidth = Math.ceil(width * (devicePixelRatio || 1));
  const square = (card.closest('.image-grid')?.dataset.view || state.listingView) === 'square';
  const originalRatio = Number(image.width) > 0 && Number(image.height) > 0 ? Number(image.width) / Number(image.height) : 1;
  const cropAspect = cover ? 4 / 3 : square ? 1 : null;
  const pixels = Math.ceil(physicalWidth * (cropAspect ? Math.max(1, originalRatio / cropAspect) : 1));
  const smallSquare = !cover && square && physicalWidth <= 160;
  let source = isVideoMedia(image) || smallSquare ? image.thumb_url || image.medium_url : image.medium_url || image.thumb_url || image.url;
  if (!smallSquare && !image.is_panorama && ['image/jpeg', 'image/png', 'image/webp'].includes(image.mime) && source === image.medium_url && pixels <= 1024 && !(Number(image.width) > 0 && Number(image.width) <= pixels)) {
    const rung = [320, 480, 768, 1024].find(size => size >= pixels);
    try { const url = new URL(source, location.origin); if (/\/media\/[a-f0-9]{20}\/medium$/.test(url.pathname)) { url.searchParams.set('preview_width', String(rung)); source = url.href; } } catch {}
  }
  if (card.classList.contains('animated-card')) {
    photo.dataset.posterSrc = source;
    if (card.classList.contains('is-anim-playing')) return;
  }
  if (photo.getAttribute('src') !== source) photo.src = source;
}
function mountPreviewRecovery(photo, container) {
  const message = el('div', 'preview-error'); message.hidden = true;
  const label = el('span', '', '预览未能加载'); let returnFocus = false;
  const retryLabel = container.classList.contains('album-cover-frame') ? '重试' : '重新加载';
  const retry = makeButton(retryLabel, 'secondary small', event => {
    event.preventDefault(); event.stopPropagation(); const src = photo.getAttribute('src'); if (!src) return;
    returnFocus = document.activeElement === retry; retry.disabled = true; retry.textContent = '正在重试…'; container.setAttribute('aria-busy', 'true');
    photo.removeAttribute('src'); requestAnimationFrame(() => { if (photo.isConnected) photo.src = src; });
  });
  retry.setAttribute('aria-label', '重新加载图片预览'); const actions = el('div', 'preview-error-actions'); actions.append(retry);
  const originalLink = container.querySelector('.image-card-link');
  if (originalLink) actions.append(routeLink(canonicalPath(new URL(originalLink.href).pathname, state.site).startsWith('/album/') ? '打开相册' : '打开图片', originalLink.getAttribute('href'), 'button secondary small'));
  message.append(svgIcon('image'), label, actions); container.append(message);
  photo.addEventListener('load', () => {
    container.classList.add('image-ready');
    container.classList.remove('image-failed');
    container.removeAttribute('aria-busy');
    if (container.dataset.lqip && !container.dataset.lqipState) {
      setTimeout(() => {
        if (container.isConnected && container.classList.contains('image-ready') && !container.classList.contains('image-failed')) {
          container.dataset.lqipState = 'done';
        }
      }, 260);
    }
    message.hidden = true;
    retry.disabled = false;
    retry.textContent = retryLabel;
    if (returnFocus) {
      (originalLink || container.closest('.viewer-page')?.querySelector('.viewer-fit') || container.querySelector('button:not(:disabled)'))?.focus({ preventScroll: true });
      returnFocus = false;
    }
  });
  photo.addEventListener('error', () => { if (!photo.getAttribute('src')) return; container.classList.add('image-failed'); container.removeAttribute('aria-busy'); message.hidden = false; retry.disabled = false; retry.textContent = retryLabel; if (returnFocus) { retry.focus({ preventScroll: true }); returnFocus = false; } });
}
const copyFeedbackTimers = new WeakMap();
let lastCopyAnnouncement = '';

function mountCardCopy(card, image) {
  if (!card || !image || typeof image.url !== 'string') return;
  const wrap = el('div', 'card-copy');
  const stopBubble = (event) => { event.stopPropagation(); };
  const button = el('button', 'card-copy-btn');
  button.type = 'button';
  const iconSlot = el('span', 'card-copy-icon');
  iconSlot.setAttribute('aria-hidden', 'true');
  const label = el('span', 'card-copy-label');
  label.dataset.copyLabel = '';
  const live = el('span', 'card-copy-live sr-only');
  live.setAttribute('role', 'status');
  button.append(iconSlot, label);
  wrap.append(button, live);
  if (image.owned && state.user && state.features.accounts !== false) {
    const favBtn = el('button', `card-fav-btn${image.is_favorite ? ' is-favorite' : ''}`);
    favBtn.type = 'button';
    favBtn.append(svgIcon('star'));
    const syncFavBtn = (val) => {
      favBtn.classList.toggle('is-favorite', Boolean(val));
      favBtn.setAttribute('aria-pressed', String(Boolean(val)));
      const tip = t(val ? '取消收藏' : '收藏');
      favBtn.setAttribute('aria-label', tip);
      favBtn.title = tip;
    };
    syncFavBtn(image.is_favorite);
    favBtn.addEventListener('pointerdown', stopBubble);
    favBtn.addEventListener('mousedown', stopBubble);
    favBtn.addEventListener('click', async (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (favBtn.disabled) return;
      favBtn.disabled = true;
      const cur = Boolean(card.galleryImage?.is_favorite);
      try {
        const res = await api(`/api/images/${encodeURIComponent(image.id)}/favorite`, { method: 'POST', body: { favorite: !cur } });
        const nextFav = Boolean(res?.favorite);
        if (card.galleryImage) card.galleryImage = { ...card.galleryImage, is_favorite: nextFav };
        syncFavBtn(nextFav);
        invalidateViewCache();
        notify(t(nextFav ? '已加入收藏' : '已取消收藏'));
      } catch (error) {
        notify(error?.message || t('操作失败，请稍后重试。'), 'error');
      } finally {
        if (favBtn.isConnected) favBtn.disabled = false;
      }
    });
    wrap.prepend(favBtn);
  }

  const titleText = image.title || image.filename || t('图片');
  const syncLabel = () => {
    if (button.dataset.copied || button.dataset.failed) return;
    const meta = copyFormatMeta(preferences.getCopyFormat());
    iconSlot.replaceChildren(svgIcon('copy'));
    label.textContent = meta.short;
    button.setAttribute('aria-label', `${t('复制')} ${meta.short}：${titleText}`);
    button.title = `${t('一键复制')} ${meta.label} (${meta.short})`;
  };
  card._syncCopyLabel = syncLabel;
  syncLabel();

  button.addEventListener('pointerdown', stopBubble);
  button.addEventListener('mousedown', stopBubble);
  button.addEventListener('click', async (event) => {
    event.preventDefault();
    event.stopPropagation();
    const format = preferences.getCopyFormat();
    const snippet = formatMediaCode(image, format, safeShareTitle);
    if (!snippet) return;
    const ok = await copyText(snippet, { button, manageButtonFeedback: false, showToast: true });
    clearTimeout(copyFeedbackTimers.get(button));
    delete button.dataset.copied;
    delete button.dataset.failed;
    button.classList.remove('copy-complete', 'copy-failed');
    let announcement = ok ? t('已复制') : t('复制失败');
    if (announcement === lastCopyAnnouncement) announcement += '\u00A0';
    lastCopyAnnouncement = announcement;
    live.textContent = '';

    if (ok) {
      iconSlot.replaceChildren(svgIcon('check'));
      label.textContent = t('已复制');
      button.dataset.copied = 'true';
      button.classList.add('copy-complete');
      requestAnimationFrame(() => { if (live.isConnected) live.textContent = announcement; });
      copyFeedbackTimers.set(button, setTimeout(() => {
        delete button.dataset.copied;
        button.classList.remove('copy-complete');
        if (live.isConnected) live.textContent = '';
        if (button.isConnected) syncLabel();
      }, 1600));
    } else {
      label.textContent = t('失败');
      button.dataset.failed = 'true';
      button.classList.add('copy-failed');
      requestAnimationFrame(() => { if (live.isConnected) live.textContent = announcement; });
      copyFeedbackTimers.set(button, setTimeout(() => {
        delete button.dataset.failed;
        button.classList.remove('copy-failed');
        if (live.isConnected) live.textContent = '';
        if (button.isConnected) syncLabel();
      }, 2000));
    }
  });

  card.append(wrap);
}

function mountAnimatedPosterToggle(card, photo, image) {
  if (!isAnimatedPosterCandidate(image)) return;
  const animatedUrl = safeSameOriginMediaUrl(image.url);
  const fallbackPoster = safeSameOriginMediaUrl(image.medium_url || image.thumb_url);
  if (!animatedUrl || !fallbackPoster || animatedUrl === fallbackPoster) return;

  card.classList.add('animated-card');
  card.dataset.animated = '1';
  const badgeText = image.mime === 'image/gif' ? 'GIF' : t('动图');
  const badge = el('button', 'media-type-badge animated-badge', badgeText);
  badge.type = 'button';
  badge.setAttribute('aria-pressed', 'false');
  let pinned = false;
  const syncBadgeLabel = (playing) => {
    const label = t(pinned ? '暂停动图预览' : '播放动图预览');
    badge.setAttribute('aria-label', `${badgeText} · ${label}`);
    badge.title = label;
    badge.setAttribute('aria-pressed', String(pinned));
    badge.classList.toggle('is-playing', playing);
  };
  syncBadgeLabel(false);

  const playAnimated = () => {
    if (card.classList.contains('sensitive-covered')) return;
    if (!photo.dataset.posterSrc) {
      photo.dataset.posterSrc = photo.getAttribute('src') || fallbackPoster;
    }
    card.classList.add('is-anim-playing');
    syncBadgeLabel(true);
    if (photo.getAttribute('src') !== animatedUrl) photo.src = animatedUrl;
  };
  const stopAnimated = () => {
    pinned = false;
    card.classList.remove('is-anim-playing');
    syncBadgeLabel(false);
    const poster = photo.dataset.posterSrc || fallbackPoster;
    if (poster && photo.getAttribute('src') !== poster) photo.src = poster;
  };

  card.addEventListener('pointerenter', (event) => {
    if (event.pointerType === 'touch' || prefersReducedMotion()) return;
    playAnimated();
  });
  card.addEventListener('pointerleave', () => {
    if (!pinned) stopAnimated();
  });
  const stopBubble = (event) => { event.stopPropagation(); };
  badge.addEventListener('pointerdown', stopBubble);
  badge.addEventListener('mousedown', stopBubble);
  badge.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    if (pinned) {
      stopAnimated();
    } else {
      pinned = true;
      playAnimated();
    }
  });
  card.append(badge);
}

function imageCard(image, index = 99, { selectable = true } = {}) {
  const card = el('article', 'image-card'); card.dataset.id = image.id; card.galleryImage = image;
  applyPlaceholderBackground(card, image);
  const link = routeLink('', imageViewerPath(image), 'image-card-link'); const photo = el('img');
  photo.alt = image.title || image.filename; photo.loading = index < Math.max(columnCount(), 6) ? 'eager' : 'lazy'; photo.decoding = 'async'; photo.width = image.width; photo.height = image.height;
  if (index < 2) photo.fetchPriority = 'high';
  const overlay = el('div', 'image-overlay'); overlay.append(el('strong', 'image-card-title', image.title || image.filename));
  const meta = el('span', 'image-card-meta', `${image.width} × ${image.height} · ${bytes(image.size)}`); const privacy = effectivePrivacy(image);
  if (privacy !== 'public') meta.append(document.createTextNode(' · ' + privacyName[privacy])); if (image.moderation_status && image.moderation_status !== 'approved') meta.append(document.createTextNode(image.moderation_status === 'pending' ? ' · 待审核' : ' · 未通过审核')); overlay.append(meta); link.append(photo, overlay); if (isVideoMedia(image)) { card.classList.add('video-card'); const badge = el('span', 'media-type-badge', '视频'); badge.prepend(svgIcon('play')); link.append(badge); } card.append(link);
  mountAnimatedPosterToggle(card, photo, image);
  if (image.owned && selectable) {
    const label = el('label', 'card-select'); const input = el('input'); input.type = 'checkbox'; input.value = image.id; input.dataset.imageId = image.id;
    input.checked = state.selected.has(image.id); input.setAttribute('aria-label', `选择 ${image.title || image.filename}`);
    input.addEventListener('change', () => { if (input.checked) { state.selectionMode = true; state.selected.add(image.id); } else { state.selected.delete(image.id); } renderBulkToolbar(); }); label.append(input); card.append(label);
  }
  mountCardCopy(card, image);
  if (image.owned) {
    const rating = Math.max(0, Math.min(5, Math.trunc(Number(image.rating || 0))));
    const flag = ['pick', 'reject'].includes(image.cull_flag) ? image.cull_flag : 'none';
    if (rating > 0 || flag !== 'none') {
      const cullBadges = el('div', 'card-cull-badges');
      if (flag === 'pick') cullBadges.append(el('span', 'card-cull-badge is-pick', t('精选')));
      else if (flag === 'reject') cullBadges.append(el('span', 'card-cull-badge is-reject', t('淘汰')));
      if (rating > 0) cullBadges.append(el('span', 'card-cull-badge is-rating tabular-nums', `${rating}★`));
      card.append(cullBadges);
    }
  }
  mountPreviewRecovery(photo, card); coverSensitive(card, image, 'sensitive-reveal-card');
  card.classList.toggle('selected', state.selected.has(image.id)); return card;
}
async function renderGallery(version, { mine = false, album = null, search = false, append = false, profile = null, taxonomy = null } = {}) {
  const view = $('#view'); if (!append) view.replaceChildren();
  const isFavorites = Boolean(state.favorite && (mine || profile?.owned));
  if (album && !state.sortExplicit && album.default_sort) {
    state.sort = ['recent', 'oldest', 'captured', 'name', 'title', 'largest', 'manual'].includes(album.default_sort) ? album.default_sort : 'recent';
  }
  const title = album ? album.title : taxonomy ? taxonomy.name : isFavorites ? t('我的收藏') : profile ? '图片' : mine ? state.user.username : search ? '搜索' : '最新'; siteTitle(isFavorites ? t('我的收藏') : profile ? userLabel(profile) : title);
  if (album) {
    const showcaseAlbum = !album.owned;
    const heading = el('section', 'album-page-header');
    const heroInner = el('div', 'album-hero-inner' + (album.cover_url ? ' has-cover' : ''));
    const heroCopy = el('div', 'album-hero-copy');
    const breadcrumbParents = Array.isArray(album.breadcrumbs)
      ? album.breadcrumbs.filter((crumb) => crumb && crumb.id !== album.id)
      : [];
    if (breadcrumbParents.length) {
      const breadcrumbs = el('nav', 'album-breadcrumbs');
      breadcrumbs.setAttribute('aria-label', '相册路径');
      const list = el('ol', 'album-breadcrumb-list');
      for (const parent of breadcrumbParents) {
        const item = el('li');
        item.append(routeLink(parent.title, '/album/' + parent.id));
        list.append(item);
      }
      const current = el('li');
      current.append(el('span', 'album-breadcrumb-current', album.title));
      current.setAttribute('aria-current', 'page');
      list.append(current);
      breadcrumbs.append(list);
      heroCopy.append(breadcrumbs);
    }
    const actions = el('div', 'album-actions');
    const owner = el('div', 'album-owner');
    if (album.owned) {
      owner.append(avatarNode(state.user, 'account-avatar'), el('span', '', userLabel(state.user)));
      actions.append(makeButton(t('编辑'), 'secondary small', () => openAlbumForm(album)), makeButton('创建子相册', 'secondary small', () => openAlbumForm(null, { parentId: album.id })));
      if (canUpload()) actions.append(makeButton(t('上传'), 'primary small', () => openUpload()));
    } else {
      const eyebrow = el('span', 'album-showcase-eyebrow');
      eyebrow.append(svgIcon('image'), el('span', '', album.visibility === 'unlisted' || album.effective_visibility === 'unlisted' ? '分享相册' : '公开相册'));
      owner.append(eyebrow);
    }
    actions.append(makeButton(t('分享'), 'secondary small', () => copyText(location.href)));
    if (state.features.zip_export && Number(album.image_count) > 0) {
      const zipBtn = makeButton(t('打包下载 ZIP'), 'secondary small', () => exportZip({ albumId: album.id, button: zipBtn }));
      zipBtn.id = 'album-zip-export';
      actions.append(zipBtn);
    }
    if (album.owned && state.features.share_links && state.features.accounts) {
      const shareLinksBtn = makeButton(t('管理分享链接'), 'secondary small', async () => {
        try {
          const { openShareManagerDialog } = await import('./ui/shares-ui.js');
          await openShareManagerDialog(uiContext(), {
            targetType: 'album',
            targetId: album.id,
            title: album.title,
            visibility: album.visibility,
            passwordProtected: Boolean(album.password_protected),
          });
        } catch (error) {
          notify(error.message, 'error');
        }
      });
      shareLinksBtn.id = 'album-share-links';
      actions.append(shareLinksBtn);
      if (state.features.client_proofing) {
        api(`/api/shares?target_type=album&target_id=${encodeURIComponent(album.id)}`, { signal: state.routeController?.signal })
          .then((res) => {
            if (version !== state.routeVersion || !actions.isConnected) return;
            const list = Array.isArray(res?.items) ? res.items : [];
            const proofingShare = list.find((s) => s.allow_proofing && Number(s.proofing_picked_images || 0) > 0)
              || list.find((s) => Number(s.proofing_picks_count || 0) > 0);
            if (!proofingShare) return;
            const count = Number(proofingShare.proofing_picked_images || proofingShare.proofing_picks_count || 0);
            const proofBtn = makeButton(`${t('选片')} (${count})`, 'secondary small pg-album-proofing-badge', async () => {
              try {
                const { openProofingReviewDialog } = await import('./ui/shares-ui.js');
                await openProofingReviewDialog(uiContext(), proofingShare);
              } catch (error) {
                notify(error.message, 'error');
              }
            });
            proofBtn.id = 'album-proofing-badge';
            actions.insertBefore(proofBtn, shareLinksBtn.nextSibling);
          })
          .catch(() => {});
      }
    }
    if (album.owned && state.features.drop_links && state.features.uploads && state.features.accounts) {
      const createDropBtn = makeButton(t('发起收集链接'), 'secondary small', async () => {
        try {
          const { openDropCreateDialog } = await import('./ui/drops-ui.js');
          await openDropCreateDialog(uiContext(), { albumId: album.id, albumTitle: album.title });
        } catch (error) {
          notify(error.message, 'error');
        }
      });
      createDropBtn.id = 'album-create-drop';
      actions.append(createDropBtn);
    }
    if (Number(album.image_count) > 0) {
      const slideBtn = makeButton(t('幻灯片放映'), 'secondary small', async () => {
        try {
          const { openSlideshow } = await import('./ui/slideshow.js');
          openSlideshow(uiContext(), { items: state.galleryItems, startIndex: 0, title: album.title || t('幻灯片放映') });
        } catch (error) {
          notify(error.message, 'error');
        }
      });
      slideBtn.id = 'album-slideshow-btn';
      actions.append(slideBtn);
    }
    const first = el('div', 'album-owner-row'); first.append(owner, actions);
    const details = el('div', 'album-details');
    const statPill = el('span', 'album-stat-pill');
    statPill.append(svgIcon('image'), el('span', '', `${album.image_count} 张图片`));
    const sep1 = el('span', 'album-meta-sep', '·'); sep1.setAttribute('aria-hidden', 'true');
    const sep2 = el('span', 'album-meta-sep', '·'); sep2.setAttribute('aria-hidden', 'true');
    details.append(statPill, sep1, el('span', 'album-meta-privacy', albumPrivacyLabel(album)), sep2, el('span', '', dateText(album.created_at)));
    if (album.password_protected) {
      const sep3 = el('span', 'album-meta-sep', '·'); sep3.setAttribute('aria-hidden', 'true');
      details.append(sep3, el('span', 'album-meta-lock', '受密码保护'));
    }
    heroCopy.append(first, el('h1', '', album.title), details);
    if (album.description) heroCopy.append(el('p', 'album-description', album.description));
    if (album.children?.length) {
      const children = el('nav', 'album-children'); children.setAttribute('aria-label', '子相册');
      children.append(el('strong', '', '子相册'));
      for (const child of album.children) {
        const childLink = routeLink('', '/album/' + child.id, 'button secondary small');
        childLink.append(svgIcon('folder'), document.createTextNode(child.title));
        children.append(childLink);
      }
      heroCopy.append(children);
    }
    if (state.features.tags) {
      const tags = el('div', 'entity-tags-slot');
      const mountTags = () => import('./search-ui.js').then(({ mountEntityTags }) => { if (version === state.routeVersion && tags.isConnected) return mountEntityTags(uiContext(), tags, 'album', album.id); }).catch(() => {});
      if (album.owned) {
        const editor = el('details', 'album-tag-editor'); editor.append(el('summary', '', '编辑相册标签'), tags); heroCopy.append(editor);
        let mounted = false; editor.addEventListener('toggle', () => { if (editor.open && !mounted) { mounted = true; mountTags(); } });
      } else if (!showcaseAlbum) {
        heroCopy.append(tags); mountTags();
      } else {
        heroCopy.append(tags); mountTags();
      }
    }
    heroInner.append(heroCopy);
    if (album.cover_url) {
      const heroMedia = el('div', 'album-hero-media');
      const coverFrame = el('div', 'album-cover-frame album-hero-cover');
      const coverImg = el('img');
      coverImg.src = album.cover_url;
      coverImg.alt = album.title || '相册封面';
      coverImg.decoding = 'async';
      coverImg.style.objectPosition = focalPosition(album);
      if (album.cover_width && album.cover_height) { coverImg.width = album.cover_width; coverImg.height = album.cover_height; }
      if (album.cover_sensitive_blurred) coverImg.classList.add('sensitive-thumbnail');
      coverFrame.append(coverImg);
      mountPreviewRecovery(coverImg, coverFrame);
      heroMedia.append(coverFrame);
      heroInner.append(heroMedia);
    }
    heading.append(heroInner);
    view.append(heading);
  }
  const listing = listingBar(title, { mine, album, search: search || Boolean(taxonomy), profile });
  if (state.features.rss_feeds && !state.site?.private && !mine && !album && !profile && !taxonomy && !search && !isFavorites) {
    const rssLink = el('a', 'button ghost small pg-rss-link');
    rssLink.id = 'explore-rss-link';
    rssLink.href = '/feed.xml';
    rssLink.target = '_blank';
    rssLink.rel = 'noopener';
    rssLink.setAttribute('aria-label', t('RSS 订阅'));
    rssLink.title = t('RSS 订阅');
    rssLink.append(svgIcon('rss'), el('span', '', t('RSS 订阅')));
    listing.tools.append(rssLink);
  }
  view.append(listing.bar);
  const isOwnerProfile = Boolean(profile && state.user && (profile.owned || profile.id === state.user.id || profile.username === state.user.username));
  const canCullFilter = Boolean(mine || album?.owned || isOwnerProfile);
  let cullBar = null;
  if (canCullFilter) {
    cullBar = el('div', 'content-width pg-cull-filter-bar');
    cullBar.id = 'cull-filter-bar';
    cullBar.setAttribute('role', 'group');
    cullBar.setAttribute('aria-label', t('快速选片筛选'));
    const filterItems = [
      ['all', t('全部'), { cull_flag: null, rating_min: null, page: 1 }, !state.cullFlag && !state.ratingMin],
      ['pick', t('精选 Pick'), { cull_flag: 'pick', rating_min: null, page: 1 }, state.cullFlag === 'pick' && !state.ratingMin],
      ['rating3', t('3★+'), { cull_flag: null, rating_min: '3', page: 1 }, state.ratingMin === '3' && !state.cullFlag],
      ['reject', t('已淘汰 Reject'), { cull_flag: 'reject', rating_min: null, page: 1 }, state.cullFlag === 'reject' && !state.ratingMin],
    ];
    for (const [key, label, changes, active] of filterItems) {
      const btn = makeButton(label, `ghost small pg-cull-chip${active ? ' is-active active' : ''}`, () => navigate(listingURL(changes)));
      btn.dataset.cullFilter = key;
      btn.setAttribute('aria-pressed', String(active));
      cullBar.append(btn);
    }
    view.append(cullBar);
  }
  const content = el('div', 'content-width listing-content'); const grid = el('div', 'image-grid'); grid.id = 'listing-grid';
  grid.dataset.view = profile ? profileLayoutToView(profile.portfolio_layout) : state.listingView;
  const bulk = el('div', 'bulk-toolbar'); bulk.id = 'bulk-toolbar'; bulk.hidden = true;
  const reorderBar = el('div', 'album-reorder-bar'); reorderBar.id = 'album-reorder-bar'; reorderBar.hidden = true;
  content.append(bulk, reorderBar, grid); view.append(content);
  const params = new URLSearchParams({ page: String(state.page), sort: state.sort });
  if (isFavorites) { params.set('scope', 'mine'); params.set('favorite', '1'); }
  else if (profile) params.set('user', profile.username);
  else if (mine) params.set('scope', 'mine');
  if (album) params.set('album', album.id);
  if (canCullFilter) {
    if (state.ratingMin) params.set('rating_min', state.ratingMin);
    if (state.cullFlag) params.set('cull_flag', state.cullFlag);
  }
  if (state.query) params.set('q', state.query);
  if (taxonomy) params.set(taxonomy.kind, taxonomy.id);
  gallerySkeleton(grid);
  const snapshotKey = location.pathname + location.search; const snapshot = listingSnapshot(snapshotKey);
  const result = snapshot?.result || await api(`/api/images?${params}`, { signal: state.routeController.signal }); if (version !== state.routeVersion) return;
  if (!snapshot) rememberListing(snapshotKey, result);
  setGalleryContext(params, result); grid.replaceChildren(); grid.removeAttribute('aria-busy');
  listing.title.textContent = album && !album.owned ? `共 ${result.total} 张图片` : `${title} (${result.total})`;
  listing.title.title = `${title} (${result.total})`;
  const hasCullFilter = canCullFilter && Boolean(state.ratingMin || state.cullFlag);
  if (canCullFilter && ((state.cullFlag === 'reject' && result.items.length > 0) || result.items.some((item) => item.cull_flag === 'reject'))) {
    const trashRejectedBtn = makeButton(t('将已淘汰移入回收站'), 'danger small pg-cull-trash-btn', async () => {
      trashRejectedBtn.disabled = true;
      try {
        const qParams = new URLSearchParams({ page: '1', cull_flag: 'reject' });
        if (album) qParams.set('album', album.id);
        else qParams.set('scope', 'mine');
        const rejectedRes = await api(`/api/images?${qParams}`);
        const rejIds = (rejectedRes.items || []).filter((it) => it.owned && it.cull_flag === 'reject').map((it) => it.id).slice(0, 100);
        if (!rejIds.length) {
          notify(t('当前没有已淘汰的图片'));
          return;
        }
        openBulkDialog('delete', { ids: rejIds });
      } catch (error) {
        notify(error?.message || t('无法读取已淘汰图片'), 'error');
      } finally {
        if (trashRejectedBtn.isConnected) trashRejectedBtn.disabled = false;
      }
    });
    trashRejectedBtn.id = 'cull-trash-rejected-btn';
    cullBar?.append(trashRejectedBtn);
  }
  if (!result.items.length) { $('#album-zip-export')?.remove(); $('#album-slideshow-btn')?.remove(); const empty = emptyState(isFavorites ? t('还没有收藏的图片') : hasCullFilter ? t('没有符合当前选片条件的图片') : state.query ? '没有找到匹配的图片' : '这里还没有图片', isFavorites ? t('在灯箱或图片卡片上点击星标即可加入收藏。') : hasCullFilter ? t('可以清除筛选条件，继续浏览全部图片。') : state.query ? '可以清空关键词，继续浏览当前图库。' : '新的照片会显示在这里。'); if (hasCullFilter) empty.append(makeButton(t('清除选片筛选'), 'primary', () => navigate(listingURL({ cull_flag: null, rating_min: null, page: 1 })))); else if (state.query) empty.append(makeButton('清空关键词', 'primary', () => navigate(listingURL({ q: null, page: 1 })))); else if (canUpload() && !isFavorites && (!album || album.owned) && (!profile || profile.owned)) { empty.append(makeButton('上传图片', 'primary', () => openUpload())); bindFileDrop(empty); } else empty.append(routeLink('浏览最新图片', '/explore/recent', 'button secondary')); content.replaceChildren(empty); return; }
  fillGrid(grid, result.items);
  if (isFavorites && result.items.length > 0) {
    const favSlideBtn = makeButton(t('幻灯片放映'), 'ghost small', async () => {
      try {
        const { openSlideshow } = await import('./ui/slideshow.js');
        openSlideshow(uiContext(), { items: state.galleryItems, startIndex: 0, title: t('我的收藏') });
      } catch (error) {
        notify(error.message, 'error');
      }
    });
    favSlideBtn.id = 'favorites-slideshow-btn';
    listing.tools.append(favSlideBtn);
  }
  if (album && album.owned && result.items.length > 1) {
    mountAlbumReorder(grid, reorderBar, album, listing.tools, version);
  }
  if (result.items.some((item) => item.owned)) {
    const choose = makeButton(t(state.selectionMode ? '完成选择' : '选择'), 'ghost small selection-toggle', () => { state.selectionMode = !state.selectionMode; state.selected.clear(); renderBulkToolbar(); }); choose.id = 'selection-toggle'; listing.tools.append(choose); renderBulkToolbar();
  }
  mountGalleryPager(content, grid, result, params, version, snapshot?.loadedPage || result.page, snapshotKey);
}

function mountAlbumReorder(grid, bar, album, tools, version) {
  let active = false;
  let draggingCard = null;
  let originalOrder = [];

  const toggleBtn = makeButton(t('调整排序'), 'secondary small album-reorder-toggle', () => {
    if (!active) enter();
    else exit(true);
  });
  toggleBtn.id = 'album-reorder-toggle';
  const albumActions = $('.album-actions');
  (albumActions || tools).append(toggleBtn);

  const hint = el('span', 'muted album-reorder-hint', t('拖拽图片或使用前移/后移按钮调整顺序，保存后设为手动排序。'));
  const saveBtn = makeButton(t('保存排序'), 'primary small', () => save());
  saveBtn.id = 'album-reorder-save';
  const cancelBtn = makeButton(t('取消'), 'ghost small', () => exit(true));
  cancelBtn.id = 'album-reorder-cancel';
  const actionsWrap = el('div', 'album-reorder-actions');
  actionsWrap.append(saveBtn, cancelBtn);
  bar.replaceChildren(hint, actionsWrap);

  const refreshOrderUI = () => {
    const cards = $$('.image-card[data-id]', grid);
    cards.forEach((card, idx) => {
      const idxLabel = $('.reorder-index', card);
      if (idxLabel) idxLabel.textContent = String(idx + 1);
      const prevBtn = $('.reorder-move-prev', card);
      const nextBtn = $('.reorder-move-next', card);
      if (prevBtn) prevBtn.disabled = idx === 0;
      if (nextBtn) nextBtn.disabled = idx === cards.length - 1;
    });
  };

  const enter = () => {
    active = true;
    state.selectionMode = false;
    state.selected.clear();
    renderBulkToolbar();
    const cards = $$('.image-card[data-id]', grid);
    originalOrder = [...cards];
    grid.classList.add('is-reordering');
    bar.hidden = false;
    toggleBtn.textContent = t('完成调整');
    cards.forEach((card) => {
      card.draggable = true;
      card.style.removeProperty('flex');
      card.style.removeProperty('width');
      card.style.removeProperty('height');
      if (!$('.reorder-controls', card)) {
        const ctrl = el('div', 'reorder-controls');
        const prev = el('button', 'reorder-move-prev', '←');
        prev.type = 'button';
        prev.setAttribute('aria-label', t('前移'));
        prev.title = t('前移');
        prev.addEventListener('click', (e) => {
          e.preventDefault(); e.stopPropagation();
          const p = card.previousElementSibling;
          if (p) { grid.insertBefore(card, p); refreshOrderUI(); prev.focus({ preventScroll: true }); }
        });
        const badge = el('span', 'reorder-index pg-tabular', '');
        const next = el('button', 'reorder-move-next', '→');
        next.type = 'button';
        next.setAttribute('aria-label', t('后移'));
        next.title = t('后移');
        next.addEventListener('click', (e) => {
          e.preventDefault(); e.stopPropagation();
          const n = card.nextElementSibling;
          if (n) { grid.insertBefore(n, card); refreshOrderUI(); next.focus({ preventScroll: true }); }
        });
        ctrl.append(prev, badge, next);
        card.append(ctrl);
      }
      grid.append(card);
    });
    refreshOrderUI();
  };

  const exit = (restore) => {
    active = false;
    draggingCard = null;
    grid.classList.remove('is-reordering');
    bar.hidden = true;
    toggleBtn.textContent = t('调整排序');
    const cards = restore && originalOrder.length ? originalOrder : $$('.image-card[data-id]', grid);
    cards.forEach((card) => {
      card.draggable = false;
      card.classList.remove('is-dragging', 'is-drag-over');
      $('.reorder-controls', card)?.remove();
      grid.append(card);
    });
    grid.galleryCards = cards;
    arrangeGrid(grid, { updatePreviews: false });
  };

  const save = async () => {
    if (!active || saveBtn.disabled || version !== state.routeVersion) return;
    const ids = $$('.image-card[data-id]', grid).map((c) => c.dataset.id).filter(Boolean);
    if (!ids.length) return;
    saveBtn.disabled = true;
    cancelBtn.disabled = true;
    try {
      await api(`/api/albums/${encodeURIComponent(album.id)}/order`, {
        method: 'PATCH',
        body: { image_ids: ids, set_default_sort: true },
      });
      invalidateViewCache();
      album.default_sort = 'manual';
      notify(t('相册顺序已保存'));
      exit(false);
      navigate(`/album/${encodeURIComponent(album.id)}?sort=manual`, { replace: true });
    } catch (error) {
      notify(error?.message || t('保存相册排序失败'), 'error');
    } finally {
      if (saveBtn.isConnected) saveBtn.disabled = false;
      if (cancelBtn.isConnected) cancelBtn.disabled = false;
    }
  };

  grid.addEventListener('click', (e) => {
    if (active && e.target instanceof Element && e.target.closest('.image-card-link')) {
      e.preventDefault();
      e.stopPropagation();
    }
  }, true);
  grid.addEventListener('dragstart', (e) => {
    if (!active) return;
    const card = e.target instanceof Element ? e.target.closest('.image-card[data-id]') : null;
    if (!card) return;
    draggingCard = card;
    card.classList.add('is-dragging');
    try { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', card.dataset.id || ''); } catch {}
  });
  grid.addEventListener('dragover', (e) => {
    if (!active || !draggingCard) return;
    e.preventDefault();
    const target = e.target instanceof Element ? e.target.closest('.image-card[data-id]') : null;
    $$('.image-card.is-drag-over', grid).forEach((elCard) => { if (elCard !== target) elCard.classList.remove('is-drag-over'); });
    if (target && target !== draggingCard) {
      target.classList.add('is-drag-over');
      try { e.dataTransfer.dropEffect = 'move'; } catch {}
    }
  });
  grid.addEventListener('drop', (e) => {
    if (!active || !draggingCard) return;
    e.preventDefault();
    const target = e.target instanceof Element ? e.target.closest('.image-card[data-id]') : null;
    if (target && target !== draggingCard) {
      const rect = target.getBoundingClientRect();
      const before = (e.clientX - rect.left) < rect.width / 2;
      grid.insertBefore(draggingCard, before ? target : target.nextElementSibling);
      refreshOrderUI();
    }
    $$('.image-card.is-drag-over', grid).forEach((elCard) => elCard.classList.remove('is-drag-over'));
  });
  grid.addEventListener('dragend', () => {
    draggingCard?.classList.remove('is-dragging');
    $$('.image-card.is-drag-over', grid).forEach((elCard) => elCard.classList.remove('is-drag-over'));
    draggingCard = null;
  });
}
function renderBulkToolbar() {
  const toolbar = $('#bulk-toolbar'); if (!toolbar) return;
  $$('.image-grid').forEach((grid) => grid.classList.toggle('selecting', state.selectionMode));
  const toggle = $('#selection-toggle'); if (toggle) toggle.textContent = t(state.selectionMode ? '完成选择' : '选择');
  $$('.image-card').forEach((card) => { const selected = state.selected.has(card.dataset.id); card.classList.toggle('selected', selected); const input = $('input', card); if (input) input.checked = selected; });
  if (!state.selectionMode) {
    if (toolbar.contains(document.activeElement)) $('#selection-toggle')?.focus({ preventScroll: true });
    toolbar.hidden = true; return;
  }
  toolbar.hidden = false;
  const selected = () => state.galleryItems.filter(image => image.owned && state.selected.has(image.id));
  if (!toolbar.firstElementChild) {
    const label = el('label', 'bulk-count'), all = el('input'); all.type = 'checkbox'; all.id = 'gallery-select-all'; all.setAttribute('aria-label', '全选当前已加载的图片');
    all.addEventListener('change', () => { state.selected.clear(); if (all.checked) state.galleryItems.filter(image => image.owned).forEach(image => state.selected.add(image.id)); renderBulkToolbar(); });
    const count = el('span'); count.id = 'bulk-selection-count'; count.setAttribute('role', 'status'); count.setAttribute('aria-live', 'polite'); label.append(all, count); toolbar.append(label);
    const actions = el('details', 'listing-actions'), summary = el('summary', '', '操作 ▾'), menu = el('div', 'listing-actions-menu');
    const copy = makeButton(t('复制链接'), 'ghost small', () => copyText(selected().map(image => image.url).join('\n'))); copy.dataset.requiresSelection = '';
    const markdown = makeButton('复制 Markdown', 'ghost small', () => copyText(selected().map(markdownCode).join('\n'))); markdown.dataset.requiresSelection = ''; menu.append(copy, markdown);
    if (state.features.uploads) for (const [action, text] of [['move', '移动到相册'], ['visibility', '可见范围'], ['delete', '删除']]) {
      if (action === 'move' && !state.features.albums) continue;
      const button = makeButton(text, action === 'delete' ? 'danger small' : 'ghost small', () => openBulkDialog(action)); button.dataset.requiresSelection = ''; menu.append(button);
    }
    const clear = makeButton('清空', 'ghost small', () => { state.selected.clear(); renderBulkToolbar(); }); clear.id = 'bulk-clear-selection';
    const exit = makeButton('退出选择', 'ghost small', () => { state.selectionMode = false; state.selected.clear(); renderBulkToolbar(); });
    actions.append(summary, menu);
    toolbar.append(actions);
    if (state.features.uploads) {
      const bulkEdit = makeButton(t('批量编辑'), 'secondary small', () => openBulkEditDialog());
      bulkEdit.id = 'bulk-edit-btn';
      bulkEdit.dataset.requiresSelection = '';
      toolbar.append(bulkEdit);
    }
    if (state.features.zip_export) {
      const zip = makeButton(t('打包下载 ZIP'), 'secondary small', () => exportZip({ imageIds: selected().map(image => image.id), button: zip }));
      zip.id = 'bulk-zip-export'; zip.dataset.requiresSelection = '';
      toolbar.append(zip);
    }
    const compareBtn = makeButton(t('对比两张图片'), 'secondary small', async () => {
      const picked = selected();
      if (picked.length !== 2) return;
      try {
        const { openCompareViewer } = await import('./ui/compare-viewer.js');
        openCompareViewer(uiContext(), {
          left: picked[0],
          right: picked[1],
          allowTrash: picked.every((img) => Boolean(img.owned)),
          onChanged: () => renderRoute(),
        });
      } catch (error) {
        notify(error.message, 'error');
      }
    });
    compareBtn.id = 'bulk-compare-btn';
    compareBtn.disabled = state.selected.size !== 2;
    toolbar.append(compareBtn);
    const exportLinksBtn = makeButton(t('导出链接'), 'secondary small', async () => {
      const picked = selected();
      if (!picked.length) return;
      try {
        const { openBulkLinksDialog } = await import('./ui/bulk-export-links.js');
        openBulkLinksDialog(uiContext(), { items: picked });
      } catch (error) {
        notify(error?.message || t('无法打开链接导出弹窗'), 'error');
      }
    });
    exportLinksBtn.id = 'bulk-export-links-btn';
    exportLinksBtn.dataset.requiresSelection = '';
    toolbar.append(exportLinksBtn);
    toolbar.append(clear, exit);
  }
  const owned = state.galleryItems.filter(image => image.owned), all = $('#gallery-select-all', toolbar);
  all.checked = owned.length > 0 && owned.every(image => state.selected.has(image.id)); all.indeterminate = state.selected.size > 0 && !all.checked;
  const count = $('#bulk-selection-count', toolbar), text = `全选 · ${state.selected.size} 项`; if (count.textContent !== text) count.textContent = text;
  $$('[data-requires-selection]', toolbar).forEach(button => { button.disabled = !state.selected.size || button.dataset.zipBusy === 'true'; });
  const compareBtn = $('#bulk-compare-btn', toolbar);
  if (compareBtn) compareBtn.disabled = selected().length !== 2;
}
async function openBulkEditDialog(options = {}) {
  const ids = [...(options.ids || state.selected)];
  if (!ids.length || !state.user) return;
  let dialog = $('#bulk-edit-dialog');
  if (!dialog) {
    dialog = el('dialog', 'modal bulk-edit-dialog');
    dialog.id = 'bulk-edit-dialog';
    dialog.setAttribute('aria-labelledby', 'bulk-edit-title');
    document.body.append(dialog);
    bindDialogBackdrop(dialog);
  }
  const choices = [];
  if (state.features.tags) {
    choices.push(['add_tags', t('追加标签')], ['remove_tags', t('移除标签')], ['replace_tags', t('替换标签')]);
  }
  if (state.features.categories) choices.push(['category', t('设置分类')]);
  choices.push(
    ['rename', t('批量模板重命名')],
    ['rating', t('批量评分')],
    ['cull_flag', t('批量选片标记')],
    ['license', t('设置版权许可')],
    ['visibility', t('调整可见范围')],
    ['sensitive', t('敏感内容标记')],
    ['strip_exif', t('批量清除 EXIF / GPS')]
  );
  if (state.features.ai_tagging) choices.push(['ai_analyze', t('批量入队 AI 分析')]);

  const licenseOptionsHtml = LICENSE_OPTIONS.map(([val, label]) => `<option value="${val}">${t(label)}</option>`).join('');
  const optionsHtml = choices.map(([val, label]) => `<option value="${val}">${label}</option>`).join('');
  dialogFrame(dialog, `${t('批量编辑')} · ${ids.length} ${t('张')}`, `
    <form id="bulk-edit-form">
      <div class="field"><label for="bulk-edit-action">${t('操作类型')}</label><select id="bulk-edit-action">${optionsHtml}</select></div>
      <div class="field" id="bulk-edit-tags-wrap"><label for="bulk-edit-tags">${t('标签（逗号分隔）')}</label><input id="bulk-edit-tags" type="text" maxlength="1100" placeholder="${t('旅行, 风景')}" autocomplete="off"><small class="muted">${t('每张图片最多 20 个标签；替换标签留空可清空标签。')}</small></div>
      <div class="field" id="bulk-edit-rename-wrap" hidden>
        <label for="bulk-edit-rename-pattern">${t('重命名模板')}</label>
        <input id="bulk-edit-rename-pattern" type="text" maxlength="120" value="{date}-{n:03}" placeholder="{date}-{n:03} {camera}" autocomplete="off">
        <small class="muted">${t('支持占位符：{n}、{n:02}、{n:03}、{n:04}、{date}、{title}、{camera}。')}</small>
        <label for="bulk-edit-rename-start">${t('起始序号')}</label>
        <input id="bulk-edit-rename-start" type="number" min="0" max="99999" value="1">
        <div class="bulk-rename-preview" id="bulk-edit-rename-preview" aria-live="polite"></div>
      </div>
      <div class="field" id="bulk-edit-rating-wrap" hidden><label for="bulk-edit-rating">${t('目标评分')}</label><select id="bulk-edit-rating"><option value="0">${t('清除评分 (0★)')}</option><option value="1">1★</option><option value="2">2★</option><option value="3">3★</option><option value="4">4★</option><option value="5">5★</option></select></div>
      <div class="field" id="bulk-edit-cull-flag-wrap" hidden><label for="bulk-edit-cull-flag">${t('目标选片标记')}</label><select id="bulk-edit-cull-flag"><option value="pick">${t('精选 Pick')}</option><option value="reject">${t('淘汰 Reject')}</option><option value="none">${t('清除标记')}</option></select></div>
      <div class="field" id="bulk-edit-license-wrap" hidden><label for="bulk-edit-license">${t('版权许可')}</label><select id="bulk-edit-license">${licenseOptionsHtml}</select></div>
      <div class="field" id="bulk-edit-category-wrap" hidden><label for="bulk-edit-category">${t('目标分类')}</label><select id="bulk-edit-category"><option value="">${t('未分类（清空）')}</option></select></div>
      <div class="field" id="bulk-edit-visibility-wrap" hidden><label for="bulk-edit-visibility">${t('可见范围')}</label><select id="bulk-edit-visibility"><option value="public">${t('公开')}</option><option value="unlisted">${t('仅链接可见')}</option><option value="private">${t('私密')}</option></select></div>
      <div class="field" id="bulk-edit-sensitive-wrap" hidden><label for="bulk-edit-sensitive">${t('敏感内容标记')}</label><select id="bulk-edit-sensitive"><option value="true">${t('标记为敏感内容')}</option><option value="false">${t('取消敏感标记')}</option></select></div>
      <p class="muted form-hint" id="bulk-edit-strip-exif-hint" hidden>${t('将安全剥离所选静态图原图中的 EXIF、GPS 位置、IPTC、XMP 与注释，并清空记录的拍摄时间与坐标（不可撤销；视频将自动跳过）。')}</p>
      <p class="muted form-hint" id="bulk-edit-ai-hint" hidden>${t('将为所选非视频图片异步入队 AI 识图与 OCR 任务，已在队列中的图片自动跳过。')}</p>
      <div class="error-box" data-error hidden></div>
      <div class="form-actions"><button type="submit" class="button primary" id="bulk-edit-submit">${t('应用更改')}</button></div>
    </form>`);
  $('h2', dialog).id = 'bulk-edit-title';
  const form = $('#bulk-edit-form', dialog);
  const actionSelect = $('#bulk-edit-action', form);
  const tagsWrap = $('#bulk-edit-tags-wrap', form);
  const renameWrap = $('#bulk-edit-rename-wrap', form);
  const renamePatternInput = $('#bulk-edit-rename-pattern', form);
  const renameStartInput = $('#bulk-edit-rename-start', form);
  const renamePreview = $('#bulk-edit-rename-preview', form);
  const ratingWrap = $('#bulk-edit-rating-wrap', form);
  const cullFlagWrap = $('#bulk-edit-cull-flag-wrap', form);
  const licenseWrap = $('#bulk-edit-license-wrap', form);
  const catWrap = $('#bulk-edit-category-wrap', form);
  const visWrap = $('#bulk-edit-visibility-wrap', form);
  const sensWrap = $('#bulk-edit-sensitive-wrap', form);
  const stripHint = $('#bulk-edit-strip-exif-hint', form);
  const aiHint = $('#bulk-edit-ai-hint', form);
  const actor = state.user.id;
  const itemById = new Map((state.galleryItems || []).map((item) => [item.id, item]));
  const selectedPreviewItems = ids.slice(0, 3).map((id) => itemById.get(id)).filter(Boolean);

  const syncRenamePreview = () => {
    if (!renamePreview) return;
    const pat = String(renamePatternInput?.value || '').trim();
    const startRaw = Number.parseInt(String(renameStartInput?.value ?? '1'), 10);
    const start = Number.isFinite(startRaw) ? Math.max(0, Math.min(99999, startRaw)) : 1;
    renamePreview.replaceChildren();
    if (!pat || !selectedPreviewItems.length) return;
    const heading = el('span', 'muted bulk-rename-preview-label', t('前 3 条预览：'));
    const list = el('ul', 'bulk-rename-preview-list');
    selectedPreviewItems.forEach((item, idx) => {
      list.append(el('li', 'tabular-nums', renderRenamePreviewTitle(pat, start + idx, item)));
    });
    renamePreview.append(heading, list);
  };
  renamePatternInput?.addEventListener('input', syncRenamePreview);
  renameStartInput?.addEventListener('input', syncRenamePreview);

  const syncFields = () => {
    const act = actionSelect.value;
    tagsWrap.hidden = !['add_tags', 'remove_tags', 'replace_tags'].includes(act);
    renameWrap.hidden = act !== 'rename';
    ratingWrap.hidden = act !== 'rating';
    cullFlagWrap.hidden = act !== 'cull_flag';
    licenseWrap.hidden = act !== 'license';
    catWrap.hidden = act !== 'category';
    visWrap.hidden = act !== 'visibility';
    sensWrap.hidden = act !== 'sensitive';
    stripHint.hidden = act !== 'strip_exif';
    aiHint.hidden = act !== 'ai_analyze';
    if (act === 'rename') syncRenamePreview();
  };
  actionSelect.addEventListener('change', syncFields);
  syncFields();

  if (state.features.categories) {
    api('/api/categories').then(({ items }) => {
      if (!form.isConnected || state.user?.id !== actor) return;
      const select = $('#bulk-edit-category', form);
      for (const cat of items || []) {
        const opt = el('option', '', cat.name);
        opt.value = cat.id;
        select.append(opt);
      }
    }).catch(() => {});
  }

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const action = actionSelect.value;
    const payload = { action, ids };
    if (['add_tags', 'remove_tags', 'replace_tags'].includes(action)) {
      const raw = String($('#bulk-edit-tags', form).value || '').split(/[,，]/u).map((s) => s.trim()).filter(Boolean);
      if (action !== 'replace_tags' && !raw.length) {
        errorArea(form, new Error(t('请至少填写一个标签')));
        return;
      }
      payload.tags = raw;
    } else if (action === 'rename') {
      const pattern = String(renamePatternInput?.value || '').trim();
      if (!pattern) {
        errorArea(form, new Error(t('请填写重命名模板')));
        return;
      }
      const startIndex = Number.parseInt(String(renameStartInput?.value ?? '1'), 10);
      if (!Number.isFinite(startIndex) || startIndex < 0 || startIndex > 99999) {
        errorArea(form, new Error(t('起始序号需为 0–99999 的整数')));
        return;
      }
      payload.pattern = pattern;
      payload.start_index = startIndex;
    } else if (action === 'rating') {
      payload.rating = Number.parseInt($('#bulk-edit-rating', form).value, 10) || 0;
    } else if (action === 'cull_flag') {
      payload.cull_flag = $('#bulk-edit-cull-flag', form).value;
    } else if (action === 'license') {
      payload.license = $('#bulk-edit-license', form).value;
    } else if (action === 'category') {
      payload.category_id = $('#bulk-edit-category', form).value || null;
    } else if (action === 'visibility') {
      payload.visibility = $('#bulk-edit-visibility', form).value;
    } else if (action === 'sensitive') {
      payload.sensitive = $('#bulk-edit-sensitive', form).value === 'true';
    }
    setBusy(form, true);
    $('[data-error]', form).hidden = true;
    try {
      const res = await api('/api/images/bulk', { method: 'POST', body: payload });
      if (state.user?.id !== actor) return;
      closeDialog(dialog);
      if (!options.ids) state.selected.clear();
      if (action === 'ai_analyze') {
        notify(`${t('已入队')} ${Number(res.queued || 0)} ${t('张待分析图片')}${res.skipped ? `（${t('跳过')} ${res.skipped}）` : ''}`);
      } else if (action === 'strip_exif') {
        notify(`${t('已清除')} ${Number(res.stripped || 0)} ${t('张图片的隐私元数据')}${res.skipped ? `（${t('跳过')} ${res.skipped}）` : ''}`);
      } else if (action === 'rename') {
        notify(`${t('已重命名')} ${Number(res.updated_count || res.count || 0)} ${t('张图片')}`);
      } else {
        notify(`${res.count} ${t('张图片已更新')}`);
      }
      if (options.onSuccess) options.onSuccess(res, payload);
      else await renderRoute();
    } catch (error) {
      if (form.isConnected) errorArea(form, error);
    } finally {
      if (form.isConnected) setBusy(form, false);
    }
  });
  showDialog(dialog);
}

function openShortcutsDialog() {
  let dialog = $('#shortcuts-help-dialog');
  if (!dialog) {
    dialog = el('dialog', 'modal shortcuts-dialog');
    dialog.id = 'shortcuts-help-dialog';
    dialog.setAttribute('aria-labelledby', 'shortcuts-help-title');
    document.body.append(dialog);
    bindDialogBackdrop(dialog);
  }
  if (dialog.open) {
    closeDialog(dialog);
    return;
  }
  const sections = [
    {
      title: t('全局'),
      items: [
        [['⌘K / Ctrl+K'], t('命令面板与快速搜索')],
        [['?'], t('打开或关闭键盘快捷键速查')],
        [['Esc'], t('关闭当前弹窗或返回')],
      ],
    },
    {
      title: t('图库列表'),
      items: [
        [['j', '↓', '→'], t('移动焦点到下一张图片')],
        [['k', '↑', '←'], t('移动焦点到上一张图片')],
        [['x'], t('切换当前焦点图片选中状态')],
        [['Enter'], t('打开焦点图片灯箱预览')],
        [['Space'], t('选择模式下勾选当前图片')],
      ],
    },
    {
      title: t('灯箱预览'),
      items: [
        [['←', '→'], t('切换上一张 / 下一张')],
        [['Space'], t('视频播放/暂停，图片 1×/2× 缩放')],
        [['+', '-', '0'], t('放大、缩小、适应窗口')],
        [['f'], t('切换全屏预览')],
        [['i'], t('展开或收起右侧信息栏')],
        [['c'], t('一键复制当前默认格式')],
        [['s'], t('收藏或取消收藏')],
        [['1–5'], t('个人评分 1–5 星（再按清零）')],
        [['y'], t('标记精选 (Pick)')],
        [['x'], t('标记淘汰 (Reject)')],
        [['u'], t('清除选片标记')],
        [['p'], t('启动幻灯片放映')],
        [['d'], t('下载原图 / 原视频')],
      ],
    },
  ];
  const groupsHtml = sections.map((sec) => {
    const rows = sec.items.map(([keys, desc]) =>
      `<div class="shortcuts-row"><span class="shortcuts-keys">${keys.map((k) => `<kbd>${k}</kbd>`).join('')}</span><span class="shortcuts-desc">${desc}</span></div>`
    ).join('');
    return `<section class="shortcuts-group"><h3>${sec.title}</h3>${rows}</section>`;
  }).join('');
  dialogFrame(dialog, t('键盘快捷键速查'), `<div class="shortcuts-grid">${groupsHtml}</div>`);
  $('h2', dialog).id = 'shortcuts-help-title';
  showDialog(dialog);
}

function handleGalleryKeyDown(event) {
  if (event.isComposing || event.keyCode === 229) return false;
  if (state.listingViewer || $$('dialog[open]').length) return false;
  if (event.ctrlKey || event.metaKey || event.altKey) return false;
  if (isEditingTarget(event.target)) return false;
  const grid = $('#listing-grid');
  if (!grid || grid.classList.contains('album-grid')) return false;
  const cards = $$('.image-card[data-id]', grid);
  if (!cards.length) return false;

  const findFocusedIndex = () => {
    const idx = cards.findIndex((c) => c.classList.contains('is-kbd-focused') || c.contains(document.activeElement));
    return idx;
  };
  const focusCard = (nextIdx) => {
    const clamped = Math.max(0, Math.min(cards.length - 1, nextIdx));
    for (const c of cards) c.classList.remove('is-kbd-focused');
    const target = cards[clamped];
    target.classList.add('is-kbd-focused');
    target.scrollIntoView({ block: 'nearest', behavior: 'auto' });
    $('.image-card-link', target)?.focus({ preventScroll: true });
    return clamped;
  };

  const lower = event.key.toLowerCase();
  if (lower === 'j' || event.key === 'ArrowDown' || event.key === 'ArrowRight') {
    event.preventDefault();
    const cur = findFocusedIndex();
    focusCard(cur < 0 ? 0 : cur + 1);
    return true;
  }
  if (lower === 'k' || event.key === 'ArrowUp' || event.key === 'ArrowLeft') {
    event.preventDefault();
    const cur = findFocusedIndex();
    focusCard(cur < 0 ? cards.length - 1 : cur - 1);
    return true;
  }
  if (lower === 'x') {
    const cur = findFocusedIndex();
    if (cur < 0) return false;
    const card = cards[cur];
    const checkbox = $('input[data-image-id]', card);
    if (!checkbox) return false;
    event.preventDefault();
    if (!state.selectionMode) {
      state.selectionMode = true;
      renderBulkToolbar();
    }
    const id = checkbox.dataset.imageId;
    if (state.selected.has(id)) state.selected.delete(id);
    else state.selected.add(id);
    renderBulkToolbar();
    return true;
  }
  if (event.key === 'Enter' && document.activeElement === document.body) {
    const cur = findFocusedIndex();
    if (cur >= 0) {
      const link = $('.image-card-link', cards[cur]);
      if (link) {
        event.preventDefault();
        link.click();
        return true;
      }
    }
  }
  return false;
}

async function renderAlbumsPage(version, mine, profile = null) {
  if (!state.features.albums) { renderDisabled('相册功能已关闭'); return; }
  if (!profile) $('#view').replaceChildren(); siteTitle(profile ? userLabel(profile) + '的相册' : mine ? '我的相册' : '相册');
  const header = listingBar(profile ? '相册' : mine ? state.user.username : '相册', { mine, albums: true, profile }); if (state.user && (!profile || profile.owned)) header.tools.append(makeButton('创建相册', 'secondary small', () => openAlbumForm())); $('#view').append(header.bar);
  const content = el('div', 'content-width listing-content'); const grid = el('div', 'image-grid album-grid'); grid.id = 'listing-grid'; grid.dataset.view = 'square'; content.append(grid); $('#view').append(content); gallerySkeleton(grid);
  const result = await api('/api/albums' + (profile ? '?user=' + encodeURIComponent(profile.username) : mine ? '?scope=mine' : ''), { signal: state.routeController.signal }); if (version !== state.routeVersion) return; grid.removeAttribute('aria-busy');
  if (!result.items.length) { const empty = emptyState('这里还没有相册', '用相册整理照片，方便按主题浏览与分享。', 'folder'); if (state.user && (!profile || profile.owned)) empty.append(makeButton('创建相册', 'primary', () => openAlbumForm())); else empty.append(routeLink('浏览最新图片', '/explore/recent', 'button secondary')); content.replaceChildren(empty); return; }
  fillGrid(grid, result.items, (album, index) => {
    const card = el('article', 'image-card album-card'); card.galleryCover = album; const link = routeLink('', '/album/' + album.id, 'image-card-link album-card-cover');
    if (album.cover_url) { const image = el('img'); image.alt = album.title; image.style.objectPosition = focalPosition(album); if (album.cover_sensitive_blurred) image.classList.add('sensitive-thumbnail'); image.width = 640; image.height = 480; image.loading = index < columnCount() ? 'eager' : 'lazy'; image.decoding = 'async'; link.append(image); } else { const empty = el('div', 'album-cover-empty'); empty.append(svgIcon('folder')); link.append(empty); }
    const count = el('span', 'album-cover-count'); count.append(svgIcon('image'), document.createTextNode(String(album.image_count))); link.append(count);
    const details = el('div', 'album-card-details'); const title = routeLink(album.title, '/album/' + album.id, 'album-card-title'); title.title = album.title;
    details.append(title, el('span', 'image-card-meta', `${album.image_count} 张图片 · ${albumPrivacyLabel(album)}`)); const frame = el('div', 'album-cover-frame'); frame.append(link); card.append(frame, details); const photo = $('img', link); if (photo) mountPreviewRecovery(photo, frame); return card;
  });
}
const renderImagePage = (id, version = state.routeVersion, target = null) => lightboxViewer.renderImagePage(id, version, target);
const navigateImage = (offset) => lightboxViewer.navigateImage(offset);
async function renderImageEdit(image) {
  const dialog = $('#image-dialog'); dialogFrame(dialog, '编辑图片', '<form id="image-edit-form"><div class="field"><label for="image-edit-title">标题</label><input id="image-edit-title" name="title" required maxlength="200"></div><div class="field"><label for="image-edit-description">描述</label><textarea id="image-edit-description" name="description" maxlength="5000"></textarea></div><div class="field"><label for="image-edit-visibility">可见范围</label><select id="image-edit-visibility" name="visibility"><option value="public">公开</option><option value="unlisted">仅链接可见</option><option value="private">私密</option></select></div><div class="field" id="image-edit-album-field" hidden><label for="image-edit-album">相册</label><select id="image-edit-album" name="album_id"><option value="">不属于相册</option></select><small class="muted">移出受限相册后保留访问限制，可再单独调整。</small></div><div id="image-edit-metadata" class="metadata-editor"></div><div data-error class="error-box" hidden></div><button type="submit" class="button primary">保存修改</button></form>');
  $('h2', dialog).id = 'image-title';
  const form = $('#image-edit-form'); $('#image-edit-title', form).value = image.title; $('#image-edit-description', form).value = image.description || ''; $('#image-edit-visibility', form).value = image.visibility;
  mountEditMediaControls(form, image);
  let ready = false; const actor = state.user?.id; const metadata = mountEditor({ api, el, features: state.features }, $('#image-edit-metadata', form), image); showDialog(dialog); setBusy(form, true);
  form.addEventListener('submit', async (event) => { event.preventDefault(); if (!ready || !form.reportValidity() || state.user?.id !== actor) return; setBusy(form, true);
    try { const payload = Object.fromEntries(new FormData(form)); delete payload.tags; delete payload.category_id; Object.assign(payload, metadata.read(), editMediaValues(form));
      if (payload.visibility === image.visibility) delete payload.visibility;
      if (state.features.albums) { payload.album_id = payload.album_id || null; if (payload.album_id === image.album_id) delete payload.album_id; } else delete payload.album_id;
      const result = await api('/api/images/' + image.id, { method: 'PATCH', body: payload }); if (!dialog.open || state.user?.id !== actor) return; state.galleryItems = state.galleryItems.map((item) => item.id === image.id ? result.image : item); closeDialog(dialog); await renderImagePage(image.id); notify('图片信息已更新');
    } catch (error) { if (form.isConnected) errorArea(form, error); } finally { if (form.isConnected) setBusy(form, false); }
  });
  try {
    const [_, result] = await Promise.all([metadata.ready, state.features.albums ? api('/api/albums?scope=mine') : Promise.resolve({ items: [] })]);
    if (!dialog.open || !form.isConnected || state.user?.id !== actor) return;
    if (state.features.albums) { for (const album of result.items) { const option = el('option', '', album.title); option.value = album.id; $('#image-edit-album', form).append(option); } $('#image-edit-album', form).value = image.album_id || ''; $('#image-edit-album-field', form).hidden = false; }
    metadata.read(); ready = true;
  } catch (error) { if (form.isConnected) errorArea(form, error); }
  finally { if (form.isConnected) setBusy(form, !ready); }
}
async function deleteImage(image) {
  let token = state.deleteTokens.get(image.id);
  if (!image.owned && !token) { const input = prompt('请输入上传后保存的删除凭据（图片ID:凭据 或单独凭据）。')?.trim(); if (!input) return; token = input.startsWith(image.id + ':') ? input.slice(image.id.length + 1) : input; }
  const willTrash = Boolean(image.owned && state.features.trash);
  await openConfirmModal(uiContext(), {
    title: willTrash ? '移入回收站' : '确认永久删除图片',
    message: willTrash ? '删除后图片将移入回收站，在保留期内可随时还原。' : '确定永久删除这张图片？删除后无法恢复。',
    confirmLabel: willTrash ? '移入回收站' : '确认永久删除',
    danger: true,
    onConfirm: async () => {
      const res = await api('/api/images/' + image.id, { method: 'DELETE', body: token ? { delete_token: token } : {} });
      state.deleteTokens.delete(image.id);
      state.galleryItems = state.galleryItems.filter((item) => item.id !== image.id);
      navigate(state.imageReturnPath || '/mine');
      notify(res.trashed ? '图片已移入回收站' : '图片已删除');
    },
  });
}
function renderApiPage() {
  siteTitle('API');
  const endpointHref = new URL('/api/1/upload', location.origin).href;
  const endpointCopy = state.features.video_uploads
    ? '使用 X-API-Key 或 Bearer 凭据，提交 multipart 图片/视频、Base64 或公开图片网址；format 支持 json、txt 和 redirect。'
    : '使用 X-API-Key 或 Bearer 凭据，提交 multipart source、Base64 或公开图片网址；format 支持 json、txt 和 redirect。';
  if (location.pathname.replace(/\/$/, '') === '/settings/api' && state.user) {
    const main = settingsFrame('api');
    const docCard = el('section', 'pg-settings-card');
    docCard.append(el('div', 'pg-settings-card-head'));
    docCard.firstChild.append(el('h2', '', 'API v1 上传接口'), el('p', 'muted', '通过独立密钥上传图片，获取图片链接和嵌入代码。'));
    docCard.append(el('code', 'api-endpoint', endpointHref), el('p', 'muted', endpointCopy));
    if (state.features.api_keys && state.features.api_v1) {
      const download = el('a', 'button secondary', '下载 ShareX 配置');
      download.id = 'sharex-config-download'; download.href = '/api/sharex-config'; download.download = 'gallery.sxcu';
      docCard.append(download, el('p', 'muted form-hint', '导入 ShareX 配置后，将 API_KEY 替换为自己生成的 API 密钥。'));
    }
    main.append(docCard);
    if (state.features.api_keys) {
      const keysCard = el('section', 'pg-settings-card');
      const head = el('div', 'pg-settings-card-head');
      head.append(el('h2', '', 'API 密钥'));
      const keysMount = el('div', 'api-settings-copy');
      keysCard.append(head, keysMount);
      main.append(keysCard);
      const toolConfigs = mountToolConfigsPanel(uiContext(), main);
      mountApiKeysPanel(keysMount, {
        onKeyCreated: (created) => toolConfigs.setCreatedKey(created),
        onKeysLoaded: (items) => toolConfigs.refreshKeys(items),
      });
    } else {
      mountToolConfigsPanel(uiContext(), main);
    }
    return;
  }
  const content = el('section', 'content-width settings-content'); content.append(el('h1', '', 'API v1 上传接口'), el('p', '', '通过独立密钥上传图片，获取图片链接和嵌入代码。'));
  content.append(el('code', 'api-endpoint', endpointHref), el('p', '', endpointCopy));
  if (!state.user) content.append(routeLink('登录以管理密钥', '/login?next=/settings/api', 'button primary'));
  if (state.user && state.features.api_keys && state.features.api_v1) { const download = el('a', 'button secondary', '下载 ShareX 配置'); download.id = 'sharex-config-download'; download.href = '/api/sharex-config'; download.download = 'gallery.sxcu'; content.append(download, el('p', 'muted form-hint', '导入 ShareX 配置后，将 API_KEY 替换为自己生成的 API 密钥。')); }
  let toolConfigs = null;
  if (state.user && state.features.api_keys) {
    const keysCard = el('section', 'pg-settings-card');
    const head = el('div', 'pg-settings-card-head');
    head.append(el('h2', '', 'Scoped API 密钥'), routeLink(t('在设置页查看'), '/settings/api', 'button ghost small'));
    const keysMount = el('div', 'api-settings-copy');
    keysCard.append(head, keysMount);
    content.append(keysCard);
    toolConfigs = mountToolConfigsPanel(uiContext(), content);
    mountApiKeysPanel(keysMount, {
      onKeyCreated: (created) => toolConfigs.setCreatedKey(created),
      onKeysLoaded: (items) => toolConfigs.refreshKeys(items),
    });
  } else {
    toolConfigs = mountToolConfigsPanel(uiContext(), content);
  }
  $('#view').replaceChildren(content);
}
function bindDialogBackdrop(dialog) {
  dialog.addEventListener('click', (event) => { if (event.target !== dialog) return; const box = dialog.getBoundingClientRect(); if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) closeDialog(dialog); });
}
function refreshVisibleSession() {
  if (document.visibilityState !== 'visible') return;
  // A return from the original-image tab should keep the viewing context and
  // sort order. Revalidate the real session before retaining actor-scoped data.
  requestCache.invalidate(); const actor = state.user?.id, csrf = state.csrf;
  api('/api/session', { cache: false }).then(session => {
    if (state.user?.id !== actor || state.csrf !== csrf) return;
    const changed = session.user?.id !== actor || session.user?.role !== state.user?.role || session.csrf !== csrf;
    if (changed) resetLibraryState();
    state.user = session.user; state.csrf = session.csrf;
    if (session.media_capabilities) state.mediaCapabilities = session.media_capabilities;
    updateAccount();
    if (changed) renderRoute().catch(handlePageError);
  }).catch(() => { /* A later request still checks the live session and ACL. */ });
}
function wireShell() {
  window.addEventListener('beforeunload', event => { if (state.uploadBusy || state.uploadFiles.length) { event.preventDefault(); event.returnValue = ''; } });
  if ('scrollRestoration' in history) history.scrollRestoration = 'manual';
  shellNav.bindEvents({ closeAccountMenu, setExploreOpen, setSearchOpen, isEditingTarget });
  $('#explore-menu-toggle')?.addEventListener('click', (event) => { event.stopPropagation(); const menu = $('#explore-menu'); if (menu) { const open = menu.hidden; closeAccountMenu(); setMenu(false); setSearchOpen(false); setExploreOpen(open); } });
  $('#top-search-toggle')?.addEventListener('click', () => {
    closeAccountMenu(); setMenu(false); setExploreOpen(false);
    commandPalette.open({ trigger: $('#top-search-toggle') });
  });
  $('#top-upload')?.addEventListener('click', (event) => { if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return; event.preventDefault(); state.uploadReturnPath = location.pathname + location.search; openUpload().catch((error) => notify(error.message, 'error')); });
  $('#theme-toggle')?.addEventListener('click', toggleTheme);
  if (typeof matchMedia === 'function') {
    matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => { if (!storedTheme()) setTheme(systemTheme()); });
  }
  preferences.subscribe((event) => {
    if (event.key === 'theme') {
      applyThemeAnimated(event.value || systemTheme());
      return;
    }
    if (event.key === 'copyFormat') {
      const select = $('#gallery-copy-format');
      if (select && select.value !== event.value) select.value = event.value;
      for (const card of $$('.image-card')) card._syncCopyLabel?.();
      lightboxViewer.syncQuickCopyUI();
      uploadFlow.syncCopyFormatUI();
      return;
    }
    if (event.key === 'gridMode') {
      if (state.listingView !== event.value) applyGridMode(event.value);
      return;
    }
    if (event.key === 'columnsDesktop' || event.key === 'columnsMobile') {
      syncColumnControl();
      arrangeListingGrids({ updatePreviews: false, onlySquare: true });
      return;
    }
    if (event.key === 'pagination') {
      const paging = $('#gallery-pagination-mode');
      if (paging && paging.value !== event.value) {
        paging.value = event.value;
        listingSnapshots.delete(location.pathname + location.search);
        renderRoute().catch(handlePageError);
      }
    }
  });
  $$('dialog').forEach(bindDialogBackdrop);
  document.addEventListener('click', (event) => { const target = event.target instanceof Element ? event.target : null; if (!target) return;
    if (!target.closest('.account-menu')) closeAccountMenu();
    const link = target.closest('a[data-route]'); if (link && !event.defaultPrevented && event.button === 0 && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey) { event.preventDefault(); const card = link.closest('.image-card'); const checkbox = card && $('input[data-image-id]', card); if (state.selectionMode && !state.listingViewer && checkbox) { checkbox.click(); return; } const url = new URL(link.href); const next = url.pathname + url.search; if (!state.listingViewer && card && listingImagePath(next) && typeof HTMLDialogElement !== 'undefined') openListingViewer(next, link); else navigate(next); return; }
    if (shellNav.isDrawerOpen() && !target.closest('#site-menu,#top-left-toggle')) setMenu(false);
    if (!target.closest('#explore-menu,#explore-menu-toggle')) setExploreOpen(false);
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === '?' && !event.isComposing && !event.ctrlKey && !event.metaKey && !event.altKey && !isEditingTarget(event.target)) {
      event.preventDefault();
      openShortcutsDialog();
      return;
    }
    if (event.key === 'Escape') { if (closeAccountMenu(true)) { event.preventDefault(); return; } const menuOpen = shellNav.isDrawerOpen(); if (menuOpen) { setMenu(false, true); event.preventDefault(); return; } const exploreOpen = $('#explore-menu') && !$('#explore-menu').hidden; setExploreOpen(false, exploreOpen); }
    if (event.key === ' ' && state.selectionMode && !state.listingViewer && event.target instanceof Element && event.target.closest('.image-card-link')) { const checkbox = $('input[data-image-id]', event.target.closest('.image-card')); if (checkbox) { event.preventDefault(); checkbox.click(); return; } }
    if (lightboxViewer.handleKeyDown(event)) return;
    handleGalleryKeyDown(event);
  });
  uploadFlow.bindGlobalEvents();
  window.addEventListener('popstate', handleBrowserHistory);
  document.addEventListener('visibilitychange', refreshVisibleSession); window.addEventListener('pagehide', () => { releaseUploadPreviews(); state.siteDisplay?.destroy(); state.uploadChallenge?.destroy(); state.languageCleanup?.remove(); });
  let resize; window.addEventListener('resize', () => { clearTimeout(resize); resize = setTimeout(() => { syncColumnControl(); arrangeListingGrids({ updatePreviews: false, onlySquare: true }); }, 100); });
}
function safeBrandAsset(value, kind) {
  if (typeof value !== 'string' || !['logo', 'favicon'].includes(kind)) return null;
  try {
    const url = new URL(value, location.origin);
    if (url.origin !== location.origin || url.username || url.password || url.hash || url.pathname !== '/brand-assets/' + kind) return null;
    if ([...url.searchParams.keys()].some((key) => key !== 'v') || url.searchParams.getAll('v').length > 1) return null;
    if (url.searchParams.has('v') && !/^[a-f0-9]{8,64}$/.test(url.searchParams.get('v'))) return null;
    return url.href;
  } catch { return null; }
}
function applyBrandImages() {
  const logo = $('#site-logo'); const image = $('#brand-logo-image');
  const logoUrl = safeBrandAsset(state.site.logo_url, 'logo');
  if (logo && image) {
    logo.setAttribute('aria-label', '返回首页：' + (state.site.name || '图床'));
    const available = Boolean(logoUrl) && image.dataset.failedAsset !== logoUrl;
    logo.classList.toggle('has-brand-logo', available); image.hidden = !available;
    if (logoUrl) {
      image.onerror = () => { if (image.src !== logoUrl) return; image.dataset.failedAsset = logoUrl; image.hidden = true; logo.classList.remove('has-brand-logo'); };
      if (image.src !== logoUrl) { delete image.dataset.failedAsset; image.src = logoUrl; }
    } else { image.removeAttribute('src'); image.onerror = null; delete image.dataset.failedAsset; }
  }
  const favicon = $('#site-favicon');
  if (favicon) {
    const icon = safeBrandAsset(state.site.favicon_url, 'favicon');
    favicon.type = icon ? 'image/png' : 'image/svg+xml';
    const target = icon || '/assets/favicon.svg'; if (favicon.getAttribute('href') !== target) favicon.setAttribute('href', target);
  }
}
function managementFrame(mode) {
  const admin = state.user?.role === 'admin';
  const contentItems = [
    { id: 'overview', label: '概览', path: '/manage/overview', icon: 'grid' },
    { id: 'images', label: '图片', path: '/manage/images', icon: 'image' },
    { id: 'users', label: '用户', path: '/manage/users', icon: 'users' },
  ];
  if (state.features.categories) contentItems.push({ id: 'categories', label: '分类', path: '/manage/categories', icon: 'folder' });
  if (state.features.tags) contentItems.push({ id: 'tags', label: '标签', path: '/manage/tags', icon: 'tag' });
  if (state.features.ip_bans) contentItems.push({ id: 'ip-bans', label: 'IP 封禁', path: '/manage/ip-bans', icon: 'ban' });
  const groups = [{ label: '内容管理', items: contentItems }];
  if (admin) {
    const siteItems = [
      { id: 'settings', label: '设置', path: '/manage/settings', icon: 'sliders' },
      { id: 'storage', label: '存储治理', path: '/manage/storage', icon: 'database' },
      { id: 'audit', label: '审计日志', path: '/manage/audit', icon: 'audit' },
      { id: 'diagnostics', label: '系统诊断', path: '/manage/diagnostics', icon: 'activity' },
      { id: 'branding', label: '品牌与水印', path: '/manage/branding', icon: 'brand' },
    ];
    if (state.features.invite_codes) siteItems.splice(1, 0, { id: 'invites', label: '邀请码', path: '/manage/invites', icon: 'tag' });
    if (state.features.webhooks) siteItems.push({ id: 'webhooks', label: 'Webhook 通知', path: '/manage/webhooks', icon: 'activity' });
    if (state.features.ai_tagging) siteItems.push({ id: 'ai', label: 'AI 识图与 OCR', path: '/manage/ai', icon: 'sparkles' });
    if (state.features.custom_pages) siteItems.push({ id: 'pages', label: '页面', path: '/manage/pages', icon: 'file', activeWhen: ['pages-editor'] });
    siteItems.push(
      { id: 'consent', label: '访问确认', path: '/manage/consent', icon: 'check' },
      { id: 'abuse', label: '防滥用', path: '/manage/abuse', icon: 'shield' },
      { id: 'network', label: '网络访问', path: '/manage/network', icon: 'globe' },
      { id: 'routes', label: '路径与语言', path: '/manage/routes', icon: 'globe' },
      { id: 'display', label: '横幅与统计', path: '/manage/display', icon: 'activity' },
    );
    groups.push({ label: '站点管理', items: siteItems });
  }
  const { main } = renderTwoColumnShell(uiContext(), $('#view'), {
    kind: 'management',
    mode,
    title: '管理',
    subtitle: admin ? '审核内容、管理分类与用户，并配置全站策略与外观。' : '审核内容、管理分类标签与用户状态。',
    groups,
    contentId: 'management-content',
    navLabel: '站点管理',
  });
  main.classList.add('management-content', 'settings-content');
  return main;
}
async function renderSharedAdministration(path, version) {
  if (state.user?.role !== 'admin') { renderDisabled('该页面需要管理员权限'); return; }
  const mode = path.split('/')[2]; const content = managementFrame(mode);
  if ((mode === 'pages' || mode === 'pages-editor') && !state.features.custom_pages) { content.append(el('p', 'notice', '自定义页面功能已关闭。')); return; }
  if (mode === 'storage') { siteTitle(t('存储治理')); const { renderAdminStorage } = await import('./ui/storage-ui.js'); if (version === state.routeVersion) await renderAdminStorage(uiContext(), content, version); return; }
  if (mode === 'audit') { siteTitle(t('审计日志')); const { renderAuditAdmin } = await import('./ui/audit-ui.js'); if (version === state.routeVersion) await renderAuditAdmin(uiContext(), content, version); return; }
  if (mode === 'diagnostics') { siteTitle(t('系统诊断')); const { renderDiagnosticsAdmin } = await import('./ui/diagnostics-ui.js'); if (version === state.routeVersion) await renderDiagnosticsAdmin(uiContext(), content, version); return; }
  if (mode === 'invites') { siteTitle(t('邀请码管理')); const { renderInvitesAdmin } = await import('./ui/invites-ui.js'); if (version === state.routeVersion) await renderInvitesAdmin(uiContext(), content, version); return; }
  if (mode === 'webhooks') { siteTitle(t('Webhook 通知')); const { renderWebhooksAdmin } = await import('./ui/webhooks-ui.js'); if (version === state.routeVersion) await renderWebhooksAdmin(uiContext(), content, version); return; }
  if (mode === 'ai') { siteTitle(t('AI 识图与 OCR')); const { renderAiAdmin } = await import('./ui/ai-ui.js'); if (version === state.routeVersion) await renderAiAdmin(uiContext(), content, version); return; }
  if (mode === 'abuse') { siteTitle(t('防滥用')); const { renderAbuseAdmin } = await import('./abuse-ui.js'); if (version === state.routeVersion) await renderAbuseAdmin(uiContext(), content, version); return; }
  if (mode === 'network') { siteTitle(t('网络访问')); const { renderNetworkPolicyAdmin } = await import('./network-policy-ui.js'); if (version === state.routeVersion) await renderNetworkPolicyAdmin(uiContext(), content); return; }
  if (mode === 'routes') { siteTitle(t('路径与语言')); const { renderRoutesAdmin } = await import('./site-routes-ui.js'); if (version === state.routeVersion) await renderRoutesAdmin(uiContext(), content, version); return; }
  if (mode === 'display') { siteTitle(t('横幅与统计')); const { renderDisplayAdmin } = await import('./site-presentation-ui.js'); if (version === state.routeVersion) await renderDisplayAdmin(uiContext(), content, version); return; }
  if (mode === 'branding') { siteTitle('品牌与水印'); const { renderBrandAssets } = await import('./brand-assets-ui.js'); if (version === state.routeVersion) await renderBrandAssets(uiContext(), content); return; }
  if (mode === 'consent') { siteTitle('访问确认设置'); const { renderConsentAdmin } = await import('./access-consent-ui.js'); if (version === state.routeVersion) await renderConsentAdmin(uiContext(), content, version); return; }
  if (mode === 'pages-editor') {
    siteTitle('编辑页面'); const id = new URLSearchParams(location.search).get('id');
    if (id !== null && !/^[a-f0-9]{20}$/.test(id)) { content.append(el('p', 'error-box', '页面标识无效。')); return; }
    const { mountPageEditor } = await import('./content-pages-ui.js'); if (version === state.routeVersion) await mountPageEditor(uiContext(), content, { pageId: id, version }); return;
  }
  siteTitle('自定义页面'); const actor = state.user.id; const { items } = await api('/api/manage/pages', { signal: state.routeController.signal }); if (version !== state.routeVersion) return;
  const card = el('section', 'pg-settings-card pg-settings-card-wide');
  const head = el('div', 'pg-settings-card-head'); head.append(el('h2', '', '自定义页面'), el('p', 'muted', '维护公开说明、服务条款与单独发布页面。'));
  card.append(head, el('div', 'action-row', routeLink('创建页面', '/manage/pages-editor', 'button primary')));
  if (!Array.isArray(items) || !items.length) { card.append(el('p', 'empty-state', '还没有自定义页面。')); content.append(card); return; }
  const wrap = el('div', 'management-table-wrap'); const table = el('table', 'management-table'); const headRow = el('tr');
  for (const label of ['页面', '格式', '路径', '状态', '操作']) headRow.append(el('th', '', label)); const thead = el('thead'); thead.append(headRow); const body = el('tbody');
  for (const page of items) {
    if (!/^[a-f0-9]{20}$/.test(page.id)) continue;
    const row = el('tr'); const title = el('td', '', page.title); const format = el('td', '', page.format === 'markdown' ? 'Markdown' : '纯文本'); const slug = el('td');
    const pagePath = '/page/' + encodeURIComponent(page.slug); slug.append(page.status === 'published' ? routeLink(pagePath, pagePath) : document.createTextNode(pagePath));
    const status = el('td', '', page.status === 'published' ? '已发布' : '草稿'); const actions = el('td'); const buttons = el('div', 'action-row');
    const remove = makeButton(t('删除'), 'danger small', async () => {
      if (!confirm('确定删除此页面？')) return; remove.disabled = true;
      try { await api('/api/manage/pages/' + page.id, { method: 'DELETE' }); if (version === state.routeVersion && actor === state.user?.id) { notify('页面已删除'); await renderRoute(); } }
      catch (error) { if (remove.isConnected && !error.consentRedirected) { card.append(el('p', 'error-box', error.message)); remove.disabled = false; } }
    });
    buttons.append(routeLink(t('编辑'), '/manage/pages-editor?id=' + encodeURIComponent(page.id), 'button secondary small'), remove); actions.append(buttons); row.append(title, format, slug, status, actions); body.append(row);
  }
  table.append(thead, body); wrap.append(table); card.append(wrap); content.append(card);
}

function applySite(site) { const previous = state.site.name; state.site = site; applyAccentTheme(site?.display?.theme_accent_meta); updateAccount(); refreshSiteChrome(); if (typeof previous === 'string' && document.title.endsWith(previous)) document.title = document.title.slice(0, -previous.length) + site.name; }
async function refreshSite() {
  const consentAccepted = state.site.consent?.accepted === true;
  const result = await api('/api/site'); applySite(result.site);
  if (!consentAccepted && state.site.consent?.accepted === true) await refreshMediaPreferences();
  return state.site;
}
async function mountSiteChrome() {
  if (state.site.display) {
    const { mountSiteDisplay } = await import('./site-presentation-ui.js');
    state.siteDisplay?.destroy(); state.siteDisplay = await mountSiteDisplay(uiContext(), { top: $('#site-banner-top'), bottom: $('#site-banner-bottom'), notice: $('#cookie-notice') });
  }
  refreshSiteChrome();
}
function refreshLanguageControl() {
  document.body.classList.toggle('has-interface-languages', state.site.presentation?.languages?.enabled === true);
  let slot = $('#site-language-selector');
  if (!slot && $('#site-menu')) { slot = el('div', 'site-language-selector'); slot.id = 'site-language-selector'; ($('.pg-nav-footer', $('#site-menu')) || $('#site-menu')).prepend(slot); }
  if (slot) { state.languageCleanup?.remove(); state.languageCleanup = mountLanguageSelector(uiContext(), slot); }
}
function refreshSiteChrome() {
  refreshLanguageControl();
  state.siteDisplay?.refresh(state.site.display); applyLanguage(document, currentLanguage());
}
function uiContext() {
  return { canonicalPath: value => canonicalPath(value, state.site), onLanguageChange: async () => { updateAccount(); refreshSiteChrome(); await renderRoute(); }, refreshSite, refreshMediaPreferences, onSiteUpdate: (site) => { if (site) applySite(site); }, api: contextApi, el, t, state, preferences, notify, navigate, openListingViewer, routeLink, makeButton, copyText, updateAccount, settingsFrame, managementFrame, attachDirtyBar: (form, options = {}) => attachDirtySaveBar(form, { ctx: uiContext(), ...options }), errorArea, setBusy, dateText, bytes, safeReturnPath, redirectGitHub, oauthErrorMessage, imageCard, fillGrid, arrangeGrid, updateCardPreview, columnCount, applyGridMode, mountCardCopy, mountPreviewRecovery, setGalleryContext, renderBulkToolbar, exportZip, emptyState, siteTitle, stopVideos, coverSensitive, refreshUploadLimits, currentLanguage, svgIcon, canUpload, openUpload, registerCleanup: (fn) => { if (typeof fn === 'function') state.pageCleanups.push(fn); } };
}
function redirectGitHub(value) {
  const url = new URL(value, location.origin);
  if (url.protocol !== 'https:' || url.hostname !== 'github.com' || url.pathname !== '/login/oauth/authorize') throw new Error('GitHub 授权地址无效。');
  location.assign(url.href);
}
function oauthErrorMessage() {
  const code = new URLSearchParams(location.search).get('oauth_error');
  const messages = {
    cancelled: '第三方授权已取消，可以重新尝试。',
    expired: '第三方授权已过期，请重新登录。',
    email_conflict: '此邮箱已有本站账号，请先登录该账号，再从关联账户绑定第三方登录。',
    provider_error: '暂时无法完成第三方授权，请稍后再试。',
    identity_conflict: '该第三方账户已关联其他本站账号。',
    registration_closed: '站点当前已暂停新用户注册；已关联的既有账号仍可正常登录。',
    invite_required: '本站当前仅限邀请码注册，无法通过第三方登录自动创建新账号。',
  };
  return code ? messages[code] || '第三方授权未完成，请重新尝试。' : '';
}
function safeProfileMedia(value) {
  if (typeof value !== 'string') return null;
  try { const url = new URL(value, location.origin); return url.origin === location.origin && /^\/profile-media\/[a-f0-9]{20}\/(?:avatar|cover)$/.test(url.pathname) ? url.href : null; } catch { return null; }
}
function avatarNode(user, className) {
  const node = el('span', className, userInitial(user)); const source = safeProfileMedia(user?.avatar_url);
  if (source) { const image = el('img'); image.src = source; image.alt = ''; node.replaceChildren(image); }
  return node;
}
function renderAlbumUnlock(album, version) {
  siteTitle(album.title || '受密码保护的相册'); const box = el('section', 'content-width album-unlock');
  const badge = el('span', 'album-unlock-badge'); badge.append(svgIcon('lock'), el('span', '', '受密码保护相册'));
  box.append(badge, el('h1', '', album.title || '受密码保护的相册'), el('p', 'muted', '此相册内容已加密保护，请输入访问密码以继续浏览。'));
  const form = el('form'); form.id = 'album-unlock-form';
  const field = el('div', 'field'); const label = el('label', '', '相册密码'); label.htmlFor = 'album-unlock-password';
  const password = el('input'); password.id = 'album-unlock-password'; password.name = 'password'; password.type = 'password'; password.required = true; password.maxLength = 256; password.autocomplete = 'off'; field.append(label, password);
  const error = el('div', 'error-box'); error.dataset.error = ''; error.hidden = true; error.setAttribute('role', 'alert');
  const actions = el('div', 'form-actions');
  const submit = el('button', 'button primary', '解锁相册'); submit.type = 'submit'; actions.append(submit);
  form.append(field, error, actions); box.append(form); $('#view').replaceChildren(box);
  form.addEventListener('submit', async (event) => { event.preventDefault(); if (!form.reportValidity()) return; setBusy(form, true); error.hidden = true;
    try { await api('/api/albums/' + (album.unlock_album_id || album.id) + '/unlock', { method: 'POST', body: { password: password.value } }); if (version !== state.routeVersion) return; await renderRoute(); }
    catch (caught) { if (form.isConnected) errorArea(form, caught); } finally { if (form.isConnected) setBusy(form, false); }
  });
}
async function renderTaxonomyIndex(kind, version) {
  if (!state.features[kind]) { renderDisabled('此内容分类功能已关闭'); return; }
  const title = kind === 'tags' ? '标签' : '分类'; siteTitle(title);
  const bar = el('div', 'top-sub-bar'); const header = el('div', 'content-width listing-header'); header.append(el('h1', '', title));
  const tabs = el('nav', 'listing-tabs'); tabs.append(routeLink(t('图片'), '/explore/recent')); if (state.features.albums) tabs.append(routeLink(t('相册'), '/explore/albums')); if (state.features.tags) tabs.append(routeLink(t('标签'), '/explore/tags', kind === 'tags' ? 'active' : '')); if (state.features.categories) tabs.append(routeLink(t('分类'), '/explore/categories', kind === 'categories' ? 'active' : '')); header.append(tabs); bar.append(header);
  const content = el('section', 'content-width listing-content'); const list = el('ul', 'taxonomy-list'); content.append(list); $('#view').replaceChildren(bar, content);
  const { items } = await api('/api/' + kind, { signal: state.routeController.signal }); if (version !== state.routeVersion) return;
  if (!items.length) { content.append(el('p', 'empty-state', '暂时没有' + title)); return; }
  for (const item of items) { const row = el('li'); const link = routeLink('', '/' + (kind === 'tags' ? 'tag' : 'category') + '/' + item.id); link.append(el('strong', '', (kind === 'tags' ? '#' : '') + item.name), el('span', 'muted', ' · ' + item.image_count + ' 张图片')); row.append(link); if (item.description) row.append(el('p', 'muted', item.description)); list.append(row); }
}
async function renderTaxonomy(kind, id, version) {
  const feature = kind === 'tag' ? 'tags' : 'categories';
  if (!state.features[feature]) { renderDisabled('此内容分类功能已关闭'); return; }
  const mine = new URLSearchParams(location.search).get('scope') === 'mine';
  if (mine && !state.user) { navigate('/login?next=' + encodeURIComponent(location.pathname + location.search), { replace: true }); return; }
  const result = await api('/api/' + feature + '/' + id + (mine ? '?scope=mine' : ''), { signal: state.routeController.signal }); if (version !== state.routeVersion) return;
  const item = result[kind]; const header = el('section', 'content-width taxonomy-title'); header.append(el('h1', '', (kind === 'tag' ? '#' : '') + item.name));
  if (item.description) header.append(el('p', 'muted', item.description)); $('#view').replaceChildren(header);
  await renderGallery(version, { append: true, mine, taxonomy: { kind, id, name: item.name } });
}
async function renderPublicPage(slug, version) {
  if (!state.features.custom_pages) { renderDisabled('自定义页面功能已关闭'); return; }
  const { renderContentPage } = await import('./content-pages-ui.js'); if (version !== state.routeVersion) return;
  const { page } = await api('/api/pages/' + encodeURIComponent(slug), { signal: state.routeController.signal });
  if (version !== state.routeVersion) return;
  siteTitle(page.title); await renderContentPage(uiContext(), $('#view'), page, version);
}

async function renderPluginPage(version) {
  siteTitle('嵌入式上传插件'); const content = el('section', 'content-width settings-content plugin-documentation');
  content.append(el('h1', '', '嵌入式上传插件'), el('p', '', '在编辑器旁添加上传按钮，把上传结果插入文本框。')); $('#view').replaceChildren(content);
  const config = await api('/api/upload-plugin', { signal: state.routeController.signal }); if (version !== state.routeVersion) return;
  if (!config.enabled) { content.append(el('p', 'notice', '上传功能当前未开放。')); return; }
  let script;
  try { script = new URL(config.client_script, location.origin); if (script.origin !== location.origin || script.pathname !== '/assets/plugin-client.js' || script.search || script.hash || script.username || script.password) throw new Error(); }
  catch { content.append(el('p', 'error-box', '插件地址配置不完整，请联系站点管理员。')); return; }
  content.append(el('p', 'muted', config.requires_login ? '本站需要登录后上传。推荐使用新窗口方式上传；遇到内嵌窗口无法保持登录时，请切回新窗口。' : '可在新窗口中选择图片并返回结果。'));
  content.append(el('p', 'notice', config.external_origins_configured ? '外站使用前，请确认当前网站地址已由管理员授权。' : '外站使用需要管理员授权网站地址；当前仍可在本站直接上传。'));
  const options = el('div', 'form-grid'); const format = selectField(options, 'plugin-format', '插入格式', [['markdown', 'Markdown'], ['html', 'HTML'], ['bbcode', 'BBCode'], ['url', '图片链接']], 'markdown');
  const mode = selectField(options, 'plugin-mode', '上传窗口', [['popup', '新窗口（推荐）'], ['iframe', '内嵌窗口']], 'popup'); content.append(options);
  const code = el('textarea', 'code-output'); code.id = 'upload-plugin-code'; code.readOnly = true; code.rows = 7; code.setAttribute('aria-label', '上传插件示例代码');
  const update = () => { code.value = '<textarea id="editor" rows="6"></textarea>\n<script src="' + script.href + '" defer></script>\n<button type="button" data-gallery-upload data-target="#editor" data-format="' + format.value + '" data-mode="' + mode.value + '">上传图片</button>'; };
  format.addEventListener('change', update); mode.addEventListener('change', update); update(); content.append(code, makeButton('复制示例代码', 'secondary small', () => copyText(code.value)));
  const actions = el('div', 'action-row');
  for (const [text, address] of [['独立上传', '/upload'], ['登录图床', '/login?next=/upload']]) { const link = el('a', 'button secondary', text); link.href = address; link.target = '_blank'; link.rel = 'noopener'; actions.append(link); }
  content.append(actions);
}

function stopPageEnhancements() {
  state.viewerCleanup?.(); state.viewerCleanup = null;
  state.listingObserver?.disconnect(); state.listingObserver = null;
  state.panoramaCleanup?.(); state.panoramaCleanup = null;
  while (state.pageCleanups.length) {
    try { state.pageCleanups.pop()?.(); } catch {}
  }
  justifiedGrid.disconnect();
}
async function refreshMediaPreferences() {
  const actor = state.user?.id;
  state.mediaPreferences = { sensitive_mode: 'blur', exif_preference: 'preserve', profile_private: false, store_location: false };
  if (!actor || !state.features.accounts) return;
  try { const result = await api('/api/account/media-preferences'); if (state.user?.id === actor && result.preferences) state.mediaPreferences = result.preferences; }
  catch { /* Keep the conservative display defaults until preferences can be read. */ }
}
function selectField(container, id, label, options, value = '') {
  const row = el('div', 'field'); const caption = el('label', '', label); caption.htmlFor = id; const input = el('select'); input.id = id;
  for (const [key, text] of options) { const option = el('option', '', text); option.value = String(key); input.append(option); }
  input.value = String(value); row.append(caption, input); container.append(row); return input;
}
function checkField(container, id, label, checked = false) {
  const caption = el('label', 'settings-checkbox'); const input = el('input'); input.type = 'checkbox'; input.id = id; input.checked = Boolean(checked); caption.append(input, document.createTextNode(' ' + label)); container.append(caption); return input;
}
const expiryChoices = [['none', '不自动到期'], ['1h', '1小时后'], ['1d', '1天后'], ['7d', '7天后'], ['30d', '30天后'], ['1y', '1年后']];
function mountUploadMediaControls(form) {
  const box = el('fieldset', 'media-options-fields'); box.append(el('legend', '', '展示与文件处理'));
  selectField(box, 'upload-expires-in', '自动到期', expiryChoices, 'none');
  selectField(box, 'upload-exif-mode', '拍摄信息', [['', state.user ? '使用个人设置' : '保留原图拍摄信息'], ['preserve', '保留原图拍摄信息'], ['remove', '移除拍摄信息（保留显示方向）']]);
  box.append(el('p', 'muted form-hint', 'JPEG、PNG、WebP可选择移除拍摄信息；有特殊方向的PNG/WebP及其他格式会提示处理限制，请改为保留或先转换格式。'));
  if (state.user) selectField(box, 'upload-deduplicate', '重复图片处理', [['', '使用站点设置'], ['true', '检测我的重复图片'], ['false', '始终另存一份']]);
  checkField(box, 'upload-sensitive', '此内容需要敏感内容提示'); checkField(box, 'upload-panorama', '标记为360全景图片');
  $('.upload-options-fields', form).append(box);
}
function uploadMediaValues(form) {
  const values = { sensitive: Boolean($('#upload-sensitive', form)?.checked), expires_in: $('#upload-expires-in', form)?.value || 'none' };
  const exif = $('#upload-exif-mode', form)?.value; if (exif) values.exif_mode = exif;
  const dedup = $('#upload-deduplicate', form)?.value; if (dedup) values.deduplicate = dedup === 'true';
  if ($('#upload-panorama', form)?.checked) values.is_panorama = true;
  return values;
}
function mountEditMediaControls(form, image) {
  const box = el('fieldset', 'media-options-fields'); box.append(el('legend', '', '内容展示与到期'));
  selectField(box, 'image-edit-expires', '调整到期时间', [['keep', image.expires_at ? '保持当前：' + new Date(image.expires_at).toLocaleString('zh-CN') : '保持当前设置'], ...expiryChoices], 'keep');
  selectField(box, 'image-edit-license', t('版权许可'), LICENSE_OPTIONS.map(([val, label]) => [val, t(label)]), image.license || '');
  checkField(box, 'image-edit-sensitive', '显示敏感内容提示', image.sensitive); checkField(box, 'image-edit-panorama', '360全景图片', image.is_panorama);
  $('#image-edit-metadata', form).before(box);
}
function editMediaValues(form) {
  const fields = { sensitive: Boolean($('#image-edit-sensitive', form)?.checked), is_panorama: Boolean($('#image-edit-panorama', form)?.checked) };
  const expiry = $('#image-edit-expires', form)?.value; if (expiry && expiry !== 'keep') fields.expires_in = expiry;
  const licenseEl = $('#image-edit-license', form); if (licenseEl) fields.license = licenseEl.value;
  return fields;
}
function coverSensitive(container, image, className = '') {
  if (!image.sensitive_blurred) return;
  container.classList.add('sensitive-covered');
  const button = makeButton('显示敏感内容', 'sensitive-reveal ' + className, event => { event?.preventDefault(); event?.stopPropagation(); container.classList.remove('sensitive-covered'); button.remove(); });
  button.setAttribute('aria-label', '显示这张敏感图片'); container.append(button);
}
function quoteSearchTerm(value) {
  return '"' + String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"').trim() + '"';
}
function buildExifSearchQuery(key, value) {
  const cleaned = String(value || '').trim();
  if (!cleaned) return null;
  if (key === 'model') return `camera:${quoteSearchTerm(cleaned)}`;
  if (key === 'lens_model') return `lens:${quoteSearchTerm(cleaned)}`;
  if (key === 'focal_length') {
    const match = cleaned.match(/^(\d+(?:\.\d+)?)\s*mm$/i);
    if (!match) return null;
    return `lens:${quoteSearchTerm(match[1] + 'mm')}`;
  }
  return null;
}
function appendMediaInformation(about, image, options = {}) {
  if (image.sensitive) about.append(el('p', 'notice', '此图片带有敏感内容标记。'));
  const licText = licenseLabel(image.license);
  if (licText) {
    const licNote = el('p', 'viewer-license-note');
    licNote.id = 'viewer-license-badge';
    licNote.append(el('span', 'badge', `${t('版权许可')} · ${licText}`));
    about.append(licNote);
  }
  if (image.expires_at) about.append(el('p', 'muted', '到期时间：' + new Date(image.expires_at).toLocaleString('zh-CN')));
  if (image.is_panorama) about.append(el('p', 'muted', '360全景图片 · 可拖动查看，方向键转动，滚轮缩放。'));
  if (image.has_location === true) {
    const locNote = el('p', 'viewer-location-note');
    locNote.id = 'viewer-location-badge';
    locNote.append(document.createTextNode(t('包含拍摄位置（仅自己可见）') + ' · '), routeLink(t('在足迹地图查看'), '/map'));
    about.append(locNote);
  }
  const labels = { make: '相机厂商', model: '相机型号', software: '处理软件', captured_at: '拍摄时间', exposure_time: '曝光时间', f_number: '光圈', iso: 'ISO', focal_length: '焦距', lens_model: '镜头', exposure_bias: '曝光补偿', flash: '闪光灯', white_balance: '白平衡', focal_length_35mm: '等效35mm焦距' };
  const entries = Object.entries(image.exif || {}).filter(([key, value]) => labels[key] && typeof value === 'string' && value.length < 2000);
  if (entries.length) {
    const section = el('section', 'exif-information');
    section.append(el('h3', '', '拍摄信息'));
    const list = el('dl', 'viewer-info');
    const canSearch = state.features?.search !== false;
    const onGearSearch = typeof options.onGearSearch === 'function'
      ? options.onGearSearch
      : (query) => navigate('/search/images?q=' + encodeURIComponent(query));
    for (const [key, value] of entries) {
      list.append(el('dt', '', labels[key]));
      const dd = el('dd', '');
      const filterQuery = canSearch ? buildExifSearchQuery(key, value) : null;
      if (filterQuery) {
        const filterBtn = el('button', 'exif-filter-link', value);
        filterBtn.type = 'button';
        filterBtn.dataset.exifFilter = key === 'model' ? 'camera' : 'lens';
        filterBtn.dataset.searchQuery = filterQuery;
        const prefixLabel = key === 'model' ? t('按相机型号搜索') : (key === 'lens_model' ? t('按镜头型号搜索') : t('按焦距搜索镜头'));
        filterBtn.setAttribute('aria-label', `${prefixLabel}：${value}`);
        filterBtn.title = `${prefixLabel} (${filterQuery})`;
        filterBtn.addEventListener('click', () => onGearSearch(filterQuery));
        dd.append(filterBtn);
      } else {
        dd.textContent = value;
      }
      list.append(dd);
    }
    section.append(list);
    about.append(section);
  }
}
function displayColumnsKey() { return innerWidth < 768 ? 'mobile' : 'desktop'; }
function syncColumnControl(columns = $('#gallery-columns')) {
  if (!columns) return; const scope = displayColumnsKey();
  if (columns.dataset.preferenceKey !== scope) {
    const values = [['auto', '自动列数'], ...Array.from({ length: scope === 'mobile' ? 3 : 8 }, (_, index) => [String(index + 1), `${index + 1}列`])];
    columns.replaceChildren(...values.map(([value, label]) => { const option = el('option', '', label); option.value = value; return option; })); columns.dataset.preferenceKey = scope;
  }
  columns.value = preferences.getColumns(scope === 'mobile'); if (!columns.value) columns.value = 'auto';
  columns.hidden = preferences.getGridMode() === 'justified';
}
function mountListingPreferences(tools) {
  const group = el('div', 'listing-preferences');
  const copyFormat = el('select', 'sort-select'); copyFormat.id = 'gallery-copy-format'; copyFormat.setAttribute('aria-label', t('默认复制格式'));
  for (const item of COPY_FORMAT_OPTIONS) {
    const option = el('option', '', `${t('复制')}: ${item.label}`);
    option.value = item.id;
    copyFormat.append(option);
  }
  copyFormat.value = preferences.getCopyFormat();
  copyFormat.addEventListener('change', () => {
    preferences.setCopyFormat(copyFormat.value);
    notify(`${t('默认复制格式已设为')} ${copyFormatMeta(copyFormat.value).label}`);
  });
  group.append(copyFormat);

  const columns = el('select', 'sort-select'); columns.id = 'gallery-columns'; columns.setAttribute('aria-label', '每行图片列数');
  syncColumnControl(columns);
  columns.addEventListener('change', () => {
    if (columns.dataset.preferenceKey !== displayColumnsKey()) { syncColumnControl(columns); return; }
    preferences.setColumns(displayColumnsKey() === 'mobile', columns.value);
    const grid = $('#listing-grid'); if (grid) arrangeGrid(grid);
  });
  group.append(columns);

  const paging = el('select', 'sort-select'); paging.id = 'gallery-pagination-mode'; paging.setAttribute('aria-label', '翻页方式');
  for (const [value, label] of [['pages', '分页浏览'], ['more', '加载更多'], ['auto', '滚动加载']]) { const option = el('option', '', label); option.value = value; paging.append(option); }
  paging.value = preferences.getPagination();
  paging.addEventListener('change', () => { preferences.setPagination(paging.value); listingSnapshots.delete(location.pathname + location.search); renderRoute().catch(handlePageError); });
  group.append(paging); tools.append(group);
}
function mountGalleryPager(content, grid, result, params, version, loadedPage = result.page, snapshotKey = location.pathname + location.search) {
  if (result.pages <= 1) return;
  const pages = el('nav', 'listing-pager'); pages.setAttribute('aria-label', '图片翻页'); content.append(pages);
  const mode = preferences.getPagination();
  if (mode === 'pages') {
    const jumpTo = page => { const path = listingURL({ page }); routeScroll.delete(path); navigate(path); };
    const prev = makeButton(t('上一页'), 'secondary small', () => jumpTo(state.page - 1)); prev.disabled = state.page <= 1;
    const next = makeButton(t('下一页'), 'secondary small', () => jumpTo(state.page + 1)); next.disabled = state.page >= result.pages;
    const position = el('span', 'muted', `${result.page} / ${result.pages}`); position.setAttribute('aria-label', `当前第 ${result.page} 页，共 ${result.pages} 页`);
    const start = (Number(result.page) - 1) * 24 + 1;
    const range = el('span', 'pager-range', `第 ${start}–${start + result.items.length - 1} 张，共 ${result.total} 张`); pages.append(range, prev, position, next);
    if (result.pages > 2) {
      const shortcuts = el('div', 'pager-shortcuts');
      const first = makeButton('第一页', 'ghost small', () => jumpTo(1)); first.disabled = result.page <= 1;
      const last = makeButton('最后一页', 'ghost small', () => jumpTo(result.pages)); last.disabled = result.page >= result.pages;
      const form = el('form', 'pager-jump'); form.setAttribute('aria-label', '跳转图片页');
      const input = el('input'); input.type = 'number'; input.inputMode = 'numeric'; input.min = '1'; input.max = String(result.pages); input.step = '1'; input.required = true; input.value = String(result.page); input.setAttribute('aria-label', '跳转页码');
      const submit = makeButton('跳转', 'secondary small', () => {}); submit.type = 'submit';
      form.append(el('span', '', '到'), input, el('span', '', '页'), submit);
      form.addEventListener('submit', event => { event.preventDefault(); if (form.reportValidity() && input.valueAsNumber !== Number(result.page)) jumpTo(input.valueAsNumber); });
      shortcuts.append(first, form, last); pages.append(shortcuts);
    }
    return;
  }
  let current = Number(loadedPage), busy = false, remaining = Number(result.pages); const status = el('span', 'muted', `已显示 ${state.galleryItems.length} / ${result.total}`);
  const more = makeButton(t('加载更多'), 'secondary small', load); more.id = 'gallery-load-more'; more.disabled = current >= remaining; pages.append(status, more);
  async function load() {
    if (busy || current >= remaining || version !== state.routeVersion || !grid.isConnected || state.listingViewer) return;
    busy = true; more.disabled = true; more.textContent = '正在加载…';
    try {
      const query = new URLSearchParams(params); query.set('page', String(current + 1));
      const next = await api('/api/images?' + query, { signal: state.routeController.signal });
      if (version !== state.routeVersion || !grid.isConnected || state.listingViewer) return;
      const seen = new Set(state.galleryItems.map(item => item.id)); const fresh = next.items.filter(item => !seen.has(item.id));
      const context = state.galleryContext; if (context && context.owner === cacheOwner()) context.pageMap.set(Number(next.page), next.items);
      state.galleryItems.push(...fresh); grid.galleryCards.push(...fresh.map((item, index) => imageCard(item, grid.galleryCards.length + index))); arrangeGrid(grid); current = Number(next.page); remaining = Number(next.pages);
      rememberListing(snapshotKey, { ...result, total: next.total, pages: next.pages }, state.galleryItems, current);
      status.textContent = `已显示 ${state.galleryItems.length} / ${next.total}`; more.textContent = current < remaining ? '加载更多' : '已显示全部'; renderBulkToolbar();
      if (current >= remaining) state.listingObserver?.disconnect();
    } catch (error) { if (error.name !== 'AbortError' && version === state.routeVersion) { state.listingObserver?.disconnect(); notify(error.message, 'error'); more.textContent = '重试加载'; } }
    finally { busy = false; if (version === state.routeVersion && more.isConnected) { more.disabled = current >= remaining; if (more.textContent === '正在加载…') more.textContent = current < remaining ? '加载更多' : '已显示全部'; } }
  }
  if (mode === 'auto' && 'IntersectionObserver' in window && current < remaining) { state.listingObserver = new IntersectionObserver(entries => { if (entries.some(entry => entry.isIntersecting)) load(); }, { rootMargin: '300px' }); state.listingObserver.observe(more); }
}
async function renderMediaSettings(version) {
  if (!state.user) { navigate('/login?next=/settings/media', { replace: true }); return; }
  const actor = state.user.id; const body = settingsFrame('media'); siteTitle('展示与上传设置'); body.append(el('div', 'loading', '正在读取设置…'));
  const response = await api('/api/account/media-preferences', { signal: state.routeController.signal }); if (version !== state.routeVersion || actor !== state.user?.id) return;
  state.mediaPreferences = response.preferences; body.replaceChildren();
  const card = el('section', 'pg-settings-card');
  const cardHead = el('div', 'pg-settings-card-head');
  cardHead.append(el('h2', '', '内容展示与上传'), el('p', 'muted', '设置敏感内容处理方式、EXIF 默认策略以及个人浏览偏好。'));
  const form = el('form', 'account-settings-form'); form.id = 'media-preferences-form';
  selectField(form, 'preference-sensitive-mode', '敏感内容展示', [['blur', '先模糊，点击后显示'], ['show', '直接显示'], ['hide', '从发现列表隐藏']], response.preferences.sensitive_mode);
  selectField(form, 'preference-exif', '新上传的拍摄信息', [['preserve', '保留原图拍摄信息'], ['remove', '移除拍摄信息（保留显示方向）']], response.preferences.exif_preference);
  form.append(el('p', 'muted form-hint', '展示偏好不会改变图片本身或相册的访问权限；单次上传可另选拍摄信息处理方式。'));
  checkField(form, 'preference-profile-private', '隐藏个人主页', response.preferences.profile_private === true);
  form.append(el('p', 'muted form-hint', '隐藏主页和资料发现，不更改已有图片及相册的可见范围。'));
  checkField(form, 'preference-store-location', t('保存个人拍摄位置（仅自己可见，绝不公开）'), response.preferences.store_location === true);
  form.append(el('p', 'muted form-hint', t('默认关闭。开启后，仅在上传且保留拍摄信息时解析 JPEG GPS 坐标；坐标永不写入公开 exif_json、分享链接或嵌入页，仅在本人足迹地图 /map 中可见。')));
  const layoutRow = el('div', 'form-grid');
  selectField(layoutRow, 'preference-columns-desktop', '桌面每行列数', [['auto', '自动'], ...Array.from({ length: 8 }, (_, i) => [String(i + 1), `${i + 1}列`])], preferences.getColumns(false));
  selectField(layoutRow, 'preference-columns-mobile', '手机每行列数', [['auto', '自动'], ['1', '1列'], ['2', '2列'], ['3', '3列']], preferences.getColumns(true));
  form.append(layoutRow);
  selectField(form, 'preference-pagination', '浏览方式', [['pages', '分页浏览'], ['more', '点击加载更多'], ['auto', '滚动加载']], preferences.getPagination());
  form.append(el('p', 'muted form-hint', '列数和翻页方式只保存在此浏览器，手机和桌面分别设置。'));
  const failure = el('div', 'error-box'); failure.dataset.error = ''; failure.hidden = true; form.append(failure);
  const submit = el('button', 'button primary', '保存设置'); submit.type = 'submit'; form.append(submit);
  card.append(cardHead, form); body.append(card);
  const dirtyBar = attachDirtySaveBar(form, {
    ctx: uiContext(),
    label: '保存设置',
    cleanText: '展示与上传设置已保存',
    existingSubmit: submit,
  });
  form.addEventListener('submit', async event => {
    event.preventDefault(); if (!form.reportValidity() || actor !== state.user?.id || version !== state.routeVersion) return;
    failure.hidden = true; setBusy(form, true); dirtyBar?.setBusy(true);
    try {
      const result = await api('/api/account/media-preferences', { method: 'PATCH', body: { sensitive_mode: $('#preference-sensitive-mode', form).value, exif_preference: $('#preference-exif', form).value, profile_private: $('#preference-profile-private', form).checked, store_location: $('#preference-store-location', form).checked } });
      if (actor !== state.user?.id || version !== state.routeVersion) return;
      state.mediaPreferences = result.preferences;
      preferences.setColumns(false, $('#preference-columns-desktop', form).value);
      preferences.setColumns(true, $('#preference-columns-mobile', form).value);
      preferences.setPagination($('#preference-pagination', form).value);
      dirtyBar?.markClean(true);
      notify('展示与上传设置已保存');
    } catch (error) { if (form.isConnected) errorArea(form, error); }
    finally {
      if (form.isConnected) {
        setBusy(form, false);
        dirtyBar?.setBusy(false);
        dirtyBar?.refresh();
      }
    }
  });
}

async function start() {
  const [site, config, session, providers] = await Promise.all([api('/api/site'), api('/api/features'), api('/api/session'), api('/api/auth/providers').catch(() => ({ github: { enabled: false, configured: false } }))]); state.providers = providers; state.twoFactorPending = Boolean(session.two_factor_pending); state.site = site.site; state.features = config.features; state.limits = config.limits; state.mediaCapabilities = session.media_capabilities || config.media_capabilities || state.mediaCapabilities; state.user = session.user; state.csrf = session.csrf;
  preferences.setShellHint(state.user ? 'workspace' : 'showcase');
  await refreshMediaPreferences(); updateAccount(); wireShell(); await mountSiteChrome(); state.booted = true;
  if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator && window.isSecureContext
    && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1' || location.hostname === '[::1]')) {
    navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => {});
  }
  if (state.pendingConsentPath) { flushAccessConsent(); return; }
  await renderRoute();
  requestAnimationFrame(() => requestAnimationFrame(() => document.body.classList.add('pg-shell-animated')));
}
start().catch(handlePageError);

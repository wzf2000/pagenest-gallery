import { createRequestCache } from './gallery-request-cache.js';
import { canResumeUpload, resumableUpload, cancelResumableUpload } from './resumable-upload.js';
import { mountEditor, renderMetadataLinks } from './metadata-ui.js';
import { mountProfileMedia } from './profile-media-ui.js';
import { renderConnections, renderSecurity, renderTwoFactorChallenge } from './identity-ui.js';
import { renderAccountMail, mountAccountIdentity } from './account-mail-ui.js';
import { mountChallenge } from './abuse-ui.js';
import { canonicalPath, preferredPath, mountLanguageSelector, translateLabel, applyLanguage } from './site-routes-ui.js';
import { createShellNav } from './ui/shell-nav.js';
import { preferences, COPY_FORMAT_OPTIONS, copyFormatMeta, formatMediaCode, normalizeGridMode } from './ui/preferences.js';
import { createJustifiedGrid, targetRowHeightForViewport } from './ui/justified-grid.js';
import { createCommandPalette } from './ui/command-palette.js';

const requestCache = createRequestCache();
const routeScroll = new Map();
const listingSnapshots = new Map();
let routeRestoreScroll = null;
const state = {
  uploadChallenge: null, uploadChallengeReady: null, uploadChallengeError: null, uploadChallengeVersion: null, siteDisplay: null, languageCleanup: null,
  mediaPreferences: { sensitive_mode: 'blur', exif_preference: 'preserve' }, listingObserver: null, panoramaCleanup: null, pendingConsentPath: null, consentRedirectQueued: false, booted: false,
  chunkResume: null, user: null, csrf: '', features: {}, limits: {}, page: 1, query: '', providers: {}, twoFactorPending: false,
  album: null, uploadFiles: [], uploadResults: [], deleteTokens: new Map(),
  currentImage: null, routeVersion: 0, uploadBusy: false, imageReturnPath: '/',
  galleryItems: [], selected: new Set(), selectionMode: false, sort: 'recent',
  density: 'comfortable', previewUrls: new Map(), routeController: null, library: null,
  site: { name: 'PageNest Gallery', private: true, home_mode: 'landing' },
  uploadReturnPath: '/', listingView: 'justified', albumTarget: null,
};

const currentLanguage = () => state.site?.presentation?.language === 'en' ? 'en' : 'zh-CN';
const t = (text) => translateLabel(text, currentLanguage());
const canonicalHere = () => canonicalPath(location.pathname, state.site);
const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
const el = (tag, className = '', text = '') => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== '') node.textContent = String(text);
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
const featureNames = { chunked_uploads: '断点续传', video_uploads: '视频上传', remote_uploads: '网址上传', oembed: 'oEmbed 分享', github_login: 'GitHub 登录', two_factor: '双重验证', profile_media: '头像与封面', tags: '标签', categories: '分类', management: '内容管理', moderation: '上传审核', watermarks: '图片水印', upload_limits: '上传限流', ip_bans: 'IP 封禁', custom_pages: '自定义页面', accounts: '账号与登录', uploads: '图片上传', guest_uploads: '访客上传', albums: '相册管理', search: '图片搜索', api_v1: '上传 API v1', api_keys: 'API 密钥' };
const featureDescriptions = {
  chunked_uploads: '登录后大文件分片上传，失败后可继续传输', video_uploads: '上传本机 MP4、MOV、WebM 视频并生成预览', remote_uploads: '通过公开图片网址上传并整理到图库', oembed: '公开图片的标准嵌入信息', github_login: '通过 GitHub 授权登录或关联已有账户', two_factor: '身份验证器动态码与一次性恢复码', profile_media: '个人头像和封面的安全上传', tags: '添加标签并按标签浏览图片', categories: '分类管理与分类图库', management: '管理员及内容管理者的管理入口', moderation: '可配置上传后先审核再公开', watermarks: '上传图片的可选水印处理', upload_limits: '可配置上传频率限制', ip_bans: '按来源 IP 设置访问限制', custom_pages: '发布帮助或说明页面',
  accounts: '注册、登录与个人内容管理', uploads: '原图、缩略图与中等尺寸预览',
  guest_uploads: '无需账号上传，保留一次性删除凭据', albums: '按相册组织图片并控制可见范围',
  search: '搜索图片、相册和用户，支持标签及组合条件', api_v1: '支持文件与 Base64 来源的兼容上传入口',
  api_keys: '独立生成、管理与撤销上传凭据',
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
function uploadMimes() {
  const images = Array.isArray(state.limits.supported_image_mimes) ? state.limits.supported_image_mimes : ['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/bmp'];
  const allowed = Array.isArray(state.limits.allowed_mimes) ? state.limits.allowed_mimes : null;
  const candidates = [...images, ...(state.features.video_uploads ? ['video/mp4', 'video/quicktime', 'video/webm'] : [])];
  return candidates.filter(mime => !allowed || allowed.includes(mime));
}
function uploadFileKind(file) {
  if (!(file instanceof File)) return null;
  let mime = file.type.toLowerCase(); if (mime === 'image/x-ms-bmp') mime = 'image/bmp';
  if (!mime || mime === 'application/octet-stream') { const ext = file.name.split('.').pop()?.toLowerCase(); mime = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp', avif: 'image/avif', mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm' }[ext] || ''; }
  if (!uploadMimes().includes(mime)) return null;
  return mime.startsWith('image/') ? 'image' : mime.startsWith('video/') ? 'video' : null;
}
function uploadAccept() { const mimes = uploadMimes(); return [...mimes, ...(mimes.includes('image/bmp') ? ['image/x-ms-bmp'] : [])].join(','); }
async function refreshUploadLimits() {
  const result = await api('/api/features'); state.limits = result.limits; state.features = result.features; updateAccount();
  const input = $('#upload-files'); if (input) input.accept = uploadAccept();
}
function markdownCode(media) { return isVideoMedia(media) ? `[${safeShareTitle(media)}](${media.url})` : `![${safeShareTitle(media)}](${media.url})`; }
function htmlCode(media) { return isVideoMedia(media) ? `<video controls preload="metadata" src="${media.url}" poster="${media.medium_url || media.thumb_url}"></video>` : `<img src="${media.url}" alt="${safeShareTitle(media)}">`; }
function bbCode(media) { return isVideoMedia(media) ? `[url=${media.url}]${safeShareTitle(media)}[/url]` : `[img]${media.url}[/img]`; }
function stopVideos(root = $('#view')) { if (!root) return; for (const video of $$('video', root)) { video.pause(); video.removeAttribute('src'); video.load(); } }

function effectivePrivacy(image) { return image.effective_visibility || image.visibility; }
function isEditingTarget(target) { return target instanceof Element && Boolean(target.closest('input,textarea,select,[contenteditable="true"]')); }
setTheme(storedTheme() || systemTheme());
state.listingView = preferences.getGridMode();
shellNav.sync();
const justifiedGrid = createJustifiedGrid({
  updateCardPreview: (card, width) => updateCardPreview(card, width),
  getColumns: () => columnCount(),
  onSquareColumnSync: () => syncColumnControl(),
});
commandPalette = createCommandPalette({
  state, preferences, shellNav, t, el, $, api, notify, bytes, navigate, imageViewerPath, canUpload, openUpload, openAlbumForm, toggleTheme,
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
  const context = { owner: cacheOwner(), endpoint, query, pages: Math.max(1, Number(result.pages) || 1), pageSize: 24, total: Number(result.total) || 0,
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
  setTimeout(() => toast.remove(), kind === 'error' ? 8000 : 4200);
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
  if (dialog.id === 'upload-dialog' && state.uploadBusy) return;
  if (dialog.id === 'upload-dialog' && dialog.open && state.uploadFiles.length) { confirmDiscardUpload(dialog); return; }
  if (dialog.open) dialog.close();
}
function confirmDiscardUpload(upload) {
  let dialog = $('#upload-discard-dialog'); if (dialog?.open) return;
  dialog?.remove(); dialog = el('dialog', 'modal modal-confirm'); dialog.id = 'upload-discard-dialog';
  dialog.setAttribute('aria-labelledby', 'upload-discard-title'); dialog.setAttribute('aria-describedby', 'upload-discard-description');
  const body = el('div', 'modal-body'), title = el('h2', '', '保留待上传的文件？'); title.id = 'upload-discard-title';
  const description = el('p', 'muted', `还有 ${state.uploadFiles.length} 个文件尚未上传。继续操作可保留当前选图和上传选项；放弃后将清空队列。`); description.id = 'upload-discard-description';
  const actions = el('div', 'form-actions');
  const keep = makeButton('继续上传', 'primary', () => dialog.close()); keep.autofocus = true;
  const discard = makeButton('放弃并关闭', 'danger', () => { state.uploadFiles = []; dialog.close(); if (upload.open) upload.close(); });
  actions.append(keep, discard); body.append(title, description, actions); dialog.append(body); document.body.append(dialog);
  dialog.addEventListener('close', () => dialog.remove(), { once: true }); dialog.showModal();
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
    const accepted = /^\/(?:api-v1|plugin|explore(?:\/(?:recent|albums|tags|categories))?|search\/(?:images|albums|users)|upload|settings\/(?:api|modules|profile|password|connections|security|media)|user\/[A-Za-z0-9_-]{3,32}(?:\/albums)?|manage(?:\/[A-Za-z0-9_-]+)?|consent|page\/[A-Za-z0-9_-]+|tag\/[a-f0-9]{20}|category\/[a-f0-9]{20}|mine|albums|modules|image\/[a-f0-9]{20}|album\/[a-f0-9]{20})?$/;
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
  const authVersion = state.routeVersion; let mailStatus = null;
  if (mode === 'register') { try { mailStatus = await api('/api/auth/mail-status', { signal: state.routeController?.signal }); } catch (error) { if (error.name === 'AbortError') throw error; } if (authVersion !== state.routeVersion) return; }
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
    const note = el('span', 'auth-registration-note', mailStatus?.registration_confirmation ? '注册后请到邮箱确认账号，再登录本站。' : '注册后即可使用本站。'); subtitle.append(el('br'), note);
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
  card.append(form);
  if (mode !== 'forgot' && state.features.accounts && state.providers.github?.enabled && state.providers.github?.configured) {
    const divider = el('div', 'auth-divider'); divider.append(el('span', '', t('或'))); card.append(divider);
    const provider = el('div', 'auth-provider-login');
    const github = makeButton('', 'secondary auth-github-button', async () => {
      github.disabled = true;
      try { const result = await api('/api/auth/github/start', { method: 'POST', body: { mode: 'login', next } }); redirectGitHub(result.url); }
      catch (error) { if (form.isConnected) errorArea(form, error); github.disabled = false; }
    }); github.id = 'auth-github';
    github.append(authIcon('github'), el('span', '', t('使用 GitHub 登录')));
    provider.append(github); card.append(provider);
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


function canUpload() {
  return !!state.features.uploads && !(state.site?.private && !state.user)
    && (!!state.user || !!state.features.guest_uploads);
}

function releaseUploadPreviews() {
  for (const url of state.previewUrls.values()) URL.revokeObjectURL(url);
  state.previewUrls.clear();
}

function bindFileDrop(node) {
  let depth = 0;
  const filesOnly = (event) => [...(event.dataTransfer?.types || [])].includes('Files');
  node.addEventListener('dragenter', (event) => {
    if (!filesOnly(event) || !canUpload()) return;
    event.preventDefault(); depth++; node.classList.add('dragover');
  });
  node.addEventListener('dragover', (event) => {
    if (filesOnly(event) && canUpload()) event.preventDefault();
  });
  node.addEventListener('dragleave', () => {
    depth = Math.max(0, depth - 1); if (!depth) node.classList.remove('dragover');
  });
  node.addEventListener('drop', (event) => {
    if (!filesOnly(event) || !canUpload()) return;
    event.preventDefault(); event.stopPropagation(); depth = 0; node.classList.remove('dragover');
    openUpload([...event.dataTransfer.files]).catch((error) => notify(error.message, 'error'));
  });
}

function addUploadFiles(files) {
  if (state.uploadBusy) return;
  const accepted = [], skipped = [], limit = Number(state.limits.max_batch) || 10;
  const maximum = Number(state.limits.max_upload_bytes) || Infinity;
  for (const file of files) {
    let reason = '';
    if (!uploadFileKind(file)) reason = '不支持的文件类型';
    else if (!file.size) reason = '文件为空';
    else if (file.size > maximum) reason = `超过单张 ${bytes(maximum)} 上限`;
    else if ([...state.uploadFiles, ...accepted].some(item => item.name === file.name && item.size === file.size && item.lastModified === file.lastModified)) reason = '已在队列中';
    else if (state.uploadFiles.length + accepted.length >= limit) reason = `本批最多 ${limit} 个文件`;
    if (reason) skipped.push({ name: file.name, reason }); else accepted.push(file);
  }
  if (accepted.length && state.uploadResults.length) {
    state.uploadResults = []; $('#upload-results')?.replaceChildren();
    if ($('#upload-progress')) $('#upload-progress').hidden = true;
    if ($('#upload-status')) $('#upload-status').textContent = '';
  }
  state.uploadFiles.push(...accepted);
  $('#upload-selection-feedback')?.remove();
  if (skipped.length) {
    const feedback = el('details', 'upload-selection-feedback'); feedback.id = 'upload-selection-feedback'; feedback.open = skipped.length <= 3;
    feedback.setAttribute('role', 'status'); feedback.setAttribute('aria-live', 'polite');
    feedback.append(el('summary', '', `已添加 ${accepted.length} 个文件，跳过 ${skipped.length} 个`));
    const list = el('ul'); for (const item of skipped.slice(0, 10)) list.append(el('li', '', `${item.name}：${item.reason}`));
    if (skipped.length > 10) list.append(el('li', 'muted', `另有 ${skipped.length - 10} 个文件未加入，请分批选择。`));
    feedback.append(list); $('#upload-form')?.before(feedback);
  }
  renderUploadFiles();
}

function refreshUploadStatus() {
  flushAccessConsent();
  const dialog = $('#upload-dialog');
  if (!dialog || !$('#upload-heading', dialog)) return;
  const queued = state.uploadFiles.length;
  const completed = state.uploadResults.length;
  const finished = !queued && completed > 0 && !state.uploadBusy;
  $('#upload-form', dialog).hidden = finished;
  const challenge = $('#upload-challenge', dialog); if (challenge) challenge.hidden = finished;
  const remoteSection = $('#upload-url-section', dialog); if (remoteSection) remoteSection.hidden = finished;
  const summary = $('#upload-queue-summary', dialog);
  if (summary) { summary.hidden = !queued; $('.upload-batch-count', summary).textContent = `${queued} 个文件 · ${bytes(state.uploadFiles.reduce((sum, file) => sum + file.size, 0))}`; $('#upload-add-more', summary).disabled = state.uploadBusy; }
  const step = state.uploadBusy ? 'upload' : completed && !queued ? 'complete' : 'choose';
  $$('[data-upload-step]', dialog).forEach(node => { node.classList.toggle('active', node.dataset.uploadStep === step); node.setAttribute('aria-current', node.dataset.uploadStep === step ? 'step' : 'false'); });
  const remoteOpen = Boolean($('#upload-url-section', dialog)?.open);
  dialog.classList.toggle('queue-empty', !queued && !completed && !state.uploadBusy && !remoteOpen);
  dialog.classList.toggle('queue-ready', !!queued && !state.uploadBusy);
  dialog.classList.toggle('queue-uploading', state.uploadBusy);
  dialog.classList.toggle('queue-completed', !queued && !!completed && !state.uploadBusy);
  $('#upload-heading', dialog).textContent = state.uploadBusy ? (state.uploadSource === 'url' ? '正在获取网址图片' : (state.features.video_uploads ? '正在上传媒体文件' : '正在上传图片'))
    : queued ? `已选择 ${queued} 个文件` : completed ? '上传完成' : (state.features.video_uploads ? '拖放图片或视频，或粘贴图片上传' : '拖放或粘贴图片到这里上传');
  $('#upload-status-description', dialog).textContent = state.uploadBusy ? '正在处理上传队列，请稍候。'
    : queued ? '您可以继续添加图片，展开选项调整本批内容，然后开始上传。'
      : completed ? `已成功上传 ${completed} 个文件。下方可取得分享与嵌入代码。`
        : '您也可以从设备中选择图片。';
  $('#upload-limits', dialog).textContent = `JPG PNG GIF WEBP BMP${state.features.video_uploads ? ' · MP4 MOV WEBM' : ''} · 最大 ${bytes(state.limits.max_upload_bytes)} · 每批 ${state.limits.max_batch} 个文件`;
  $('#upload-options', dialog).hidden = !queued && !remoteOpen;
  $('#upload-panel-actions', dialog).hidden = !queued;
  $('#upload-submit', dialog).disabled = !queued || state.uploadBusy || !!state.uploadAlbumsLoading || !!state.uploadAlbumFailed || !!state.uploadMetadataLoading || !!state.uploadMetadataFailed;
  $('[data-close]', dialog).disabled = state.uploadBusy;
  const resumeControls = $('#upload-resume-controls', dialog); if (resumeControls) resumeControls.hidden = !state.chunkResume || state.chunkResume.user_id !== state.user?.id || state.uploadFiles.length !== 1 || state.uploadFiles[0] !== state.chunkResume.file;
  const resumeCancel = $('#upload-resume-cancel', dialog); if (resumeCancel) resumeCancel.disabled = state.uploadBusy;
  const remoteInput = $('#upload-url-input', dialog); if (remoteInput) remoteInput.disabled = state.uploadBusy;
  const remoteSubmit = $('#upload-url-submit', dialog); if (remoteSubmit) remoteSubmit.disabled = state.uploadBusy || !!state.uploadAlbumsLoading || !!state.uploadAlbumFailed || !!state.uploadMetadataLoading || !!state.uploadMetadataFailed;
}

function initUploadPanelEvents(dialog) {
  if (dialog.dataset.uploadEventsBound) return;
  dialog.dataset.uploadEventsBound = 'true';
  dialog.addEventListener('cancel', (event) => { if (state.uploadBusy) event.preventDefault(); else if (state.uploadFiles.length) { event.preventDefault(); confirmDiscardUpload(dialog); } });
  dialog.addEventListener('close', () => {
    state.uploadChallenge?.destroy(); state.uploadChallenge = null; state.uploadChallengeReady = null; state.uploadChallengeError = null; state.uploadChallengeVersion = null;
    if (state.uploadBusy) return;
    state.uploadGeneration = (state.uploadGeneration || 0) + 1;
    releaseUploadPreviews(); state.uploadFiles = []; state.chunkResume = null;
    document.body.classList.remove('page-upload', 'upload-open');
    const here = location.pathname + location.search;
    const returnPath = state.uploadReturnPath && state.uploadReturnPath !== '/upload' ? state.uploadReturnPath : '/';
    if (location.pathname.replace(/\/$/, '') === '/upload') {
      state.uploadRefreshPending = false;
      navigate(returnPath, { replace: true });
    } else if (state.uploadRefreshPending && here === state.uploadOriginPath) {
      state.uploadRefreshPending = false;
      const view = $('#view'), wasInert = view.inert, wasBusy = view.getAttribute('aria-busy');
      view.inert = true; view.setAttribute('aria-busy', 'true');
      renderRoute().catch((error) => { if (error.name !== 'AbortError') notify(error.message, 'error'); }).finally(() => {
        view.inert = wasInert; if (wasBusy === null) view.removeAttribute('aria-busy'); else view.setAttribute('aria-busy', wasBusy);
      });
    }
  });
}

async function renderUploadPage() {
  document.body.classList.add('page-upload');
  const view = $('#view'); view.replaceChildren();
  const page = el('section', 'upload-page');
  page.append(el('h1', '', state.features.video_uploads ? '上传图片或视频' : '上传图片'), makeButton('选择文件', 'primary', () => openUpload())); view.append(page);
  await openUpload();
}

async function openUpload(initialFiles = []) {
  if (state.uploadBusy) { showDialog($('#upload-dialog')); return; }
  if (!canUpload()) {
    if (!state.user && state.features.accounts) navigate('/login?next=%2Fupload');
    else notify('当前无法上传文件。', 'error');
    return;
  }
  const dialog = $('#upload-dialog');
  initUploadPanelEvents(dialog);
  if (dialog.open) { mountUploadChallenge(dialog, state.uploadGeneration); addUploadFiles(initialFiles); return; }
  const path = location.pathname + location.search;
  if (location.pathname.replace(/\/$/, '') !== '/upload') state.uploadReturnPath = path;
  state.uploadOriginPath = path;
  state.uploadRefreshPending = false;
  const targetAlbum = state.album?.owned ? state.album.id : null;
  const actor = state.user?.id ?? null;
  const generation = state.uploadGeneration = (state.uploadGeneration || 0) + 1;
  releaseUploadPreviews(); state.uploadFiles = []; state.uploadResults = []; state.chunkResume = null;
  state.uploadAlbumsLoading = !!(state.user && state.features.albums); state.uploadMetadataLoading = true; state.uploadMetadataFailed = false;
  state.uploadAlbumFailed = false;
  dialog.className = 'upload-panel';
  dialog.classList.toggle('upload-page-panel', location.pathname.replace(/\/$/, '') === '/upload');
  dialog.setAttribute('aria-labelledby', 'upload-title');
  dialog.innerHTML = `
    <div class="upload-panel-header"><h2 id="upload-title">${state.features.video_uploads ? '上传图片或视频' : '上传图片'}</h2><nav class="upload-stepper" aria-label="上传步骤"><span data-upload-step="choose">选择图片</span><span data-upload-step="upload">上传</span><span data-upload-step="complete">获取链接</span></nav><button class="close-button" data-close type="button" aria-label="关闭上传">×</button></div>
    <div class="upload-panel-body">
      <form id="upload-form">
        <section class="upload-status" aria-live="polite">
          <span class="upload-status-icon" aria-hidden="true"></span>
          <h2 id="upload-heading">拖放或粘贴图片到这里上传</h2>
          <p id="upload-status-description"></p>
          <button class="upload-choose button secondary" type="button" id="upload-choose">从设备中选择图片</button>
          <input id="upload-files" class="screen-reader-only" tabindex="-1" aria-label="选择要上传的文件" type="file" accept="${uploadAccept()}" multiple>
          <p id="upload-limits" class="upload-limits"></p>
        </section>
        <div id="upload-queue-summary" class="upload-queue-summary" hidden><span class="upload-batch-count"></span><button class="button secondary small" id="upload-add-more" type="button">＋ 继续添加</button></div>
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
  $('[data-close]', dialog).addEventListener('click', () => closeDialog(dialog));
  $('#upload-choose', dialog).addEventListener('click', () => $('#upload-files', dialog).click());
  $('#upload-add-more', dialog).addEventListener('click', () => $('#upload-files', dialog).click());
  $('#upload-clear', dialog).addEventListener('click', () => { if (state.uploadBusy) return; state.uploadFiles = []; renderUploadFiles(); });
  const input = $('#upload-files', dialog);
  input.addEventListener('change', () => { addUploadFiles([...input.files]); input.value = ''; });
  const panelBody = $('.upload-panel-body', dialog);
  panelBody.addEventListener('dragover', (event) => {
    if ([...(event.dataTransfer?.types || [])].includes('Files')) { event.preventDefault(); panelBody.classList.add('dragover'); }
  });
  panelBody.addEventListener('dragleave', () => panelBody.classList.remove('dragover'));
  panelBody.addEventListener('drop', (event) => {
    if (![...(event.dataTransfer?.types || [])].includes('Files')) return;
    event.preventDefault(); event.stopPropagation(); panelBody.classList.remove('dragover'); addUploadFiles([...event.dataTransfer.files]);
  });
  const metadataContainer = el('div', 'metadata-editor'); $('.upload-options-fields', dialog).append(metadataContainer);
  state.uploadMetadataEditor = mountEditor({ api, el, features: state.features }, metadataContainer);
  state.uploadMetadataEditor.ready.then(() => { if (generation === state.uploadGeneration) { state.uploadMetadataLoading = false; refreshUploadStatus(); } }).catch((error) => { if (generation === state.uploadGeneration) { state.uploadMetadataLoading = false; state.uploadMetadataFailed = true; errorArea($('#upload-form', dialog), error); refreshUploadStatus(); } });
  $('#upload-form', dialog).addEventListener('submit', submitUpload);
  mountRemoteUpload(dialog);
  mountUploadChallenge(dialog, generation);
  $('#upload-resume-cancel', dialog).addEventListener('click', cancelCurrentResume);
  addUploadFiles(initialFiles); document.body.classList.add('upload-open'); showDialog(dialog);
  if (state.uploadAlbumsLoading) {
    try {
      const { items } = await api('/api/albums?scope=mine');
      if (!dialog.open || state.uploadGeneration !== generation || (state.user?.id ?? null) !== actor || !$('#upload-album', dialog)) return;
      const select = $('#upload-album', dialog);
      for (const album of items) { const option = el('option', '', `${album.title} · ${albumPrivacyLabel(album)}`); option.value = album.id; select.append(option); }
      $('#upload-album-field', dialog).hidden = false;
      if (targetAlbum) {
        if (!items.some((album) => album.id === targetAlbum)) throw new Error('当前相册不可用于上传，请关闭后重试。');
        select.value = targetAlbum;
        $('#upload-options', dialog).open = true;
      }
    } catch (error) {
      if (dialog.open && state.uploadGeneration === generation && (state.user?.id ?? null) === actor) {
        state.uploadAlbumFailed = true;
        errorArea($('#upload-form', dialog), new Error(`未能读取相册，请关闭上传面板后重试：${error.message}`));
      }
    } finally {
      if (state.uploadGeneration === generation) { state.uploadAlbumsLoading = false; refreshUploadStatus(); }
    }
  }
}

function renderUploadFiles() {
  const list = $('#upload-list'); if (!list) return;
  if (state.chunkResume && !state.uploadFiles.includes(state.chunkResume.file)) state.chunkResume = null;
  for (const [file, url] of state.previewUrls) {
    if (!state.uploadFiles.includes(file)) { URL.revokeObjectURL(url); state.previewUrls.delete(file); }
  }
  list.replaceChildren();
  state.uploadFiles.forEach((file, index) => {
    const item = el('li', 'upload-queue-item');
    const preview = el('div', 'preview'); preview.append(el('span', 'upload-file-index', String(index + 1).padStart(2, '0')));
    if (uploadFileKind(file) === 'video') { const placeholder = el('span', 'upload-video-preview'); placeholder.append(svgIcon('play'), el('span', '', '视频')); placeholder.setAttribute('aria-label', file.name + ' · 视频'); preview.append(placeholder); }
    else { const photo = el('img', 'upload-file-preview'); if (!state.previewUrls.has(file)) state.previewUrls.set(file, URL.createObjectURL(file)); photo.src = state.previewUrls.get(file); photo.alt = file.name; photo.decoding = 'async'; preview.append(photo); }
    const info = el('div', 'info'); info.append(el('strong', 'upload-file-name', file.name), el('span', 'muted', (uploadFileKind(file) === 'video' ? '视频 · ' : '') + bytes(file.size)));
    $('.upload-file-name', info).title = file.name;
    const remove = makeButton('移除', 'ghost small remove', () => {
      const restoreFocus = document.activeElement === remove; state.uploadFiles.splice(index, 1); renderUploadFiles();
      if (restoreFocus) { const remaining = $$('#upload-list .remove'); (remaining[Math.min(index, remaining.length - 1)] || $('#upload-choose'))?.focus({ preventScroll: true }); }
    }); remove.setAttribute('aria-label', `移除文件：${file.name}`); remove.disabled = state.uploadBusy;
    item.append(preview, info, remove); list.append(item);
  });
  refreshUploadStatus();
}

function xhrUpload(formData, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest(); xhr.open('POST', '/api/images');
    xhr.setRequestHeader('X-CSRF-Token', state.csrf); xhr.setRequestHeader('Accept', 'application/json'); xhr.responseType = 'json';
    xhr.upload.addEventListener('progress', (event) => { if (event.lengthComputable) onProgress(Math.round(event.loaded * 100 / event.total)); });
    xhr.addEventListener('load', () => {
      const data = xhr.response;
      if (xhr.status >= 200 && xhr.status < 300 && data) { invalidateViewCache(); resolve(data); }
      else { if (xhr.status === 451) requestAccessConsent(); reject(new ApiError(data?.error?.message || `上传失败（${xhr.status}）`, xhr.status)); }
    });
    xhr.addEventListener('error', () => reject(new Error('上传连接中断，请重试。')));
    xhr.send(formData);
  });
}

function mountRemoteUpload(dialog) {
  if (!state.features.remote_uploads) return;
  const details = el('details', 'upload-url-section'); details.id = 'upload-url-section';
  const summary = el('summary', '', '从网址上传'); details.append(summary);
  const form = el('form', 'upload-url-form'); form.id = 'upload-url-form';
  const field = el('div', 'field'); const label = el('label', '', '图片网址'); label.htmlFor = 'upload-url-input';
  const input = el('input'); input.id = 'upload-url-input'; input.name = 'url'; input.type = 'url'; input.required = true; input.maxLength = 2048; input.autocomplete = 'url'; input.placeholder = 'https://example.com/image.jpg'; field.append(label, input);
  const hint = el('p', 'muted form-hint', '仅支持可公开访问的 HTTP 或 HTTPS 图片地址。标题、相册和可见范围沿用上方的本批上传选项。');
  const error = el('div', 'error-box'); error.dataset.error = ''; error.hidden = true; error.setAttribute('role', 'alert');
  const status = el('p', 'muted form-hint'); status.id = 'upload-url-status'; status.setAttribute('role', 'status');
  const submit = el('button', 'button primary', '上传网址图片'); submit.id = 'upload-url-submit'; submit.type = 'submit';
  form.append(field, hint, error, status, submit); details.append(form); $('#upload-results', dialog).before(details);
  dialog.classList.add('has-remote-upload');
  details.addEventListener('toggle', () => { refreshUploadStatus(); });
  form.addEventListener('submit', submitRemoteUpload);
}

async function submitRemoteUpload(event) {
  event.preventDefault();
  const form = event.currentTarget; const dialog = $('#upload-dialog'); const fileForm = $('#upload-form', dialog);
  if (state.uploadBusy || state.uploadAlbumsLoading || state.uploadAlbumFailed || state.uploadMetadataLoading || state.uploadMetadataFailed || !canUpload()) return;
  if (!form.reportValidity() || !fileForm.reportValidity()) return;
  $('[data-error]', form).hidden = true;
  const actor = state.user?.id ?? null; const generation = state.uploadGeneration;
  let payload;
  try {
    const url = new URL(form.elements.url.value.trim());
    if (!['http:', 'https:'].includes(url.protocol)) throw new Error('请填写 HTTP 或 HTTPS 图片网址。');
    payload = Object.fromEntries(new FormData(fileForm)); delete payload.tags; delete payload.category_id;
    Object.assign(payload, state.uploadMetadataEditor?.read() || {}, uploadMediaValues(fileForm), { url: url.href });
    if (!payload.album_id) delete payload.album_id;
  } catch (error) { errorArea(form, error); return; }
  const controls = $$('input,select,textarea,button', dialog).map((node) => [node, node.disabled]);
  state.uploadBusy = true; state.uploadSource = 'url';
  for (const [node] of controls) node.disabled = true;
  $('#upload-url-status', form).textContent = '正在获取图片并生成预览…';
  refreshUploadStatus();
  try {
    const captchaToken = await requestUploadCaptchaToken(); if (captchaToken) payload.captcha_token = captchaToken;
    if (!dialog.open || generation !== state.uploadGeneration || (state.user?.id ?? null) !== actor) return;
    const result = await api('/api/images/from-url', { method: 'POST', body: payload });
    if (!dialog.open || generation !== state.uploadGeneration || (state.user?.id ?? null) !== actor) return;
    state.uploadResults = result.items || [];
    Object.entries(result.delete_tokens || {}).forEach(([id, token]) => state.deleteTokens.set(id, token));
    renderUploadResults(result); state.uploadRefreshPending = true; form.reset();
    $('#upload-url-status', form).textContent = '网址图片已上传，下方可取得分享与嵌入代码。';
    notify('网址图片上传完成');
  } catch (error) {
    if (form.isConnected && generation === state.uploadGeneration) { errorArea(form, error); $('#upload-url-status', form).textContent = '网址图片未上传，请检查地址后重试。'; }
  } finally {
    state.uploadChallenge?.reset(); state.uploadBusy = false; state.uploadSource = null;
    for (const [node, disabled] of controls) if (node.isConnected) node.disabled = disabled;
    refreshUploadStatus();
  }
}

async function submitUpload(event) {
  event.preventDefault(); const form = event.currentTarget;
  if (state.uploadBusy || state.uploadAlbumsLoading || state.uploadAlbumFailed || state.uploadMetadataLoading || state.uploadMetadataFailed) return;
  $('[data-error]', form).hidden = true;
  if (!state.uploadFiles.length) { errorArea(form, new Error('请先选择至少一个文件。')); return; }
  if (state.uploadFiles.length > state.limits.max_batch) { errorArea(form, new Error(`每批最多上传 ${state.limits.max_batch} 个文件。`)); return; }
  const oversized = state.uploadFiles.find((file) => file.size > state.limits.max_upload_bytes);
  if (oversized) { errorArea(form, new Error(`“${oversized.name}”超过单张大小上限。`)); return; }
  const data = new FormData(form); state.uploadFiles.forEach((file) => data.append('files[]', file));
  for (const [key, value] of Object.entries(uploadMediaValues(form))) data.set(key, String(value));
  if (!data.get('album_id')) data.delete('album_id');
  data.delete('tags'); data.delete('category_id');
  try { const metadata = state.uploadMetadataEditor?.read() || {}; if (metadata.tags?.length) metadata.tags.forEach((tag) => data.append('tags[]', tag)); if (metadata.category_id) data.set('category_id', metadata.category_id); } catch (error) { errorArea(form, error); return; }
  state.uploadBusy = true; state.uploadSource = 'files';
  $$('input,select,textarea,button,summary', form).forEach((node) => { if ('disabled' in node) node.disabled = true; });
  const progress = $('#upload-progress', form); $('.progress-fill', progress).style.width = '0%'; progress.hidden = false; progress.setAttribute('aria-valuenow', '0'); progress.setAttribute('aria-valuetext', '正在传输文件'); progress.classList.remove('is-processing'); $('#upload-status', form).textContent = '正在上传 0%';
  refreshUploadStatus();
  try {
    let announced = 0;
    const onProgress = (value) => {
      const percent = Math.max(0, Math.min(100, Math.round(Number(value) || 0)));
      $('.progress-fill', progress).style.width = `${percent}%`; progress.classList.toggle('is-processing', percent === 100);
      if (percent < 100) { progress.setAttribute('aria-valuenow', String(percent)); progress.setAttribute('aria-valuetext', `已传输 ${percent}%`); }
      else { progress.removeAttribute('aria-valuenow'); progress.setAttribute('aria-valuetext', '文件已传输，正在生成预览'); }
      const step = percent === 100 ? 100 : Math.floor(percent / 10) * 10;
      if (step !== announced) { announced = step; $('#upload-status', form).textContent = step < 100 ? `正在上传 ${step}%` : '传输完成，正在生成预览…'; }
    };
    const file = state.uploadFiles[0];
    const chunked = state.uploadFiles.length === 1 && canResumeUpload(state, file);
    if (!chunked) { const captchaToken = await requestUploadCaptchaToken(); if (captchaToken) data.set('captcha_token', captchaToken); }
    const result = chunked ? await resumableUpload(chunkContext(file), file, data, onProgress) : await xhrUpload(data, onProgress);
    progress.setAttribute('aria-valuenow', '100'); progress.setAttribute('aria-valuetext', '上传完成'); progress.classList.remove('is-processing');
    state.uploadResults = result.items || [];
    Object.entries(result.delete_tokens || {}).forEach(([id, token]) => state.deleteTokens.set(id, token));
    state.uploadFiles = []; renderUploadFiles(); renderUploadResults(result);
    state.uploadRefreshPending = true;
    $('#upload-status', form).textContent = `已完成 ${state.uploadResults.length} 个文件上传`;
    notify('上传完成');
  } catch (error) {
    progress.classList.remove('is-processing'); progress.setAttribute('aria-valuetext', '上传已暂停或未完成，请查看提示');
    errorArea(form, error); $('#upload-status', form).textContent = state.chunkResume ? '上传暂停，分片进度已保留。再次点击上传可继续。' : '上传未完成，请检查后重试。';
  } finally {
    state.uploadChallenge?.reset(); state.uploadBusy = false;
    $$('input,select,textarea,button', form).forEach((node) => { node.disabled = false; });
    refreshUploadStatus();
  }
}

function mountUploadChallenge(dialog, generation, force = false) {
  const version = state.routeVersion;
  if (!force && state.uploadChallengeGeneration === generation && state.uploadChallengeVersion === version && state.uploadChallengeReady) return state.uploadChallengeReady;
  const attempt = state.uploadChallengeAttempt = (state.uploadChallengeAttempt || 0) + 1;
  state.uploadChallenge?.destroy(); state.uploadChallenge = null; state.uploadChallengeError = null; state.uploadChallengeVersion = version; state.uploadChallengeGeneration = generation;
  const slot = $('#upload-challenge', dialog); slot.replaceChildren();
  const active = () => state.uploadGeneration === generation && state.uploadChallengeVersion === version && state.routeVersion === version && state.uploadChallengeAttempt === attempt && slot.isConnected;
  state.uploadChallengeReady = mountChallenge(uiContext(), slot, 'upload').then(value => {
    if (!active()) { value.destroy(); return null; } state.uploadChallenge = value;
    if (force) { slot.tabIndex = -1; slot.focus({ preventScroll: true }); } return value;
  }).catch(error => {
    if (!active()) return null;
    state.uploadChallengeError = error; if (dialog.open) errorArea($('#upload-form', dialog), error);
    const retry = makeButton('重新加载安全验证', 'secondary small', () => {
      if (state.uploadBusy || !active()) return; retry.disabled = true;
      const errorBox = $('[data-error]', dialog); if (errorBox?.textContent === error.message) errorBox.hidden = true;
      mountUploadChallenge(dialog, generation, true);
    }); slot.append(retry); return null;
  });
  return state.uploadChallengeReady;
}
async function requestUploadCaptchaToken() {
  const challenge = await state.uploadChallengeReady;
  if (state.uploadChallengeError) throw state.uploadChallengeError;
  return challenge ? await challenge.token() : '';
}
function chunkContext(file) {
  return { state, api, requestCaptchaToken: requestUploadCaptchaToken, onResumeChanged: (record) => { state.chunkResume = record ? { ...record, file } : null; refreshUploadStatus(); }, onStatus: (message) => { const status = $('#upload-status'); if (status) status.textContent = message; } };
}
async function cancelCurrentResume() {
  const record = state.chunkResume; const form = $('#upload-form'); if (!record || state.uploadBusy || record.user_id !== state.user?.id) return;
  const controls = $$('input,select,textarea,button', $('#upload-dialog')).map((node) => [node, node.disabled]);
  state.uploadBusy = true; for (const [node] of controls) node.disabled = true; refreshUploadStatus();
  try { await cancelResumableUpload(chunkContext(record.file), record); notify('分片进度已取消，当前文件仍可重新上传。'); $('#upload-status', form).textContent = '可重新上传当前文件。'; }
  catch (error) { if (form.isConnected) errorArea(form, error); }
  finally { state.uploadBusy = false; for (const [node, disabled] of controls) if (node.isConnected) node.disabled = disabled; refreshUploadStatus(); }
}

function renderUploadResults(result) {
  const root = $('#upload-results'); root.replaceChildren();
  const images = result.items || [];
  if (!images.length) return;
  const queue = el('ul', 'upload-queue upload-results-queue');
  for (const image of images) {
    const item = el('li', 'upload-queue-item completed'); const preview = el('div', 'preview');
    const pendingGuest = image.moderation_status && image.moderation_status !== 'approved' && !image.owned;
    const photo = el('img'); if (!pendingGuest) { photo.src = image.thumb_url || (isVideoMedia(image) ? image.medium_url : image.url); photo.alt = image.title || image.filename; preview.append(photo); } else preview.append(el('span', 'muted', '等待审核'));
    const info = el('div', 'info'); info.append(el('strong', '', image.title || image.filename), el('span', 'muted', `${isVideoMedia(image) ? '视频 · ' : ''}${image.width} × ${image.height} · ${bytes(image.size)}`));
    const view = makeButton(isVideoMedia(image) ? '查看视频' : '查看图片', 'ghost small', () => { closeDialog($('#upload-dialog')); navigate(imageViewerPath(image)); });
    if (image.moderation_status && image.moderation_status !== 'approved') info.append(el('p', 'muted form-hint upload-moderation-status', image.moderation_status === 'pending' ? '待审核 · 审核通过后才会公开' : '未通过审核'));
    if (image.duplicate_reused) info.append(el('p', 'muted form-hint', '已找到相同的本人图片，复用原记录。'));
    item.append(preview, info); if (!pendingGuest) item.append(view);
    const token = result.delete_tokens?.[image.id];
    if (token) {
      const credential = el('div', 'notice upload-delete-credential');
      credential.append(el('strong', '', '请保存一次性删除凭据'), el('code', 'secret-output', `${image.id}:${token}`), makeButton('复制删除凭据', 'secondary small', () => copyText(`${image.id}:${token}`)));
      if (/^[a-f0-9]{48}$/.test(token)) { const deleteURL = new URL('/image/' + image.id + '/delete/' + token, location.origin).href; credential.append(makeButton('复制删除链接', 'secondary small', () => copyText(deleteURL)), el('p', 'muted form-hint', '删除链接可直接打开确认页，请勿公开分享。')); }
      item.append(credential);
    }
    queue.append(item);
  }
  const done = el('div', 'upload-completed-heading'); done.append(el('h3', '', `上传完成 · ${images.length} 个文件`), makeButton('继续上传', 'secondary small', () => $('#upload-files').click()));
  root.append(done, queue);
  if (state.user && state.features.albums) {
    const organize = el('section', 'upload-result-organize'); organize.id = 'upload-result-organize';
    organize.append(el('span', 'upload-organize-caption', '添加到相册'));
    const actions = el('div', 'action-row'); const ids = images.map((image) => image.id);
    const create = makeButton('创建相册并添加', 'secondary', () => openAlbumForm(null, { imageIds: ids, onSuccess: ({ album }) => finishUploadNavigation('/album/' + album.id) })); create.id = 'upload-create-album';
    const move = makeButton('移动到已有相册', 'secondary', () => openBulkDialog('move', { ids, onSuccess: (_, payload) => finishUploadNavigation(payload.album_id ? '/album/' + payload.album_id : profilePath(state.user.username)) })); move.id = 'upload-move-album';
    actions.append(create, move, makeButton('查看我的图片', 'ghost', () => finishUploadNavigation(profilePath(state.user.username)))); organize.append(actions); root.append(organize);
  }
  const mixedMedia = images.some(isVideoMedia);
  const codeBox = el('section', 'upload-result-codes'); const heading = el('h3', '', '嵌入代码');
  const select = el('select'); select.id = 'upload-code-format'; select.setAttribute('aria-label', '嵌入代码格式');
  for (const [value, label] of [['direct', mixedMedia ? '文件直链' : '图片直链'], ['viewer', mixedMedia ? '文件页面' : '图片页面'], ['markdown', 'Markdown'], ['html', 'HTML'], ['bbcode', 'BBCode']]) {
    const option = el('option', '', label); option.value = value; select.append(option);
  }
  const output = el('textarea', 'code-output'); output.id = 'upload-code-output'; output.readOnly = true; output.rows = Math.min(8, images.length + 1); output.setAttribute('aria-label', '本批媒体的嵌入代码');
  const title = (image) => (image.title || image.filename || '图片').replace(/[\[\]<>"'\r\n]/g, '');
  const update = () => {
    output.value = images.map((image) => {
      if (select.value === 'viewer') return image.url_viewer;
      if (select.value === 'markdown') return markdownCode(image);
      if (select.value === 'html') return htmlCode(image);
      if (select.value === 'bbcode') return bbCode(image);
      return image.url;
    }).join('\n');
  };
  const preferredFormat = preferences.getCopyFormat();
  select.value = preferredFormat === 'url' ? 'direct' : preferredFormat;
  select.addEventListener('change', update); update();
  const tools = el('div', 'upload-code-tools'); tools.append(select, makeButton('复制代码', 'primary', () => copyText(output.value)));
  codeBox.append(heading, tools, output);
  codeBox.append(el('p', 'muted form-hint', '分享链接仍遵守图片和相册的访问权限，私密链接不会授予他人权限。'));
  if (images.some((image) => image.moderation_status && image.moderation_status !== 'approved')) codeBox.append(el('p', 'notice', '本批包含待审核图片，审核通过前分享链接不会公开显示内容。'));
  const organize = $('#upload-result-organize', root);
  if (organize) root.insertBefore(codeBox, organize); else root.append(codeBox);
}

function finishUploadNavigation(path) {
  state.uploadRefreshPending = false; closeDialog($('#upload-dialog')); navigate(path);
}

async function openBulkDialog(action, options = {}) {
  const ids = [...(options.ids || state.selected)]; if (!ids.length || !state.user) return;
  let dialog = $('#bulk-dialog');
  if (!dialog) { dialog = el('dialog', 'modal'); dialog.id = 'bulk-dialog'; dialog.setAttribute('aria-labelledby', 'bulk-title'); document.body.append(dialog); bindDialogBackdrop(dialog); }
  const titles = { move: '移动到相册', visibility: '调整可见范围', delete: '删除所选图片' };
  const body = action === 'move' ? '<div class="field"><label for="bulk-target-album">目标相册</label><select id="bulk-target-album" name="album_id"><option value="">不属于相册</option></select></div><p class="muted form-hint">移出私密或仅链接相册后，会保留图片原有的访问限制。需要公开时，请另行调整可见范围。</p>' : action === 'visibility' ? '<div class="field"><label for="bulk-target-visibility">可见范围</label><select id="bulk-target-visibility" name="visibility"><option value="unlisted">仅链接可见</option><option value="private">私密 · 仅自己可见</option><option value="public">公开 · 可在图库发现</option></select></div><p class="muted form-hint">图片仍受所在相册权限约束，调整为公开不会解除私密相册限制。</p>' : '<div class="notice">此操作会永久删除所选图片及其预览文件，无法撤销。</div>';
  dialogFrame(dialog, `${titles[action]} · ${ids.length} 张`, `<form id="bulk-action-form">${body}<div class="error-box" data-error hidden></div><div class="form-actions"><button class="button ${action === 'delete' ? 'danger' : 'primary'}" id="bulk-confirm" type="submit">${action === 'delete' ? '确认永久删除' : '确认'}</button></div></form>`);
  $('h2', dialog).id = 'bulk-title'; const form = $('#bulk-action-form'); const actor = state.user?.id;
  form.addEventListener('submit', async (event) => {
    event.preventDefault(); const payload = { action, ids };
    if (action === 'move') payload.album_id = $('#bulk-target-album').value || null;
    if (action === 'visibility') payload.visibility = $('#bulk-target-visibility').value;
    setBusy(form, true); $('[data-error]', form).hidden = true;
    try {
      const result = await api('/api/images/bulk', { method: 'POST', body: payload });
      if (state.user?.id !== actor) return;
      closeDialog(dialog); if (!options.ids) state.selected.clear(); notify(`${result.count} 张图片已${action === 'delete' ? '删除' : action === 'move' ? '整理' : '更新'}`);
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
    <div class="field"><label for="album-parent">上级相册</label><select id="album-parent" name="parent_id"><option value="">无 · 顶层相册</option></select><small class="muted">子相册同时遵守上级相册的访问限制。</small></div>
    <div class="field album-password-fields"><label for="album-password">${album ? '设置新相册密码' : '相册密码（可选）'}</label><input id="album-password" name="password" type="password" minlength="8" maxlength="256" autocomplete="new-password"><small class="muted">至少 8 个字符。${album ? '留空保留现有设置。' : '留空不设置密码。'}</small></div>
    ${album?.password_protected ? '<label class="settings-checkbox"><input id="album-password-clear" type="checkbox">移除当前相册密码</label>' : ''}
    ${album ? '<div class="field"><label for="album-cover">封面图片</label><select id="album-cover" name="cover_image_id"><option value="">自动选取可见图片</option></select></div>' : ''}
    <p class="muted form-hint">图片和子相册同时遵守自身、相册密码及上级相册的访问权限。</p>
    <div class="error-box" data-error hidden></div><div class="form-actions"><button type="submit" class="button primary">${album ? '保存修改' : '创建相册'}</button></div></form>`);
  $('h2', dialog).id = 'album-form-title'; const form = $('#album-form');
  if (album) {
    $('#album-title', form).value = album.title; $('#album-description', form).value = album.description || ''; $('#album-visibility', form).value = album.visibility;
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
      const select = $('#album-cover', form); const images = covers.items || [];
      for (const image of images) { const option = el('option', '', image.title || image.filename); option.value = image.id; select.append(option); }
      if (album.cover_image_id && !images.some((image) => image.id === album.cover_image_id)) { const option = el('option', '', '当前封面'); option.value = album.cover_image_id; select.append(option); }
      select.value = album.cover_image_id || '';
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

async function openKeys() {
  if (!state.features.api_keys) return;
  if (!state.user) { openAuth(); return; }
  const dialog = $('#keys-dialog');
  dialogFrame(dialog, 'API 密钥', `<p class="muted">为不同工具分别创建密钥。密钥只展示一次，撤销后立即失效。</p>
    <form id="key-form"><div class="field"><label for="key-name">密钥名称</label><input id="key-name" name="name" required maxlength="80" placeholder="例如：ShareX / 本地脚本"></div><div class="error-box" data-error hidden></div><div class="form-actions"><button class="button primary" type="submit">创建密钥</button></div></form>
    <div id="key-secret"></div><div id="key-list" class="key-list"></div>
    <div class="notice">${state.features.api_v1 ? '兼容上传入口：POST /api/1/upload，支持 multipart 文件或 Base64 source，使用 X-API-Key 或 key 凭据；format=json、txt 或 redirect。不支持远程 URL 来源。' : '使用 Authorization: Bearer 密钥 调用 /api/images。兼容上传 API v1 模块当前已关闭。'}</div>`);
  $('h2', dialog).id = 'keys-title'; showDialog(dialog);
  const form = $('#key-form');
  form.addEventListener('submit', async (event) => {
    event.preventDefault(); setBusy(form, true); $('[data-error]', form).hidden = true;
    try {
      const data = await api('/api/keys', { method: 'POST', body: Object.fromEntries(new FormData(form)) });
      const secret = $('#key-secret'); secret.replaceChildren(); const box = el('div', 'success-box'); box.append(el('strong', '', '请立即保存，此密钥不会再次展示。'), el('code', 'secret-output', data.key), makeButton('复制密钥', 'secondary small', () => copyText(data.key))); secret.append(box);
      form.reset(); await loadKeys(); notify('密钥已创建');
    } catch (error) { errorArea(form, error); }
    finally { setBusy(form, false); }
  }); await loadKeys();
}

async function loadKeys() {
  const list = $('#key-list'); if (!list) return;
  try {
    const { items } = await api('/api/keys'); list.replaceChildren(el('h3', '', '现有密钥'));
    if (!items.length) { list.append(el('p', 'muted', '尚未创建任何密钥。')); return; }
    items.forEach((key) => {
      const row = el('div', 'key-item'); const copy = el('div'); copy.append(el('strong', '', key.name), el('span', 'muted', dateText(key.created_at)));
      row.append(copy, makeButton('撤销', 'danger small', async () => {
        if (!confirm('确定撤销此密钥？使用此密钥的工具将无法继续上传。')) return;
        try { await api(`/api/keys/${key.id}`, { method: 'DELETE', body: {} }); $('#key-secret').replaceChildren(); await loadKeys(); notify('密钥已撤销'); }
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
      const menu = el('div', 'account-menu-content'); menu.append(routeLink(t('个人主页'), profilePath(state.user.username)), routeLink(t('我的图片'), '/mine'));
      if (state.features.albums) menu.append(routeLink(t('我的相册'), '/albums'));
      menu.append(routeLink(t('账户设置'), '/settings/profile'));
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
function cloneGalleryContext(context) {
  return context ? { ...context, query: new URLSearchParams(context.query), pageMap: new Map(context.pageMap), pending: new Map(), notify: null } : null;
}
function listingImagePath(path) { return canonicalPath(path.split('?')[0], state.site).match(/^\/image\/([a-f0-9]{20})$/)?.[1] || null; }
function openListingViewer(path, opener = null, { pushHistory = true } = {}) {
  if (state.listingViewer) return showListingImage(path);
  const id = listingImagePath(path); if (!id) return navigate(path);
  const originPath = !pushHistory && history.state?.originPath ? history.state.originPath : location.pathname + location.search;
  const dialog = el('dialog', 'listing-viewer'); dialog.id = 'listing-viewer'; dialog.setAttribute('aria-label', '图片预览');
  const saved = { dialog, originPath, title: document.title, album: state.album, items: [...state.galleryItems],
    context: state.galleryContext, scroll: scrollY, opener: opener || document.activeElement, dirty: false, generation: 0 };
  state.listingViewer = saved; state.imageReturnPath = originPath; state.galleryContext = cloneGalleryContext(state.galleryContext);
  state.listingObserver?.disconnect();
  document.body.append(dialog); document.body.classList.add('listing-viewer-open');
  dialog.addEventListener('cancel', event => { event.preventDefault(); closeListingViewer(); });
  dialog.addEventListener('click', event => { if (event.target === dialog) { const r = dialog.getBoundingClientRect(); if (event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom) closeListingViewer(); } });
  if (pushHistory) history.pushState({ listingViewer: true, originPath }, '', navigationPath(path));
  dialog.showModal(); return showListingImage(path, { replaceHistory: false });
}
async function showListingImage(path, { replaceHistory = true } = {}) {
  const saved = state.listingViewer; const id = listingImagePath(path); if (!saved || !id) return;
  const generation = ++saved.generation;
  state.currentImage = null;
  state.viewerCleanup?.(); state.viewerCleanup = null; state.panoramaCleanup?.(); state.panoramaCleanup = null;
  state.routeController?.abort(); state.routeController = new AbortController();
  if (replaceHistory) history.replaceState({ listingViewer: true, originPath: saved.originPath }, '', navigationPath(path));
  try { await renderImagePage(id, state.routeVersion, saved.dialog); if (state.listingViewer === saved && generation === saved.generation) applyLanguage(saved.dialog, currentLanguage()); }
  catch (error) {
    if (error.name !== 'AbortError' && state.listingViewer === saved && generation === saved.generation) {
      const box = el('div', 'empty-state'); box.append(el('p', '', error.message || '图片暂时无法读取'), makeButton('返回图库', 'secondary', () => closeListingViewer())); saved.dialog.replaceChildren(box);
    }
  }
}
function restoreListingScroll(saved) {
  saved.opener?.isConnected && saved.opener.focus?.({ preventScroll: true });
  scrollTo({ top: saved.scroll, behavior: 'auto' });
  requestAnimationFrame(() => { if (!state.listingViewer) scrollTo({ top: saved.scroll, behavior: 'auto' }); });
}
function closeListingViewer({ fromHistory = false, skipHistory = false, discard = false } = {}) {
  const saved = state.listingViewer; if (!saved) return;
  state.listingViewer = null; saved.generation++;
  state.viewerCleanup?.(); state.viewerCleanup = null; state.panoramaCleanup?.(); state.panoramaCleanup = null;
  state.routeController?.abort(); state.routeController = new AbortController(); state.viewerNavigationBusy = false;
  stopVideos(saved.dialog);
  saved.dialog.close(); saved.dialog.remove(); document.body.classList.remove('listing-viewer-open');
  state.currentImage = null;
  if (discard) { state.pendingViewerPop = null; $('#view').replaceChildren(); state.galleryItems = []; state.galleryContext = null; state.album = null; return; }
  state.album = saved.album; state.galleryItems = saved.items; state.galleryContext = saved.dirty ? null : saved.context; document.title = saved.title;
  if (!fromHistory && !skipHistory) { state.pendingViewerPop = saved; history.back(); }
  else if (!skipHistory && saved.dirty) { routeRestoreScroll = saved.scroll; renderRoute().catch(handlePageError); }
  if (!saved.dirty) { restoreListingScroll(saved); const more = $('#gallery-load-more'); if (more && !more.disabled) state.listingObserver?.observe(more); }
}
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
  state.sort = ['recent', 'oldest', 'name', 'largest'].includes(query.get('sort')) ? query.get('sort') : 'recent';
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
  if (state.site.private && !state.user && !image && !album && !authMode && !accountMailMode && path !== '/account/two-factor' && path !== '/consent') {
    history.replaceState({}, '', '/login' + (path === '/' ? '' : '?next=' + encodeURIComponent(path + location.search)));
    return renderRoute();
  }
  const consentExempt = path === '/consent' || Boolean(authMode || accountMailMode) || path === '/account/two-factor' || /^\/manage(?:\/|$)/.test(path);
  if (state.site.consent?.enabled === true && state.site.consent.accepted !== true && !consentExempt) {
    navigate('/consent?next=' + encodeURIComponent(safeReturnPath(path + location.search)), { replace: true }); return;
  }
  document.body.classList.toggle('page-auth', Boolean(authMode || accountMailMode) || path === '/account/two-factor'); document.body.classList.toggle('page-upload', path === '/upload');
  document.body.classList.toggle('page-viewer', path.startsWith('/image/'));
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
    if (version !== state.routeVersion) return; state.album = result.album; shellNav.updateActive();
    if (result.album.locked) { renderAlbumUnlock(result.album, version); return; }
    await renderGallery(version, { album: result.album }); return;
  }
  if (path === '/mine' || path === '/albums') {
    if (!state.user) { navigate('/login?next=' + encodeURIComponent(path), { replace: true }); return; }
    navigate(profilePath(state.user.username, path === '/albums') + location.search, { replace: true }); return;
  }
  const profile = path.match(/^\/user\/([A-Za-z0-9_-]{3,32})(\/albums)?$/);
  if (profile) { await renderUserPage(profile[1], Boolean(profile[2]), version); return; }
  if (path === '/settings/media') { await renderMediaSettings(version); return; }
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
    if (['/manage/branding', '/manage/pages', '/manage/pages-editor', '/manage/consent', '/manage/abuse', '/manage/network', '/manage/routes', '/manage/display'].includes(path)) {
      await renderSharedAdministration(path, version); return;
    }
    const { mountManagement } = await import('./management-ui.js'); if (version !== state.routeVersion) return;
    siteTitle('内容管理'); await mountManagement(uiContext(), $('#view'), path);
    if (version === state.routeVersion) augmentManagementNavigation(path);
    if (path === '/manage/settings' && state.user?.role === 'admin' && version === state.routeVersion) { const { mountAdminFree } = await import('./admin-free-ui.js'); if (version === state.routeVersion) await mountAdminFree(uiContext(), $('#view')); } return;
  }
  const page = path.match(/^\/page\/([A-Za-z0-9_-]+)$/); if (page) { await renderPublicPage(page[1], version); return; }
  if (path === '/explore/tags' || path === '/explore/categories') { await renderTaxonomyIndex(path.endsWith('/tags') ? 'tags' : 'categories', version); return; }
  if (path === '/explore/albums') { await renderAlbumsPage(version, false); return; }
  if (['/api-v1', '/settings/api'].includes(path)) { renderApiPage(); return; }
  if (path === '/plugin') { await renderPluginPage(version); return; }
  if (['/modules', '/settings/modules'].includes(path)) { renderModules(); const box = el('div', 'content-width settings-content'); box.append(...$('#view').childNodes); $('#view').append(box); siteTitle('功能模块'); return; }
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
  if (user.owned) {
    const actions = el('div', 'profile-actions'); actions.append(routeLink('编辑资料', '/settings/profile', 'button secondary small'));
    if (state.features.albums) actions.append(makeButton('创建相册', 'secondary small', () => openAlbumForm()));
    aside.append(actions);
  }
  const coverUrl = safeProfileMedia(user.cover_url); if (coverUrl) { const cover = el('div', 'profile-cover'); const image = el('img'); image.src = coverUrl; image.alt = ''; cover.append(image); view.append(cover); }
  header.append(avatar, credentials, aside); view.append(header);
  if (albums) await renderAlbumsPage(version, false, user);
  else await renderGallery(version, { append: true, profile: user });
}
function settingsFrame(mode) {
  const bar = el('div', 'top-sub-bar'); const header = el('div', 'content-width listing-header settings-header');
  header.append(el('h1', '', '设置'));
  const tabs = el('nav', 'listing-tabs settings-tabs'); tabs.setAttribute('aria-label', '账户设置');
  const pages = [['profile', '个人资料', '/settings/profile'], ['password', '密码', '/settings/password'], ['media', '展示与上传', '/settings/media']];
  if (state.features.github_login) pages.push(['connections', '关联账户', '/settings/connections']);
  if (state.features.two_factor) pages.push(['security', '安全', '/settings/security']);
  if (state.features.api_keys) pages.push(['api', 'API 密钥', '/settings/api']);
  for (const [key, text, path] of pages) { const link = routeLink(text, path, mode === key ? 'active' : ''); if (mode === key) link.setAttribute('aria-current', 'page'); tabs.append(link); }
  header.append(tabs); if (state.user) header.append(routeLink('返回个人主页', profilePath(state.user.username), 'settings-return'));
  bar.append(header); const body = el('section', 'content-width account-settings-content'); $('#view').replaceChildren(bar, body); return body;
}
async function renderAccountSettings(mode, version) {
  if (!state.features.accounts) { renderDisabled('账号功能已关闭'); return; }
  if (!state.user) { navigate('/login?next=' + encodeURIComponent(location.pathname), { replace: true }); return; }
  const body = settingsFrame(mode); const actor = state.user.id; siteTitle(mode === 'password' ? '修改密码' : '个人资料');
  if (mode === 'profile') {
    body.append(el('div', 'loading', '正在读取个人资料…'));
    const { profile } = await api('/api/account/profile', { signal: state.routeController.signal }); if (version !== state.routeVersion) return;
    body.innerHTML = `<form id="profile-form" class="account-settings-form">
      <div class="settings-identity"><span class="profile-avatar settings-avatar" aria-hidden="true"></span><div><strong id="settings-username"></strong><p class="muted" id="settings-email"></p><p class="muted form-hint">可在下方修改用户名和登录邮箱。</p></div></div>
      <div class="field"><label for="profile-display-name">显示名称</label><input id="profile-display-name" name="display_name" maxlength="80" autocomplete="name" placeholder="留空则显示用户名"><span class="muted form-hint">显示在个人主页和图片作者处。</span></div>
      <div class="field"><label for="profile-website">个人网站</label><input id="profile-website" name="website" type="url" maxlength="2048" placeholder="https://example.com" autocomplete="url"></div>
      <div class="field"><label for="profile-bio">简介</label><textarea id="profile-bio" name="bio" rows="4" maxlength="1000" placeholder="简单介绍一下自己"></textarea></div>
      <div class="error-box" data-error role="alert" hidden></div>
      <div class="settings-save-bar"><button class="button primary" id="profile-save" type="submit">保存修改</button></div>
    </form>`;
    const form = $('#profile-form', body); $('#settings-username', form).textContent = '@' + profile.username; $('#settings-email', form).textContent = profile.email;
    $('.settings-avatar', form).replaceChildren(avatarNode(profile, 'settings-avatar-content'));
    for (const key of ['display_name', 'website', 'bio']) form.elements.namedItem(key).value = profile[key] || '';
    form.addEventListener('submit', async (event) => {
      event.preventDefault(); if (!form.reportValidity() || state.user?.id !== actor) return;
      setBusy(form, true); $('[data-error]', form).hidden = true;
      try {
        const payload = Object.fromEntries(new FormData(form));
        const result = await api('/api/account/profile', { method: 'PATCH', body: payload });
        if (state.user?.id !== actor) return; if (result.user) state.user = result.user; updateAccount();
        if (form.isConnected) { $('.settings-avatar', form).replaceChildren(avatarNode(state.user, 'settings-avatar-content')); notify('个人资料已保存'); }
      } catch (error) { if (form.isConnected) errorArea(form, error); }
      finally { if (form.isConnected) setBusy(form, false); }
    });
    mountAccountIdentity({ ...uiContext(), onIdentityUpdate: result => { if (state.user?.id !== actor || !form.isConnected) return; $('#settings-username', form).textContent = '@' + (result.profile?.username || state.user.username); $('#settings-email', form).textContent = result.profile?.email || profile.email; } }, body, profile, version).catch(error => { if (version === state.routeVersion && error.name !== 'AbortError') notify(error.message, 'error'); });
    if (state.features.tags) { const { mountEntityTags } = await import('./search-ui.js'); if (version === state.routeVersion) await mountEntityTags(uiContext(), body, 'account', actor); }
    if (state.features.profile_media) mountProfileMedia({ ...uiContext(), onUpdate: (result) => { if (state.user?.id !== actor) return; if (result.user) state.user = result.user; updateAccount(); $('.settings-avatar', form)?.replaceChildren(avatarNode(result.profile || state.user, 'settings-avatar-content')); } }, body, profile);
    return;
  }
  body.innerHTML = `<form id="password-form" class="account-settings-form">
    <p class="settings-intro muted">修改后，其他浏览器中的登录会话会退出，当前浏览器继续保持登录。</p>
    <div class="field"><label for="current-password">当前密码</label><input id="current-password" name="current_password" type="password" autocomplete="current-password" required maxlength="1024"></div>
    <div class="field"><label for="new-password">新密码</label><input id="new-password" name="password" type="password" autocomplete="new-password" required minlength="12" maxlength="1024"><span class="muted form-hint">至少 12 个字符。</span></div>
    <div class="field"><label for="confirm-password">重复新密码</label><input id="confirm-password" name="password_confirm" type="password" autocomplete="new-password" required minlength="12" maxlength="1024"></div>
    <label class="settings-checkbox"><input id="password-revoke-keys" name="revoke_keys" type="checkbox">同时撤销全部 API 密钥</label>
    <p class="muted form-hint">勾选后，使用旧密钥的上传工具需要重新配置。</p>
    <div class="error-box" data-error role="alert" hidden></div><div class="success-box" id="password-success" role="status" hidden></div>
    <div class="settings-save-bar"><button class="button primary" id="password-save" type="submit">修改密码</button></div>
  </form>`;
  const form = $('#password-form', body); const confirm = $('#confirm-password', form);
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
  const grid = $('#listing-grid');
  if (grid && !grid.classList.contains('album-grid')) {
    grid.dataset.view = next;
    arrangeGrid(grid, { updatePreviews: true });
  }
}
function listingBar(title, { mine = false, album = null, albums = false, search = false, profile = null } = {}) {
  const bar = el('div', 'top-sub-bar'); const header = el('div', 'content-width listing-header');
  const heading = el('h1', 'listing-title', title); heading.title = title; header.append(heading);
  const tabs = el('nav', 'listing-tabs'); tabs.setAttribute('aria-label', '内容分类');
  const pictures = routeLink(t('图片'), profile ? profilePath(profile.username) : mine ? '/mine' : '/explore/recent', !albums ? 'active' : '');
  const collections = routeLink(t('相册'), profile ? profilePath(profile.username, true) : mine ? '/albums' : '/explore/albums', albums ? 'active' : '');
  if (!album && !search) { tabs.append(pictures); if (state.features.albums) tabs.append(collections); } else tabs.append(el('span', 'active', search ? '搜索结果' : '图片'));
  header.append(tabs);
  const tools = el('div', 'listing-tools'); const sort = el('select', 'sort-select'); sort.id = 'gallery-sort'; sort.setAttribute('aria-label', '排序');
  for (const [value, label] of [['recent', '最新'], ['oldest', '最早'], ['name', '名称'], ['largest', '大小']]) { const option = el('option', '', label); option.value = value; sort.append(option); }
  sort.value = state.sort; sort.addEventListener('change', () => navigate(listingURL({ sort: sort.value, page: 1 })));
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
  photo.addEventListener('load', () => { container.classList.add('image-ready'); container.classList.remove('image-failed'); container.removeAttribute('aria-busy'); message.hidden = true; retry.disabled = false; retry.textContent = retryLabel; if (returnFocus) { (originalLink || container.closest('.viewer-page')?.querySelector('.viewer-fit') || container.querySelector('button:not(:disabled)'))?.focus({ preventScroll: true }); returnFocus = false; } });
  photo.addEventListener('error', () => { if (!photo.getAttribute('src')) return; container.classList.add('image-failed'); container.removeAttribute('aria-busy'); message.hidden = false; retry.disabled = false; retry.textContent = retryLabel; if (returnFocus) { retry.focus({ preventScroll: true }); returnFocus = false; } });
}
const copyFeedbackTimers = new WeakMap();
let lastCopyAnnouncement = '';

function mountCardCopy(card, image) {
  if (!card || !image || typeof image.url !== 'string') return;
  const wrap = el('div', 'card-copy');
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

  const stopBubble = (event) => { event.stopPropagation(); };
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

function imageCard(image, index = 99, { selectable = true } = {}) {
  const card = el('article', 'image-card'); card.dataset.id = image.id; card.galleryImage = image;
  const link = routeLink('', imageViewerPath(image), 'image-card-link'); const photo = el('img');
  photo.alt = image.title || image.filename; photo.loading = index < Math.max(columnCount(), 6) ? 'eager' : 'lazy'; photo.decoding = 'async'; photo.width = image.width; photo.height = image.height;
  if (index < 2) photo.fetchPriority = 'high';
  const overlay = el('div', 'image-overlay'); overlay.append(el('strong', 'image-card-title', image.title || image.filename));
  const meta = el('span', 'image-card-meta', `${image.width} × ${image.height} · ${bytes(image.size)}`); const privacy = effectivePrivacy(image);
  if (privacy !== 'public') meta.append(document.createTextNode(' · ' + privacyName[privacy])); if (image.moderation_status && image.moderation_status !== 'approved') meta.append(document.createTextNode(image.moderation_status === 'pending' ? ' · 待审核' : ' · 未通过审核')); overlay.append(meta); link.append(photo, overlay); if (isVideoMedia(image)) { card.classList.add('video-card'); const badge = el('span', 'media-type-badge', '视频'); badge.prepend(svgIcon('play')); link.append(badge); } card.append(link);
  if (image.owned && selectable) {
    const label = el('label', 'card-select'); const input = el('input'); input.type = 'checkbox'; input.value = image.id; input.dataset.imageId = image.id;
    input.checked = state.selected.has(image.id); input.setAttribute('aria-label', `选择 ${image.title || image.filename}`);
    input.addEventListener('change', () => { if (input.checked) { state.selectionMode = true; state.selected.add(image.id); } else { state.selected.delete(image.id); } renderBulkToolbar(); }); label.append(input); card.append(label);
  }
  mountCardCopy(card, image);
  mountPreviewRecovery(photo, card); coverSensitive(card, image, 'sensitive-reveal-card');
  card.classList.toggle('selected', state.selected.has(image.id)); return card;
}
async function renderGallery(version, { mine = false, album = null, search = false, append = false, profile = null, taxonomy = null } = {}) {
  const view = $('#view'); if (!append) view.replaceChildren();
  const title = album ? album.title : taxonomy ? taxonomy.name : profile ? '图片' : mine ? state.user.username : search ? '搜索' : '最新'; siteTitle(profile ? userLabel(profile) : title);
  if (album) {
    const heading = el('section', 'content-width album-page-header'); const actions = el('div', 'album-actions');
    const owner = el('div', 'album-owner'); owner.append(el('span', 'account-avatar', album.owned ? state.user.username.slice(0, 1).toUpperCase() : '▧'), el('span', '', album.owned ? state.user.username : '相册'));
    if (album.owned) { actions.append(makeButton(t('编辑'), 'secondary small', () => openAlbumForm(album)), makeButton('创建子相册', 'secondary small', () => openAlbumForm(null, { parentId: album.id }))); if (canUpload()) actions.append(makeButton(t('上传'), 'primary small', () => openUpload())); }
    actions.append(makeButton(t('分享'), 'secondary small', () => copyText(location.href))); const first = el('div', 'album-owner-row'); first.append(owner, actions); heading.append(first, el('h1', '', album.title));
    heading.append(el('div', 'album-details', `${album.image_count} 张图片 · ${albumPrivacyLabel(album)} · ${dateText(album.created_at)}`));
    if (album.breadcrumbs?.length) { const breadcrumbs = el('nav', 'album-breadcrumbs'); breadcrumbs.setAttribute('aria-label', '相册路径'); for (const [index, parent] of album.breadcrumbs.entries()) { if (index) breadcrumbs.append(document.createTextNode(' / ')); breadcrumbs.append(routeLink(parent.title, '/album/' + parent.id)); } heading.prepend(breadcrumbs); }
    if (album.description) heading.append(el('p', 'album-description', album.description));
    if (album.password_protected) heading.append(el('p', 'muted form-hint', '此相册已设置访问密码。'));
    if (album.children?.length) { const children = el('nav', 'album-children'); children.setAttribute('aria-label', '子相册'); children.append(el('strong', '', '子相册')); for (const child of album.children) children.append(routeLink(child.title, '/album/' + child.id, 'button secondary small')); heading.append(children); }
    view.append(heading);
    if (state.features.tags) {
      const tags = el('div', 'entity-tags-slot');
      const mountTags = () => import('./search-ui.js').then(({ mountEntityTags }) => { if (version === state.routeVersion && tags.isConnected) return mountEntityTags(uiContext(), tags, 'album', album.id); }).catch(() => {});
      if (album.owned) {
        const editor = el('details', 'album-tag-editor'); editor.append(el('summary', '', '编辑相册标签'), tags); heading.append(editor);
        let mounted = false; editor.addEventListener('toggle', () => { if (editor.open && !mounted) { mounted = true; mountTags(); } });
      } else { heading.append(tags); mountTags(); }
    }
  }
  const listing = listingBar(title, { mine, album, search: search || Boolean(taxonomy), profile }); view.append(listing.bar);
  const content = el('div', 'content-width listing-content'); const grid = el('div', 'image-grid'); grid.id = 'listing-grid'; grid.dataset.view = state.listingView;
  const bulk = el('div', 'bulk-toolbar'); bulk.id = 'bulk-toolbar'; bulk.hidden = true; content.append(bulk, grid); view.append(content);
  const params = new URLSearchParams({ page: String(state.page), sort: state.sort }); if (profile) params.set('user', profile.username); else if (mine) params.set('scope', 'mine'); if (album) params.set('album', album.id); if (state.query) params.set('q', state.query); if (taxonomy) params.set(taxonomy.kind, taxonomy.id);
  gallerySkeleton(grid);
  const snapshotKey = location.pathname + location.search; const snapshot = listingSnapshot(snapshotKey);
  const result = snapshot?.result || await api(`/api/images?${params}`, { signal: state.routeController.signal }); if (version !== state.routeVersion) return;
  if (!snapshot) rememberListing(snapshotKey, result);
  setGalleryContext(params, result); grid.replaceChildren(); grid.removeAttribute('aria-busy');
  listing.title.textContent = `${title} (${result.total})`; listing.title.title = listing.title.textContent;
  if (!result.items.length) { const empty = emptyState(state.query ? '没有找到匹配的图片' : '这里还没有图片', state.query ? '可以清空关键词，继续浏览当前图库。' : '新的照片会显示在这里。'); if (state.query) empty.append(makeButton('清空关键词', 'primary', () => navigate(listingURL({ q: null, page: 1 })))); else if (canUpload() && (!album || album.owned) && (!profile || profile.owned)) { empty.append(makeButton('上传图片', 'primary', () => openUpload())); bindFileDrop(empty); } else empty.append(routeLink('浏览最新图片', '/explore/recent', 'button secondary')); content.replaceChildren(empty); return; }
  fillGrid(grid, result.items);
  if (result.items.some((item) => item.owned)) {
    const choose = makeButton(t(state.selectionMode ? '完成选择' : '选择'), 'ghost small selection-toggle', () => { state.selectionMode = !state.selectionMode; state.selected.clear(); renderBulkToolbar(); }); choose.id = 'selection-toggle'; listing.tools.append(choose); renderBulkToolbar();
  }
  mountGalleryPager(content, grid, result, params, version, snapshot?.loadedPage || result.page, snapshotKey);
}
function renderBulkToolbar() {
  const toolbar = $('#bulk-toolbar'); if (!toolbar) return;
  $('#listing-grid')?.classList.toggle('selecting', state.selectionMode);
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
    actions.append(summary, menu); toolbar.append(actions, clear, exit);
  }
  const owned = state.galleryItems.filter(image => image.owned), all = $('#gallery-select-all', toolbar);
  all.checked = owned.length > 0 && owned.every(image => state.selected.has(image.id)); all.indeterminate = state.selected.size > 0 && !all.checked;
  const count = $('#bulk-selection-count', toolbar), text = `全选 · ${state.selected.size} 项`; if (count.textContent !== text) count.textContent = text;
  $$('[data-requires-selection]', toolbar).forEach(button => { button.disabled = !state.selected.size; });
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
    if (album.cover_url) { const image = el('img'); image.alt = album.title; if (album.cover_sensitive_blurred) image.classList.add('sensitive-thumbnail'); image.width = 640; image.height = 480; image.loading = index < columnCount() ? 'eager' : 'lazy'; image.decoding = 'async'; link.append(image); } else { const empty = el('div', 'album-cover-empty'); empty.append(svgIcon('folder')); link.append(empty); }
    const count = el('span', 'album-cover-count'); count.append(svgIcon('image'), document.createTextNode(String(album.image_count))); link.append(count);
    const details = el('div', 'album-card-details'); const title = routeLink(album.title, '/album/' + album.id, 'album-card-title'); title.title = album.title;
    details.append(title, el('span', 'image-card-meta', `${album.image_count} 张图片 · ${albumPrivacyLabel(album)}`)); const frame = el('div', 'album-cover-frame'); frame.append(link); card.append(frame, details); const photo = $('img', link); if (photo) mountPreviewRecovery(photo, frame); return card;
  });
}
async function renderImagePage(id, version = state.routeVersion, target = null) {
  target ||= state.listingViewer?.dialog || null;
  state.viewerCleanup?.(); state.viewerCleanup = null; state.panoramaCleanup?.(); state.panoramaCleanup = null;
  const sequence = state.viewerRenderSequence = (state.viewerRenderSequence || 0) + 1;
  const signal = state.routeController.signal;
  const lightbox = target !== null; const view = target || $('#view'); stopVideos(view); view.replaceChildren(el('div', 'loading', '正在读取媒体…'));
  const { image } = await api(`/api/images/${id}`, { signal }); if (signal.aborted || version !== state.routeVersion || sequence !== state.viewerRenderSequence || !view.isConnected) return;
  state.currentImage = image; state.album = null; siteTitle(image.title || image.filename);
  let neighbors = null, neighborParams = null;
  if (!contextPosition(state.galleryContext, image.id)) {
    const query = new URLSearchParams({ page: '1', sort: 'recent' }); if (image.album_id) query.set('album', image.album_id); else if (image.owned) query.set('scope', 'mine');
    neighborParams = query; state.galleryContext = null;
    neighbors = api('/api/images?' + query, { signal: state.routeController.signal }).catch(() => null);
    state.galleryItems = [image]; if (!lightbox) state.imageReturnPath = image.album_id ? '/album/' + image.album_id : image.owned ? '/mine' : '/explore/recent';
  }
  const videoMedia = isVideoMedia(image); const page = el('article', 'viewer-page'); const viewer = el('div', 'image-viewer'); viewer.id = 'image-viewer'; const photo = el(videoMedia ? 'video' : 'img', 'media' + (videoMedia ? ' video-media' : '')); let playbackNote = null;
  if (videoMedia) { photo.controls = true; photo.preload = 'metadata'; photo.poster = image.medium_url || image.thumb_url; photo.src = image.url; photo.setAttribute('aria-label', image.title || image.filename); photo.textContent = '浏览器不支持播放时，请下载原视频查看。'; playbackNote = el('p', 'content-width video-playback-note notice', '此浏览器暂时无法播放该视频。可以使用“下载”保存原文件后查看。'); playbackNote.hidden = true; photo.addEventListener('error', () => { if (photo.isConnected && photo.error?.code !== 1) playbackNote.hidden = false; }); }
  else { photo.src = image.medium_url || image.thumb_url || image.url; photo.alt = image.title || image.filename; photo.decoding = 'async'; photo.fetchPriority = 'high'; }
  photo.width = image.width; photo.height = image.height;
  const stage = el('div', 'viewer-stage'); stage.append(photo); viewer.append(stage); coverSensitive(viewer, image);
  const tools = createViewerToolbar(page, viewer, stage, photo, image, videoMedia, version); page.append(tools);
  if (image.is_panorama && !videoMedia) { const actions = el('div', 'panorama-actions'); const panorama = makeButton('进入360全景', 'secondary small', async () => {
    panorama.disabled = true; try { const { mountPanorama } = await import('./panorama-viewer.js'); if (version !== state.routeVersion || !viewer.isConnected) return;
      state.panoramaCleanup?.(); $('.viewer-fit', page)?.click(); const result = mountPanorama(stage, image, { signal: state.routeController.signal, onModeChange: mode => { for (const button of $$('.viewer-zoom-out,.viewer-zoom-in,.viewer-fit,.viewer-play-gif', page)) button.disabled = mode === 'panorama'; } });
      state.panoramaCleanup = typeof result === 'function' ? result : typeof result?.cleanup === 'function' ? result.cleanup : typeof result?.destroy === 'function' ? result.destroy : null;
      if (result?.ready) { const ready = await result.ready; if (version === state.routeVersion && panorama.isConnected) panorama.textContent = ready ? '重新打开360全景' : '重试360全景'; }
    } catch (error) { if (version === state.routeVersion && error.name !== 'AbortError') notify('此浏览器暂不能显示全景，请查看普通图片。', 'error'); } finally { if (panorama.isConnected) panorama.disabled = false; } });
    actions.append(panorama); viewer.append(actions); }
  let index = state.galleryItems.findIndex((item) => item.id === image.id); const navigation = el('div', 'viewer-navigation');
  for (const [offset, text, label] of [[-1, '‹', '上一张'], [1, '›', '下一张']]) { const target = state.galleryItems[index + offset]; const button = makeButton(text, 'viewer-arrow', () => navigateImage(offset)); button.id = offset < 0 ? 'image-prev' : 'image-next'; button.disabled = index < 0 || !target; button.setAttribute('aria-label', label); navigation.append(button); }
  const positionLabel = el('span', 'viewer-position'); positionLabel.setAttribute('role', 'status'); positionLabel.setAttribute('aria-live', 'polite'); positionLabel.hidden = true;
  viewer.append(navigation, positionLabel); page.append(viewer); if (playbackNote) page.append(playbackNote);
  const thumbs = el('nav', 'viewer-thumbnails'); thumbs.setAttribute('aria-label', '相册图片');
  const updateNeighbors = () => {
    index = state.galleryItems.findIndex(item => item.id === image.id);
    const context = state.galleryContext; const position = contextPosition(context, image.id);
    const positionText = position && context.total > 0 ? `${(position.page - 1) * context.pageSize + position.index + 1} / ${context.total}` : '';
    positionLabel.hidden = !positionText; if (positionLabel.textContent !== positionText) positionLabel.textContent = positionText;
    $('#image-prev', navigation).disabled = Boolean(state.viewerNavigationBusy) || (index <= 0 && !(position && position.page > 1));
    $('#image-next', navigation).disabled = Boolean(state.viewerNavigationBusy) || (index < 0 || index >= state.galleryItems.length - 1) && !(position && position.page < context.pages);
    if (context) context.notify = () => { if (version === state.routeVersion && page.isConnected) updateNeighbors(); };
    thumbs.replaceChildren();
    if (!image.album_id) { thumbs.hidden = true; return; }
    const albumItems = state.galleryItems.filter(item => item.album_id === image.album_id);
    const firstThumb = Math.max(0, Math.min(albumItems.length - 24, albumItems.findIndex(item => item.id === image.id) - 11));
    for (const item of albumItems.slice(firstThumb, firstThumb + 24)) { const link = routeLink('', imageViewerPath(item), item.id === image.id ? 'active' : ''); const thumb = el('img'); thumb.src = item.thumb_url; thumb.alt = item.title || item.filename; thumb.loading = 'lazy'; thumb.decoding = 'async'; thumb.width = 72; thumb.height = 56; if (item.sensitive_blurred) thumb.classList.add('sensitive-thumbnail'); link.append(thumb); thumbs.append(link); }
    thumbs.hidden = !thumbs.childElementCount;
    requestAnimationFrame(() => { const active = $('a.active', thumbs); if (!active || !page.isConnected) return; const itemRect = active.getBoundingClientRect(), stripRect = thumbs.getBoundingClientRect(); thumbs.scrollTo({ left: thumbs.scrollLeft + itemRect.left - stripRect.left - (thumbs.clientWidth - itemRect.width) / 2, behavior: 'auto' }); });
  }; updateNeighbors(); page.append(thumbs);
  if (neighbors) neighbors.then(result => { if (result && version === state.routeVersion && page.isConnected && result.items.some(item => item.id === image.id)) { setGalleryContext(neighborParams, result); updateNeighbors(); prefetchViewerBoundary(image, version); } });
  const content = el('section', 'content-width viewer-content'); const ownerRow = el('div', 'viewer-owner-row'); const owner = el('div', 'viewer-owner');
  if (image.owner) owner.append(avatarNode(image.owner, 'account-avatar'), routeLink(userLabel(image.owner), image.owner.url || profilePath(image.owner.username)));
  else if (image.owned) owner.append(avatarNode(state.user, 'account-avatar'), routeLink(userLabel(state.user), profilePath(state.user.username)));
  else if (!image.user_id) owner.append(el('span', 'muted', '访客上传'));
  const actions = el('div', 'viewer-actions'); const original = el('a', 'button secondary small', videoMedia ? '查看原视频' : '查看原图'); original.href = image.url; original.target = '_blank'; original.rel = 'noopener'; const download = el('a', 'button primary small', '下载'); download.href = image.url + '?download=1'; download.download = image.filename; actions.append(original, download, makeButton('设备分享', 'secondary small', async () => { try { const { shareMedia } = await import('./sharing-free-ui.js'); await shareMedia(image, { notify }); } catch (error) { notify(error.message, 'error'); } }));
  if (image.owned && state.features.uploads) actions.prepend(makeButton(t('编辑'), 'secondary small', () => renderImageEdit(image)), makeButton(t('删除'), 'danger small', () => deleteImage(image))); else if (!image.user_id && state.features.uploads) actions.prepend(makeButton(t('删除'), 'danger small', () => deleteImage(image)));
  if (image.owned && image.album_id && state.features.albums) actions.append(makeButton('设为相册封面', 'secondary small', async () => { try { await api('/api/albums/' + image.album_id, { method: 'PATCH', body: { cover_image_id: image.id } }); notify('相册封面已更新'); } catch (error) { notify(error.message, 'error'); } }));
  ownerRow.append(owner, actions); content.append(ownerRow, el('h1', 'viewer-heading', image.title || image.filename));
  const meta = el('div', 'viewer-meta', `${videoMedia ? '视频 · ' : ''}${image.width} × ${image.height} · ${image.extension.toUpperCase()} · ${bytes(image.size)} · ${dateText(image.created_at)} · ${privacyName[effectivePrivacy(image)]}`); content.append(meta);
  if (image.album_title) { const row = el('p', 'viewer-album'); row.append(document.createTextNode('相册：'), routeLink(image.album_title, '/album/' + image.album_id)); content.append(row); }
  if (image.description) content.append(el('p', 'image-description', image.description));
  if (image.moderation_status && image.moderation_status !== 'approved') content.append(el('p', 'notice', image.moderation_status === 'pending' ? '此图片正在等待审核，尚未公开展示。' : '此图片未通过审核，仅你和内容管理员可见。'));
  const metadata = el('div', 'content-tags'); renderMetadataLinks({ el, features: state.features, routeLink: (label, path, className) => routeLink(label, path + (image.owned ? '?scope=mine' : ''), className) }, metadata, image); content.append(metadata);
  const privacy = effectivePrivacy(image); if (privacy !== 'public') { let message = privacy === 'private' ? (image.owned ? '此图片受私密或相册密码限制，复制链接不会授予他人访问权。' : '此图片受所在相册的访问权限约束。') : '仅链接可见，不会出现在公开图库中。'; if (privacy !== image.visibility && image.album_title) message += ` 当前受相册“${image.album_title}”的权限约束。`; content.append(el('p', 'image-privacy-note', message)); }
  const tabs = el('nav', 'viewer-tabs'); tabs.setAttribute('aria-label', '图片信息'); const panels = el('div', 'viewer-panels');
  const about = el('section', 'viewer-tab-panel'); about.dataset.panel = 'about'; const info = el('dl', 'viewer-info'); for (const [label, value] of [['类型', videoMedia ? '视频' : '图片'], ['文件名', image.filename], ['尺寸', `${image.width} × ${image.height}`], ['大小', bytes(image.size)], ['格式', image.mime], ['上传时间', dateText(image.created_at)], ['可见性', privacyName[privacy]]]) info.append(el('dt', '', label), el('dd', '', value)); about.append(info); appendMediaInformation(about, image);
  if (state.features.uploads && (image.owned || ['admin', 'manager'].includes(state.user?.role)) && image.exif_mode !== 'remove' && ['image/jpeg', 'image/png', 'image/webp'].includes(image.mime) && !Object.keys(image.exif || {}).length) {
    const capture = makeButton('读取拍摄信息', 'secondary small', async () => {
      capture.disabled = true;
      try { const result = await api('/api/images/' + image.id + '/capture-info', { method: 'POST', body: {} }); if (version !== state.routeVersion || !capture.isConnected) return;
        if (Object.keys(result.image?.exif || {}).length) { notify('拍摄信息已读取'); await renderImagePage(image.id, version); }
        else capture.replaceWith(el('p', 'muted', '此图片没有可展示的拍摄信息。'));
      } catch (error) { if (version === state.routeVersion && capture.isConnected) notify(error.message, 'error'); }
      finally { if (capture.isConnected) capture.disabled = false; }
    }); about.append(capture, el('p', 'muted form-hint', '按需读取此图片的拍摄信息，不会批量下载整个图库。'));
  }
  const embed = el('section', 'viewer-tab-panel'); embed.dataset.panel = 'embed'; embed.hidden = true; const select = el('select', 'embed-format'); select.id = 'image-embed-format';
  const formats = { url: [videoMedia ? '视频链接' : '图片链接', image.url], markdown: ['Markdown', markdownCode(image)], html: ['HTML', htmlCode(image)], bbcode: ['BBCode', bbCode(image)] };
  for (const [key, [label]] of Object.entries(formats)) { const option = el('option', '', label); option.value = key; select.append(option); }
  const preferredEmbed = preferences.getCopyFormat();
  select.value = formats[preferredEmbed] ? preferredEmbed : 'url';
  const code = el('textarea', 'code-output'); code.readOnly = true; code.rows = 4; code.value = formats[select.value][1]; code.setAttribute('aria-label', '嵌入代码'); select.addEventListener('change', () => { code.value = formats[select.value][1]; }); embed.append(select, code, makeButton(t('复制'), 'secondary small', () => copyText(code.value)));
  const share = el('section', 'viewer-tab-panel'); share.dataset.panel = 'share'; share.hidden = true; const link = el('input'); link.readOnly = true; link.value = image.url_viewer; share.append(el('label', '', '页面链接'), link, makeButton('复制页面链接', 'secondary small', () => copyText(image.url_viewer)));
  if (state.features.oembed && privacy === 'public' && (!image.moderation_status || image.moderation_status === 'approved')) { const address = new URL('/oembed', location.origin); address.searchParams.set('url', image.url_viewer); address.searchParams.set('format', 'json'); const input = el('input'); input.id = 'image-oembed-url'; input.readOnly = true; input.value = address.href; input.setAttribute('aria-label', 'oEmbed 地址'); share.append(el('label', '', 'oEmbed 地址'), input, makeButton('复制 oEmbed 地址', 'secondary small', () => copyText(address.href))); if (state.site.private) share.append(el('p', 'muted form-hint', '本站的嵌入信息需要登录后读取。')); }
  panels.append(about, embed, share); tabs.setAttribute('role', 'tablist'); tabs.setAttribute('aria-label', '图片信息');
  for (const [key, text] of [['about', '关于'], ['embed', '嵌入代码'], ['share', '分享']]) {
    const panel = $(`[data-panel="${key}"]`, panels); panel.id = `viewer-panel-${key}-${image.id}`; panel.setAttribute('role', 'tabpanel'); panel.tabIndex = 0;
    const button = makeButton(text, key === 'about' ? 'active' : '', () => {
      for (const section of $$('[data-panel]', panels)) section.hidden = section.dataset.panel !== key;
      for (const tab of $$('[role="tab"]', tabs)) { const active = tab.dataset.tab === key; tab.classList.toggle('active', active); tab.setAttribute('aria-selected', String(active)); tab.tabIndex = active ? 0 : -1; }
    });
    button.id = `viewer-tab-${key}-${image.id}`; button.dataset.tab = key; button.setAttribute('role', 'tab'); button.setAttribute('aria-controls', panel.id); button.setAttribute('aria-selected', String(key === 'about')); button.tabIndex = key === 'about' ? 0 : -1; panel.setAttribute('aria-labelledby', button.id); tabs.append(button);
  }
  tabs.addEventListener('keydown', event => { if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return; const items = $$('[role="tab"]', tabs), current = items.indexOf(event.target); if (current < 0) return; event.preventDefault(); event.stopPropagation(); const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : (current + (event.key === 'ArrowRight' ? 1 : -1) + items.length) % items.length; items[next].focus({ preventScroll: true }); items[next].click(); });
  content.append(tabs, panels);
  if (lightbox) { const main = el('div', 'listing-viewer-main'); main.append(tools, viewer); if (playbackNote) main.append(playbackNote); main.append(thumbs); content.classList.add('listing-viewer-sidebar'); page.classList.add('listing-viewer-layout'); page.replaceChildren(main, content); } else page.append(content);
  view.replaceChildren(page); prefetchViewerBoundary(image, version);
}
function createViewerToolbar(page, viewer, stage, photo, image, videoMedia, version) {
  const bar = el('div', 'viewer-toolbar'); const context = el('div', 'viewer-toolbar-context');
  const back = routeLink('‹ 返回图库', state.imageReturnPath || '/explore/recent', 'viewer-return');
  context.append(back, el('span', 'viewer-toolbar-title', image.title || image.filename));
  const actions = el('div', 'viewer-zoom-actions'); let zoom = 1;
  const label = el('span', 'viewer-zoom-label', '—'); label.setAttribute('aria-live', 'polite');
  const apply = () => {
    if (version !== state.routeVersion || !stage.isConnected || videoMedia) return;
    const ratio = Math.max(.05, image.width / Math.max(1, image.height));
    const fitHeight = viewer.clientHeight > 0 ? viewer.clientHeight - 24 : innerHeight - 180;
    const fitWidth = Math.min(image.width, Math.max(120, viewer.clientWidth - (matchMedia('(max-width: 767px)').matches ? 24 : 64)), Math.max(120, fitHeight) * ratio);
    photo.style.width = `${Math.round(fitWidth * zoom)}px`; photo.style.height = 'auto';
    photo.style.maxWidth = zoom > 1 ? 'none' : '100%'; photo.style.maxHeight = 'none';
    stage.classList.toggle('zoomed', zoom > 1); label.textContent = `${Math.max(1, Math.round(fitWidth * zoom / Math.max(1, image.width) * 100))}%`;
  };
  if (!videoMedia) {
    const out = makeButton('−', 'ghost small viewer-zoom-out', () => { zoom = Math.max(.5, zoom - .25); apply(); }); out.setAttribute('aria-label', '缩小图片');
    const fit = makeButton('适应窗口', 'ghost small viewer-fit', () => { zoom = 1; stage.scrollTo(0, 0); apply(); });
    const plus = makeButton('+', 'ghost small viewer-zoom-in', () => { zoom = Math.min(4, zoom + .25); apply(); }); plus.setAttribute('aria-label', '放大图片');
    actions.append(out, label, plus, fit);
    photo.addEventListener('dblclick', () => { zoom = zoom === 1 ? 2 : 1; apply(); });
    viewer.classList.add('viewer-loading');
    photo.addEventListener('load', () => { viewer.classList.remove('viewer-loading'); apply(); }, { once: true });
    photo.addEventListener('error', () => { viewer.classList.remove('viewer-loading'); }, { once: true });
    if (!image.is_panorama) mountPreviewRecovery(photo, viewer);
    if (image.mime === 'image/gif' && image.medium_url && image.medium_url !== image.url) {
      const play = makeButton('播放动图', 'ghost small viewer-play-gif', () => { photo.src = image.url; play.remove(); }); actions.append(play);
    }
    requestAnimationFrame(apply); window.addEventListener('resize', apply, { passive: true });
    state.viewerCleanup = () => window.removeEventListener('resize', apply);
  }
  const fullscreen = makeButton('全屏', 'ghost small viewer-fullscreen', async () => { try { if (document.fullscreenElement) await document.exitFullscreen(); else await page.requestFullscreen(); } catch { notify('此浏览器暂不支持全屏，请使用查看原图。'); } });
  if (!state.listingViewer && typeof page.requestFullscreen === 'function') actions.append(fullscreen);
  if (state.listingViewer) { const close = makeButton('×', 'listing-viewer-close', () => closeListingViewer()); close.setAttribute('aria-label', '关闭图片预览'); actions.append(close); }
  bar.append(context, actions); return bar;
}
async function navigateImage(offset) {
  if ($('#image-dialog')?.open || !state.currentImage || state.viewerNavigationBusy) return;
  const current = state.currentImage, version = state.routeVersion, context = state.galleryContext;
  state.viewerNavigationBusy = true; context?.notify?.();
  try {
    let index = state.galleryItems.findIndex(item => item.id === current.id); let target = state.galleryItems[index + offset];
    if (!target) {
      const position = contextPosition(context, current.id);
      if (!position) return;
      await contextPage(context, position.page + offset, state.routeController.signal);
      if (version !== state.routeVersion || context !== state.galleryContext) return;
      index = state.galleryItems.findIndex(item => item.id === current.id); target = state.galleryItems[index + offset];
    }
    if (version === state.routeVersion && target) await navigate(imageViewerPath(target), { replace: true });
  } catch (error) { if (error.name !== 'AbortError' && version === state.routeVersion) notify('下一页图片暂时无法读取，请重试。', 'error'); }
  finally { state.viewerNavigationBusy = false; state.galleryContext?.notify?.(); }
}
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
  if (!confirm('确定永久删除这张图片？')) return;
  try { await api('/api/images/' + image.id, { method: 'DELETE', body: token ? { delete_token: token } : {} }); state.deleteTokens.delete(image.id); state.galleryItems = state.galleryItems.filter((item) => item.id !== image.id); navigate(state.imageReturnPath || '/mine'); notify('图片已删除'); } catch (error) { notify(error.message, 'error'); }
}
function renderApiPage() {
  siteTitle('API'); const content = el('section', 'content-width settings-content'); content.append(el('h1', '', 'API v1 上传接口'), el('p', '', '通过独立密钥上传图片，获取图片链接和嵌入代码。'));
  const endpoint = el('code', 'api-endpoint', new URL('/api/1/upload', location.origin).href); content.append(endpoint, el('p', '', state.features.video_uploads ? '使用 X-API-Key 或 Bearer 凭据，提交 multipart 图片/视频、Base64 或公开图片网址；format 支持 json、txt 和 redirect。' : '使用 X-API-Key 或 Bearer 凭据，提交 multipart source、Base64 或公开图片网址；format 支持 json、txt 和 redirect。'));
  if (state.features.api_keys && state.user) content.append(makeButton('管理 API 密钥', 'primary', openKeys)); else if (!state.user) content.append(routeLink('登录以管理密钥', '/login?next=/settings/api', 'button primary'));
  if (state.user && state.features.api_keys && state.features.api_v1) { const download = el('a', 'button secondary', '下载 ShareX 配置'); download.id = 'sharex-config-download'; download.href = '/api/sharex-config'; download.download = 'gallery.sxcu'; content.append(download, el('p', 'muted form-hint', '导入 ShareX 配置后，将 API_KEY 替换为自己生成的 API 密钥。')); }
  if (location.pathname.replace(/\/$/, '') === '/settings/api' && state.user) { content.className = 'api-settings-copy'; settingsFrame('api').append(content); }
  else $('#view').replaceChildren(content);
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
    state.user = session.user; state.csrf = session.csrf; updateAccount();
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
      return;
    }
    if (event.key === 'gridMode') {
      if (state.listingView !== event.value) applyGridMode(event.value);
      return;
    }
    if (event.key === 'columnsDesktop' || event.key === 'columnsMobile') {
      syncColumnControl();
      const grid = $('#listing-grid');
      if (grid && (grid.dataset.view === 'square' || grid.classList.contains('album-grid'))) arrangeGrid(grid);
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
  document.addEventListener('keydown', (event) => { if (event.key === 'Escape') { if (closeAccountMenu(true)) { event.preventDefault(); return; } const menuOpen = shellNav.isDrawerOpen(); if (menuOpen) { setMenu(false, true); event.preventDefault(); return; } const exploreOpen = $('#explore-menu') && !$('#explore-menu').hidden; setExploreOpen(false, exploreOpen); }
    if (event.key === ' ' && state.selectionMode && !state.listingViewer && event.target instanceof Element && event.target.closest('.image-card-link')) { const checkbox = $('input[data-image-id]', event.target.closest('.image-card')); if (checkbox) { event.preventDefault(); checkbox.click(); return; } }
    if (!canonicalHere().startsWith('/image/') || !state.currentImage || $$('dialog[open]').some(dialog => dialog.id !== 'listing-viewer') || event.ctrlKey || event.metaKey || event.altKey || isEditingTarget(event.target) || event.target instanceof HTMLMediaElement || event.target instanceof HTMLCanvasElement) return;
    if (event.key === 'Escape' && state.listingViewer) return;
    if (event.key === 'Escape' && !document.fullscreenElement) { event.preventDefault(); navigate(state.imageReturnPath || '/explore/recent'); return; }
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') { event.preventDefault(); navigateImage(event.key === 'ArrowLeft' ? -1 : 1); }
  });
  document.addEventListener('paste', (event) => { if (!canUpload() || state.uploadBusy || isEditingTarget(event.target) || $$('dialog[open]').some((dialog) => dialog.id !== 'upload-dialog')) return;
    const files = [...(event.clipboardData?.items || [])].filter((item) => item.kind === 'file' && item.type.startsWith('image/')).map((item) => item.getAsFile()).filter(Boolean); if (!files.length) return; event.preventDefault(); openUpload(files).catch((error) => notify(error.message, 'error'));
  });
  document.addEventListener('dragover', (event) => { if (canUpload() && [...(event.dataTransfer?.types || [])].includes('Files')) event.preventDefault(); });
  document.addEventListener('drop', (event) => { if (!canUpload() || state.uploadBusy || $$('dialog[open]').some((dialog) => dialog.id !== 'upload-dialog') || ![...(event.dataTransfer?.types || [])].includes('Files')) return; event.preventDefault(); openUpload([...event.dataTransfer.files]).catch((error) => notify(error.message, 'error')); });
  window.addEventListener('popstate', handleBrowserHistory);
  document.addEventListener('visibilitychange', refreshVisibleSession); window.addEventListener('pagehide', () => { releaseUploadPreviews(); state.siteDisplay?.destroy(); state.uploadChallenge?.destroy(); state.languageCleanup?.remove(); });
  let resize; window.addEventListener('resize', () => { clearTimeout(resize); resize = setTimeout(() => { syncColumnControl(); const grid = $('#listing-grid'); if (grid && $('.image-card', grid) && (grid.dataset.view === 'square' || grid.classList.contains('album-grid'))) arrangeGrid(grid); }, 100); });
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
function augmentManagementNavigation(path) {
  if (state.user?.role !== 'admin') return;
  const nav = $('.management-tabs'); if (!nav) return;
  for (const [target, label] of [['/manage/branding', '品牌与水印'], ['/manage/consent', '访问确认'], ['/manage/abuse', '防滥用'], ['/manage/network', '网络访问'], ['/manage/routes', '路径与语言'], ['/manage/display', '横幅与统计']]) {
    if (!nav.querySelector('a[href="' + target + '"]')) nav.append(routeLink(t(label), target, path === target ? 'active' : ''));
  }
}
function sharedManagementFrame(mode) {
  const view = $('#view'); const bar = el('div', 'top-sub-bar'); const header = el('div', 'content-width listing-header management-header');
  const nav = el('nav', 'listing-tabs management-tabs manage-tabs'); nav.setAttribute('aria-label', '站点管理');
  const modes = [['overview', '概览'], ['images', '图片'], ['users', '用户'], ['settings', '设置']];
  if (state.features.categories) modes.push(['categories', '分类']); if (state.features.tags) modes.push(['tags', '标签']);
  if (state.features.custom_pages) modes.push(['pages', '页面']); if (state.features.ip_bans) modes.push(['ip-bans', 'IP 封禁']);
  modes.push(['branding', '品牌与水印'], ['consent', '访问确认'], ['abuse', '防滥用'], ['network', '网络访问'], ['routes', '路径与语言'], ['display', '横幅与统计']);
  for (const [key, label] of modes) { const selected = key === mode || (key === 'pages' && mode === 'pages-editor'); const link = routeLink(t(label), '/manage/' + key, selected ? 'active' : ''); if (selected) link.setAttribute('aria-current', 'page'); nav.append(link); }
  header.append(el('h1', '', '管理'), nav); bar.append(header); const content = el('section', 'content-width management-content settings-content'); content.id = 'management-content'; view.replaceChildren(bar, content); return content;
}
async function renderSharedAdministration(path, version) {
  if (state.user?.role !== 'admin') { renderDisabled('该页面需要管理员权限'); return; }
  const mode = path.split('/')[2]; const content = sharedManagementFrame(mode);
  if ((mode === 'pages' || mode === 'pages-editor') && !state.features.custom_pages) { content.append(el('p', 'notice', '自定义页面功能已关闭。')); return; }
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
  content.append(el('h2', '', '自定义页面'), routeLink('创建页面', '/manage/pages-editor', 'button primary'));
  if (!Array.isArray(items) || !items.length) { content.append(el('p', 'empty-state', '还没有自定义页面。')); return; }
  const wrap = el('div', 'management-table-wrap'); const table = el('table', 'management-table'); const head = el('tr');
  for (const label of ['页面', '格式', '路径', '状态', '操作']) head.append(el('th', '', label)); const thead = el('thead'); thead.append(head); const body = el('tbody');
  for (const page of items) {
    if (!/^[a-f0-9]{20}$/.test(page.id)) continue;
    const row = el('tr'); const title = el('td', '', page.title); const format = el('td', '', page.format === 'markdown' ? 'Markdown' : '纯文本'); const slug = el('td');
    const pagePath = '/page/' + encodeURIComponent(page.slug); slug.append(page.status === 'published' ? routeLink(pagePath, pagePath) : document.createTextNode(pagePath));
    const status = el('td', '', page.status === 'published' ? '已发布' : '草稿'); const actions = el('td'); const buttons = el('div', 'action-row');
    const remove = makeButton(t('删除'), 'danger small', async () => {
      if (!confirm('确定删除此页面？')) return; remove.disabled = true;
      try { await api('/api/manage/pages/' + page.id, { method: 'DELETE' }); if (version === state.routeVersion && actor === state.user?.id) { notify('页面已删除'); await renderRoute(); } }
      catch (error) { if (remove.isConnected && !error.consentRedirected) { content.append(el('p', 'error-box', error.message)); remove.disabled = false; } }
    });
    buttons.append(routeLink(t('编辑'), '/manage/pages-editor?id=' + encodeURIComponent(page.id), 'button secondary small'), remove); actions.append(buttons); row.append(title, format, slug, status, actions); body.append(row);
  }
  table.append(thead, body); wrap.append(table); content.append(wrap);
}

function applySite(site) { const previous = state.site.name; state.site = site; updateAccount(); refreshSiteChrome(); if (typeof previous === 'string' && document.title.endsWith(previous)) document.title = document.title.slice(0, -previous.length) + site.name; }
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
  return { canonicalPath: value => canonicalPath(value, state.site), onLanguageChange: async () => { updateAccount(); refreshSiteChrome(); await renderRoute(); }, refreshSite, refreshMediaPreferences, onSiteUpdate: (site) => { if (site) applySite(site); }, api: contextApi, el, state, preferences, notify, navigate, routeLink, makeButton, copyText, updateAccount, settingsFrame, errorArea, setBusy, dateText, bytes, safeReturnPath, redirectGitHub, oauthErrorMessage, imageCard, fillGrid, arrangeGrid, mountCardCopy, mountPreviewRecovery, setGalleryContext, emptyState, siteTitle, stopVideos, coverSensitive, refreshUploadLimits }; 
}
function redirectGitHub(value) {
  const url = new URL(value, location.origin);
  if (url.protocol !== 'https:' || url.hostname !== 'github.com' || url.pathname !== '/login/oauth/authorize') throw new Error('GitHub 授权地址无效。');
  location.assign(url.href);
}
function oauthErrorMessage() {
  const code = new URLSearchParams(location.search).get('oauth_error');
  const messages = { cancelled: 'GitHub 授权已取消，可以重新尝试。', expired: 'GitHub 授权已过期，请重新登录。', email_conflict: '此邮箱已有本站账号，请先登录该账号，再从关联账户绑定 GitHub。', provider_error: '暂时无法完成 GitHub 授权，请稍后再试。', identity_conflict: '该 GitHub 账户已关联其他本站账号。' };
  return code ? messages[code] || 'GitHub 授权未完成，请重新尝试。' : '';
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
  box.append(el('h1', '', album.title || '受密码保护的相册'), el('p', 'muted', '请输入相册密码以查看内容。'));
  const form = el('form'); form.id = 'album-unlock-form';
  const field = el('div', 'field'); const label = el('label', '', '相册密码'); label.htmlFor = 'album-unlock-password';
  const password = el('input'); password.id = 'album-unlock-password'; password.name = 'password'; password.type = 'password'; password.required = true; password.maxLength = 256; password.autocomplete = 'off'; field.append(label, password);
  const error = el('div', 'error-box'); error.dataset.error = ''; error.hidden = true; error.setAttribute('role', 'alert');
  const submit = el('button', 'button primary', '解锁相册'); submit.type = 'submit'; form.append(field, error, submit); box.append(form); $('#view').replaceChildren(box);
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
  justifiedGrid.disconnect();
}
async function refreshMediaPreferences() {
  const actor = state.user?.id;
  state.mediaPreferences = { sensitive_mode: 'blur', exif_preference: 'preserve' };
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
  checkField(box, 'image-edit-sensitive', '显示敏感内容提示', image.sensitive); checkField(box, 'image-edit-panorama', '360全景图片', image.is_panorama);
  $('#image-edit-metadata', form).before(box);
}
function editMediaValues(form) {
  const fields = { sensitive: Boolean($('#image-edit-sensitive', form)?.checked), is_panorama: Boolean($('#image-edit-panorama', form)?.checked) };
  const expiry = $('#image-edit-expires', form)?.value; if (expiry && expiry !== 'keep') fields.expires_in = expiry;
  return fields;
}
function coverSensitive(container, image, className = '') {
  if (!image.sensitive_blurred) return;
  container.classList.add('sensitive-covered');
  const button = makeButton('显示敏感内容', 'sensitive-reveal ' + className, event => { event?.preventDefault(); event?.stopPropagation(); container.classList.remove('sensitive-covered'); button.remove(); });
  button.setAttribute('aria-label', '显示这张敏感图片'); container.append(button);
}
function appendMediaInformation(about, image) {
  if (image.sensitive) about.append(el('p', 'notice', '此图片带有敏感内容标记。'));
  if (image.expires_at) about.append(el('p', 'muted', '到期时间：' + new Date(image.expires_at).toLocaleString('zh-CN')));
  if (image.is_panorama) about.append(el('p', 'muted', '360全景图片 · 可拖动查看，方向键转动，滚轮缩放。'));
  const labels = { make: '相机厂商', model: '相机型号', software: '处理软件', captured_at: '拍摄时间', exposure_time: '曝光时间', f_number: '光圈', iso: 'ISO', focal_length: '焦距', lens_model: '镜头', exposure_bias: '曝光补偿', flash: '闪光灯', white_balance: '白平衡', focal_length_35mm: '等效35mm焦距' };
  const entries = Object.entries(image.exif || {}).filter(([key, value]) => labels[key] && typeof value === 'string' && value.length < 2000);
  if (entries.length) { const section = el('section', 'exif-information'); section.append(el('h3', '', '拍摄信息')); const list = el('dl', 'viewer-info'); for (const [key, value] of entries) list.append(el('dt', '', labels[key]), el('dd', '', value)); section.append(list); about.append(section); }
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
  state.mediaPreferences = response.preferences; body.replaceChildren(); const form = el('form', 'account-settings-form'); form.id = 'media-preferences-form'; form.append(el('h2', '', '内容展示与上传'));
  selectField(form, 'preference-sensitive-mode', '敏感内容展示', [['blur', '先模糊，点击后显示'], ['show', '直接显示'], ['hide', '从发现列表隐藏']], response.preferences.sensitive_mode);
  selectField(form, 'preference-exif', '新上传的拍摄信息', [['preserve', '保留原图拍摄信息'], ['remove', '移除拍摄信息（保留显示方向）']], response.preferences.exif_preference);
  form.append(el('p', 'muted form-hint', '展示偏好不会改变图片本身或相册的访问权限；单次上传可另选拍摄信息处理方式。'));
  checkField(form, 'preference-profile-private', '隐藏个人主页', response.preferences.profile_private === true);
  form.append(el('p', 'muted form-hint', '隐藏主页和资料发现，不更改已有图片及相册的可见范围。'));
  selectField(form, 'preference-columns-desktop', '桌面每行列数', [['auto', '自动'], ...Array.from({ length: 8 }, (_, i) => [String(i + 1), `${i + 1}列`])], preferences.getColumns(false));
  selectField(form, 'preference-columns-mobile', '手机每行列数', [['auto', '自动'], ['1', '1列'], ['2', '2列'], ['3', '3列']], preferences.getColumns(true));
  selectField(form, 'preference-pagination', '浏览方式', [['pages', '分页浏览'], ['more', '点击加载更多'], ['auto', '滚动加载']], preferences.getPagination());
  form.append(el('p', 'muted form-hint', '列数和翻页方式只保存在此浏览器，手机和桌面分别设置。'));
  const failure = el('div', 'error-box'); failure.dataset.error = ''; failure.hidden = true; form.append(failure); const submit = el('button', 'button primary', '保存设置'); submit.type = 'submit'; form.append(submit); body.append(form);
  form.addEventListener('submit', async event => {
    event.preventDefault(); if (!form.reportValidity() || actor !== state.user?.id || version !== state.routeVersion) return; failure.hidden = true; setBusy(form, true);
    try { const result = await api('/api/account/media-preferences', { method: 'PATCH', body: { sensitive_mode: $('#preference-sensitive-mode', form).value, exif_preference: $('#preference-exif', form).value, profile_private: $('#preference-profile-private', form).checked } }); if (actor !== state.user?.id || version !== state.routeVersion) return;
      state.mediaPreferences = result.preferences; preferences.setColumns(false, $('#preference-columns-desktop', form).value); preferences.setColumns(true, $('#preference-columns-mobile', form).value); preferences.setPagination($('#preference-pagination', form).value); notify('展示与上传设置已保存');
    } catch (error) { if (form.isConnected) errorArea(form, error); } finally { if (form.isConnected) setBusy(form, false); }
  });
}

async function start() {
  const [site, config, session, providers] = await Promise.all([api('/api/site'), api('/api/features'), api('/api/session'), api('/api/auth/providers').catch(() => ({ github: { enabled: false, configured: false } }))]); state.providers = providers; state.twoFactorPending = Boolean(session.two_factor_pending); state.site = site.site; state.features = config.features; state.limits = config.limits; state.user = session.user; state.csrf = session.csrf;
  preferences.setShellHint(state.user ? 'workspace' : 'showcase');
  await refreshMediaPreferences(); updateAccount(); wireShell(); await mountSiteChrome(); state.booted = true;
  if (state.pendingConsentPath) { flushAccessConsent(); return; }
  await renderRoute();
  requestAnimationFrame(() => requestAnimationFrame(() => document.body.classList.add('pg-shell-animated')));
}
start().catch(handlePageError);

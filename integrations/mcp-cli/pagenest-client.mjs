// Zero-dependency Node.js 22 HTTP client & config loader for PageNest Gallery CLI & MCP server.
import { createHash, randomBytes } from 'node:crypto';
import { watch as fsWatch } from 'node:fs';
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path';

const SYNC_EXTENSIONS = new Set([
  '.jpg',
  '.jpeg',
  '.png',
  '.webp',
  '.gif',
  '.avif',
  '.heic',
  '.mp4',
  '.webm',
  '.mov',
]);
const DEFAULT_SYNC_STATE_FILE = '.pagenest-sync.json';

const MIME_BY_EXT = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
};

export class PageNestError extends Error {
  constructor(message, { status = 0, code = 'PAGENEST_ERROR' } = {}) {
    super(message);
    this.name = 'PageNestError';
    this.status = status;
    this.code = code;
  }
}

export function defaultConfigPath(env = process.env) {
  const xdg = typeof env.XDG_CONFIG_HOME === 'string' ? env.XDG_CONFIG_HOME.trim() : '';
  const baseDir = xdg && xdg.startsWith('/') ? xdg : join(homedir(), '.config');
  return join(baseDir, 'pagenest', 'config.json');
}

export async function readConfigFile(configPath = defaultConfigPath()) {
  try {
    const raw = await readFile(configPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return parsed;
  } catch {
    return {};
  }
}

export function normalizeBaseUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new PageNestError(
      'Missing PageNest server URL. Provide --url, set PAGENEST_URL, or configure ~/.config/pagenest/config.json.',
      { code: 'CONFIG_MISSING_URL' },
    );
  }
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new PageNestError(`Invalid PageNest server URL: ${rawUrl}`, { code: 'CONFIG_INVALID_URL' });
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new PageNestError(`Unsupported URL protocol "${parsed.protocol}"; use http or https.`, { code: 'CONFIG_INVALID_URL' });
  }
  if (parsed.username || parsed.password) {
    throw new PageNestError('PageNest URL must not embed credentials.', { code: 'CONFIG_INVALID_URL' });
  }
  return parsed.origin;
}

export async function resolveConfig(overrides = {}, env = process.env) {
  const fileConfig = await readConfigFile(overrides.configPath || defaultConfigPath(env));
  const rawUrl = overrides.url || env.PAGENEST_URL || fileConfig.url || fileConfig.baseUrl || '';
  const rawToken = overrides.token || env.PAGENEST_TOKEN || fileConfig.token || fileConfig.apiToken || '';
  const url = normalizeBaseUrl(rawUrl);
  const token = typeof rawToken === 'string' ? rawToken.trim() : '';
  return { url, token };
}

export function requireToken(config) {
  if (!config?.token) {
    throw new PageNestError(
      'Missing API token. Provide --token, set PAGENEST_TOKEN, or configure ~/.config/pagenest/config.json.',
      { code: 'CONFIG_MISSING_TOKEN' },
    );
  }
  return config.token;
}

export function inferMimeType(filePath, buffer) {
  const ext = extname(filePath).toLowerCase();
  if (MIME_BY_EXT[ext]) return MIME_BY_EXT[ext];
  if (buffer && buffer.length >= 12) {
    if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return 'image/png';
    if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
    if (buffer.subarray(0, 6).toString('ascii') === 'GIF87a' || buffer.subarray(0, 6).toString('ascii') === 'GIF89a') return 'image/gif';
    if (buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
    if (buffer[0] === 0x42 && buffer[1] === 0x4d) return 'image/bmp';
  }
  return 'application/octet-stream';
}

export function formatMarkdownSnippet(item) {
  const safeTitle = String(item?.title || item?.filename || 'image').replace(/[\[\]<>"'\r\n]/g, '');
  const isVideo = typeof item?.mime === 'string' && item.mime.startsWith('video/');
  return isVideo ? `[${safeTitle}](${item.url})` : `![${safeTitle}](${item.url})`;
}

async function requestJson(config, path, { method = 'GET', body = null, headers = {}, authRequired = false } = {}) {
  if (authRequired) requireToken(config);
  const reqHeaders = {
    Accept: 'application/json',
    ...headers,
  };
  if (config.token) {
    reqHeaders.Authorization = `Bearer ${config.token}`;
  }
  const init = { method, headers: reqHeaders };
  if (body !== null) {
    if (body instanceof FormData) {
      init.body = body;
    } else {
      reqHeaders['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
  }
  const response = await fetch(`${config.url}${path}`, init);
  const text = await response.text();
  let parsed = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
  }
  if (!response.ok) {
    const msg = parsed?.error?.message || `HTTP ${response.status} from ${method} ${path}`;
    throw new PageNestError(msg, { status: response.status, code: `HTTP_${response.status}` });
  }
  if (!parsed || typeof parsed !== 'object') {
    throw new PageNestError(`Invalid JSON response from ${method} ${path}`, { status: response.status, code: 'INVALID_JSON' });
  }
  return parsed;
}

export async function uploadFiles(config, filePaths, options = {}) {
  requireToken(config);
  if (!Array.isArray(filePaths) || filePaths.length === 0) {
    throw new PageNestError('At least one local file path is required.', { code: 'INVALID_ARGS' });
  }
  const visibility = options.visibility || 'public';
  if (!['public', 'unlisted', 'private'].includes(visibility)) {
    throw new PageNestError('Visibility must be public, unlisted, or private.', { code: 'INVALID_ARGS' });
  }
  if (options.albumId && !/^[a-f0-9]{20}$/.test(options.albumId)) {
    throw new PageNestError('Album ID must be a 20-character hex string.', { code: 'INVALID_ARGS' });
  }

  const loaded = [];
  for (const rawPath of filePaths) {
    const absPath = resolve(String(rawPath));
    const st = await stat(absPath).catch(() => null);
    if (!st || !st.isFile()) {
      throw new PageNestError(`File not found or not a regular file: ${rawPath}`, { code: 'FILE_NOT_FOUND' });
    }
    if (st.size === 0) {
      throw new PageNestError(`File is empty: ${rawPath}`, { code: 'EMPTY_FILE' });
    }
    const buf = await readFile(absPath);
    const mime = inferMimeType(absPath, buf);
    loaded.push({ name: basename(absPath), buf, mime });
  }

  const allItems = [];
  const batchSize = 10;
  for (let i = 0; i < loaded.length; i += batchSize) {
    const batch = loaded.slice(i, i + batchSize);
    const form = new FormData();
    form.set('visibility', visibility);
    if (options.albumId) form.set('album_id', options.albumId);
    if (options.title) form.set('title', String(options.title));
    if (options.description) form.set('description', String(options.description));
    for (const entry of batch) {
      form.append('files[]', new Blob([entry.buf], { type: entry.mime }), entry.name);
    }
    const result = await requestJson(config, '/api/images', {
      method: 'POST',
      body: form,
      authRequired: true,
    });
    for (const item of result.items || []) {
      allItems.push({
        id: item.id,
        title: item.title,
        filename: item.filename,
        mime: item.mime,
        width: item.width,
        height: item.height,
        size: item.size,
        visibility: item.effective_visibility || item.visibility,
        album_id: item.album_id ?? null,
        url: item.url,
        viewer_url: item.url_viewer,
        thumb_url: item.thumb_url,
        medium_url: item.medium_url,
        markdown: formatMarkdownSnippet(item),
      });
    }
  }
  return allItems;
}

export async function searchImages(config, options = {}) {
  const query = typeof options.query === 'string' ? options.query.trim() : '';
  const scope = options.scope === 'mine' ? 'mine' : 'public';
  if (scope === 'mine') requireToken(config);
  const limitRaw = options.limit === undefined ? 20 : Number(options.limit);
  if (!Number.isInteger(limitRaw) || limitRaw < 1 || limitRaw > 100) {
    throw new PageNestError('Search limit must be an integer between 1 and 100.', { code: 'INVALID_ARGS' });
  }
  const pageRaw = options.page === undefined ? 1 : Number(options.page);
  if (!Number.isInteger(pageRaw) || pageRaw < 1) {
    throw new PageNestError('Page must be an integer >= 1.', { code: 'INVALID_ARGS' });
  }
  const sort = options.sort || 'newest';
  if (!['newest', 'oldest', 'title', 'size'].includes(sort)) {
    throw new PageNestError('Sort must be newest, oldest, title, or size.', { code: 'INVALID_ARGS' });
  }

  const params = new URLSearchParams({
    type: 'images',
    q: query,
    per_page: String(limitRaw),
    page: String(pageRaw),
    sort,
  });
  if (scope === 'mine') params.set('scope', 'mine');

  const result = await requestJson(config, `/api/search?${params.toString()}`, {
    method: 'GET',
    authRequired: scope === 'mine',
  });
  const items = (result.items || []).map((item) => ({
    id: item.id,
    title: item.title,
    filename: item.filename,
    mime: item.mime,
    width: item.width,
    height: item.height,
    size: item.size,
    visibility: item.effective_visibility || item.visibility,
    album_id: item.album_id ?? null,
    url: item.url,
    viewer_url: item.url_viewer,
    thumb_url: item.thumb_url,
    medium_url: item.medium_url,
    markdown: formatMarkdownSnippet(item),
    captured_at: item.captured_at ?? null,
    created_at: item.created_at,
  }));
  return {
    query: result.query ?? query,
    scope,
    page: result.page ?? pageRaw,
    pages: result.pages ?? 1,
    total: result.total ?? items.length,
    items,
  };
}

export async function listAlbums(config, options = {}) {
  const scope = options.scope || (config.token ? 'mine' : 'public');
  if (!['public', 'mine'].includes(scope)) {
    throw new PageNestError('Scope must be public or mine.', { code: 'INVALID_ARGS' });
  }
  if (scope === 'mine') requireToken(config);
  const path = scope === 'mine' ? '/api/albums?scope=mine' : '/api/albums';
  const result = await requestJson(config, path, {
    method: 'GET',
    authRequired: scope === 'mine',
  });
  const items = (result.items || []).map((album) => ({
    id: album.id,
    title: album.title,
    description: album.description || '',
    visibility: album.visibility,
    effective_visibility: album.effective_visibility || album.visibility,
    image_count: Number(album.image_count || 0),
    url: album.url ? new URL(album.url, config.url).href : `${config.url}/album/${album.id}`,
    cover_url: album.cover_url || null,
    parent_id: album.parent_id ?? null,
    created_at: album.created_at,
    updated_at: album.updated_at,
  }));
  return { scope, count: items.length, items };
}

function assertHexId(id, label = 'id') {
  if (typeof id !== 'string' || !/^[a-f0-9]{20}$/.test(id)) {
    throw new PageNestError(`${label} must be a 20-character hex ID.`, { code: 'INVALID_ARGS' });
  }
  return id;
}

export async function getImage(config, id) {
  assertHexId(id, 'image id');
  const result = await requestJson(config, `/api/images/${id}`, {
    method: 'GET',
    authRequired: false,
  });
  const item = result.image;
  if (!item || typeof item !== 'object') {
    throw new PageNestError('Invalid image response payload.', { code: 'INVALID_JSON' });
  }
  const normalized = {
    id: item.id,
    title: item.title,
    description: item.description || '',
    filename: item.filename,
    mime: item.mime,
    extension: item.extension,
    width: item.width,
    height: item.height,
    size: item.size,
    visibility: item.visibility,
    effective_visibility: item.effective_visibility || item.visibility,
    album_id: item.album_id ?? null,
    album_title: item.album_title ?? null,
    url: item.url,
    viewer_url: item.url_viewer,
    thumb_url: item.thumb_url,
    medium_url: item.medium_url,
    markdown: formatMarkdownSnippet(item),
    tags: Array.isArray(item.tags) ? item.tags : [],
    category: item.category ?? null,
    exif_mode: item.exif_mode ?? 'preserve',
    exif: item.exif && typeof item.exif === 'object' ? item.exif : {},
    captured_at: item.captured_at ?? null,
    ai_caption: item.ai_caption || '',
    ocr_text: item.ocr_text || '',
    dominant_color: item.dominant_color ?? null,
    color_hue: item.color_hue ?? null,
    palette: Array.isArray(item.palette) ? item.palette : [],
    has_dhash: Boolean(item.has_dhash),
    sensitive: Boolean(item.sensitive),
    is_panorama: Boolean(item.is_panorama),
    owned: Boolean(item.owned),
    owner: item.owner ?? null,
    created_at: item.created_at,
    updated_at: item.updated_at,
  };
  if (Object.hasOwn(item, 'is_favorite')) {
    normalized.is_favorite = Boolean(item.is_favorite);
  }
  if (Object.hasOwn(item, 'ai_job')) {
    normalized.ai_job = item.ai_job ?? null;
  }
  return normalized;
}

export async function updateImage(config, id, options = {}) {
  requireToken(config);
  assertHexId(id, 'image id');
  const patch = {};
  if (options.title !== undefined) {
    if (typeof options.title !== 'string' || !options.title.trim()) {
      throw new PageNestError('title must be a non-empty string.', { code: 'INVALID_ARGS' });
    }
    patch.title = options.title.trim();
  }
  if (options.description !== undefined) {
    if (typeof options.description !== 'string') {
      throw new PageNestError('description must be a string.', { code: 'INVALID_ARGS' });
    }
    patch.description = options.description;
  }
  if (options.visibility !== undefined) {
    if (!['public', 'unlisted', 'private'].includes(options.visibility)) {
      throw new PageNestError('visibility must be public, unlisted, or private.', { code: 'INVALID_ARGS' });
    }
    patch.visibility = options.visibility;
  }
  const albumInput = options.albumId !== undefined ? options.albumId : options.album_id;
  if (albumInput !== undefined) {
    if (albumInput === null || albumInput === '') {
      patch.album_id = null;
    } else {
      patch.album_id = assertHexId(albumInput, 'album_id');
    }
  }
  if (options.tags !== undefined) {
    if (!Array.isArray(options.tags) || options.tags.length > 20) {
      throw new PageNestError('tags must be an array of up to 20 strings.', { code: 'INVALID_ARGS' });
    }
    patch.tags = options.tags.map((t) => String(t).trim()).filter(Boolean);
  }
  const hasFavorite = options.favorite !== undefined;
  if (hasFavorite && typeof options.favorite !== 'boolean') {
    throw new PageNestError('favorite must be a boolean.', { code: 'INVALID_ARGS' });
  }
  if (Object.keys(patch).length === 0 && !hasFavorite) {
    throw new PageNestError('Provide at least one field to update (title, description, visibility, album_id, tags, or favorite).', { code: 'INVALID_ARGS' });
  }

  let updated = null;
  if (Object.keys(patch).length > 0) {
    const patchRes = await requestJson(config, `/api/images/${id}`, {
      method: 'PATCH',
      body: patch,
      authRequired: true,
    });
    updated = patchRes.image;
  }
  if (hasFavorite) {
    const favRes = await requestJson(config, `/api/images/${id}/favorite`, {
      method: 'POST',
      body: { favorite: options.favorite },
      authRequired: true,
    });
    updated = favRes.image;
  }
  return {
    id: updated.id,
    title: updated.title,
    description: updated.description || '',
    visibility: updated.visibility,
    effective_visibility: updated.effective_visibility || updated.visibility,
    album_id: updated.album_id ?? null,
    tags: Array.isArray(updated.tags) ? updated.tags : [],
    is_favorite: Object.hasOwn(updated, 'is_favorite') ? Boolean(updated.is_favorite) : undefined,
    url: updated.url,
    viewer_url: updated.url_viewer,
    markdown: formatMarkdownSnippet(updated),
    updated_at: updated.updated_at,
  };
}

export async function deleteImage(config, id, options = {}) {
  requireToken(config);
  assertHexId(id, 'image id');
  const permanent = options.permanent === true;
  const suffix = permanent ? '?permanent=1' : '';
  const result = await requestJson(config, `/api/images/${id}${suffix}`, {
    method: 'DELETE',
    authRequired: true,
  });
  const trashed = Boolean(result.trashed);
  return {
    ok: true,
    id,
    trashed,
    permanent: !trashed,
    purge_after: result.purge_after ?? null,
  };
}

export async function createAlbum(config, options = {}) {
  requireToken(config);
  const title = typeof options.title === 'string' ? options.title.trim() : '';
  if (!title || title.length > 200) {
    throw new PageNestError('Album title must be between 1 and 200 characters.', { code: 'INVALID_ARGS' });
  }
  const visibility = options.visibility || 'public';
  if (!['public', 'unlisted', 'private'].includes(visibility)) {
    throw new PageNestError('Visibility must be public, unlisted, or private.', { code: 'INVALID_ARGS' });
  }
  const payload = {
    title,
    description: typeof options.description === 'string' ? options.description : '',
    visibility,
  };
  const parentInput = options.parentId !== undefined ? options.parentId : options.parent_id;
  if (parentInput !== undefined && parentInput !== null && parentInput !== '') {
    payload.parent_id = assertHexId(parentInput, 'parent_id');
  }
  const defaultSort = options.defaultSort ?? options.default_sort;
  if (defaultSort !== undefined && defaultSort !== '') {
    if (!['recent', 'oldest', 'captured', 'title', 'manual'].includes(defaultSort)) {
      throw new PageNestError('default_sort must be recent, oldest, captured, title, or manual.', { code: 'INVALID_ARGS' });
    }
    payload.default_sort = defaultSort;
  }
  const result = await requestJson(config, '/api/albums', {
    method: 'POST',
    body: payload,
    authRequired: true,
  });
  const album = result.album;
  return {
    id: album.id,
    title: album.title,
    description: album.description || '',
    visibility: album.visibility,
    effective_visibility: album.effective_visibility || album.visibility,
    parent_id: album.parent_id ?? null,
    default_sort: album.default_sort || 'recent',
    image_count: Number(album.image_count || 0),
    url: album.url ? new URL(album.url, config.url).href : `${config.url}/album/${album.id}`,
    created_at: album.created_at,
    updated_at: album.updated_at,
  };
}

export async function createShareLink(config, options = {}) {
  requireToken(config);
  const targetType = options.targetType;
  const targetId = options.targetId;
  if (!['image', 'album'].includes(targetType)) {
    throw new PageNestError('target_type must be "image" or "album".', { code: 'INVALID_ARGS' });
  }
  if (typeof targetId !== 'string' || !/^[a-f0-9]{20}$/.test(targetId)) {
    throw new PageNestError('target_id must be a 20-character hex ID.', { code: 'INVALID_ARGS' });
  }
  const payload = {
    target_type: targetType,
    target_id: targetId,
    allow_download: options.allowDownload !== false,
  };
  if (typeof options.label === 'string' && options.label.trim() !== '') {
    payload.label = options.label.trim();
  }
  if (typeof options.password === 'string' && options.password !== '') {
    payload.password = options.password;
  }
  if (typeof options.expiresIn === 'string' && options.expiresIn !== '') {
    payload.expires_in = options.expiresIn;
  }
  const result = await requestJson(config, '/api/shares', {
    method: 'POST',
    body: payload,
    authRequired: true,
  });
  return result.share;
}

export async function triggerAiAnalyze(config, id, options = {}) {
  requireToken(config);
  assertHexId(id, 'image_id');
  const body = {};
  if (options.tasks !== undefined) {
    if (!Array.isArray(options.tasks) || options.tasks.length === 0) {
      throw new PageNestError('tasks must be a non-empty array of caption, tags, or ocr.', { code: 'INVALID_ARGS' });
    }
    const allowed = ['caption', 'tags', 'ocr'];
    for (const task of options.tasks) {
      if (!allowed.includes(task)) {
        throw new PageNestError(`Invalid AI task "${task}"; expected caption, tags, or ocr.`, { code: 'INVALID_ARGS' });
      }
    }
    body.tasks = [...new Set(options.tasks)];
  }
  try {
    const result = await requestJson(config, `/api/images/${id}/ai-analyze`, {
      method: 'POST',
      body,
      authRequired: true,
    });
    return {
      ok: true,
      enabled: true,
      queued: Boolean(result.queued),
      already_queued: Boolean(result.already_queued),
      image_id: id,
      job: result.job ?? null,
    };
  } catch (error) {
    if (error instanceof PageNestError && error.status === 403 && /该功能已关闭|disabled/i.test(error.message)) {
      return {
        ok: false,
        enabled: false,
        queued: false,
        image_id: id,
        message: 'AI Vision / OCR tagging (ai_tagging) is disabled on this server. Enable "ai_tagging" in config/features.php or APP_FEATURES and configure an endpoint in /manage/ai.',
      };
    }
    throw error;
  }
}

export async function preflightHashes(config, hashes) {
  requireToken(config);
  if (!Array.isArray(hashes)) {
    throw new PageNestError('hashes must be an array of { sha256, size } objects.', { code: 'INVALID_ARGS' });
  }
  const normalized = [];
  const seen = new Set();
  for (const entry of hashes) {
    const sha256 = typeof entry?.sha256 === 'string' ? entry.sha256.toLowerCase() : '';
    const size = Number(entry?.size);
    if (!/^[a-f0-9]{64}$/.test(sha256)) {
      throw new PageNestError(`Invalid SHA-256 hash: ${entry?.sha256}`, { code: 'INVALID_ARGS' });
    }
    if (!Number.isInteger(size) || size < 1 || size > 256 * 1024 * 1024) {
      throw new PageNestError(`Invalid file size for preflight: ${entry?.size}`, { code: 'INVALID_ARGS' });
    }
    if (seen.has(sha256)) continue;
    seen.add(sha256);
    normalized.push({ sha256, size });
  }

  const matches = {};
  const batchSize = 50;
  for (let i = 0; i < normalized.length; i += batchSize) {
    const batch = normalized.slice(i, i + batchSize);
    const result = await requestJson(config, '/api/uploads/preflight', {
      method: 'POST',
      body: { hashes: batch },
      authRequired: true,
    });
    if (result?.matches && typeof result.matches === 'object') {
      for (const [hash, item] of Object.entries(result.matches)) {
        matches[hash] = item;
      }
    }
  }
  return matches;
}

async function readSyncState(statePath) {
  try {
    const raw = await readFile(statePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && parsed.files && typeof parsed.files === 'object' && !Array.isArray(parsed.files)) {
      return { version: 1, files: parsed.files };
    }
  } catch {}
  return { version: 1, files: {} };
}

async function atomicWriteJson(filePath, data) {
  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  try {
    await writeFile(tmpPath, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    await rename(tmpPath, filePath);
  } catch (error) {
    await unlink(tmpPath).catch(() => {});
    throw error;
  }
}

async function scanSyncFiles(rootDir, { recursive = false, statePath = '' } = {}) {
  const files = [];
  const absState = statePath ? resolve(statePath) : '';

  async function walk(currentDir) {
    const entries = await readdir(currentDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name === DEFAULT_SYNC_STATE_FILE) continue;
      const absPath = join(currentDir, entry.name);
      if (absState && absPath === absState) continue;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (recursive) await walk(absPath);
        continue;
      }
      if (!entry.isFile()) continue;
      const ext = extname(entry.name).toLowerCase();
      if (!SYNC_EXTENSIONS.has(ext)) continue;
      const st = await stat(absPath).catch(() => null);
      if (!st || !st.isFile() || st.size <= 0) continue;
      const relPath = relative(rootDir, absPath).split(sep).join('/');
      const relDirRaw = relative(rootDir, currentDir).split(sep).join('/');
      const relDir = relDirRaw === '.' ? '' : relDirRaw;
      const buf = await readFile(absPath);
      const sha256 = createHash('sha256').update(buf).digest('hex');
      files.push({
        absPath,
        relPath,
        relDir,
        size: st.size,
        mtimeMs: Math.round(st.mtimeMs),
        sha256,
      });
    }
  }

  await walk(rootDir);
  return files;
}

export async function syncDirectory(config, dirPath, options = {}) {
  requireToken(config);
  if (typeof dirPath !== 'string' || !dirPath.trim()) {
    throw new PageNestError('A directory path is required for sync.', { code: 'INVALID_ARGS' });
  }
  const absDir = resolve(dirPath.trim());
  const dirStat = await stat(absDir).catch(() => null);
  if (!dirStat || !dirStat.isDirectory()) {
    throw new PageNestError(`Directory not found: ${dirPath}`, { code: 'INVALID_ARGS' });
  }
  const visibility = options.visibility || 'public';
  if (!['public', 'unlisted', 'private'].includes(visibility)) {
    throw new PageNestError('Visibility must be public, unlisted, or private.', { code: 'INVALID_ARGS' });
  }
  const baseAlbumId = options.albumId ? assertHexId(options.albumId, 'album_id') : null;
  const recursive = Boolean(options.recursive);
  const dryRun = Boolean(options.dryRun);
  const statePath = options.statePath ? resolve(String(options.statePath)) : join(absDir, DEFAULT_SYNC_STATE_FILE);

  const syncState = await readSyncState(statePath);
  const scanned = await scanSyncFiles(absDir, { recursive, statePath });

  let skippedCache = 0;
  let skippedPreflight = 0;
  let stateDirty = false;
  const uncached = [];

  for (const file of scanned) {
    const cached = syncState.files[file.relPath];
    if (cached && cached.size === file.size && cached.sha256 === file.sha256 && typeof cached.image_id === 'string' && cached.image_id) {
      skippedCache += 1;
    } else {
      uncached.push(file);
    }
  }

  const preflightCandidates = uncached
    .filter((f) => f.size <= 256 * 1024 * 1024)
    .map((f) => ({ sha256: f.sha256, size: f.size }));
  const matches = preflightCandidates.length > 0
    ? await preflightHashes(config, preflightCandidates)
    : {};

  const toUpload = [];
  for (const file of uncached) {
    const match = matches[file.sha256];
    if (match && typeof match.id === 'string' && match.id) {
      skippedPreflight += 1;
      syncState.files[file.relPath] = {
        sha256: file.sha256,
        size: file.size,
        mtimeMs: file.mtimeMs,
        image_id: match.id,
        album_id: match.album_id ?? baseAlbumId,
        synced_at: new Date().toISOString(),
      };
      stateDirty = true;
    } else {
      toUpload.push(file);
    }
  }

  const albumIdByRelDir = new Map();
  albumIdByRelDir.set('', baseAlbumId);
  const albumsToCreate = [];
  const albumsCreated = [];

  if (recursive) {
    const neededDirs = [...new Set(toUpload.map((f) => f.relDir).filter(Boolean))]
      .sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b));
    if (neededDirs.length > 0) {
      const existing = await listAlbums(config, { scope: 'mine' });
      const childLookup = new Map();
      for (const alb of existing.items || []) {
        const key = `${alb.parent_id || ''}\0${alb.title}`;
        if (!childLookup.has(key)) childLookup.set(key, alb.id);
      }
      const plannedLookup = new Map();

      for (const relDir of neededDirs) {
        const segments = relDir.split('/').filter(Boolean);
        let parentKey = baseAlbumId || '';
        let builtPath = '';
        for (const segment of segments) {
          builtPath = builtPath ? `${builtPath}/${segment}` : segment;
          if (albumIdByRelDir.has(builtPath)) {
            parentKey = albumIdByRelDir.get(builtPath) || '';
            continue;
          }
          const lookupKey = `${parentKey}\0${segment}`;
          if (childLookup.has(lookupKey)) {
            const id = childLookup.get(lookupKey);
            albumIdByRelDir.set(builtPath, id);
            parentKey = id;
          } else if (dryRun) {
            if (!plannedLookup.has(lookupKey)) {
              const placeholder = `planned:${builtPath}`;
              plannedLookup.set(lookupKey, placeholder);
              albumsToCreate.push(builtPath);
            }
            const id = plannedLookup.get(lookupKey);
            albumIdByRelDir.set(builtPath, id);
            parentKey = id;
          } else {
            const created = await createAlbum(config, {
              title: segment,
              parentId: parentKey || undefined,
              visibility,
            });
            childLookup.set(lookupKey, created.id);
            albumIdByRelDir.set(builtPath, created.id);
            albumsCreated.push({ path: builtPath, id: created.id, title: created.title, parent_id: created.parent_id });
            parentKey = created.id;
          }
        }
      }
    }
  }

  if (dryRun) {
    return {
      ok: true,
      dry_run: true,
      directory: absDir,
      state_file: statePath,
      total_files: scanned.length,
      uploaded: 0,
      would_upload: toUpload.length,
      skipped_cache: skippedCache,
      skipped_preflight: skippedPreflight,
      albums_to_create: albumsToCreate,
      albums_created: [],
      items: [],
      errors: [],
    };
  }

  const uploadedItems = [];
  const errors = [];
  const grouped = new Map();
  for (const file of toUpload) {
    const targetAlbumId = albumIdByRelDir.get(file.relDir) ?? baseAlbumId;
    const key = targetAlbumId || '';
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push(file);
  }

  for (const [albumKey, files] of grouped.entries()) {
    const albumId = albumKey || undefined;
    try {
      const resultItems = await uploadFiles(config, files.map((f) => f.absPath), { albumId, visibility });
      for (let i = 0; i < files.length; i += 1) {
        const file = files[i];
        const remote = resultItems[i];
        if (!remote?.id) continue;
        syncState.files[file.relPath] = {
          sha256: file.sha256,
          size: file.size,
          mtimeMs: file.mtimeMs,
          image_id: remote.id,
          album_id: remote.album_id ?? (albumId || null),
          synced_at: new Date().toISOString(),
        };
        stateDirty = true;
        uploadedItems.push({ ...remote, local_path: file.relPath });
      }
    } catch (error) {
      errors.push({
        album_id: albumId || null,
        files: files.map((f) => f.relPath),
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  if (stateDirty) {
    await atomicWriteJson(statePath, syncState);
  }

  return {
    ok: errors.length === 0,
    dry_run: false,
    directory: absDir,
    state_file: statePath,
    total_files: scanned.length,
    uploaded: uploadedItems.length,
    would_upload: 0,
    skipped_cache: skippedCache,
    skipped_preflight: skippedPreflight,
    albums_to_create: [],
    albums_created: albumsCreated,
    items: uploadedItems,
    errors,
  };
}

export async function watchDirectory(config, dirPath, options = {}, onResult = () => {}) {
  const absDir = resolve(String(dirPath || '').trim());
  const statePath = options.statePath ? resolve(String(options.statePath)) : join(absDir, DEFAULT_SYNC_STATE_FILE);
  const recursive = Boolean(options.recursive);
  const debounceMs = Number.isInteger(options.debounceMs) && options.debounceMs >= 50 ? options.debounceMs : 400;

  let running = false;
  let dirty = false;
  let timer = null;
  let closed = false;

  const runSync = async () => {
    if (closed) return;
    if (running) {
      dirty = true;
      return;
    }
    running = true;
    try {
      const result = await syncDirectory(config, absDir, options);
      onResult(result);
    } catch (error) {
      onResult({ ok: false, error: error instanceof Error ? error.message : String(error) });
    } finally {
      running = false;
      if (dirty && !closed) {
        dirty = false;
        void runSync();
      }
    }
  };

  await runSync();

  const watcher = fsWatch(absDir, { recursive }, (_eventType, filename) => {
    if (closed || !filename) return;
    const base = basename(String(filename));
    if (base.startsWith('.') || base === DEFAULT_SYNC_STATE_FILE || base.includes('.tmp-')) return;
    const full = resolve(absDir, String(filename));
    if (full === statePath) return;
    const ext = extname(base).toLowerCase();
    if (ext && !SYNC_EXTENSIONS.has(ext)) return;
    clearTimeout(timer);
    timer = setTimeout(() => { void runSync(); }, debounceMs);
  });

  const close = () => {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    watcher.close();
  };

  return { watcher, close };
}

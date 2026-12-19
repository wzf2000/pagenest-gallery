// Zero-dependency Node.js 22 HTTP client & config loader for PageNest Gallery CLI & MCP server.
import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, extname, join, resolve } from 'node:path';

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

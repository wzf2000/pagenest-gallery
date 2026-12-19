#!/usr/bin/env node
// Zero-dependency Node.js 22 STDIO JSON-RPC 2.0 MCP Server for PageNest Gallery.
// Supports both newline-delimited JSON (NDJSON) and Content-Length framed JSON-RPC messages.
import {
  PageNestError,
  createAlbum,
  createShareLink,
  deleteImage,
  getImage,
  listAlbums,
  resolveConfig,
  searchImages,
  triggerAiAnalyze,
  updateImage,
  uploadFiles,
} from './pagenest-client.mjs';

const SERVER_INFO = {
  name: 'pagenest-gallery-mcp',
  version: '3.4.0',
};

const DEFAULT_PROTOCOL_VERSION = '2024-11-05';

const TOOLS = [
  {
    name: 'upload_image',
    description: 'Upload a local image or video file to PageNest Gallery and return its ID, direct URL, Markdown snippet, and viewer URL.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['file_path'],
      properties: {
        file_path: {
          type: 'string',
          minLength: 1,
          description: 'Path to the local image or video file to upload.',
        },
        title: {
          type: 'string',
          maxLength: 200,
          description: 'Optional image title.',
        },
        description: {
          type: 'string',
          maxLength: 5000,
          description: 'Optional image description.',
        },
        album_id: {
          type: 'string',
          pattern: '^[a-f0-9]{20}$',
          description: 'Optional 20-character target album ID.',
        },
        visibility: {
          type: 'string',
          enum: ['public', 'unlisted', 'private'],
          default: 'public',
          description: 'Visibility of the uploaded image.',
        },
      },
    },
  },
  {
    name: 'search_images',
    description: 'Search images in PageNest Gallery using FTS5 keywords (title, description, filename, tags, AI caption, OCR text) and operators: color:, favorite:, camera:, mime:, panorama:, album:, tag:, category:, user:, visibility:, after:, before:, min_size:, max_size:, min_width:, max_width:, min_height:, max_height:.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['query'],
      properties: {
        query: {
          type: 'string',
          maxLength: 1000,
          description: 'Search query string supporting FTS5 text and operators (e.g. color:red, color:#2f6f4e, favorite:1, camera:Sony, mime:image/webp, panorama:1, album:<id|title>, tag:<name>, after:2026-01-01).',
        },
        scope: {
          type: 'string',
          enum: ['public', 'mine'],
          default: 'public',
          description: 'Search public gallery or authenticated user images (required for favorite:).',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 100,
          default: 20,
          description: 'Maximum results per page (1-100).',
        },
        page: {
          type: 'integer',
          minimum: 1,
          default: 1,
          description: 'Page number (>= 1).',
        },
        sort: {
          type: 'string',
          enum: ['newest', 'oldest', 'title', 'size'],
          default: 'newest',
          description: 'Result ordering.',
        },
      },
    },
  },
  {
    name: 'get_image',
    description: 'Fetch full metadata for a single image or video by ID, including URLs, viewer link, tags, EXIF, AI caption, OCR text, dominant color palette, and owner favorite state.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['id'],
      properties: {
        id: {
          type: 'string',
          pattern: '^[a-f0-9]{20}$',
          description: '20-character hex image ID.',
        },
      },
    },
  },
  {
    name: 'update_image',
    description: 'Update image metadata (title, description, visibility, album assignment, tags) and/or favorite state for an image owned by the authenticated user.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['id'],
      properties: {
        id: {
          type: 'string',
          pattern: '^[a-f0-9]{20}$',
          description: '20-character hex image ID.',
        },
        title: {
          type: 'string',
          minLength: 1,
          maxLength: 200,
          description: 'New image title.',
        },
        description: {
          type: 'string',
          maxLength: 5000,
          description: 'New image description.',
        },
        visibility: {
          type: 'string',
          enum: ['public', 'unlisted', 'private'],
          description: 'Updated visibility.',
        },
        album_id: {
          type: ['string', 'null'],
          pattern: '^[a-f0-9]{20}$',
          description: 'Target 20-character album ID, or null to remove from album.',
        },
        tags: {
          type: 'array',
          maxItems: 20,
          items: { type: 'string', minLength: 1, maxLength: 50 },
          description: 'Replacement tag list (up to 20 tags).',
        },
        favorite: {
          type: 'boolean',
          description: 'Set favorite state (calls POST /api/images/:id/favorite).',
        },
      },
    },
  },
  {
    name: 'delete_image',
    description: 'Delete an image owned by the authenticated user. Moves to the Recycle Bin by default, or permanently deletes when permanent is true.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['id'],
      properties: {
        id: {
          type: 'string',
          pattern: '^[a-f0-9]{20}$',
          description: '20-character hex image ID.',
        },
        permanent: {
          type: 'boolean',
          default: false,
          description: 'If true, permanently purge instead of soft-deleting to the Recycle Bin.',
        },
      },
    },
  },
  {
    name: 'list_albums',
    description: 'List public albums or the authenticated user’s own albums in PageNest Gallery.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        scope: {
          type: 'string',
          enum: ['public', 'mine'],
          default: 'mine',
          description: 'Album listing scope ("mine" requires API token; "public" lists public albums).',
        },
      },
    },
  },
  {
    name: 'create_album',
    description: 'Create a new album (optionally nested under a parent album) owned by the authenticated user.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['title'],
      properties: {
        title: {
          type: 'string',
          minLength: 1,
          maxLength: 200,
          description: 'Album title (1-200 characters).',
        },
        description: {
          type: 'string',
          maxLength: 5000,
          description: 'Optional album description.',
        },
        visibility: {
          type: 'string',
          enum: ['public', 'unlisted', 'private'],
          default: 'public',
          description: 'Album visibility.',
        },
        parent_id: {
          type: ['string', 'null'],
          pattern: '^[a-f0-9]{20}$',
          description: 'Optional 20-character parent album ID for nested hierarchies.',
        },
        default_sort: {
          type: 'string',
          enum: ['recent', 'oldest', 'captured', 'title', 'manual'],
          description: 'Optional default image sort order inside this album.',
        },
      },
    },
  },
  {
    name: 'create_share_link',
    description: 'Create a revocable share link (/s/:token) for an image or album with optional label, password, expiration, and download toggle.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['target_type', 'target_id'],
      properties: {
        target_type: {
          type: 'string',
          enum: ['image', 'album'],
          description: 'Share target type.',
        },
        target_id: {
          type: 'string',
          pattern: '^[a-f0-9]{20}$',
          description: '20-character hex ID of the image or album.',
        },
        label: {
          type: 'string',
          maxLength: 120,
          description: 'Optional descriptive label.',
        },
        password: {
          type: 'string',
          minLength: 4,
          maxLength: 256,
          description: 'Optional visitor unlock password (4-256 characters).',
        },
        allow_download: {
          type: 'boolean',
          default: true,
          description: 'Whether visitors may download originals.',
        },
        expires_in: {
          type: 'string',
          enum: ['1h', '1d', '7d', '30d', '90d', '1y'],
          description: 'Optional relative expiration window.',
        },
      },
    },
  },
  {
    name: 'trigger_ai_analyze',
    description: 'Enqueue optional AI Vision / screenshot OCR analysis for an image (POST /api/images/:id/ai-analyze). Returns the queued job when ai_tagging is enabled, or a clear enabled:false notice when disabled.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['image_id'],
      properties: {
        image_id: {
          type: 'string',
          pattern: '^[a-f0-9]{20}$',
          description: '20-character hex image ID to analyze.',
        },
        tasks: {
          type: 'array',
          minItems: 1,
          maxItems: 3,
          items: { type: 'string', enum: ['caption', 'tags', 'ocr'] },
          description: 'Optional subset of AI tasks to run.',
        },
      },
    },
  },
];

function sendFrame(payload, framingMode) {
  const json = JSON.stringify(payload);
  if (framingMode === 'content-length') {
    const byteLength = Buffer.byteLength(json, 'utf8');
    process.stdout.write(`Content-Length: ${byteLength}\r\n\r\n${json}`);
  } else {
    process.stdout.write(`${json}\n`);
  }
}

function sendResult(id, result, framingMode) {
  sendFrame({ jsonrpc: '2.0', id, result }, framingMode);
}

function sendError(id, code, message, framingMode, data = undefined) {
  const error = data === undefined ? { code, message } : { code, message, data };
  sendFrame({ jsonrpc: '2.0', id: id ?? null, error }, framingMode);
}

function assertPlainObject(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new PageNestError(`${label} must be a JSON object.`, { code: 'INVALID_ARGS' });
  }
}

async function runTool(name, args) {
  assertPlainObject(args || {}, 'arguments');
  const config = await resolveConfig();

  if (name === 'upload_image') {
    if (typeof args.file_path !== 'string' || !args.file_path.trim()) {
      throw new PageNestError('file_path must be a non-empty string.', { code: 'INVALID_ARGS' });
    }
    const items = await uploadFiles(config, [args.file_path], {
      title: args.title,
      description: args.description,
      albumId: args.album_id,
      visibility: args.visibility || 'public',
    });
    const uploaded = items[0];
    return {
      id: uploaded.id,
      title: uploaded.title,
      filename: uploaded.filename,
      mime: uploaded.mime,
      width: uploaded.width,
      height: uploaded.height,
      size: uploaded.size,
      visibility: uploaded.visibility,
      album_id: uploaded.album_id,
      url: uploaded.url,
      markdown: uploaded.markdown,
      viewer_url: uploaded.viewer_url,
      thumb_url: uploaded.thumb_url,
      medium_url: uploaded.medium_url,
    };
  }

  if (name === 'search_images') {
    if (typeof args.query !== 'string') {
      throw new PageNestError('query must be a string.', { code: 'INVALID_ARGS' });
    }
    return await searchImages(config, {
      query: args.query,
      scope: args.scope || 'public',
      limit: args.limit === undefined ? 20 : args.limit,
      page: args.page === undefined ? 1 : args.page,
      sort: args.sort || 'newest',
    });
  }

  if (name === 'get_image') {
    return await getImage(config, args.id);
  }

  if (name === 'update_image') {
    return await updateImage(config, args.id, {
      title: args.title,
      description: args.description,
      visibility: args.visibility,
      albumId: args.album_id,
      tags: args.tags,
      favorite: args.favorite,
    });
  }

  if (name === 'delete_image') {
    return await deleteImage(config, args.id, {
      permanent: args.permanent === true,
    });
  }

  if (name === 'list_albums') {
    const scope = args.scope || (config.token ? 'mine' : 'public');
    return await listAlbums(config, { scope });
  }

  if (name === 'create_album') {
    return await createAlbum(config, {
      title: args.title,
      description: args.description,
      visibility: args.visibility || 'public',
      parentId: args.parent_id,
      defaultSort: args.default_sort,
    });
  }

  if (name === 'create_share_link') {
    const share = await createShareLink(config, {
      targetType: args.target_type,
      targetId: args.target_id,
      label: args.label,
      password: args.password,
      allowDownload: args.allow_download !== false,
      expiresIn: args.expires_in,
    });
    return {
      id: share.id,
      token: share.token,
      url: share.url,
      share_url: share.share_url,
      target_type: share.target_type,
      target_id: share.target_id,
      label: share.label,
      allow_download: share.allow_download,
      has_password: share.has_password,
      expires_at: share.expires_at,
      created_at: share.created_at,
    };
  }

  if (name === 'trigger_ai_analyze') {
    return await triggerAiAnalyze(config, args.image_id, {
      tasks: args.tasks,
    });
  }

  return null;
}

async function handleRequest(message, framingMode) {
  if (!message || typeof message !== 'object' || Array.isArray(message) || message.jsonrpc !== '2.0') {
    sendError(message?.id ?? null, -32600, 'Invalid Request', framingMode);
    return;
  }

  const hasId = Object.hasOwn(message, 'id') && message.id !== undefined && message.id !== null;
  const { id, method, params } = message;

  if (typeof method !== 'string' || !method) {
    if (hasId) sendError(id, -32600, 'Invalid Request: missing method', framingMode);
    return;
  }

  // Notifications have no id and require no response.
  if (!hasId) {
    return;
  }

  if (method === 'initialize') {
    const requestedVersion = typeof params?.protocolVersion === 'string' && params.protocolVersion
      ? params.protocolVersion
      : DEFAULT_PROTOCOL_VERSION;
    sendResult(id, {
      protocolVersion: requestedVersion,
      capabilities: {
        tools: { listChanged: false },
      },
      serverInfo: SERVER_INFO,
    }, framingMode);
    return;
  }

  if (method === 'ping') {
    sendResult(id, {}, framingMode);
    return;
  }

  if (method === 'tools/list') {
    sendResult(id, { tools: TOOLS }, framingMode);
    return;
  }

  if (method === 'tools/call') {
    const toolName = params?.name;
    if (typeof toolName !== 'string' || !TOOLS.some((tool) => tool.name === toolName)) {
      sendError(id, -32602, `Unknown tool: ${String(toolName || '')}`, framingMode);
      return;
    }
    try {
      const output = await runTool(toolName, params?.arguments || {});
      sendResult(id, {
        content: [{ type: 'text', text: JSON.stringify(output, null, 2) }],
        structuredContent: output,
        isError: false,
      }, framingMode);
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error);
      sendResult(id, {
        content: [{ type: 'text', text: errMsg }],
        isError: true,
      }, framingMode);
    }
    return;
  }

  sendError(id, -32601, `Method not found: ${method}`, framingMode);
}

let buffer = Buffer.alloc(0);
let lastFramingMode = 'ndjson';
let stdinEnded = false;
let pendingTasks = 0;
let taskChain = Promise.resolve();

function maybeExit() {
  if (stdinEnded && pendingTasks === 0) {
    process.exit(0);
  }
}

function enqueueMessage(rawText, framingMode) {
  lastFramingMode = framingMode;
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    sendError(null, -32700, 'Parse error', framingMode);
    return;
  }
  pendingTasks += 1;
  taskChain = taskChain
    .then(() => handleRequest(parsed, framingMode))
    .catch((err) => {
      if (parsed && Object.hasOwn(parsed, 'id') && parsed.id !== null && parsed.id !== undefined) {
        sendError(parsed.id, -32603, err instanceof Error ? err.message : 'Internal error', framingMode);
      }
    })
    .finally(() => {
      pendingTasks -= 1;
      maybeExit();
    });
}

function skipLeadingWhitespace() {
  let offset = 0;
  while (offset < buffer.length) {
    const ch = buffer[offset];
    if (ch === 0x20 || ch === 0x09 || ch === 0x0d || ch === 0x0a) {
      offset += 1;
    } else {
      break;
    }
  }
  if (offset > 0) buffer = buffer.subarray(offset);
}

function drainBuffer(flushTrailing = false) {
  while (buffer.length > 0) {
    skipLeadingWhitespace();
    if (buffer.length === 0) break;

    const headPreview = buffer.subarray(0, Math.min(buffer.length, 32)).toString('ascii');
    if (/^content-length\s*:/i.test(headPreview)) {
      let sepIndex = buffer.indexOf('\r\n\r\n');
      let sepLength = 4;
      const lfSep = buffer.indexOf('\n\n');
      if (lfSep !== -1 && (sepIndex === -1 || lfSep < sepIndex)) {
        sepIndex = lfSep;
        sepLength = 2;
      }
      if (sepIndex === -1) break;

      const headerBlock = buffer.subarray(0, sepIndex).toString('ascii');
      const match = /content-length\s*:\s*(\d+)/i.exec(headerBlock);
      if (!match) {
        buffer = buffer.subarray(sepIndex + sepLength);
        sendError(null, -32700, 'Invalid Content-Length header', 'content-length');
        continue;
      }
      const byteLength = Number(match[1]);
      const bodyStart = sepIndex + sepLength;
      if (buffer.length < bodyStart + byteLength) break;

      const bodyText = buffer.subarray(bodyStart, bodyStart + byteLength).toString('utf8');
      buffer = buffer.subarray(bodyStart + byteLength);
      enqueueMessage(bodyText, 'content-length');
      continue;
    }

    const nlIndex = buffer.indexOf(0x0a);
    if (nlIndex === -1) {
      if (!flushTrailing) break;
      const trailing = buffer.toString('utf8').trim();
      buffer = Buffer.alloc(0);
      if (trailing) enqueueMessage(trailing, 'ndjson');
      break;
    }
    const line = buffer.subarray(0, nlIndex).toString('utf8').trim();
    buffer = buffer.subarray(nlIndex + 1);
    if (line) enqueueMessage(line, 'ndjson');
  }
}

process.stdin.on('data', (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  drainBuffer(false);
});

process.stdin.on('end', () => {
  drainBuffer(true);
  stdinEnded = true;
  maybeExit();
});

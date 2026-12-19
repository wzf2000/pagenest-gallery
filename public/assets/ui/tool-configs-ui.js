// Writing tool configuration generators for PicGo/PicList, Typora, Obsidian, uPic, Raycast, and ShareX.
// Pure generator functions have zero DOM dependencies so they can be unit-tested directly in Node.js.

export const DEFAULT_TOKEN_PLACEHOLDER = '<YOUR_API_TOKEN>';

export const TOOL_CONFIG_TARGETS = [
  {
    id: 'picgo',
    label: 'PicGo / PicList',
    filename: 'pagenest-picgo.json',
    mime: 'application/json; charset=utf-8',
    hintKey: '在 PicGo / PicList 中安装 web-uploader 插件或导入自定义 Web 图床配置，将上传地址与请求头填入对应字段。',
  },
  {
    id: 'typora',
    label: 'Typora',
    filename: 'pagenest-typora-upload.sh',
    mime: 'text/x-shellscript; charset=utf-8',
    hintKey: '在 Typora 偏好设置 → 图像 → 上传服务选择「Custom Command」，保存此脚本并赋予可执行权限（chmod +x）后填写脚本路径即可。',
  },
  {
    id: 'obsidian',
    label: 'Obsidian',
    filename: 'pagenest-obsidian.json',
    mime: 'application/json; charset=utf-8',
    hintKey: '适用于 Obsidian Image Auto Upload（PicGo-Core 配置）或 Custom Image Uploader 插件；亦可使用内置命令行模板调用 pagenest-cli.mjs。',
  },
  {
    id: 'upic',
    label: 'uPic',
    filename: 'pagenest-upic.json',
    mime: 'application/json; charset=utf-8',
    hintKey: '在 macOS uPic 偏好设置 → 图床 → 添加「自定义」图床，参照下方字段填入 URL、请求头与返回路径。',
  },
  {
    id: 'raycast',
    label: 'Raycast',
    filename: 'pagenest-upload.sh',
    mime: 'text/x-shellscript; charset=utf-8',
    hintKey: '将脚本放入 Raycast Script Commands 目录并执行 chmod +x，即可一键上传剪贴板图片并自动复制 Markdown/直链。',
  },
  {
    id: 'sharex',
    label: 'ShareX',
    filename: 'pagenest-sharex.sxcu',
    mime: 'application/json; charset=utf-8',
    hintKey: '保存为 .sxcu 文件后双击或拖入 ShareX 即可导入；如需更换绑定相册或令牌可在此重新生成。',
  },
];

function normalizeOrigin(rawOrigin) {
  if (typeof rawOrigin !== 'string' || !rawOrigin.trim()) {
    return 'https://gallery.example.com';
  }
  try {
    const parsed = new URL(rawOrigin.trim());
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.origin;
    }
  } catch {}
  return 'https://gallery.example.com';
}

function normalizeToken(rawToken) {
  const token = typeof rawToken === 'string' ? rawToken.trim() : '';
  return token || DEFAULT_TOKEN_PLACEHOLDER;
}

function normalizeAlbumId(rawAlbumId) {
  const value = typeof rawAlbumId === 'string' ? rawAlbumId.trim() : '';
  return /^[a-f0-9]{20}$/.test(value) ? value : '';
}

function normalizeSiteName(rawSiteName) {
  const value = typeof rawSiteName === 'string' ? rawSiteName.replace(/[\r\n\t]+/g, ' ').trim() : '';
  return value || 'PageNest Gallery';
}

function shellSingleQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

export function generateToolConfig(toolId, options = {}) {
  const target = TOOL_CONFIG_TARGETS.find((item) => item.id === toolId);
  if (!target) {
    throw new Error(`Unsupported tool target: ${toolId}`);
  }
  const origin = normalizeOrigin(options.origin);
  const token = normalizeToken(options.token);
  const albumId = normalizeAlbumId(options.albumId);
  const siteName = normalizeSiteName(options.siteName);
  const uploadV1Url = `${origin}/api/1/upload`;
  const uploadV2Url = `${origin}/api/images`;

  let content = '';
  if (toolId === 'picgo') {
    const customBodyObj = { format: 'json' };
    if (albumId) customBodyObj.album_id = albumId;
    const config = {
      picBed: {
        current: 'web-uploader',
        uploader: 'web-uploader',
        'web-uploader': {
          url: uploadV1Url,
          paramName: 'source',
          jsonPath: 'image.url',
          customHeader: JSON.stringify({ 'X-API-Key': token }),
          customBody: JSON.stringify(customBodyObj),
        },
      },
    };
    content = `${JSON.stringify(config, null, 2)}\n`;
  } else if (toolId === 'typora') {
    const albumFlag = albumId ? ` --album ${shellSingleQuote(albumId)}` : '';
    content = [
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      '',
      `# ${siteName} — Typora Custom Image Uploader`,
      '# Usage in Typora Preferences -> Image -> Custom Command:',
      `#   /path/to/pagenest-typora-upload.sh`,
      '# Or inline one-liner (with pagenest-cli.mjs):',
      `#   node /path/to/integrations/mcp-cli/pagenest-cli.mjs upload --url ${shellSingleQuote(origin)} --token ${shellSingleQuote(token)}${albumFlag} --format url`,
      '',
      `export PAGENEST_URL=${shellSingleQuote(origin)}`,
      `export PAGENEST_TOKEN=${shellSingleQuote(token)}`,
      ...(albumId ? [`ALBUM_ID=${shellSingleQuote(albumId)}`] : []),
      'CLI_PATH="${PAGENEST_CLI_PATH:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/pagenest-cli.mjs}"',
      '',
      'if [[ $# -eq 0 ]]; then',
      '  echo "Usage: $0 <image-file...>" >&2',
      '  exit 2',
      'fi',
      '',
      'if [[ -f "$CLI_PATH" ]] && command -v node >/dev/null 2>&1; then',
      `  exec node "$CLI_PATH" upload${albumId ? ' --album "$ALBUM_ID"' : ''} --format url "$@"`,
      'fi',
      '',
      'for file in "$@"; do',
      '  curl -fsS -X POST \\',
      '    -H "Authorization: Bearer ${PAGENEST_TOKEN}" \\',
      '    -F "format=txt" \\',
      ...(albumId ? ['    -F "album_id=${ALBUM_ID}" \\'] : []),
      `    -F "source=@$file" \\`,
      `    ${shellSingleQuote(uploadV1Url)}`,
      '  printf "\\n"',
      'done',
      '',
    ].join('\n');
  } else if (toolId === 'obsidian') {
    const albumFlag = albumId ? ` --album ${shellSingleQuote(albumId)}` : '';
    const customBodyObj = { format: 'json' };
    if (albumId) customBodyObj.album_id = albumId;
    const config = {
      name: `${siteName} Obsidian Uploader`,
      uploadEndpoint: uploadV1Url,
      restEndpoint: uploadV2Url,
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'X-API-Key': token,
      },
      formData: {
        source: '<FILE>',
        format: 'json',
        ...(albumId ? { album_id: albumId } : {}),
      },
      responseUrlPath: 'image.url',
      customCommand: `node /path/to/integrations/mcp-cli/pagenest-cli.mjs upload --url ${shellSingleQuote(origin)} --token ${shellSingleQuote(token)}${albumFlag} --format url`,
      picgoCoreConfig: {
        picBed: {
          uploader: 'web-uploader',
          'web-uploader': {
            url: uploadV1Url,
            paramName: 'source',
            jsonPath: 'image.url',
            customHeader: JSON.stringify({ 'X-API-Key': token }),
            customBody: JSON.stringify(customBodyObj),
          },
        },
      },
    };
    content = `${JSON.stringify(config, null, 2)}\n`;
  } else if (toolId === 'upic') {
    const bodys = [{ key: 'format', value: 'json' }];
    if (albumId) bodys.push({ key: 'album_id', value: albumId });
    const config = {
      name: siteName,
      url: uploadV1Url,
      method: 'POST',
      field: 'source',
      domain: origin,
      saveKeyPath: '',
      suffix: '',
      headers: [
        { key: 'X-API-Key', value: token },
      ],
      bodys,
      resultPath: ['image', 'url'],
    };
    content = `${JSON.stringify(config, null, 2)}\n`;
  } else if (toolId === 'raycast') {
    content = [
      '#!/usr/bin/env bash',
      '',
      '# Required parameters:',
      '# @raycast.schemaVersion 1',
      `# @raycast.title Upload Clipboard to ${siteName}`,
      '# @raycast.mode compact',
      '',
      '# Optional parameters:',
      '# @raycast.icon 🖼️',
      `# @raycast.packageName ${siteName}`,
      '# @raycast.argument1 { "type": "dropdown", "placeholder": "Format", "optional": true, "data": [{"title": "Markdown", "value": "markdown"}, {"title": "Direct URL", "value": "url"}] }',
      '',
      'set -euo pipefail',
      `export PAGENEST_URL=${shellSingleQuote(origin)}`,
      `export PAGENEST_TOKEN=${shellSingleQuote(token)}`,
      ...(albumId ? [`ALBUM_ID=${shellSingleQuote(albumId)}`] : []),
      'CLI_PATH="${PAGENEST_CLI_PATH:-$HOME/.config/pagenest/pagenest-cli.mjs}"',
      'FORMAT="${1:-markdown}"',
      '',
      'TMP_IMG="$(mktemp "${TMPDIR:-/tmp}/pagenest-clip.XXXXXX.png")"',
      'trap \'rm -f "$TMP_IMG"\' EXIT',
      '',
      'if command -v pngpaste >/dev/null 2>&1; then',
      '  pngpaste "$TMP_IMG"',
      'else',
      '  osascript -e "set pngData to the clipboard as «class PNGf»" -e "set f to open for access POSIX file \\"$TMP_IMG\\" with write permission" -e "write pngData to f" -e "close access f"',
      'fi',
      '',
      'if [[ -f "$CLI_PATH" ]] && command -v node >/dev/null 2>&1; then',
      `  OUT="$(node "$CLI_PATH" upload "$TMP_IMG"${albumId ? ' --album "$ALBUM_ID"' : ''} --format "$FORMAT")"`,
      'else',
      '  URL_OUT="$(curl -fsS -X POST -H "X-API-Key: ${PAGENEST_TOKEN}" -F "format=txt" '
        + (albumId ? '-F "album_id=${ALBUM_ID}" ' : '')
        + `-F "source=@$TMP_IMG" ${shellSingleQuote(uploadV1Url)})"`,
      '  if [[ "$FORMAT" == "markdown" ]]; then',
      '    OUT="![clipboard]($URL_OUT)"',
      '  else',
      '    OUT="$URL_OUT"',
      '  fi',
      'fi',
      '',
      'printf "%s" "$OUT" | pbcopy',
      'echo "Uploaded & copied: $OUT"',
      '',
    ].join('\n');
  } else if (toolId === 'sharex') {
    const args = { format: 'json' };
    if (albumId) args.album_id = albumId;
    const config = {
      Version: '15.0.0',
      Name: siteName,
      DestinationType: 'ImageUploader',
      RequestMethod: 'POST',
      RequestURL: uploadV1Url,
      Headers: {
        'X-API-Key': token,
      },
      Body: 'MultipartFormData',
      Arguments: args,
      FileFormName: 'source',
      URL: '{json:image.url}',
      ThumbnailURL: '{json:image.thumb.url}',
      DeletionURL: '{json:image.delete_url}',
      ErrorMessage: '{json:error.message}',
    };
    content = `${JSON.stringify(config, null, 2)}\n`;
  }

  return {
    ...target,
    origin,
    token,
    albumId,
    content,
  };
}

export function generateAllToolConfigs(options = {}) {
  return TOOL_CONFIG_TARGETS.map((target) => generateToolConfig(target.id, options));
}

export function mountToolConfigsPanel(ctx, container, options = {}) {
  const { el, t, api, copyText, makeButton, state } = ctx;
  if (!container) return { setToken() {}, destroy() {} };

  let activeTool = TOOL_CONFIG_TARGETS[0].id;
  let albums = [];
  let keys = [];

  const card = el('section', 'pg-settings-card pg-settings-card-wide pg-tool-configs-card');
  card.id = 'tool-configs-panel';

  const head = el('div', 'pg-settings-card-head');
  const title = el('h2', '', t('写作工具配置生成器'));
  title.dataset.i18n = '写作工具配置生成器';
  const desc = el('p', 'muted', t('选择或填入 Scoped API Token 与可选目标相册，一键复制或导出各写作工具的图床配置。'));
  desc.dataset.i18n = '选择或填入 Scoped API Token 与可选目标相册，一键复制或导出各写作工具的图床配置。';
  head.append(title, desc);

  const controls = el('div', 'pg-tool-configs-controls');

  const tokenField = el('div', 'field');
  const tokenLbl = el('label', '', t('API 密钥（Token）'));
  tokenLbl.htmlFor = 'tool-config-token';
  tokenLbl.dataset.i18n = 'API 密钥（Token）';
  const tokenInput = el('input');
  tokenInput.id = 'tool-config-token';
  tokenInput.type = 'text';
  tokenInput.autocomplete = 'off';
  tokenInput.spellcheck = false;
  tokenInput.placeholder = DEFAULT_TOKEN_PLACEHOLDER;
  if (typeof options.initialToken === 'string' && options.initialToken.trim()) {
    tokenInput.value = options.initialToken.trim();
  }
  const tokenHint = el('small', 'muted form-hint', t('留空将使用 <YOUR_API_TOKEN> 占位符；在上方新建密钥后会自动填入。'));
  tokenHint.dataset.i18n = '留空将使用 <YOUR_API_TOKEN> 占位符；在上方新建密钥后会自动填入。';
  tokenField.append(tokenLbl, tokenInput, tokenHint);

  const albumField = el('div', 'field');
  const albumLbl = el('label', '', t('目标相册（可选）'));
  albumLbl.htmlFor = 'tool-config-album';
  albumLbl.dataset.i18n = '目标相册（可选）';
  const albumSelect = el('select');
  albumSelect.id = 'tool-config-album';
  const defaultAlbumOpt = el('option', '', t('不绑定特定相册'));
  defaultAlbumOpt.value = '';
  defaultAlbumOpt.dataset.i18n = '不绑定特定相册';
  albumSelect.append(defaultAlbumOpt);
  if (typeof options.initialAlbumId === 'string' && /^[a-f0-9]{20}$/.test(options.initialAlbumId)) {
    const initOpt = el('option', '', options.initialAlbumId);
    initOpt.value = options.initialAlbumId;
    albumSelect.append(initOpt);
    albumSelect.value = options.initialAlbumId;
  }
  albumField.append(albumLbl, albumSelect);

  const keyRefField = el('div', 'field');
  keyRefField.hidden = true;
  const keyRefLbl = el('label', '', t('参考已有密钥绑定相册'));
  keyRefLbl.htmlFor = 'tool-config-key-ref';
  keyRefLbl.dataset.i18n = '参考已有密钥绑定相册';
  const keyRefSelect = el('select');
  keyRefSelect.id = 'tool-config-key-ref';
  keyRefField.append(keyRefLbl, keyRefSelect);

  controls.append(tokenField, albumField, keyRefField);

  const tabList = el('div', 'embed-tabs pg-tool-tabs');
  tabList.setAttribute('role', 'tablist');
  tabList.setAttribute('aria-label', t('写作工具配置模板'));

  const tabButtons = new Map();
  for (const target of TOOL_CONFIG_TARGETS) {
    const btn = el('button', 'embed-tab pg-tool-tab', target.label);
    btn.type = 'button';
    btn.setAttribute('role', 'tab');
    btn.dataset.tool = target.id;
    btn.setAttribute('aria-selected', target.id === activeTool ? 'true' : 'false');
    if (target.id === activeTool) btn.classList.add('active');
    btn.addEventListener('click', () => {
      activeTool = target.id;
      syncTabs();
      refreshOutput();
    });
    tabList.append(btn);
    tabButtons.set(target.id, btn);
  }

  const output = el('textarea', 'code-output pg-tool-config-output');
  output.id = 'tool-config-output';
  output.readOnly = true;
  output.rows = 14;
  output.spellcheck = false;
  output.setAttribute('aria-label', t('生成的工具配置内容'));

  const hint = el('p', 'muted form-hint pg-tool-config-hint');
  hint.id = 'tool-config-hint';

  const actions = el('div', 'action-row pg-tool-config-actions');
  const copyBtn = makeButton(t('复制配置'), 'primary', () => {
    copyText(output.value, { button: copyBtn });
  });
  copyBtn.id = 'tool-config-copy';
  copyBtn.dataset.i18n = '复制配置';

  const downloadBtn = makeButton(t('下载配置文件'), 'secondary', () => {
    const generated = generateToolConfig(activeTool, currentParams());
    const blob = new Blob([generated.content], { type: generated.mime });
    const href = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = href;
    link.download = generated.filename;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(href), 1000);
  });
  downloadBtn.id = 'tool-config-download';
  downloadBtn.dataset.i18n = '下载配置文件';

  actions.append(copyBtn, downloadBtn);

  card.append(head, controls, tabList, hint, output, actions);
  container.append(card);

  function currentParams() {
    return {
      origin: typeof location !== 'undefined' ? location.origin : 'https://gallery.example.com',
      token: tokenInput.value,
      albumId: albumSelect.value,
      siteName: state?.site?.name || 'PageNest Gallery',
    };
  }

  function syncTabs() {
    for (const [id, btn] of tabButtons.entries()) {
      const active = id === activeTool;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
    }
  }

  function refreshOutput() {
    const generated = generateToolConfig(activeTool, currentParams());
    output.value = generated.content;
    hint.textContent = t(generated.hintKey);
    hint.dataset.i18n = generated.hintKey;
    downloadBtn.setAttribute('aria-label', `${t('下载配置文件')} (${generated.filename})`);
  }

  tokenInput.addEventListener('input', refreshOutput);
  albumSelect.addEventListener('change', refreshOutput);

  keyRefSelect.addEventListener('change', () => {
    const selected = keys.find((k) => k.id === keyRefSelect.value);
    if (!selected) return;
    if (selected.sessionToken) {
      tokenInput.value = selected.sessionToken;
    }
    if (selected.album_id && [...albumSelect.options].some((opt) => opt.value === selected.album_id)) {
      albumSelect.value = selected.album_id;
    } else if (!selected.album_id) {
      albumSelect.value = '';
    }
    refreshOutput();
  });

  function setAlbumOptions(items) {
    albums = Array.isArray(items) ? items : [];
    const current = albumSelect.value;
    albumSelect.replaceChildren();
    const blank = el('option', '', t('不绑定特定相册'));
    blank.value = '';
    blank.dataset.i18n = '不绑定特定相册';
    albumSelect.append(blank);
    for (const alb of albums) {
      if (!alb?.id) continue;
      const opt = el('option', '', alb.title || alb.id);
      opt.value = alb.id;
      albumSelect.append(opt);
    }
    if (current && [...albumSelect.options].some((o) => o.value === current)) {
      albumSelect.value = current;
    }
    refreshOutput();
  }

  function setKeyReferences(items) {
    const existingSessionMap = new Map(
      keys.filter((k) => k.sessionToken).map((k) => [k.id, k.sessionToken]),
    );
    keys = (Array.isArray(items) ? items : []).map((item) => ({
      ...item,
      sessionToken: item.sessionToken || existingSessionMap.get(item.id) || '',
    }));
    if (!keys.length) {
      keyRefField.hidden = true;
      return;
    }
    keyRefSelect.replaceChildren();
    const promptOpt = el('option', '', t('选择已有密钥以同步相册/令牌…'));
    promptOpt.value = '';
    keyRefSelect.append(promptOpt);
    for (const k of keys) {
      const suffix = k.sessionToken ? t('（本次会话已填入令牌）') : (k.album_title ? ` · ${k.album_title}` : '');
      const opt = el('option', '', `${k.name}${suffix}`);
      opt.value = k.id;
      keyRefSelect.append(opt);
    }
    keyRefField.hidden = false;
  }

  if (state?.user) {
    if (state.features?.albums) {
      api('/api/albums?scope=mine', { cache: false })
        .then((res) => { if (card.isConnected) setAlbumOptions(res?.items || []); })
        .catch(() => {});
    }
    if (state.features?.api_keys) {
      api('/api/keys', { cache: false })
        .then((res) => { if (card.isConnected) setKeyReferences(res?.items || []); })
        .catch(() => {});
    }
  }

  refreshOutput();

  return {
    setCreatedKey(created) {
      if (!card.isConnected || !created?.key) return;
      tokenInput.value = created.key;
      if (created.album_id && [...albumSelect.options].some((opt) => opt.value === created.album_id)) {
        albumSelect.value = created.album_id;
      } else if (!created.album_id) {
        albumSelect.value = '';
      }
      const next = [{ ...created, sessionToken: created.key }, ...keys.filter((k) => k.id !== created.id)];
      setKeyReferences(next);
      keyRefSelect.value = created.id;
      refreshOutput();
    },
    refreshKeys(items) {
      if (card.isConnected) setKeyReferences(items);
    },
    refreshOutput,
  };
}

# PageNest Gallery — Zero-Dependency Node.js 22 CLI & MCP Server

[English](#english) | **简体中文**

本目录提供 **PageNest Gallery v3.0.0** 官方伴侣 CLI（`pagenest-cli.mjs`）与标准 STDIO JSON-RPC 2.0 MCP Server（`pagenest-mcp.mjs`）：

- **零第三方 npm 依赖**：仅使用 Node.js 22+ 内置模块与原生 `fetch` / `FormData` / `Blob`，无需 `npm install`。
- **支持细粒度 Scoped API Token**：可在图床 `/api-v1` 或 `/settings/api` 创建仅授予 `upload`、`read` 或 `manage` 权限并绑定特定相册的令牌。

---

## 快速配置

配置读取优先级：**CLI 参数 (`--url`, `--token`) > 环境变量 (`PAGENEST_URL`, `PAGENEST_TOKEN`) > `~/.config/pagenest/config.json`**。

```bash
mkdir -p ~/.config/pagenest
cat > ~/.config/pagenest/config.json <<'EOF'
{
  "url": "https://your-gallery.example.com",
  "token": "gw_your_scoped_api_token"
}
EOF
chmod 600 ~/.config/pagenest/config.json
```

---

## CLI 用法（`pagenest-cli.mjs`）

```bash
# 上传图片（输出直链 / Markdown / JSON）
node integrations/mcp-cli/pagenest-cli.mjs upload ./photo.webp --album <ALBUM_ID> --visibility public --title "封面图" --format markdown
node integrations/mcp-cli/pagenest-cli.mjs upload ./a.png ./b.jpg --format url

# 搜索图片（支持 FTS5 全文与 camera: / tag: / mime: / album: 操作符）
node integrations/mcp-cli/pagenest-cli.mjs search "camera:Sony mime:image/webp" --scope mine --limit 10 --json

# 列出相册
node integrations/mcp-cli/pagenest-cli.mjs albums list --scope mine --json

# 创建可撤销分享链接（支持密码 / 有效期 / 禁止下载）
node integrations/mcp-cli/pagenest-cli.mjs share create --type image --id <IMAGE_ID> --label "审阅链接" --password "secret-pass" --no-download --expires 7d --json
```

---

## MCP Server 接入（`pagenest-mcp.mjs`）

`pagenest-mcp.mjs` 为标准 STDIO JSON-RPC 2.0 MCP Server（同时兼容换行分隔 JSON-RPC 与 `Content-Length` 帧格式），暴露 4 个工具：

1. `upload_image` — 上传本地图片/视频并返回 `id`、`url`、`markdown`、`viewer_url`
2. `search_images` — 使用 FTS5 与操作符检索图库并返回直链与查看页
3. `list_albums` — 列出用户本人或公开相册
4. `create_share_link` — 为图片或相册创建可撤销、带密码/有效期/下载控制的分享链接

### Claude Desktop / Cursor / Antigravity MCP 配置示例

```json
{
  "mcpServers": {
    "pagenest-gallery": {
      "command": "node",
      "args": ["/ABS/PATH/TO/integrations/mcp-cli/pagenest-mcp.mjs"],
      "env": {
        "PAGENEST_URL": "https://your-gallery.example.com",
        "PAGENEST_TOKEN": "gw_your_scoped_api_token"
      }
    }
  }
}
```

---

## 写作工具接入示例（Typora / Obsidian / Raycast）

你也可以直接在图床页面的 **`/api-v1`**（写作工具配置生成器）选择 Token 和目标相册，一键复制或下载配置脚本：

- **Typora**：偏好设置 → 图像 → 上传服务选择「Custom Command」，命令填写：
  ```bash
  PAGENEST_URL="https://your-gallery.example.com" PAGENEST_TOKEN="gw_your_token" node /ABS/PATH/TO/integrations/mcp-cli/pagenest-cli.mjs upload --format url
  ```
- **Obsidian**：配合 *Image Auto Upload*（使用 `/api-v1` 生成的 `web-uploader` JSON）或自定义上传命令调用 `pagenest-cli.mjs upload --format url`。
- **Raycast**：从 `/api-v1` 导出 `pagenest-upload.sh` 到 Raycast Script Commands 目录并 `chmod +x`，支持一键上传剪贴板截图并复制 Markdown/直链。

---

<a id="english"></a>

## English Guide

This directory ships the official **zero-dependency Node.js 22+ CLI** (`pagenest-cli.mjs`) and **STDIO JSON-RPC 2.0 MCP Server** (`pagenest-mcp.mjs`) for **PageNest Gallery v3.0.0**.

### Configuration Precedence

1. CLI flags: `--url`, `--token`
2. Environment variables: `PAGENEST_URL`, `PAGENEST_TOKEN`
3. Config file: `~/.config/pagenest/config.json` (`{ "url": "...", "token": "..." }`)

### CLI Examples

```bash
# Upload images (url | markdown | json)
node integrations/mcp-cli/pagenest-cli.mjs upload ./shot.webp --album <ALBUM_ID> --visibility public --format markdown

# Search images (FTS5 + operators)
node integrations/mcp-cli/pagenest-cli.mjs search "tag:landscape mime:image/webp" --scope mine --limit 20 --json

# List albums
node integrations/mcp-cli/pagenest-cli.mjs albums list --scope mine --json

# Create revocable share link
node integrations/mcp-cli/pagenest-cli.mjs share create --type album --id <ALBUM_ID> --label "Client Preview" --password "secret-pass" --no-download --expires 7d --json
```

### MCP Client Configuration (Claude Desktop / Cursor / Antigravity)

```json
{
  "mcpServers": {
    "pagenest-gallery": {
      "command": "node",
      "args": ["/ABS/PATH/TO/integrations/mcp-cli/pagenest-mcp.mjs"],
      "env": {
        "PAGENEST_URL": "https://your-gallery.example.com",
        "PAGENEST_TOKEN": "gw_your_scoped_api_token"
      }
    }
  }
}
```

### Exposed MCP Tools

- `upload_image` (`file_path`, optional `title`, `description`, `album_id`, `visibility`)
- `search_images` (`query`, optional `scope`, `limit`, `page`, `sort`)
- `list_albums` (optional `scope`)
- `create_share_link` (`target_type`, `target_id`, optional `label`, `password`, `allow_download`, `expires_in`)

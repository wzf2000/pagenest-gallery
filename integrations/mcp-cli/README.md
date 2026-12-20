# PageNest Gallery — Zero-Dependency Node.js 22 CLI & MCP Server

[English](#english) | **简体中文**

本目录提供 **PageNest Gallery v3.4 (`schema 9`)** 官方伴侣 CLI（`pagenest-cli.mjs`）与标准 STDIO JSON-RPC 2.0 MCP Server（`pagenest-mcp.mjs`）：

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

# 搜索图片（支持 FTS5 全文及 color: / favorite: / camera: / tag: / mime: / panorama: / album: 操作符）
node integrations/mcp-cli/pagenest-cli.mjs search "color:blue favorite:1 mime:image/webp" --scope mine --limit 10 --json

# 获取单图完整元数据（含标签、EXIF、AI 描述/OCR、主色盘、收藏态）
node integrations/mcp-cli/pagenest-cli.mjs get <IMAGE_ID> --json

# 更新图片元数据与收藏状态
node integrations/mcp-cli/pagenest-cli.mjs update <IMAGE_ID> --title "新标题" --description "说明" --tags "landscape,forest" --favorite true --json

# 删除图片（默认软删除进回收站；加 --permanent 彻底删除）
node integrations/mcp-cli/pagenest-cli.mjs delete <IMAGE_ID> --json
node integrations/mcp-cli/pagenest-cli.mjs delete <IMAGE_ID> --permanent --json

# 列出与创建相册（支持父子嵌套与默认排序）
node integrations/mcp-cli/pagenest-cli.mjs albums list --scope mine --json
node integrations/mcp-cli/pagenest-cli.mjs albums create "旅行精选" --visibility public --parent <PARENT_ID> --sort manual --json

# 创建可撤销分享链接（支持密码 / 有效期 / 禁止下载）
node integrations/mcp-cli/pagenest-cli.mjs share create --type image --id <IMAGE_ID> --label "审阅链接" --password "secret-pass" --no-download --expires 7d --json

# 触发可选异步 AI 识图 / 截图 OCR（未开启 ai_tagging 时返回清晰的 enabled: false 提示）
node integrations/mcp-cli/pagenest-cli.mjs ai analyze <IMAGE_ID> --json

# 本地目录增量同步（SHA-256 + 服务端 /api/uploads/preflight 零字节去重 + 嵌套子相册 + 防抖监听）
node integrations/mcp-cli/pagenest-cli.mjs sync ./photos --album <ALBUM_ID> --recursive --visibility private --dry-run --json
node integrations/mcp-cli/pagenest-cli.mjs sync ./photos --album <ALBUM_ID> --recursive --visibility private --watch
```

---

## MCP Server 接入（`pagenest-mcp.mjs`）

`pagenest-mcp.mjs` 为标准 STDIO JSON-RPC 2.0 MCP Server（同时兼容换行分隔 JSON-RPC 与 `Content-Length` 帧格式），暴露 **9 个全生命周期工具**：

1. `upload_image` — 上传本地图片/视频并返回 `id`、`url`、`markdown`、`viewer_url`
2. `search_images` — 使用 FTS5 与操作符（`color:`、`favorite:`、`camera:`、`mime:`、`panorama:`、`album:`、`tag:`、`after:`、`before:` 等）检索图库
3. `get_image` — 获取单图完整元数据（链接、标签、EXIF、AI 描述/OCR、主色盘、收藏态）
4. `update_image` — 更新标题、描述、可见性、所属相册、标签及布尔 `favorite` 收藏态
5. `delete_image` — 软删除进入回收站（默认）或彻底删除（`permanent: true`）
6. `list_albums` — 列出用户本人或公开相册
7. `create_album` — 创建新相册（支持 `parent_id` 嵌套与 `default_sort`）
8. `create_share_link` — 为图片或相册创建可撤销、带密码/有效期/下载控制的分享链接
9. `trigger_ai_analyze` — 入队可选异步 AI 识图 / OCR 任务（未开启 `ai_tagging` 时返回清晰提示）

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

This directory ships the official **zero-dependency Node.js 22+ CLI** (`pagenest-cli.mjs`) and **STDIO JSON-RPC 2.0 MCP Server** (`pagenest-mcp.mjs`) for **PageNest Gallery v3.4 (`schema 9`)**.

### Configuration Precedence

1. CLI flags: `--url`, `--token`
2. Environment variables: `PAGENEST_URL`, `PAGENEST_TOKEN`
3. Config file: `~/.config/pagenest/config.json` (`{ "url": "...", "token": "..." }`)

### CLI Examples

```bash
# Upload images (url | markdown | json)
node integrations/mcp-cli/pagenest-cli.mjs upload ./shot.webp --album <ALBUM_ID> --visibility public --format markdown

# Search images (FTS5 + color: / favorite: / camera: / mime: / panorama: / album: / tag:)
node integrations/mcp-cli/pagenest-cli.mjs search "color:green favorite:1 mime:image/webp" --scope mine --limit 20 --json

# Get single image metadata
node integrations/mcp-cli/pagenest-cli.mjs get <IMAGE_ID> --json

# Update metadata and favorite flag
node integrations/mcp-cli/pagenest-cli.mjs update <IMAGE_ID> --title "Updated" --tags "landscape,film" --favorite true --json

# Delete image (Recycle Bin by default, or --permanent)
node integrations/mcp-cli/pagenest-cli.mjs delete <IMAGE_ID> --json
node integrations/mcp-cli/pagenest-cli.mjs delete <IMAGE_ID> --permanent --json

# List & create albums (supports parent nesting & default sort)
node integrations/mcp-cli/pagenest-cli.mjs albums list --scope mine --json
node integrations/mcp-cli/pagenest-cli.mjs albums create "Field Notes" --visibility public --parent <PARENT_ID> --sort manual --json

# Create revocable share link
node integrations/mcp-cli/pagenest-cli.mjs share create --type album --id <ALBUM_ID> --label "Client Preview" --password "secret-pass" --no-download --expires 7d --json

# Trigger optional async AI Vision / OCR analysis
node integrations/mcp-cli/pagenest-cli.mjs ai analyze <IMAGE_ID> --json

# Incremental folder sync (SHA-256 + server /api/uploads/preflight zero-byte dedupe + nested sub-albums + watch mode)
node integrations/mcp-cli/pagenest-cli.mjs sync ./photos --album <ALBUM_ID> --recursive --visibility private --dry-run --json
node integrations/mcp-cli/pagenest-cli.mjs sync ./photos --album <ALBUM_ID> --recursive --visibility private --watch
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

### Exposed MCP Tools (9)

- `upload_image` (`file_path`, optional `title`, `description`, `album_id`, `visibility`)
- `search_images` (`query`, optional `scope`, `limit`, `page`, `sort`; supports `color:`, `favorite:`, `camera:`, `mime:`, `panorama:`, `album:`, `tag:`, etc.)
- `get_image` (`id`)
- `update_image` (`id`, optional `title`, `description`, `visibility`, `album_id`, `tags`, `favorite`)
- `delete_image` (`id`, optional `permanent`)
- `list_albums` (optional `scope`)
- `create_album` (`title`, optional `description`, `visibility`, `parent_id`, `default_sort`)
- `create_share_link` (`target_type`, `target_id`, optional `label`, `password`, `allow_download`, `expires_in`)
- `trigger_ai_analyze` (`image_id`, optional `tasks`)

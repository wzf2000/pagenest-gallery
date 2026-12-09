# 服务器集成与维护（0.5）

站点资源身份、原字节资源组与发布 revision 见[唯一接口契约](SITE-ASSETS-CONTRACT.md)。不要把候选 CLI 对准生产 runtime。启动器、v2备份、恢复隔离和回退操作见 [SITE-ASSETS-OPERATIONS.md](SITE-ASSETS-OPERATIONS.md)。公开读取可选缓存、回源时限与测量见 [SITE-ASSETS-PERFORMANCE.md](SITE-ASSETS-PERFORMANCE.md)。

Web document root 必须是 `public/`。以下均未包含真实凭据；账号密钥通过受保护文件或服务器进程环境注入，不能写入公开站点配置、Git、截图或 API 响应。配置改变后重启应用服务。

## 本机集成启动入口

`./bin/serve-configured --check` 检查本机配置与凭据文件是否就绪，`./bin/serve-configured` 使用同一配置执行现有 `bin/serve`。默认配置文件为源码目录外的工作区 `private/development.json`，也可用 `--config /absolute/protected.json` 指定另一份文件。配置必须为受保护的常规文件（通常0600），不接受符号链接。启动器依赖Python3标准库。

这份JSON仅包含允许的非敏感环境配置和凭据文件路径，例如 `APP_GITHUB_AUTH_FILE`、`APP_STORAGE_AUTH_FILE`、`APP_MAIL_AUTH_FILE`、`APP_CAPTCHA_AUTH_FILE`、`APP_STORAGE_PROFILE`、`APP_VAR_DIR`、`APP_PORT`、`APP_BASE_URL`；实际Client Secret/OSS Secret仍保留在各自受保护文件中。已有显式环境变量优先；检查输出不显示密钥或整份配置，也不发起云请求。普通 `bin/serve` 和应用 `Config` 不会自动读取这份preset，避免常规合成测试误用真实OSS。

本机preset采用回环18762端口、独立 `var/development` 数据和 `development-oss` profile。远程查看仍使用已有SSH端口转发；没有新增公网监听、代理或部署。GitHub回调仍须在提供商登记为实际访问origin加 `/auth/github/callback`，本次真实客户端认证通过不等于人工登录回调已验收。

单独设置 `APP_PORT` 会同步改写回环origin端口；外部origin由显式 `APP_BASE_URL` 管理。首次打开后可注册替代版自己的开发账号，停止服务不会删除 `var/development`。`bin/serve-configured` 只负责启动服务；下面的维护CLI仍直接使用环境变量，必须指定同一数据目录。以替代实现目录为当前目录：

```sh
APP_VAR_DIR="$PWD/var/development" php bin/admin.php promote username
```

针对集成环境运行存储清理或离线导入时，还要指定与preset相同的凭据文件路径和profile。以下路径为占位，填写实际受保护文件的绝对路径，不填写Secret：

```sh
APP_VAR_DIR="$PWD/var/development" \
APP_STORAGE_AUTH_FILE=/absolute/private/oss-auth.json \
APP_STORAGE_PROFILE=development-oss \
php bin/storage-cleanup.php 30
```

`bin/import-images.php` 同样使用这三个环境项，再按其 `--help` 指定本原型账号和素材。普通 `var/` 与 `var/development` 是两套独立数据，维护命令中不要混用。

真实preset的只读就绪检查已通过；另以临时数据目录运行三步真实接入探测：GitHub文件配置启用、正常gallery上传确认使用 `development-oss` 且本地原图/缩略图/中图文件已回收、所有者读取原字节和访客404、删除后签名HEAD确认三对象均不存在。测试服务、临时库和合成对象均已清理；报告在 `evidence/validation/oss-ram-20261110/configured-live-report.json`。这项检查没有走GitHub人工授权。

默认开发入口仍用测试Bucket。用户已提供独立正式私有Bucket与授权，预发布使用单独的 `private/prelaunch.json`、runtime和 `production-oss` profile；全部历史图库对象已迁入并完整回读验证，结果见[PHASE6-NOTES.md](PHASE6-NOTES.md)。通过 `--config` 显式选择预发布preset，不能把开发目标的 `development-oss` 改为另一Bucket；历史profile需保留原位置配置。位置指纹会拒绝误用，尚无自动迁移测试对象或跨快照增量采用对象的程序。

## RAM策略显示与实测范围

当前本地策略只授权指定Bucket的 `gallery/*` 与 `codex-gallery-test/*`，动作为PutObject、PutObjectAcl、GetObject、DeleteObject。对象前缀ARN中账号段使用 `*` 符合[官方目录授权格式](https://help.aliyun.com/zh/oss/user-guide/access-control-base-on-ram-policy)，无须为了消除摘要警告添加全桶或管理权限。

RAM控制台“摘要（Beta）”曾显示“无效授权/未定义有效资源”，但当前身份对两个前缀的真实请求均成功。因此所需访问权限实际可用；摘要识别异常只是推测，未确认其内部根因，也未读取RAM授权列表以证明由哪一条绑定策略授予权限。应在“源代码”核对JSON和“授权管理”核对绑定身份，不因摘要提示扩大权限。

## 首次启动、密钥与备份

`APP_VAR_DIR` 默认项目 `var/`，必须为绝对路径。首次启动自动创建32字节 `secret.key`（0600），后续保持相同。也可用 `APP_SECRET_KEY` 提供恰好32字节的64位十六进制或Base64编码值；使用同一密钥，不要每次启动重新生成。

该密钥用于解密 TOTP 秘密和账号邮件outbox。保留原型数据时，应停服务后备份整个 `APP_VAR_DIR`（SQLite、媒体、资料图片、密钥、存储日志/清理状态），并保留所用源码、环境配置和历史存储 profile。远端对象需要单独的备份方案；仅复制SQLite不能恢复对象。丢失或随意替换加密密钥会使已有验证器资料无法解密。

## 管理员

先通过原型注册账号，再使用相同 `APP_VAR_DIR` 执行：

```sh
php bin/admin.php promote your_username
php bin/admin.php status
php bin/admin.php role another_username manager
php bin/admin.php status another_username disabled
```

只有已有账号可被修改。`user` 为普通用户；`manager` 可查看内容和审核；`admin` 可另外管理账号、策略、页面和IP规则。最后一个有效管理员不能降级或停用。角色或状态真实变化会递增会话版本，受影响用户需重新登录。管理页入口为 `/manage`，CLI 仅操作当前 `APP_VAR_DIR` 下的本地 SQLite，不自动将首个注册用户设为管理员。

## GitHub 用户登录

服务器环境项：

| 项 | 用途 |
| --- | --- |
| `APP_GITHUB_AUTH_FILE` | 可选受保护JSON文件的绝对路径，字段 `client_id`、`client_secret`；不复制进源码 |
| `APP_GITHUB_CLIENT_ID` | GitHub 用户授权客户端的 Client ID；非空环境值优先 |
| `APP_GITHUB_CLIENT_SECRET` | 对应 Client Secret；非空环境值优先；不是 App 私钥、App ID 或 installation token |
| `APP_BASE_URL` | 实际访问 origin，回调固定为该 origin 加 `/auth/github/callback` |

凭据文件必须为绝对路径的普通文件，不接受符号链接或其祖先符号链接，权限只允许所有者读取/写入（通常0600），非root进程要求文件归属匹配；最多16KiB。文件加载和环境覆盖通过6项合成检查。

在 GitHub 端登记相同回调 URL。当前代码用用户授权码交换、state 和 S256 PKCE，读取 `/user`、`/user/emails`，需要至少一个已验证邮箱。GitHub App 需具备读取用户邮箱的用户权限；普通 OAuth 客户端请求 `user:email`，不请求仓库权限。本轮真实Client ID/Secret已在GitHub官方“Check a token”端点校验：随机无效token配真实密钥返回404，错误密钥对照返回401，说明客户端认证被接受。该探测未创建授权、未验证登记回调，也未保存token。仍需在隔离实例人工完成授权、回调、关联和退出；不能把凭据有效等同登录全流程完成。

配置齐备且 `github_login` 开启后，登录页可启动 GitHub 登录；已有本站账号在 `/settings/connections` 主动关联。邮箱相同不会自动合并账号。GitHub-only 用户没有可用本地密码，先在关联页重新验证身份，再在密码页设置本地密码；取消关联前必须保留可用的本地登录方式。GitHub access token仅用于此次固定主机身份交换，不入库、不返回浏览器。缺配置时明确不可用，不展示伪成功。

## TOTP 验证器

`/settings/security` 提供设置入口。先验证本站当前密码，获得一次设置秘密和 `otpauth://` URI，使用验证器添加后输入当前6位码完成启用。GitHub-only 账号需先设置本地密码。当前界面提供秘密/URI，不依赖第三方二维码服务。

启用时显示8个一次性恢复码，服务器只存哈希；立即保存，常规资料查询不会再次给出原码。密码登录和 GitHub 登录均停留在 `/account/two-factor`，完成 TOTP 或恢复码后才获得登录会话；已用时间窗口和恢复码不能重放。禁用需当前密码及有效第二步验证。关闭 `two_factor` 设置模块不会放行已绑定验证器的登录。协议向量与隔离浏览器流程已通过；未将其描述为具体手机验证器 App 人工实测。

## OSS / S3 对象存储

默认 `APP_STORAGE_DRIVER=local`。切换为 `oss` 或 `s3` 后，新的图库上传将原图、缩略图、中图写入私有对象存储；头像/资料背景继续本地。应用媒体入口先检查图片、祖先相册和审核权限，再签名读取对象；不向浏览器返回存储密钥或公开对象URL。

| 环境项 | 含义 |
| --- | --- |
| `APP_STORAGE_AUTH_FILE` | 可选受保护JSON文件的绝对路径；仅服务器读取，通常0600 |
| `APP_STORAGE_DRIVER` | `local`、`oss`、`s3`；有凭据文件时默认其driver或oss，否则local |
| `APP_STORAGE_PROFILE` | 活动profile标识，1–64位字母/数字/`_`/`-`，不能复用旧标识指向不同位置 |
| `APP_STORAGE_ENDPOINT` | HTTPS服务endpoint，例如 `https://oss-cn-hangzhou.aliyuncs.com`，不附对象路径 |
| `APP_STORAGE_REGION` | endpoint对应region，例如 `cn-hangzhou` |
| `APP_STORAGE_BUCKET` | 私有bucket名称 |
| `APP_STORAGE_ACCESS_KEY_ID` | 服务端访问密钥标识 |
| `APP_STORAGE_ACCESS_KEY_SECRET` | 对应密钥值 |
| `APP_STORAGE_SESSION_TOKEN` | 可选临时凭据令牌 |
| `APP_STORAGE_PREFIX` | 本原型对象前缀，默认 `gallery`；先使用独立测试前缀 |
| `APP_STORAGE_PATH_STYLE` | S3服务按需设为 `1`，默认虚拟主机风格 |
| `APP_STORAGE_PROFILES` | JSON对象，保留所有被旧记录引用的profile；每项含driver/endpoint/region/bucket/credential/prefix等字段 |

`APP_STORAGE_AUTH_FILE` 接受 `driver`（可省略，默认oss）、`endpoint`、`region`、`bucket`、`access_key_id`、`access_key_secret`，以及可选 `session_token`、`prefix`、`path_style`。文件需为受保护、可读取JSON对象，不接受未知字段；真实值不写入源码、报告或命令行。受保护加载、环境覆盖及危险输入拒绝5项合成检查已通过。2026-11-10改用用户填写的新配置后，真实OSS原图/派生图上传、签名GET/HEAD、匿名访问拒绝与删除验证均通过，另验证正常gallery前缀；旧403/`InvalidAccessKeyId`是已保留的历史失败，不是当前配置状态。

`APP_STORAGE_PROFILES` 的字段名为 `driver`、`endpoint`、`region`、`bucket`、`access_key_id`、`access_key_secret`、`session_token`、`prefix`、`path_style`。活动profile先采用文件值，再补注册表字段，同名环境项最后覆盖。旧profile应保留原endpoint、region、bucket、prefix和路径风格，凭据可轮换；这些位置字段的指纹不匹配时拒绝访问，避免误读另一个bucket。`APP_STORAGE_ALLOW_HTTP_LOOPBACK=1` 仅为自建回环fixture，不用于云端配置。

切换活动profile只影响后续上传；历史本地记录继续本地读取，历史远端记录使用其原profile，不会自动迁移全部既有内容。

失败的远端回滚和删除保留清理队列，进程中断通过私有 `storage-journal/` 恢复；不要手工删除这些恢复记录。使用同一配置周期执行：

```sh
php bin/storage-cleanup.php 30
```

一次上限1–300项；失败返回非零并保留待重试项。这里只处理本原型已登记的对象键，不扫描bucket，不应作为任意云目录清理器。合成OSS/S3签名、HTTP和持久日志生命周期已验证；真实OSS四组应用检查和gallery前缀探测已通过，所建对象均已删除，详见工作区 `evidence/validation/oss-ram-20261110/`。该验证只针对当前OSS配置，不把S3或其他provider等同于已实测。

## 审核、限流、IP规则、水印和页面

`/manage/settings` 的可保存设置为 `moderate_uploads`、`uploads_per_minute`、`watermark_enabled`，以及 `site` 中的 `name`、`home_title`、`home_description`、`home_cta`、`home_mode`、`footer_text`。这些展示值按文字保存并实际更新首页、导航、页脚和ShareX名称，不能改变凭据、任意CSS/HTML或站点私密配置。首次默认值来自下列环境项，管理员保存的同名DB值优先：

| 环境项 | 默认/范围 |
| --- | --- |
| `APP_MODERATE_UPLOADS` | `0`；设 `1` 使非管理员新上传待审 |
| `APP_UPLOADS_PER_MINUTE` | `0`；0不限制，1–100000为每分钟图片数，整批校验IP和账号额度，管理员例外 |
| `APP_WATERMARK_ENABLED` | `0` |
| `APP_WATERMARK_PATH` | 本机绝对PNG文件路径；只能服务器配置，不接受API任意路径/远程URL |
| `APP_WATERMARK_OPACITY` | 70，范围0–100 |
| `APP_WATERMARK_POSITION` | `bottom-right`；另可top-left/top-right/bottom-left/center |

水印PNG最多5 MiB、200万像素，缩放后不超过目标图宽/高的25%。仅处理新生成的缩略图/中图，不重写原图，也不自动重做历史派生图。待审和拒绝文件对公开访客/其他用户隐藏，不能靠复制直链绕过。

IP规则使用规范化的 `REMOTE_ADDR`，未配置可信代理策略，不采信客户端转发头；使用反向代理前应先验证实际来源地址语义。管理页不能封禁当前管理员的来源以避免自锁。规则可设到期时间，支持单个IPv4/IPv6，不宣称CIDR或复杂防火墙能力。

`/manage/pages` 管理草稿/发布页，发布后 `/page/:slug` 可读；私站门禁仍适用。正文按纯文本显示，保留换行，不执行HTML/脚本。

## 登录单文件分片续传

`chunked_uploads` 需要账号和上传模块。登录后恰好一个文件且至少4 MiB，浏览器Web Crypto可用时自动使用1 MiB分片；游客、多文件、小文件、非安全上下文等无Web Crypto时继续multipart。总文件仍最多10 MiB，不是无限大文件通道。任务24小时有效，每人最多3个未完成任务、每IP每小时最多30次开始。

失败后再次上传只补缺片；刷新页面后重新选择同一文件及相同元数据可恢复。浏览器本地只保存账号/任务ID、文件与元数据哈希，不保存文件内容或凭据；仅未完成任务在选项变化后取消重建。取消不能删除已完成任务（409且保留恢复关联），也不删除已选本机文件；完成重试返回同一媒体。完成响应丢失后若当前隐私/标题/标签等已改变，恢复同一ID再PATCH当前选项，失败保留恢复证明，不创建另一份媒体或留下旧公开副本。旧任务404/410时清除失效的本地记录、停止本次自动重建并提示先查图库；需再次显式点击才会重新上传。

按同一APP_VAR_DIR运行到期清理，先检查再显式执行：

```sh
php bin/uploads-cleanup.php --dry-run --limit 100
php bin/uploads-cleanup.php --execute --limit 100
```

此清理仅删除受控临时分片/过期任务，绝不删除已完成图片/视频。完成入库与任务状态在同一事务提交。所有者、CSRF、API key、校验和、断点/重复片、失效/配额、事务失败恢复5组HTTP已通过；schema1→4记录保留/重复打开/未来版本拒绝已通过；分片浏览器1组/3用例已通过：刷新/重选只补缺片；未完成public改private时取消旧任务并新建；完成201响应丢失后取回同一任务/媒体、更新当前private/标题/标签，图片数量不增，访客原图/中图/缩略图均404。预期注入网络故障单列，未发生意外JS/CSP/HTTP/网络错误。

## 视频、图片格式与媒体Range

`video_uploads` 默认配置开启，但只有 `/usr/bin/ffmpeg`、`/usr/bin/ffprobe` 可执行且 `proc_open` 可用时才实际开放；缺失时 `/api/features` 明确关闭。只允许本机受控程序，不从用户输入选择可执行文件。处理命令有输出、进程时间、解码像素和外部资源引用限制。

当前视频文件接收MP4/MOV/WebM，最多10 MiB、4000万显示像素、24小时；保留原文件，不做转码，只生成PNG首帧中图（最长1280px）和缩略图（320px）。头像/资料背景仍按资料图片规则，不接收视频。Base64和公网URL入口只接受图片，photo oEmbed拒绝视频。图像有效格式看 `/api/features` 的 `limits.supported_image_mimes`，本机支持BMP而未启用AVIF。

视频详情使用原生浏览器解码能力。已验证VP8 WebM实际播放约0.195秒；当前headless Chromium缺H.264，MP4只验证上传、海报、嵌入展示和原文件下载回退，未声称MP4播放通过。没有把容器能上传等同于所有编码都能播放。

媒体GET支持单区间Range206；错误/多区间416，HEAD和带未确认If-Range请求按完整200返回。图片/视频/派生图均先校验ACL，密码或私密祖先不能被Range绕过。远端对象目前按该profile读取上限完整下载后截取，仍有整对象网络成本，未实现云端优化Range请求；历史大图已另行实测。

## 公网图片网址上传

`remote_uploads` 默认开启，同时要求 `uploads`；游客还受 `guest_uploads` 和私站登录门禁约束。上传面板折叠网址表单共用本批标题、描述、可见性、相册、标签和分类，失败时已选本机文件和选项保留。API为 `POST /api/images/from-url`，成功返回标准图片结果；原版兼容 `/api/1/upload` 仍不接收远程URL。

仅HTTP80/HTTPS443公网目的地，至多3次重定向。每跳校验所有DNS结果，拒绝私网/回环/CGNAT/映射/特殊用途地址，cURL固定到已检查的IP并核验实际连接，不使用代理、保留TLS校验。总时限15秒包括DNS，累计响应最多10 MiB；另有每IP每分钟10次网络工作配额。下载后仍经过真实图片校验、派生图、审核/水印、图片额度和存储事务，失败回收临时文件。

服务器需要cURL、可用 `proc_open` 和可执行的 `PHP_BINDIR/php`，DNS查询在受截止时间约束的子进程中运行；缺少该能力返回503，不回退到无限DNS等待。内部传输/resolver只能由可信PHP测试注入，不能由HTTP或环境配置启用。报告含7组/81断言、UI拒绝恢复流程和真实公网品牌图抓取；不使用任意第三方用户图片，也不扩大为所有外部站点验证。

## 分享和离线导入

`/oembed?url=<本站图片完整URL>&format=json` 仅支持photo JSON；拒绝外部URL、私密/密码保护、待审/拒绝内容，不进行远程抓取。`maxwidth`/`maxheight`或`maxHeight`为1–8192的尺寸上限。

`/settings/api` 下载 `.sxcu` 后，在客户端自行将 `API_KEY` 占位值替换为自己的独立密钥；下载内容不植入真实密钥，不创建密钥。当前提供ShareX风格HTTP上传配置，不是原版完整嵌入上传插件。

`php bin/import-images.php --help` 查看普通离线图片导入。默认dry-run/private、最多1000文件，`--execute`才复制；支持本人相册及递归，拒绝符号链接、不改源文件。每张图片走现有校验/派生图/审核/存储路径，重跑跳过本人已有checksum。

## 历史OSS预发布的当前状态

预发布独立目标保留55有效用户、55相册、11,293媒体、54,984旧路径映射；全部32,113历史对象、12,548,587,083字节已迁至独立私有OSS并完整远端GET/SHA256校验，13个资料素材保留本地。OSS客户端显式禁proxy并设置NOPROXY全匹配，迁移运行器清除代理环境，按用户要求直连。正式Bucket已通过未版本化防覆盖及最小权限探测，不需要再次申请配置或扩权。

实际全量预发布9组/157HTTP通过，含正常新上传的私有合成PNG上传读删闭环。生产继续运行，尚未启用系统服务或切换流量；GitHub人工授权回调、原用户本人原密码登录和停写后的最终数据协调仍待验收。操作、备份与限制见[PRELAUNCH.md](PRELAUNCH.md)和[PHASE6-NOTES.md](PHASE6-NOTES.md)。

## 第七至九轮集成更新

当前最高schema7，升级前应先在备份目录验证，不自动启用可选的第三方扩展开关。

### 邮件、身份与队列

`APP_MAIL_AUTH_FILE`指向源码外0600普通JSON文件。支持SMTP模板`config/smtp.example.json`；当前获用户授权复用的真实服务为Brevo，其配置字段为`provider=brevo`、`api_key`、`from_address`、`from_name`、`timeout`。不允许HTTP输入或凭据文件覆盖官方API端点，不把密钥写入环境示例、源码、命令行或报告。一次真实测试已由用户确认入箱；这不是向生产用户批量发信的授权。

`APP_REQUIRE_EMAIL_CONFIRMATION=1`使新密码注册先验证邮箱，默认0兼容既有行为；schema升级的老账号默认已确认。用户名修改保留旧名和个人页跳转；新登录邮箱需完成证明后才替换，重置/邮箱更改撤销旧会话与密钥，TOTP仍要求第二步。

公开找回/重发接口只将收件人、主题和含证明的正文加密入outbox；token表仅存哈希。发送使用同一`APP_VAR_DIR`和`secret.key`，默认计划不发信：

```sh
APP_VAR_DIR=/absolute/private/runtime php bin/mail-deliver.php
APP_VAR_DIR=/absolute/private/runtime APP_MAIL_AUTH_FILE=/absolute/private/mail-auth.json php bin/mail-deliver.php --execute --limit=20
```

worker有界发送、最多5次尝试并退避；过期、版本不符或禁用账号的证明不能用于投递/兑换。整个运行目录与密钥须共同备份，不能只备份outbox或重建密钥。凭据未配置时网页明确提示，显式维护可跳过邮件而不误报整个清理失败。

### 到期清理与显式维护

普通分片清理仍只删除任务/片段。新`bin/media-expiry.php`才处理到期媒体，默认dry-run；执行会事务更新记录/关联并登记固定profile的对象删除工作，失败保留持久队列：

```sh
APP_VAR_DIR=/absolute/private/runtime php bin/media-expiry.php --dry-run --limit 100
APP_VAR_DIR=/absolute/private/runtime php bin/media-expiry.php --execute --limit 100 --cleanup-limit 300
```

对path-only preset统一维护时使用：

```sh
./bin/prelaunch-maintain --config /absolute/private/preset.json
./bin/prelaunch-maintain --config /absolute/private/preset.json --execute --limit 100 --expire-media --deliver-mail
```

两个新动作需各自显式选择；没有它们的`--execute`仍仅做既有对象/分片维护。参考timer/cron未安装到生产。本轮未对第六轮正式目标执行历史过期删除或邮件投递。

### 品牌、页面与访问同意

管理员在`/manage/branding`管理受控PNG/JPEG水印、Logo/favicon，网页不接受任意服务器path。水印只用于新派生图，历史派生不自动重建；原图保持原字节。品牌只公开系统Logo/favicon，水印预览要求管理员。

`/manage/pages-editor`支持plain和安全Markdown子集；不支持任意HTML、图像/iframe嵌入或完整CommonMark。`/manage/consent`默认关闭，签名Cookie绑定说明版本和站点；年龄只是自主确认，同意不替代登录/媒体ACL。

### 可选Pro策略

| 配置页/来源 | 作用与默认行为 |
| --- | --- |
| `/manage/abuse` + `APP_CAPTCHA_AUTH_FILE` | 字面禁用词、动作选择和验证码；默认关闭。外部0600文件参考`config/captcha.example.json`，真实site key/secret未配置 |
| `/manage/network` | 默认不信代理；仅显式trusted CIDR参与XFF右侧解析，CIDR规则和分钟/小时/天限额受控保存 |
| `/manage/routes` | 核心中英文及viewer前缀/标题slug；媒体URL/profile不随viewer路径改变，旧链接保持 |
| `/manage/display` | 安全Markdown横幅、Cookie选择和受控统计；默认关闭，只有明确统计同意后请求允许的事件端点 |

验证码仅固定官方验证URL，TLS校验、时限、响应上限和直连；`CAPTCHA`证明不存入分片作业字段、恢复哈希或localStorage，仅在新任务创建时检查。已保存片段续传/complete不重复要求短时挑战。Bearer免交互策略须明确配置，文字限制仍适用。

路由和语言元信息位于公开`site.presentation`，横幅/Cookie/统计位于`site.display`，二者分开。统计仅支持固定官方Plausible/Umami事件接收端点，不加载第三方脚本，不接受任意自托管地址；请求仅含逻辑页类，不含用户ID、真实图片/用户路径、标题slug、query/hash或账号令牌。Cookie选择版本化，撤销会终止后续事件并取消在途fetch。真实验证码widget/人工挑战及真实统计服务尚未实测，fixture/受控浏览器不作外部服务验收。


## 独立OSS浏览器读取域名（2026-11-11）

正式配置新增 `APP_MEDIA_ORIGINS`，值为按profile标识映射到HTTPS origin的JSON字符串，例如：

```sh
APP_MEDIA_ORIGINS='{"production-oss":"https://cdn.example.com"}'
```

在JSON preset中，该项仍是字符串：

```json
{"APP_MEDIA_ORIGINS":"{\"production-oss\":\"https://cdn.example.com\"}"}
```

自定义域名需已绑定到相同OSS Bucket且DNS/HTTPS就绪。配置只影响浏览器URL、签名Host和CSP允许源，不覆盖存储Endpoint、Bucket、prefix、对象键或fingerprint；不能将同一profile改指向其它存储位置。未配置的profile继续采用原默认OSS域名。PHP与启动器均拒绝用户信息、非HTTPS、IP/localhost、非443端口、查询/片段及非根路径；单根斜杠、443与主机大小写会归一。

普通媒体响应签入 `response-content-disposition=inline`；下载响应签入attachment与安全ASCII文件名。签名、Host、GET/HEAD或响应参数变更均需重新签名；不能只改已有URL域名。CSP只允许已配置profile的精确源；全景保持同源临时代理，Bucket维持私有。旧页面可刷新以更新CSP。真实验证结果见 `evidence/validation/phase11` 聚合报告。

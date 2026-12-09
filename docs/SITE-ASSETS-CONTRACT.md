# 站点图片资源接口契约 v1

冻结：2026-11-12（北京时间）。响应头 `Site-Assets-Protocol: 1`。本契约由图床维护，是主站 P2/P3 的唯一接口依据，不另建规划或改共享规划阶段。

**当前是开发候选，未部署、未在生产发钥或建库。** 正式 FPM 直接加载根目录 PHP，实现保存在[独立候选](../candidates/site-assets-p1/README.md)。图库历史 ID、路径、对象、ACL、普通 API 和 /media 不变。

## 业务及权限

WordPress 先按原流程保存，后台 worker 单向镜像其实际原图、scaled、尺寸和编辑备份；原字节保留，不生成尺寸、转码、清洗 EXIF 或加水印。不同附件即使字节相同也有独立身份，不进入普通图库。作者保持原界面和操作，不登录图床、不见同步状态，管理入口仅主站 manage_options 管理员可用。远端故障不能影响作者成功保存。本地文件继续保留。

接收、完整核验、组提交、发布分开，新资源私有。没有物理删除、账号管理、任意对象读取能力。专用 Bearer 密钥绑定唯一 canonical 小写 UUID site 和 scope：

| scope | 操作 |
| --- | --- |
| assets:write | control、声明、上传、提交 |
| assets:read | 附件/版本/发布查询，私有核验读取 |
| assets:publish | 发布、撤回 |

scope 互不隐含。服务 key 独立于图库账号，仅存 SHA256，本机 CLI 发放/撤销，不提供 HTTP 发钥。轮换为发新 key→更新客户端→撤旧 key。服务 Bearer 访问非站点资源路由（含账户、密钥、图库、旧 API、/json、页面）均拒绝，已有管理员 Cookie 不改变身份。普通 key/浏览器/CSRF 不能认证新接口。

site 登记时固定 profile、位置 fingerprint、`site-assets/<site>/` namespace。对象身份取自附件/version/variant，不使用提交的文件路径。沿用现有私有对象客户端与禁代理直连；不改历史 Bucket、endpoint、prefix、fingerprint 或日志。重登记另一存储位置拒绝；克隆站必须换 UUID 和凭据。

## 身份与清单

- attachment：WP ID 十进制字符串，正整数、无前导零，最多18位。
- version：主站给出的64位小写 hex 源版本标识，不强制等于清单 hash；永久绑定同 generation 和清单。
- generation：主站持久递增整数1–2147483647，每附件同 generation 只允许一个 version。恢复相同内容也用更高 generation 和新 version。
- variant：`[A-Za-z0-9][A-Za-z0-9_-]{0,63}`，版本内唯一。

声明 body 只含 `{generation,manifest_sha256,files}`。每个文件必须含以下全部字段；规范JSON顺序也依下表：

| 字段 | 约束 |
| --- | --- |
| variant | 文件身份 |
| role | original / scaled / size / backup |
| size_slug | UTF-8字符串，最多64字节，无尺寸名用空串 |
| relative_path | UTF-8相对路径1–1024字节，无绝对根、空段、点/双点段、反斜杠、控制字符；仅元数据，不据此读本机 |
| mime | image/jpeg、image/png、image/gif、image/webp、image/bmp |
| width | 实际宽，正整数 |
| height | 实际高，正整数 |
| bytes | 原文件字节数，正整数 |
| sha256 | 原字节完整SHA256，64位小写hex |

每组1–64文件，总声明≤256MiB；单文件≤服务配置与50MiB的较小值，像素≤服务配置与100MP的较小值。JSON≤256KiB。超限留主站HOLD，不拆成可公开半组。实际字节、MIME、尺寸、SHA都须匹配。alt/说明等文字归WP，不进入版本。

清单摘要算法：files按variant的ASCII字节排序；每对象按表中顺序构造；外层 `{"generation":整数,"files":[...]}`。无空白/BOM，UTF-8，不转义普通Unicode或斜杠，JSON特殊字符正常转义，U+2028/U+2029使用 `\u2028`/`\u2029`。等同PHP `JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES`。对此字节串做SHA256。Python可用 `json.dumps(...,ensure_ascii=False,separators=(',',':'))` 后转义两种Unicode行分隔符。输入字段/文件顺序可不同，服务端先规范化。

## HTTP

`A=/api/site-assets/{site}/{attachment}`。路径canonical，无percent编码/尾斜杠。除公开下载精确 `?download=1` 外不接受query。JSON mutation为application/json，文件PUT为application/octet-stream。成功统一200。

| 方法与路径 | scope / body | 响应 |
| --- | --- | --- |
| GET A | read | {asset} |
| PUT A/control | write；{generation,tombstone:bool} | {asset} |
| PUT A/versions/{version} | write；声明清单 | {version} |
| GET A/versions/{version} | read | {version} |
| PUT A/versions/{version}/files/{variant} | write；原字节 | {version} |
| GET/HEAD A/versions/{version}/files/{variant} | read | 完整核验字节/响应头 |
| POST A/versions/{version}/commit | write；{} | {version} |
| GET A/publication | read | {publication} |
| PUT A/publication | publish；{version,generation,expected_revision} | {publication} |
| DELETE A/publication | publish；{generation,expected_revision} | {publication} |
| GET/HEAD /site-assets/published/{id}/{revision}/{variant} | 匿名，当前发布资格 | 图片字节 |

除文件PUT外，mutation需 `Idempotency-Key`：8–128字符，`[A-Za-z0-9._:-]`。site全局唯一，绑定操作/路径/规范化内容。同key同请求重放原成功快照，无副作用；同key另一操作/内容409。失败不占成功收据。不要跨操作复用或在key里放隐私。文件PUT按不可变身份和完整字节幂等，不需此header。

响应字段：
- asset：`site,attachment,generation,tombstone,revision,publication_id,published_version,updated_at`。revision初始0，publication_id为随机32hex（日常稳定，显式恢复重置时更换），未发布version为null。
- version：`site,attachment,version,generation,manifest_sha256,state,current,tombstone,files,created_at,committed_at`。state=pending/committed；files为完整描述加`received,verified,received_at,verified_at`。current指当前generation，不代表公开。
- publication：`id,revision,version|null,generation,active,files:[{variant,read_path}]`。inactive时files空；公开路径总绑定revision。
- 时间UTC ISO8601。成功收据是快照，重放旧发布不能证明当前仍公开，恢复须GET。

不返回对象键、凭据、私密路径、签名URL、普通账号或key hash。专用入口不创建session或打开图库库。错误沿用 `{status_code,error:{message,code?}}`；status_code为权威HTTP数字，显式错误含code，未处理500可仅含message与不透明incident。客户端不解析文案：400格式/幂等header，401无效/撤钥，403site/scope，404不存在/无公开资格，405方法，409幂等/不可变/过时generation/半组/CAS，413限额，415类型，422清单/实际文件不匹配，503runtime/存储。409先查状态，网络/5xx有界退避，不无限换key重发。

## 状态、并发与恢复

更高generation声明/control会fence旧任务并清发布资格；原来active时revision加1。同generation同control可重试，但不能同generation改变墓碑。删除为更高generation+tombstone:true；恢复再次递增。可先建墓碑再有文件。

旧版本仍可受控查询/核验，没有原成功收据的旧generation上传/提交/发布409。旧成功收据重放仅返快照，不恢复资格。同generation另一version、同version另一清单409。

上传先检查实际文件，再无覆盖写固定对象，完整GET/SHA/MIME/尺寸回读；网络后短事务重新查key、generation、墓碑与版本才写received/verified。网络不持SQLite写锁。丢响应/崩溃遗留对象只在完整回读一致后采用，不覆盖或盲删。撤钥在途可能留私有对象，不能提交状态。

commit先查齐全，再逐文件完整复验，最后原子提交；半组409，不自动公开。publish需当前generation、非墓碑、committed、expected_revision精确匹配，成功revision加1。withdraw同样比较generation/revision，即使已inactive也加1。迟到撤回不能撤别人后续发布。

主站接入顺序：
1. 持久化generation、version、清单及每操作独立幂等key。
2. 声明；超时GET同version，不另建身份，只补未verified文件。
3. 私有GET完整SHA复核，HEAD/ETag不能替代。
4. commit；丢响应重放同key或GET，pending不是完成。
5. 重查源指纹/墓碑，以预期revision发布。
6. 本地短临界区CAS检查generation、源版本、墓碑、旧路由后安装整组；失败只在远端revision仍属本作业时条件撤回。

没有跨站事务。远端发布成功但主站安装失败由主站持久任务恢复/条件撤回，200不表示WP原URL已切云。

## 读取与缓存

私有GET完整200，拒Range/条件请求；HEAD也完整验证但无body。已received/verified文件即可核验，无须提交/公开。`X-Content-SHA256`返回完整摘要。

公开入口拒Authorization、不跳转OSS；检查资格→从固定存储或受控后端缓存取得独立快照并完整校验→再查资格→响应。旧revision/撤回/墓碑/未提交404，含HEAD/Range/If-None-Match。撤回不允许新的合格读取；已批准在途字节和已交付副本无法收回。

公开成功 `public, max-age=0, s-maxage=0, must-revalidate`。ETag是双引号包围的`{sha256}-r{revision}`。支持GET/HEAD、单Range、If-Range精确强ETag、If-None-Match/304；HEAD忽略Range，坏Range416且no-store。公开下载有安全ASCII filename与UTF-8 filename*。API/私有/错误均private,no-store，Vary Cookie,Authorization。现有/media与OSS缓存不变。

P3继续WP原URL、同源返回，仅精确已批准路径可回源；不接任意host/对象键/签名。主站带Cookie、Authorization、预览或未知query时保留本地。此协议不代替主站即时编辑失效、路由资格/缓存清理、最长60秒失联回本地及故障回退。

### 可选公共回源加速

GET/HEAD使用只读sidecar连接，不给整次IO固定长事务。APP_SITE_ASSETS_CACHE_BYTES默认0关闭，范围0–268435456字节；APP_SITE_ASSETS_CACHE_TTL默认60秒、范围1–300秒，固定最多128个缓存项。仅当前已提交且批准公开的远端文件使用，日常HTTP路径、字段、ETag和Cache-Control不变。local存储不创建重复后端缓存。

缓存键覆盖site/profile/fingerprint/完整文件身份与清单；命中仍检查当前profile、服务字节/像素上限，复制独立快照并完整SHA/MIME/尺寸核验，之后再查当前revision。资格、错误和私有响应不缓存。私有GET/HEAD、上传、commit、备份与恢复核验持续读取受控存储，不借用public缓存证明云端正确。

APP_SITE_ASSETS_PUBLIC_READ_TIMEOUT默认5秒、范围1–15秒，公共冷回源GET及私有性HEAD共享预算，传输接口整秒取整最多多1秒。它不代表整个主站请求或CPU/磁盘的绝对时限。未过期且验证正确的公开副本可在源站短暂故障时读取，但到期/损坏后回源失败不使用旧副本；命中不证明源站当前健康。

私有read-cache不进入备份，v2恢复清单拒绝它；恢复隔离、撤回与墓碑始终在读取前约束资格。限额与锁、实测数据及启用方式见 [性能交付](SITE-ASSETS-PERFORMANCE.md)，无生产配置变更。

## schema、启用与回退

gallery.sqlite保持schema7。模块独立 `APP_VAR_DIR/site-assets.sqlite` schema1，表为sites/service_keys/attachments/versions/files/requests。HTTP不建库/升级，缺失/不兼容503；显式CLI才建新库，未来schema及非模块库拒绝。未实现schema1后续迁移，不手改user_version降级。默认关闭，独立发布后才配置 `APP_SITE_ASSETS_ENABLED=1`。

候选serve-configured已接入开关，启用前只读校验sidecar，缺失/不兼容或恢复隔离时拒绝启动；关闭时不探测sidecar。prelaunch-check包含同一就绪结果。prelaunch-backup现在显式校验sidecar并使用v2清单、SQLite backup快照和模块代码绑定，排除临时上传。原工具可能泛化拷入sidecar，但此前没有这些显式保证。操作见 [启动、备份与恢复](SITE-ASSETS-OPERATIONS.md)。

恢复仅写新目录，默认APP_SITE_ASSETS_ENABLED=0并留下恢复隔离标记，强制环境设1也不能读恢复出的站点资源。完整对象核验后，显式解除隔离会撤销全部恢复密钥、更换publication_id、递增generation/revision、置墓碑并清发布；旧版本和幂等收据保留。日常publication_id稳定，恢复重置是明确例外，以防旧快照revision重复导致旧URL复活。解除不自动启用或发钥，主站须以高于恢复墓碑的generation对账并重新发布。

旧程序可继续读写未改的gallery schema7，但不提供新协议。回退先停主站worker/撤本地路由资格，再关闭入口；保留sidecar、对象、凭据、收据和任务，不搬入普通图库。无跨库事务，因为模块不读写图库。

sidecar用SQLite backup备份，不能单拷活动WAL主文件。本地对象随库完整校验；远端默认仅元数据并标记不完整，显式include-site-assets-objects可完整导出所有已接收且已核验文件（含pending版本已接收部分），不含未接纳的在途孤立对象或历史图库。受控回填须另加allow-remote-writes，保留profile/fingerprint、条件私有PUT及完整回读；verify-only只核验现存对象。对象核验收据绑定含WAL的逻辑状态，后续变更使之失效。外部凭据仍独立保护。旧备份会倒退generation/revision/收据/撤钥，必须停写协调或前向对账，防旧URL/旧key恢复。不能拿旧库直接覆盖现行WP状态，需保留上线后新增写入。数据库可读/对象hash正确不等于跨站恢复完成。

真实启用另需发布授权、匹配基线、回退方案与合成线上验收。本次不改正式preset/FPM/Nginx/timer、不升级正式库、不改历史对象或文件。

P2按本契约实现管理员配置、持久队列、源最终化、generation/墓碑和后台恢复，作者请求不发远端调用。P3另实现精确路径索引、本地CAS、即时失效、控制失联降级、网关、缓存及故障验收。未交付真实WP接线/作者体验验收、生产发钥/启用/任务、真实OSS新namespace探测、批量同步/迁移、删除、私有文章业务权限、本地释放。验证及候选差异见[P1交付说明](SITE-ASSETS-P1-DELIVERY.md)。


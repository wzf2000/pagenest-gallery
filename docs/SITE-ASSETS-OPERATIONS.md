# 站点资源启动、备份、恢复与回退

适用：独立候选，2026-11-12（北京时间）。唯一HTTP协议仍为 [SITE-ASSETS-CONTRACT.md](SITE-ASSETS-CONTRACT.md)。本手册不授权生产变更；下列路径均须替换为已确认的隔离运行目录，重型操作经既有开发资源队列。

## 启动

serve-configured preset已接受字符串 APP_SITE_ASSETS_ENABLED=0/1，其他非空值拒绝。未设置或0关闭。环境变量按原规则优先于preset，显式0不会被工具改为1。

    ./bin/serve-configured --config /private/isolated/preset.json --check
    ./bin/serve-configured --config /private/isolated/preset.json

启用时要求显式APP_VAR_DIR，使用只读SQLite连接检查sidecar schema1、表/字段、外键、清单及资源状态。缺库、未来schema、损坏或恢复隔离返回ok:false，实际启动拒绝；不创建数据库、会话或secret，不访问对象存储。只读SQLite检查可能创建协调WAL/SHM。关闭时不探测sidecar，可保留其状态回退图库。prelaunch-check也包含同一就绪结果。

服务密钥明文应位于runtime之外的受保护客户端配置；只在sidecar保留hash。备份工具不猜测任意命名文件是否凭据，勿把外部凭据放入runtime后再误认为它会自动过滤。

## 备份

执行前停写并等待所有HTTP、worker、CLI及在途对象IO结束。--quiesced是操作人的明确断言，不是自动停服务功能；两份库和文件的一致性依赖此条件。

    ./bin/prelaunch-backup backup --var /private/isolated/runtime \
      --output /private/isolated/backup --config /private/isolated/preset.json
    ./bin/prelaunch-backup backup --var /private/isolated/runtime \
      --output /private/isolated/backup --config /private/isolated/preset.json \
      --execute --quiesced
    ./bin/prelaunch-backup verify --backup /private/isolated/backup

默认dry-run，execute还要求quiesced，目标必须新建且独立于源。两份SQLite均经backup API快照，封存提交的WAL内容。备份包含密钥hash、撤钥、generation、墓碑、publication、幂等收据和本地持久对象；不复制session、WAL/SHM、site-assets/tmp和site-assets/read-cache。本地对象逐项核对实际字节数和SHA。

存在sidecar时使用gallery-private-backup-v2及显式site_assets描述，记录schema、覆盖数量、模块代码摘要与完整性状态。旧工具拒绝v2，避免不识别恢复隔离规则却直接启用。无sidecar的图库备份保持v1兼容。旧v1若携带未经显式描述的site-assets.sqlite，新工具拒绝恢复，不猜测其兼容性。

原工具已泛化枚举全部SQLite，可能拷入sidecar；本轮补的是显式校验、对象覆盖、恢复隔离与代码绑定，不能把早期泛化复制等同已具备这些能力。

### 云对象

普通备份不请求云对象；若存在远端站点文件，site_assets_objects_complete=false，不能称作完整资源备份。要导出所有已接收且已核验的站点文件：

    ./bin/prelaunch-backup backup --var /private/isolated/runtime \
      --output /private/isolated/full-backup --config /private/isolated/preset.json \
      --include-site-assets-objects --execute --quiesced

这一步仅读取固定profile和namespace，完整GET核验SHA/MIME/尺寸后写入受保护备份。包括已接收的pending版本文件；未被接纳的在途对象不在完整性声明中。不枚举Bucket、不读取历史图库、不改ACL或对象。历史图库云对象仍不在此工具的云备份范围，cloud_objects_included=false继续表示这一边界。外部存储凭据仍不打包。

## 恢复与隔离

    ./bin/prelaunch-backup restore --backup /private/isolated/full-backup \
      --target /private/isolated/restored
    ./bin/prelaunch-backup restore --backup /private/isolated/full-backup \
      --target /private/isolated/restored --execute

默认只验证。实际恢复仅写新目录，先完整校验清单、对象、库结构和模块代码绑定；sidecar代码不匹配不能借旧allow-schema-code-mismatch开关绕过。相对路径、符号链接、篡改、缺失文件、额外数据和已有目标均拒绝。

恢复先逐字节保留原状态，再将restored-launch.json中的新入口强制设0，并创建site-assets-recovery.json。即使误用环境变量设1，启动器及HTTP入口也会拒绝恢复出的site资源。图库可在关闭模块时使用。不删除标记绕过恢复流程。

若云对象原位丢失，可在隔离目标中从已导出的副本恢复：

    ./bin/prelaunch-backup restore-site-assets-objects \
      --target /private/isolated/restored \
      --config /private/isolated/restored/restored-launch.json \
      --execute --quiesced --allow-remote-writes

必须显式允许远端写，且只对仍处于恢复隔离的目标操作。读取固定profile/fingerprint，条件PUT、私有ACL、完整回读；不覆盖冲突、不物理删除。失败可留下部分私有对象，保留状态后相同请求可续做。

若对象仍在，可不回填，仅完整验证：

    ./bin/prelaunch-backup restore-site-assets-objects \
      --target /private/isolated/restored \
      --config /private/isolated/restored/restored-launch.json \
      --verify-only --execute --quiesced

该命令不写远端，只记录本地核验收据；不能把它报告为从备份恢复了丢失的对象。收据绑定sidecar逻辑内容，含已提交WAL。核验失败先废弃旧收据，状态后来变化也会使收据失效。

## 解除隔离与重新接入

    ./bin/prelaunch-backup release-site-assets-recovery \
      --target /private/isolated/restored
    ./bin/prelaunch-backup release-site-assets-recovery \
      --target /private/isolated/restored --execute --quiesced

本地对象必须完整，远端必须持有匹配当前逻辑状态的完整核验收据。命令在短事务中撤销所有恢复出的服务密钥，将每个附件generation与revision递增、置墓碑、清除发布，并更换publication_id。随后留下恢复收据并移除隔离标记。并发解除只有一次成功。进程中断保留隔离；重复尝试可能再递增，但不会恢复旧身份。

更换publication_id是恢复异常路径的明确规则：旧快照的revision可能曾被后续生产状态用过，单纯revision+1不足以防旧URL复活。日常操作仍保持publication_id稳定。

解除后preset仍为0，不自动启用、不发新key、不重新发布。协调主站路由和worker后，本机发新密钥，主站GET远端状态，以高于恢复墓碑和本地主版本的generation重新声明/核验/提交/批准发布，重建完整路径映射后再独立启用。保留旧版本和幂等收据用于核验，但不把重放旧成功响应视为当前发布。

## 回退和证据范围

回退先停主站worker、撤本地分发资格，再关闭新入口。保留sidecar、对象、收据、密钥及所有新增写入，不能以旧备份覆盖当前状态或降低schema。图库schema7未变，旧Gallery代码可继续读写；旧代码不能提供新站点接口。

已隔离验收：实际配置启动；两库WAL快照；本地完整恢复；模拟云对象丢失后实际回填并通过HTTP读取；半组和收据保留；旧key/旧URL不复活；WAL后续提交使旧核验收据失效；旧图库代码回退保留新增sidecar写入。均为合成PNG、临时数据库和回环云fixture，非真实OSS或生产恢复演练。结果见 [P1交付说明](SITE-ASSETS-P1-DELIVERY.md)。


## 可选公开回源缓存

候选preset已支持APP_SITE_ASSETS_CACHE_BYTES（默认0，最多268435456）、APP_SITE_ASSETS_CACHE_TTL（默认60，1–300秒）和APP_SITE_ASSETS_PUBLIC_READ_TIMEOUT（默认5，1–15秒）。仍须先显式启用模块；不在普通作者界面暴露设置。只缓存批准公开的远端不可变原字节，最多128项，读取先后检查资格，命中复制并完整核验。

启用缓存后每次公共请求按最新预算/TTL整理自有条目，活跃共享读者阻止淘汰时不强删、不新增。关闭缓存停止复用和填充，不自动删除旧临时副本；没有额外timer。缺失/损坏/不安全/不可写缓存回源完整核验，到期回源失败不使用过期副本。缓存及锁不进备份，恢复标记在缓存前阻断读取。受控维护只涉及独立read-cache，不接触历史对象或原图。

公共冷取回GET与私有性HEAD共享预算，整数接口最多有1秒取整余量；私有核验、commit和备份时限及实时完整读取保持原策略。主站仍需自己的整体超时和本地回退。详细验证数据见 [性能交付](SITE-ASSETS-PERFORMANCE.md)。

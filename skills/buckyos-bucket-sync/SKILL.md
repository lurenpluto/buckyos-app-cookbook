---
name: buckyos-bucket-sync
description: 接入或排查 BuckyOS 同账号用户桶的 bucket-sync、KEvent 补读、JSON 条件写入与删除保护。用于个人 JSON 同步、HEAD 与 Range 或 RPC 选型、只观察对象入口版本、Binder 双会话验证。
---

# BuckyOS 用户桶同步

## 先决定接入边界

找到应用当前使用的完整 App ID、AppDoc 桶声明和配额、SDK 入口、会话切换、实际读写点、旧档和离线缓存。列出需要换机接续的 key、文档格式、共同基准、删除和冲突处理方式。区分用户桶私档、设备偏好和有其他参与者的数据。共享库存、支付和对局裁决需要可信服务。

在目标工程或已提供的 Cookbook 中定位 `tools/bucket-sync/README.md` 与 `index.mjs`。复制本技能不会自动安装实现。已有 SDK 和保存流程优先复用。选择能保留现有业务语义的接入深度。

- 小型独立 JSON 记录用 `{ key, maxBytes, validate, merge }`。验证格式、字段范围和业务归属。同步纯函数 `merge({ base, local, remote })` 只在有草稿且远端内容不同的情况下执行，首次并发基准可能为空。只增成绩逐项取高。允许删除的文档要有删除标记，冲突返回 `null` 并保留两份供选择。
- 文档对象图、附件或已有批次提交用 `{ key, observeOnly: true }` 观察固定可读入口。仅当 `status === "observed"` 才把版本与已应用基准比较。交给原加载器复核依赖和完整内容。保留原有数据库、批次与回执。只读组件仅放观察记录，`autoSave: false` 仍允许手动提交。
- 游戏里需独占的战局由应用同时条件提交写权和状态。单例按账号与玩法确定，多存档按局 ID 分开。版本冲突后先重读持有标识、代次与修改基准，旧持有者停写。不要用通用 JSON 合并器重放战局。可用观察模式提示变更。若有 Cookbook，运行 `node --test tests/bucket-sync-game.test.mjs` 检查交接和旧端拒写。
- 无归属的历史存档先展示目标和内容摘要。使用 JSON 模式时经用户认领后才 `view.save(doc, { imported: true })`。保留原件和迁移标记。

## 选择版本探测

- 观察记录默认优先 HTTP HEAD。JSON 记录可设 `probe: true`，只在有干净基准时探测。未确认的修改仍要与完整读取合并。变化时采用完整响应的版本，完整响应低于探测版本要暂停。
- 需要分辨传输路径时指定 `probe: "head"`、`"range"` 或 `"rpc"`。默认方式在缺少 HEAD 适配器或明确不支持时可回退到 Range。单字节请求有时返回 200 和整份内容，按状态和实际字节核对。RPC 检查 `binding.bucket_id`、`key`、`is_current`、删除标记和 `version`。
- HEAD 404 无法说明缺失原因。再用 SDK GET 确认 `no_such_key`。权限拒绝、网络错误和版本头无效都不能当作首次建档。用 `httpHeads`、`ranges`、`rpcHeads` 和 `fallbacks` 解释请求数。

## 接入检查

1. 初始化 `createBucketSync({ sdk, appId, bucketName, records, onChange })` 并 `await sync.start()`。确认同源身份刷新返回本区非受限账号，或提供能核对当前身份与客户端归属的 `connect`。禁止用缓存用户名推断主体。登录不可用时保留待确认状态。换号先 `sync.stop()`，清空旧视图，再为新账号建立实例。
2. 编辑时持有开始编辑那一刻的 `sync.view(key)`，提交时 `await view.save(doc)`。失败保留编辑，重新比较基准。需要立即核对时 `await sync.refresh()`，分别看每条记录的状态、版本与待上传标志。本机保存、Zone 确认、另一端回读分开报告。
3. 检查 KEvent 只作为已登记 key 的补读提示，不能作为用户身份、文档内容或可信版本。检查 Service Worker 绕开认证、桶和事件流。事件不可用时仍能主动补读。
4. 缺失只认明确的 `no_such_key`。首写用 `if_none_match`，更新用完整读取得到的 `if_version`。超时先回读，冲突有限重算。遇到 `missing` 时由用户确认具体副本，再调用原视图的 `restore()`。禁止自动回填和无条件覆盖。版本回退、403、未知格式、普通 404 和本机存储损坏应分别验证。

## 多窗口同步

- 明确编辑锁按什么范围互斥。浏览器锁只协调共享存储环境的窗口，跨设备靠条件写入。区分编辑权、本机保存、等待远端校验、同步成功和冲突。KEvent 已连接、收到广播或队列为空都不足以证明当前内容已核对。
- 旧版编辑窗口可能沉睡。可见只读窗口在启动、回前台、重连和定时检查时独立读入口，复核身份、版本和完整内容。只把新版本用于预览。应用的提交函数即使起名叫 refresh 也要检查是否会重放待确认记录或写入桶。
- 按相同的锁名排队等待，退出撤销排队。独占后重读共享库，保留本机更新、未确认提交与冲突，再恢复编辑和订阅。交接前发出的迟到响应不能覆盖交接后的内容。
- 用两个独立浏览器档案，一边新建，另一边保留一个隐藏的旧编辑窗口和两个只读窗口。检查可见页面和入口版本，关掉持锁窗口后确认只有一个接管。延迟响应，让编辑和换号发生在下载中。核对订阅数、重复提交数和最终内容。

## 离线验收

在 Cookbook 根目录用 Node.js 24 执行 `npm run bucket-sync` 和 `node --test tests/bucket-sync*.test.mjs`。应用侧另用两个独立存储和另一账号，验空设备、同时首写、离线分叉、丢回执、提交中再编辑、换号迟到、删除及恢复竞争。观察模式断流后要读到新版本，全程零写入。

若已有 Playwright 和 WebSDK，参考 `examples/probe.mjs`。模拟流应含 ACK 和有效的事件来源、进程与时间字段。用事件接收数、补读次数和重连次数排除轮询恰好成功的情况。核对两端最终业务摘要，只导出脱敏诊断。说明模拟、真实 SDK 和已登录 OOD 的验证边界。按用户授权范围处理在线读写。

## 在 Binder 中验证观察流程

在可信 Binder 工作目录定位 Cookbook 的 `tools/bucket-sync/examples/binder-ood.mjs`，记为 `TOOL`。先执行 `node "$TOOL" --check`，只核对本地 PIKG、AppDoc、实例、桶和 SDK。确认当前源码支持单页 6 项同桶提交。

只有获准写入合成笔记、验证冲突并清理时才执行 `node "$TOOL" --run`。用户在本机终端隐藏输入密码后，两个普通会话自动跑一批并注销。默认 HTTP HEAD。可指定 `--probe range` 或 `--probe rpc`，每次执行都有独立写入和登录。不要把只读核对授权当成写入授权。

核对 `.local/test-grant/bucket-sync-*.json` 中新建靠事件、断流期间更新靠重连、删除靠事件。验证文档回执、过期提交失败、草稿保留、观察器零写入、11 个绑定解除、前缀为空和两次注销。预期删除后的 `missing` 表示保护生效。回执中的注销字段为 `readerLoggedOut` 和 `grantResult.loggedOut`。

对比探测方式时，分开报告入口请求、事件合并等待和重连退避。HEAD 404 后追加的 Range GET 要单独计数。RPC 即使返回 HTTP 200 也要核对绑定版本或 `no_such_key`。遇到失败先用 `grant`、`run` 关联清理清单与会话回执，不能直接重跑。只分享脱敏摘要。

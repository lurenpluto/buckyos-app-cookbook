---
name: buckyos-bucket-sync
description: 接入或排查 BuckyOS 同账号用户桶的 bucket-sync、KEvent 补读、JSON 条件写入与删除保护。用于已有数据归属和合并规则的网页应用，以及需要只观察对象入口版本的应用。
---

# BuckyOS 用户桶同步

## 先决定接入边界

找到应用当前使用的完整 App ID、AppDoc 桶声明和配额、SDK 入口、会话切换、实际读写点、旧档和离线缓存。列出需要换机接续的 key、文档格式、共同基准、删除和冲突处理方式。区分用户桶私档、设备偏好和有其他参与者的数据。共享库存、支付和对局裁决需要可信服务。

在目标工程或已提供的 Cookbook 中定位 `tools/bucket-sync/README.md` 与 `index.mjs`。复制本技能不会自动安装实现。已有 SDK 和保存流程优先复用。选择能保留现有业务语义的接入深度。

- 小型独立 JSON 记录用 `{ key, maxBytes, validate, merge }`。验证格式、字段范围和业务归属。同步纯函数 `merge({ base, local, remote })` 只在有草稿且远端内容不同的情况下执行，首次并发基准可能为空。只增成绩逐项取高。允许删除的文档要有删除标记，冲突返回 `null` 并保留两份供选择。
- 文档对象图、附件或已有批次提交用 `{ key, observeOnly: true }` 观察固定可读入口。仅当 `status === "observed"` 才把版本与已应用基准比较。交给原加载器复核依赖和完整内容。保留原有数据库、批次与回执。只读组件仅放观察记录，`autoSave: false` 仍允许手动提交。
- 无归属的历史存档先展示目标和内容摘要，经用户认领后才 `view.save(doc, { imported: true })`。保留原件和迁移标记。

## 接入检查

1. 初始化 `createBucketSync({ sdk, appId, bucketName, records, onChange })` 并 `await sync.start()`。确认同源身份刷新返回本区非受限账号，或提供能核对当前身份与客户端归属的 `connect`。禁止用缓存用户名推断主体。登录不可用时保留待确认状态。换号先 `sync.stop()`，清空旧视图，再为新账号建立实例。
2. 编辑时持有开始编辑那一刻的 `sync.view(key)`，提交时 `await view.save(doc)`。失败保留编辑，重新比较基准。需要立即核对时 `await sync.refresh()`，分别看每条记录的状态、版本与待上传标志。本机保存、Zone 确认、另一端回读分开报告。
3. 检查 KEvent 只作为已登记 key 的补读提示，不能作为用户身份、文档内容或可信版本。检查 Service Worker 绕开认证、桶和事件流。事件不可用时仍能主动补读。
4. 缺失只认明确的 `no_such_key`。首写用 `if_none_match`，更新用完整读取得到的 `if_version`。超时先回读，冲突有限重算。遇到 `missing` 时由用户确认具体副本，再调用原视图的 `restore()`。禁止自动回填和无条件覆盖。版本回退、403、未知格式、普通 404 和本机存储损坏应分别验证。

## 离线验收

在 Cookbook 根目录用 Node.js 24 执行 `npm run bucket-sync` 和 `node --test tests/bucket-sync.test.mjs tests/bucket-sync-events.test.mjs`。应用侧另用两个独立存储和另一账号，验空设备、同时首写、离线分叉、丢回执、提交中再编辑、换号迟到、删除及恢复竞争。观察模式断流后要读到新版本，全程零写入。

若已有 Playwright 和 WebSDK，参考 `examples/probe.mjs`。模拟流应含 ACK 和有效的事件来源、进程与时间字段。用事件接收数、补读次数和重连次数排除轮询恰好成功的情况。核对两端最终业务摘要，只导出脱敏诊断。说明模拟、真实 SDK 和已登录 OOD 的验证边界。按用户授权范围处理在线读写。

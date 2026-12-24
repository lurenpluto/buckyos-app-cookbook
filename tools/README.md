# 工具清单与提取计划

[返回 Cookbook](../README.md) · [贡献方法](../CONTRIBUTING.md)

## 可以直接使用

| 工具 | 输入与输出 | 运行条件 |
|---|---|---|
| [离线 AI 用量分析](ai-usage/README.md) | 五子棋 v2/v3 或自定义 `ai-usage/v1` 转为汇总与分模型统计，支持文本、JSON | Node.js 24，本地读取，无账号和模型依赖 |
| [PIKG 交付](pikg-delivery/README.md) | 本地包与配置，支持身份预检、首装、升级、上架验签、原生链接管理和下载复验 | Node.js 24 和 BuckyOS CLI，在线管理命令使用本机 OOD 与分发版 SDK |
| [限时测试授权](test-grant/README.md) | 一次授权与固定测试计划，支持只读检查、按批执行、额度预留、截止与注销回执 | Linux、Node.js 24。演示可离线使用，在线需本机 OOD 和分发版 SDK |
| [静态应用离线更新](offline-update/README.md) | 从明确列出的成品生成并复核 `sw.js`，提供保存后接管的浏览器模块、草稿示例及回环测试 | Node.js 24。浏览器需要安全上下文，回环复测可用应用已有的 Playwright |
| [用户桶同步](bucket-sync/README.md) | JSON 条件同步、KEvent 补读、跨重启的回退与删除保护、HEAD 与 RPC 版本探测，提供 [Binder 观察验证](bucket-sync/binder.md) | Node.js 24 可运行合成演示。网页接入使用应用已有的 WebSDK，JSON 模式需 Web Locks |

只有上表工具随 Cookbook 提供实现。[五子棋脚本](../apps/gomoku/tools.md)和 [Binder 脚本](../apps/binder/README.md)仍在各自仓库，带有应用身份、业务行为和目标环境。尤其注意，有的部署命令无参数就会安装应用。

## 复用进展与后续验证

| 阶段 | 可以共用 | 保留在应用中 | 验收条件 |
|---|---|---|---|
| 1 · 离线报告 | 已有决策去重、按请求统计用量、分位数与缺失计数。后续可验证通信事件配对 | 从各自记录识别有效事件，处理迟到结果、重试、上下文与权限 | 已对照五子棋合成样本与通用文档分类样本。下一步接入第二个真实应用，核对去重依据和分母 |
| 2 · 安装与分享 | 已提供包摘要校验、预检、任务等待、货架回读、验签和下载验证 | 目标实例、允许的权限、版本冲突策略、健康检查、签名要求、分享途径和期限 | [两款应用实测](pikg-delivery/README.md#两款应用的-ood-实测)已覆盖同包预检、就绪、货架、Documents 分享与匿名下载。[新版 OOD 验收](pikg-delivery/README.md#新版-ood-验收)待测身份、阻断信息、原生链接和登记签名 |
| 3 · 限时执行 | 已提供授权计划、串行执行、绝对截止、会话轮换、注销和中断 | 会话身份、资源范围、请求上限、测试步骤、可清理对象 | [五子棋 OOD 实测](test-grant/README.md#五子棋-ood-实测)通过只读拒绝、两次跨短会话轮换、三批执行和注销。[Binder OOD 实测](test-grant/binder.md#binder-ood-实测)通过全文读写、旧版本拒绝、草稿保留和 15 个绑定清理。[授权结束测试](test-grant/binder.md#授权到期与中断实测)确认 4 个会话全部注销，24 个绑定全部解除。[进程退出恢复](test-grant/binder-recovery.md)已在独立 NFS 实例验证。[真实 OOD 恢复](test-grant/binder-recovery.md#在真实-ood-验证重新授权)验证原会话注销后发现、核对并解除 6 个绑定，重复执行只读本机摘要 |
| 4 · 邀请和 Agent 访问 | 先共享场景与[拒绝测试](../recipes/data-and-invitations.md) | 参与者、资源权限、回调提交条件、授权撤销和动作边界 | 第二个应用验证相同约束后再判断是否适合提取代码 |
| 5 · 离线升级 | 资源摘要、等待通知、推迟、接管确认与静态缓存隔离 | 保存规则、冲突处理、身份隔离和业务数据迁移 | [Binder 的实机记录](../apps/binder/README.md#离线更新与另一台设备读取)和[通用工具的浏览器复测](offline-update/README.md#浏览器复测)分开记录。下一步用第二款离线应用核对实际保存流程 |
| 6 · 用户桶同步 | 身份分区、条件写、KEvent、只读版本观察、缺失和回退保护 | 内容校验、合并、旧档认领、用户确认、附件和同桶批次 | [三设备演示和双浏览器复测](bucket-sync/README.md)已离线验证。[Binder 实机只读观察](../apps/binder/README.md#binder-用户桶观察实测)已核对入口、断流补读、冲突与清理。HEAD、Range 和 RPC 已完成[隔离 NFS 对照](bucket-sync/binder.md#本轮证据)和[真实 OOD 对照](bucket-sync/binder.md#实机对照) |

## 保留应用自己的规则

- 五子棋的 `checkPackage`、`install`、`verifyDeployment` 与 Binder 的 `installBinder` 处理不同类型的应用。静态页可访问和服务已就绪有不同的检查方法。升级时特定冲突可触发补丁版本变化，指定原包分发时必须保持原字节。
- 对照两款应用的 `deliverPackage`。把安装、上架、App DID 登记和外部分享分开，分别记录操作范围和成功证据，参照[交付检查](../skills/buckyos-app-integration/references/delivery.md)。
- 五子棋的 `serveGrant` 和 `withGameSession` 依赖本机 Linux 权限与普通用户会话。`runPair` 知道开局位置、棋色和每轮请求上限。Binder 通过[桶适配器](test-grant/examples/binder-bucket.mjs)限定键范围，保留版本条件和提交回执。共享授权生命周期，应用定义具体动作与断言。

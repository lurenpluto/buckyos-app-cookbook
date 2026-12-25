# BuckyOS App Cookbook

从真实应用的代码和实验中整理 BuckyOS 开发方法，供应用开发者和编程助手共同维护。每个案例说明验证了什么、如何复现、换一个应用后要重新决定什么。

## 新建应用先决定数据怎么存

用户换一台空设备登录，哪些数据必须回来？家人登录同一个 Zone，又能看到哪些？先按[存储与同步教程](recipes/zone-data-sync.md)拆分，再把[数据清单](templates/storage.md)复制到应用仓库。教程包含用户桶声明、两台设备同时存档的例子和同区单份作品授权。

## 先跑一个离线示例

在仓库根目录用 **Node.js 24** 执行。无需安装依赖、登录 OOD 或调用模型。

```bash
node tools/ai-usage/cli.mjs tools/ai-usage/examples/gomoku-v3.json
node tools/ai-usage/cli.mjs tools/ai-usage/examples/documents.json
node --test
```

第一份样例只有一个决策，实际包含两次模型请求和一次工具调用，合计 50 Token。第二份同样上报 50 Token，但三次请求只有两份用量回执，工具会标明总量未知。参见[输入格式、示例和报告口径](tools/ai-usage/README.md)。

## 让两台设备同步一份存档

运行 `npm run bucket-sync`，观察并发首写、重读合并、空设备恢复和删除保护。接入现有应用时，可用 [bucket-sync](tools/bucket-sync/README.md) 管理小型 JSON 存档，也可以只观察已有对象入口的版本。

游戏里，星级可以逐关取高，当前战局需要交接，同一张地图还能有多个独立存档。读[游戏多端存档选型](recipes/game-saves.md)，运行 `node --test tests/bucket-sync-game.test.mjs`，看看平板接管后电脑迟到的结算为什么会被拒绝。

## 试用限时测试授权

Linux 下运行 `node tools/test-grant/cli.mjs demo --minutes 5 --batches 2`，用另一个终端按[离线演示](tools/test-grant/README.md#五分钟离线演示)触发两批内存测试。支持按应用固定测试范围、串行执行、到期停止和注销回读。

## 检查已有应用包

本机装有 BuckyOS CLI 时，可对已有的静态网页或脚本应用做本地检查。下面的命令不登录或部署。

```bash
node tools/pikg-delivery/cli.mjs check /path/to/app.pikg
```

[PIKG 交付工具](tools/pikg-delivery/README.md)支持安装身份预检、首装、升级、上架、App DID 验签、货架链接管理和访客复验。`share` 默认使用原生货架链接，旧版文件分享需指定 `--via documents`。真实操作需要本机 OOD 环境，写入命令需显式加 `--apply`。

## 按任务阅读

| 要做的事 | 建议入口 |
|---|---|
| 判断哪些数据只存本机、哪些随账号同步、哪些能给别人看 | [存储与同步教程](recipes/zone-data-sync.md) · [WebSDK 写法](skills/buckyos-zone-storage/references/buckets.md) · [数据清单和验收表](templates/storage.md) |
| 游戏跟随桌面语言，验证跨语言续玩和选波回放 | [接入方法和平台建议](recipes/game-localization.md) · [月亮面包房的双语实验](apps/moon-bakery/README.md#跨语言续玩) |
| 给游戏选择账号单例、成绩合并或多存档，处理跨端接管 | [选型与交接流程](recipes/game-saves.md) · [月亮面包房的旧档迁移与选波重开](apps/moon-bakery/README.md#导入旧档和选波重开) · [离线演练](tests/bucket-sync-game.test.mjs) |
| 给个人存档接入条件写、KEvent 补读和删除保护 | [用户桶同步工具](tools/bucket-sync/README.md) · [Binder 实测工具](tools/bucket-sync/binder.md) · [离线示例](tools/bucket-sync/examples/demo.mjs) · [浏览器复测](tools/bucket-sync/README.md#浏览器复测) |
| 选择静态网页或脚本应用，设计用户数据与跨区权限 | [邀请好友批注文档](recipes/data-and-invitations.md) |
| 选择 AICC、xLLM 或 Jarvis，验证模型、工具和会话 | [设计一轮 AI 对照](recipes/ai-testing.md) |
| 分批执行受限的后台测试 | [通用限时授权工具](tools/test-grant/README.md) · [五子棋的授权、执行和注销流程](apps/gomoku/tools.md#限时自动化怎么用) · [Binder 文档读写、冲突和清理](tools/test-grant/binder.md) · [崩溃恢复](tools/test-grant/binder-recovery.md) |
| 分析自己的日志 | [离线 AI 用量分析](tools/ai-usage/README.md) · [工具清单与提取计划](tools/README.md) |
| 让旧窗口保存后再切换版本，验证离线重开和回滚 | [静态应用离线更新](tools/offline-update/README.md) · [可运行的草稿示例](tools/offline-update/examples/web/main.js) |
| 交付 PIKG、核对升级、上架或分享 | [PIKG 命令与配置](tools/pikg-delivery/README.md) · [交付检查](skills/buckyos-app-integration/references/delivery.md) |

## 应用案例

| 应用与版本 | 可复用的实践 | 验证边界 |
|---|---|---|
| [月亮面包房 0.35.0 至 0.36.3、0.51.5、0.59.1](apps/moon-bakery/README.md) | 成绩合并、作品分支、旅程单战场、无尽多分店、跨端接管、选波重开和跨语言续玩 | 早期成绩有 OOD 记录。0.51.5 复核 57 项离线测试，0.59.1 用模拟桶和浏览器验证双语存档和回放 |
| [月光消消乐 0.5.1](apps/moon-match/README.md) | 双端棋盘分支、单题授权、访客与旧设备重连 | 源码走读、27 项离线测试与远端缺失模拟 |
| [松间五子棋 0.11.0](apps/gomoku/README.md) | AppService、SQLite、资源邀请、通知、AI 对战、DID Object 和[八个辅助脚本](apps/gomoku/tools.md) | 包含多版 OOD 实验。对象读取成功与指定动作失败分别记录 |
| [Binder 0.1.14 至 0.2.2](apps/binder/README.md) | 静态应用、本机草稿、原生对象图、条件写入、冲突恢复与离线更新 | 0.1.14 验证[重新授权清理](tools/test-grant/binder-recovery.md#在真实-ood-验证重新授权)，0.1.15 验证[同桶提交](tools/test-grant/binder.md#单页样例的两种提交方式)，0.1.16 核对[升级和另一台设备读取](apps/binder/README.md#离线更新与另一台设备读取)。0.2.0 已验证[用户桶观察和断流补读](apps/binder/README.md#binder-用户桶观察实测)。0.2.1 [多窗口漏读与 0.2.2 接管验证](apps/binder/README.md#多窗口漏读与接管)区分双机现场和浏览器隔离测试 |

案例中的原项目命令要到各应用仓库执行。这里只保留可独立使用的工具、合成样本和可复查的资料。应用特定的部署脚本仍由原项目维护。查平台接口时参考 [BuckyOS 开发者文档](https://github.com/buckyos/buckyos/blob/8917dc1bd8f426b03161ef34a3e406ca7f47e992/sdk/zh_CN/README.md)并与目标 SDK 版本核对。

## 给编程助手

想让助手从新应用的第一轮开发就考虑同步，可将下面这段放进**应用仓库**的 `AGENTS.md`。即使没有安装 SKILL，也能按这段约定评审。

```md
新增持久字段前，先在 STORAGE.md 记录归属、换设备预期、读写者、最终存储、离线合并和删除规则。
需要跟随账号的数据必须能从空浏览器恢复。区分本机保存、Zone 确认和另一端回读。
用两个独立浏览器存储和另一个账号验证换机、断网重连、切换账号、旧档迁移及条件写冲突。
如果能使用 buckyos-zone-storage 手册，先按它核对 AppDoc、身份和用户桶。
```

按任务读取 [应用集成 SKILL](skills/buckyos-app-integration/SKILL.md)、[存档与共享 SKILL](skills/buckyos-zone-storage/SKILL.md)、[用户桶同步 SKILL](skills/buckyos-bucket-sync/SKILL.md)、[限时测试 SKILL](skills/buckyos-test-grant/SKILL.md)、[离线更新 SKILL](skills/buckyos-offline-update/SKILL.md) 或 [PIKG 交付 SKILL](skills/buckyos-pikg-delivery/SKILL.md)。也可把相应的完整技能目录复制到助手的技能目录，保留所有子目录。命令需要单独定位 Cookbook 的工具目录。本仓库不会自动安装手册或改变任何 Agent 的默认会话。

> 使用 $buckyos-zone-storage，检查本项目所有持久数据的读写路径。先列出设备私有、账号同步和授权共享的数据，在 STORAGE.md 给出存储决策。用两台设备、另一账号和一个模拟桶验证并发、断网、清档与迁移。先不部署。

> 使用 $buckyos-bucket-sync，给已有用户桶接入双端同步。先核对字段合并和删除规则，保留原有提交协议，离线验证断流、换号和恢复竞争。

> 使用 $buckyos-app-integration，在当前应用中定位授权、保存和测试入口。模拟受邀人只能批注一份文档，验证跨文档拒绝和撤销。先不部署、不发消息、不调用模型。

## 贡献一份实践

有本地测试就可以贡献。请注明版本与验证范围，提供一条成功路径和一个失败场景。可从[应用模板](templates/app.md)开始，详见[协作说明](CONTRIBUTING.md)。

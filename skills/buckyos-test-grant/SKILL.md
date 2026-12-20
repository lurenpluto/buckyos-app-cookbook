---
name: buckyos-test-grant
description: 为 BuckyOS 应用接入 Cookbook 的 test-grant，运行离线演示、只读 OOD 探针或已授权的分批后台测试，核对应用会话续期、执行预算、策略变化、Binder 文档冲突、进程退出恢复、临时绑定清理和注销。用于限时测试授权和自动化验证。排除部署上架、永久凭据管理与任意远程命令执行。
---

# BuckyOS 限时测试

先定位 Cookbook 的 `tools/test-grant/cli.mjs`。手册可以独立复制，运行时仍需工具源码和 Node.js 24。确认授权进程与控制进程使用相同 Linux 账号和工作目录。将入口的绝对路径保存为 `TOOL`，用 `node "$TOOL" --help` 核对命令。区分带授权编号的通用入口与五子棋原有的 `scripts/play-grant.mjs`。

## 按用户目的选择入口

- 只核对已有结果时，先看授权终端、私有结束回执和应用记录。`status` 查询运行状态。`check` 会轮换会话并发出业务读取，`run` 会消耗一批。
- 试工具时，在受信任的临时目录运行 `node "$TOOL" demo --minutes 5 --batches 2`。它只操作内存样本。另一次省略 `--batches`，验证 `run` 被拒且剩余批次为零。
- 只读 OOD 验证使用 `node "$TOOL" open --config "$CFG" --minutes 10`。参考 `tools/test-grant/examples/read.json`，按目标应用替换账号、Zone、应用 DID 和 GET 断言。确认读取不会触发业务写入或产生费用。若目标是登录跳转、移动端或 WebView，仍需浏览器验证。
- 开启真实批次前，核对已获授权的应用、资源、固定步骤、策略、批数、绝对时限、消费上限和结束清理。仅在用户已同意相应副作用时指定 `--batches` 并执行。授权只覆盖查看日志时不要启动实测。密码仅在本机授权终端隐藏输入，不在聊天中收集凭据。

## 控制与验收

终端 A 保持开启。等输出 `ready: true`，将该次随机编号设为 `ID`。在同一目录的终端 B 按意图逐条执行。

| 目的 | 命令 | 核查 |
|---|---|---|
| 读状态 | `node "$TOOL" status "$ID"` | 截止时间、剩余批数、是否忙碌。关闭后的旧编号应失效 |
| 检查读取 | `node "$TOOL" check "$ID"` | 轮换后仍是原主体和实例，截止时间与批数不变 |
| 执行一批 | `node "$TOOL" run "$ID"` | 每次只触发一批，无自动排程。先扣减，失败或丢失回执时先查结果，不自动重试 |
| 提前停止 | `node "$TOOL" stop "$ID"` | `stopping` 仅表示收到请求。核对终端 A 和 `.local/test-grant/<ID>.json` 的 `reason`、`completed`、`failure`、`loggedOut` |

## Binder 文档验证

验证 KEvent、断流补读或版本探测时，用 Cookbook 的 `tools/bucket-sync/examples/binder-ood.mjs`。在 Binder 根目录传 `--check` 只做本机预检。传 `--run` 会开两个普通会话并立即执行一批合成写入、冲突和清理，需单独的业务写入授权，无需再次执行控制命令。查看 `.local/test-grant/bucket-sync-*.json` 与两次注销结果。只测文档读写和冲突时按下节原有的单会话流程。

### 单会话文档读写

在受信任的 Binder 仓库根目录使用 `tools/test-grant/examples/binder.mjs` 的绝对路径作为 `TOOL`，参考 Cookbook 中的 `tools/test-grant/binder.md` 和 `examples/binder.json`。核对本地应用清单、部署包摘要、Zone 和安装用户。只读时省略批次。得到写入授权后才用 `node "$TOOL" open --config "$CFG" --minutes 10 --batches 1`，在同一工作目录按上表执行。无需额外服务权限或模型额度。

- 只操作本批随机前缀下的合成文档。两个仓库实例从同一版本编辑同一页。核对初始和成功更新两份回执，过期提交必须因版本条件失败，且不留回执。检查同步协调器保留冲突草稿与远端内容。
- 核对 `.local/test-grant/binder-<UUID>.json` 与授权回执。单页冲突样例在 Binder 0.1.15 预期 `batchItems=6`、15 次写入尝试、解除 11 个绑定。0.1.14 为 2 项批次、27 次写入尝试、解除 15 个绑定。两版均应清理一次，前缀为空且入口不存在。逐项核对归属、版本和标记，不能仅按数量解绑。共享对象的物理回收要另行确认。
- 未确认清理时先按回执文件名的 UUID、时间和服务端日志核对。不要用管理员身份补跑、清空桶或删除其他测试的数据。`documents` 桶拒绝设置过期时间。

### 验证授权终止与清理

只有明确允许在真实 OOD 写入测试文档并验证中断时，才将 `TOOL` 指向 `tools/test-grant/examples/binder-lifecycle.mjs`，在 Binder 根目录使用同一份配置运行 `node "$TOOL" --run --config "$CFG"`。该入口一次隐藏输入后会直接执行 4 组测试，无需再发 `run`。每组使用独立普通会话、一个随机前缀和一份合成文档，约 1 分钟完成。

- 按 `grantId` 配对回执。主动停止、丢失响应、信号中断和自然到期分别应为 `stopped`、`failed` 且 `failure=run`、`interrupted`、`expired`。每组 `completed=0`，0.1.15 写入尝试 5 次，0.1.14 写入尝试 9 次。两版均解除 6 个绑定并回读为空，最终注销成功。
- 除丢失响应外，核对 `lateWriteBlocked` 和截止时间。日志按前缀比对已绑定和已解绑的键，再核对注销顺序。区分本机停止和平台侧撤销，区分可捕获信号和绕过清理的进程退出。
- 空白业务回执可能表示任务仍在执行，先核对进程和控制入口。进程已退出时不要按前缀盲删或自动重跑。真实用户桶的清理需要先确认授权和键归属。

### 进程异常退出后的恢复

1. 在原 Binder 工作目录使用同一 Linux 用户，将 `RECOVER` 设为 Cookbook 中 `tools/test-grant/examples/binder-recover.mjs` 的绝对路径。先执行 `node "$RECOVER" list`，不登录。这里的 `RUN` 是清单中的完整测试 UUID，与控制端授权编号不同。列表可能包含活跃测试，先查原进程及回执。
2. 已获只读核对授权时，运行 `node "$RECOVER" inspect "$RUN" --config "$CFG"`。在本机隐藏登录。记录当前绑定、冲突和未确认版本的意图数。旧版空白回执、清单损坏、目标变化或其他进程持锁时停止，不猜测要删除的键。
3. 仅当用户明确批准清理这个批次后，运行 `node "$RECOVER" apply "$RUN" --config "$CFG"`。会重新登录并再次核对。出现冲突时整批保留，不自动重试、修改清单或扩大权限。确认 `recovered`、`remaining=0`、`headAbsent=true`、本次恢复会话已注销。重复调用已完成的批次只返回本地摘要。`cached=true` 时 `removed` 是历史数量，不计入本次解绑数。
4. 旧会话注销状态和对象物理回收要单独核实。本机恢复不会接管旧登录，不会重开原任务。报告时区分仅在模拟桶、独立 NFS 和真实 OOD 验证过的行为。

### 受控验证重新授权

仅在获准**新建合成文档、模拟清理失败并重新授权清理**时，将 `TOOL` 指向 `tools/test-grant/examples/binder-recovery-probe.mjs`，从 Binder 根目录执行 `node "$TOOL" --run --config "$CFG"`。处理已有残留时直接使用上一节的恢复命令。

- 一次隐藏输入，顺序登录 3 次。第一批写入 1 份文档，两个仓库实例读回后在本机拦截首次清理。仅此实测预期原回执有 `failure=cleanup`。必须确认 `loggedOut=true` 才进入下一步。
- 本机定位本次 UUID，另开会话只读核对，注销后再开会话清理。两次核对都应有 6 个绑定、0 冲突、0 未确认版本。核对解除 6 个、余 0 个和入口不存在。检查 `recovery-probe-<UUID>.json` 的 `stage=verified` 与 `replayLocal=true`。
- 验证中止时先从 `list` 查本批状态。保留原始失败回执，核对恢复清单和每次注销结果。不要重复运行创建脚本或将实测故障当成普通任务成功。

## 为新应用接入

1. 只有固定 JSON 读取时，先用 `read.json`。用 `task.check` 绑定资源版本，在 `task.steps` 写入一批的固定断言。真实读取需要目标 OOD 的应用路由和分发版 SDK。
2. 自定义流程参考 `tools/test-grant/examples/gomoku.mjs`，从应用自己的受信任入口调用 `cli(factory)`。在授权时验证参数并固定资源和策略。`prepare` 与 `check` 只使用 `get`。`run` 中每次 `post` 都要声明最坏的模型调用数。只对本批已确认创建的资源调用 `cleanup`，按版本回读结果。接入中断信号，等待所有请求收尾。
3. 静态应用需要 SDK 操作时参考 `tools/test-grant/examples/binder-bucket.mjs`。只能在可信入口代码选择传输，固定本机服务、操作、资源和清理条件。禁止记录会话材料或接受任意请求。
4. 测试错账号、策略变化、并发、超额、过期、中断和清理失败。授权进程能执行受信任的业务代码，不能让控制命令接收脚本、路径、请求正文或令牌。同一系统用户的其他进程也能触发固定命令。
5. 分开报告本机预留次数、服务端真实请求、Token 和费用。`reservedModelRequests` 是本地预留。用业务日志和平台回执核算实际消耗。核对跨短会话续期时，批间只用 `status`，`check` 会提前轮换。对照 AICC 时按独立请求配对，工具循环可能让多次请求共用一个 `trace_id`。标明哪些步骤使用模拟响应、哪些经过真实 OOD。退出时核对最新刷新令牌的注销和未清理资源。

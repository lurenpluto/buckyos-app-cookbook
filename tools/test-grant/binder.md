# Binder 文档读写与版本冲突

[限时授权](README.md) · [Binder 案例](../../apps/binder/README.md) · [测试流程](examples/binder.mjs) · [桶适配器](examples/binder-bucket.mjs) · [离线回归](../../tests/test-grant-binder.test.mjs)

同一个授权工具可以运行两类测试。五子棋通过应用 HTTPS 接口开局、落子和结束对局。Binder 是静态应用，直接用 WebSDK、对象注册接口和用户的 `documents` 桶。两者共用普通应用会话、部署校验、轮换、控制命令、批次扣减、中断、清理时限与注销。应用各自负责业务断言和清理范围。

## 复测步骤

在 Cookbook 根目录用 Node.js 24 运行 `node --test tests/test-grant-binder.test.mjs` 可验证模拟桶的路径限制、版本条件、归属检查和失败处理。此命令不需要 Binder 或 OOD。

实机测试使用本机 Linux OOD、分发版 SDK 和**受信任的 Binder 源码**。以下两个仓库相邻，所有命令在 Binder 根目录执行。测试会加载当前目录下的 TypeScript 模块。先核对源码与已安装版本的对应关系。工具检查本地 `dapp_meta/app.json` 的名称、DID 和版本，另将指定包摘要与网关中的部署核对。它无法证明源码就是该包的构建输入。

```bash
umask 077
mkdir -p .local
cp -n ../buckyos-app-cookbook/tools/test-grant/examples/binder.json .local/cookbook-grant.json
```

将[合成配置](examples/binder.json)改为实际 `zone`、`owner`、`appDid`、`task.version` 和 `task.sha256`。摘要使用已交付 PIKG 的 64 位小写十六进制 SHA-256，可从可信交付回执或 `sha256sum` 获取。不填密码、令牌、桶名、前缀或地址。不要提交本机配置和回执。

**终端 A** 保持开启。下面的命令允许一批真实合成数据写入。只想查桶配置和随机前缀时省略 `--batches 1`。一次登录最多一批，不调用模型。

```bash
TOOL=../buckyos-app-cookbook/tools/test-grant/examples/binder.mjs
node "$TOOL" open --config .local/cookbook-grant.json --minutes 10 --batches 1
```

**终端 B** 使用同一系统账号和工作目录，将 `ID` 替换为这次 `ready` 输出的编号。检查失败时授权会关闭。只读测试在 `check` 后改用 `stop`，不要执行 `run`。

```bash
TOOL=../buckyos-app-cookbook/tools/test-grant/cli.mjs
ID=0123456789abcdef
node "$TOOL" status "$ID"
node "$TOOL" check "$ID"
```

获得写入授权且检查通过后执行一次。

```bash
node "$TOOL" run "$ID"
```

## 验收与隔离范围

1. `check` 轮换当前会话并核对 Binder 用户桶是 `object` 类型、`documents` 策略、未启用历史版本保留。列举仅限本次随机空前缀 `cookbook-tests/<UUID>/`。`run` 会再检查一次。
2. 两个 `NativeRepository` 实例共用一个普通应用会话。只有测试适配器知道物理前缀。正式入口 `heads/library`、对象键 `objects/jobj:…`、回执 `commits/…` 在所有读写中都映射到前缀下面。注册时用 SDK 对合成内容重新编码并校验对象 ID。无附件、分享或正式笔记读取。
3. 创建带中文正文的单页文档，两个客户端分别从桶读取并逐项比对。A、B 基于同一版本修改同一页标题。A 用 `if_version` 提交，B 使用相同旧版本。只接受 Binder 将服务端 `precondition_failed` 转成的 `PreconditionFailed`。网络故障和权限拒绝都算测试失败。
4. 核对初始提交与 A 的回执都能还原原文，B 无回执，当前内容属于 A。将 B 的草稿交给真实 `SyncCoordinator` 和内存中的本地记录，检查冲突包含 A、B 两份内容，草稿仍在，入口未被覆盖。
5. 在写入前记下待写键及对象 ID。退出时重新列举，在内存清单、桶、完整前缀、运行标记、当前对象和 ETag 都匹配时才用 `if_match` 批量解绑。重新列举必须为空，读取测试入口必须返回 `no_such_key`。出现陌生键、截断列表或条件不匹配时报告失败。不会删除整个桶、扫描其他测试或直接抹除共享对象。

**检查两份回执。** `.local/test-grant/<ID>.json` 记录授权周期和预算。`.local/test-grant/binder-<UUID>.json` 记录业务阶段、版本、冲突和清理结果，UUID 对应物理前缀。两者按时间核对。业务回执在第一笔变更前以 0600 独占创建，结束时写入结果。文件空白、缺少 `cleanup`、`failure` 有值或注销未确认时，先按该次前缀和时间核查，不自动补跑、扩大权限或批量删除。强制结束进程可能中断清理。

## Binder OOD 实测

2026-12-17，Binder 0.1.14、Node.js 24.22.0、WebSDK 0.7.223。本机普通 Binder 用户会话，10 分钟上限，1 批。实测为一次功能验证。

| 观察点 | 实测 |
|---|---|
| 会话 | 独立 `check` 用时 39 ms。Verify Hub 记录一次登录、两次轮换和一次注销。`run` 返回用时 865 ms，其中业务开始到清理回读结束 829 ms |
| 文档 | 两端从同一根对象读取的全文一致，A 提交后入口版本从 781 变为 787。版本号由服务返回，不能假设每次仅加一 |
| 冲突 | B 旧版本被拒，2 份成功回执可还原，失败回执不存在。同步协调器保留 B 的草稿并报告 1 处冲突 |
| 预算 | `attemptedWrites=27`，其中 12 次对象注册、12 次对象绑定和 3 次批量提交尝试，含 1 次预期冲突。`attemptedCleanups=1` 是一次清理流程。预留模型调用为 0，AICC 同窗口未见该应用的调用 |
| 清理 | 12 个对象绑定、2 个提交回执、1 个入口全部解除。入口写了两次，占用一个键。NFS 日志中去重后的绑定与解绑键集合一致。回读为 0 个键，入口不存在 |
| 退出 | `checks=2`、`completed=1`、`remaining=0`、`reason=exhausted`、`loggedOut=true`。两个回执权限均为 0600，旧控制入口查询失败 |

## 发现与建议

- **旧版本失败仍可能留下对象。** Binder 先注册并绑定对象，再原子更新入口和回执。失败方此次也写了 4 个对象绑定。只删入口和成功回执会漏掉所有 12 个对象绑定。测试清单须覆盖提交前的写入，以及响应丢失的请求。
- **持久文档桶拒绝过期时间。** 独立 NFS 实例对 `expires_at` 返回 `policy_violation`。工具显式解绑并回读。建议平台支持按任务回收临时绑定，并提供可核查的回收结果。当前仅确认引用已解除，共享命名对象的物理回收时间未知。`if_match` 比较内容 ETag，同内容重绑时不能据此证明版本未变。
- **应用权限需按环境验证。** 独立服务自带测试配置下，模拟应用身份访问桶或注册对象会被拒绝，注册返回 HTTP 403。隔离流程沿用 Binder 原生探针的合成测试身份，真实 OOD 使用普通 Binder 会话成功。不能从独立实例的默认权限推断线上需要提权。
- **授权边界由本机代码执行。** 当前普通应用会话具备原有应用权限，前缀和操作限制由受信任的适配器执行。若平台可签发限定桶、前缀、动作和时限的授权，测试进程可进一步缩小权限范围。

独立 NFS 故障实验中，分别在首次提交成功后丢弃响应、丢弃响应并触发停止。两次 `completed` 均为 0，均找回并解绑 6 个键，回读为空。另用错误的 ETag 删除测试绑定，服务拒绝并保留原键。真实 OOD 没有注入故障。尚未覆盖双设备浏览器、IndexedDB 持久化、附件、进程崩溃后的恢复或平台物理回收。

# 限时授权与分批测试

[工具清单](../README.md) · [开发 SKILL](../../skills/buckyos-test-grant/SKILL.md) · [五子棋原始实验](../../apps/gomoku/tools.md#限时自动化怎么用) · [Binder 读写与冲突](binder.md) · [AI 用量核对](../ai-usage/README.md)

用户在本机终端登录一次，批准固定应用和测试计划。后台进程只能查询、检查、触发一批或停止。批次串行执行，耗尽、到期、主动停止或任务失败时关闭入口，尝试注销本次登录。**开启授权不会自动执行批次。**

| 场景 | 入口 | 需要准备 |
|---|---|---|
| 学习操作、测试控制脚本 | `demo` | Linux、Node.js 24，无需 OOD 或依赖安装 |
| 验证应用的固定 JSON 读取 | `open --config` | 本机 OOD、分发版 WebSDK、应用实例与[读取配置](examples/read.json) |
| 运行自己的测试流程 | 在应用中调用 `cli(factory)` | 受信任的应用代码，固定资源、请求上限和清理方法。见[五子棋示例](examples/gomoku.mjs) |
| 核对 Binder 存储和冲突 | [Binder 文档实验](binder.md) | 本机 OOD、可信 Binder 源码、部署包摘要与[合成配置模板](examples/binder.json) |
| 验证写入后的授权到期和中断 | [Binder 授权结束测试](binder.md#授权到期与中断实测) | 同上。专用脚本 `--run` 获得授权后自动执行 4 组，各用独立会话，约 1 分钟 |
| 验证原会话注销后再授权清理 | [Binder 恢复实测](binder-recovery.md#在真实-ood-验证重新授权) | 专用脚本 `--run` 创建一份新合成文档，依次登录 3 个普通会话。恢复已有批次请用下一行的命令 |
| 核查已有测试遗留资源 | [Binder 恢复指南](binder-recovery.md) | `list` 只读本机清单，`inspect` 和 `apply` 按一次运行 UUID 分别核对与清理 |

## 五分钟离线演示

两个终端使用同一 Linux 用户，在同一个 Cookbook 根目录执行。终端 A 持有内存中的模拟会话与文档。启动后保持运行。

```bash
node tools/test-grant/cli.mjs demo --minutes 5 --batches 2
```

终端 B 将 `ID` 换成终端 A 输出的 16 位十六进制 `id`。

```bash
TOOL=tools/test-grant/cli.mjs
ID=0123456789abcdef
node "$TOOL" status "$ID"
node "$TOOL" check "$ID"
node "$TOOL" run "$ID"
node "$TOOL" run "$ID"
```

预期两次 `run` 的 `remaining` 分别为 1 和 0。模拟任务给两份内存文档分类，每批预留 2 次请求，实际模型调用为 0。等待终端 A 退出，再核对 `.local/test-grant/<ID>.json`。应看到 `mode: "demo"`、`completed: 2`、`reason: "exhausted"`、`loggedOut: true`。旧编号再查就会失败。

省略 `--batches` 重开一次，使用新的编号。此时 `run` 返回 `read_only`。用 `node "$TOOL" stop "$ID"` 提前结束。控制端收到 `stopping: true` 后仍需等终端 A 写完回执。

## 在 OOD 上做只读检查

本机需有对应应用的安装用户、有效应用路由和 TLS 证书。工具从 `BUCKYOS_ROOT`（默认 `/opt/buckyos`）读取网关信息，默认加载 `libexec/buckyos-tool/dist/node.mjs`。可用 `BUCKYOS_TOOL_ROOT` 指定可信分发目录。校验实际网关中的 Zone、应用实例、所有者和部署信息后才提示登录。

复制[示例](examples/read.json)到不入库的私有目录，替换为实际值。示例中的接口由假想笔记应用提供。

```bash
mkdir -p .local
cp -n tools/test-grant/examples/read.json .local/read-grant.json
```

| 字段 | 含义 |
|---|---|
| `zone`、`owner`、`appDid` | 本机 Zone 主机名、安装用户和 BNS 应用 DID。工具按 `<AppId>@<owner>` 找到唯一应用入口 |
| `marker` | 可选的 `X-` 标记头名，值固定为 `1`。不要在配置中保存令牌、Cookie 或密码 |
| `task.check` | 每次检查和运行前的 GET 断言，适合核对目标版本或资源修订号 |
| `task.steps` | 可选，最多 32 项 GET 断言，按顺序执行。申请批次时至少提供一项 |
| `path`、`field`、`equals` | 应用内路径、JSON 顶层字段和期望的字符串、数字或布尔值。严格相等，包括 `false` 与 `0`。仅用于已核实无副作用的 GET |

填写完配置再在终端 A 执行。密码仅在本机隐藏提示下输入。

```bash
node tools/test-grant/cli.mjs open --config .local/read-grant.json --minutes 10
```

终端 B 沿用演示中的 `status`、`check`、`status`、`stop`，每次换成当前编号。`check` 成功后检查 `expires` 不变。若需要分批测试已确认的读取流程，重新开启时加 `--batches 3`，每次 `run` 执行一遍 `check` 与全部 `steps`。`--minutes` 可设 1 到 1440，默认 30。`--batches` 可设 1 到 9999，省略时只允许检查。

控制端可以由开发助手或本地脚本调用。下面的例子每批结束后等待 60 秒，只适用于已批准三批的窗口。授权到期、执行失败或返回非零就停止。

```bash
for batch in 1 2 3; do
  node "$TOOL" run "$ID" || exit 1
  if [ "$batch" -lt 3 ]; then sleep 60; fi
done
```

## 为自己的应用写测试

配置文件只能描述数据。需要受控写入或跨步骤断言时，应用维护一个短脚本，显式导入 Cookbook 的 `cli`。不从配置文件或控制连接加载脚本。以下示例假设两个仓库相邻，脚本在应用的 `scripts/check-fixture.mjs`，配置的 `task` 为 `{"revision":3}`。接口和预期值要按自己的应用替换。

```js
import { cli } from "../../buckyos-app-cookbook/tools/test-grant/cli.mjs"

await cli(({ revision }) => {
  if (!Number.isSafeInteger(revision)) throw Error("revision")
  return {
    name: "fixture-review",
    async check({ get }) {
      const state = await get("/api/fixtures/current")
      if (state.revision !== revision) throw Error("fixture changed")
    },
    async run({ get }) {
      const summary = await get("/api/fixtures/summary")
      if (summary.revision !== revision || summary.count !== 2) throw Error("unexpected summary")
    },
  }
})
```

在应用目录运行 `node scripts/check-fixture.mjs open --config .local/test.json --batches 1`。同目录的控制端可以使用同一个脚本，或直接调用 Cookbook 的 `cli.mjs`。回执保存在两者共用的工作目录。

### 测试代码与通用工具的分工

`factory(task, plan, appDid)` 仅在 `open` 时执行，返回固定任务。业务代码先验证配置，明确允许读取和写入的资源。所有回调都应等待内部请求结束，对业务失败抛出错误。控制端只收到工具挑选的计数和状态，不接收回调的原始返回值。

| 由应用提供 | 约定 |
|---|---|
| `name` | 终端显示的固定任务名，不放身份或令牌 |
| `prepare({get, signal})` | 可选。在登录后、启动计时前固定版本、策略或资源，只读。失败时注销并退出 |
| `check({get, signal})` | 每次 `check` 和 `run` 先轮换会话，再调用此检查。失败会终止授权 |
| `run({get, post, cleanup, signal})` | 每批调用一次。默认使用应用内路径，`get(path, extraSignal)` 可附加更短的中断信号。长循环也需主动检查 `signal` |
| `writes`、`modelRequests` | 每批的 `post` 操作次数和模型请求上限，默认均为 0。调用 `post(path, body, cost)` 前按最坏情况预扣，含重试。不会触发推理的写入也需明确传 `0` |
| `cleanups` | 每批可用的 `cleanup` 操作次数，默认 0。用 `cleanup(path, body)` 释放本批已确认创建的资源。保留有限的退出清理时间，不续期、不做新推理。应用代码负责核对资源归属、版本和清理结果 |

默认传输只访问应用的本机 HTTPS 入口，校验证书，不跟随重定向。当前适用于 JSON 请求和响应，支持 200 和 201，响应最多 1 MiB，普通请求超时 30 秒。需要文件流、浏览器登录跳转或跨区邀请时应单独验证。

### 静态应用如何访问系统服务

[Binder 文档实验](binder.md)通过 `cli(factory, process.argv.slice(2), transport)` 在入口代码中选择[专用传输](examples/binder-bucket.mjs)。配置和控制端均无法指定模块或目标地址。`transport(sdk, site, task)` 在登录前固定桶、部署摘要和测试范围，返回的发送函数按调用接收 `(site, token, path, payload, signal, source)`。常规 `post` 的 `source` 由本地授权服务提供，含该次控制入口的 `dir` 和 `id`。传输可用它绑定本地清单，不能将这些字段发到远端。只有可信代码可以实现传输。短令牌限当前请求使用，不能保存、打印、返回或转发到其他服务。

Binder 将固定操作名映射为本机 NFS 服务调用，禁止重定向。`get` 只能读取，`post` 与 `cleanup` 按业务操作计数。一次批量提交可写入多个键，清理可包含列举、批量删除和回读。适配器需独立限制每个操作的对象、范围与数量，记录实际结果。参见[实测计数](binder.md#binder-ood-实测)。

## 用五子棋验证付费步骤的边界

[五子棋适配](examples/gomoku.mjs)在启动对战授权时，从**当前受信任的五子棋仓库根目录**导入 `scripts/play-ood.mjs` 的 `runPair`。无需改动原脚本。将[配置模板](examples/gomoku.json)复制到五子棋的 `.local/`，核对版本、目标和 `X-Gomoku`。`group` 可用已有策略组的完整 ID 或唯一的前 8 位。模板号是虚构的。只检查列表时可移除 `group` 并省略 `--batches`。

```bash
TOOL=../buckyos-app-cookbook/tools/test-grant/examples/gomoku.mjs
CFG=.local/gomoku-grant.json
node "$TOOL" open --config "$CFG" --minutes 10
```

授权时读取应用配置与策略组，选择唯一匹配项并固定完整 ID。策略组 ID 包含版本信息。启动后每次检查都要匹配，漂移时停止。先执行只读检查并关闭，再按授权决定是否进行真实对战。

**下面的示例允许新建测试局并消耗 AI 额度。** 当 `turns` 为 2 时，3 批 × 2 轮 ×（系统 AI 最多 1 次 + 松间棋手最多 2 次）共预留最多 18 次模型请求。每次 `run` 才会新建两局，实际调用量受胜负和战术接管影响。

```bash
node "$TOOL" open --config "$CFG" --minutes 120 --batches 3
```

适配器只允许操作本批新建的棋局，限制对手、轮数、策略组和战术开关。`runPair` 负责落子、读取分析、结束测试局与保存 `.local/ai-play-*/` 中的记录。实际用量用[离线分析工具](../ai-usage/README.md)和服务端回执核算。

## 读回执和处理异常

- `status` 不访问 OOD。`remaining` 是尚未领取的批次，`busy` 表示当前正在检查或执行。`maxModelRequests` 是剩余未领取批次的请求上限，不含正在执行的一批。已停止时为零。
- 操作在执行前扣减批次，`busy` 拒绝并发，不自动排队。`checks` 统计成功的独立检查和批前检查，`completed` 只统计完整成功的批次。`reservedModelRequests` 是本地预留次数，控制端返回本批数值，最终回执为合计。发送失败、提前结束和本地接管均可能使它与实际消耗不同。
- 结束原因包括 `exhausted`、`expired`、`stopped`、`interrupted` 和 `failed`。另查 `failure` 的阶段。`loggedOut: true` 表示注销接口确认成功，演示模式只关闭模拟会话。注销失败时返回非零。失败批、掉线和缺失回执要先核对原进程、应用状态和服务端记录，避免重复触发。
- 最终回执中的 `limits` 是批准的时长、批数和每批上限。`attemptedWrites` 和 `attemptedCleanups` 只统计已进入请求流程的尝试，业务是否生效要单独回读。
- 工具用当前账号独占的 `.local/test-grant/` 目录与 Unix 套接字。回执权限为 0600，只包含模式、预算、时间和执行状态。应用另存的业务日志需单独保护。强制杀进程、断电等情况可能留下套接字、未完成操作或未注销的会话。

## 信任范围和已验证内容

本机应用会话依赖 Verify Hub 登录、校验和续期。每次校验普通用户主体和目标应用。每次请求重查本机路由、部署代次、AppDoc 与包摘要。到期或停止时通知在途操作中断，最多再保留 10 秒发起已批准的清理。注销只使用这次登录返回的最新刷新令牌。已提交的推理可能继续，短令牌是否立即失效取决于平台。

**同一 Linux 用户的进程可以触发已开放的固定操作。** 编号用来区分授权，不能替代操作系统隔离。使用受信任的工作目录、SDK 和任务代码。任务代码在授权进程内运行，能使用 Node.js 自身的能力。本地限额依赖应用对副作用和最坏消耗的正确声明。平台仍按原有身份与策略计费，没有通过该工具取得独立 Token 或 Credit 配额。

2026-12-17 在 Node.js 24.22.0 验证了[控制与任务测试](../../tests/test-grant.test.mjs)、[会话测试](../../tests/test-grant-session.test.mjs)和跨进程演示。一次 1 分钟的演示在两批中执行一批，中途检查一次，进程用时 60.05 秒。剩余一批时按原截止时间自动退出，入口关闭，回执为 `expired`。分发版 WebSDK 0.7.223 在拦截网络的临时终端完成了登录、两次轮换、只读断言和注销。五子棋 0.11.0 的隔离副本使用原始 `runPair`、Deno 回环服务、模拟 Verify Hub 和模拟 AI，完成两局各一轮、3 次模拟推理与 2 次工具调用。后续在真实 OOD 上分别验证了五子棋对战和 [Binder 文档提交](binder.md#binder-ood-实测)。

## 五子棋 OOD 实测

2026-12-17，松间五子棋 0.11.0、Node.js 24.22.0、WebSDK 0.7.223。使用上文的五子棋适配入口。分开登录两次，分别验证主动停止和批次耗尽。

**只读窗口**开启 10 分钟，未指定批次。间隔 47.57 秒执行两次 `check`，两次都完成了同一会话的轮换，并读到固定版本与策略组。确认剩余批数和请求上限为零后尝试 `run`，返回 `read_only`。截止时间不变，数据库没有新增棋步或 AI 决策，AICC 未记录该应用的推理。`stop` 后回执为 `stopped`，注销成功。

**实战窗口**允许 120 分钟、3 批、每盘 2 轮，关闭本地战术接管。每批新开两盘，都从 H8 开局。两批之间只查 `status`，不用 `check`，避免提前轮换。下表的间隔按 Verify Hub 日志中同一次登录的相邻刷新请求计算。

| 批次 | 距上次轮换 | 整批耗时 | 模型请求 | 工具调用 | 总 Token |
|---|---|---|---|---|---|
| 1 | 首次 | 35.39 秒 | 6 | 2 | 5,282 |
| 2 | 965.48 秒 | 35.78 秒 | 6 | 2 | 5,386 |
| 3 | 977.40 秒 | 32.56 秒 | 6 | 2 | 5,080 |

两次间隔都超过该构建的[普通会话令牌有效期](https://github.com/buckyos/buckyos/blob/ae3307d7e56e65859e488031af06773d1ef24f19/src/kernel/buckyos-api/src/verify_hub_client.rs) 900 秒。每批刷新后通过身份、部署和策略组检查，绝对截止时间始终一致。授权进程约 33 分 26 秒后因批次耗尽关闭。最终回执为 `completed: 3`、`attemptedWrites: 18`、`attemptedCleanups: 6`、`reservedModelRequests: 18`、`reason: "exhausted"`、`loggedOut: true`。18 次业务写入包括 6 次建局和 12 次黑棋落子。另有 6 次收尾，逐局回读均为 `ended`。两个授权的套接字均已移除，旧编号无法再查状态，结束回执权限均为 0600。

两种棋手实际都使用 `gpt-5.6-luna:reasoning-low`。耗时按应用记录的每手完整决策统计，含 xLLM 工具循环。每种仅 6 手，适合核验调用路径与用量。

| 棋手 | 采纳手数 | 请求 | 工具调用 | 输入 / 输出 Token | 总 Token | 每手中位数 |
|---|---|---|---|---|---|---|
| 系统 AI | 6 | 6 | 0 | 3,072 / 1,942 | 5,014 | 7.82 秒 |
| 松间棋手 | 6 | 12 | 6 次 `compare_moves` | 9,522 / 1,212 | 10,734 | 8.55 秒 |

复核时按测试局逐一比对应用导出与 SQLite 落子、决策和终局。旧局可能同时到期，库中总行数的差值无法确定新增局数。再把[用量分析](../ai-usage/README.md)的逐次请求与同一应用、同一批次时间段的 AICC 输入输出比对。本轮 18 个独立 `task_id` 对应 12 个 `trace_id`，每次 xLLM 决策的两次请求共用一个追踪编号。18 次全部成功，回执合计 15,748 Token，无本地接管、兜底或迟到。按应用和时间关联时，如果还有并发调用，要额外核对任务标识或标明归属不确定。

五子棋这轮未验证尚余批次时自然到期、中断清理及注销后短令牌是否立即失效。另见 [Binder 在真实 OOD 上的到期、中断和清理实测](binder.md#授权到期与中断实测)。

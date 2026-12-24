# bucket-sync · BuckyOS 用户桶同步

[返回 Cookbook](../../README.md) · [存储与同步设计](../../recipes/zone-data-sync.md) · [月亮面包房](../../apps/moon-bakery/README.md) · [开发 SKILL](../../skills/buckyos-bucket-sync/SKILL.md) · [Binder 验证工具](binder.md)

用于同一 Zone 同一用户的多设备同步。每个实例固定一个应用、一个用户桶和一组已知的 key。一个桶共用一条 KEvent 订阅。**事件只提示去哪里补读，实际内容和版本取自桶响应。**

| 数据 | 推荐方式 | 由应用决定 |
|---|---|---|
| 小型成绩、偏好、单份 JSON 草稿 | 配置 `validate` 和 `merge`。工具保留基准与本机修改，负责读写和检查回执 | 格式、合并、删除标记、迁移、何时允许覆盖屏幕上的编辑 |
| 已有对象图、附件索引或原子批次提交 | 用 `observeOnly: true` 跟踪固定入口的版本，只读 | 应用自行重新加载、校验依赖、保存草稿和提交事务 |
| 主线战局、同图多存档 | 可只观察固定入口。应用在同一对象内条件提交写权和阵地 | 存档 ID、交接、旧端停写、断网副本与结算。工具不会自动获得跨设备写权 |
| 共享库存、排行榜、多人动作、支付 | 交给可信服务裁决 | 授权、事务、幂等和审计 |

## 先在本机跑一次

在 Cookbook 根目录，用 Node.js 24 执行。无需安装依赖、登录或连接 OOD。

```bash
npm run bucket-sync
node --test tests/bucket-sync*.test.mjs
```

[演示](examples/demo.mjs)中，两台设备各自保存一关。并发首写发生一次条件冲突，重新合并后，第三台空设备读回 `grove=2` 和 `harbor=3`。模拟远端删除，确认没有自动回填，再模拟用户确认恢复，另一端读回 v3。演示的[内存桶和设备](examples/memory.mjs)只供离线测试。

[游戏战局演练](../../tests/bucket-sync-game.test.mjs)复用同一内存桶和工具内部的读取与条件写入函数。运行 `node --test tests/bucket-sync-game.test.mjs`，对照[交接流程](../../recipes/game-saves.md#让写权和进度一起生效)检查失权、回执丢失与另存分支。这份演练用于解释应用逻辑，不提供生产环境的锁服务。

## 接到网页应用

1. 按[用户桶声明](../../skills/buckyos-zone-storage/references/buckets.md#在-appdoc-声明)配置 `saves` 为 `app_data`，设置总配额并核对安装规格。使用本应用完整 App ID。确认当前应用源下提供 `/sso_refresh`、桶接口和事件服务。
2. 复制本目录的 [index.mjs](index.mjs)、[record.mjs](record.mjs)、[events.mjs](events.mjs)、[websdk.mjs](websdk.mjs)，保持相对位置。准备现有 WebSDK 浏览器入口。若试用下例，也复制 [examples/stars.mjs](examples/stars.mjs)。离线资源清单应包含这些模块及 SDK 分块。认证、桶和事件响应都要绕开 Service Worker 缓存。
3. 在现代浏览器的安全上下文运行。JSON 模式默认使用 `localStorage` 和 Web Locks。需要原生 Fetch、ReadableStream、`AbortSignal.any`、`AbortSignal.timeout`、`Promise.withResolvers`。以下示例中的应用名和 SDK 路径按项目替换。

```js
import * as sdk from "./sdk/browser.mjs"
import { createBucketSync } from "./bucket-sync/index.mjs"
import { stars } from "./bucket-sync/examples/stars.mjs"

const sync = createBucketSync({
  sdk,
  appId: "puzzle.example.bns.did",
  bucketName: "saves",
  records: [stars],
  onChange(summary) {
    console.log(summary.status, summary.records[0]?.status)
  },
})
await sync.start()

async function finishGrove(earned) {
  const view = sync.view(stars.key)
  if (!view?.save) return
  const prior = view.value ?? { schema: 1, grove: 0, harbor: 0 }
  await view.save({ ...prior, grove: Math.max(earned, prior.grove) })
  return sync.refresh()
}
```

`start()` 每个实例调用一次。身份尚未确认时 `view(key)` 可能为空。退出登录或换号时立即 `sync.stop()`，清空页面上一个人的内容，登录后重新创建实例。停止会取消请求、订阅、退避和监听，已到达服务端的写入仍有可能完成。

### 读写和合并

- `view(key)` 返回当时的副本。用开始编辑时的视图调用 `await view.save(完整文档)`。它先保存本机草稿，默认约 250 ms 后自动同步。旧视图无法覆盖已变化的本机记录。捕获 `changed`、`local` 等拒绝，保留用户刚才输入的内容，重新读视图再决定怎样合并。保存承诺只在本机持久化成功后成立。
- `await sync.refresh()` 立即排队核对全部记录，可提交待同步修改。`autoSave: false` 时，后台和启动只补读，显式 `refresh()` 和确认恢复仍可写入。需要绝对只读时用观察模式。同步结果看返回的 `records` 和最新视图，Promise 完成不能单独证明写入成功。
- 每个 JSON 记录配置一个唯一 `key`，由字母、数字、下划线、点、连字符组成的路径段用 `/` 连接，段首不能为点。默认 `maxBytes` 为 65536，按实际 UTF-8 字节数检查读写。文档为普通 JSON 对象，`null` 保留给缺失基准和合并冲突。业务格式由应用维护，工具不会给桶中的文档加包装。
- `validate(doc, { scope, key })` 同步返回 `true` 才接受。核对格式版本、字段、上限和业务归属。`merge({ base, local, remote }, { scope, key })` 同步返回完整对象，或返回 `null` 暂停为 `conflict`。两个函数都应无副作用。首次并发时基准 `base` 可以为空。空设备只拉取，当前草稿已等于远端时直接确认。一个键冲突，其他键继续。
- 成绩可逐关取最高。可编辑条目需要三方比较和删除标记。下面适用于只含标题和正文且已通过严格校验的单篇文档。双方均有修改时应由应用保留两个版本或显示选择界面。

```js
function mergeNote({ base, local, remote }) {
  const same = (a, b) => a && a.title === b.title && a.text === b.text
  if (same(base, remote)) return local
  if (same(base, local)) return remote
  return null
}
```

本机记录按 Zone、App ID、用户、DID、桶名和 key 分区，格式 1 同时保存基准、版本、草稿和已见版本下限。用 Web Locks 串行比较和写入同一条本机记录，网络请求期间允许继续编辑。换号隔离不提供本地加密。大数据、共享电脑的离线解锁和 IndexedDB 事务需要应用自己的设计。

### 只观察版本

```js
const observer = createBucketSync({
  sdk,
  appId: "notes.example.bns.did",
  bucketName: "pages",
  records: [{ key: "books/root", observeOnly: true }],
  onChange({ records }) {
    if (records[0]?.status === "observed") console.log(records[0].version)
  },
})
await observer.start()
```

默认网页适配器用 HTTP HEAD 核对 `x-bucky-version`。它没有 `save` 或 `restore`，不读写本机私档。最后一次成功观察的版本只在本次实例内保留。遇到 `missing` 或 `rollback` 时该值是旧版本。应用应将 `observed` 与自己已应用的基准比较，再调用原有加载流程。已有可调用的桶管理 RPC 时，也可指定 `probe: "rpc"` 读取绑定版本。

复测 [Binder 用户桶观察](../../apps/binder/README.md#binder-用户桶观察实测)时，选择随机测试前缀下的合成笔记入口，只配置观察记录。让另一个会话按 Binder 原流程提交，核对通知次数、入口读取版本、完整根对象和依赖是否匹配。再测断线补读、并发编辑、删除与旧草稿。保留原来的同桶批次与冲突回执。观察到新版本只证明入口变了，不能证明整篇文档已经更新。

### 选择版本探测方式

`observeOnly: true` 默认开启探测。普通 JSON 默认或指定 `probe: false` 都直接完整读取。旧的观察记录若指定了 `probe: false`，继续使用 Range。JSON 设置 `probe: true` 后只在本机已有干净基准时探测。新设备、待提交草稿、冲突重算和显式恢复均按完整读取规则处理。

| 单条记录的 `probe` | 用途 |
|---|---|
| `true` 或观察记录省略 | 优先同源 HTTP HEAD。适配器未提供 `headObject`，或者服务明确返回 405、501 时，改用 Range |
| `"head"` | 要求 HTTP HEAD。服务不支持时报告 `unsupported` |
| `"range"` | 显式发送 `Range: bytes=0-0`。适合对照旧行为，部分对象会返回完整正文 |
| `"rpc"` | 调用 SDK `client.head(bucketId, key)`。核对 `binding` 的桶、键、当前绑定标记、删除标记及版本。需有 RPC 能力和权限 |

HTTP HEAD 404 没有可读错误正文，即使选了 `"head"` 也要再用一次带 Range 的 GET 确认。普通 404、身份拒绝、网络错误、缺少有效版本头都不能当作记录缺失。遇到 401 或 403 停止实例。遇到连接故障或格式错误时保留原件。

JSON 版本相同可复用基准。HEAD、RPC 或 206 探测到更新时，需要重新完整 GET。完整读取期间远端又更新就采用更高版本，低于探测值时暂停并报告 `rollback`。若 Range 请求直接得到 200，按完整响应校验，避免额外 GET。

JSON 记录分开保存已校验正文的版本和已见版本下限。比如本机是 v5，探测到 v7，完整读取只返回 v6：复核身份后只把下限提高到 v7，保留 v5 和最新草稿。重启后仍拒绝 v6，直到读到 v7 或更高版本并通过校验。有效版本头对应的正文损坏、超限或格式过新时也会保留下限。即使本机只有首写草稿，随后远端缺失也要明确确认恢复，不能自动重建。此保护依赖本机记录成功保存，不适用于只观察模式。

在同级 Binder 仓库中，可用 [Binder 验证工具](binder.md)检查包与网关是否匹配。实测时选择一种探测方式，通过两个普通应用会话验证事件、断流和版本冲突。

## 如何处理异常

| 状态 | 行为与应用动作 |
|---|---|
| `guest`、`denied`、`identity`、`account-changed` | 终止实例并撤下旧视图。重新确认本区账号后新建实例 |
| `offline` | 会话或读取不可用。已确认身份的实例保留原分区。冷启动无法确认身份时不显示历史私档 |
| `empty`、`dirty`、`synced` | 当前为空、本机待提交、与本轮桶结果一致。检查版本和草稿标志 |
| `changed`、`conflict`、`busy` | 本机或恢复条件改变、应用无法合并、连续四轮条件冲突。保留编辑，重新检查或让用户选择 |
| `unconfirmed` | PUT 响应丢失或回执不匹配。下轮先读回。首次创建结果未知又读到缺失时要求显式确认 |
| `unsupported` | 缺少指定的探测能力。核对会话适配器或服务实现，选择实际支持的方式 |
| `invalid`、`size`、`local`、`locks` | 格式或响应异常、超限、本机存储错误、缺少跨标签页锁。保留原件，修正后重试 |
| `missing`、`rollback` | 记录消失或版本降低。停止自动写回。回退需要核查环境和备份，不提供强制覆盖 |

仅 SDK 明确返回 `no_such_key` 才按缺失处理。首写用 `if_none_match: "*"`，更新用同次完整 GET 的 `if_version`。遇到 412 重新读、重新合并。只有桶、键、对象 ID 和递增版本有效的回执才能确认写入。可选 `probe: true` 只在有干净基准时先探测版本，变化后仍完整读取。

当曾经存在的记录消失时，先向用户展示本机内容摘要、目标账号和影响，再用展示时捕获的那个视图请求恢复。

```js
const missing = sync.view(stars.key)
if (missing?.restore && window.confirm("远端记录已消失，确认用这份本机进度重新创建吗？")) {
  const result = await missing.restore()
  console.log(result.records[0]?.status)
}
```

恢复会重查身份、本机快照和远端缺失状态，只允许条件创建。远端已出现或抢先写入时终止本次操作。历史旧档须先由用户认领，使用 `view.save(doc, { imported: true })` 避免在缺失时静默新建。清空全部本机存储后，空设备无法单靠缺失判断是否发生过删除。需要全局重置语义时，在业务协议里保留代次或删除标记。见 [BuckyOS #896](https://github.com/buckyos/buckyos/issues/896)。

## 身份、事件与诊断

默认适配器每轮开始和提交前用同源 `POST /sso_refresh` 确认非受限本区账号。在采用新读到的版本或依据回执确认写入前会复核身份，因此一次同步可能有多次会话请求。令牌由当前 SDK 客户端在内存中使用，桶和事件请求不附带 Cookie，禁止重定向和缓存。适配其他部署时可传入可信的 `connect({ appId, bucketName, signal })`，返回 `{ identity, bucketId, client, headObject?, openEvents? }`。身份与客户端必须来自同一会话，JSON 同步客户端实现 `fetchObject` 和 `putBytes`。可选的 `headObject(bucketId, key)` 发送同会话的 HEAD 并返回原始 Response。`"rpc"` 需要 `client.head`，返回 SDK 的 `{ binding, availability }`。可对照 [WebSDK 适配器](websdk.mjs)和[离线替身](examples/memory.mjs)。

- 只订阅当前用户桶的精确主题。核对事件主题、桶 ID、对象类型、事件种类和已登记的 key。事件触发的检查只读，事件正文不会写入存档。已确认的同版本创建通知可忽略，删除和过期仍需检查。相关权限问题见 [BuckyOS #897](https://github.com/buckyos/buckyos/issues/897)。
- 聚合窗口 150 ms，连续检查至少间隔 1.2 秒，检查中到达的键合并到下一轮。启动等 ACK 最多 250 ms，迟到再补读，6 秒未建立就关闭。断流从 3 秒起指数退避，最高 60 秒。前台每 60 秒核对，联网、标签页修改和回前台也会触发。事件服务不可用时仍可手动同步。
- 全局 `ready` 表示本轮没有需要处理的记录异常，仍可能有 `dirty` 草稿。`attention` 表示至少一条记录需要检查。
- `sync.diagnostics()` 和 `onChange` 摘要只含状态、次数、末轮原因与耗时、按声明顺序排列的记录状态和版本。用 `events.hints` 对照 `events.checks`，用 `reads`、`attempts`、`writes`、`conflicts` 区分读取、写入尝试、有效回执和条件冲突。`reads` 计入实际发出的探测、确认和完整读取请求。`httpHeads`、`rpcHeads`、`ranges` 和 `fallbacks` 分别计数 HTTP HEAD、SDK 绑定查询、Range 请求和 HEAD 后追加的 Range 核对。只有另一端回读并验证内容才证明双端一致。不要导出视图、完整存储、会话或原始事件。

## 多窗口验收

`observeOnly` 约束当前记录的读写能力。应用还需要决定哪个窗口能修改本机草稿、谁负责监听，以及暂停后如何补读。工具内部按记录使用的短事务锁不能代替应用的编辑锁。

以 [Binder 多窗口漏读与接管](../../apps/binder/README.md#多窗口漏读与接管)为例，A 用独立的浏览器档案，B1、B2、B3 在另一档案中共享同一应用和账号。使用一份测试文档。

| 操作 | 观察结果 |
|---|---|
| B1 持有编辑锁并切到后台，A 另建一页，B2 打开后再刷新 | B2 有独立的前台补读路径。核对入口版本和实际页数。断言只读端没有提交、重放回执或覆盖共享草稿 |
| 暂停 B2 的文档响应，B1 保存草稿，再放行响应 | 优先保留新草稿。已有冲突和未确认提交同样不得被覆盖。换号或角色变化后丢弃过期回复 |
| 保留 B2、B3，关闭 B1 | 一次仅有一个窗口获得编辑权。取得锁后重读本机记录，恢复相应订阅。只关闭窗口不能多提交一笔。继续编辑后由 A 独立回读 |
| 暂停远端响应，模拟离线和重连，另测入口消失与回退 | 明示等待校验、离线或错误。既有内容可查，不能自动重建已删除的入口 |

Binder 0.2.2 的编辑窗口独占 KEvent 订阅。可见的只读窗口在启动、前台恢复、联网和每 15 秒用原生仓库核对 `heads/library`，只为变化的根加载并校验对象图。先在内存预览，取得编辑锁后再决定能否写入共享库。每个前台只读窗口都有检查成本。其他应用可按活跃窗口数和延时预算安排频率，也可用只观察模式触发补读。只有本机广播时，旧版或休眠的编辑窗口可能长期没有消息。

## 浏览器复测

有 Playwright 和本地 WebSDK 分发目录时，可以传入已启动的 Chromium。目录需含 `browser.mjs` 及其所有模块。脚本用两个隔离浏览器上下文，拦截全部页面请求，认证、对象桶和 KEvent 流均为合成数据。

```js
import { chromium } from "playwright"
import { probeBucketSync } from "../buckyos-app-cookbook/tools/bucket-sync/examples/probe.mjs"

const browser = await chromium.launch()
try {
  console.log(await probeBucketSync(browser, "/path/to/sdk/dist"))
} finally {
  await browser.close()
}
```

本轮用 Chromium 159 与 WebSDK 0.7.233 验证了 3 条提示合并成 1 次检查，首写、更新、删除后确认恢复的写条件依次为 `*`、版本 1、`*`，另一端读回 v3。只观察模式分别用默认 HEAD、显式 Range 和 RPC 各发一次请求，均读到 v3，本机存储和桶写入次数不变。[Binder 0.2.0 实机对照](binder.md#实机对照)中，三种方式都用普通会话读到了正确的入口版本。HEAD 在入口缺失时增加一次确认请求，RPC 需检查 HTTP 200 内的业务结果。三种方式的[隔离 NFS 对照](binder.md#本轮证据)中，对象桶对范围请求返回了完整正文。通用 JSON 写入模式仍待实机验证。

# Binder 笔记

[返回 Cookbook](../../README.md) · [源代码快照](https://github.com/lurenpluto/binder/tree/0095e196a35faf02a21484495a743aa9ecbc4c9d) · [应用清单](https://github.com/lurenpluto/binder/blob/0095e196a35faf02a21484495a743aa9ecbc4c9d/dapp_meta/app.json)

Binder 0.1.14 是一个静态网页应用，SDK 为 0.7.223。这里跟踪一次用户编辑，观察怎样保留本机草稿、提交到用户桶，并在网络响应丢失时避免重复提交。普通 Binder 会话已在真实 OOD 上完成[读写、冲突和清理](../../tools/test-grant/binder.md#binder-ood-实测)。本地草稿使用内存记录，跨设备浏览器行为待验证。

## 多窗口漏读与接管

### 0.2.1 双机现场

同一账号的两台 PC 都显示“已同步”，一台看到 5 页，另一台重开后只有 4 页。接收端的另一个浏览器窗口一直开着旧版 Binder，停在不同的笔记上。关闭旧窗口，再刷新接收页后，第 5 页出现。

- OOD 文档入口有两次成功提交，版本从 961 变为 967，再变为 973。接收页重开时只见登录和静态资源请求，观察区间内没有文档读取和 KEvent 订阅。关闭旧窗口并刷新后恢复了两类请求。用户确认页面出现，日志只核对版本与计数。
- 编辑锁按同一浏览器存储分区内的 Zone、账号和应用隔离。它保护整库，不同页仍互斥。旧编辑窗口隐藏后可能暂停订阅，新窗口只听本机广播。刷新通常仍拿不到锁。序号相等只能证明本机没有待提交的编辑。
- 排查时先查编辑权与入口读取，再查事件流。核对另一台机器是否真的读回了新内容。保留本机缓存和草稿，不能靠清除站点数据解决编辑权问题。

### 0.2.2 隔离验证

使用 WebSDK 0.7.233、Chromium、生产构建和模拟的登录、用户桶及事件流。分别加载 0.2.0 和 0.2.1 的旧静态包占锁，模拟其页面隐藏。另一个浏览器上下文提交合成页面，0.2.2 只读页在旧窗口仍为 1 页时显示 2 页。只读期间没有第二条订阅。关闭旧窗口后，0.2.2 原地恢复编辑并打开 1 条订阅，提交总数保持 2 次，分别为初始化与新增页面。未在真实 OOD 验收 0.2.2。

在带 0.2.2 源码的 Binder 根目录运行 `npm run build` 和 `npm run test:e2e -- tests/browser/bucket-sync.spec.ts`。需要项目开发依赖和本机 Chromium。自动化用同版隐藏窗口模拟持锁，不依赖旧包，不登录 OOD。要复测旧版占锁，保留已保存的旧窗口，在同一存储分区打开新版，按[多窗口验收步骤](../../tools/bucket-sync/README.md#多窗口验收)核对。

实现入口为 `src/app/controller.ts` 的 `checkReader`、`queueEditor` 和 `src/sync/coordinator.ts` 的 `readCheckedHead`。浏览器窗口交接由 Binder 负责。此页顶部的代码快照对应历史版本。

## Binder 用户桶观察实测

2026-12-20，在真实 OOD 上使用 Binder 0.2.0、WebSDK 0.7.233。部署代次 17，网关登记的 PIKG 摘要与本地包一致。在 Node.js 中调用 Binder 的 `NativeRepository` 与 `SyncCoordinator`，用两个普通应用会话分别执行写入和读取。KEvent 使用 SDK 浏览器传输模式。测试只在随机前缀下创建一份合成笔记，未替换已部署的 Binder 页面。

[用户桶同步工具](../../tools/bucket-sync/README.md#只观察版本)只观察本批前缀中的 `heads/library`。接收会话另用 Binder 的加载器核对对象图、全文和回执。下表为同一台 OOD 上的 Range 基线结果，计时包含操作、通知、合并等待和版本回读，不能外推为跨设备网络耗时。

| 实验步骤 | 实测 |
|---|---|
| 先订阅精确桶主题，再检查临时入口 | 118 ms，确认入口起初不存在 |
| 首次提交 6 项同桶批次 | 196 ms 后由事件触发读到 v925，无重连 |
| 主动断开订阅，在断流期间再次提交 | 约 3.09 秒后重连补读到 v931，包含 3 秒退避。期间没有收到该次写入的提示 |
| 从旧版本提交另一份编辑 | 拒绝过期提交。两份成功回执可还原，失败回执不存在。协调器保留本机草稿并报告 1 处冲突 |
| 按测试标记、版本和对象 ID 核对后解绑 | 232 ms 后由删除事件确认入口缺失。观察器进入 `missing`，未尝试重建 |

观察器共接收 2 条匹配提示，执行 4 次入口 GET，依次为 404、200、200、404，写入 0 次。服务端记录 12 次成功绑定，入口更新复用同一个键，共 11 个不同的键，全部解除绑定。测试前缀回读为空，清理清单为 `clean`，两份应用会话均已注销。底层对象的物理回收另计。

实机用 `Range: bytes=0-0` 探测两个已存在的版本时均收到 200，未采集完整正文长度。[隔离 NFS 对照](../../tools/bucket-sync/binder.md#本轮证据)中，两次范围请求分别返回全部 244 和 529 字节，HEAD 正文均为 0 字节。

随后用[可复用工具在同一台 OOD 对照 HEAD 和 RPC](../../tools/bucket-sync/binder.md#实机对照)，两个普通会话都能完成各自的操作。两种方式探测已存在的入口均耗时 3 ms。入口缺失时 HEAD 另需一次 GET 确认，RPC 可直接从 SDK 错误区分。三批的版本、冲突、解绑和注销结果都已核对。

上述实机结果覆盖入口观察、Binder 原有提交与冲突处理。两个独立浏览器中的真实 UI 自动刷新、多 OOD 复制和快照目录的实时更新仍待验证。

## 从编辑到远端回执

| 步骤 | 参考实现 | 迁移时应验证的情况 |
|---|---|---|
| 确定数据归属 | [运行入口](https://github.com/lurenpluto/binder/blob/0095e196a35faf02a21484495a743aa9ecbc4c9d/src/app/runtime.ts)用 Zone、用户、应用 ID 划分本机空间，在远端调用前复核登录身份 | 用户切换或 Zone 改变后保留原草稿，禁止把它提交给新用户。本机开发模式不能证明远端写入成功 |
| 保留本机修改 | [本地存储](https://github.com/lurenpluto/binder/blob/0095e196a35faf02a21484495a743aa9ecbc4c9d/src/storage/local.ts)与[同步协调器](https://github.com/lurenpluto/binder/blob/0095e196a35faf02a21484495a743aa9ecbc4c9d/src/sync/coordinator.ts)追踪本地记录和提交进度 | 断网后恢复草稿。保存失败时保持失败提示，旧请求的回执不能清掉后续输入 |
| 组织对象 | [对象图](https://github.com/lurenpluto/binder/blob/0095e196a35faf02a21484495a743aa9ecbc4c9d/src/storage/graph.ts)编码页面和目录，[原生仓库](https://github.com/lurenpluto/binder/blob/0095e196a35faf02a21484495a743aa9ecbc4c9d/src/storage/native.ts)访问文档与资源桶 | 移动页面可复用内容对象。图片只在历史中引用时仍应可恢复，篡改内容必须被识别 |
| 解决并发与丢包 | [合并逻辑](https://github.com/lurenpluto/binder/blob/0095e196a35faf02a21484495a743aa9ecbc4c9d/src/domain/merge.ts)和[同步测试](https://github.com/lurenpluto/binder/blob/0095e196a35faf02a21484495a743aa9ecbc4c9d/tests/sync.test.ts)覆盖条件写入和回执恢复 | 不同字段的并发编辑可合并，同一字段冲突要保留选择。已成功但丢失响应时找回原回执，不重复提交 |

五子棋用服务端版本保护同一棋局，Binder 用根对象的绑定版本保护用户文档。两者都要拒绝过期写入。Binder 还要保留离线期间的编辑，不能直接用远端最新快照覆盖本机草稿。对照[松间五子棋](../gomoku/README.md)。

## 最小复现

在 **Binder 仓库根目录** 使用 Node.js 24 运行下面的命令。只需本地测试数据，不登录、不部署。

```bash
node --experimental-strip-types --test tests/sync.test.ts tests/recovery.test.ts tests/graph.test.ts tests/deploy-ood.test.mjs
```

在上述版本上共 39 项通过。建议先读“丢失回执不重复提交”和“请求期间的新编辑不会被旧回执覆盖”两个用例，再读[备份恢复测试](https://github.com/lurenpluto/binder/blob/0095e196a35faf02a21484495a743aa9ecbc4c9d/tests/recovery.test.ts)。需要验证真实服务时，区分使用临时原生服务的实验和已登录用户的 Zone，见[原项目说明](https://github.com/lurenpluto/binder/blob/0095e196a35faf02a21484495a743aa9ecbc4c9d/README.md)。

## 用受限授权验证一次真实冲突

2026-12-18，0.1.15 的[同桶提交对照](../../tools/test-grant/binder.md#单页样例的两种提交方式)已在隔离 NFS 和真实 OOD 普通应用会话验证。单页冲突样例的业务写入尝试从 27 次降至 15 次，失败方新增文档绑定从 4 个降至 0。上面的源码快照和下面的中断、重新授权实验对应 0.1.14。

[复测步骤与回执](../../tools/test-grant/binder.md)使用两个原生仓库实例，在同一个随机前缀里编辑同一页。旧版本应触发冲突，协调器保留本地草稿，失败提交没有回执。清理时对照实际绑定和预写清单，核对入口、回执与对象三类键，再检查授权终端的注销结果。实测仅用合成笔记，不修改应用脚本。

[授权到期与中断](../../tools/test-grant/binder.md#授权到期与中断实测)记录了任务尚在执行时的停止、自然到期、响应丢失和 `SIGTERM`。四组均完成解绑和注销。进程直接退出后，可用新版工具写入的本地清单[核对并恢复清理](../../tools/test-grant/binder-recovery.md)。旧版空回执缺少归属证据，无法追溯恢复。

[重新授权实测](../../tools/test-grant/binder-recovery.md#在真实-ood-验证重新授权)在真实 OOD 模拟首次清理失败。原会话注销后，新的只读核对会话确认 6 个绑定，再由独立会话重查并解除。重复执行仅读取本机摘要。

## 离线更新与另一台设备读取

2026-12-19，Binder 0.1.16，WebSDK 0.7.233。用户升级 OOD 后，在另一台电脑打开应用，稍等后看到了预期笔记。这里按层记录可复核的证据，全程不读取用户正文。

| 核对位置 | 观察结果 | 能支持的判断 |
|---|---|---|
| 安装与网关 | 第 16 代部署的包摘要和 AppDoc 与本地构建相符。15 个安装文件逐字节匹配 | 对应版本的静态应用已部署 |
| 浏览器请求与独立复核 | 网关记录有新版入口脚本、Worker 和 12 个预缓存路径。随后独立请求 `sw.js` 与这 12 项，13 项均返回 HTTP 200 且字节摘要匹配 | 静态资源可取。无法从网关确认浏览器是否已完成接管 |
| 业务读取 | 安装后约 6 分钟内，记录到 51 个不同文档对象的 GET，首末请求相隔 40.686 秒，相邻请求间隔中位数 788 毫秒，之后还出现图片读取 | 与用户观察到的延迟相符。网关缺少逐条响应结果，无法确认每个对象的内容或将全部请求归为同一台设备 |

窗口内未发现明确关联 Binder 的错误或新增业务写入。这里的间隔是请求到达时间差，不能用来代替单个请求耗时、页面可用时间或数据完整性校验。没有覆盖新版浏览器 `ndm.putObject` 的真实写入、双端并发修改或冲突恢复。

复查时先将包、AppDoc 和安装目录与构建结果比对。独立核对静态资源时将探测时间与用户访问分开。再按应用主机和时段筛选网关请求，只保留类别、去重计数和时间差。Binder 的 `src/storage/native.ts` 读取入口后由 `src/storage/graph.ts` 逐个等待多个子对象。后续可先对合成库记录入口、对象读取、解码和首屏耗时，再比较有限并发的效果。

Binder 的构建、Worker 和更新栏分别在 `scripts/offline.mjs`、`scripts/service-worker.js`、`src/app/update.ts`。本节记录该应用自己的实现。[通用离线更新工具](../../tools/offline-update/README.md)已单独完成合成站点的浏览器验证。平台协调更新见 [BuckyOS #882](https://github.com/buckyos/buckyos/issues/882)，HTTP 缓存见 [#780](https://github.com/buckyos/buckyos/issues/780)。

## 交付时容易混淆的命令

[部署脚本](https://github.com/lurenpluto/binder/blob/0095e196a35faf02a21484495a743aa9ecbc4c9d/scripts/deploy-ood.mjs)绑定应用身份和环境。下列参数均属于 Binder 的 `node scripts/deploy-ood.mjs`，请先检查目标，按授权选择单项运行。

| 参数 | 影响 |
|---|---|
| `--publish --check` | 本地检查现有包，检查后直接退出 |
| `--published` | 登录并查询本版本货架记录 |
| 无参数或 `--build` | 安装或升级，后者还会先重建。特定版本冲突可修改本地版本 |
| `--publish` | 登录上架并回读，可能登记 App DID |
| `--copy-to-documents` 或 `--share` | 两者都将已上架的包保存到个人目录，后者还会创建或复用最长七天的下载链接 |

五子棋的发布命令把上架与分享连在一起。[通用交付工具](../../tools/pikg-delivery/README.md)把两步拆成独立命令。可从[静态应用配置](../../tools/pikg-delivery/examples/web.json)开始，另见[交付检查](../../skills/buckyos-app-integration/references/delivery.md)。

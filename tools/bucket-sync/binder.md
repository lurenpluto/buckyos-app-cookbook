# Binder 用户桶同步验证

[返回 bucket-sync](README.md) · [验证入口](examples/binder-ood.mjs) · [测试步骤](examples/binder-probe.mjs) · [双会话适配](examples/binder-session.mjs) · [历史实测](../../apps/binder/README.md#binder-用户桶观察实测)

用两个普通 Binder 应用会话模拟同一用户的两台设备。写入端调用 Binder 原生对象仓库，接收端用 `bucket-sync` 只观察临时目录里的 `heads/library`，再由 Binder 读取完整文档并核对根对象和回执。没有浏览器 UI。该流程不会安装或更新 Binder。

## 先做本地检查

Linux、Node.js 24，使用可信的 Binder 工程和本机 BuckyOS CLI、SDK。以下命令都在 **Binder 仓库根目录** 执行，假设 Cookbook 位于同级目录。若放在其他路径，只替换 `TOOL`。

```bash
TOOL=../buckyos-app-cookbook/tools/bucket-sync/examples/binder-ood.mjs
node "$TOOL" --check
```

这一步不登录、不请求业务接口。工具读取 `dapp_meta/app.json`，用 CLI 离线核验 `dapp_dist/binder-<version>.pikg`，对照本机网关中的安装用户、实例、包摘要、AppDoc 和 `documents` 对象桶声明。不会写入固定用户名或部署代次。尚未激活、缺包或摘要不符时，先核对环境和构建产物。代码路径存在只说明可继续验证，仍需使用与安装包对应的可信源码。

以 Binder 0.2.0 的 `NativeRepository`、`SyncCoordinator` 和单页 6 项批次为基线。另一个应用复用时需要自己的业务提交、内容校验与清理适配。不能用此命令指向任意应用或自选用户文件。

## 获得授权后执行一次

这一步会在真实 OOD 写入一份合成笔记，需用户同意创建、更新、尝试一次过期提交和清理。在本机交互终端执行，隐藏输入一次密码。工具自行启动和结束两个普通应用会话。无需第二个终端发送 `run`，不需要管理员权限，不调用模型。

```bash
node "$TOOL" --run
```

默认验证 HTTP HEAD。如要对照历史方式，用 `--run --probe range`。若要验证 SDK `bucket.head`，用 `--run --probe rpc`。也可以显式指定 `--probe head`。**每次运行都会重新登录并创建独立测试数据。** 比较三种方式需要三次明确授权的运行。命令拒绝自选桶、业务键、外部端点或批次。

| 阶段 | 要验证的行为 |
|---|---|
| 订阅与初读 | 监听本用户文档桶的精确主题。只处理本批随机入口，确认初始为空。订阅就绪后才写入 |
| 创建 | 一个批次提交入口、回执和四个文档对象。接收端必须靠事件读到本次入口版本。核对两份完整文档与提交结果 |
| 断流与补读 | 主动关闭读者，确认处于断流状态时提交新版本。重新订阅后直接读到新入口，期间提示数不增加 |
| 并发冲突 | 旧基准提交被拒，两份成功回执可还原，失败回执不存在。同步协调器保留冲突草稿 |
| 清理与注销 | 核对归属、版本和对象后按条件解绑。删除提示触发补读并识别缺失。核对入口和前缀为空、观察器零写入、两个会话已注销 |

写入端复用 [test-grant](../test-grant/binder.md)，限 1 分钟、1 批、15 次业务写入尝试和 1 次清理。四个对象注册加一次同桶提交算 5 次，三个提交尝试共 15 次。观察端只允许本批入口探测、精确主题订阅和受限的文档读取。范围由本机工具限制。平台对普通应用会话授予的实际权限可能更宽。

## 怎样读结果

终端输出简短摘要，完整回执位于 Binder 的 `.local/test-grant/bucket-sync-<随机编号>.json`。回执只保存在本机。关联授权与业务记录时，用里面的 `grant` 对照 `<grant>.json`，用 `run` 对照 `binder-<run>.json` 和 `binder-recovery/<run>.json`。不要将原始回执、身份或凭据发布到公共仓库。

- 成功时 `verified=true`。终端摘要中的 `readerLoggedOut` 和 `writerLoggedOut` 都为真，本机回执中对应 `readerLoggedOut` 和 `grantResult.loggedOut`。`created.reason` 和 `removed.reason` 为 `event`，`reconnected.reason` 为 `reconnect`。用 `document` 对照入口版本、冲突、草稿与两份成功回执。版本允许跳号。
- `observer.attempts=0`，`observer.writes=0`。清理后 `attention` 与 `missing` 是检测到临时入口消失的预期结果。正常一批清除 11 个绑定，`remaining=0`、`headAbsent=true`。底层对象物理回收另计。
- `http` 按时间记录方法、状态和请求耗时。一次 HEAD 404 后的 Range GET 用于确认具体错误码。只有选定方式本身至少两次成功响应，且新建、重连和删除结果都符合预期，才会确认验证通过。RPC 的 HTTP 200 也可能承载业务错误。耗时包含同机处理开销，重连路径含约 3 秒退避，不能当作跨设备网络延迟。
- 中断或失败时先查看 `stage`、`document.step`、清理状态和注销结果，保留本机回执。进程被强制终止时可能只有授权记录或预写清单。按[恢复检查](../test-grant/binder-recovery.md)核对本批 UUID，再决定是否单独授权清理。恢复配置要匹配原来的安装身份和包摘要。别自动重跑、删除整个桶或扩大权限。

## 本轮证据

在 Cookbook 根目录运行 `node --test tests/bucket-sync*.test.mjs`，默认测试只依赖 Node.js 和仓库文件。合成测试覆盖目标漂移、跨批拒绝、正常结束、主动中断和清理。

2026-12-20 使用 Binder 0.2.0 源码、WebSDK 0.7.233、独立 NFS 临时存储和合成事件，三种模式各跑一批。每批观察器经历初始为空、新建、重连补读和删除四轮，均保留冲突草稿，解除 11 个绑定，剩余 0 个。

| 探测方式 | 观察器请求 | 已存在的两个版本 |
|---|---|---|
| HTTP HEAD | 4 次 HEAD，另有 2 次缺失确认 GET | 200，正文均为 0 字节 |
| Range | 4 次 GET | 200，两份正文分别为 244、529 字节 |
| SDK `bucket.head` | 4 次 RPC | 返回匹配的绑定版本，响应含元数据 |

## 实机对照

2026-12-20 在同一台 OOD 上各跑一批，Binder 0.2.0，WebSDK 0.7.233，部署代次 17。包摘要、AppDoc 和用户文档桶声明均通过核对。Range 采用[此前的同机基线](../../apps/binder/README.md#binder-用户桶观察实测)，HEAD 和 RPC 使用本页工具。每批两个普通 Binder 会话，在独立随机前缀操作一份合成笔记。

| 探测方式 | 首次提交 → 断流更新 | 订阅与初读 | 新建可见 | 重连补读 | 删除可见 |
|---|---|---:|---:|---:|---:|
| Range | v925 → v931 | 118 ms | 196 ms | 3092 ms | 232 ms |
| HTTP HEAD | v937 → v943 | 107 ms | 199 ms | 3106 ms | 213 ms |
| SDK `bucket.head` | v949 → v955 | 106 ms | 191 ms | 3112 ms | 216 ms |

新建和更新从发起 6 项同桶提交计时，删除从开始清理计时，均到测试端确认观察结果为止。每批收到 2 条匹配的 KEvent 提示，分别触发新建和删除回读。断流期间的更新没有提示，靠重连主动补读。事件合并至少等 150 ms，首次重连退避 3000 ms，测试端每 20 ms 检查一次结果。重连任务自身耗时依次为 90、91、95 ms，含重新订阅和回读。每种方法只有一个样本，几毫秒的差异不足以判断哪种方式更快。

### 入口探测开销

观察器每批检查 4 次。下表只统计探测和缺失确认，按请求顺序给出发起到收到响应头的耗时，不含正文读取、Binder 全文核对或业务写入。旧脚本用 `Date.now()`，新版用 `performance.now()` 取整到毫秒。

| 方式 | 初始为空 | 新建 | 重连 | 已删除 | 请求数 |
|---|---:|---:|---:|---:|---:|
| Range | 19 ms | 3 ms | 2 ms | 3 ms | 4 |
| HTTP HEAD | 6 + 3 ms | 3 ms | 3 ms | 3 + 2 ms | 6 |
| SDK `bucket.head` | 5 ms | 3 ms | 3 ms | 3 ms | 4 |

- **HTTP HEAD** 在两次命中时都从 `x-bucky-version` 读到了正确版本。两次 404 都追加一次 Range GET 核实 `no_such_key`，所以 `fallbacks=2`。网关支持 HEAD，额外的 GET 用来区分键缺失和其他 404。
- **RPC** 四次 HTTP 状态均为 200。两次命中时校验 `binding` 的归属、当前状态及版本，两次缺失由 SDK 的业务错误确认。只统计 HTTP 200 会把两次缺失也计作命中。
- **Range** 两次命中均为 200，没有收到 206。实机只观察版本，未采集完整正文长度。上面的 244 和 529 字节来自隔离 NFS，不能用来计算本次实机节省的流量。

只追踪长期存在的入口时，建议保留默认 HEAD。已确认普通应用会话可用 `bucket.head` 且经常探测不存在的键时，RPC 每次缺失可少一次请求。Range 保留给兼容和对照场景。

[BuckyOS #898](https://github.com/buckyos/buckyos/issues/898) 跟踪 HEAD 的错误码、服务端读取成本和 Range 文档建议。即使能确认 `no_such_key`，仍需按 [#896](https://github.com/buckyos/buckyos/issues/896) 区分当前缺键与历史删除，不能直接重建有本机副本的入口。

### 权限和清理

三轮均能用同一用户的普通 Binder 会话订阅精确桶主题、回读入口和核对文档。未扩大权限。读端零写入由本机工具约束，本轮没有验证服务端按测试前缀限权。对象读取和 RPC 使用本机回环地址访问网关，事件流通过 HTTPS 使用 SDK 浏览器传输模式。跨账号、受限分享会话、浏览器页面自动刷新及跨设备网络耗时均未覆盖。

每批旧版本提交都被拒绝，保留 1 份冲突草稿，成功回执 2 份，失败回执 0 份。NFS 日志中的两个入口版本与观察器一致。每批 12 次成功绑定涉及 11 个键，按最终版本逐键核对解绑，剩余 0 个。清单均为 `clean`，读写会话共 6 个，全部注销。底层对象物理回收未测。

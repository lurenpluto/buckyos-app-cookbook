# 松间五子棋的脚本与限时自动化

[返回五子棋案例](README.md) · [应用操作说明](https://github.com/lurenpluto/gomoku/blob/7d24ef6009aa9b21a7911fff4335ad27f29ff2da/README.md) · [可移植的交付检查](../../skills/buckyos-app-integration/references/delivery.md)

**运行前先确认目标。** 松间五子棋 0.11.0 的 OOD 脚本绑定了部署目标、应用身份、SDK 路径和业务规则。换应用时先核对这些值，在其他项目目录执行相同命令也不会自动切换目标。如只需分析 AI 用量，可直接在 Cookbook 使用[离线分析工具](../../tools/ai-usage/README.md)。使用通用交付工具时从[脚本应用示例](../../tools/pikg-delivery/examples/script.json)开始，按[配置说明](../../tools/pikg-delivery/README.md)替换应用信息和探针。其他跨项目复用见[提取方案](../../tools/README.md)。

## 命令会做什么

下面的路径都相对五子棋仓库根目录。表中 `--check` 等参数跟在同行脚本后，**无参数**指直接执行该脚本。表格是操作索引，不能按行顺序批量执行。

| 入口 | 低影响检查及产物 | 进一步操作及影响 |
|---|---|---|
| [`./gomoku`](https://github.com/lurenpluto/gomoku/blob/7d24ef6009aa9b21a7911fff4335ad27f29ff2da/gomoku) 和 [`node prepare.mjs`](https://github.com/lurenpluto/gomoku/blob/7d24ef6009aa9b21a7911fff4335ad27f29ff2da/prepare.mjs) | `./gomoku check` 查类型与 lint，`./gomoku test` 做本地回归。准备脚本复制本机 SDK 模块、类型和构建信息 | `./gomoku pack` 重建 `dapp_dist/`，`./gomoku skill` 构建独立的 Jarvis 棋手手册。`live`、`browser` 会用真实内核队列 |
| [`node scripts/compare-logs.mjs`](https://github.com/lurenpluto/gomoku/blob/7d24ef6009aa9b21a7911fff4335ad27f29ff2da/scripts/compare-logs.mjs) | 本地读取一份 AI 记录或两份同局通信记录，输出统计表 | 不登录、不发请求。两份 AI 对照要分别执行一次 |
| [`node scripts/routing-ood.mjs`](https://github.com/lurenpluto/gomoku/blob/7d24ef6009aa9b21a7911fff4335ad27f29ff2da/scripts/routing-ood.mjs) | `--check` 只复核已有 `.local/routing-result.json` | 无参数会登录并解析路由，可涉及控制面板、应用、Jarvis 会话。回车仅查看，确认后可临时绑定原来未绑定的应用。检查清理与恢复结果，不发模型请求 |
| [`node scripts/play-ood.mjs`](https://github.com/lurenpluto/gomoku/blob/7d24ef6009aa9b21a7911fff4335ad27f29ff2da/scripts/play-ood.mjs) | `--check` 访问本机 OOD 的应用 HTTPS 入口，检查版本及匿名访问边界 | 无参数登录并选组后开两盘真实测试局，默认每盘一轮。`--turns` 调整轮数，`--tactics` 打开战术接管。会消耗 AI 额度并产生对局记录 |
| [`node scripts/play-grant.mjs`](https://github.com/lurenpluto/gomoku/blob/7d24ef6009aa9b21a7911fff4335ad27f29ff2da/scripts/play-grant.mjs) | `status` 只查已运行的本机授权。`check` 会轮换会话并读取策略组 | `open` 启动限时入口。`run` 按已确认计划执行一批。`stop` 停止授权。详见下节 |
| [`node scripts/deploy-ood.mjs`](https://github.com/lurenpluto/gomoku/blob/7d24ef6009aa9b21a7911fff4335ad27f29ff2da/scripts/deploy-ood.mjs) | `--check` 验本地包，`--build --check` 先重建再验。`--probe` 访问本机 OOD 检查应用就绪状态 | 无参数使用已有包安装或升级。单用 `--build` 会继续部署。特定的同版本内容冲突会改本地版本号并重建一次 |
| [`node scripts/publish-ood.mjs`](https://github.com/lurenpluto/gomoku/blob/7d24ef6009aa9b21a7911fff4335ad27f29ff2da/scripts/publish-ood.mjs) | `--check` 核对已保留在 `.local/releases/trial-<版本>/` 的包和 `.sha256`。`--verify` 使用 `.local/share-<版本>.json` 回执匿名访问分享并下载，可能计入下载记录 | 无参数会登录、上架、查询 App DID 登记结果并创建或复用分享。持有链接者均可下载。回执含可访问链接 |
| [`scripts/share-pikg.mjs`](https://github.com/lurenpluto/gomoku/blob/7d24ef6009aa9b21a7911fff4335ad27f29ff2da/scripts/share-pikg.mjs) | 由发布脚本导入，`sameFile` 验证响应状态、长度和内容摘要 | `deliverPackage` 通过 NFSP 导入货架对象或上传文件，再检查分享。五子棋的试用链接最长 7 天 |
| [`node scripts/skill-ood.mjs`](https://github.com/lurenpluto/gomoku/blob/7d24ef6009aa9b21a7911fff4335ad27f29ff2da/scripts/skill-ood.mjs) | `--check` 校验本地棋手手册包。`--status` 需登录、选择 Agent 并回读状态 | 无参数安装并加入所选 Agent 的新 UI 对话。`--remove` 定向移除。与本目录中的开发 SKILL 分开管理 |

### 读懂两类日志

- **分析 AI 路径时**，在 `.local/ai-play-…/` 找到本次 `ai.json` 和 `xllm.json`，分别运行 `node scripts/compare-logs.mjs <单份文件路径>`，将占位符换成实际路径。`compareAI` 接受 v2/v3，按白棋落子版本去重。一次决策可以有多次请求，工具调用单列。用量缺失时同时报告有回执的请求数。
- **对照通信路径时**，执行 `node scripts/compare-logs.mjs <黑方记录> <白方或挑战房主记录>`。`compare` 要求同一局的两份 v2 记录。按 `traceId` 配对并检查版本，保留未匹配数和回退数。时间列给出中位数与 P95。两台设备的墙钟时间不宜直接相减。
- **分享结果时**，优先给出版本、样本数、异常数和统计口径。不要把含原始邀请、个人标识或登录材料的回执作为样例提交。

## 只用 Node.js 看懂一次决策

在 Linux 上的五子棋仓库根目录用 Bash 运行下面的命令。最小样本直接交给现有统计脚本，不写文件，不依赖 SDK 或登录。数字是示意值。

```bash
node scripts/compare-logs.mjs /dev/stdin <<'JSON'
{
  "schemaVersion": 3,
  "events": [{
    "kind": "update", "revision": 3,
    "trace": {
      "transport": "ai", "side": "white", "action": "move", "revision": 3,
      "ai": {
        "source": "aicc", "autoTactics": false, "callMs": 32,
        "loop": {
          "calls": [{"callMs": 10, "totalTokens": 20}, {"callMs": 20, "totalTokens": 30}],
          "tools": [{"name": "compare_moves"}]
        }
      }
    }
  }]
}
JSON
```

应看到 **1 手、1 次工具调用、2 次模型请求、2 次用量回执、合计 50 Token**。整手的 `callMs` 为 32 毫秒，表中逐次调用分别是 10 和 20 毫秒。两者的差值还包含调度等开销，无法据此单独算出工具耗时。

再删除第二次调用的 `"totalTokens": 30` 和它前面的逗号。请求数仍是 2，上报用量变成 1 次。此时显示的 20 Token 只覆盖一部分请求。

## 限时自动化怎么用

其他应用可直接使用 Cookbook 的[限时授权工具](../../tools/test-grant/README.md)。[五子棋适配](../../tools/test-grant/examples/gomoku.mjs)复用原项目的 `runPair`，控制时要带本次授权编号。下文的 `play-grant.mjs` 属于原项目，两套入口各自管理会话。

**离线复现**可用 `node --test tests/play-grant.test.mjs tests/play-ood.test.mjs tests/routing-ood.test.mjs`，无需交互登录。若只想看执行过程，读 [`serveGrant`](https://github.com/lurenpluto/gomoku/blob/7d24ef6009aa9b21a7911fff4335ad27f29ff2da/scripts/play-grant.mjs)、[`withGameSession`](https://github.com/lurenpluto/gomoku/blob/7d24ef6009aa9b21a7911fff4335ad27f29ff2da/scripts/routing-ood.mjs)和 [`runPair`](https://github.com/lurenpluto/gomoku/blob/7d24ef6009aa9b21a7911fff4335ad27f29ff2da/scripts/play-ood.mjs)。

**验证会话前**，先核对目标 OOD。登录只在终端隐藏输入。终端 A 执行 `node scripts/play-grant.mjs open --minutes 10` 并保持运行。没有 `--batches` 时禁止开局。终端 B 使用同一 Linux 用户，分别执行以下命令。

```bash
node scripts/play-grant.mjs status
node scripts/play-grant.mjs check
node scripts/play-grant.mjs status
node scripts/play-grant.mjs stop
```

预期两次 `status` 的绝对截止时间一致，剩余批数为零。`check` 能在轮换后重新核验目标并读组。停止后在终端 A 核对注销结果。这里的只读范围指业务数据，登录和续期会改变会话状态。

**运行真实对照**需要明确的 AI 额度授权。获授权后，终端 A 可改用 `node scripts/play-grant.mjs open --minutes 120 --batches 3 --turns 2` 并选组。终端 B 每执行一次 `node scripts/play-grant.mjs run` 才运行一批。`open` 没有排程功能。每批先核对策略组及版本，串行执行系统 AI 和松间棋手。按本例上限计算如下。

```text
3 批 × 每盘 2 轮 ×（系统 AI 每轮最多 1 次 + 松间棋手每轮最多 2 次）= 最多 18 次模型请求
```

实际请求数还受自然终局、接管和错误影响。工具调用另计。每批检查新建资源、每轮输出和最终结束状态。批数在执行前扣除，耗尽自动停止。失败或手动停止后核对最后一份回执、未结束的测试局与注销记录。强制结束进程可能来不及清理，已提交的推理仍可能计费。

**本机进程执行这套限制**，底层仍使用五子棋普通用户会话。同一 Linux 用户的进程都可能通过私有 Unix 套接字触发预设动作。绝对截止时间、可用批数和请求数上限不能提供独立的服务端 Token 或 Credit 预算。跨短会话的实测和未验证项见[授权记录](https://github.com/lurenpluto/gomoku/blob/7d24ef6009aa9b21a7911fff4335ad27f29ff2da/PLATFORM.md#应用自动化测试授权)。

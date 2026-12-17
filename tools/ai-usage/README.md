# 离线 AI 用量分析

[返回 Cookbook](../../README.md) · [如何设计对照](../../recipes/ai-testing.md) · [测试](../../tests/ai-usage.test.mjs)

用于核对业务决策、实际模型请求、工具调用、回执覆盖率和耗时。使用 Node.js 24，无第三方依赖。工具读取本地 JSON 或标准输入，将结果写到标准输出。无需登录、联网、安装 SDK 或启动模型。

## 运行一次对照

在 Cookbook 根目录运行。每份输入独立出一份报告，顺序与命令一致。

```bash
node tools/ai-usage/cli.mjs tools/ai-usage/examples/gomoku-v2.json tools/ai-usage/examples/gomoku-v3.json
node tools/ai-usage/cli.mjs --json tools/ai-usage/examples/documents.json
```

| 合成样本 | 决策 | 请求 | 工具 | 用量覆盖 | 预计结果 |
|---|---:|---:|---:|---:|---|
| [五子棋 v2](examples/gomoku-v2.json) | 3 | 2 | 0 | 2/2 | 重复事件只计一次，迟到请求未被采纳，合计 100 Token |
| [五子棋 v3](examples/gomoku-v3.json) | 1 | 2 | 1 | 2/2 | xLLM 分步合计 50 Token，决策 32 ms，请求耗时中位数 15 ms |
| [文档分类](examples/documents.json) | 3 | 3 | 1 | 2/3 | 已知 50 Token，合计未知。包含一次本地分类和一次兜底 |

`--json` 始终输出数组，适合自动检查。单个 `-` 表示从标准输入读取一份记录。例如在 Bash 下运行 `node tools/ai-usage/cli.mjs --json - < tools/ai-usage/examples/documents.json`。退出码 0 表示成功，1 表示输入或数据错误，2 表示命令参数错误。任何一份输入失败都不会输出部分报告。

## 让其他应用接入

每个文件描述一个批次。将应用内部记录转为 Cookbook 自定义的 `ai-usage/v1`，只需导出一次决策和它实际发出的请求。下列示例中，模型选了一个标签，本地规则又直接处理了另一份文档。

```json
{
  "format": "ai-usage/v1",
  "decisions": [
    {
      "id": "doc-1",
      "source": "model",
      "decisionMs": 42,
      "tools": 0,
      "calls": [
        { "model": "demo-chat", "callMs": 40, "inputTokens": 30, "outputTokens": 10, "totalTokens": 40 }
      ]
    },
    { "id": "doc-2", "source": "local", "calls": [] }
  ]
}
```

| 决策字段 | 含义 |
|---|---|
| `id` | 必填的非空字符串。用批次内稳定的匿名标识。相同 ID 且用于统计的字段相同则去重，矛盾记录会报错 |
| `source` | `model` 表示采纳模型结果，至少有一个请求。`local` 表示本地直接处理，请求列表为空。`fallback` 表示采用兜底，保留失败或迟到的请求 |
| `calls` | 必填数组，每次实际发出请求各一项，包含重试。已发出但用量和耗时都未知时用 `{}`。不要把一次请求的多个流式片段作为多次请求 |
| `late` | 可选布尔值，默认为 false。收到迟到结果但已采用兜底时标为 true |
| `decisionMs` 和 `tools` | 业务做出决定所等的毫秒数可省略。工具执行次数为非负整数，默认 0。只声明未执行的工具不计入 |

每个请求可提供实际 `model`、`callMs`、`inputTokens`、`outputTokens`、`reasoningTokens` 和 `totalTokens`。未知字段可省略或填 null。计数用非负安全整数。不要导出提示词、工具参数、真实身份或会话凭据。模型名会显示在报告中，分享前请检查是否需要替换。

需要在 Node.js 里接入时，直接调用 [`analyze(log)`](index.mjs)，得到单个报告对象。CLI 在它外面加一层输入和输出处理。

## 如何读报告

- `decisions` 等于模型采纳 `adopted`、本地 `local` 与兜底 `fallbacks` 的总和。`late` 是兜底的子集。`duplicates` 表示去掉的重复决策数。去重范围限单个文件，避免跨项目撞 ID。
- `reported / calls` 表示明确记录 `totalTokens` 的请求比例。全部上报时才有确切 `totalTokens`。部分上报时只给 `knownTokens` 小计。存在请求但全部缺失时两者均为 null。没有请求时两者为 0。
- 输入、输出、推理用量分别报告 `known` 和 `reported`。不把推理数叠加到总量里，不从缺失字段猜总量。`models` 按实际模型名分组，未知为 null。不要把已知小计当成账单。
- `decisionMs` 统计发出过请求的决策等待时间，`callMs` 统计逐次请求耗时。两者均排除缺失值，返回 `samples`、`median` 与最近秩 `p95`。迟到时，业务可能已经做出决定，随后模型才返回。

## 五子棋原生导出

[转换代码](gomoku.mjs)接受五子棋的 v2/v3 单局 AI 记录，包括浏览器导出和后台对战文件。仅处理白棋 AI 落子的 `update` 事件，按版本去重。工具循环优先读 `loop.calls` 和 `loop.tools`。单轮请求看 `callMs`。超时后补到的 `late` 用于更新请求数据，保留原先的兜底决定和等待时间。

对照验证以[五子棋的 compareAI](https://github.com/lurenpluto/gomoku/blob/7d24ef6009aa9b21a7911fff4335ad27f29ff2da/scripts/compare-logs.mjs)为基准，用两份合成棋局核对了决策、采纳、请求、工具、回执数与已知用量。Cookbook 另外标记总量未知，且对错误版本和冲突记录报错。只有实际导出的事件可供统计，未记录的调用仍需核对服务用量。双人通信日志配对、Agent 消息和原始 AICC 日志不属于这个输入格式。

[五子棋三批实测](../test-grant/README.md#五子棋-ood-实测)中，6 个文件包含 12 次决策和 18 次模型请求。18 份用量回执共 15,748 Token。对照 AICC 日志时，同一手的工具循环共享 `trace_id`，若以它去重就会漏算 6 次请求。可用独立的 `task_id` 配对该批次的输入与输出，再与应用记录核对。

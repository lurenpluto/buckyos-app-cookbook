# 松间五子棋

[返回 Cookbook](../../README.md) · [源代码快照](https://github.com/lurenpluto/gomoku/tree/7d24ef6009aa9b21a7911fff4335ad27f29ff2da) · [五子棋脚本清单](tools.md) · [对照 Binder 的存储方案](../binder/README.md)

如果要把一个新功能接入 BuckyOS，先写出**谁可以对哪份数据做什么，怎样证明做到了**。这里用松间五子棋的实现回答这些问题。本页示例命令在**五子棋仓库根目录**执行。迁移到自己的应用时，先换掉应用身份、数据规则和测试目标。

- **第一次接入平台**，从下面的本地验证开始，再沿一份资源从创建走到授权和撤销。
- **准备接入 AI**，看[如何选择 AI 入口](#如何选择-ai-入口)和[一轮后台对照](#一轮后台对照)。
- **需要部署、分享或复用脚本**，查[命令的副作用与自动化流程](tools.md)。
- **交给编程助手**，让它读取[应用集成 SKILL](../../skills/buckyos-app-integration/SKILL.md)。可单独复制 Cookbook 中完整的 `skills/buckyos-app-integration/` 目录，保留其中的相对路径。

本文对应五子棋 0.11.0。所引用的教练实测使用 BuckyOS 0.7.0、CLI / WebSDK 0.7.223，实机 Control Panel 构建为 `ae3307d7`，对照源码为 `8917dc1bd`。各实验发生在不同的应用版本，见[平台验证记录](https://github.com/lurenpluto/gomoku/blob/7d24ef6009aa9b21a7911fff4335ad27f29ff2da/PLATFORM.md)。升级后请重新记录这几项版本。

## 先在本地跑通

只想在 Cookbook 里跑示例时，请看[离线用量工具](../../tools/ai-usage/README.md)。在五子棋目录用 Linux、Node.js 和 Bash 时，可先跑[一份合成日志](tools.md#只用-nodejs-看懂一次决策)，看看同一个决策怎样关联工具、请求和用量。

下列回归还需要本机 BuckyOS 工具分发包中的 Deno 与 SDK。可先检查 [`gomoku` 入口](https://github.com/lurenpluto/gomoku/blob/7d24ef6009aa9b21a7911fff4335ad27f29ff2da/gomoku)和 [SDK 准备过程](https://github.com/lurenpluto/gomoku/blob/7d24ef6009aa9b21a7911fff4335ad27f29ff2da/prepare.mjs)。首次运行会在 `app/sdk/` 和 `.local/types/` 准备本地副本。以下检查使用临时数据、回环服务和模拟身份，无需 OOD 密码或模型额度。

```bash
./gomoku check
./gomoku test
node --test tests/*.test.mjs
```

| 想复现的行为 | 从哪条测试开始 | 通过后还需验证 |
|---|---|---|
| 两个人同时接受邀请，旧请求重复提交 | [游戏、回调与持久化](https://github.com/lurenpluto/gomoku/blob/7d24ef6009aa9b21a7911fff4335ad27f29ff2da/tests/game_test.ts) | 真实跨 Zone 登录、返回原链接、撤销后的在途请求 |
| 选定策略组，模型返回非法结果或工具超时 | [AI 与工具循环](https://github.com/lurenpluto/gomoku/blob/7d24ef6009aa9b21a7911fff4335ad27f29ff2da/tests/ai_test.ts) | 实际路由、用量和远端超时 |
| Agent 回复与业务提交不同步 | [代下](https://github.com/lurenpluto/gomoku/blob/7d24ef6009aa9b21a7911fff4335ad27f29ff2da/tests/agent_test.ts)和[教练授权](https://github.com/lurenpluto/gomoku/blob/7d24ef6009aa9b21a7911fff4335ad27f29ff2da/tests/coach_test.ts) | 目标 Agent 有哪些工具，真实请求是否携带身份 |
| 续期、主动停止、批数用尽 | [本机限时授权](https://github.com/lurenpluto/gomoku/blob/7d24ef6009aa9b21a7911fff4335ad27f29ff2da/tests/play-grant.test.mjs)和[对战执行](https://github.com/lurenpluto/gomoku/blob/7d24ef6009aa9b21a7911fff4335ad27f29ff2da/tests/play-ood.test.mjs) | 实机注销回执、异常中断后是否留下测试资源 |

想看真实客户端如何处理模拟对象，有本机 `agent_tool` 时可跑 `./gomoku did-probe`。`node tests/did-session.mjs` 另需同级 BuckyOS Desktop 源码和 TypeScript 环境，验证嵌入页如何选会话。`./gomoku live` 和 `./gomoku browser` 会访问真实 NodeGateway，读写临时队列，范围见[回归说明](https://github.com/lurenpluto/gomoku/blob/7d24ef6009aa9b21a7911fff4335ad27f29ff2da/README.md#回归)。

## 沿着一份资源读代码

假设下一个应用要让另一 Zone 的好友批注文档，还能请自己的助理解释某个版本。这里的文档和批注是迁移示例，五子棋没有提供文档 API。

| 问题 | 五子棋怎样处理 | 批注应用先验证什么 |
|---|---|---|
| 谁运行服务，谁发起请求 | [清单](https://github.com/lurenpluto/gomoku/blob/7d24ef6009aa9b21a7911fff4335ad27f29ff2da/dapp_meta/app.json)声明服务入口和可选权限。[启动](https://github.com/lurenpluto/gomoku/blob/7d24ef6009aa9b21a7911fff4335ad27f29ff2da/app/main.ts)读取服务端口和数据目录，[`connect` 与 `actor`](https://github.com/lurenpluto/gomoku/blob/7d24ef6009aa9b21a7911fff4335ad27f29ff2da/app/platform.ts)分别处理应用身份和用户会话 | 记录安装实例，核验会话的目标应用。即使登录成功，来自其他应用的令牌也不能写批注 |
| 谁保存最终结果 | [`Rooms`](https://github.com/lurenpluto/gomoku/blob/7d24ef6009aa9b21a7911fff4335ad27f29ff2da/app/game.ts)用 SQLite 持久化棋局，版本随状态更新。落子、悔棋、结束都能改变版本 | 将批注绑定到文档 ID 和基准版本。并发修改只能按约定生效，重启能恢复同一内容。版本号不等于批注数 |
| 如何邀请外区用户 | [`invite` 与 `callback`](https://github.com/lurenpluto/gomoku/blob/7d24ef6009aa9b21a7911fff4335ad27f29ff2da/app/platform.ts)通过 `resource.share.issue` 和资源分享回调处理邀请。[服务入口](https://github.com/lurenpluto/gomoku/blob/7d24ef6009aa9b21a7911fff4335ad27f29ff2da/app/server.ts)区分安装用户和 `resource_share` 访客 | 给受邀人限定可访问的文档与动作。测试错误 DID、跨文档写入、重放和撤销。用目标应用声明自己的动作 |
| 对方怎样看到更新 | [服务端](https://github.com/lurenpluto/gomoku/blob/7d24ef6009aa9b21a7911fff4335ad27f29ff2da/app/server.ts)提供 HTTP 长轮询和 WebSocket。[内核通知](https://github.com/lurenpluto/gomoku/blob/7d24ef6009aa9b21a7911fff4335ad27f29ff2da/app/kernel.ts)将标识写入 kmsg，用 kevent 唤醒消费者，漏通知时可补读 | 断开再连接，按版本取权威快照。比较[双方记录](https://github.com/lurenpluto/gomoku/blob/7d24ef6009aa9b21a7911fff4335ad27f29ff2da/app/web/diagnostics.js)时区分实际通道与回退。这个实验不能证明存在跨 Zone 常驻应用通道 |
| 如何请 Agent 解释 | [教练对象](https://github.com/lurenpluto/gomoku/blob/7d24ef6009aa9b21a7911fff4335ad27f29ff2da/app/coach.ts)向已授权 Agent 提供指定棋局的 `position` 和只读 `review` | 允许读取某一文档，校验版本并限制期限。换文档、错 Agent、授权到期或撤销后都应拒绝 |

五子棋将 `sso/share/directed` 和 `sso/share/open` 声明为可选权限，分别用于指定 DID 和开放邀请。`www` 允许访客访问，便于展示页面和接收回调。服务端仍要验证回调密钥、邀请与资源的关系，以及实际操作者。按 `inspect → prepare → commit` 检查邀请流程，用 `resume` 验证恢复。把“打开页面”“接受邀请”“能操作资源”分成三个检查点。跨区受邀人使用自己的 DID 和归属 Zone 完成确认。

**权威状态保存在应用数据目录。** 棋手的临时结果经 [`moves` 用户桶](https://github.com/lurenpluto/gomoku/blob/7d24ef6009aa9b21a7911fff4335ad27f29ff2da/dapp_meta/app.json)返回，保存期为一天。日志和测试回执留在本机，分享包走单独的文件分享流程。迁移前逐项确定保留期限、清理者与读权限，避免把临时结果当成唯一数据源。

## 如何选择 AI 入口

| 用户需要 | 从这里看实现 | 成功判据 |
|---|---|---|
| 在限定选项中作一次判断 | [AICC](https://github.com/lurenpluto/gomoku/blob/7d24ef6009aa9b21a7911fff4335ad27f29ff2da/app/ai.ts)、[策略与模型目录](https://github.com/lurenpluto/gomoku/blob/7d24ef6009aa9b21a7911fff4335ad27f29ff2da/app/models.ts)、[平台调用](https://github.com/lurenpluto/gomoku/blob/7d24ef6009aa9b21a7911fff4335ad27f29ff2da/app/platform.ts) | 指定逻辑用途和策略组，核验结构化结果、候选范围和当前版本。分开记录路由预检与实际模型 |
| 先查业务工具，再作判断 | [xLLM 松间棋手](https://github.com/lurenpluto/gomoku/blob/7d24ef6009aa9b21a7911fff4335ad27f29ff2da/app/xllm.ts) | 只暴露 `compare_moves`、`simulate_reply` 两个只读工具。逐次记录模型和工具调用。当前配置每手最多两次模型请求 |
| 让用户的 Jarvis 执行动作 | [嵌入对话](https://github.com/lurenpluto/gomoku/blob/7d24ef6009aa9b21a7911fff4335ad27f29ff2da/app/web/agent.js)、[生成请求](https://github.com/lurenpluto/gomoku/blob/7d24ef6009aa9b21a7911fff4335ad27f29ff2da/app/agent.ts)、[接收结果](https://github.com/lurenpluto/gomoku/blob/7d24ef6009aa9b21a7911fff4335ad27f29ff2da/app/agent-watch.ts) | 每轮生成唯一 `request`，由服务校验 `request`、`revision`、`point` 并提交。工具写入可能早于自然语言回复。文件本身不能证明是哪位 Agent 执行的 |
| 让 Jarvis 基于原始数据回答追问 | [教练界面](https://github.com/lurenpluto/gomoku/blob/7d24ef6009aa9b21a7911fff4335ad27f29ff2da/app/web/coach.js)、[DID Object](https://github.com/lurenpluto/gomoku/blob/7d24ef6009aa9b21a7911fff4335ad27f29ff2da/app/coach.ts) | 授权限定为当前棋局和所选 Agent，最长 15 分钟。读属性、发现动作、执行动作和撤销分别验收 |
| 受邀人使用自己 Zone 的 Jarvis | [双端协作](https://github.com/lurenpluto/gomoku/blob/7d24ef6009aa9b21a7911fff4335ad27f29ff2da/app/away.ts)、[页面握手](https://github.com/lurenpluto/gomoku/blob/7d24ef6009aa9b21a7911fff4335ad27f29ff2da/app/web/away.js)和[隔离测试](https://github.com/lurenpluto/gomoku/blob/7d24ef6009aa9b21a7911fff4335ad27f29ff2da/tests/away-play.mjs) | 两端都需兼容版本，核对窗口来源和原局绑定，登录跳转后仍能回到该局。现有实现依赖两页在线 |

**DID Object 与会话历史要分开验证。** 0.11.0 的实机样本中，五次工具读取窗口的中位数为 9.210 秒，含调度和结果装配。指定手 `review` 在发现阶段缺少本区会话，未到动作 POST。隔离测试可成功，实机仍待回归。复用过的对话里，369 条旧历史占一次平台估算输入的 83.1%。只缩短当前提问很难解决这部分成本。详见[计时与上下文分析](https://github.com/lurenpluto/gomoku/blob/7d24ef6009aa9b21a7911fff4335ad27f29ff2da/COACH-RESEARCH.md)和[Agent 方案沿革](https://github.com/lurenpluto/gomoku/blob/7d24ef6009aa9b21a7911fff4335ad27f29ff2da/AGENT-PLAY.md)。

## 一轮后台对照

1. **固定对照条件**，记录版本、策略组及其版本、输入、超时和本地接管开关。比较模型路径时关闭接管。五子棋两盘都从 H8 开始，第二轮起局面可能不同。
2. **先测执行限制**，用 `node --test tests/play-grant.test.mjs tests/play-ood.test.mjs` 验证只读拒绝执行、批数耗尽和异常清理。真实测试使用[限时授权流程](tools.md#限时自动化怎么用)，启动授权后仍需显式触发每一批。
3. **核对三层结果**，对照最终业务版本、应用的模型及工具记录、AICC 实际用量。一次业务动作可以完全由本地规则完成，也可以对应多次模型调用。未返回的用量记为未知。推理 Token 已计入输出时不要重复累加。
4. **报告样本规模**，例如一轮 0.10.1 实测共 3 批、6 盘、12 手白棋。系统 AI 有 6 次模型请求，松间棋手有 12 次模型请求、6 次工具调用。18 次模型请求合计 17,947 Token。样本只覆盖开局两轮，不据此判断棋力或长期成本。见[原始统计与续期结果](https://github.com/lurenpluto/gomoku/blob/7d24ef6009aa9b21a7911fff4335ad27f29ff2da/PLATFORM.md#应用自动化测试授权)。

换到批注应用，可以固定同一版文档，比较“一次分类”和“先查询原文再分类”。事先写明允许查询的段落、预期标签和模型请求上限。验收标签正确性、引用是否越界、最终状态和每份文档的用量，保留超时和失败样本。

## 交给另一位开发者或 AI

可以把下面这段与 SKILL 目录一起提供给编程助手。未安装时直接指定 [SKILL.md](../../skills/buckyos-app-integration/SKILL.md) 路径。已安装且支持显式调用时可用 `$buckyos-app-integration`。

> 在当前应用中找出身份校验、数据写入和测试入口。为“受邀人只能批注指定文档，撤销后无法再写”设计最小实现。先用模拟回调验证成功、重放和跨文档拒绝，列出真实 OOD 才能确认的部分。不要部署或调用模型。

| 手册 | 读者与用途 |
|---|---|
| [应用集成 SKILL](../../skills/buckyos-app-integration/SKILL.md) | 编程助手跨项目复用集成、诊断和交付方法。Cookbook 仅存放手册，不自动安装 |
| [Gomoku Skill](https://github.com/lurenpluto/gomoku/blob/7d24ef6009aa9b21a7911fff4335ad27f29ff2da/skill/skills/cmd_skills/gomoku/SKILL.md)和[实验笔记](https://github.com/lurenpluto/gomoku/blob/7d24ef6009aa9b21a7911fff4335ad27f29ff2da/GOMOKU-SKILL.md) | Jarvis 在对战时遵循棋局协议。通过独立的 `agent_skills` 包安装，加入 UI 集合会影响所选 Agent 的新 UI 会话 |
| [BuckyOS 内置应用开发手册](https://github.com/buckyos/buckyos/blob/8917dc1bd8f426b03161ef34a3e406ca7f47e992/src/apps/jarvis_agent/agent/cmd_skills/buckyos_app_dev/SKILL.md) | OpenDAN 应用开发基础。查平台细节时再读[脚本宿主](https://github.com/buckyos/buckyos/blob/8917dc1bd8f426b03161ef34a3e406ca7f47e992/sdk/zh_CN/app-script-host.md)、[嵌入对话](https://github.com/buckyos/buckyos/blob/8917dc1bd8f426b03161ef34a3e406ca7f47e992/sdk/zh_CN/app-conversation-embed.md)和[手册发行](https://github.com/buckyos/buckyos/blob/8917dc1bd8f426b03161ef34a3e406ca7f47e992/sdk/zh_CN/app-skills.md) |

遇到平台问题时附应用与运行时版本、最小输入、预期和实际结果、首次失败的步骤、成功对照与清理结果。用替代身份和相对时间保留因果关系，先去除凭据、分享链接和原始对话。新增案例可按[协作说明](../../CONTRIBUTING.md)提供复现步骤和证据。

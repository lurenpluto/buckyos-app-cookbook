---
name: buckyos-pikg-delivery
description: 使用 BuckyOS App Cookbook 的 pikg-delivery 工具检查已有 web 或 dapp 安装包，预检或执行 OOD 首装、升级、货架上架、App DID 验签、货架链接查询与撤销、原生或 Documents 分享和匿名复验。用户提到 .pikg、版本冲突、安装计划、上架或试用包链接时使用。排除构建 BuckyOS、生成作者密钥和安装 Agent 手册。
---

# 交付 BuckyOS 应用包

## 先确认停在哪一步

从用户请求中确定目标应用、环境、包路径、需要执行的操作和已经取得的授权。检查指定包可以直接做。安装、升级、上架、对外分享和撤销各有独立影响。用户要求离线验证时只执行本地检查和合成测试。用户只要求上架时不要创建分享。用户提供的是已经构建好的包时保留其原始字节。

找到 Cookbook 根目录的 `tools/pikg-delivery/cli.mjs`，用 `node "$TOOL" --help` 核对本机版本的命令。若只复制了手册，请从已有 Cookbook 工作副本定位工具，不能假设命令已全局安装。目标应用自己的同名脚本可能在无参数时直接写入 OOD。

## 本地核对

1. 确认 Node.js 24 和 BuckyOS CLI 可用。使用 `node "$TOOL" check "$PKG"`。记录应用 DID、版本、包摘要、类型、子包、权限、AppDoc 对象 ID 和作者签名状态。
2. 以目标应用清单和用户指定的部署环境确定 `zone`、`owner` 与 `appDid`。配置放在本机私有路径。可从工具的 `examples/web.json` 或 `examples/script.json` 取模板。只保留本应用需要的 `grant`、`serviceConfig`、`probes` 等字段。不得直接沿用示例的账号、权限或部署目标。
3. 核对 `requireSigned` 与 `requireAppDid`。包内作者签名和 OOD 登记签名分别报告。对固定交付物，后续命令带上可信摘要 `--sha256`。配置冲突或摘要不同就停止并说明差异。

本地回归在 Cookbook 根目录运行 `node --test tests/pikg*.test.mjs`。`plan` 会登录并暂存。`verify` 会访问真实链接。用户未授权在线验证时不要运行这两条命令。

## 选择身份并检查预检信息

- 接入新版 OOD 时优先用 `--auth password` 测试普通登录和按需确认。安装、升级、上架或原生链接写入需要时，在目标终端再次输入密码。默认 `--auth temporary` 在登录时就申请 600 秒管理员会话。
- 仅在已有管理员 CLI 私钥身份并允许使用时指定 `--auth identity`。该模式可预检、安装、升级、查状态、查询货架和上架。`links`、`share`、`revoke` 使用 Control Panel 会话。不要改用设备身份、抄录私钥或绕过确认。
- `plan` 返回报告时可能仍有阻断项。读取 `preflight.actor`、`preflight.blockers` 和 `preflight.state`，不能只看退出码。`blocked` 停止提交，报告阻断码。`confirmation` 使用密码模式。`clear` 仍需核对目标、权限和计划用途。`unreported` 表示身份未上报，不能宣称已获准。旧版 CLI 与新服务可能分开升级，记录各自版本。

## 按操作执行

下面是 Bash 示例。事先将 `TOOL`、`PKG`、`CFG`、`SHA` 设为工具路径、安装包路径、本地配置路径和已确认摘要。示例的在线操作使用普通密码模式，若选择其他身份，在各步骤保持一致。

```bash
ARGS=("$PKG" --config "$CFG" --sha256 "$SHA")
node "$TOOL" check "${ARGS[@]}"
ONLINE=("${ARGS[@]}" --auth password)
```

| 用户目标 | 操作 | 验收 |
|---|---|---|
| 查看安装计划 | `node "$TOOL" plan "${ONLINE[@]}"` | 会登录和暂存。检查计划用途、目标身份与授权。同包也可能返回 `UPGRADE`，需另查 `alreadyInstalled` |
| 首装或升级 | 按已授权意图选 `install` 或 `upgrade`，用 `node "$TOOL" "$ACTION" "${ONLINE[@]}" --apply` | 核对运行版本、摘要、权限和探针。`alreadyInstalled: true` 时跳过提交，仍需验收。需要重查时单独用 `status` |
| 查询或上架 | 先用 `published` 查询。只补缺时，已有同包即复用。获准上架后运行 `node "$TOOL" publish "${ONLINE[@]}" --apply` | 核对内容 ID、AppDoc 和登记结果。`submitted` 表示发出请求，`alreadyPublished` 表示复用了记录。`missing` 时未验到 OOD 签名 |
| 查询原生分享 | `node "$TOOL" links "${ONLINE[@]}"` | 仅列目标版本的编号、状态和时间，另查旧版 Documents 链接 |
| 原生货架分享 | `node "$TOOL" share "${ONLINE[@]}" --days "$DAYS" --apply` | 仅获准持链接者可下载时执行。`DAYS` 取授权范围内的 1、7 或 30，省略选项默认 7 天。按同版 `content_id` 回读，核对实际期限、`link.reused` 和私有回执路径 |
| 撤销指定链接 | `node "$TOOL" revoke "${ONLINE[@]}" --share-id "$ID" --apply` | 仅获授权后从 `links` 核对目标编号，确认停止并用原回执复验失效。不得清理无关链接 |
| 复验已有链接 | `node "$TOOL" verify "${ARGS[@]}" --receipt "$RECEIPT"` | 匿名访问页面和下载。原生链接还核对 `/meta` 安装信息。下载验包不证明接收端已安装或已验签 |

需要复用历史文件链接或旧系统没有原生接口时，先确认允许写入 Documents，再对 `share` 显式传 `--via documents`，去掉 `--days`。该方式最长七天。两种途径不会互相复用。原生接口出错或结果未知时先用 `links` 核对，不能直接改用文件分享。

## 失败与交付

- 口令仅在目标 OOD 的交互终端隐藏输入。不要让用户在聊天中提供密码、令牌或整个分享回执。缺少交互终端时，给出已经核对过的最短命令与操作影响。
- 同版本不同内容时不要对指定包改版、重新打包或覆盖货架。任务中断先回读。检查分享失败后是否存在未停止的新链接，不删除用户原有分享。没有拿到新编号时不要重复创建。
- 最终按已执行阶段报告包版本与摘要、安装状态、运行探针、上架回读、签名来源、分享期限和未完成事项。区分本地检查、隔离模拟与真实 OOD 结果。链接和回执仅交给获授权的接收者。

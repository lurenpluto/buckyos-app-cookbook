# PIKG 交付工具

[返回工具清单](../README.md) · [交付 SKILL](../../skills/buckyos-pikg-delivery/SKILL.md) · [静态应用配置](examples/web.json) · [脚本应用配置](examples/script.json)

用同一份本地 PIKG 完成检查、安装预检、首装、升级、上架、单文件分享和下载复验。适用于使用 BNS 身份的 `web` 和 `dapp` 应用。构建、作者签名和决定版本号仍由应用项目负责。

## 只做本地检查

需要 Node.js 24 和 BuckyOS CLI。在 Cookbook 根目录运行，`PKG` 改成实际安装包路径。没有 BuckyOS 环境时可先跑 `node --test`，默认测试只使用合成数据。

```bash
TOOL=tools/pikg-delivery/cli.mjs
PKG=/path/to/app-1.0.0.pikg
node "$TOOL" check "$PKG"
```

结果是 JSON，包含应用 DID、版本、类型、子包、字节数、SHA-256、AppDoc 对象 ID、包内签名者和权限声明。`authorSignature: "not-present"` 表示没有包内作者签名。工具会核对同名 `.pikg.sha256` 旁文件（若存在），接受独立的小写摘要或标准的“64 位十六进制、两个空格、文件名”格式。

每次调用都会创建私有临时目录，对包的同一份副本执行 `pikg info` 和后续操作。不同命令间如需锁定同一批字节，请保存从可信构建或已核对包获得的摘要，后续每条命令都传 `--sha256`。工具接受裸值和 `sha256:` 前缀。

## 给应用准备一份配置

复制与应用相近的示例到本机，填入真实数据。命令仅在创建新配置时执行一次。示例域名和身份均为虚构，脚本应用示例的权限和存储来自五子棋场景。

```bash
mkdir -p .local
CFG=.local/delivery.json
cp -n tools/pikg-delivery/examples/web.json "$CFG"
```

| 字段 | 使用方法 |
|---|---|
| `zone`、`owner`、`appDid` | 必填。本机 Zone 主机名（不带协议）、操作账号短名、完整应用 DID。安装时账号是目标实例所有者。上架和分享要求包的发布者也是该账号 |
| `appType`、`subpackages` | 可选，固定包类型及完整子包集合。静态应用可用 `web` 和 `["web"]`，脚本应用可用 `dapp` 和 `["script"]` |
| `serviceConfig` | 可选，逐项匹配 AppDoc 的 `service_config_tips`。对象只核对列出的键，数组完整匹配。适合校验桶类型、保留期和存储配额 |
| `grant` | 首次安装批准的 `scope_path` 数组，默认空。需要显式包含必需权限。只能勾选包内已有声明。升级不追加权限 |
| `probes` | 可选，运行中再经本机网关访问应用 HTTPS，检查路径、状态码和可选正文片段。`headers` 只接受值为 `"1"` 的 `X-` 标记头。留空时仅验收系统状态，结果会标记未配置探针 |
| `requireSigned` | 为 true 时拒绝没有作者签名的 PIKG。默认 false，仍拒绝无效签名 |
| `requireAppDid`、`deviceDid` | 为 true 时要求上架回读和分享前均能验证 App DID。签名设备默认 `did:bns:ood1.<owner>`，与实际设备不同时改用对应的 BNS DID |
| `folder` | Documents 下的单个目录名，默认应用名。分享文件名为 `<应用名>-<版本>.pikg`。与之前的目录、文件名和标题一致时才可能复用旧链接 |

例如沿用原项目时，Binder 以 `web.json` 为起点，可设 `folder` 为 `Binder`。五子棋以 `script.json` 为起点，可设 `folder` 为 `Gomoku`，将首页内容改成 `松间五子棋`，请求头改为 `X-Gomoku`。两者都要替换 `zone`、`owner` 和 `appDid`。未部署相同应用时请自行删改示例中的业务配置。

## 按目标选择命令

下面的 Bash 示例沿用上文变量。先在本机填写 `CFG`，将 `SHA` 替换成核对过的完整包摘要。配置可保存在当前工作目录的 `.local/`，不要加入 Git。其他仓库也可以直接把 `TOOL` 设为此 CLI 的绝对路径。

```bash
SHA=replace-with-verified-sha256
ARGS=("$PKG" --config "$CFG" --sha256 "$SHA")
node "$TOOL" check "${ARGS[@]}"
```

涉及 OOD 的命令按需单独执行。每次调用使用独立会话，只有最后一列明确说明的行为会发生。`--apply` 仅适用于四条写入命令。`plan` 不能替代本人对写入范围的确认。

| 目标 | 命令 | 影响和验收 |
|---|---|---|
| 预检 | `node "$TOOL" plan "${ARGS[@]}"` | 登录，暂存并取得安装计划，可能产生临时对象，不提交安装。先看计划用途和权限 |
| 首装 | `node "$TOOL" install "${ARGS[@]}" --apply` | 仅接受首次安装或已满足。已存在但需要升级时退出 |
| 升级 | `node "$TOOL" upgrade "${ARGS[@]}" --apply` | 只升级已有实例，保持现有权限。找不到实例时退出 |
| 复查安装 | `node "$TOOL" status "${ARGS[@]}"` | 登录，单次回读并核对目标包、运行版本、状态、权限与可选探针 |
| 查询货架 | `node "$TOOL" published "${ARGS[@]}"` | 登录，查询目标版本，存在时回读身份、内容与登记状态 |
| 上架 | `node "$TOOL" publish "${ARGS[@]}" --apply` | 核对后上架并回读。要求只补缺时先查 `published`，仅当 `onShelf` 为 false 才执行。支持登记的系统可通过再次上架同一包补登记。不会创建分享 |
| 分享 | `node "$TOOL" share "${ARGS[@]}" --apply` | 仅处理已上架的相同包。保存到个人 Documents，创建或复用最长七天、持链接者可下载的单文件分享 |
| 访客下载复验 | `node "$TOOL" verify "${ARGS[@]}" --receipt "$RECEIPT"` | 将 `RECEIPT` 设为上次成功返回的 `receipt` 路径。无需登录，实际访问分享页并下载，可能产生下载记录。只核对链接与文件，不重新查询 App DID |

### 首装与升级

`plan`、`install` 和 `upgrade` 各自重新预检。遇到 `PLAN_REQUIRED` 才为首装生成计划。核对 DID、目标账号及实例、版本、AppDoc ID、包摘要、用途与授权。`plan` 保留平台返回的计划类型。已安装实例即使内容完全相同，预检也可能返回 `UPGRADE`。工具在 `SATISFIED` 或已安装的版本、实例、AppDoc 和包摘要匹配时报告 `alreadyInstalled: true`，跳过安装提交。`install` 和 `upgrade` 仍检查就绪情况。升级出现新权限时不会自动批准。

安装命令等待 CLI 任务完成，再最多检查 24 次，每次间隔 4 秒，另计每次请求时间。需要运行中的版本、目标摘要、详情和生效权限一致。配置探针后还需 HTTPS 访问符合预期。探针通过本机 443 访问，使用应用域名做 TLS 校验，正文只检查开头约 1 MiB。登录跳转与升级后业务数据恢复另做应用验收。

### 上架与分享

`published`、`publish`、`share` 按应用与版本查找唯一货架记录。校验发布者、签名者、包摘要、AppDoc 和内容 ID。`publish` 中的 `submitted` 表示是否发出了上架请求。平台提供 `already_published` 时，工具用 `alreadyPublished` 表示是否复用了货架记录。补登记可能同时返回 `submitted: true` 和 `alreadyPublished: true`。链接是否复用另看 `link.reused`。

若解析器明确报告未登记且货架没有声称已登记，默认回报 `missing`。若要求验签、货架声称已登记、或已有文档与包不一致，则验证失败会中止后续步骤。`verified` 表示本机信任的 OOD 公开密钥验证了这份 AppDoc，有别于包内作者签名。

分享会先核对文件服务身份和分享域名。没有同名文件时，优先导入货架对象，不支持导入或找不到对象时才尝试上传本地副本。不覆盖同名错包。下载预期来源为 `https://share.<zone>`，不发送管理员凭据、不跟随重定向。分享页和下载均须返回 200，下载字节数及 SHA-256 必须与包一致。

成功结果含可直接使用的链接和 `receipt` 路径。回执写到**调用时工作目录**下的 `.local/share-<随机标识>.json`，文件权限为 0600。标准输出也包含分享链接，不要将其提交、粘贴到公开日志或交给未获授权的接收者。

## 错误恢复

- 同版本内容不同或版本被拒绝时回到应用项目升版并重新构建，重新核准摘要。工具不修改应用版本、锁文件或原包。
- 出现超时或结果未知时先查 `status`、`published` 或系统的“我的内容”。任务可能已完成，切勿盲目重试、卸载或删除用户数据。
- 新分享生成后，若发现文件变化、访客校验失败或回执保存失败，工具尝试停止本次新链接。停止结果不明确时请立即人工核查。既有链接保持原样。已复制的文件、已经完成的上架或安装不会因此撤销。

## 环境和验证范围

- 在线命令面向本机 OOD。通过 `BUCKYOS_ROOT`（默认 `/opt/buckyos`）定位 CLI、网关信息和公开设备身份。可用 `BUCKYOS_CLI` 与 `BUCKYOS_TOOL_ROOT` 配置可信工具路径。SDK 从工具分发目录的 `dist/node.mjs` 动态加载。
- 需要登录的命令先匹配本机 Zone，再通过终端隐藏输入申请 600 秒 Control Panel 会话，只请求本机 `127.0.0.1:3180`。CLI 子进程隔离用户默认配置与环境会话。退出时清理临时目录，未主动撤销已签发短令牌，强制终止进程可能留下临时文件。
- 九个命令均在隔离环境用模拟服务串行验证，包含 0600 回执权限与会话文件清理。持续回归见[安装测试](../../tests/pikg-delivery.test.mjs)和[发布测试](../../tests/pikg-share.test.mjs)。

## 两款应用的 OOD 实测

2026-12-17，Node.js 24.22.0，CLI / WebSDK 0.7.223，Control Panel [ae3307d7e56e](https://github.com/buckyos/buckyos/blob/ae3307d7e56e65859e488031af06773d1ef24f19/src/frame/control_panel/src/app_shelf.rs)。在同一台已安装两款应用的 OOD 上，用一次短会话依次调用工具。限制安装命令只能预检。下表为完整通过的一轮，耗时是单次测量，包含 CLI 启动与网络请求。

| 检查 | 松间五子棋 0.11.0 | Binder 0.1.14 |
|---|---|---|
| 包 | `dapp / script`，1,698,589 字节 | `web / web`，910,279 字节 |
| 预检 | 7.69 秒，`UPGRADE`，已安装同包 | 4.96 秒，`UPGRADE`，已安装同包 |
| 就绪 | `running`，原有两项邀请权限，无新增 | `running`，授权清单为空，无新增 |
| 本机 HTTPS | 首页、配置各 200，匿名请求对局列表和详情各 401 | 首页、`/index.html` 各 200，标题匹配 |
| 货架 | 缺少此版本，新增一条 | 已有同包，补登记尝试返回 `already_published: true` |
| 分享 | 从货架导入对象，新建 7 天链接 | 复用唯一有效链接，保留原期限 |
| 匿名 `verify` | 7.32 秒，页面与下载均 200 | 5.87 秒，页面与下载均 200 |

在会话文件清理后，再用两份私有回执独立运行 `verify`，下载长度和完整 SHA-256 均与指定包一致。部署代次、AppDoc 和部署摘要保持不变。两包均没有包内作者签名。本机与 Zone 的 HTTPS 解析端点对两个 App DID 均返回 `404 missing`。该构建上架时只写货架，后续[登记实现](https://github.com/buckyos/buckyos/blob/23a5d77f8069438a2d273902f60bbb6cc41d824f/src/frame/control_panel/src/app_did_publication.rs)加入了 OOD 签名。需在支持登记的构建上另测 `requireAppDid: true`。

**复查同包交付**时，先按上文固定摘要，执行 `check`、`plan` 和 `status`，确认 `alreadyInstalled` 与运行状态。用 `published` 查询，按授权补齐缺失版本，再用 `share` 和 `verify` 验收。保留本机回执，公开记录只列复用状态和核验结果。首装、跨版本升级、数据迁移及另一台设备上的访问仍待实机测试。

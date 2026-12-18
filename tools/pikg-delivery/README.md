# PIKG 交付工具

[返回工具清单](../README.md) · [交付 SKILL](../../skills/buckyos-pikg-delivery/SKILL.md) · [静态应用配置](examples/web.json) · [脚本应用配置](examples/script.json)

用同一份本地 PIKG 完成检查、安装预检、首装、升级、上架、原生货架分享、撤销和下载复验。适用于使用 BNS 身份的 `web` 和 `dapp` 应用。构建、作者签名和决定版本号仍由应用项目负责。

**从旧版迁移**　`share --apply` 默认改用货架原生链接，直接分享指定版本的货架对象。旧 OOD 或需要复用原文件链接时显式加 `--via documents`。两种链接分开管理，切换途径可能多出一条有效链接。工具不会在请求失败后自动改用另一种途径。

本次适配依据 [#813 登录与确认](https://github.com/buckyos/buckyos/issues/813#issuecomment-7815985440)、[#832 安装身份与阻断项](https://github.com/buckyos/buckyos/issues/832#issuecomment-7815986044) 和 [#846 货架分享](https://github.com/buckyos/buckyos/issues/846#issuecomment-7800377944)。新增流程已做离线验证，升级后的服务与分发版 CLI 仍需[在 OOD 验收](#新版-ood-验收)。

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
| `folder` | 仅 `--via documents` 使用，指定 Documents 下的单个目录名，默认应用名。分享文件名为 `<应用名>-<版本>.pikg`。与之前的目录、文件名和标题一致时才可能复用旧链接 |

例如沿用原项目时，Binder 以 `web.json` 为起点，可设 `folder` 为 `Binder`。五子棋以 `script.json` 为起点，可设 `folder` 为 `Gomoku`，将首页内容改成 `松间五子棋`，请求头改为 `X-Gomoku`。两者都要替换 `zone`、`owner` 和 `appDid`。未部署相同应用时请自行删改示例中的业务配置。

## 按目标选择命令

下面的 Bash 示例沿用上文变量。先在本机填写 `CFG`，将 `SHA` 替换成核对过的完整包摘要。配置可保存在当前工作目录的 `.local/`，不要加入 Git。其他仓库也可以直接把 `TOOL` 设为此 CLI 的绝对路径。

```bash
SHA=replace-with-verified-sha256
ARGS=("$PKG" --config "$CFG" --sha256 "$SHA")
node "$TOOL" check "${ARGS[@]}"
```

涉及 OOD 的命令按需单独执行。`install`、`upgrade`、`publish`、`share`、`revoke` 五条写入命令必须带 `--apply`，其他命令拒绝该参数。`plan` 会登录和暂存包，可能产生临时对象。仅做离线验证时停在 `check`。

| 目标 | 命令 | 影响和验收 |
|---|---|---|
| 预检 | `node "$TOOL" plan "${ARGS[@]}"` | 登录，暂存并取得安装计划，可能产生临时对象，不提交安装。先看计划用途和权限 |
| 首装 | `node "$TOOL" install "${ARGS[@]}" --apply` | 仅接受首次安装或已满足。已存在但需要升级时退出 |
| 升级 | `node "$TOOL" upgrade "${ARGS[@]}" --apply` | 只升级已有实例，保持现有权限。找不到实例时退出 |
| 复查安装 | `node "$TOOL" status "${ARGS[@]}"` | 登录，单次回读并核对目标包、运行版本、状态、权限与可选探针 |
| 查询货架 | `node "$TOOL" published "${ARGS[@]}"` | 登录，查询目标版本，存在时回读身份、内容与登记状态 |
| 上架 | `node "$TOOL" publish "${ARGS[@]}" --apply` | 核对后上架并回读。要求只补缺时先查 `published`，仅当 `onShelf` 为 false 才执行。支持登记的系统可通过再次上架同一包补登记。不会创建分享 |
| 查询原生链接 | `node "$TOOL" links "${ARGS[@]}"` | 仅列出该版 `share_id`、状态与时间，隐藏 URL。不会查询 Documents 分享 |
| 货架分享 | `node "$TOOL" share "${ARGS[@]}" --days 1 --apply` | 仅处理已上架的同一包。期限选 `1`、`7` 或 `30` 天，省略时为 7 天。复用不续期 |
| 撤销原生链接 | `node "$TOOL" revoke "${ARGS[@]}" --share-id "$ID" --apply` | `ID` 取自 `links`，只操作一条指定链接并回读状态。已过期或停止时返回 `revoked: false` |
| 旧版文件分享 | `node "$TOOL" share "${ARGS[@]}" --via documents --apply` | 把已核对的货架包保存到个人 Documents 并分享，最长七天。不接收 `--days` |
| 访客下载复验 | `node "$TOOL" verify "${ARGS[@]}" --receipt "$RECEIPT"` | 将 `RECEIPT` 设为上次成功返回的 `receipt` 路径。无需登录，实际访问分享页并下载，可能产生下载记录。只核对链接与文件，不重新查询 App DID |

### 选择登录方式

`check` 和 `verify` 无需登录，后者会访问分享站点。以下选项只用于其他命令。身份选择逐次生效，预检和执行时请传同一选项。

| 选项 | 适用情形 | 凭据与操作范围 |
|---|---|---|
| `--auth temporary` | 默认，沿用原工具 | 隐藏输入一次，直接申请 600 秒的 Control Panel 管理员会话。查询也会申请管理员权限 |
| `--auth password` | 新版优先用来查看计划 | 普通 Control Panel 登录。实际提交安装、升级、上架、原生创建或撤销时再次隐藏输入，申请 180 秒管理员会话。查询、同包跳过和复用链接无需二次输入。结束时用刷新令牌注销普通会话 |
| `--auth identity` | 已有管理员 CLI 私钥身份 | 向本机 CLI 显式传 `--identity <owner>`，核对 `buckycli`、用户身份和 `assertion`。适用 `plan`、`status`、`install`、`upgrade`、`published` 和 `publish`。当前工具的分享管理直接使用 Control Panel 会话，不接受此选项 |

密码仅在本机交互终端输入。工具不导入私钥，不读取默认 CLI 会话或尝试设备身份。`--apply` 表达操作意图，CLI 的 `--yes` 也只确认操作，两者均无法提供管理员权限。旧 CLI 若缺少用户、目标类型或认证字段，普通密码及私钥模式可能无法确认身份。先核对配套 CLI 和 SDK。

### 首装与升级

先用 `node "$TOOL" plan "${ARGS[@]}" --auth password` 查看计划。重点看 `preflight.actor` 中的 `kind`、`owner_user_id`、`needs_password`，以及 `preflight.blockers`。`plan` 即使收到阻断项也会返回报告，自动化任务请判断 `preflight.state`。首次安装时合并 `app fetch` 与最终 `app install --dry-run` 两次预检的阻断项。身份或确认要求在两步之间变化时停止。

| `preflight.state` | 含义与处理 |
|---|---|
| `clear` | 平台报告调用身份且没有阻断项。提交前还要核对身份和操作范围 |
| `confirmation` | 平台要求再次输入密码。用普通密码模式在实际写入时确认 |
| `blocked` | 身份为 `none` 或存在阻断项。`session_not_allowed` 需换可提交的用户会话，`admin_required` 需管理员，`password_required` 需所有者介入。`version_rejected` 要核对版本。未知阻断码也不提交 |
| `unreported` | 旧接口没有提供身份。两步均无预检字段时 `actor` 和 `blockers` 都为 `null`。沿用原包、实例和权限核对，最终授权由平台判断。不能据此判断身份已获准 |

`plan`、`install` 和 `upgrade` 各自重新预检。遇到 `PLAN_REQUIRED` 才为首装生成计划。核对 DID、目标账号及实例、版本、AppDoc ID、包摘要、用途与授权。`plan` 保留平台返回的计划类型。已安装实例即使内容完全相同，预检也可能返回 `UPGRADE`。工具在 `SATISFIED` 或已安装的版本、实例、AppDoc 和包摘要匹配时报告 `alreadyInstalled: true`，跳过安装提交。`install` 和 `upgrade` 仍检查就绪情况。升级出现新权限时不会自动批准。

安装命令等待 CLI 任务完成，再最多检查 24 次，每次间隔 4 秒，另计每次请求时间。需要运行中的版本、目标摘要、详情和生效权限一致。配置探针后还需 HTTPS 访问符合预期。探针通过本机 443 访问，使用应用域名做 TLS 校验，正文只检查开头约 1 MiB。登录跳转与升级后业务数据恢复另做应用验收。

### 上架与分享

`published`、`publish`、`share`、`links` 和 `revoke` 按应用与版本查找唯一货架记录。校验发布者、签名者、包摘要、AppDoc 和内容 ID。`publish` 中的 `submitted` 表示是否发出了上架请求。平台提供 `already_published` 时，工具用 `alreadyPublished` 表示是否复用了货架记录。补登记可能同时返回 `submitted: true` 和 `alreadyPublished: true`。链接是否复用另看 `link.reused`。

若解析器明确报告未登记且货架没有声称已登记，默认回报 `missing`。若要求验签、货架声称已登记、或已有文档与包不一致，则验证失败会中止后续步骤。`verified` 表示本机信任的 OOD 公开密钥验证了这份 AppDoc，有别于包内作者签名。

**货架原生分享**使用 `apps.shelf.share.list/create/revoke`。工具从已核对的货架记录取得 `content_id`，不把包复制到 Documents。`links` 和 `revoke` 只核对该版本的记录，不要求当前 App DID 仍指向旧版本。`share` 仍执行 App DID 检查。若当前登记指向其他版本，不能据此为旧版新建或复用链接。

1. 没有有效链接时按授权天数创建并回读。只有一条时检查剩余期限不得超过请求上限，保留原截止时间。多条有效链接时退出，先用 `links` 核对。
2. 以访客身份请求分享页及其 `/meta`，要求单文件、允许下载、无密码，确认文件名、大小与期限，并将 `install` 中的来源 Zone、应用 ID、版本、内容 ID、AppDoc ID、摘要和大小与目标逐项对照。
3. 从 `/d?download=1` 下载并流式校验。`verify` 对原生回执重复以上访客检查。此操作不登录接收方，不安装应用。
4. 撤销时先按版本列出链接。仅对指定的有效编号提交一次，收到成功响应后再确认该编号为 `stopped` 且 URL 已移除。撤销不影响已下载的副本。

**旧版 Documents 分享**先核对文件服务身份和分享域名。没有同名文件时，优先导入货架对象，不支持导入或找不到对象时才尝试上传本地副本。不覆盖同名错包。旧回执未记录 `via` 时仍可按文件分享复验。旧链接需在“我的内容”管理。

两种方式的下载预期来源为 `https://share.<zone>`，不发送管理员凭据、不跟随重定向。分享页和下载均须返回 200，下载字节数及 SHA-256 必须与包一致。

成功结果含可直接使用的链接和 `receipt` 路径。回执写到**调用时工作目录**下的 `.local/share-<随机标识>.json`，文件权限为 0600。标准输出也包含分享链接，不要将其提交、粘贴到公开日志或交给未获授权的接收者。

## 错误恢复

- 同版本内容不同或版本被拒绝时回到应用项目升版并重新构建，重新核准摘要。工具不修改应用版本、锁文件或原包。
- 出现超时或结果未知时，按操作查 `status`、`published`、`links` 或系统的“我的内容”。创建回执丢失且编号未知时不自动重试或撤销。任务可能已完成，切勿盲目重试、卸载或删除用户数据。
- 取得新编号后，若发现并发创建、回读不符、访客校验或回执保存失败，工具尝试停止本次新链接。原生分享会用本次写入的短期会话尝试撤销并回读。停止结果不明确时请立即人工核查。既有链接保持原样。已复制的文件、已经完成的上架或安装不会因此撤销。

## 环境和验证范围

- 在线命令面向本机 OOD。通过 `BUCKYOS_ROOT`（默认 `/opt/buckyos`）定位 CLI、网关信息和公开设备身份。可用 `BUCKYOS_CLI` 与 `BUCKYOS_TOOL_ROOT` 配置可信工具路径。SDK 从工具分发目录的 `dist/node.mjs` 动态加载。
- 登录前匹配本机 Zone，管理请求限定为 `127.0.0.1:3180`。CLI 子进程隔离用户默认配置与环境会话。临时会话文件权限为 0600，正常退出时删除临时目录。短期管理员令牌到期失效。普通会话注销未确认时退出码为非零，已完成的写入可能仍有效。强制结束进程可能留下临时文件。
- 在 Cookbook 根目录运行 `node --test tests/pikg*.test.mjs`。测试使用合成包和模拟服务，覆盖[安装与预检](../../tests/pikg-delivery.test.mjs)、[登录与确认](../../tests/pikg-runtime.test.mjs)、[上架与文件分享](../../tests/pikg-share.test.mjs)和[原生分享](../../tests/pikg-shelf-links.test.mjs)。无需配置真实身份。
- 2026-12-18 使用原固定摘要，离线复查五子棋 0.11.0、Binder 0.1.14 两个本地包。另用合成包、模拟 BuckyOS CLI 和本机 WebSDK，在拦截全部请求的隔离环境串行运行工具的 11 个命令。验证普通登录和二次确认、10 次普通会话注销、0600 回执、逐次清理临时目录、分享复用以及撤销后原回执访问失败。模拟结果只说明工具按预期处理相应响应，未连接新版服务。

## 新版 OOD 验收

1. 更新 OOD 后记录系统构建、CLI 和 WebSDK 版本。每个应用分别固定 `CFG` 与 `SHA`，执行 `check`。用 `--auth password` 执行 `plan`、`status`，核对 `actor`、阻断项、同包判断、原权限和探针。已有管理员私钥时可另用 `--auth identity` 执行 `plan`，比较同包是否得到 `cli` 身份。不要为测试创建私钥。
2. 先查 `published` 和 `links`，记录当前版本、签名结果及已有编号。缺少货架记录时，只有在获准上架后才执行 `publish`。核对登记时可启用 `requireAppDid`。同包已上架也可能尚未登记。
3. 获准对外分享后，选择没有有效原生链接的测试版本，用 `--auth password --days 1 --apply` 执行 `share`。保存私有回执并匿名 `verify`。重复分享应复用原编号、保持原截止时间，且不写 Documents。已有链接超出一天时停下核对，不要擅自延长期限或撤销既有链接。
4. 仅在获准清理时撤销本次新编号。再查 `links` 确认为 `stopped`，匿名 `verify` 应失败。单独记录接收端能否打开安装页。首装、跨版本升级、数据迁移和接收端安装另行验证。

## 两款应用的 OOD 实测

以下是旧版 Documents 分享记录，未覆盖原生链接。2026-12-17，Node.js 24.22.0，CLI / WebSDK 0.7.223，Control Panel [ae3307d7e56e](https://github.com/buckyos/buckyos/blob/ae3307d7e56e65859e488031af06773d1ef24f19/src/frame/control_panel/src/app_shelf.rs)。在同一台已安装两款应用的 OOD 上，用一次短会话依次调用工具。限制安装命令只能预检。下表为完整通过的一轮，耗时是单次测量，包含 CLI 启动与网络请求。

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

# 静态应用的离线更新

[返回工具清单](../README.md) · [Binder 0.1.16 的实机记录](../../apps/binder/README.md#离线更新与另一台设备读取) · [开发 SKILL](../../skills/buckyos-offline-update/SKILL.md) · [业务存档与换机同步](../../recipes/zone-data-sync.md)

适合把静态入口和资源部署在同一 HTTPS 目录的应用。构建时按成品字节生成 `sw.js`。页面提示有更新，用户可以推迟，或在保存成功后切换。适用于无框架页面，也可在 React 等框架的生命周期中注册。只处理静态版本，业务数据、登录、跨设备同步和迁移仍由应用管理。

## 五分钟离线演示

从 Cookbook 根目录执行，使用 Node.js 24 与本机临时目录。无需 SDK、OOD 或用户凭据。配置文件放在分发目录外。

```bash
demo=$(mktemp -d)
cp -R tools/offline-update/examples/web "$demo/dist"
cp tools/offline-update/client.mjs "$demo/dist/"
cp tools/offline-update/examples/offline.json "$demo/offline.json"
node tools/offline-update/cli.mjs build "$demo/dist" "$demo/offline.json"
node tools/offline-update/cli.mjs check "$demo/dist" "$demo/offline.json"
node --test tests/offline-update.test.mjs tests/offline-client.test.mjs
```

两条命令输出相同的 `app`、`version`、`files` 和 `build`。示例是 `draft-demo` 用 3 个文件构建的 1.0.0。`build` 是清单和 Worker 模板的 SHA-256。`check` 只读，资源、配置、模板或生成结果发生漂移会以非零状态退出。可以先在临时目录修改 `main.js`，观察 `check` 失败，再运行 `build`。

要手动试用，用已有的静态服务器在固定的本机回环端口提供 `$demo/dist`，让 `.mjs` 以 JavaScript 类型返回。用全新浏览器配置打开根地址，填一段合成草稿。保持页面，修改临时目录的配置版本和 `index.html` 中的标题为 `1.0.1`，重新执行 `build`。点「检查更新」，尝试推迟、模拟冲突、再打开一个窗口、关闭它后保存并更新。检查新标题和草稿，再断网重载。仅清理此次演示的临时目录和浏览器配置。

## 接入项目

1. 先查已有的 Service Worker、PWA 插件与注册范围。每个应用使用固定的 `app` 短名和独立目录，避免重叠控制范围。旧 Worker 不支持消息协议时，需先保护草稿并验证关闭所有旧窗口再打开的路径。
2. 把 [client.mjs](client.mjs) 随应用打包或复制到静态目录。将 [示例配置](examples/offline.json) 换成实际名称、版本和资源。`files` 必须明确列出 `index.html` 和离线运行需要的所有成品，包括字体、拆分脚本和懒加载资源。路径相对静态根目录，使用字母、数字、点、短横线、下划线及目录分隔符。排除符号链接、隐藏文件、映射文件、查询参数、用户内容和 Worker 自身。工具不扫描目录、不推断资源是否公开。
3. 在所有会改写文件的步骤结束后调用 [构建函数](build.mjs) `await buildOffline(dist, { app, version, files })`，或运行上面的 CLI。`build` 只写 `<dist>/sw.js`，拒绝覆盖其他应用或手写的同名文件。CI 在打包前用 `check` 复核。通过 [PIKG 交付](../pikg-delivery/README.md) 时保留原始静态字节。摘要用于检测不一致，包签名和发布身份仍需单独核对。
4. 参考[可运行页面](examples/web/main.js)接入更新栏。以下函数名代表应用已有的 UI 和存储操作。版本来自构建时的应用元数据，候选版本来自等待中的 Worker。

```js
import { watchOfflineUpdates } from "./client.mjs"

const updates = await watchOfflineUpdates({
  app: "draft-demo",
  scope: "./",
  async prepare({ signal }) {
    await saveQueue.flush({ signal })
    return !signal.aborted && editor.isDurable() && !editor.hasConflict()
  },
  onChange({ version, applying, deferred, error }) {
    editor.setReadOnly(applying)
    renderUpdate({ version, visible: Boolean(version) && !deferred, applying, error })
  }
})
```

调用方捕获注册失败，保留在线编辑和正常保存。接线时将三个按钮分别绑定到 `updates.check`、`updates.defer`、`updates.apply`。页面组件卸载时调用 `updates.dispose()`，不会注销 Worker。手动检查会重新展示推迟的更新。聚焦、重新可见或恢复联网时，后台检查间隔至少 60 秒。注册使用 `updateViaCache: "none"`。

| 阶段 | 必须由应用决定 | 工具执行 |
|---|---|---|
| 保存 | 同步暂停编辑和后台写入，核对身份。按需等待本机持久化、远端版本和冲突状态 | `prepare({signal})` 仅返回 `true` 才继续。限时 15 秒，超时触发中止信号。不会强行撤销已发送的业务请求 |
| 确认 | 显示目标版本、推迟和重试入口，避免用户重复提交 | 最多再等 15 秒复查部署，确认仍是同一等待对象且无其他安装。消息限时 5 秒 |
| 切换 | 显示失败原因并允许继续编辑。普通自动保存应覆盖自然关闭和崩溃 | 检查缺项并按摘要补取，确认作用域内只有发起窗口。激活并取得控制后才重载一次，等待上限 8 秒 |
| 回退 | 确认业务数据可由旧版读取，按需备份 | 接受版本号降低的有效构建。不会执行数据回滚或 OOD 降级 |

`onChange` 的 `error` 为空表示没有当前错误。`save` 表示保存未获明确确认，`busy` 表示还有其他窗口或发起者已经变化，`incomplete` 表示安装或补取失败，`changed` 表示候选失效，`offline` 与 `unavailable` 分别提示离线和暂时无法确认。`apply()` 在未完成切换时返回 `false`。若激活请求已经发出，超时不代表浏览器一定没有接管。

## 资源边界

- [Worker](worker.js) 用匿名请求、拒绝重定向和逐文件完整性摘要批量预取。静态文件要能匿名读取。需要登录才能取得的 HTML、SSO 回调、API、带身份的图片、对象和草稿都不应列入清单。HTTP 200 返回错误的正文也会阻止安装。
- 只匹配完整 URL 的 GET，目录导航映射到 `index.html`。带参数、授权头、Range 和清单以外的请求直接交给浏览器。只查当前应用、作用域和构建的缓存，缺失时走网络，不动态缓存返回值。没有通用 SPA 路由兜底。缓存不能充当登录或访问控制。
- 通用版对受控入口和资源都优先读取当前缓存，使第二个窗口在正常等待期间使用同一版。Binder 0.1.16 的入口导航优先联网，且检查全部同源窗口。这里仅检查当前作用域。窗口检查是瞬时观察，不能锁住其他设备、进程或正在新开的页面。
- 仅激活时回收本工具、本应用和本作用域的旧静态缓存，不清空 IndexedDB 或业务存储。浏览器在所有旧窗口关闭后可自然激活等待版，不会调用页面的 `prepare`。常规编辑仍要独立保存。浏览器清理站点存储或首次安装未完成时，离线启动没有保证。

## 浏览器复测

默认 `node --test` 使用 Node 内置模块。若应用已有 Playwright，可在应用的测试进程里把已启动的 Chromium 浏览器传给[回环验证](examples/probe.mjs)。例如从能解析 Playwright 的项目执行，替换导入路径。

```js
import { chromium } from "playwright"
import { probeOfflineUpdates } from "../buckyos-app-cookbook/tools/offline-update/examples/probe.mjs"

const browser = await chromium.launch()
try {
  console.log(await probeOfflineUpdates(browser))
} finally {
  await browser.close()
}
```

该函数只在回环地址提供合成站点，创建独立浏览器上下文，结束后关闭上下文和服务并清理临时目录。Chromium 156 已覆盖离线重开、错误的 HTTP 200、确认前服务端撤回新版、推迟、模拟冲突、其他窗口占用、待更新缓存缺件和重试、1.0.0 → 1.0.1 → 1.0.0 及草稿保留。回到当前构建时不重复提示，判定依据是构建摘要。接入应用后仍需换成自己的 UI 和实际保存流程验证。该工具尚未在真实 OOD 取代 Binder 的实现。

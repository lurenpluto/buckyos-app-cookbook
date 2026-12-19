---
name: buckyos-offline-update
description: 为 BuckyOS 静态网页应用接入或排查离线启动、Service Worker 预缓存、升级后仍用旧版、草稿保护、等待接管和多窗口更新。适用于 PIKG 构建前校验、离线应用升级与回滚测试，以及区分网关缓存、浏览器版本和跨设备数据同步。仅做交付或桶数据迁移时使用对应流程。
---

# BuckyOS 离线应用更新

先记录三个事实。哪个版本已部署，当前窗口实际运行哪个版本，业务数据最后保存到哪里。缺证据时明确标为未知。

## 定位接入点

- 在应用中找静态目录、入口和版本的来源、打包顺序、已有 Worker 注册地址与 scope、是否有框架自动生成 Worker。按最终分发字节校验。保留已有 Worker 的升级路径，同一作用域只由一套逻辑负责。
- 找出输入、自动保存、后台写入、未决冲突、退出和身份切换入口。画清“本地已持久化”和“远端已确认”的界限。由应用确定哪一个条件允许重载。持久化键应隔离用户、Zone 和库。
- 若能访问 Cookbook，定位 `tools/offline-update/README.md`、`client.mjs`、`examples/offline.json` 和 `examples/web/main.js`。若只有本手册，先查应用中等价的构建、等待、保存和接管逻辑，不假定已安装命令。

## 构建与接管

1. 只列出匿名可读、没有用户内容的静态成品。只缓存精确路径的 GET。排除凭据、参数、SSO、API、对象和笔记。清理只限本应用、本作用域旧版静态缓存。禁止通过清空全部站点数据来升级。
2. 将浏览器模块 `client.mjs` 打进应用或随静态文件发布。生成 `{"app":"draft-demo","version":"1.0.0","files":["index.html","main.js","client.mjs"]}` 形式的配置，替换成目标应用值，补齐实际资源。先在临时静态目录演练。从 Cookbook 根目录运行 `node tools/offline-update/cli.mjs build <目录> <配置.json>` 和 `node tools/offline-update/cli.mjs check <目录> <配置.json>`。前者写入 `sw.js`，后者只读。之后再打包，不能对已签名包就地改字节。
3. 在生产入口调用 `await watchOfflineUpdates({ app, scope, prepare, onChange })`。展示运行版本及候选版本。将检查、稍后、保存并更新分别绑定到 `check()`、`defer()`、`apply()`。卸载时 `dispose()`。首次安装、自动检查和单独的 `controllerchange` 都不应强制重载。
4. 在 `applying` 为真时同步锁住所有编辑入口。`prepare({signal})` 排空保存队列，核对身份、草稿及业务要求的远端回执，处理冲突。仅明确安全时返回 `true`。超时和取消要防止迟到回执覆盖新编辑。关闭所有窗口可能导致浏览器自然激活新版本，日常保存不能只靠更新按钮。
5. 核对等待中的同一构建、资源完整性和同作用域窗口。只在用户确认的目标已激活且取得控制后重载一次。无法确认时恢复编辑，保留草稿，给出重试路径。兼容性未知时不执行真实降级。

## 验证与交付

- 在 Cookbook 运行 `node --test tests/offline-update.test.mjs tests/offline-client.test.mjs`。若已有 Playwright 浏览器，用 `tools/offline-update/examples/probe.mjs` 导出的 `probeOfflineUpdates(browser)` 在独立上下文验证合成站点。
- 在目标应用另验旧窗口编辑、推迟、冲突、保存失败、另一个窗口占用、资源缺失或错误的 HTTP 200、部署再次变化、离线刷新、恢复联网与版本回退。单独核对迁移前后的真实存储格式及向后可读性。
- 对已授权的 OOD，先比较包和 AppDoc、网关静态字节与清单，再看浏览器活动控制器、等待版本、缓存和业务回执。请求条数和首末间隔只能说明观察到的流量，无法证明写入成功、逐次延迟或已切换版本。报告中去掉身份、链接参数、令牌、对象 ID 与正文。
- 分别列出离线测试、浏览器回环和实机证据。仅在用户授权范围内操作 OOD，交付命令和测试授权另行核对。

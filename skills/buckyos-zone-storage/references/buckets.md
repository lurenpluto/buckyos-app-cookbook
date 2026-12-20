# WebSDK 对照和两关星级示例

[返回手册](../SKILL.md) · [条件提交源码](stars.mjs)

按 WebSDK 0.7.233 核对过接口。代码分为 AppDoc 片段、浏览器接入示意和一份可单测的业务函数。接入目标应用时核对实际打包版本、权限和身份来源。无需为这个示例安装新的依赖。

## 在 AppDoc 声明

合入现有 `app.json` 的 `service_config_tips`。只做个人存档就删去 `postcards`。8 MiB 是样例总额，3 MiB 是临时桶的单桶限制，两者不能相加。按实际保存量、历史版本和平台上限核定。

```json
{
  "service_config_tips": {
    "storage_quota_mib": 8,
    "buckets": {
      "saves": { "kind": "data", "data_policy": "app_data", "versioning": false },
      "postcards": { "kind": "data", "data_policy": "temp", "versioning": false, "quota_mib": 3, "default_ttl_days": 7 }
    }
  }
}
```

应用数据与临时数据需要声明总配额。`app_data` 适合随应用管理的持久存档，卸载时可选保留或删除。`temp` 用于可过期副本。`versioning: false` 关闭历史保留，读取当前版本和条件写仍可用。更新声明后要确认目标安装规格已经生效。

## 建立本次会话的存档分区

下面采用 SDK 包导入。使用随 PIKG 分发的浏览器模块时按工程实际入口导入。`appId` 指完整应用 ID，例如合成的 `puzzle.example.bns.did`。在应用启动时初始化一次。

```js
import { bucket, buckyos } from "buckyos"
import { syncStars } from "./stars.mjs"

const appId = "puzzle.example.bns.did"
await buckyos.initBuckyOS(appId)

async function openPlayer(readPrincipal) {
  const current = async () => {
    const account = await buckyos.getAccountInfo()
    const zone = buckyos.getZoneHostName()
    const p = await readPrincipal()
    if (!zone || !account?.user_id || p?.kind !== "account" || p.restricted !== false ||
        !p.did || p.zone_host !== zone || p.user_id !== account.user_id) throw Error("identity-pending")
    return { scope: JSON.stringify([zone, appId, p.user_id, p.did]), userId: p.user_id }
  }
  const { scope, userId } = await current()
  return {
    scope,
    bucketId: bucket.userBucketId(appId, userId, "saves"),
    client: buckyos.getBucketClient(),
    isCurrent: async () => (await current()).scope === scope,
  }
}
```

`readPrincipal` 是应用提供的身份检查函数，须与本次会话绑定。只有应用允许的本区账号才能进入这个分区。此版 SDK 的 `getAccountInfo()` 可能返回空，且没有完整的主体种类、限制状态和 DID。不要打印整个返回值，其中可能含会话令牌。

月亮面包房的一个适配方式是同源 `POST /sso_refresh`，使用 `credentials: "include"`、`cache: "no-store"`、`redirect: "error"` 和超时，检查成功响应中的 `identity`。这是特定部署的适配点，先核对所在网关。接入时让应用会话管理层负责续期、失效和切换通知。不要把刷新请求放进每次字段比较，也不能永远返回首次登录的旧身份。账号变化时取消旧任务，过期回调在写本机记录或更新 UI 前再核对会话代次。最终访问控制由服务端执行。

## 从本机快照提交一次

`syncStars` 只演示两关、无重置、单调递增的分数。调用者在确认身份后按 `player.scope` 取出本机持久化快照。下面这份结构表示一台此前未确认过远端版本、已在本机取得 2 星的设备。

```js
const player = await openPlayer(readPrincipal)
const local = { schema: 1, scope: player.scope, stars: { grove: 2, harbor: 0 } }
const result = await syncStars({ ...player, local, lastVersion: null })
```

实际应用需保存最近确认的 `result.version`，再次同步时传回 `lastVersion`。不能固定传 `null`。将 `result.doc` 与本机当前修改序号核对后再落盘。仅当快照仍是最新时才能清掉待上传状态。`wrote: false` 表示无需本次写入，可能已经从另一端读到更新。没有任何进度且远端也为空时版本为 `null`。

[stars.mjs](stars.mjs) 的关键约定如下。

- 从 `client.fetchObject(bucketId, key)` 的同一个完整响应读取 `x-bucky-version` 和 JSON。严格核对格式、归属、星级范围、版本和大小。示例限制为 4 KiB。较大文件要在流式读取中控制实际字节数。
- 首写传 `if_none_match: "*"`，更新传 `if_version: version`，都用 `client.putBytes`。冲突最多尝试三轮，每次重新读取。校验返回的 `bucket_id`、`key`、`obj_id` 和 `version`。
- 任何异常都保留本机待提交数据。疑似已写入时先读后比对。已确认的 key 消失时抛出 `remote-missing`。若所有本机信息都被清空，识别主动重置还需要远端代次或删除记录。
- 示例只处理一次同步，尚需接入本机持久化、标签页并发控制、会话变化、超时、自动重试调度和 UI。不得套用到可删除草稿、整局棋盘和余额。

## 同区分享一张练习题

下面是已确认同区收件人后的接口顺序，仅用于核对参数。实际调用会写入并授权，须由用户明确触发。使用支持桶管理 RPC 的 `buckyos.getBucketClient()`，仅能读写 HTTP 数据的客户端不够。两端都在各自的普通应用会话中操作。

1. 发送方验证接收人、题目规则和大小，剔除私档、聊天和模型输入。生成 `prefix = "letters/" + recipientId + "/" + randomId + "/"`。接收人使用校验过的本区用户 ID。随机 ID 每次发送生成一次，重试同一次发送时复用。保留末尾斜杠。
2. 在 `bucket.userBucketId(appId, senderId, "postcards")` 下将 `prefix + "card.json"` 作为 key。用 `client.putBytes` 首写，传 `if_none_match: "*"`、`contentType: "application/json"` 和 `expiresAt`。到期时间为绝对毫秒时间戳。回执丢失先读回核对完整内容。
3. 确认副本写入后，发送方执行下列调用。只有确实要列出收件箱的场景才加 `list`。接收端若已安全取得完整路径，优先尝试单独 `read` 并核对实际权限。

```js
const receipt = await client.grant(ownPostcardsBucketId, {
  grantee: { kind: "user", id: recipientId },
  prefix,
  actions: ["list", "read"],
  expires_at: expiresAt,
})
const grants = await client.listGrants(ownPostcardsBucketId)
```

4. 核对回执与列表中的授权 ID、桶、接收人、前缀、动作和期限。授权结果未知先查列表，不重复扩大授权。接收者用自己的会话读取发送方的公开给自己的那个 key，仍需验证正文。第三人、相邻目录、私档和写入应被拒绝。
5. 撤回时用 `client.revoke(receipt.grant_id)`，重新列出确认没有其他等效授权，再测接收端实际读取失败。若还要清理临时文件，核对当前 ETag 后条件删除。写入与授权是两步，授权失败也要处理已写副本。失效和撤销都无法抹掉已经下载的副本。

上述模式参考临时桶。`documents` 的授权管理边界不同。BuckyOS `1e63605` 的[服务端测试](https://github.com/buckyos/buckyos/blob/1e636054e5b2920d60459bff6b56765c270a3437/src/frame/nfs_server/tests/bucket.rs)中，应用会话给用户文档桶加授权会被拒绝，用户本人通过系统界面可以管理。不要用管理员凭据代替真实应用会话做可用性验收。

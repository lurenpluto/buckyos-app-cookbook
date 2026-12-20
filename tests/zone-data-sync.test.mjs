import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { syncStars } from "../skills/buckyos-zone-storage/references/stars.mjs"

const bucketId = "user/puzzle.example.bns.did/player/saves"
const scope = JSON.stringify(["lab.test", "puzzle.example.bns.did", "player", "subject-1"])
const save = (grove, harbor) => ({ schema: 1, scope, stars: { grove, harbor } })
const stale = () => Object.assign(Error("stale"), { status: 412 })

function memory() {
  return {
    doc: null, version: 0, attempts: [], reads: 0,
    async fetchObject(id, key) {
      assert.equal(id, bucketId)
      assert.equal(key, "journey/stars-v1.json")
      this.reads++
      if (!this.doc) throw Object.assign(Error("missing"), { code: "no_such_key" })
      return new Response(JSON.stringify(this.doc), { headers: { "x-bucky-version": this.version } })
    },
    async putBytes(id, key, raw, options) {
      assert.equal(id, bucketId)
      assert.equal(key, "journey/stars-v1.json")
      const { contentType, ...condition } = options
      assert.equal(contentType, "application/json")
      this.attempts.push(condition)
      if (this.doc ? condition.if_version !== this.version : condition.if_none_match !== "*") throw stale()
      this.doc = JSON.parse(raw)
      this.version++
      return { bucket_id: id, key, version: this.version, obj_id: "synthetic-" + this.version }
    },
  }
}

function run(client, local, lastVersion = null, isCurrent = () => true) {
  return syncStars({ client, bucketId, scope, local, lastVersion, isCurrent })
}

test("空设备不抢建存档，两台设备同时首写后重读合并，第三台从空缓存恢复", async () => {
  const client = memory()
  const empty = save(0, 0)
  assert.deepEqual(await run(client, empty), { doc: empty, version: null, wrote: false })
  assert.deepEqual(client.attempts, [])
  const [a, b] = await Promise.all([run(client, save(2, 0)), run(client, save(0, 3))])
  assert.deepEqual(a, { doc: save(2, 0), version: 1, wrote: true })
  assert.deepEqual(b, { doc: save(2, 3), version: 2, wrote: true })
  assert.deepEqual(await run(client, a.doc, a.version), { ...b, wrote: false })
  assert.deepEqual(await run(client, empty), { ...b, wrote: false })
  assert.deepEqual(client.attempts, [{ if_none_match: "*" }, { if_none_match: "*" }, { if_version: 1 }])
})

test("更新发生竞争，重新计算并使用最新版本，允许版本跳号", async () => {
  const client = memory()
  const a = await run(client, save(1, 1))
  const put = client.putBytes.bind(client)
  client.putBytes = async (...args) => {
    client.doc = save(1, 3)
    client.version = 7
    client.putBytes = put
    return put(...args)
  }
  assert.deepEqual(await run(client, save(3, 1), a.version), { doc: save(3, 3), version: 8, wrote: true })
  assert.deepEqual(client.attempts.slice(1), [{ if_version: 1 }, { if_version: 7 }])
})

test("PUT 已成功但回执丢失，下一轮先读取，无需重写", async () => {
  const client = memory()
  const put = client.putBytes.bind(client)
  client.putBytes = async (...args) => {
    await put(...args)
    throw Error("timeout")
  }
  const local = save(2, 3)
  await assert.rejects(run(client, local), /timeout/)
  assert.deepEqual(await run(client, local), { doc: local, version: 1, wrote: false })
  assert.equal(client.attempts.length, 1)
})

test("旧设备看见已确认的记录消失或版本回退会暂停，避免回填", async () => {
  const client = memory()
  await assert.rejects(run(client, save(3, 0), 7), /remote-missing/)
  client.doc = save(0, 1)
  client.version = 6
  await assert.rejects(run(client, save(3, 0), 7), /invalid-version/)
  assert.deepEqual(client.attempts, [])
})

test("拒绝、无版本、部分响应、坏档、越界、错账号和未来格式都禁止覆盖", async () => {
  const valid = save(1, 1)
  const headers = { "x-bucky-version": "5" }
  for (const result of [
    Object.assign(Error("denied"), { status: 403 }),
    Object.assign(Error("not found"), { status: 404 }),
    null,
    new Response(JSON.stringify(valid)),
    new Response(JSON.stringify(valid), { status: 206, headers }),
    new Response("{", { headers }),
    new Response(" ".repeat(4097), { headers }),
    ...[save(4, 1), { ...valid, scope: "other" }, { ...valid, schema: 2 }, { ...valid, extra: 1 }]
      .map(doc => new Response(JSON.stringify(doc), { headers })),
  ]) {
    const client = memory()
    client.fetchObject = async () => {
      if (result instanceof Error) throw result
      return result
    }
    await assert.rejects(run(client, save(3, 3)))
    assert.deepEqual(client.attempts, [])
  }
})

test("读取途中换号不会写入，提交后换号不向新用户返回旧回执", async () => {
  const client = memory()
  await assert.rejects(run(client, save(3, 3), null, () => !client.reads), /account-changed/)
  assert.deepEqual(client.attempts, [])
  await assert.rejects(run(client, save(3, 3), null, () => !client.version), /account-changed/)
  assert.equal(client.version, 1)
})

test("异常回执和连续冲突都不能报告成功，重试次数有上限", async () => {
  const client = memory()
  client.putBytes = async () => ({ bucket_id: bucketId, key: "journey/stars-v1.json", version: 1 })
  await assert.rejects(run(client, save(1, 1)), /invalid-receipt/)
  client.reads = 0
  client.doc = save(1, 1)
  client.version = 1
  client.putBytes = async () => { throw Object.assign(Error("stale"), { code: "precondition_failed" }) }
  await assert.rejects(run(client, save(2, 2), 1), /busy/)
  assert.equal(client.reads, 3)
})

test("独立手册的 AppDoc 示例分开声明个人存档和限期分享", () => {
  const guide = readFileSync(new URL("../skills/buckyos-zone-storage/references/buckets.md", import.meta.url), "utf8")
  const tips = JSON.parse(guide.match(/```json\n([^]*?)\n```/)[1]).service_config_tips
  assert.equal(tips.buckets.saves.data_policy, "app_data")
  assert.equal(tips.buckets.postcards.data_policy, "temp")
  assert.ok(tips.buckets.postcards.quota_mib < tips.storage_quota_mib)
})

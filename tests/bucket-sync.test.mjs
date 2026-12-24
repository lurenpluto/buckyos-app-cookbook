import test from "node:test"
import assert from "node:assert/strict"
import { createBucketSync } from "../tools/bucket-sync/index.mjs"
import { device, zone } from "../tools/bucket-sync/examples/memory.mjs"
import { stars } from "../tools/bucket-sync/examples/stars.mjs"

const { key } = stars
const appId = "puzzle.example.bns.did"
const bucketName = "saves"
const slot = "user/" + appId + "/alice/saves/" + key
const score = (grove, harbor = 0) => ({ schema: 1, grove, harbor })
const options = { appId, bucketName, records: [stars], autoSave: false }

async function start(t, server, overrides = {}) {
  const sync = createBucketSync({ ...options, ...device(), connect: server.connect, ...overrides })
  t.after(() => sync.stop())
  await sync.start()
  return sync
}

const puts = server => server.calls.filter(call => call.method === "PUT")
const report = sync => sync.diagnostics().records[0]

test("并发首写和更新均按最新版本重算，空设备只读，干净记录可按版本探测", async t => {
  const server = zone()
  const a = await start(t, server)
  const b = await start(t, server)
  assert.equal(a.view(key).status, "empty")
  assert.equal(puts(server).length, 0)
  await a.view(key).save(score(1))
  await b.view(key).save(score(0, 2))
  await Promise.all([a.refresh(), b.refresh()])
  assert.equal(a.diagnostics().conflicts + b.diagnostics().conflicts, 1)
  assert.deepEqual(puts(server).map(call => call.if_version ?? call.if_none_match), ["*", "*", 1])
  await Promise.all([a.refresh(), b.refresh()])
  assert.deepEqual(a.view(key).value, score(1, 2))
  const c = await start(t, server, { records: [{ ...stars, probe: true }] })
  const n = server.calls.length
  await c.refresh()
  assert.deepEqual(server.calls.slice(n).map(call => call.range), ["bytes=0-0"])
  await a.view(key).save(score(2, 2))
  await b.view(key).save(score(1, 3))
  await Promise.all([a.refresh(), b.refresh()])
  assert.deepEqual(puts(server).slice(-3).map(call => call.if_version), [2, 2, 3])
  await c.refresh()
  assert.deepEqual(server.calls.slice(-2).map(call => call.range), ["bytes=0-0", undefined])
  assert.deepEqual(c.view(key).value, score(2, 3))
  assert.equal(report(c).version, 4)
})

test("编辑型记录交给应用三方合并，冲突保留本地及远端，其他键可独立同步", async t => {
  const server = zone()
  let compared
  const notes = {
    key: "notes/doc.json",
    validate: doc => typeof doc.title === "string",
    merge(input) {
      compared = input
      return input.base.title === input.remote.title ? input.local : null
    },
  }
  const a = await start(t, server, { records: [notes, stars] })
  await a.view(notes.key).save({ title: "one" })
  await a.refresh()
  const b = await start(t, server, { records: [notes] })
  await b.view(notes.key).save({ title: "two" })
  await b.refresh()
  await a.view(notes.key).save({ title: "three" })
  await a.view(key).save(score(3))
  await a.refresh()
  assert.deepEqual(compared, { base: { title: "one" }, local: { title: "three" }, remote: { title: "two" } })
  assert.equal(a.view(notes.key).status, "conflict")
  assert.deepEqual(a.view(notes.key).value, { title: "three" })
  assert.deepEqual(b.view(notes.key).value, { title: "two" })
  assert.equal(a.view(key).status, "synced")
  assert.equal(puts(server).length, 3)
})

test("断网修改在重启后保留，首次 PUT 丢回执只读回对账", async t => {
  const local = device(), server = zone()
  const a = await start(t, server, local)
  const fetch = server.client.fetchObject
  server.client.fetchObject = async () => { throw Error("private-data") }
  await a.view(key).save(score(2))
  await a.refresh()
  assert.equal(report(a).status, "offline")
  a.stop()
  server.client.fetchObject = fetch
  const put = server.client.putBytes
  server.client.putBytes = async (...args) => {
    await put(...args)
    throw Error("private-data")
  }
  const b = await start(t, server, local)
  assert.deepEqual(b.view(key).value, score(2))
  assert.equal(report(b).dirty, true)
  await b.refresh()
  assert.equal(report(b).status, "unconfirmed")
  b.stop()
  const c = await start(t, server, { ...local, autoSave: true })
  assert.deepEqual(report(c), { version: 1, dirty: false, status: "synced" })
  assert.equal(puts(server).length, 1)
})

test("回执必须匹配桶、键、对象和递增版本，未确认的创建在远端消失后不会重放", async t => {
  for (const invalid of [{ bucket_id: "wrong" }, { key: "wrong" }, { obj_id: "" }, { version: 0 }]) {
    const server = zone()
    const sync = await start(t, server)
    const put = server.client.putBytes
    server.client.putBytes = async (...args) => ({ ...await put(...args), ...invalid })
    await sync.view(key).save(score(1))
    await sync.refresh()
    assert.equal(report(sync).status, "unconfirmed")
    server.objects.clear()
    await sync.refresh()
    assert.equal(report(sync).status, "missing")
    assert.equal(puts(server).length, 1)
  }
})

test("冲突最多四轮，保留草稿和已观察版本，回退与消失都不能覆盖", async t => {
  const server = zone(), local = device()
  const sync = await start(t, server, local)
  await sync.view(key).save(score(3))
  server.objects.set(slot, { version: 8, doc: score(1) })
  server.client.putBytes = async () => { throw Object.assign(Error(), { code: "precondition_failed" }) }
  await sync.refresh()
  assert.equal(sync.diagnostics().conflicts, 4)
  assert.equal(report(sync).status, "busy")
  sync.stop()
  server.objects.get(slot).version = 7
  const again = await start(t, server, { ...local, autoSave: true })
  assert.equal(report(again).status, "rollback")
  assert.equal(again.view(key).restore, undefined)
  server.objects.clear()
  await again.refresh()
  assert.equal(report(again).status, "missing")
  assert.deepEqual(again.view(key).value, score(3))
  assert.equal(again.diagnostics().attempts, 0)
})

test("删除跨重启保护，恢复绑定到确认的内容，远端恢复抢先发生就中止", async t => {
  const server = zone(), local = device()
  const sync = await start(t, server, local)
  await sync.view(key).save(score(1))
  await sync.refresh()
  server.objects.clear()
  sync.stop()
  const again = await start(t, server, local)
  const stale = again.view(key)
  assert.equal(stale.status, "missing")
  await stale.save(score(3))
  await stale.restore()
  assert.equal(report(again).status, "changed")
  assert.equal(server.objects.size, 0)
  await again.refresh()
  const restore = again.view(key).restore
  server.objects.set(slot, { version: 2, doc: score(0, 2) })
  await restore()
  assert.equal(report(again).status, "changed")
  assert.equal(puts(server).length, 1)
  assert.deepEqual(server.objects.get(slot).doc, score(0, 2))
})

test("首写前遇到未知格式，重启后远端已删除，保留草稿直到确认恢复", async context => {
  const server = zone(), local = device()
  const sync = await start(context, server, local)
  await sync.view(key).save(score(2))
  const { bucketId } = await server.connect(options)
  await server.client.putBytes(bucketId, key, JSON.stringify({ ...score(3), schema: 2 }), { if_none_match: "*" })
  await sync.refresh()
  assert.deepEqual(report(sync), { status: "invalid", version: null, dirty: true })
  assert.equal(sync.diagnostics().attempts, 0)
  sync.stop()

  server.objects.delete(slot)
  const again = await start(context, server, { ...local, autoSave: true })
  assert.deepEqual(report(again), { status: "missing", version: null, dirty: true })
  assert.deepEqual(again.view(key).value, score(2))
  assert.equal(again.diagnostics().attempts, 0)
  assert.equal(server.objects.has(slot), false)
  await again.view(key).restore()
  assert.deepEqual(report(again), { status: "synced", version: 2, dirty: false })
  assert.equal(puts(server).at(-1).if_none_match, "*")
  assert.deepEqual(server.objects.get(slot).doc, score(2))
})

test("旧档认领需要显式恢复，恢复时的 412 不转成覆盖更新", async t => {
  const server = zone()
  const sync = await start(t, server)
  await sync.view(key).save(score(3), { imported: true })
  await sync.refresh()
  assert.equal(puts(server).length, 0)
  const put = server.client.putBytes
  server.client.putBytes = async (...args) => {
    await put(args[0], key, JSON.stringify(score(1)), { if_none_match: "*" })
    return put(...args)
  }
  await sync.view(key).restore()
  assert.equal(report(sync).status, "changed")
  assert.deepEqual(server.objects.get(slot).doc, score(1))
  server.objects.clear()
  server.client.putBytes = put
  await sync.refresh()
  await sync.view(key).restore()
  assert.deepEqual(server.objects.get(slot).doc, score(3))
  assert.equal(puts(server).at(-1).if_none_match, "*")
})

test("标签页旧视图不能覆盖新草稿，迟到的写回执不能清除新编辑", async t => {
  const server = zone(), local = device()
  const a = await start(t, server, local), b = await start(t, server, local)
  await a.view(key).save(score(1))
  await assert.rejects(b.view(key).save(score(2)), /changed/)
  const gate = Promise.withResolvers(), sent = Promise.withResolvers()
  const put = server.client.putBytes
  server.client.putBytes = async (...args) => {
    const result = await put(...args)
    sent.resolve()
    await gate.promise
    return result
  }
  const uploading = a.refresh()
  await sent.promise
  await a.view(key).save(score(3))
  gate.resolve()
  await uploading
  assert.equal(report(a).dirty, true)
  assert.deepEqual(a.view(key).value, score(3))
  await a.refresh()
  await b.refresh()
  assert.deepEqual(report(a), { version: 2, status: "synced", dirty: false })
  assert.deepEqual(b.view(key).value, score(3))
})

test("区、用户、主体、应用与桶分别隔离，切换后过期视图失效", async t => {
  const local = device()
  const server = zone()
  const sync = await start(t, server, local)
  const stale = sync.view(key)
  await stale.save(score(3))
  server.identity.user_id = "bob"
  await sync.refresh()
  assert.equal(sync.diagnostics().status, "account-changed")
  assert.equal(sync.view(key), undefined)
  await assert.rejects(stale.save(score(2)), /stopped/)
  for (const patch of [{ user_id: "bob" }, { did: "did:test:other" }, { zone_host: "other.test" },
    { appId: "different.example.bns.did" }, { bucketName: "other" }]) {
    const peer = zone()
    Object.assign(peer.identity, patch)
    const other = await start(t, peer, { ...local, ...patch })
    assert.equal(other.view(key).value, null)
  }
  const original = await start(t, zone(), local)
  assert.deepEqual(original.view(key).value, score(3))
})

test("身份无效拒绝访问，写前换号和中途停止都不能继续提交", async t => {
  for (const patch of [{ restricted: true }, { kind: "anonymous" }, { kind: "external" }, { did: "" }]) {
    const server = zone()
    Object.assign(server.identity, patch)
    const sync = await start(t, server)
    assert.ok(["guest", "denied", "identity"].includes(sync.diagnostics().status))
    assert.equal(server.calls.length, 0)
    assert.equal(sync.view(key), undefined)
  }
  for (const stop of [true, false]) {
    const server = zone()
    const sync = await start(t, server)
    await sync.view(key).save(score(2))
    const fetch = server.client.fetchObject
    server.client.fetchObject = async (...args) => {
      if (stop) sync.stop()
      else server.identity.did = "did:test:other"
      return fetch(...args)
    }
    await sync.refresh()
    assert.equal(sync.view(key), undefined)
    assert.equal(puts(server).length, 0)
    assert.equal(sync.diagnostics().status, stop ? "stopped" : "account-changed")
  }
})

test("响应返回前账号已变化，旧读取和异常版本不能落盘，旧回执不能清掉待核对修改", async t => {
  for (const stage of ["read", "invalid", "write"]) {
    const server = zone(), local = device()
    const sync = await start(t, server, local)
    if (stage === "write") await sync.view(key).save(score(3))
    else server.objects.set(slot, { version: 1, doc: stage === "invalid" ? { schema: 2 } : score(1) })
    const method = stage === "write" ? "putBytes" : "fetchObject"
    const original = server.client[method]
    server.client[method] = async (...args) => {
      const response = await original(...args)
      server.identity.user_id = "bob"
      return response
    }
    const result = await sync.refresh()
    assert.equal(result.status, "account-changed")
    assert.deepEqual(result.records, [])
    assert.equal(sync.view(key), undefined)
    if (stage !== "write") assert.equal(local.items.size, 0)
    else {
      assert.equal(puts(server).length, 1)
      assert.deepEqual(JSON.parse([...local.items.values()][0]).draft, score(3))
      server.identity.user_id = "alice"
      const again = await start(t, server, local)
      assert.equal(again.view(key).status, "synced")
      assert.equal(puts(server).length, 1)
    }
  }
})

test("普通 404、拒绝、非法正文、未知结构、异常版本和超限响应不能当空档", async t => {
  const headers = { "x-bucky-version": "5" }
  const fail = data => { throw Object.assign(Error("private-data"), data) }
  for (const [result, reply] of [
    ["offline", () => fail({ status: 404 })],
    ["denied", () => fail({ code: "no_such_key", status: 403 })],
    ["invalid", () => Response.json(score(3))],
    ["invalid", () => new Response("{", { headers })],
    ["invalid", () => Response.json(score(1), { headers, status: 206 })],
    ["invalid", () => Response.json({ ...score(1), schema: 2 }, { headers })],
    ["size", () => new Response("大".repeat(2048), { headers })],
  ]) {
    const server = zone()
    const sync = await start(t, server)
    await sync.view(key).save(score(2))
    server.client.fetchObject = reply
    await sync.refresh()
    assert.equal(report(sync)?.status ?? sync.diagnostics().status, result)
    assert.equal(puts(server).length, 0)
    assert.doesNotMatch(JSON.stringify(sync.diagnostics()), /private-data|alice|test|journey|puzzle|grove/)
  }
})

test("只观察入口版本，二进制绑定、忽略 Range 和版本回退均不触碰本机私档或写入", async t => {
  const key = "books/root"
  const server = zone()
  let reads = 0, version = null, cancelled = 0
  server.client.fetchObject = async (bucketId, name, options) => {
    assert.equal(name, key)
    assert.equal(options.range, "bytes=0-0")
    reads++
    if (version === null) throw Object.assign(Error(), { code: "no_such_key", status: 404 })
    return new Response(new ReadableStream({
      start(c) { c.enqueue(Uint8Array.of(255)) },
      cancel() { cancelled++ },
    }), { status: version === 8 ? 200 : 206, headers: { "x-bucky-version": version } })
  }
  const sync = await start(t, server, {
    records: [{ key, observeOnly: true }], autoSave: true, locks: null,
    storage: { getItem() { throw Error("private") } },
  })
  assert.deepEqual(sync.view(key), { status: "empty", version: null })
  for (const [value, status, expected] of [[7, "observed", 7], [6, "rollback", 7], [null, "missing", 7], [8, "observed", 8]]) {
    version = value
    await sync.refresh()
    assert.deepEqual(sync.view(key), { status, version: expected })
    assert.equal(sync.view(key).save, undefined)
    assert.equal(sync.view(key).restore, undefined)
  }
  assert.equal(reads, 5)
  assert.equal(cancelled, 3)
  assert.equal(sync.diagnostics().attempts, 0)
  assert.equal(puts(server).length, 0)
  assert.throws(() => createBucketSync({ ...options, connect: server.connect, records: [{ ...stars, observeOnly: true }] }), /config/)
})

test("本机已有进度时刷新会话暂时失败，不切访客或接收下一账号", async t => {
  const server = zone(), local = device()
  let offline = false
  const connect = opts => {
    if (offline) throw Error("private")
    return server.connect(opts)
  }
  const sync = await start(t, server, { ...local, connect })
  await sync.view(key).save(score(1))
  await sync.refresh()
  offline = true
  const result = await sync.refresh()
  assert.equal(result.status, "offline")
  assert.equal(result.last.reason, "manual")
  await sync.view(key).save(score(3))
  offline = false
  server.identity.zone_host = "different.test"
  await sync.refresh()
  assert.equal(sync.diagnostics().status, "account-changed")
  assert.equal(sync.view(key), undefined)
  assert.equal(puts(server).length, 1)
  const back = await start(t, zone(), local)
  assert.deepEqual(back.view(key).value, score(3))
  assert.equal(back.view(key).status, "missing")
})

test("拒绝危险路径、重复键、坏文档、存储损坏、缺锁与配额不足", async t => {
  for (const records of [[stars, stars], [{ ...stars, key: "../outside" }], [{ ...stars, maxBytes: 0 }]]) {
    assert.throws(() => createBucketSync({ ...options, connect: zone().connect, records }), /config/)
  }
  const server = zone(), local = device()
  const sync = await start(t, server, local)
  assert.throws(() => createBucketSync({ ...options, connect: server.connect, autoSave: "false" }), /config/)
  await assert.rejects(sync.view(key).save(score(4)), /invalid/)
  await assert.rejects(sync.view(key).save({ ...score(1), text: "x".repeat(4096) }), /size/)
  await sync.view(key).save(score(3))
  const name = local.items.keys().next().value
  local.items.set(name, "bad")
  await sync.refresh()
  assert.equal(report(sync).status, "local")
  assert.equal(local.items.get(name), "bad")
  const noLock = await start(t, server, { locks: null })
  assert.equal(report(noLock).status, "locks")
  const quota = await start(t, server, {
    storage: { getItem: () => null, setItem() { throw Error("quota") } },
  })
  await assert.rejects(quota.view(key).save(score(1)), /local/)
  assert.equal(report(quota).dirty, false)
  assert.equal(puts(server).length, 0)
})

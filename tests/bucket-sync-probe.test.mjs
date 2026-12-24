import test from "node:test"
import assert from "node:assert/strict"
import { createBucketSync } from "../tools/bucket-sync/index.mjs"
import { device, zone } from "../tools/bucket-sync/examples/memory.mjs"
import { stars } from "../tools/bucket-sync/examples/stars.mjs"

const appId = "puzzle.example.bns.did", bucketName = "saves", key = stars.key
const bucketId = "user/" + appId + "/alice/saves"
const doc = { schema: 1, grove: 1, harbor: 2 }
const header = (value, status = 200) => new Response(null, {
  status, headers: value == null ? {} : { "x-bucky-version": String(value) },
})
const observe = { key, observeOnly: true }

async function setup(t, spec, headObject, remote = zone(), local = device()) {
  const connect = async config => ({ ...await remote.connect(config), headObject })
  const sync = createBucketSync({ appId, bucketName, connect, records: [spec], ...local, autoSave: false })
  t.after(() => sync.stop())
  await sync.start()
  return sync
}

test("干净 JSON 缓存优先 HEAD，变化后以完整 GET 的版本为准，待提交草稿跳过探测", async t => {
  const server = zone(), slot = bucketId + "/" + key
  server.objects.set(slot, { version: 1, doc })
  let v = 1
  const sync = await setup(t, { ...stars, probe: true }, (id, name) => {
    assert.equal(id, bucketId)
    assert.equal(name, key)
    return header(v)
  }, server)
  assert.equal(sync.diagnostics().httpHeads, 0)
  await sync.refresh()
  assert.equal(sync.diagnostics().httpHeads, 1)
  assert.equal(server.calls.length, 1)
  v = 3
  server.objects.set(slot, { version: 4, doc: { ...doc, harbor: 3 } })
  await sync.refresh()
  assert.equal(sync.view(key).version, 4)
  assert.equal(sync.view(key).value.harbor, 3)
  assert.equal(server.calls.length, 2)
  assert.equal(sync.diagnostics().ranges, 0)
  server.client.putBytes = async (id, k, body, { if_version }) => ({
    bucket_id: id, key: k, obj_id: "proof", version: if_version + 1,
  })
  await sync.view(key).save({ ...doc, grove: 3 })
  await sync.refresh()
  assert.equal(server.calls.length, 3)
  assert.equal(sync.view(key).version, 5)
  assert.equal(sync.diagnostics().httpHeads, 2)
})

test("HEAD 404 需要明确 no_such_key 才能认定缺失，稍后重建时采纳实际读到的版本", async t => {
  const server = zone()
  let available = true
  const sync = await setup(t, observe, () => available ? header(7) : header(null, 404), server)
  available = false
  const read = server.client.fetchObject
  server.client.fetchObject = async () => { throw Object.assign(Error("unknown"), { status: 404 }) }
  await sync.refresh()
  assert.equal(sync.view(key).status, "offline")
  server.client.fetchObject = read
  await sync.refresh()
  assert.deepEqual(sync.view(key), { status: "missing", version: 7 })
  server.objects.set(bucketId + "/" + key, { version: 9, doc })
  await sync.refresh()
  assert.deepEqual(sync.view(key), { status: "observed", version: 9 })
  assert.equal(sync.diagnostics().fallbacks, 3)
  assert.equal(sync.diagnostics().attempts, 0)
})

test("仅 HEAD 不受支持时自动改用 Range，显式 head 保留失败，拒绝及无效元数据不降级", async t => {
  for (const status of [405, 501]) {
    const server = zone()
    server.objects.set(bucketId + "/" + key, { version: 8, doc })
    const sync = await setup(t, observe, () => header(null, status), server)
    assert.equal(sync.view(key).version, 8)
    assert.equal(sync.diagnostics().fallbacks, 1)
    assert.equal(server.calls[0].range, "bytes=0-0")
    const strict = await setup(t, { ...observe, probe: "head" }, () => header(null, status))
    assert.equal(strict.view(key).status, "unsupported")
    assert.equal(strict.diagnostics().ranges, 0)
  }
  for (const [status, value, expected] of [
    [401, null, "denied"], [403, null, "denied"], [503, null, "offline"],
    [200, null, "invalid"], [200, 0, "invalid"], [200, "01", "invalid"],
    [200, 2 ** 53, "invalid"], [206, 4, "invalid"],
  ]) {
    const sync = await setup(t, observe, () => header(value, status))
    assert.equal(sync.view(key)?.status ?? sync.diagnostics().status, expected)
    assert.equal(sync.diagnostics().reads, 1)
    assert.equal(sync.diagnostics().ranges, 0)
  }
})

for (const probe of ["head", "range", "rpc"]) {
  test(probe + " 探测后完整读取回退，重启仍保护基准，追平后恢复同步", async context => {
    const server = zone(), local = device(), slot = bucketId + "/" + key
    server.objects.set(slot, { version: 5, doc })
    let hint = 7
    server.client.head = async () => ({ binding: { bucket_id: bucketId, key, is_current: true, version: hint } })
    const fetch = server.client.fetchObject
    server.client.fetchObject = (id, name, options) => options?.range ? header(hint, 206) : fetch(id, name, options)
    const open = () => setup(context, { ...stars, probe }, () => header(hint), server, local)
    const sync = await open()
    server.objects.set(slot, { version: 6, doc: { ...doc, grove: 3 } })
    await sync.refresh()
    assert.equal(sync.view(key).status, "rollback")
    assert.equal(sync.view(key).restore, undefined)
    assert.equal(sync.view(key).version, 5)
    assert.deepEqual(sync.view(key).value, doc)
    sync.stop()

    hint = 6
    const again = await open()
    assert.equal(again.view(key).status, "rollback")
    assert.equal(again.view(key).version, 5)
    assert.deepEqual(again.view(key).value, doc)
    hint = 7
    const updated = { ...doc, harbor: 3 }
    server.objects.set(slot, { version: 7, doc: updated })
    await again.refresh()
    assert.equal(again.view(key).status, "synced")
    assert.equal(again.view(key).version, 7)
    assert.deepEqual(again.view(key).value, updated)
    assert.equal(again.diagnostics().attempts, 0)
  })
}

test("补读正文损坏，保留更高的响应版本和另一窗口刚保存的草稿", async context => {
  const server = zone(), local = device(), slot = bucketId + "/" + key
  server.objects.set(slot, { version: 5, doc })
  const open = () => setup(context, { ...stars, probe: "head" }, () => header(7), server, local)
  const sync = await open()
  const peer = await setup(context, stars, undefined, server, local)
  const draft = { ...doc, grove: 3 }
  const fetch = server.client.fetchObject
  server.client.fetchObject = async () => {
    await peer.view(key).save(draft)
    return new Response("{", { headers: { "x-bucky-version": "8" } })
  }
  await sync.refresh()
  assert.equal(sync.view(key).status, "invalid")
  sync.stop()
  peer.stop()

  server.client.fetchObject = fetch
  server.objects.set(slot, { version: 7, doc })
  const again = await open()
  assert.equal(again.view(key).status, "rollback")
  assert.equal(again.view(key).version, 5)
  assert.equal(again.view(key).dirty, true)
  assert.deepEqual(again.view(key).value, draft)
  await again.refresh()
  assert.equal(again.view(key).status, "rollback")
  assert.equal(again.diagnostics().attempts, 0)
})

test("SDK bucket.head 仅接受同桶、同键、当前有效绑定，不走正文通道", async t => {
  const server = zone()
  let override = {}
  server.client.head = async (id, name) => ({ binding: {
    bucket_id: id, key: name, is_current: true, version: 4, ...override,
  } })
  const sync = await setup(t, { ...observe, probe: "rpc" }, () => assert.fail(), server)
  assert.equal(sync.view(key).version, 4)
  for (override of [{ bucket_id: "wrong" }, { key: "other" }, { is_current: false },
    { is_delete_marker: true }, { version: "4" }, { version: 0 }]) {
    await sync.refresh()
    assert.deepEqual(sync.view(key), { status: "invalid", version: 4 })
  }
  server.client.head = async () => { throw Object.assign(Error(), { code: "no_such_key" }) }
  await sync.refresh()
  assert.equal(sync.view(key).status, "missing")
  assert.equal(sync.diagnostics().rpcHeads, 8)
  server.client.head = async () => { throw Object.assign(Error(), { code: "no_such_key", data: { status: 403 } }) }
  await sync.refresh()
  assert.equal(sync.diagnostics().status, "denied")
  assert.equal(server.calls.length, 0)
  const missing = await setup(t, { ...observe, probe: "rpc" })
  assert.equal(missing.view(key).status, "unsupported")
  assert.throws(() => createBucketSync({ appId, bucketName, records: [{ ...observe, probe: "post" }] }), /config/)
})

test("网页 HEAD 复用本次令牌，不带 Cookie，不跟随重定向，停止时取消请求", async t => {
  const server = zone()
  const requests = []
  const client = { objectUrl: (id, name) => "/bucket/v1/" + id + "/" + name }
  const sdk = { bucket: { userBucketId: () => bucketId, BucketClient: class { constructor() { return client } } } }
  const { webSession } = await import("../tools/bucket-sync/index.mjs")
  const connect = webSession(sdk, async (url, init) => {
    if (url === "/sso_refresh") return Response.json({ identity: server.identity, session_token: "test" })
    requests.push({ url, init })
    return header(4)
  })
  const sync = createBucketSync({ appId, bucketName, connect, records: [observe] })
  t.after(() => sync.stop())
  await sync.start()
  assert.equal(sync.view(key).version, 4)
  assert.equal(requests.length, 1)
  const [{ url, init }] = requests
  assert.equal(url, "/bucket/v1/" + bucketId + "/" + key)
  assert.deepEqual([init.method, init.credentials, init.cache, init.redirect], ["HEAD", "omit", "no-store", "error"])
  assert.equal(init.headers.Authorization, "Bearer test")
  sync.stop()
  assert.equal(init.signal.aborted, true)
})

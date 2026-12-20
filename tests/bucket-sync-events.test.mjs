import test from "node:test"
import assert from "node:assert/strict"
import { setImmediate as turn } from "node:timers/promises"
import { createBucketSync, webSession } from "../tools/bucket-sync/index.mjs"
import { device, zone } from "../tools/bucket-sync/examples/memory.mjs"
import { stars } from "../tools/bucket-sync/examples/stars.mjs"

const appId = "puzzle.example.bns.did", bucketName = "saves"
const { key } = stars
const id = "user/" + appId + "/alice/" + bucketName
const slot = id + "/" + key
const doc = { schema: 1, grove: 1, harbor: 2 }
const event = (version, data = {}) => ({
  source_node: "test", source_pid: 42, timestamp: Date.now(), eventid: "/bucket/" + id,
  data: { type: "object", bucket_id: id, key, event: "object_created", version, ...data },
})

function stream() {
  const queue = []
  let wait
  return {
    closed: 0,
    emit(value) {
      if (wait) {
        wait.resolve(value)
        wait = null
      } else queue.push(value)
    },
    pullEvent() {
      if (queue.length) return Promise.resolve(queue.shift())
      wait = Promise.withResolvers()
      return wait.promise
    },
    async close() {
      this.closed++
      this.emit(null)
    },
  }
}

function setup(t, customize = () => ({})) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 10000 })
  const server = zone(), feeds = []
  const openEvents = async signal => {
    const feed = stream()
    feeds.push({ feed, signal })
    return feed
  }
  const connect = async options => ({ ...await server.connect(options), openEvents })
  const page = Object.assign(new EventTarget(), { document: new EventTarget() })
  const sync = createBucketSync({ appId, bucketName, records: [stars], ...device(), connect, page,
    ...customize({ server, openEvents }) })
  t.after(() => sync.stop())
  const tick = async ms => {
    await turn()
    t.mock.timers.tick(ms)
    await turn()
  }
  return { sync, feeds, page, server, tick, events: () => sync.diagnostics().events }
}

test("严格过滤主题、桶、种类和键，伪造版本不能跳过权威读取，合并突发和限流", async t => {
  const { sync, server, tick, events, feeds } = setup(t, () => ({
    records: [stars, { ...stars, key: "another.json" }],
  }))
  await sync.start()
  const { feed } = feeds[0]
  feed.emit({ ...event(7), eventid: "/bucket/other" })
  for (const patch of [{ type: "invalid" }, { bucket_id: id + "z" }, { key: key + "z" }, { event: "put" }]) {
    feed.emit(event(7, patch))
  }
  await tick(500)
  assert.equal(events().hints, 0)
  assert.equal(server.calls.length, 2)
  server.objects.set(slot, { doc, version: 5 })
  for (const version of [100, 101, 102]) feed.emit(event(version, { body: "untrusted" }))
  await tick(149)
  assert.equal(events().checks, 0)
  await tick(1)
  assert.equal(events().checks, 1)
  assert.equal(server.calls.length, 3)
  assert.equal(server.calls.at(-1).key, key)
  assert.equal(sync.view(key).version, 5)
  assert.deepEqual(sync.view(key).value, doc)
  feed.emit(event(5))
  await tick(300)
  assert.equal(events().echoes, 1)
  server.objects.clear()
  for (const type of ["object_removed", "object_expired"]) feed.emit(event(5, { event: type }))
  await tick(899)
  assert.equal(events().checks, 1)
  await tick(1)
  assert.equal(events().checks, 2)
  assert.equal(sync.view(key).status, "missing")
  assert.ok(server.calls.every(r => r.method === "GET"))
})

test("检查进行中的提示仅补一轮，事件不会代替本地提交动作", async t => {
  const { sync, server, feeds, tick, events } = setup(t, () => ({ autoSave: false }))
  await sync.start()
  await sync.view(key).save(doc)
  const gate = Promise.withResolvers()
  const read = server.client.fetchObject
  server.client.fetchObject = async (...args) => {
    await gate.promise
    return read(...args)
  }
  feeds[0].feed.emit(event(8))
  await tick(150)
  for (let n = 0; n < 200; n++) feeds[0].feed.emit(event(n))
  await tick(2000)
  assert.equal(events().checks, 1)
  gate.resolve()
  await tick(150)
  assert.equal(events().checks, 2)
  assert.equal(sync.view(key).dirty, true)
  assert.equal(server.calls.length, 3)
  assert.equal(server.objects.size, 0)
  await sync.refresh()
  assert.deepEqual(server.objects.get(slot).doc, doc)
})

test("断流指数退避，重新订阅后无事件也会补读，关闭后没有残留连接", async t => {
  const { sync, feeds, server, tick, events } = setup(t)
  await sync.start()
  feeds[0].feed.emit(null)
  await tick(2999)
  assert.equal(events().state, "fallback")
  assert.equal(feeds[0].signal.aborted, true)
  assert.equal(feeds[0].feed.closed, 1)
  assert.equal(feeds.length, 1)
  server.objects.set(slot, { version: 6, doc })
  await tick(1)
  assert.equal(feeds.length, 2)
  assert.equal(sync.view(key).version, 6)
  feeds[1].feed.emit(null)
  await tick(5999)
  assert.equal(feeds.length, 2)
  await tick(1)
  assert.equal(events().retries, 2)
  feeds[2].feed.emit(event(9))
  sync.stop()
  await tick(60000)
  assert.equal(events().state, "stopped")
  assert.equal(feeds[2].feed.closed, 1)
  assert.equal(server.calls.length, 3)
})

test("观察模式只根据权威版本通知应用，断流补读保留入口版本，删除无写回", async t => {
  const { sync, server, tick, feeds } = setup(t, () => ({
    records: [{ key, observeOnly: true }],
  }))
  await sync.start()
  server.objects.set(slot, { doc, version: 3 })
  feeds[0].feed.emit(event(9999))
  await tick(150)
  assert.deepEqual(sync.view(key), { status: "observed", version: 3 })
  assert.equal(sync.diagnostics().last.reason, "event")
  feeds[0].feed.emit(null)
  server.objects.set(slot, { doc, version: 8 })
  await tick(3000)
  assert.equal(sync.view(key).version, 8)
  assert.equal(sync.diagnostics().last.reason, "reconnect")
  server.objects.clear()
  feeds[1].feed.emit(event(8, { event: "object_removed" }))
  await tick(150)
  assert.equal(sync.view(key).status, "missing")
  assert.ok(server.calls.every(call => call.method === "GET" && call.range === "bytes=0-0"))
})

test("慢 ACK 先读后补读，超时的旧订阅迟到必须关闭", async t => {
  const pending = Promise.withResolvers(), late = Promise.withResolvers()
  const source = stream(), obsolete = stream()
  let count = 0
  const { sync, server, tick, events } = setup(t, ({ server }) => ({
    connect: async opts => ({ ...await server.connect(opts),
      openEvents: () => ++count === 1 ? pending.promise : late.promise }),
  }))
  const start = sync.start()
  await tick(250)
  await start
  assert.equal(events().state, "connecting")
  server.objects.set(slot, { doc, version: 9 })
  pending.resolve(source)
  await tick(0)
  assert.equal(events().state, "active")
  assert.equal(sync.view(key).version, 9)
  source.emit(null)
  await tick(3000)
  await tick(250)
  await tick(5750)
  assert.equal(events().state, "fallback")
  late.resolve(obsolete)
  await tick(0)
  assert.equal(obsolete.closed, 1)
  assert.equal(events().connections, 1)
})

test("后台暂停，回前台、联网、定时和标签页信号都能补读，停止后注销监听", async t => {
  const { sync, server, page, feeds, tick } = setup(t)
  await sync.start()
  page.document.hidden = true
  page.document.dispatchEvent(new Event("visibilitychange"))
  await tick(60000)
  assert.equal(feeds[0].signal.aborted, true)
  assert.equal(server.calls.length, 1)
  server.objects.set(slot, { version: 1, doc })
  page.document.hidden = false
  page.document.dispatchEvent(new Event("visibilitychange"))
  page.dispatchEvent(new Event("focus"))
  await tick(250)
  assert.equal(sync.view(key).version, 1)
  assert.equal(server.calls.length, 2)
  page.dispatchEvent(new Event("offline"))
  page.dispatchEvent(new Event("online"))
  await tick(250)
  page.dispatchEvent(new Event("storage"))
  await tick(250)
  await tick(60000)
  assert.equal(server.calls.length, 5)
  page.dispatchEvent(new Event("pagehide"))
  page.dispatchEvent(new Event("pageshow"))
  await tick(250)
  assert.equal(server.calls.length, 6)
  sync.stop()
  page.dispatchEvent(new Event("focus"))
  await tick(60000)
  assert.equal(server.calls.length, 6)
})

test("会话切换使旧读者和排队事件失效，认证失败不开匿名事件流", async t => {
  const { sync, server, feeds, tick } = setup(t)
  await sync.start()
  feeds[0].feed.emit(event(2))
  await tick(1)
  server.identity.user_id = "bob"
  await sync.refresh()
  await tick(250)
  assert.equal(sync.diagnostics().status, "account-changed")
  assert.equal(feeds[0].signal.aborted, true)
  assert.equal(server.calls.length, 1)
  assert.equal(feeds.length, 1)
  assert.equal(sync.view(key), undefined)
})

test("没有事件接口仍按期补读，连续本机保存只提交最后一份", async t => {
  const { sync, server, tick, events } = setup(t, ({ server }) => ({ connect: server.connect }))
  await sync.start()
  assert.equal(events().state, "polling")
  await sync.view(key).save(doc)
  await sync.view(key).save({ ...doc, grove: 2 })
  await tick(250)
  assert.equal(server.calls.filter(call => call.method === "PUT").length, 1)
  assert.equal(server.objects.get(slot).doc.grove, 2)
  server.objects.set(slot, { doc, version: 3 })
  await tick(60000)
  assert.equal(sync.view(key).version, 3)
})

test("同源刷新区分匿名、拒绝和不可用，错误、凭据和内容不进诊断", async t => {
  for (const [status, expected] of [[401, "guest"], [403, "denied"], [503, "offline"], [200, "identity"]]) {
    const server = zone(), calls = []
    const connect = webSession({}, async (url, init) => {
      calls.push({ url, init })
      return Response.json({ identity: server.identity }, { status })
    })
    const sync = createBucketSync({ appId, bucketName, records: [stars], connect, ...device() })
    t.after(() => sync.stop())
    await sync.start()
    assert.equal(sync.diagnostics().status, expected)
    assert.equal(sync.view(key), undefined)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].url, "/sso_refresh")
    const { method, credentials, cache, redirect } = calls[0].init
    assert.deepEqual([method, credentials, cache, redirect], ["POST", "include", "no-store", "error"])
  }
})

test("SDK 适配仅使用本次用户令牌，订阅精确主题，停止会取消流", async t => {
  const server = zone(), feed = stream(), local = device()
  const paths = []
  const fetcher = async (url, init) => {
    paths.push({ url, init })
    return Response.json({ session_token: "private-token", identity: server.identity })
  }
  const sdk = {
    bucket: {
      userBucketId: (...args) => ["user", ...args].join("/"),
      BucketClient: class {
        constructor(rpc, options) { this.options = options }
        async fetchObject(...args) {
          await this.options.fetcher("/bucket/v1/" + args.join("/"), {
            headers: { Authorization: this.options.sessionTokenProvider() },
          })
          return server.client.fetchObject(...args)
        }
      },
    },
    KEventClient: class {
      constructor(options) { this.options = options }
      async createEventReader(pattern, { signal }) {
        await this.options.fetcher(this.options.streamUrl, {
          signal, body: pattern, headers: { Authorization: this.options.sessionTokenProvider() },
        })
        return feed
      }
    },
  }
  const sync = createBucketSync({ appId, bucketName, records: [stars], ...local, connect: webSession(sdk, fetcher) })
  t.after(() => sync.stop())
  server.objects.set(slot, { doc, version: 7 })
  await sync.start()
  assert.equal(sync.view(key).version, 7)
  assert.equal(paths[1].url, "/kapi/kevent")
  assert.equal(paths[1].init.body, "/bucket/" + id)
  assert.equal(paths.length, 4)
  assert.equal(paths[3].url, "/sso_refresh")
  for (const { init } of paths.slice(1, 3)) {
    assert.equal(init.credentials, "omit")
    assert.equal(init.redirect, "error")
    assert.equal(init.cache, "no-store")
    assert.equal(init.headers.Authorization, "private-token")
  }
  assert.doesNotMatch(JSON.stringify(sync.diagnostics()), /private-token|alice|zone.test|puzzle|journey|grove/)
  assert.doesNotMatch(JSON.stringify([...local.items]), /private-token/)
  sync.stop()
  assert.equal(paths[1].init.signal.aborted, true)
  assert.equal(feed.closed, 1)
})

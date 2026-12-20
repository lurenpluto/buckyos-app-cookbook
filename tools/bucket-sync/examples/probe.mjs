import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { join } from "node:path"

export async function probeBucketSync(browser, sdkDirectory) {
  const origin = "https://puzzle.example.test"
  const id = "user/puzzle.example.bns.did/alice/saves"
  const key = "journey/stars.json"
  const fixtures = new Set(["index.mjs", "record.mjs", "websdk.mjs", "events.mjs", "examples/stars.mjs"])
  const contexts = [], writes = []
  let doc, version = 0, probes = 0, heads = 0, rpcHeads = 0

  async function device() {
    const context = await browser.newContext({ serviceWorkers: "block" })
    contexts.push(context)
    context.setDefaultTimeout(8000)
    const page = await context.newPage()
    await context.route("**/*", async route => {
      const req = route.request()
      const url = new URL(req.url()), path = url.pathname.slice(1)
      if (url.origin !== origin) return route.abort()
      if (!path) return route.fulfill({ contentType: "text/html", body: "<title>Sync</title>" })
      if (fixtures.has(path) || /^sdk\/[\w.-]+\.mjs$/.test(path)) {
        const file = fixtures.has(path) ? new URL("../" + path, import.meta.url) : join(sdkDirectory, path.slice(4))
        return route.fulfill({ contentType: "application/javascript", body: await readFile(file) })
      }
      if (path === "sso_refresh" && req.method() === "POST") return route.fulfill({ json: {
        session_token: "synthetic",
        identity: { kind: "account", restricted: false, did: "did:test:alice", zone_host: "zone.test", user_id: "alice" },
      } })
      if (path === "kapi/nfs-server") {
        const { method, params, sys } = req.postDataJSON()
        assert.equal(req.method(), "POST")
        assert.equal(sys[1], "synthetic")
        assert.equal(method, "bucket.head")
        assert.deepEqual(params, { bucket_id: id, key })
        rpcHeads++
        return route.fulfill({ json: { result: { binding: { bucket_id: id, key, version, is_current: true } } } })
      }
      if (path !== "bucket/v1/" + id + "/" + key) return route.abort()
      const headers = req.headers()
      assert.equal(headers.authorization, "Bearer synthetic")
      if (req.method() === "HEAD") {
        assert.equal(headers.range, undefined)
        heads++
        return route.fulfill({ status: doc ? 200 : 404, headers: { "x-bucky-version": String(version) } })
      }
      if (req.method() === "GET") {
        if (!doc) return route.fulfill({ status: 404, json: { error: "no_such_key" } })
        if (headers.range) {
          assert.equal(headers.range, "bytes=0-0")
          probes++
          return route.fulfill({ status: 206, body: "{", headers: {
            "content-range": "bytes 0-0/" + JSON.stringify(doc).length, "x-bucky-version": String(version),
          } })
        }
        return route.fulfill({ json: doc, headers: { "x-bucky-version": String(version) } })
      }
      assert.equal(req.method(), "PUT")
      if (!doc) assert.equal(headers["if-none-match"], "*")
      else assert.equal(headers["x-bucky-if-version"], String(version))
      writes.push(headers["x-bucky-if-version"] ?? headers["if-none-match"])
      doc = req.postDataJSON()
      version++
      return route.fulfill({ json: { bucket_id: id, key, version, obj_id: "synthetic-" + version } })
    })
    await page.goto(origin)
    const first = await page.evaluate(async id => {
      const { createBucketSync, webSession } = await import("/index.mjs")
      const { stars } = await import("/examples/stars.mjs")
      const sdk = await import("/sdk/browser.mjs")
      const connect = webSession(sdk, (url, options) => {
        if (url !== "/kapi/kevent/stream") return fetch(url, options)
        const patterns = JSON.parse(options.body).patterns
        if (patterns.length !== 1 || patterns[0] !== "/bucket/" + id ||
            new Headers(options.headers).get("Authorization") !== "Bearer synthetic" ||
            options.credentials !== "omit") throw Error("invalid stream request")
        return new Response(new ReadableStream({
          start(controller) {
            const send = data => controller.enqueue(new TextEncoder().encode(JSON.stringify(data) + "\n"))
            window.hint = (event, version) => send({ type: "event", event: {
              source_node: "test", source_pid: 42, timestamp: Date.now(),
              eventid: "/bucket/" + id, data: { type: "object", key: stars.key, bucket_id: id, event, version },
            } })
            options.signal.addEventListener("abort", () => controller.close(), { once: true })
            send({ type: "ack" })
          },
        }))
      })
      const sync = createBucketSync({
        appId: "puzzle.example.bns.did", bucketName: "saves", records: [stars], connect, autoSave: false,
      })
      window.observe = async probe => {
        const before = JSON.stringify(localStorage)
        const observer = createBucketSync({
          appId: "puzzle.example.bns.did", bucketName: "saves", records: [{ key: stars.key, observeOnly: true, probe }], connect,
        })
        await observer.start()
        const result = observer.view(stars.key)
        observer.stop()
        return { ...result, unchanged: before === JSON.stringify(localStorage) }
      }
      window.sync = sync
      window.view = () => sync.view(stars.key)
      return sync.start()
    }, id)
    assert.equal(first.events.state, "active")
    assert.equal(first.records[0].status, "empty")
    return page
  }

  try {
    const a = await device(), b = await device()
    await a.evaluate(async () => {
      await view().save({ schema: 1, grove: 2, harbor: 0 })
      await sync.refresh()
    })
    assert.equal(version, 1)
    await b.evaluate(() => {
      for (const n of [97, 98, 99]) hint("object_created", n)
    })
    await b.waitForFunction(() => view().version === 1)
    const burst = await b.evaluate(() => sync.diagnostics().events)
    assert.equal(burst.connections, 1)
    assert.equal(burst.retries, 0)
    assert.equal(burst.hints, 3)
    assert.equal(burst.checks, 1)
    await b.evaluate(async () => {
      await view().save({ ...view().value, harbor: 3 })
      await sync.refresh()
    })
    assert.equal(version, 2)
    await a.evaluate(() => hint("object_created", 2))
    await a.waitForFunction(() => view().version === 2)
    assert.deepEqual(await a.evaluate(() => view().value), { schema: 1, grove: 2, harbor: 3 })
    doc = null
    await b.evaluate(() => hint("object_removed", 2))
    await b.waitForFunction(() => view().status === "missing")
    assert.deepEqual(writes, ["*", "1"])
    await b.evaluate(() => view().restore())
    await a.evaluate(() => sync.refresh())
    assert.equal(await a.evaluate(() => view().version), 3)
    assert.deepEqual(writes, ["*", "1", "*"])
    await Promise.all([a, b].map(page => page.evaluate(() => sync.stop())))
    assert.deepEqual(await a.evaluate(() => observe()), { status: "observed", version: 3, unchanged: true })
    assert.equal(heads, 1)
    assert.equal(probes, 0)
    assert.deepEqual(await a.evaluate(() => observe("range")), { status: "observed", version: 3, unchanged: true })
    assert.equal(probes, 1)
    assert.deepEqual(await a.evaluate(() => observe("rpc")), { status: "observed", version: 3, unchanged: true })
    assert.equal(rpcHeads, 1)
    assert.equal(writes.length, 3)
    return { devices: 2, hints: burst.hints, checks: burst.checks, writes, restored: version, heads, ranges: probes, rpcHeads }
  } finally {
    await Promise.all(contexts.map(context => context.close()))
  }
}

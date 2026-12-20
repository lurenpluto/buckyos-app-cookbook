import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { binderConfig, checkDeployment, options, probeConfirmed } from "../tools/bucket-sync/examples/binder-ood.mjs"
import { runProbe } from "../tools/bucket-sync/examples/binder-probe.mjs"
import { binderSessions, readAs } from "../tools/bucket-sync/examples/binder-session.mjs"

const appId = "binder.alice.bns.did", instance = appId + "@alice"
const bucketId = "user/" + appId + "/alice/documents"
const app = {
  name: "binder", version: "0.2.1", did: "did:bns:binder.alice", owner: "did:bns:alice",
  service_config_tips: { buckets: { documents: { kind: "object", data_policy: "documents", versioning: false } } },
}
const gateway = {
  node_info: { this_zone_host: "alice.example.test" },
  app_info: { binder: {
    app_id: appId, app_instance_id: instance, app_owner_user_id: "alice",
    deployment: { app_instance_id: instance, spec_generation: 28, pikg_digest: "a".repeat(64),
      app_doc_object_id: "appdoc:" + "b".repeat(64) },
  } },
}
const { site, config } = binderConfig(app, gateway)

test("Binder 观察入口限定本地检查或显式单批验证，拒绝任意键、批数和配置漂移", () => {
  assert.equal(options(["--check"]).run, false)
  assert.deepEqual(options(["--run"]), { run: true, method: "head" })
  for (const method of ["head", "range", "rpc"]) {
    assert.deepEqual(options(["--run", "--probe", method]), { run: true, method })
  }
  for (const args of [[], ["--check", "--run"], ["--run", "--probe", "POST"],
    ["--run", "--key", "heads/library"], ["--run", "--batches", "2"]]) {
    assert.throws(() => options(args))
  }
  assert.equal(site.generation, 28)
  const pkg = { app: { app_doc_object_id: site.appDoc }, doc: app, instance }
  checkDeployment(pkg, site, config)
  for (const patch of [{ name: "notes" }, { owner: "did:bns:bob" }, { version: "../0.1.3" }, { service_config_tips: {} }]) {
    assert.throws(() => binderConfig({ ...app, ...patch }, gateway))
  }
  for (const patch of [{ instance: "wrong" }, { app: { app_doc_object_id: "other" } },
    { doc: { ...app, version: "0.2.0" } }]) assert.throws(() => checkDeployment({ ...pkg, ...patch }, site, config))
})

test("不能把 HEAD 失败后的两次 GET 或未注销的会话记作探测成功", () => {
  const report = {
    method: "head", stage: "cleanup_confirmed", readerLoggedOut: true, grantResult: { loggedOut: true },
    http: [{ method: "head", status: 404 }, { method: "range", status: 206 },
      { method: "head", status: 404 }, { method: "range", status: 206 }],
  }
  assert.equal(probeConfirmed(report), false)
  assert.equal(probeConfirmed({ ...report, method: "range" }), true)
  report.http.push({ method: "head", status: 200 }, { method: "head", status: 200 })
  assert.equal(probeConfirmed(report), true)
  assert.equal(probeConfirmed({ ...report, readerLoggedOut: false }), false)
  assert.equal(probeConfirmed({ ...report, stage: "disconnect" }), false)
})

test("Binder 接收端仅向固定本机入口发出只读请求，拒绝其他批次、写入和部署变化", async () => {
  const report = { run: randomUUID(), http: [] }
  const key = "cookbook-tests/" + report.run + "/heads/library"
  const calls = []
  const sdk = {
    bucket: {
      userBucketId: () => bucketId,
      BucketClient: class {
        objectUrl(id, name) { return "http://127.0.0.1:3180/bucket/v1/" + id + "/" + name }
      },
    },
    buckyos: { kRPCClient: class {} },
  }
  const opts = { sdk, site, task: config.task, bucketId, report }
  const pair = binderSessions(opts, async (url, init) => {
    calls.push({ url, init })
    return new Response(null, { headers: { "x-bucky-version": "7" } })
  })
  assert.throws(() => binderSessions({ ...opts, bucketId: "other" }))
  assert.throws(() => binderSessions({ ...opts, task: { sha256: "x" } }))
  assert.throws(() => pair.reader(sdk, { ...site, generation: 29 }))
  const send = pair.reader(sdk, site)
  const signal = new AbortController().signal
  const read = readAs({ request: (path, request) =>
    send(site, "sample", path, request.body, request.signal, request.source) })
  await read("head", key, signal)
  assert.equal(calls[0].url, "http://127.0.0.1:3180/bucket/v1/" + bucketId + "/" + key)
  assert.equal(calls[0].init.method, "HEAD")
  assert.equal(calls[0].init.redirect, "error")
  assert.equal(calls[0].init.credentials, "omit")
  assert.throws(() => read("head", "heads/library", signal))
  assert.throws(() => read("head", key.replace(report.run, randomUUID()), signal))
  assert.throws(() => read("document", "/release", signal))
  assert.throws(() => send(site, "sample", "/commit", "{}", signal, key))
  assert.throws(() => send({ ...site, appDoc: "bad" }, "sample", "/head", undefined, signal, key))
  assert.equal(calls.length, 1)
  assert.doesNotMatch(JSON.stringify(report.http), /sample|alice|library/)
})

async function scenario(t, interrupt = false) {
  const dir = await mkdtemp(join(tmpdir(), "binder-sync-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const controller = new AbortController()
  const report = {}, run = randomUUID()
  const key = "cookbook-tests/" + run + "/heads/library"
  let emit, version, closed = false, streams = 0, released = 0
  const reader = async (method, name, signal) => {
    assert.equal(name, key)
    if (method === "listen") {
      streams++
      let next = Promise.withResolvers(), stopped = false
      emit = event => next.resolve({ eventid: "/bucket/" + bucketId,
        data: { type: "object", bucket_id: bucketId, key, event, version } })
      const close = async () => {
        if (stopped) return
        stopped = true
        emit = null
        next.resolve(null)
      }
      signal.addEventListener("abort", close, { once: true })
      return { close, async pullEvent() {
        const event = await next.promise
        next = Promise.withResolvers()
        return event
      } }
    }
    if (method === "range" && !version) throw Object.assign(Error(), { code: "no_such_key" })
    assert.equal(method, "head")
    return version ? new Response(null, { headers: { "x-bucky-version": String(version) } }) :
      new Response(null, { status: 404 })
  }
  const session = {
    async refresh() {},
    async close() { closed = true; return true },
    async request(path, { body, guard, cleanup }) {
      guard()
      if (path === "/inspect") return run
      if (path === "/register") return
      if (path === "/release") {
        assert.equal(body.run, run)
        assert.equal(cleanup, true)
        released++
        version = undefined
        emit?.("object_removed")
        return { removed: interrupt ? 6 : 11, remaining: 0, headAbsent: true }
      }
      assert.equal(path, "/commit")
      if (version === 8) throw Error("stale")
      version = version ? 8 : 2
      if (interrupt) controller.abort()
      else emit?.("object_created")
      return [{ version }]
    },
  }
  async function play({ post }, document) {
    const commit = async () => {
      for (let i = 0; i < 4; i++) await post("/register", {}, 0)
      return (await post("/commit", Array(6).fill({}), 0))[0].version
    }
    document.initialVersion = await commit()
    document.updatedVersion = await commit()
    await assert.rejects(commit, /stale/)
    Object.assign(document, { step: "verified", staleRejected: true, draftPreserved: true,
      staleReceiptAbsent: true, acceptedReceipts: 2 })
  }
  const pending = runProbe({
    appId, bucketId, identity: { kind: "account", user_id: "alice", zone_host: config.zone, did: app.owner, restricted: false },
    method: "head", reader, writer: { session, async login() {} }, play, dir, report, controller,
    stage: name => { report.stage = name },
  })
  if (interrupt) await assert.rejects(pending)
  else await pending
  assert.equal(emit, null)
  assert.equal(released, 1)
  assert.equal(closed, true)
  const receipt = JSON.parse(await readFile(join(dir, report.grant + ".json"), "utf8"))
  assert.equal(receipt.attemptedCleanups, 1)
  assert.equal(receipt.loggedOut, true)
  assert.equal(receipt.reservedModelRequests, 0)
  return { report, streams, receipt }
}

test("一批观察区分事件读取和断流补读，删除后停止，回执与预算一致", async t => {
  const { report, streams, receipt } = await scenario(t)
  assert.equal(report.stage, "cleanup_confirmed")
  assert.equal(report.created.reason, "event")
  assert.equal(report.created.version, 2)
  assert.equal(report.reconnected.reason, "reconnect")
  assert.equal(report.reconnected.version, 8)
  assert.equal(report.removed.reason, "event")
  assert.equal(streams, 2)
  assert.equal(receipt.attemptedWrites, 15)
  assert.equal(receipt.reason, "exhausted")
  assert.equal(report.observer.attempts, 0)
  assert.equal(report.observer.httpHeads, 4)
  assert.equal(report.observer.fallbacks, 2)
})

test("主动中断不重复写入，仍走同一批清理和会话注销", async t => {
  const { report, receipt } = await scenario(t, true)
  assert.notEqual(report.stage, "cleanup_confirmed")
  assert.equal(receipt.completed, 0)
  assert.equal(receipt.attemptedWrites, 5)
  assert.equal(receipt.reason, "interrupted")
})

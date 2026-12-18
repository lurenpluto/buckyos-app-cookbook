import assert from "node:assert/strict"
import { createHash, randomUUID } from "node:crypto"
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pendingJournals } from "../tools/test-grant/examples/binder-journal.mjs"
import { recoveryProbe } from "../tools/test-grant/examples/binder-recovery-probe.mjs"
import { lifecycleCase } from "../tools/test-grant/examples/binder-lifecycle.mjs"
import { test } from "node:test"
import { createGrant } from "../tools/test-grant/grant.mjs"
import { binder, validateBinder } from "../tools/test-grant/examples/binder.mjs"
import { binderScope, binderTransport } from "../tools/test-grant/examples/binder-bucket.mjs"

const config = JSON.parse(await readFile(new URL("../tools/test-grant/examples/binder.json", import.meta.url)))
const bucket = "user/binder.alice.bns.did/alice/documents"
const head = "heads/library"
const ndn = {
  buildNamedObjectByJson(type, value) {
    const text = JSON.stringify(value)
    return [type + ":" + createHash("sha256").update(text).digest("hex"), text]
  },
}
const missing = code => Object.assign(Error(code), { code })

function fixture() {
  const objects = new Map(), rows = new Map([[head, { key: head, version: 50 }]])
  let prefix, version = 50
  const key = relative => prefix + relative
  const client = {
    stat: async () => ({ bucket_id: bucket, kind: "object", data_policy: "documents", versioning: false }),
    async listObjects(id, options) {
      assert.equal(id, bucket)
      prefix ??= options.prefix
      assert.match(prefix, /^cookbook-tests\/[0-9a-f-]{36}\/$/)
      assert.equal(options.prefix, prefix)
      return { items: [...rows.values()].filter(row => row.key.startsWith(prefix)) }
    },
    async get(id, path) {
      assert.equal(id, bucket)
      assert.ok(path.startsWith(prefix))
      if (!rows.has(path)) throw missing("no_such_key")
      return rows.get(path)
    },
    async fetchObject(id, path) {
      const item = await this.get(id, path)
      return new Response(objects.get(item.obj_id))
    },
    async put(id, value) {
      assert.equal(id, bucket)
      assert.ok(value.key.startsWith(prefix) && objects.has(value.obj_id))
      const old = rows.get(value.key)
      if (old ? old.version !== value.if_version : value.if_none_match !== "*") throw missing("precondition_failed")
      rows.set(value.key, { ...value, version: ++version, bucket_id: id, is_current: true, etag: value.obj_id })
      return { version }
    },
    async batch(id, ops) {
      const results = []
      for (const op of ops) {
        if (op.op === "put") results.push(await this.put(id, op))
        else {
          assert.equal(op.op, "delete")
          const value = await this.get(id, op.key)
          if (value.version !== op.version) throw missing("no_such_key")
          if (value.etag !== op.if_match) throw missing("precondition_failed")
          results.push({ deleted: rows.delete(op.key), version: value.version })
        }
      }
      return results
    },
  }
  const route = binderScope(bucket, ndn)
  const send = (path, body) => route(client, (id, text) => objects.set(id, text), path, body)
  async function write(label, post = send) {
    const [id, text] = ndn.buildNamedObjectByJson("jobj", { format: "binder", version: 1, kind: "library", data: label })
    await post("/register", { id, text }, 0)
    await post("/bind", { key: "objects/" + id, obj_id: id, if_none_match: "*" }, 0)
    return id
  }
  return { client, send, write, key, rows, objects }
}

function commit(id, base, submission = randomUUID()) {
  return [
    { op: "put", key: head, obj_id: id, ...(base ? { if_version: base } : { if_none_match: "*" }) },
    { op: "put", key: "commits/" + submission, obj_id: id, if_none_match: "*", metadata: { submission } },
  ]
}

async function atomicSave(post, label, base) {
  const bindings = []
  for (const kind of ["page", "section", "notebook", "library"]) {
    const [id, text] = ndn.buildNamedObjectByJson("jobj", { format: "binder", version: 1, kind, data: label })
    await post("/register", { id, text }, 0)
    bindings.push({ op: "put", key: "objects/" + id, obj_id: id, if_none_match: "*" })
  }
  return [...commit(bindings.at(-1).obj_id, base), ...bindings]
}

test("Binder rejects malformed or out-of-scope document batches before writing", async () => {
  const { send, rows } = fixture()
  await send("/inspect")
  const save = await atomicSave(send, "test")
  for (const change of [
    ops => ops.pop(),
    ops => ops[2].key = "../objects/" + ops[2].obj_id,
    ops => ops[2].op = "delete",
    ops => ops[2].if_none_match = undefined,
    ops => ops[2].if_version = 1,
    ops => ops[2] = ops[3],
    ops => ops[5] = { ...ops[5], obj_id: "jobj:" + "0".repeat(64), key: "objects/jobj:" + "0".repeat(64) },
    ops => ops[0].obj_id = ops[1].obj_id = ops[2].obj_id,
  ]) {
    const altered = structuredClone(save)
    change(altered)
    await assert.rejects(send("/commit", altered), /Invalid grant/)
    assert.equal(rows.size, 1)
  }
})

test("Binder atomic conflict attempts 15 writes and clears only the 11 successful bindings", async () => {
  const { send, rows, key } = fixture()
  let saved
  const job = binder(async ({ post }, report) => {
    const [base] = await post("/commit", await atomicSave(post, "first"), 0)
    await post("/commit", await atomicSave(post, "winner", base.version), 0)
    const stale = await atomicSave(post, "stale", base.version)
    await assert.rejects(post("/commit", stale, 0), { code: "precondition_failed" })
    for (const op of stale.slice(1)) assert.equal(rows.has(key(op.key)), false)
    report.step = "verified"
  }, async () => async report => { saved = report })
  const session = { async refresh() {}, request: (path, { body }) => send(path, body) }
  const grant = createGrant({ minutes: 1, batches: 1 }, job, session, new AbortController().signal)
  try {
    assert.equal((await grant.dispatch("run")).ok, true)
    assert.equal(grant.status().attemptedWrites, 15)
    assert.equal(saved.batchItems, 6)
    assert.deepEqual(saved.cleanup, { removed: 11, remaining: 0, headAbsent: true })
    assert.deepEqual([...rows.keys()], [head])
  } finally { grant.stop("test") }
})

test("Binder binds one batch to a local manifest, application and installed package", () => {
  const { appDid, task } = config
  const manifest = { name: "binder", did: appDid, version: task.version }
  const validate = (extra, batches = 1, did = appDid) => validateBinder({ ...task, ...extra }, { batches }, did, manifest)
  validate({})
  validate({}, 0)
  for (const extra of [{ version: "1.0.0" }, { sha256: "unknown" }, { prefix: "heads/" }, { endpoint: "local" }]) {
    assert.throws(() => validate(extra))
  }
  assert.throws(() => validate({}, 2))
  assert.throws(() => validate({}, 1, "did:bns:binder.bob"))
  const site = { instance: "binder.alice.bns.did@alice", owner: "alice", digest: task.sha256 }
  const sdk = { bucket: { userBucketId: () => bucket }, ndn }
  assert.equal(typeof binderTransport(sdk, site, task), "function")
  assert.throws(() => binderTransport(sdk, { ...site, digest: "a".repeat(64) }, task))
  assert.throws(() => binderTransport(sdk, { ...site, instance: "other.alice.bns.did@alice" }, task))
})

test("Binder requires an empty non-versioned object prefix and canonical objects", async () => {
  const { send, write, client, objects } = fixture()
  await assert.rejects(write("before check"))
  const stat = client.stat, list = client.listObjects
  client.stat = async () => ({ ...await stat(), versioning: true })
  await assert.rejects(send("/inspect"))
  client.stat = stat
  client.listObjects = async () => ({ items: [], next_start_after: "more" })
  await assert.rejects(send("/inspect"))
  client.listObjects = async () => ({ items: [{}] })
  await assert.rejects(send("/inspect"))
  client.listObjects = list
  await send("/inspect")
  await assert.rejects(send("/register", { id: "jobj:" + "a".repeat(64), text: "{}" }))
  assert.equal(objects.size, 0)
  const id = await write("one")
  await assert.rejects(send("/bind", { key: head, obj_id: id, if_none_match: "*" }))
  await assert.rejects(send("/binding/../heads/library"), /Invalid grant/)
  await assert.rejects(send("/content/" + head))
  await assert.rejects(send("/commit", commit(id, 2)))
  await assert.rejects(send("/release", { run: randomUUID() }))
})

test("Binder guards receipt, stale version, physical key mapping and post-cleanup reads", async () => {
  const { send, write, rows, key, objects } = fixture()
  const run = await send("/inspect")
  const first = await write("one")
  const [{ version }] = await send("/commit", commit(first))
  const second = await write("two")
  assert.equal(await send("/content/objects/" + second.replace(":", "-")), objects.get(second))
  await assert.rejects(send("/commit", commit(second)))
  await send("/commit", commit(second, version))
  const stale = commit(await write("three"), version)
  await assert.rejects(send("/commit", stale), { code: "precondition_failed" })
  assert.equal(rows.has(key(stale[1].key)), false)
  assert.equal((await send("/binding/" + head)).obj_id, second)
  assert.deepEqual(await send("/release", { run }), { removed: 6, remaining: 0, headAbsent: true })
  assert.deepEqual([...rows.values()], [{ key: head, version: 50 }])
  await assert.rejects(send("/inspect"))
})

test("Binder refuses cleanup of foreign bindings and changed ETags", async () => {
  for (const changed of ["owner", "race"]) {
    const { send, write, rows, key, client } = fixture()
    const run = await send("/inspect")
    const id = await write("one")
    const item = rows.get(key("objects/" + id))
    if (changed === "owner") item.metadata.cookbook_run = randomUUID()
    else {
      const batch = client.batch.bind(client)
      client.batch = (...args) => {
        item.etag = "changed"
        return batch(...args)
      }
    }
    await assert.rejects(send("/release", { run }))
    assert.ok(rows.has(item.key))
  }
})

test("Binder runs bounded cleanup on a lost write response, stop, or cleanup failure", async () => {
  for (const fault of ["lost", "stop", "cleanup"]) {
    const { send, write, rows } = fixture()
    let receipt, grant
    const job = binder(async ({ post }) => {
      await write("temporary", post)
    }, async () => async r => { receipt = r })
    const session = {
      async refresh() {},
      async request(path, { body, signal, guard, cleanup }) {
        guard()
        signal.throwIfAborted()
        if (path === "/release") {
          assert.equal(cleanup, true)
          if (fault === "cleanup") throw Error("unavailable")
        }
        const response = await send(path, body)
        if (path === "/bind") {
          if (fault === "stop") grant.stop("stopped")
          throw Error("sensitive response")
        }
        return response
      },
    }
    grant = createGrant({ minutes: 1, batches: 1 }, job, session, new AbortController().signal)
    try {
      assert.equal((await grant.dispatch("check")).ok, true)
      const result = await grant.dispatch("run")
      assert.equal(result.error, { lost: "run", stop: "stopped", cleanup: "cleanup" }[fault])
      assert.equal(grant.status().attemptedWrites, 2)
      assert.equal(grant.status().attemptedCleanups, 1)
      assert.equal(grant.status().remaining, 0)
      assert.equal(grant.status().completed, 0)
      assert.equal(grant.status().reservedModelRequests, 0)
      assert.equal(receipt.error, "unconfirmed")
      assert.equal(receipt.cleanup?.removed, fault === "cleanup" ? undefined : 1)
      assert.equal(rows.size, fault === "cleanup" ? 2 : 1)
    } finally {
      grant.stop("test")
    }
  }
})

for (const atomic of [true, false]) for (const scenario of ["stop", "lost-response", "sigterm", "expiry"]) {
  test("Binder " + (atomic ? "atomic" : "legacy") + " · " + scenario + " cleans one committed document before logout", { timeout: 5000 }, async t => {
    const folder = await mkdtemp(join(tmpdir(), "binder-life-"))
    const controller = new AbortController()
    t.after(async () => {
      controller.abort()
      await rm(folder, { recursive: true, force: true })
    })
    const { send, write, rows } = fixture()
    let calls = 0, rotations = 0, closed = false
    const session = {
      async refresh() { rotations++ },
      async request(path, { body, signal, guard, cleanup }) {
        guard()
        signal.throwIfAborted()
        assert.equal(!!cleanup, path === "/release")
        if (body && !cleanup) calls++
        return send(path, body)
      },
      async close() {
        assert.deepEqual([...rows.values()], [{ key: head, version: 50 }])
        closed = true
        return true
      },
    }
    let report
    async function create({ post }, record) {
      report = record
      if (atomic) {
        const [entry] = await post("/commit", await atomicSave(post, "initial"), 0)
        record.initialVersion = entry.version
        return
      }
      for (const name of ["page", "section", "notebook"]) await write(name, post)
      const root = await write("library", post)
      const result = await post("/commit", commit(root), 0)
      record.initialVersion = result[0].version
    }
    if (scenario === "expiry") t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() })
    if (scenario === "expiry") {
      const tick = setInterval(() => {
        if (report?.step !== "waiting") return
        clearInterval(tick)
        t.mock.timers.tick(60_000)
      }, 2)
      t.after(() => clearInterval(tick))
    }
    const result = await lifecycleCase(scenario, { login: async () => {}, session }, controller, create, () => controller.abort(), folder)
    assert.equal(calls, atomic ? 5 : 9)
    assert.equal(rotations, 1)
    assert.equal(closed, true)
    assert.equal(result.removed, 6)
    assert.equal(result.remainingKeys, 0)
    const names = await readdir(folder)
    assert.equal(names.length, 2)
    const business = join(folder, names.find(name => name.startsWith("binder-")))
    assert.equal((await stat(business)).mode & 0o777, 0o600)
    assert.deepEqual(JSON.parse(await readFile(business)), report)
    assert.equal(report.step, scenario === "lost-response" ? "response_dropped" : result.reason)
    if (scenario !== "lost-response") assert.equal(report.lateWriteBlocked, true)
    if (scenario === "expiry") assert.equal(report.cancelled, Date.parse(report.expires))
  })
}

for (const fault of ["none", "atomic", "create-logout", "inspect-logout", "inspect-conflict", "apply-missing", "apply-logout"]) {
  test("Binder 恢复实测 · " + fault, { timeout: 5000 }, async t => {
    const dir = await mkdtemp(join(tmpdir(), "binder-probe-"))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const { client, rows, objects, write, key } = fixture()
    const site = { instance: "binder.alice.bns.did@alice", owner: "alice", digest: config.task.sha256 }
    const events = []
    let deletes = 0
    const connect = async (step, data, beforeSend) => {
      const scoped = {
        ...client,
        async listObjects(...args) {
          beforeSend?.()
          return client.listObjects(...args)
        },
        async batch(id, ops) {
          if (ops.some(op => op.op === "delete")) {
            assert.equal(step, "apply")
            deletes++
          }
          return client.batch(id, ops)
        },
      }
      const sdk = { ndn, buckyos: { kRPCClient: class {} }, bucket: {
        userBucketId: () => bucket, BucketClient: class { constructor() { return scoped } },
      } }
      const register = async (_, { body }) => {
        const value = JSON.parse(body)
        objects.set(value.obj_id, value.obj_data)
        return new Response()
      }
      const send = binderTransport(sdk, site, config.task, register, data)
      return {
        async login() {
          events.push("login-" + step)
          if (step === "inspect" && fault === "inspect-conflict") rows.get(key(head)).version++
          if (step === "apply" && fault === "apply-missing") rows.delete(key(head))
        },
        session: {
          async refresh() {},
          request(path, { body, signal, source }) {
            return send(site, "synthetic", path, JSON.stringify(body), signal, source)
          },
          async close() {
            events.push("logout-" + step)
            return fault !== step + "-logout"
          },
        },
      }
    }
    const create = async ({ post }, report) => {
      if (fault === "atomic") {
        const [entry] = await post("/commit", await atomicSave(post, "initial"), 0)
        report.initialVersion = entry.version
        return
      }
      for (const kind of ["page", "section", "notebook"]) await write(kind, post)
      const [entry] = await post("/commit", commit(await write("library", post)), 0)
      report.initialVersion = entry.version
    }
    const task = recoveryProbe(connect, new AbortController(), create, dir)
    const success = fault === "none" || fault === "atomic"
    if (success) {
      const result = await task
      assert.equal(result.stage, "verified")
      assert.equal(result.replayLocal, true)
      assert.equal(result.apply.removed, 6)
      const file = join(dir, (await readdir(dir)).find(name => name.startsWith("recovery-probe-")))
      assert.equal((await stat(file)).mode & 0o777, 0o600)
      const raw = await readFile(file, "utf8")
      assert.deepEqual(JSON.parse(raw), result)
      assert.doesNotMatch(raw, /alice|synthetic|jobj:|cookbook_write|session_token|refresh_token/)
    } else {
      await assert.rejects(task)
    }
    const steps = fault.startsWith("create") ? ["create"] : fault.startsWith("inspect") ? ["create", "inspect"] : ["create", "inspect", "apply"]
    assert.deepEqual(events, steps.flatMap(name => ["login-" + name, "logout-" + name]))
    assert.equal((await pendingJournals(dir)).length, Number(!success))
    assert.equal(deletes, Number(success || fault === "apply-logout"))
    assert.equal(rows.size, deletes ? 1 : fault === "apply-missing" ? 6 : 7)
    assert.deepEqual(rows.get(head), { key: head, version: 50 })
  })
}

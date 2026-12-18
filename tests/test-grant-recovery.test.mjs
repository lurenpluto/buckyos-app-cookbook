import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import { chmod, lstat, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { promisify } from "node:util"
import { binderTransport } from "../tools/test-grant/examples/binder-bucket.mjs"
import { pendingJournals, withJournal } from "../tools/test-grant/examples/binder-journal.mjs"
import { argumentsForRecovery, recover } from "../tools/test-grant/examples/binder-recover.mjs"

const tools = new URL("../tools/test-grant/", import.meta.url)
const bucket = "user/binder.alice.bns.did/alice/documents"
const site = { host: "binder.example.test", instance: "binder.alice.bns.did@alice", owner: "alice",
  generation: 1, appDoc: "appdoc:" + "b".repeat(64), digest: "a".repeat(64) }

async function crash(t, fault = "after") {
  const dir = await mkdtemp(join(tmpdir(), "binder-recover-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const code = `
    import { writeFileSync } from "node:fs"
    import { join } from "node:path"
    const [dir, base, bucket, json, fault] = process.argv.slice(1)
    const { control, serve } = await import(base + "grant.mjs")
    const { binderScope } = await import(base + "examples/binder-bucket.mjs")
    const { binderTarget } = await import(base + "examples/binder-journal.mjs")
    const id = "jobj:" + "1".repeat(64)
    const text = JSON.stringify({ format: "binder", version: 1, kind: "page", data: "PRIVATE_NOTE" })
    const scope = binderScope(bucket, { buildNamedObjectByJson: () => [id, text] }, binderTarget(JSON.parse(json), bucket))
    const client = {
      stat: () => ({ bucket_id: bucket, kind: "object", data_policy: "documents", versioning: false }),
      listObjects: () => ({ items: [] }),
      put(_, item) {
        writeFileSync(join(dir, "mock-bucket"), JSON.stringify({ ...item, bucket_id: bucket, version: 5, etag: id, is_current: true }))
        if (fault === "before-ack") process.exit(0)
        return { version: 5 }
      },
    }
    const session = {
      async refresh() {},
      request(path, { body, source }) { return scope(client, async () => {}, path, body, source) },
    }
    const job = {
      writes: 2,
      check: ({ get }) => get("/inspect"),
      async run({ post }) {
        await post("/register", { id, text }, 0)
        await post("/bind", { key: "objects/" + id, obj_id: id, if_none_match: "*" }, 0)
        process.exit(0)
      },
    }
    await serve(dir, { minutes: 1, batches: 1 }, job, session, new AbortController().signal, ({ id }) => {
      control(dir, id, "run").then(() => process.exit(1))
    })
  `
  await promisify(execFile)(process.execPath, ["--input-type=module", "-e", code, dir, tools.href, bucket, JSON.stringify(site), fault], { timeout: 8000 })
  const [pending] = await pendingJournals(dir)
  const run = pending.run
  const path = join(dir, "binder-recovery", run + ".json")
  const raw = await readFile(path, "utf8")
  const { data } = JSON.parse(raw)
  assert.equal(data.entries[0].version, fault === "before-ack" ? null : 5)
  assert.equal((await lstat(path)).mode & 0o777, 0o600)
  assert.doesNotMatch(raw, /PRIVATE_NOTE|alice|example\.test|session_token|refresh_token/)
  const socket = join(dir, data.control + ".sock")
  assert.ok((await lstat(socket)).isSocket())
  const remote = { rows: [JSON.parse(await readFile(join(dir, "mock-bucket")))], writes: 0, logins: 0, logouts: 0 }
  const client = {
    stat: () => ({ bucket_id: bucket, kind: "object", data_policy: "documents", versioning: false }),
    listObjects(id, query) {
      assert.equal(id, bucket)
      assert.equal(query.prefix, "cookbook-tests/" + run + "/")
      const items = structuredClone(remote.rows)
      if (remote.rebind) remote.rows[0].version++
      return { items }
    },
    get() { throw Object.assign(Error(), { code: "no_such_key" }) },
    batch(id, ops) {
      assert.equal(id, bucket)
      const item = remote.rows[0]
      assert.deepEqual(ops, [{ op: "delete", key: item.key, version: item.version, if_match: item.etag }])
      remote.writes++
      if (remote.race) item.version++
      assert.equal(item.version, ops[0].version)
      remote.rows = []
      if (remote.lost) throw Error("lost delete response")
      return [{ version: item.version, deleted: true }]
    },
  }
  const sdk = { buckyos: { kRPCClient: class {} }, bucket: {
    userBucketId: () => bucket, BucketClient: class { constructor() { return client } },
  } }
  const connect = async data => {
    const target = { ...site, ...remote.change }
    const send = binderTransport(sdk, target, { sha256: site.digest }, assert.fail, data)
    return {
      login: async () => { remote.logins++ },
      session: {
        request: (path, { body, signal }) => send(target, "synthetic", path, JSON.stringify(body), signal),
        async close() { remote.logouts++; return !remote.logoutFailed },
      },
    }
  }
  const invoke = command => recover(dir, { command, run }, connect, new AbortController().signal)
  return { dir, run, path, socket, remote, invoke }
}

test("Binder 恢复 · 入口拒绝任意路径、额外参数和未知动作", () => {
  const run = randomUUID()
  assert.deepEqual(argumentsForRecovery(["list"]), { command: "list" })
  assert.equal(argumentsForRecovery(["inspect", run, "--config", "app.json"]).run, run)
  for (const args of [["list", run], ["apply", "../abc", "--config", "app.json"], ["clear", run, "--config", "app.json"],
    ["apply", run, "--config", "app.json", "--force"]]) assert.throws(() => argumentsForRecovery(args))
})

for (const when of ["after", "before-ack"]) {
  test("Binder 恢复 · 子进程退出 " + when + "，只读核对、重新登录、清理和重复执行", async t => {
    const { dir, path, socket, invoke, remote } = await crash(t, when)
    assert.equal((await invoke("inspect")).state, "pending")
    assert.equal(remote.writes, 0)
    assert.ok((await lstat(socket)).isSocket())
    const done = await invoke("apply")
    assert.equal(done.cached, false)
    assert.equal(done.removed, 1)
    assert.equal(done.staleSocketRemoved, true)
    await assert.rejects(lstat(socket), { code: "ENOENT" })
    assert.deepEqual(await pendingJournals(dir), [])
    assert.deepEqual(await invoke("apply"), { state: "recovered", cached: true, removed: 1, remaining: 0 })
    assert.deepEqual(await invoke("inspect"), { state: "recovered", cached: true, removed: 1, remaining: 0 })
    assert.equal(remote.writes, 1)
    assert.equal(remote.logins, 2)
    assert.equal(remote.logouts, 2)
    assert.doesNotMatch(await readFile(path, "utf8"), /jobj:|cookbook_write|entries/)
  })
}

test("Binder 恢复 · 并发恢复、部署漂移、宽松权限和损坏清单均在登录前拒绝", async t => {
  const { dir, path, run, invoke, remote } = await crash(t)
  await withJournal(dir, run, async () => {
    await assert.rejects(invoke("apply"), { code: "EADDRINUSE" })
  })
  remote.change = { generation: 2 }
  await assert.rejects(invoke("apply"))
  remote.change = {}
  await chmod(path, 0o644)
  await assert.rejects(invoke("apply"))
  await chmod(path, 0o600)
  await writeFile(path, (await readFile(path, "utf8")).replace('"version":5', '"version":6'))
  await assert.rejects(invoke("apply"))
  assert.equal((await pendingJournals(dir))[0].unreadable, true)
  assert.equal(remote.logins, 0)
  assert.equal(remote.writes, 0)
})

test("Binder 恢复 · 同内容重绑、写入标记变化、未知键及删除竞态不能误删", async t => {
  const { dir, invoke, remote } = await crash(t)
  const item = remote.rows[0]
  for (const rows of [[{ ...item, version: 6 }], [{ ...item, metadata: { ...item.metadata, cookbook_write: randomUUID() } }],
    [item, { ...item, key: item.key + "-another" }]]) {
    remote.rows = rows
    assert.equal((await invoke("apply")).state, "conflict")
  }
  assert.equal(remote.writes, 0)
  remote.rows = [item]
  remote.race = true
  await assert.rejects(invoke("apply"))
  assert.equal(remote.rows[0].version, 6)
  assert.equal((await pendingJournals(dir)).length, 1)
})

test("Binder 恢复 · 解绑后回执丢失或注销失败会保留清单，再次确认不重复删除", async t => {
  const { dir, invoke, remote } = await crash(t)
  remote.lost = true
  await assert.rejects(invoke("apply"))
  remote.logoutFailed = true
  await assert.rejects(invoke("apply"))
  assert.equal((await pendingJournals(dir)).length, 1)
  remote.logoutFailed = false
  assert.equal((await invoke("apply")).removed, 0)
  assert.equal(remote.writes, 1)
  assert.equal(remote.logouts, 3)
  assert.deepEqual(await pendingJournals(dir), [])
})

test("Binder 恢复 · 版本尚未记下时，预检与解绑之间的同内容重绑也必须保留", async t => {
  const { dir, invoke, remote } = await crash(t, "before-ack")
  remote.rebind = true
  await assert.rejects(invoke("apply"))
  assert.equal(remote.writes, 0)
  assert.equal(remote.logouts, 1)
  assert.equal((await pendingJournals(dir)).length, 1)
})

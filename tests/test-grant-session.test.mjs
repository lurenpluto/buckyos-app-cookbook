import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { test } from "node:test"
import { appSession, target, verifyHub } from "../tools/test-grant/session.mjs"
import { readTask } from "../tools/test-grant/tasks.mjs"
import { createGrant } from "../tools/test-grant/grant.mjs"

const cfg = JSON.parse(await readFile(new URL("../tools/test-grant/examples/read.json", import.meta.url)))
const instance = "notes.alice.bns.did@alice"
const app = {
  app_id: "notes.alice.bns.did", app_instance_id: instance, app_owner_user_id: "alice",
  deployment: { app_instance_id: instance, spec_generation: 7, pikg_digest: "a".repeat(64),
    app_doc_object_id: "appdoc:" + "b".repeat(64) },
}
const gateway = { node_info: { this_zone_host: cfg.zone }, app_info: { notes: app } }
const signal = new AbortController().signal
const request = { signal, guard() {} }

function fixture() {
  const site = target(cfg, gateway)
  const calls = []
  let time = 10_000, n = 0
  const pair = () => ({ session_token: "access-" + n, refresh_token: "rotate-" + n })
  const hub = {
    async login(owner, _secret, target) {
      assert.equal(owner, "alice")
      assert.deepEqual(target, { kind: "app", app_instance_id: instance })
      return { ...pair(), user_info: { user_id: owner } }
    },
    async verify(token, expected) {
      calls.push(["verify", token])
      assert.deepEqual(expected, { kind: "app", app_instance_id: instance })
      return token === pair().session_token
    },
    claims: () => ({ principal_kind: "user", sub: "alice", exp: time / 1000 + 900 }),
    async rotate(token) {
      calls.push(["rotate", token])
      assert.equal(token, pair().refresh_token)
      n++
      return pair()
    },
    async logout(token) {
      calls.push(["logout", token])
      return token === pair().refresh_token
    },
  }
  const current = { ...site }
  const session = appSession(site, hub, async () => current, async (site, token, path) => {
    assert.equal(site.host, "notes.alice.example.test")
    calls.push(["read", token, path])
    return { ready: true, revision: 3, version: "1.0.0" }
  }, () => time)
  return { calls, current, session, hub, advance: ms => { time += ms } }
}

test("应用会话 · 固定网关、安装账号和应用实例，不接受外部端点与非应用服务", () => {
  for (const change of [
    { zone: "wrong.example.test" }, { owner: "other" }, { appDid: "did:bns:other.alice" },
    { endpoint: "https://other.invalid" }, { marker: "Authorization" },
  ]) assert.throws(() => target({ ...cfg, ...change }, gateway))
  for (const edit of [
    { service_id: "control-panel" }, { app_owner_user_id: "other" }, { deployment: {} }, { app_id: "other" },
  ]) assert.throws(() => target(cfg, { ...gateway, app_info: { notes: { ...app, ...edit } } }))
  assert.throws(() => target(cfg, { ...gateway, app_info: { notes: app, other: app } }))
})

test("应用会话 · 检查和批次分别轮换，使用目标应用会话，同批按需续期并合并并发请求", async () => {
  const { calls, session, advance } = fixture()
  await session.login("fixture")
  const grant = createGrant({ minutes: 30, batches: 1 }, readTask(cfg.task), session, signal)
  assert.ok((await grant.dispatch("check")).ok)
  advance(850_000)
  await Promise.all(["a", "b"].map(name => session.request("/api/" + name, request)))
  advance(950_000)
  assert.ok((await grant.dispatch("run")).ok)
  assert.equal(await session.close(), true)
  assert.deepEqual(calls.filter(x => x[0] === "rotate").map(x => x[1]), ["rotate-0", "rotate-1", "rotate-2"])
  assert.deepEqual(calls.filter(x => x[0] === "read").map(x => x[1]),
    ["access-1", "access-2", "access-2", "access-3", "access-3", "access-3"])
  assert.deepEqual(calls.at(-1), ["logout", "rotate-3"])
  await assert.rejects(session.request("/api/a", request))
})

test("应用会话 · 错误登录主体、目标、权限或过期会话阻止发送，只注销已返回的轮换凭据", async () => {
  for (const edit of [
    { sub: "bob" }, { principal_kind: "app" }, { external: true }, { sudo: true },
    { restricted: true }, { resource_share: {} }, { exp: 70 }, { exp: null },
  ]) {
    const { session, hub, calls } = fixture()
    await session.login("fixture")
    const old = hub.claims
    hub.claims = () => ({ ...old(), ...edit })
    await assert.rejects(session.refresh(signal))
    await assert.rejects(session.request("/api/a", request))
    assert.ok(await session.close())
    assert.deepEqual(calls.at(-1), ["logout", "rotate-1"])
  }
  for (const fail of ["login", "verify", "missing", "rpc"]) {
    const { session, hub, calls } = fixture()
    if (fail === "login") {
      const login = hub.login
      hub.login = async (...params) => ({ ...await login(...params), user_info: { user_id: "other" } })
      await assert.rejects(session.login("fixture"))
    } else {
      await session.login("fixture")
      if (fail === "verify") hub.verify = async () => false
      if (fail === "missing") hub.rotate = async () => ({})
      if (fail === "rpc") hub.rotate = async () => { throw Error("private") }
      const grant = createGrant({ minutes: 1, batches: 1 }, readTask(cfg.task), session, signal)
      assert.deepEqual(await grant.dispatch("run"), { error: "refresh", remaining: 0 })
    }
    assert.ok(await session.close())
    assert.deepEqual(calls.at(-1), ["logout", fail === "verify" ? "rotate-1" : "rotate-0"])
    assert.equal(calls.some(c => c[0] === "read"), false)
  }
})

test("应用会话 · 每次发送前再次检查部署，清理不续期，过期不能继续发送", async () => {
  for (const field of ["generation", "digest", "appDoc", "host", "instance"]) {
    const { current, session, calls } = fixture()
    await session.login("fixture")
    current[field] = "changed"
    await assert.rejects(session.request("/api/notes", request))
    assert.equal(calls.length, 1)
    assert.ok(await session.close())
  }
  const { session, calls, advance } = fixture()
  await session.login("fixture")
  advance(901_000)
  await assert.rejects(session.request("/api/end", { ...request, body: {}, cleanup: true }))
  assert.equal(calls.length, 1)
  await session.close()
})

test("应用会话 · SDK 仅连接本机 Verify Hub，按登录序号散列，不跟随重定向", async () => {
  const sdk = {
    buckyos: {
      hashPassword: (owner, secret, seq) => {
        assert.equal(secret, "fixture")
        return owner + "-" + seq
      },
      kRPCClient: class {
        constructor(url, token, _seq, { fetcher }) {
          assert.equal(token, null)
          this.send = params => fetcher(url, { body: JSON.stringify(params) })
        }
        call(method, params) { return this.send({ method, ...params }) }
      },
    },
    VerifyHubClient: class {
      constructor(rpc) { this.rpc = rpc }
      setSeq(seq) { this.seq = seq }
      loginByPassword(params) {
        assert.equal(params.login_nonce, this.seq)
        assert.equal(params.password, "alice-" + this.seq)
        return this.rpc.send(params)
      }
    },
  }
  const hub = verifyHub(sdk, (url, init) => {
    assert.equal(url, "http://127.0.0.1:3180/kapi/verify-hub")
    assert.equal(init.redirect, "error")
    assert.ok(!init.body.includes("fixture"))
    return JSON.parse(init.body)
  })
  const expected = { kind: "app", app_instance_id: instance }
  assert.deepEqual((await hub.login("alice", "fixture", expected)).target, expected)
  assert.deepEqual(await hub.logout("latest"), { method: "logout", refresh_token: "latest" })
})

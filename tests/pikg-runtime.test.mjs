import test from "node:test"
import assert from "node:assert/strict"
import { readFile, readdir, stat } from "node:fs/promises"
import { join } from "node:path"
import { fixture } from "./fixtures/pikg.mjs"
import { sessionFor, temporary } from "../tools/pikg-delivery/runtime.mjs"

async function harness(dir, auth, { invalid, fail } = {}) {
  const { cfg, entry } = fixture()
  const controller = new AbortController()
  const calls = [], commands = [], logins = [], prompts = []
  const endpoint = "http://127.0.0.1:3180/kapi/"
  class Rpc {
    constructor(url, token, seq, { fetcher }) {
      Object.assign(this, { url, token, seq, fetcher })
    }
    async call(method, params) {
      await this.fetcher(this.url, {})
      calls.push({ url: this.url, token: this.token, method, params })
      if (method === "logout") return true
      if (method.endsWith(".create")) return { share: { share_id: "sh_new" } }
      return { ok: true }
    }
  }
  class Hub {
    constructor(rpc) {
      this.rpc = rpc
    }
    async loginByPassword(proof) {
      assert.equal(this.rpc.url, endpoint + "verify-hub")
      assert.equal(this.rpc.seq, proof.login_nonce)
      assert.equal(proof.password, "hashed")
      assert.deepEqual(proof.target, { kind: "system", service_id: "control-panel" })
      logins.push("login")
      return { session_token: "ordinary", refresh_token: "renew" }
    }
    async sudoByPassword(proof) {
      assert.equal(proof.password, "hashed")
      logins.push(proof.expires_in_secs)
      return { session_token: "privileged" }
    }
  }
  const sdk = {
    buckyos: { kRPCClient: Rpc, hashPassword: () => "hashed" }, VerifyHubClient: Hub,
    parseSessionTokenClaims(value) {
      assert.equal(value, "privileged")
      return { sub: cfg.owner, principal_kind: "user", target_kind: "system", appid: "control-panel",
        sudo: true, exp: Math.floor(Date.now() / 1000) + 180, ...invalid }
    },
  }
  const cli = async args => {
    assert.ok(!/sensitive|ordinary|privileged|renew/.test(JSON.stringify(args)))
    assert.equal(args[args.indexOf("--zone") + 1], cfg.zone)
    if (auth === "identity") {
      assert.equal(args[args.indexOf("--identity") + 1], cfg.owner)
      assert.ok(!args.includes("--session-token-file"))
      commands.push("key")
    } else {
      const path = args[args.indexOf("--session-token-file") + 1]
      assert.equal((await stat(path)).mode & 0o777, 0o600)
      commands.push(await readFile(path, "utf8"))
    }
    if (fail) throw Error("cli interrupted")
  }
  const session = await sessionFor(dir, cfg, cli, controller.signal, sdk, auth, async owner => {
    prompts.push(owner)
    return "sensitive"
  }, async (url, init) => {
    assert.ok([endpoint + "control-panel", endpoint + "verify-hub"].includes(url))
    assert.equal(init.redirect, "error")
    init.signal.throwIfAborted()
  })
  return { session, controller, calls, commands, logins, prompts, content_id: entry.content_id }
}

test("PIKG · 普通口令仅在写入前二次确认，提权文件用完即删，取消后仍注销普通会话", () => temporary(async dir => {
  const { session, controller, calls, commands, logins, prompts } = await harness(dir, "password")
  for (const args of [["auth", "whoami"], ["app", "install", "f", "--dry-run"], ["app", "published"]]) {
    await session.run(args)
  }
  assert.deepEqual(logins, ["login"])
  await session.run(["app", "install", "f"])
  await session.run(["app", "status", "f"])
  await session.run(["app", "publish", "f"])
  assert.deepEqual(commands, ["ordinary", "ordinary", "ordinary", "privileged", "ordinary", "privileged"])
  assert.deepEqual(logins, ["login", 180, 180])
  assert.equal(prompts.length, 3)
  assert.deepEqual(await readdir(dir), ["session-token"])
  controller.abort()
  assert.equal(await session.close(), true)
  assert.equal(calls[0].method, "logout")
  assert.equal(calls[0].params.refresh_token, "renew")
}))

test("PIKG · 提权身份、范围、期限不符不提交，子进程失败清理临时文件", async () => {
  for (const invalid of [{ sub: "bob" }, { appid: "other" }, { exp: 0 }, { exp: 4102444800 },
    { sudo: false }, { restricted: true }, { external: true }, null]) {
    await temporary(async dir => {
      const { session, commands } = await harness(dir, "password", { invalid, fail: true })
      await assert.rejects(session.run(["app", "publish", "f"]), invalid ? /二次确认/ : /interrupted/)
      assert.equal(commands.length, invalid ? 0 : 1)
      await assert.rejects(stat(join(dir, "confirmation")), { code: "ENOENT" })
      assert.equal(await session.close(), true)
    })
  }
})

test("PIKG · 旧临时会话维持 600 秒，显式私钥模式仅委托 CLI，不索要口令或管理分享", async () => {
  for (const auth of ["temporary", "identity"]) await temporary(async dir => {
    const { session, logins, commands, calls, prompts } = await harness(dir, auth)
    await session.run(["app", "install", "f"])
    assert.deepEqual(logins, auth === "temporary" ? [600] : [])
    assert.deepEqual(commands, auth === "temporary" ? ["privileged"] : ["key"])
    assert.equal(prompts.length, logins.length)
    if (auth === "identity") {
      assert.deepEqual(await readdir(dir), [])
      await assert.rejects(session.shareRpc("list", {}))
      assert.throws(() => session.files())
    }
    await session.close()
    assert.equal(calls.length, 0)
  })
})

test("PIKG · 货架 kRPC 只用本机 Control Panel，取消后仅允许按本次对象及新编号撤销", () => temporary(async dir => {
  const { session, controller, calls, logins, content_id } = await harness(dir, "password")
  const rpc = session.shareRpc
  await rpc("list", { content_id })
  await rpc("create", { content_id, expires_in: 86400 })
  controller.abort()
  await assert.rejects(rpc("revoke", { content_id, share_id: "sh_old" }, true), /撤销范围/)
  await assert.rejects(rpc("revoke", { content_id: "other", share_id: "sh_new" }, true), /撤销范围/)
  await rpc("revoke", { content_id, share_id: "sh_new" }, true)
  await rpc("list", { content_id }, true)
  assert.deepEqual(calls.map(c => c.method), ["list", "create", "revoke", "list"].map(a => "apps.shelf.share." + a))
  assert.deepEqual(calls.map(c => c.token), ["ordinary", "privileged", "privileged", "ordinary"])
  assert.ok(calls.every(c => c.url.endsWith("/kapi/control-panel")))
  assert.deepEqual(logins, ["login", 180])
  await session.close()
}))

import test from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { readFile, stat, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { admin, bytes, candidate, fixture } from "./fixtures/pikg.mjs"
import { checkSession, deliver, options } from "../tools/pikg-delivery/cli.mjs"
import { checkInfo, snapshot, validateConfig } from "../tools/pikg-delivery/package.mjs"
import { cliEnvironment, decode, sudo, temporary, zoneCheck } from "../tools/pikg-delivery/runtime.mjs"

test("PIKG · 禁止隐式写入、重复参数、错误回执和配置", () => {
  const args = ["test.pikg", "--config", "test.json"]
  for (const cmd of ["install", "upgrade", "publish", "share"]) {
    assert.throws(() => options([cmd, ...args]), /apply/)
    assert.equal(options([cmd, ...args, "--apply"]).intent, cmd)
  }
  assert.throws(() => options(["published", ...args, "--apply"]))
  assert.throws(() => options(["check", ...args, "--config", "second.json"]))
  assert.throws(() => options(["verify", ...args]))
  assert.throws(() => options(["plan", "test.pikg"]))
  const { cfg } = fixture()
  for (const edit of [
    { endpoint: "https://elsewhere.invalid" }, { folder: "../private" }, { zone: "other/path" },
    { owner: "a/b" }, { grant: ["a", "a"] }, { probes: [{ path: "//other", status: 200 }] },
  ]) assert.throws(() => validateConfig({ ...cfg, ...edit }))
  assert.throws(() => zoneCheck({ node_info: { this_zone_host: "wrong" } }, cfg))
})

test("PIKG · 两种包按身份、授权声明、子包、存储、签名与完整摘要核对", () => {
  for (const type of ["web", "script"]) {
    const { cfg, info } = fixture(type)
    assert.equal(checkInfo(info, bytes, cfg).app.app_type, cfg.appType)
    for (const edit of [
      { valid: false }, { canonical_match: false }, { offline_content_validation: "skipped" },
      { pikg_digest: "invalid" }, { subpackages: [{ key: "other" }] },
      { app: { ...info.app, app_id: "other" } }, { signature_validation: "invalid" },
      { app_doc: { ...info.app_doc, service_config_tips: {} } },
      { app_doc: { ...info.app_doc, version: "8.0.0" } },
    ]) assert.throws(() => checkInfo({ ...info, ...edit }, bytes, cfg))
    assert.throws(() => checkInfo(info, bytes, { ...cfg, requireSigned: true }))
    assert.throws(() => checkInfo(info, bytes, { ...cfg, appDid: "did:bns:bad.alice" }))
    const signed = { ...info, signature_validation: "verified", signature: { signer_did: "did:bns:alice" } }
    assert.equal(checkInfo(signed, bytes, { ...cfg, requireSigned: true }).signer, "did:bns:alice")
  }
})

test("PIKG · 命令行 check 使用私有快照，摘要错误先于外部命令失败，异常后清理", async () => {
  const { cfg, info } = fixture()
  let folder
  await assert.rejects(temporary(async dir => {
    folder = dir
    const path = join(dir, "test.pikg")
    await writeFile(path, bytes)
    await writeFile(path + ".sha256", info.pikg_digest.slice(7) + "  test.pikg\n")
    const pkg = await snapshot(path, dir, async ([group, action, file]) => {
      assert.deepEqual([group, action], ["pikg", "info"])
      assert.notEqual(file, path)
      assert.equal((await stat(file)).mode & 0o777, 0o600)
      return info
    }, cfg, info.pikg_digest)
    await writeFile(path, "changed")
    assert.deepEqual(await readFile(pkg.path), bytes)
    const cli = fileURLToPath(new URL("../tools/pikg-delivery/cli.mjs", import.meta.url))
    const result = spawnSync(process.execPath, [cli, "check", path], { encoding: "utf8" })
    assert.equal(result.status, 1)
    assert.match(result.stderr, /sha256/)
    await snapshot(path, dir, assert.fail, cfg, info.pikg_digest)
  }), /指定 SHA/)
  await assert.rejects(stat(folder), { code: "ENOENT" })
  assert.throws(() => decode('{"ok":true,"data":{}}', true))
  assert.throws(() => decode("secret", true), error => !error.message.includes("secret"))
})

function installer(pkg, kind, { account = admin, mutate = () => {}, fetched, fail, prior = pkg.declared } = {}) {
  const log = []
  const io = {
    planFile: "/fixture/plan.json", probe: async () => "https://app.example.test/", wait: async () => {}, attempts: 2,
    async run(args, input) {
      const [, action] = args
      log.push({ action, args, input })
      if (action === "whoami") return account
      if (action === "fetch") return { preflight: fetched }
      if (action === "get") return { details: {
        app_instance_id: pkg.instance, summary: { version: pkg.app.version }, spec: { permission: prior },
      } }
      if (action === "status") return {
        app_instance_id: pkg.instance, app_did: pkg.app.did, app_version: pkg.app.version,
        desired_deployment: { pikg_digest: pkg.digest }, deployment: { state: "running" },
      }
      assert.equal(action, "install")
      if (kind === "FRESH_INSTALL" && !args.includes("--plan")) throw Object.assign(Error(), { code: "PLAN_REQUIRED" })
      if (!args.includes("--dry-run")) {
        if (fail) throw fail
        return { task_id: 1 }
      }
      const p = {
        source: { pikg_digest: pkg.digest.slice(7) },
        plan: { plan_use: kind, owner_user_id: "alice", app_instance_id: pkg.instance,
          app: { did: pkg.app.did, version: pkg.app.version, object_id: pkg.app.app_doc_object_id },
          install_params: { permissions: prior } },
      }
      mutate(p)
      return p
    },
  }
  return { io, log, submits: () => log.filter(e => e.action === "install" && !e.args.includes("--dry-run")) }
}

for (const type of ["web", "script"]) {
  test("PIKG · " + type + " 首装与预检使用相同配置，升级保留已有授权，已满足时不写入", () => temporary(async dir => {
    const { cfg, pkg } = await candidate(dir, type)
    for (const [intent, kind] of [["plan", "FRESH_INSTALL"], ["install", "FRESH_INSTALL"],
      ["upgrade", "UPGRADE"], ["upgrade", "SATISFIED"]]) {
      const { io, log, submits } = installer(pkg, kind, kind === "FRESH_INSTALL" ? {} : { prior: [] })
      const result = await deliver(intent, pkg, cfg, io)
      assert.equal(result.plan, kind)
      if (kind === "FRESH_INSTALL") {
        assert.deepEqual(log.find(e => e.action === "fetch").input.install_params.permissions, pkg.declared)
      } else assert.ok(!log.some(e => e.action === "fetch"))
      assert.equal(submits().length, +(intent !== "plan" && kind !== "SATISFIED"))
      if (intent !== "plan") assert.equal(result.state, "running")
    }
  }))
}

const ordinary = { ...admin, principal_kind: "user", target_kind: "system", sudo: false }
const asserted = { ...ordinary, appid: "buckycli", auth_method: "assertion" }
const actor = { kind: "admin", owner_user_id: "alice", needs_password: false }

test("PIKG · 登录方式与会话身份、账号、目标匹配，设备或错用普通会话不能提交", () => {
  const { cfg } = fixture()
  checkSession(admin, cfg)
  checkSession({ ...ordinary, sudo: true }, cfg)
  checkSession(ordinary, cfg, "password")
  checkSession(asserted, cfg, "identity")
  for (const [account, mode] of [
    [ordinary, "temporary"], [admin, "password"], [asserted, "password"], [ordinary, "identity"],
    [{ ...ordinary, sudo: true }, "password"], [{ ...asserted, auth_method: "password" }, "identity"],
    [{ ...admin, target_kind: "app" }, "temporary"], [{ ...asserted, principal_kind: "device" }, "identity"],
    [{ ...ordinary, principal: "bob" }, "password"],
  ]) assert.throws(() => checkSession(account, cfg, mode), /会话账号/)
  for (const [code, hint] of [["SUDO_REQUIRED", /--auth password/], ["PERMISSION_DENIED", /设备/],
    ["POLICY_NOT_ALLOWED", /策略/]]) {
    const error = { code, message: "private detail", details: { reason: "session_not_allowed" } }
    assert.throws(() => decode(JSON.stringify({ error }), true),
      e => e.code === code && hint.test(e.message) && !e.message.includes(error.message))
  }
})

test("PIKG · 旧预检的缺项保持未知，管理员二次确认与 CLI 私钥身份分别处理", () => temporary(async dir => {
  const { cfg, pkg } = await candidate(dir)
  const legacy = await deliver("plan", pkg, cfg, installer(pkg, "UPGRADE").io)
  assert.deepEqual(legacy.preflight, { state: "unreported", actor: null, blockers: null })
  for (const [auth, account, kind, needs_password, state] of [
    ["password", ordinary, "admin", true, "confirmation"], ["identity", asserted, "cli", false, "clear"],
    ["temporary", admin, "admin", false, "clear"],
  ]) {
    const action = { ...actor, kind, needs_password }
    const preflight = { actor: { ...action, acting_agent: "private" }, blockers: [] }
    const { io, submits } = installer(pkg, "FRESH_INSTALL", { account, fetched: preflight, mutate: p => p.preflight = preflight })
    io.auth = auth
    const result = await deliver("install", pkg, cfg, io)
    assert.deepEqual(result.preflight, { actor: action, blockers: [], state })
    assert.equal(submits().length, 1)
  }
}))

test("PIKG · fetch 和最终预检的阻断项取并集，未知阻断与不一致身份均不写入", async () => {
  const { cfg, pkg } = fixture()
  const clear = { actor, blockers: [] }
  for (const [first, last] of [
    [["session_not_allowed"], []], [[], ["future_blocker"]], [["admin_required"], ["admin_required", "version_rejected"]],
  ]) {
    const { io, submits } = installer(pkg, "FRESH_INSTALL", {
      fetched: { actor, blockers: first }, mutate: p => p.preflight = { actor, blockers: last },
    })
    const { preflight } = await deliver("plan", pkg, cfg, io)
    assert.equal(preflight.state, "blocked")
    assert.deepEqual(preflight.blockers, [...new Set([...first, ...last])])
    await assert.rejects(deliver("install", pkg, cfg, io), /预检阻止提交/)
    assert.equal(submits().length, 0)
  }
  for (const invalid of [
    { actor, blockers: "bad" }, { actor, blockers: [{}] }, { actor, blockers: ["not a code"] },
    { ...clear, actor: { ...actor, kind: "cli" } }, { ...clear, actor: { ...actor, needs_password: true } },
    { ...clear, actor: { ...actor, owner_user_id: "bob" } }, { ...clear, actor: { ...actor, kind: "other" } },
  ]) {
    const { io, submits } = installer(pkg, "FRESH_INSTALL", { fetched: clear, mutate: p => p.preflight = invalid })
    await assert.rejects(deliver("install", pkg, cfg, io), /预检/)
    assert.equal(submits().length, 0)
  }
  for (const change of [{ kind: "agent" }, { kind: "cli" }, { kind: "none" }, { needs_password: true }]) {
    const { io, submits } = installer(pkg, "UPGRADE", {
      mutate: p => p.preflight = { actor: { ...actor, ...change }, blockers: [] },
    })
    await assert.rejects(deliver("upgrade", pkg, cfg, io), /预检|二次密码/)
    assert.equal(submits().length, 0)
  }
})

test("PIKG · 错目标、包、计划用途、升级新增授权和交互意图均在提交前拒绝", async () => {
  const { cfg, pkg } = fixture()
  for (const mutate of [
    x => x.plan.owner_user_id = "bob", x => x.plan.app_instance_id = "other",
    x => x.source.pikg_digest = "wrong", x => x.plan.app.object_id = "wrong",
    x => x.plan.app.version = "wrong", x => x.plan.app.did = "wrong",
    x => x.plan.plan_use = "FRESH_INSTALL", x => x.plan.install_params.permissions = [{ scope_path: "admin" }],
  ]) {
    const mock = installer(pkg, "UPGRADE", { mutate })
    await assert.rejects(deliver("upgrade", pkg, cfg, mock.io), /预检/)
    assert.equal(mock.submits().length, 0)
  }
  await assert.rejects(deliver("install", pkg, cfg, installer(pkg, "UPGRADE").io), /已有实例/)
  await assert.rejects(deliver("upgrade", pkg, cfg, installer(pkg, "FRESH_INSTALL").io), /首次安装/)
  await assert.rejects(deliver("plan", pkg, cfg, installer(pkg, "UPGRADE", { account: {} }).io), /会话/)
  const script = fixture("script")
  await assert.rejects(deliver("install", script.pkg, { ...script.cfg, grant: [] },
    installer(script.pkg, "FRESH_INSTALL").io), /预检权限/)
})

test("PIKG · 同版冲突和提交前换包不会重试或自动改版本，HTTPS 未就绪时有限等待", () => temporary(async dir => {
  const { cfg, pkg } = await candidate(dir)
  const fail = Object.assign(Error(), { code: "VERSION_REJECTED", details: {
    version_rejection: { code: "same_version_different_content" },
  } })
  const mock = installer(pkg, "UPGRADE", { fail })
  await assert.rejects(deliver("upgrade", pkg, cfg, mock.io), /升版/)
  assert.equal(mock.submits().length, 1)
  const ready = installer(pkg, "UPGRADE")
  let tries = 0
  ready.io.probe = async () => { if (!tries++) throw Error("starting") }
  await deliver("upgrade", pkg, cfg, ready.io)
  assert.equal(tries, 2)
  await writeFile(pkg.path, "changed")
  await assert.rejects(deliver("upgrade", pkg, cfg, ready.io), /副本/)
  assert.equal(ready.submits().length, 1)
}))

test("PIKG · CLI 子进程隔离旧会话、输出格式和用户配置，不修改父进程", () => {
  const parent = {
    BUCKYOS_APPCLIENT_SESSION_TOKEN: "old", BUCKYOS_TOOL_PROFILE: "other",
    BUCKYOS_TOOL_OUTPUT: "table", BUCKYOS_TOOL_ENDPOINT: "https://elsewhere.invalid",
  }
  const env = cliEnvironment("/private", parent)
  assert.deepEqual(env, { BUCKYOS_TOOL_OUTPUT: "json", BUCKYOS_TOOL_CONFIG_DIR: join("/private", "config") })
  assert.equal(parent.BUCKYOS_APPCLIENT_SESSION_TOKEN, "old")
})

test("PIKG · 运行状态错实例、旧版本、错摘要或服务失败不能通过验收", async () => {
  const { pkg, cfg } = fixture()
  for (const patch of [
    { app_instance_id: "wrong" }, { app_version: "0.1.0" },
    { desired_deployment: { pikg_digest: "wrong" } }, { deployment: { state: "start_failed" } },
  ]) {
    const { io } = installer(pkg, "SATISFIED")
    const run = io.run
    io.run = async args => args[1] === "status" ? { ...await run(args), ...patch } : run(args)
    await assert.rejects(deliver("status", pkg, cfg, io), /实例|就绪|运行/)
  }
})

test("PIKG · 临时凭证固定向本机 Control Panel 申请，密码仅传给 SDK 散列函数", async () => {
  const sdk = {
    buckyos: {
      hashPassword(owner, password, nonce) {
        assert.equal(owner, "alice")
        assert.equal(password, "sample-only")
        return "digest-" + nonce
      },
      kRPCClient: class {
        constructor(url, token, nonce, options) {
          assert.equal(url, "http://127.0.0.1:3180/kapi/verify-hub")
          assert.equal(token, null)
          this.nonce = nonce
          this.fetcher = options.fetcher
        }
      },
    },
    VerifyHubClient: class {
      constructor(rpc) { this.rpc = rpc }
      async sudoByPassword(params) {
        assert.equal(params.login_nonce, this.rpc.nonce)
        assert.equal(params.password, "digest-" + params.login_nonce)
        assert.deepEqual(params.target, { kind: "system", service_id: "control-panel" })
        assert.equal(params.expires_in_secs, 600)
        return this.rpc.fetcher("fixture", { body: JSON.stringify(params) })
      }
    },
  }
  const result = await sudo(sdk, "alice", "sample-only", new AbortController().signal, (_url, init) => {
    assert.equal(init.redirect, "error")
    assert.ok(!init.body.includes("sample-only"))
    return { session_token: "fixture" }
  })
  assert.equal(result, "fixture")
})

test("PIKG · 预检为 UPGRADE 时同一版本、实例、AppDoc 和摘要跳过提交，仍须验收", async () => {
  const { cfg, pkg } = fixture()
  const mock = installer(pkg, "UPGRADE")
  const run = mock.io.run
  const deployment = { app_instance_id: pkg.instance, app_doc_object_id: pkg.app.app_doc_object_id,
    pikg_digest: pkg.digest.slice(7) }
  mock.io.run = async args => {
    const result = await run(args)
    if (args[1] === "get") {
      result.details.spec.deployment = deployment
      result.status = await run(["app", "status", pkg.app.did])
      result.status.desired_deployment = { ...deployment, pikg_digest: pkg.digest }
    }
    return result
  }
  for (const intent of ["plan", "install", "upgrade"]) {
    const r = await deliver(intent, pkg, cfg, mock.io)
    assert.equal(r.plan, "UPGRADE")
    assert.equal(r.alreadyInstalled, true)
    if (intent !== "plan") assert.equal(r.state, "running")
  }
  assert.equal(mock.submits().length, 0)
  for (const key of ["app_instance_id", "app_doc_object_id", "pikg_digest"]) {
    const before = deployment[key]
    deployment[key] = "different"
    assert.equal((await deliver("plan", pkg, cfg, mock.io)).alreadyInstalled, false)
    deployment[key] = before
  }
  const get = mock.io.run
  mock.io.run = async args => {
    const result = await get(args)
    if (args[1] === "get") result.status.desired_deployment.pikg_digest = "other"
    return result
  }
  assert.equal((await deliver("plan", pkg, cfg, mock.io)).alreadyInstalled, false)
  assert.equal(mock.submits().length, 0)
})

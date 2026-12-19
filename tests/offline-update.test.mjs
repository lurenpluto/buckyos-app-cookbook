import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { cp, copyFile, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runInNewContext } from "node:vm"
import { buildOffline } from "../tools/offline-update/build.mjs"

const root = new URL("../tools/offline-update/", import.meta.url)
const config = JSON.parse(await readFile(new URL("examples/offline.json", root)))

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "offline-test-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await cp(new URL("examples/web", root), dir, { recursive: true })
  await copyFile(new URL("client.mjs", root), join(dir, "client.mjs"))
  return dir
}

test("命令生成可复现的清单，重排不影响结果，check 检出资源漂移且不改文件", async t => {
  const dir = await fixture(t)
  const cli = action => JSON.parse(execFileSync(process.execPath, [
    "tools/offline-update/cli.mjs", action, dir, "tools/offline-update/examples/offline.json"
  ], { encoding: "utf8", stdio: "pipe" }))
  assert.throws(() => cli("check"), /缺失/)
  const built = cli("build")
  assert.equal(built.files, 3)
  assert.equal((await buildOffline(dir, { ...config, files: config.files.toReversed() })).build, built.build)
  assert.equal(cli("check").build, built.build)
  const previous = await readFile(join(dir, "sw.js"))
  await writeFile(join(dir, "main.js"), "void 0")
  assert.throws(() => cli("check"), /不一致/)
  assert.deepEqual(await readFile(join(dir, "sw.js")), previous)
  assert.notEqual(cli("build").build, built.build)
  await assert.rejects(buildOffline(dir, { ...config, app: "other" }), /拒绝覆盖/)
})

test("拒绝越界、动态资源、符号链接与已有手写 worker", async t => {
  const dir = await fixture(t)
  for (const path of ["../main.js", "/app.js", "a\\b.js", "a//b.js", "a/./b.js", "%2f.js", "a.js?v", "a.js#x",
    ".env", "token.json", "api", "sw.js", "index.html", "a.js.map", "private.html", null]) {
    await assert.rejects(buildOffline(dir, { ...config, files: ["index.html", path] }), /files/)
  }
  for (const invalid of [{ app: "../app" }, { version: "" }, { files: ["main.js"] }, { cacheAll: true }]) {
    await assert.rejects(buildOffline(dir, { ...config, ...invalid }))
  }
  await symlink(join(dir, "main.js"), join(dir, "linked.js"))
  await assert.rejects(buildOffline(dir, { ...config, files: ["index.html", "linked.js"] }), /符号链接/)
  await writeFile(join(dir, "sw.js"), "existing")
  await assert.rejects(buildOffline(dir, config), /拒绝覆盖/)
  assert.equal(await readFile(join(dir, "sw.js"), "utf8"), "existing")
})

const scope = "https://demo.invalid/app/"
const source = { type: "window", url: scope, id: "current" }

async function worker(t) {
  const dir = await fixture(t)
  const { build } = await buildOffline(dir, config)
  const js = await readFile(join(dir, "sw.js"), "utf8")
  const handlers = {}
  const stored = new Map()
  const removed = []
  const state = { windows: [source], skips: 0, claimed: 0, waiting: true }
  const cache = {
    async addAll(requests) {
      if (state.broken) throw new Error("unavailable")
      for (const request of requests) stored.set(request.url, request)
    },
    async keys() { return [...stored.values()] },
    async match(url) { return stored.get(url) }
  }
  const caches = {
    async open(name) { state.cache = name; return cache },
    async keys() { return [state.cache, ...state.others] },
    async delete(name) { removed.push(name) }
  }
  const self = {
    registration: { scope, get waiting() { return state.waiting } },
    addEventListener(name, fn) { handlers[name] = fn },
    clients: { async matchAll() { return state.windows }, async claim() { state.claimed++ } },
    async skipWaiting() { state.skips++ }
  }
  runInNewContext(js, { self, caches, Request, URL, fetch: () => "network" })
  const dispatch = (type, fields) => {
    let result
    handlers[type]({ waitUntil(p) { result = p }, respondWith(p) { result = p }, ...fields })
    return result
  }
  const message = async (data, sender = source) => {
    let reply
    await dispatch("message", {
      data: { app: config.app, type: "offline:activate", build, expires: Date.now() + 5000, ...data },
      source: sender, ports: [{ postMessage(value) { reply = value } }]
    })
    return reply
  }
  await dispatch("install")
  return { build, state, stored, removed, message, dispatch }
}

test("只预取有完整性校验的匿名静态资源，激活只清自己的旧缓存", async t => {
  const { state, stored, dispatch, removed, build } = await worker(t)
  assert.equal(state.skips, 0)
  assert.equal(state.claimed, 0)
  assert.equal(stored.size, config.files.length)
  const req = stored.get(scope + "client.mjs")
  const hash = createHash("sha256").update(await readFile(new URL("client.mjs", root))).digest("base64")
  assert.equal(req.integrity, "sha256-" + hash)
  assert.deepEqual([req.cache, req.credentials, req.redirect], ["no-store", "omit", "error"])
  const old = state.cache.replace(build, "a".repeat(64))
  state.others = [old, old.replace(config.app, "other"), old.replace("app%2F", "other%2F"), old + "/data", "drafts"]
  await dispatch("activate")
  assert.deepEqual(removed, [old])
  assert.equal(state.claimed, 1)
})

test("根入口和静态资源来自同一版，API、回调、带参数和授权的请求交给网络", async t => {
  const { dispatch, stored } = await worker(t)
  const get = (url, fields = {}) => dispatch("fetch", {
    request: { method: "GET", url, mode: "navigate", headers: new Headers(), ...fields }
  })
  assert.equal((await get(scope)).url, scope + "index.html")
  assert.equal((await get(scope + "main.js")).url, scope + "main.js")
  for (const url of ["https://other.invalid/app/main.js", scope + "?ticket=example", scope + "main.js?v",
    scope + "kapi/nfs-server/", scope + "sso/callback", scope + "sw.js", scope + "documents/objects/test"]) {
    assert.equal(get(url), undefined)
  }
  assert.equal(get(scope, { method: "POST" }), undefined)
  for (const key of ["authorization", "range"]) {
    assert.equal(get(scope, { headers: new Headers({ [key]: "example" }) }), undefined)
  }
  stored.clear()
  assert.equal(await get(scope), "network")
  assert.equal(stored.size, 0)
})

test("核对发送窗口、版本和有效期，其他应用窗口不阻塞，缺件补齐前不接管", async t => {
  const { state, stored, message, build } = await worker(t)
  assert.equal((await message({ type: "offline:info" })).build, build)
  assert.equal(await message({ app: "other" }), undefined)
  assert.equal(await message({}, { ...source, url: "https://demo.invalid/another/" }), undefined)
  assert.equal(await message({ build: "old" }), "changed")
  assert.equal(await message({ expires: 1 }), "changed")
  state.windows.push({ ...source, id: "peer" })
  assert.equal(await message({}), "busy")
  state.windows[1].url = "https://demo.invalid/other/"
  stored.delete(scope + "main.js")
  state.broken = true
  assert.equal(await message({}), "incomplete")
  assert.equal(state.skips, 0)
  state.broken = false
  assert.equal(await message({}), "activating")
  assert.equal(state.skips, 1)
  assert.ok(stored.has(scope + "main.js"))
})

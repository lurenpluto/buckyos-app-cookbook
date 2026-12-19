import test from "node:test"
import assert from "node:assert/strict"
import { watchOfflineUpdates } from "../tools/offline-update/client.mjs"

async function setup(t, { warm = true, auto = true } = {}) {
  const origin = "https://demo.invalid"
  const scope = origin + "/app/"
  const pending = new EventTarget()
  pending.state = "installed"
  const reg = new EventTarget()
  const sw = new EventTarget()
  const events = []
  const ready = Promise.withResolvers()
  const activated = Promise.withResolvers()
  const state = {
    reply: "activating", save: () => true, requests: 0, reloads: 0, events, sw, reg, pending,
    active: activated.promise,
    control() {
      sw.controller = pending
      sw.dispatchEvent(new Event("controllerchange"))
    },
    finish() {
      pending.state = "activated"
      reg.waiting = null
      pending.dispatchEvent(new Event("statechange"))
    }
  }
  reg.active = sw.controller = {
    postMessage(data, [port]) { port.postMessage({ version: "1", build: "previous" }) }
  }
  reg.update = async () => {}
  if (warm) reg.waiting = pending
  pending.postMessage = (data, [port]) => {
    if (data.type === "offline:info") return port.postMessage({ version: "2", build: "test" })
    state.requests++
    state.request = data
    port.postMessage(state.reply)
    activated.resolve()
    if (auto && state.reply === "activating") {
      state.finish()
      state.control()
    }
  }
  sw.register = async (...args) => { state.registration = args; return reg }
  const document = Object.assign(new EventTarget(), { baseURI: scope + "index.html", hidden: false })
  const globals = { document, window: new EventTarget(), location: { origin }, navigator: { serviceWorker: sw, onLine: true } }
  for (const [name, value] of Object.entries(globals)) {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, name)
    Object.defineProperty(globalThis, name, { configurable: true, value })
    t.after(() => {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else delete globalThis[name]
    })
  }
  const updater = await watchOfflineUpdates({
    app: "demo", prepare: args => state.save(args),
    onChange(value) {
      events.push(value)
      if (value.version) ready.resolve()
    },
    reload: () => state.reloads++
  })
  t.after(() => updater.dispose())
  assert.deepEqual(state.registration, [scope + "sw.js", { scope, updateViaCache: "none" }])
  if (!warm) {
    assert.equal(events.at(-1).version, undefined)
    pending.state = "installing"
    reg.installing = pending
    reg.dispatchEvent(new Event("updatefound"))
    reg.installing = null
    reg.waiting = pending
    pending.state = "installed"
    pending.dispatchEvent(new Event("statechange"))
  }
  await ready.promise
  return { updater, state, events, reg }
}

test("回到正在使用的同一构建时不提示重复切换", async t => {
  const { updater, state, reg, events } = await setup(t)
  reg.active.postMessage = (data, [port]) => port.postMessage({ version: "2", build: "test" })
  await updater.check()
  assert.equal(events.at(-1).version, undefined)
  assert.equal(await updater.apply(), false)
  assert.equal(state.requests, 0)
})

test("发现新版本后允许推迟和重新查看，保存必须明确成功", async t => {
  const { updater, state, events } = await setup(t, { warm: false })
  updater.defer()
  assert.equal(events.at(-1).deferred, true)
  assert.equal(await updater.apply(), false)
  await updater.check()
  assert.equal(events.at(-1).deferred, false)
  navigator.onLine = false
  assert.equal(await updater.apply(), false)
  assert.equal(events.at(-1).error, "offline")
  navigator.onLine = true
  for (const save of [() => false, () => undefined, () => { throw new Error("private") }]) {
    state.save = save
    assert.equal(await updater.apply(), false)
    assert.equal(events.at(-1).error, "save")
    assert.equal(events.at(-1).applying, false)
  }
  assert.equal(state.requests, 0)
  assert.equal(state.reloads, 0)
})

test("正在保存时冻结界面，拒绝重复提交，接管和激活全部完成才刷新一次", async t => {
  const { updater, state, events } = await setup(t, { auto: false })
  const saved = Promise.withResolvers()
  state.save = () => saved.promise
  const result = updater.apply()
  assert.equal(events.at(-1).applying, true)
  assert.equal(await updater.apply(), false)
  assert.equal(state.requests, 0)
  saved.resolve(true)
  await state.active
  assert.equal(state.request.build, "test")
  assert.equal(state.requests, 1)
  state.control()
  assert.equal(state.reloads, 0)
  state.finish()
  assert.equal(await result, true)
  assert.equal(await updater.apply(), false)
  assert.equal(state.reloads, 1)
})

test("部署复查失败、候选版本过期或正在安装另一个版本时均停止", async t => {
  const { updater, state, events, reg } = await setup(t)
  reg.update = async () => { throw new Error("network") }
  assert.equal(await updater.apply(), false)
  assert.equal(events.at(-1).error, "unavailable")
  reg.update = async () => { reg.installing = {} }
  assert.equal(await updater.apply(), false)
  assert.equal(events.at(-1).error, "changed")
  reg.update = async () => { reg.installing = null; reg.waiting = {} }
  assert.equal(await updater.apply(), false)
  assert.equal(events.at(-1).version, undefined)
  assert.equal(state.requests, 0)
  assert.equal(state.reloads, 0)
})

test("保存超时触发取消信号，迟到回执不能触发接管", async t => {
  const { updater, state, events } = await setup(t)
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const saved = Promise.withResolvers()
  let signal
  state.save = task => { signal = task.signal; return saved.promise }
  const result = updater.apply()
  t.mock.timers.tick(15001)
  assert.equal(await result, false)
  assert.equal(signal.aborted, true)
  saved.resolve(true)
  await Promise.resolve()
  assert.equal(state.requests, 0)
  assert.equal(events.at(-1).error, "save")
})

test("其他窗口和缺件允许重试，页面卸载后不再切换", async t => {
  const { updater, state, events } = await setup(t)
  for (const reason of ["busy", "incomplete"]) {
    state.reply = reason
    assert.equal(await updater.apply(), false)
    assert.equal(events.at(-1).error, reason)
  }
  updater.dispose()
  assert.equal(await updater.apply(), false)
  assert.equal(state.requests, 2)
  assert.equal(state.reloads, 0)
})

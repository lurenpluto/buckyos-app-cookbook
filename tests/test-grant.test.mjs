import assert from "node:assert/strict"
import { mkdtemp, rm, stat, chmod, readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createConnection } from "node:net"
import { test } from "node:test"
import { operate, options } from "../tools/test-grant/cli.mjs"
import { control, createGrant, limits } from "../tools/test-grant/grant.mjs"
import { demo, readTask } from "../tools/test-grant/tasks.mjs"
import { gomoku } from "../tools/test-grant/examples/gomoku.mjs"

const plan = { minutes: 1, batches: 2 }

async function local(t, options, setup) {
  const dir = await mkdtemp(join(tmpdir(), "grant-"))
  const started = Promise.withResolvers()
  const parent = new AbortController()
  const events = []
  const done = operate(options, setup, parent.signal, event => {
    events.push(event)
    if (event.ready) started.resolve(event)
  }, dir)
  done.catch(started.reject)
  t.after(async () => {
    parent.abort()
    await done.catch(() => {})
    await rm(dir, { recursive: true, force: true })
  })
  const { id } = await started.promise
  return { dir, id, done, parent, events, send: cmd => control(dir, id, cmd) }
}

test("授权 · 默认仅检查，拒绝重复参数、任意动作、未知目标和不合理额度", () => {
  assert.deepEqual(options(["open", "--config", "cfg"]), {
    command: "open", config: "cfg", minutes: 30, batches: 0,
  })
  for (const args of [
    ["open"], ["demo", "--config", "cfg"], ["demo", "--minutes", "0"], ["demo", "--minutes", "1441"],
    ["demo", "--batches", "2", "--batches", "3"], ["demo", "--batches", "1.2"], ["demo", "--run"],
    ["run", "1234567890abcdef", "--batches", "1"], ["run", "../not-an-id"], ["exec", "anything"],
  ]) assert.throws(() => options(args))
  for (const edit of [{ modelRequests: -1 }, { writes: 1.5 }, { cleanups: Infinity }, { run: undefined }]) {
    assert.throws(() => limits(plan, { ...demo().job, ...edit }))
  }
})

test("授权 · 只读套接字仅接受固定命令，检查才续期，停止后清除入口", async t => {
  const setup = demo()
  let refreshed = 0
  setup.session.refresh = async () => { refreshed++ }
  const { dir, id, done, events, send } = await local(t, { minutes: 10, batches: 0 }, setup)
  const path = join(dir, id + ".sock")
  assert.equal((await stat(path)).mode & 0o777, 0o600)
  await chmod(dir, 0o755)
  await assert.rejects(send("status"))
  await chmod(dir, 0o700)
  const raw = createConnection(path, () => raw.end("run 2"))
  let reply = ""
  for await (const chunk of raw) reply += chunk
  assert.equal(JSON.parse(reply).error, "invalid_command")
  const before = await send("status")
  assert.equal(before.maxModelRequests, 0)
  assert.equal((await send("run")).error, "read_only")
  assert.equal(refreshed, 0)
  assert.ok((await send("check")).ok)
  assert.equal(refreshed, 1)
  assert.deepEqual(await send("status"), { ...before, checks: 1 })
  assert.ok((await send("stop")).stopping)
  await done
  assert.equal(events.at(-1).loggedOut, true)
  await assert.rejects(stat(path), { code: "ENOENT" })
  await assert.rejects(send("check"))
})

test("授权 · 先扣批次，操作串行，脱敏汇总，用尽即关闭", async t => {
  const setup = demo()
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  const run = setup.job.run
  setup.job.run = async ctx => {
    entered.resolve()
    await release.promise
    await run(ctx)
    return { token: "private-data" }
  }
  const { dir, id, send, done, events } = await local(t, plan, setup)
  const first = send("run")
  await entered.promise
  try {
    const status = await send("status")
    assert.equal(status.remaining, 1)
    assert.equal(status.maxModelRequests, 2)
    assert.ok(status.busy)
    for (const command of ["run", "check"]) assert.equal((await send(command)).error, "busy")
  } finally {
    release.resolve()
  }
  assert.deepEqual(await first, {
    ok: true, remaining: 1, completed: 1, writes: 2, cleanups: 0, reservedModelRequests: 2,
  })
  assert.equal((await send("run")).remaining, 0)
  await done
  assert.equal(events.at(-1).reason, "exhausted")
  assert.equal(events.at(-1).completed, 2)
  const receipt = join(dir, id + ".json")
  assert.equal((await stat(receipt)).mode & 0o777, 0o600)
  const record = await readFile(receipt, "utf8")
  assert.doesNotMatch(record, /token|private-data/)
  assert.equal(JSON.parse(record).limits.writes, 2)
  assert.equal(JSON.parse(record).attemptedWrites, 4)
  assert.equal(JSON.parse(record).attemptedCleanups, 0)
  assert.equal(JSON.parse(record).reservedModelRequests, 4)
  assert.ok(JSON.parse(record).loggedOut)
  await assert.rejects(send("run"))
})

test("授权 · 绝对到期拦截续期后的请求，计时器可主动终止空闲窗口", async t => {
  let time = 0
  const session = { refresh() { time = 60_000 }, request: assert.fail }
  const grant = createGrant(plan, demo().job, session, new AbortController().signal, () => time)
  assert.equal((await grant.dispatch("run")).error, "expired")
  assert.equal(grant.status().remaining, 1)
  assert.equal((await grant.dispatch("check")).error, "closed")
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const idle = createGrant(plan, demo().job, session, new AbortController().signal)
  t.mock.timers.tick(60_000)
  assert.equal(idle.signal.reason, "expired")
})

test("授权 · 超额、检查失败、策略或请求异常均停止，失败批不重试，不回显原始结果", async () => {
  for (const stage of ["refresh", "check", "budget", "run", "cleanup"]) {
    const secret = () => { throw Error("private-token") }
    let calls = 0
    const session = {
      refresh: stage === "refresh" ? secret : async () => {},
      request: async () => { calls++; secret() },
    }
    const job = {
      writes: 1, modelRequests: 1, cleanups: 1,
      check: stage === "check" ? secret : async ctx => assert.equal(ctx.post, undefined),
      run: ({ post, cleanup }) => stage === "cleanup" ? cleanup("/end", {}) :
        post("/move", {}, stage === "budget" ? 2 : 1),
    }
    const grant = createGrant(plan, job, session, new AbortController().signal)
    assert.deepEqual(await grant.dispatch("run"), { error: stage, remaining: 1 })
    assert.equal(calls, +["run", "cleanup"].includes(stage))
    assert.equal((await grant.dispatch("run")).error, "closed")
    assert.doesNotMatch(JSON.stringify(grant.status()), /private-token/)
  }
})

test("授权 · 中断停止业务请求，最后一次受限清理完成后再注销", async t => {
  const setup = demo()
  const started = Promise.withResolvers()
  const log = []
  setup.job.cleanups = 1
  setup.job.run = async ({ signal, post, cleanup }) => {
    started.resolve()
    await new Promise(resolve => signal.addEventListener("abort", resolve))
    await assert.rejects(post("/move", {}, 1))
    await cleanup("/end", { id: 1 })
  }
  setup.session.request = async (path, opts) => {
    if (path === "/api/fixture") return { version: 1 }
    assert.ok(opts.cleanup && !opts.signal.aborted)
    log.push(path)
  }
  setup.session.close = async () => { log.push("logout"); return true }
  const { send, parent, done } = await local(t, plan, setup)
  const running = send("run")
  await started.promise
  parent.abort()
  assert.equal((await running).error, "interrupted")
  await done
  assert.deepEqual(log, ["/end", "logout"])
})

test("授权 · 注销未确认时拒绝报告成功，登录异常也进入清理", async t => {
  const setup = demo()
  setup.session.close = async () => false
  const { dir, id, send, done, events } = await local(t, plan, setup)
  await send("stop")
  await assert.rejects(done)
  assert.equal(events.at(-1).loggedOut, false)
  assert.equal(JSON.parse(await readFile(join(dir, id + ".json"))).loggedOut, false)
  let closed = false
  setup.login = async () => { throw Error("login") }
  setup.session.close = async () => { closed = true; return true }
  await assert.rejects(operate(plan, setup, new AbortController().signal, () => {}))
  assert.ok(closed)
})

test("授权 · JSON 任务仅访问预设路径，拒绝越界请求并检测版本漂移", async () => {
  const check = { path: "/api/version", field: "version", equals: 1 }
  for (const path of ["//other", "https://other", "/api/../login", "/api/%2e%2e", "/api/a#b"]) {
    assert.throws(() => readTask({ check: { ...check, path } }))
  }
  assert.throws(() => readTask({ check, shell: "other" }))
  const spec = { check, steps: [{ path: "/api/ready", field: "ready", equals: true }] }
  let version = 1
  const calls = []
  const grant = createGrant(plan, readTask(spec), {
    refresh: async () => {},
    request: async (path, opts) => {
      assert.equal(opts.body, undefined)
      calls.push(path)
      return { ready: true, version }
    },
  }, new AbortController().signal)
  spec.steps[0].path = "/api/unplanned"
  assert.ok((await grant.dispatch("run")).ok)
  version++
  assert.equal((await grant.dispatch("run")).error, "check")
  assert.deepEqual(calls, ["/api/version", "/api/ready", "/api/version"])
})

test("授权 · 棋局固定完整策略组、目标和回合数，拒绝其他棋局与额外回合", async () => {
  const group = "a".repeat(64)
  const spec = { group: group.slice(0, 8), version: "0.11.0", turns: 1, autoTactics: false }
  const id = "b".repeat(36)
  let groups = [{ id: group }]
  const get = async path => path === "/api/config" ? { version: spec.version } : { groups }
  const job = gomoku(spec, async (api, params) => {
    assert.equal(params.group, group)
    await api("rooms", { opponent: "ai" })
    await assert.rejects(api("rooms/" + "c".repeat(36) + "/play", { type: "end", revision: 1 }))
    const path = "rooms/" + id + "/play"
    const move = { type: "move", aiGroup: group, revision: 1, autoTactics: false }
    await api(path, move)
    await assert.rejects(api(path, move))
    await api(path, { type: "end", revision: 2 })
    await api("rooms", { opponent: "xllm" })
  })
  const costs = []
  await job.prepare({ get })
  await job.run({
    post: async (_, body, cost) => {
      costs.push(cost)
      return { source: "create", state: { id: body.opponent === "ai" ? id : "d".repeat(36) } }
    },
    cleanup: async () => ({ state: { id, winner: "ended" } }),
  })
  assert.deepEqual(costs, [0, 1, 0])
  groups = [{ id: group.slice(0, 8) + "b".repeat(56) }]
  await assert.rejects(job.check({ get }))
  groups.push({ id: group })
  await assert.rejects(job.check({ get }))
})

test("授权 · 业务写次数和模型额度分别扣减，拒绝漏报成本和超限清理", async () => {
  for (const type of ["write", "model", "missing", "cleanup"]) {
    let calls = 0
    const session = { refresh: async () => {}, request: async () => { calls++ } }
    const job = {
      writes: type === "write" ? 1 : 2, modelRequests: 1, cleanups: 1, check: async () => {},
      async run({ post, cleanup }) {
        if (type === "cleanup") {
          await cleanup("/end", {})
          await cleanup("/end", {})
        } else {
          await post("/start", {}, 1)
          await post("/second", {}, type === "write" ? 0 : type === "missing" ? undefined : 1)
        }
      },
    }
    const grant = createGrant(plan, job, session, new AbortController().signal)
    assert.equal((await grant.dispatch("run")).error, type === "cleanup" ? "cleanup" : "budget")
    assert.equal(calls, 1)
    assert.equal(grant.status().completed, 0)
    assert.equal(grant.status().maxModelRequests, 0)
  }
})

test("授权 · 中止后的清理有独立截止时间，过期不会继续发送", async () => {
  const parent = new AbortController()
  let time = 0
  const job = {
    cleanups: 1, check: async () => {},
    async run({ cleanup }) {
      parent.abort()
      time += 10_001
      await cleanup("/end", { revision: 1 })
    },
  }
  const grant = createGrant(plan, job, { refresh: async () => {}, request: assert.fail }, parent.signal, () => time)
  assert.equal((await grant.dispatch("run")).error, "cleanup")
  assert.equal(grant.status().attemptedCleanups, 0)
})

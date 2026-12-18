import { once } from "node:events"
import { lstat } from "node:fs/promises"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { password, readJson } from "../../pikg-delivery/runtime.mjs"
import { operate } from "../cli.mjs"
import { control, requireValid } from "../grant.mjs"
import { loadSdk, openSession } from "../session.mjs"
import { binderTransport } from "./binder-bucket.mjs"
import { beginBinderReport, binder, createDocument, validateBinder, writesPerDocument } from "./binder.mjs"

const cases = ["stop", "lost-response", "sigterm", "expiry"]
const reasons = { stop: "stopped", "lost-response": "failed", sigterm: "interrupted", expiry: "expired" }
const plan = Object.freeze({ command: "open", minutes: 1, batches: 1 })
const usage = "binder-lifecycle.mjs --run --config FILE.json"

export async function lifecycleCase(scenario, connection, controller, create, terminate, folder = ".local/test-grant") {
  requireValid(cases.includes(scenario))
  let ready, running, receipt, report, injected = false
  const command = verb => control(folder, ready.id, verb)
  function output(row) {
    if (row.ready) {
      ready = row
      running = command("run").catch(() => { controller.abort() })
    } else if (row.ended) receipt = row
  }
  const job = binder(async (ctx, record) => {
    report = record
    report.scenario = scenario
    report.grantId = ready.id
    report.expires = ready.expires
    let commit
    const post = async (path, body, cost) => {
      const result = await ctx.post(path, body, cost)
      if (path === "/commit") {
        requireValid(result?.length === body.length && result.every(r => Number.isSafeInteger(r.version)))
        commit = body
        report.serverVersion = result[0].version
        if (scenario === "lost-response") {
          report.step = "response_dropped"
          injected = true
          throw Error("Injected response loss")
        }
      }
      return result
    }
    await create({ ...ctx, post }, report)
    const state = await command("status")
    requireValid(commit && state.busy && state.attemptedWrites === writesPerDocument(report.batchItems) && state.checks === 1 &&
      state.remaining === 0 && state.completed === 0 && state.expires === ready.expires &&
      report.serverVersion === report.initialVersion && !ctx.signal.aborted)
    report.step = "waiting"
    report.checkpoint = Date.now()
    if (scenario === "stop") {
      const reply = await command("stop")
      requireValid(reply.stopping === true)
    }
    if (scenario === "sigterm") terminate()
    if (!ctx.signal.aborted) await once(ctx.signal, "abort")
    report.cancelled = Date.now()
    requireValid(ctx.signal.reason === reasons[scenario])
    if (scenario === "expiry") requireValid(report.cancelled >= Date.parse(ready.expires))
    const blocked = await ctx.post("/commit", commit, 0).then(() => false, () => true)
    requireValid(blocked)
    report.step = ctx.signal.reason
    report.lateWriteBlocked = true
  }, run => beginBinderReport(run, folder))
  job.name = "binder-" + scenario
  job.writes = 9
  try {
    await operate(plan, { ...connection, job }, controller.signal, output, folder)
  } catch (error) {
    if (!injected || receipt?.failure !== "run") throw error
  }
  const reply = await running
  const expected = reasons[scenario]
  requireValid(receipt?.loggedOut && !receipt.busy && receipt.completed === 0 && receipt.remaining === 0 &&
    receipt.reason === expected && receipt.failure === (injected ? "run" : undefined) &&
    receipt.attemptedWrites === writesPerDocument(report.batchItems) && receipt.attemptedCleanups === 1 && receipt.reservedModelRequests === 0 &&
    reply?.error === (injected ? "run" : expected) && report?.cleanup?.removed === 6 &&
    report.cleanup.remaining === 0 && report.cleanup.headAbsent &&
    (injected ? report.step === "response_dropped" : report.step === expected && report.lateWriteBlocked))
  const saved = await readJson(join(folder, ready.id + ".json"))
  requireValid(saved.loggedOut && saved.reason === expected && saved.expires === ready.expires)
  requireValid(await lstat(join(folder, ready.id + ".sock")).then(() => false, e => e.code === "ENOENT"))
  return { scenario, reason: expected, writes: receipt.attemptedWrites, removed: report.cleanup.removed,
    remainingKeys: report.cleanup.remaining, loggedOut: true, elapsedMs: Date.parse(receipt.ended) - Date.parse(report.started) }
}

async function main(args) {
  if (args.length === 1 && args[0] === "--help") return console.log(usage)
  requireValid(args.length === 3 && args[0] === "--run" && args[1] === "--config" && args[2])
  const config = await readJson(args[2])
  validateBinder(config.task, plan, config.appDid, await readJson("dapp_meta/app.json"))
  const sdk = await loadSdk()
  const { nativeCodec } = await import(pathToFileURL(resolve("src/storage/codec.ts")).href)
  const create = (ctx, report) => createDocument(ctx, report, nativeCodec(sdk.ndn))
  console.error("Binder", config.appDid, config.owner, config.zone, config.task.version)
  console.error("一次隐藏输入，自动顺序登录 4 次。每次 1 分钟 1 批，写入并清理 1 份合成文档，最多 9 次写入、1 次清理、0 次推理。")
  console.error("依次验证主动停止、提交回执丢失、本测试进程 SIGTERM 和自然到期。仅解除本批绑定。Ctrl+C 取消。")
  let secret
  try {
    for (const scenario of cases) {
      const controller = new AbortController()
      const interrupt = () => controller.abort()
      process.on("SIGINT", interrupt)
      process.on("SIGTERM", interrupt)
      try {
        const prompt = async (owner, signal) => {
          secret ??= await password(owner, signal)
          const value = secret
          if (scenario === cases.at(-1)) secret = undefined
          return value
        }
        const connection = await openSession(config, controller.signal, prompt, binderTransport)
        console.error("测试", scenario)
        const result = await lifecycleCase(scenario, connection, controller, create, () => process.kill(process.pid, "SIGTERM"))
        console.log(JSON.stringify(result))
      } finally {
        process.off("SIGINT", interrupt)
        process.off("SIGTERM", interrupt)
      }
    }
  } finally {
    secret = undefined
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    await main(process.argv.slice(2))
  } catch {
    console.error(usage, "验证中止，请核对当前场景、登录及 .local/test-grant 中的两份回执。请勿发送凭据。")
    process.exitCode = 1
  }
}

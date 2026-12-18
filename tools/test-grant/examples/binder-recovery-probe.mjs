import { lstat, readFile, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { password, readJson } from "../../pikg-delivery/runtime.mjs"
import { operate } from "../cli.mjs"
import { control, requireValid } from "../grant.mjs"
import { loadSdk, openSession } from "../session.mjs"
import { binderTransport } from "./binder-bucket.mjs"
import { pendingJournals } from "./binder-journal.mjs"
import { recover } from "./binder-recover.mjs"
import { beginBinderReport, binder, createDocument, validateBinder, writesPerDocument } from "./binder.mjs"

const plan = Object.freeze({ command: "open", minutes: 1, batches: 1 })
const usage = "binder-recovery-probe.mjs --run --config FILE.json"

export async function recoveryProbe(connect, controller, create, dir = ".local/test-grant", output = () => {}) {
  const { signal } = controller
  const result = { started: new Date().toISOString() }
  let run, opening, reply, receipt, expectedWrites, armed = false, blocked = false
  const stage = name => {
    result.stage = name
    output({ stage: name, run })
    signal.throwIfAborted()
  }
  stage("create")
  const job = binder(async (ctx, report) => {
    report.grantId = opening.id
    report.scenario = "recovery-probe"
    await create(ctx, report)
    expectedWrites = writesPerDocument(report.batchItems)
    ctx.signal.throwIfAborted()
    requireValid(Number.isSafeInteger(report.initialVersion) && report.initialVersion > 0)
    report.step = "simulate_cleanup_failure"
    armed = true
  }, id => {
    run = id
    return beginBinderReport(run, dir)
  })
  job.name = "binder-recovery-probe"
  job.writes = 9
  const original = await connect("create", undefined, () => {
    if (!armed) return
    blocked = true
    throw Error("Simulated cleanup outage")
  })
  try {
    try {
      await operate(plan, { ...original, job }, signal, row => {
        if (row.ready) {
          opening = row
          reply = control(dir, row.id, "run").catch(() => { controller.abort() })
        } else if (row.ended) receipt = row
      }, dir)
    } catch (error) {
      if (!blocked || receipt?.failure !== "cleanup" || receipt.loggedOut !== true) throw error
    }
    const saved = await readJson(join(dir, opening.id + ".json"))
    requireValid(blocked && (await reply)?.error === "cleanup" && saved.failure === "cleanup" &&
      saved.loggedOut === true && saved.reason === "failed" && saved.attemptedWrites === expectedWrites &&
      saved.attemptedCleanups === 1 && saved.completed === 0 && saved.reservedModelRequests === 0)
    requireValid(await lstat(join(dir, opening.id + ".sock")).then(() => false, e => e.code === "ENOENT"))
    result.original = { grantId: opening.id, ended: saved.ended, loggedOut: true, injected: saved.failure }
    const pending = async () => (await pendingJournals(dir)).find(row => row.run === run)
    stage("list")
    requireValid((await pending())?.intents === 6)
    result.discovered = true
    const journal = join(dir, "binder-recovery", run + ".json")
    const snapshot = await readFile(journal, "utf8")
    for (const command of ["inspect", "apply"]) {
      stage(command)
      const step = result[command] = {}
      const response = await recover(dir, { command, run }, async data => {
        requireValid(data.control === opening.id && data.entries.length === 6 &&
          data.entries.every(row => row.version !== null) && await readFile(journal, "utf8") === snapshot)
        return connect(command, data)
      }, signal, row => {
        if ("recoverySessionLoggedOut" in row) {
          step.loggedOut = row.recoverySessionLoggedOut
          return
        }
        const { found, conflicts, intents, uncertain } = row
        Object.assign(step, { found, conflicts, intents, uncertain })
        requireValid(found === 6 && conflicts === 0 && intents === 6 && uncertain === 0)
      })
      requireValid(step.loggedOut && response.loggedOut && response.cached === false && step.found === 6)
      step.ended = new Date().toISOString()
      if (command === "inspect") {
        requireValid(response.state === "pending" && (await pending())?.intents === 6)
      } else {
        requireValid(response.state === "recovered" && response.removed === 6 && response.remaining === 0 &&
          response.headAbsent && response.staleSocketRemoved === false)
        Object.assign(step, { removed: response.removed, remaining: response.remaining, headAbsent: true })
      }
    }
    stage("repeat")
    const finished = await readFile(journal, "utf8")
    const replay = await recover(dir, { command: "apply", run }, () => { throw Error("Unexpected login") }, signal)
    requireValid(replay.cached === true && replay.state === "recovered" && replay.removed === result.apply.removed &&
      replay.remaining === 0 &&
      await readFile(journal, "utf8") === finished && !await pending())
    result.replayLocal = true
    result.stage = "verified"
    return result
  } finally {
    if (run) {
      result.ended = new Date().toISOString()
      await writeFile(join(dir, "recovery-probe-" + run + ".json"), JSON.stringify(result) + "\n", { flag: "wx", mode: 0o600 })
    }
  }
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
  console.error("一次隐藏输入，依次登录 3 个普通应用会话。仅创建 1 份合成文档，最多 9 次写入，0 次推理。")
  console.error("模拟首次清理失败。确认注销后核对并解绑本批 6 个键，最后离线复查。中途退出可能留下待恢复清单。")
  const controller = new AbortController()
  const interrupt = () => controller.abort()
  process.once("SIGINT", interrupt)
  process.once("SIGTERM", interrupt)
  let secret
  try {
    const connect = (command, data, beforeSend) => {
      const prompt = async (owner, signal) => {
        secret ??= await password(owner, signal)
        const value = secret
        if (command === "apply") secret = undefined
        return value
      }
      const send = async (url, init) => {
        beforeSend?.()
        return fetch(url, init)
      }
      return openSession(config, controller.signal, prompt, (sdk, site, task) => binderTransport(sdk, site, task, send, data))
    }
    const print = row => console.log(JSON.stringify(row))
    print(await recoveryProbe(connect, controller, create, undefined, print))
  } finally {
    secret = undefined
    process.off("SIGINT", interrupt)
    process.off("SIGTERM", interrupt)
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    await main(process.argv.slice(2))
  } catch {
    console.error(usage, "实测中止。请先核对本机回执和 binder-recover.mjs list，仅处理本次 UUID。勿重新开批或发送凭据。")
    process.exitCode = 1
  }
}

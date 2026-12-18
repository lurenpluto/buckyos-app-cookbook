import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { readJson } from "../../pikg-delivery/runtime.mjs"
import { requireValid } from "../grant.mjs"
import { openSession } from "../session.mjs"
import { validateBinder } from "./binder.mjs"
import { binderTransport } from "./binder-bucket.mjs"
import { pendingJournals, runId, withJournal } from "./binder-journal.mjs"

const usage = "binder-recover.mjs list | inspect UUID --config FILE.json | apply UUID --config FILE.json"
const folder = ".local/test-grant"

export function argumentsForRecovery(args) {
  if (args.length === 1 && args[0] === "list") return { command: "list" }
  const [command, run, flag, config] = args
  requireValid(args.length === 4 && ["inspect", "apply"].includes(command) && flag === "--config" && config && runId.test(run))
  return { command, run, config }
}

export async function recover(dir, { command, run }, connect, signal, output = () => {}) {
  requireValid(command === "inspect" || command === "apply")
  return withJournal(dir, run, async (data, finish) => {
    const { session, login } = await connect(data)
    const result = { run, state: "pending", cached: false }
    try {
      signal.throwIfAborted()
      await login()
      const active = AbortSignal.any([signal, AbortSignal.timeout(60_000)])
      const guard = () => active.throwIfAborted()
      const plan = await session.request("/plan", { signal: active, guard })
      guard()
      const uncertain = data.entries.filter(row => row.version === null).length
      output({ ...plan, run, intents: data.entries.length, uncertain })
      if (plan.conflicts) result.state = "conflict"
      else if (command === "apply") {
        const cleanup = await session.request("/release", {
          body: { run }, signal: active, guard, cleanup: true,
        })
        requireValid(cleanup.remaining === 0 && cleanup.headAbsent)
        Object.assign(result, cleanup)
      }
    } finally {
      result.loggedOut = await session.close().catch(() => false)
      output({ recoverySessionLoggedOut: result.loggedOut })
    }
    requireValid(result.loggedOut === true)
    if (result.headAbsent) {
      result.staleSocketRemoved = await finish({ removed: result.removed, remaining: 0, headAbsent: true, recoverySessionLoggedOut: true })
      result.state = "recovered"
    }
    return result
  })
}

async function main(args) {
  if (args.length === 1 && args[0] === "--help") return console.log(usage)
  const plan = argumentsForRecovery(args)
  const print = row => console.log(JSON.stringify(row))
  if (plan.command === "list") return print(await pendingJournals(folder))
  const config = await readJson(plan.config)
  validateBinder(config.task, { batches: 0 }, config.appDid, await readJson("dapp_meta/app.json"))
  const parent = new AbortController()
  const interrupt = () => parent.abort()
  process.once("SIGINT", interrupt)
  process.once("SIGTERM", interrupt)
  try {
    const result = await recover(folder, plan, async data => {
      console.error("Binder", config.appDid, config.owner, config.zone, "测试", data.run)
      console.error(plan.command === "inspect" ? "只核对本次绑定。" : "仅清理与清单匹配的绑定及失效控制套接字。")
      return openSession(config, parent.signal, undefined, (sdk, site, task) => binderTransport(sdk, site, task, fetch, data))
    }, parent.signal, print)
    print(result)
    if (result.state === "conflict") process.exitCode = 1
  } finally {
    process.off("SIGINT", interrupt)
    process.off("SIGTERM", interrupt)
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    await main(process.argv.slice(2))
  } catch (error) {
    const problem = {
      EADDRINUSE: "该批次仍在运行或恢复中。",
      ENOENT: "缺少配置或清单，请核对工作目录和批次编号。",
      BINDER_TARGET: "清单与当前部署不匹配，已停止。请核对实例、版本和部署代次。",
    }
    console.error(problem[error.code] ?? "无法确认恢复结果。核对命令、清单、原进程、部署和回执，勿批量删除。", usage)
    process.exitCode = 1
  }
}

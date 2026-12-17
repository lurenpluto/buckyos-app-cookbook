import { writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { parseArgs } from "node:util"
import { readJson } from "../pikg-delivery/runtime.mjs"
import { commands, control, limits, requireValid, serve } from "./grant.mjs"
import { openSession } from "./session.mjs"
import { demo, readTask } from "./tasks.mjs"

const usage = "demo | open --config FILE.json [--minutes 1..1440] [--batches 1..9999]\n" +
  "status ID | check ID | run ID | stop ID\n默认 30 分钟，仅检查。demo 只用内存样本。open 在本机 OOD 登录普通应用会话。"
const dir = ".local/test-grant"
const print = data => console.log(JSON.stringify(data))

export function options([command, ...args]) {
  if (commands.includes(command)) {
    requireValid(args.length === 1 && /^[a-f0-9]{16}$/.test(args[0]))
    return { command, id: args[0] }
  }
  requireValid(command === "demo" || command === "open")
  const { values, tokens } = parseArgs({ args, tokens: true, options: {
    minutes: { type: "string" }, batches: { type: "string" }, config: { type: "string" },
  } })
  requireValid(Object.keys(values).length === tokens.length &&
    (command === "open" ? !!values.config : values.config === undefined))
  function read(s, max, fallback) {
    if (s === undefined) return fallback
    requireValid(/^[1-9]\d{0,3}$/.test(s) && Number(s) <= max)
    return Number(s)
  }
  return { command, config: values.config, minutes: read(values.minutes, 1440, 30), batches: read(values.batches, 9999, 0) }
}

export async function operate(plan, { job, session, login }, signal, output = print, folder = dir) {
  const bounds = limits(plan, job)
  output({ task: job.name, ...bounds, maxModelRequests: plan.batches * bounds.modelRequests })
  let result, id, stage = "login"
  try {
    signal.throwIfAborted()
    await login()
    signal.throwIfAborted()
    if (job.prepare) {
      stage = "prepare"
      const controller = new AbortController()
      const prepare = AbortSignal.any([signal, controller.signal])
      const guard = () => prepare.throwIfAborted()
      try {
        await job.prepare({ get: path => session.request(path, { signal: prepare, guard }), signal: prepare })
        guard()
      } finally {
        controller.abort()
      }
    }
    stage = "socket"
    result = await serve(folder, bounds, job, session, signal, state => {
      id = state.id
      output({ ready: true, ...state })
    })
  } finally {
    const loggedOut = await session.close().catch(() => false)
    const receipt = {
      mode: plan.command, ended: new Date().toISOString(), limits: bounds,
      ...(result ?? { failure: stage }), loggedOut,
    }
    output(receipt)
    if (id) await writeFile(join(folder, id + ".json"), JSON.stringify(receipt) + "\n", { mode: 0o600, flag: "wx" })
    requireValid(loggedOut !== false)
  }
  requireValid(!result.failure)
}

export async function cli(factory = readTask, args = process.argv.slice(2), transport) {
  if (args.length === 1 && args[0] === "--help") return console.log(usage)
  let plan
  try {
    plan = Object.freeze(options(args))
  } catch {
    console.error(usage)
    process.exitCode = 2
    return
  }
  const parent = new AbortController()
  const interrupt = () => parent.abort()
  let stage = "配置文件或测试参数"
  try {
    if (plan.id) {
      const reply = await control(dir, plan.id, plan.command)
      print(reply)
      if (reply.error) process.exitCode = 1
      return
    }
    process.once("SIGINT", interrupt)
    process.once("SIGTERM", interrupt)
    if (plan.command === "demo") {
      console.error("离线演示，所有调用均为模拟。")
      return await operate(plan, demo(), parent.signal)
    }
    const config = await readJson(plan.config)
    const job = await factory(structuredClone(config.task), plan, config.appDid)
    stage = "本机网关、部署实例或分发版 SDK"
    const connection = await openSession(config, parent.signal, undefined, transport)
    stage = "授权终端输出、私有目录权限和注销结果"
    console.error("目标应用", config.appDid, "账号", config.owner, "Zone", config.zone)
    console.error("同一系统用户的进程可触发固定命令。核对计划后输入密码，Ctrl+C 取消。")
    await operate(plan, { job, ...connection }, parent.signal)
  } catch {
    console.error(plan.id ? "无法确认回执，请核对工作目录、授权编号和授权终端，勿盲目重试。" :
      "授权未正常完成，请核对" + stage + "。勿发送凭据。")
    process.exitCode = 1
  } finally {
    process.removeListener("SIGINT", interrupt)
    process.removeListener("SIGTERM", interrupt)
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) await cli()

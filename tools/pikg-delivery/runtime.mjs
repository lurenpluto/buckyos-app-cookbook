import { execFile } from "node:child_process"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { get } from "node:https"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline/promises"
import { Writable } from "node:stream"
import { pathToFileURL } from "node:url"
import { promisify } from "node:util"
import { DeliveryError, ensure } from "./package.mjs"

const root = process.env.BUCKYOS_ROOT || "/opt/buckyos"
const tool = process.env.BUCKYOS_TOOL_ROOT || join(root, "libexec/buckyos-tool")
const binary = process.env.BUCKYOS_CLI || join(root, "bin/buckyos")
const endpoint = "http://127.0.0.1:3180"
const execute = promisify(execFile)
const gateway = () => readJson(join(root, "etc/node_gateway_info.json"))

export async function readJson(path) {
  try {
    return JSON.parse(await readFile(path, "utf8"))
  } catch {
    throw new DeliveryError("无法读取 JSON 文件，请核对路径和格式")
  }
}

export async function temporary(action) {
  const dir = await mkdtemp(join(tmpdir(), "pikg-delivery-"))
  try {
    return await action(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

export function decode(stdout, failed) {
  let value
  try {
    value = JSON.parse(stdout)
  } catch {
    throw new DeliveryError("BuckyOS CLI 未返回有效 JSON")
  }
  if (!failed && value?.ok === true) return value.data
  const code = value?.error?.code
  const safe = /^[A-Z][A-Z0-9_]{1,63}$/.test(code) ? code : "CLI_ERROR"
  throw Object.assign(new DeliveryError("BuckyOS CLI " + safe), { code: safe, details: value?.error?.details })
}

export function cliEnvironment(dir, base = process.env) {
  const env = { ...base, BUCKYOS_TOOL_OUTPUT: "json", BUCKYOS_TOOL_CONFIG_DIR: join(dir, "config") }
  for (const key of ["BUCKYOS_APPCLIENT_SESSION_TOKEN", "BUCKYOS_SESSION_TOKEN", "BUCKYOS_SESSION_TOKEN_FILE",
    "BUCKYOS_TOOL_PROFILE", "BUCKYOS_TOOL_IDENTITY", "BUCKYOS_TOOL_ENDPOINT", "BUCKYOS_TOOL_ZONE"]) delete env[key]
  return env
}

export function runner(dir, signal) {
  return async args => {
    const env = cliEnvironment(dir)
    let result
    try {
      result = await execute(binary, args, { signal, cwd: dir, env, maxBuffer: 8 * 1024 * 1024, timeout: 510000 })
    } catch (error) {
      if (error.stdout && typeof error.code === "number") return decode(error.stdout, true)
      throw new DeliveryError("CLI 执行失败或中断，请核查工具路径和操作状态")
    }
    return decode(result.stdout, false)
  }
}

export async function password(owner, signal) {
  ensure(process.stdin.isTTY && process.stderr.isTTY, "请在本机交互终端输入密码")
  const output = new Writable({ write(_chunk, _encoding, done) { done() } })
  const prompt = createInterface({ input: process.stdin, output, terminal: true, historySize: 0 })
  const cancelled = new AbortController()
  prompt.on("SIGINT", () => cancelled.abort())
  prompt.once("close", () => cancelled.abort())
  process.stderr.write("BuckyOS " + owner + " 登录密码（输入不显示） ")
  try {
    const value = await prompt.question("", { signal: AbortSignal.any([signal, cancelled.signal]) })
      .catch(() => { throw new DeliveryError("密码输入已取消") })
    ensure(value, "密码不能为空")
    return value
  } finally {
    prompt.close()
    process.stdin.pause()
    process.stderr.write("\n")
  }
}

export async function sudo(sdk, owner, secret, signal, fetcher = fetch) {
  const nonce = Date.now()
  const rpc = new sdk.buckyos.kRPCClient(endpoint + "/kapi/verify-hub", null, nonce, {
    fetcher: (url, init) => fetcher(url, {
      ...init, redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
    }),
  })
  const result = await new sdk.VerifyHubClient(rpc).sudoByPassword({
    username: owner, password: sdk.buckyos.hashPassword(owner, secret, nonce), login_nonce: nonce,
    target: { kind: "system", service_id: "control-panel" }, expires_in_secs: 600,
  })
  ensure(result?.session_token, "未得到临时管理员会话")
  return result.session_token
}

export function zoneCheck(info, cfg) {
  ensure(info?.node_info?.this_zone_host === cfg.zone, "本机网关的 Zone 与配置不符")
}

export async function authenticate(dir, cfg, cli, signal) {
  zoneCheck(await gateway(), cfg)
  const sdk = await import(pathToFileURL(resolve(tool, "dist/node.mjs")).href)
  const token = await sudo(sdk, cfg.owner, await password(cfg.owner, signal), signal)
  const file = join(dir, "session-token")
  await writeFile(file, token, { mode: 0o600, flag: "wx" })
  return {
    async run(args, input) {
      const prefix = ["--zone", cfg.zone, "--endpoint", endpoint, "--session-token-file", file,
        "--yes", "--non-interactive", "--timeout", "8m"]
      if (input) {
        const path = join(dir, "install.json")
        await writeFile(path, JSON.stringify(input), { flag: "wx", mode: 0o600 })
        prefix.push("--input", path)
      }
      return cli([...prefix, ...args])
    },
    files() {
      return new sdk.NfspClient({
        baseUrl: endpoint, sessionToken: () => readFile(file, "utf8"),
        fetch: (url, init) => fetch(url, {
          ...init, redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(120000)]),
        }),
      })
    },
  }
}

export function anonymous(signal) {
  const request = url => fetch(url, {
    redirect: "error", credentials: "omit", signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
  })
  return {
    request,
    resolveDid: did => request(endpoint + "/1.0/identifiers/" + did + "?type=app"),
    identity: did => readJson(join(root, "local/identity", did.slice(8) + ".bns.did", "did.json")),
  }
}

function checkPage(host, probe, signal) {
  return new Promise((done, fail) => {
    get({
      hostname: "127.0.0.1", servername: host, path: probe.path, agent: false,
      headers: { ...probe.headers, Host: host },
      signal: AbortSignal.any([signal, AbortSignal.timeout(6000)]),
    }, res => {
      let text = ""
      res.setEncoding("utf8")
      res.on("error", fail)
      res.on("data", data => {
        if (probe.contains && text.length < 1048576) text += data.slice(0, 1048576 - text.length)
      })
      res.on("end", () => {
        if (res.statusCode === probe.status && (!probe.contains || text.includes(probe.contains))) done()
        else fail(new DeliveryError("HTTPS 探针失败"))
      })
    }).on("error", fail)
  })
}

export async function probe(cfg, pkg, signal) {
  if (!cfg.probes?.length) return
  const info = await gateway()
  zoneCheck(info, cfg)
  const label = Object.keys(info.app_info).find(k => {
    const app = info.app_info[k]
    return app.app_instance_id === pkg.instance && !app.service_id
  })
  ensure(label && /^[a-z0-9-]+$/.test(label), "应用 Web 路由未就绪")
  const host = label + "." + cfg.zone
  for (const p of cfg.probes) await checkPage(host, p, signal)
  return "https://" + host + "/"
}

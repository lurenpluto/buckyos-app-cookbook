import { execFile } from "node:child_process"
import { mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises"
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
  const reason = value?.error?.details?.reason
  const hint = {
    SUDO_REQUIRED: "非交互命令无法确认密码，请先核对任务状态，再使用 --auth password",
    POLICY_NOT_ALLOWED: "当前身份不允许指定安装策略，交付工具不覆盖同版本",
    ADMIN_REQUIRED: "需由 Zone 管理员执行",
    PASSWORD_REQUIRED: "需由应用所有者确认",
    SESSION_EXPIRED: "会话已过期，请先回读任务状态",
    PERMISSION_DENIED: reason === "session_not_allowed" ? "设备等会话只能预检，请改用管理员身份" : undefined,
  }[safe]
  throw Object.assign(new DeliveryError("BuckyOS CLI " + safe + (hint ? "，" + hint : "")),
    { code: safe, details: value?.error?.details })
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

function credentials(sdk, owner, secret, signal, fetcher) {
  const nonce = Date.now()
  const rpc = new sdk.buckyos.kRPCClient(endpoint + "/kapi/verify-hub", null, nonce, {
    fetcher: (url, init) => fetcher(url, {
      ...init, redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
    }),
  })
  const proof = {
    username: owner, password: sdk.buckyos.hashPassword(owner, secret, nonce), login_nonce: nonce,
    target: { kind: "system", service_id: "control-panel" },
  }
  return { hub: new sdk.VerifyHubClient(rpc), proof }
}

export async function sudo(sdk, owner, secret, signal, fetcher = fetch, seconds = 600) {
  const { hub, proof } = credentials(sdk, owner, secret, signal, fetcher)
  const result = await hub.sudoByPassword({ ...proof, expires_in_secs: seconds })
  ensure(result?.session_token, "未得到临时管理员会话")
  return result.session_token
}

export function zoneCheck(info, cfg) {
  ensure(info?.node_info?.this_zone_host === cfg.zone, "本机网关的 Zone 与配置不符")
}

export async function authenticate(dir, cfg, cli, signal, auth = "temporary") {
  zoneCheck(await gateway(), cfg)
  const sdk = auth === "identity" ? null : await import(pathToFileURL(resolve(tool, "dist/node.mjs")).href)
  return sessionFor(dir, cfg, cli, signal, sdk, auth)
}

export async function sessionFor(dir, cfg, cli, signal, sdk, auth, prompt = password, fetcher = fetch) {
  ensure(["temporary", "password", "identity"].includes(auth), "未知登录方式")
  const file = join(dir, "session-token")
  const flags = ["--zone", cfg.zone, "--endpoint", endpoint, "--yes", "--non-interactive", "--timeout", "8m"]
  const identity = auth === "identity"
  const ordinary = auth === "password"
  const limited = (parent, ms) => (url, init) => {
    ensure(new URL(url).origin === endpoint, "服务请求超出本机网关")
    return fetcher(url, { ...init, redirect: "error", signal: AbortSignal.any([parent, AbortSignal.timeout(ms)]) })
  }
  let refresh, token, rollback
  const close = async () => {
    if (!refresh) return true
    const rpc = new sdk.buckyos.kRPCClient(endpoint + "/kapi/verify-hub", null, null,
      { fetcher: limited(AbortSignal.timeout(15000), 15000) })
    return await rpc.call("logout", { refresh_token: refresh }) === true
  }
  if (!identity) {
    const secret = await prompt(cfg.owner, signal)
    if (ordinary) {
      const { hub, proof } = credentials(sdk, cfg.owner, secret, signal, fetcher)
      const pair = await hub.loginByPassword(proof)
      refresh = pair?.refresh_token
      token = pair?.session_token
    } else token = await sudo(sdk, cfg.owner, secret, signal, fetcher)
    try {
      ensure(typeof token === "string" && token && (!ordinary || typeof refresh === "string" && refresh),
        "未得到完整的控制面板会话")
      await writeFile(file, token, { mode: 0o600, flag: "wx" })
    } catch (error) {
      await close().catch(() => false)
      throw error
    }
  }
  const confirm = async () => {
    console.error("请再次确认本次写入。密码只在本机输入。")
    const value = await sudo(sdk, cfg.owner, await prompt(cfg.owner, signal), signal, fetcher, 180)
    const c = sdk.parseSessionTokenClaims(value)
    ensure(c?.sub === cfg.owner && c.principal_kind === "user" && c.target_kind === "system" &&
      c.appid === "control-panel" && c.sudo === true && !c.external && !c.restricted &&
      Number.isSafeInteger(c.exp) && c.exp > Date.now() / 1000 && c.exp <= Date.now() / 1000 + 210,
    "二次确认返回的管理员身份或有效期不符")
    return value
  }
  return {
    auth, close,
    async run(args, input) {
      const prefix = [...flags]
      if (input) {
        const path = join(dir, "install.json")
        await writeFile(path, JSON.stringify(input), { flag: "wx", mode: 0o600 })
        prefix.push("--input", path)
      }
      if (identity) return cli([...prefix, "--identity", cfg.owner, ...args])
      const submit = args[0] === "app" && (args[1] === "publish" || args[1] === "install" && !args.includes("--dry-run"))
      if (!ordinary || !submit) return cli([...prefix, "--session-token-file", file, ...args])
      const once = join(dir, "confirmation")
      await writeFile(once, await confirm(), { flag: "wx", mode: 0o600 })
      try {
        return await cli([...prefix, "--session-token-file", once, ...args])
      } finally {
        await unlink(once)
      }
    },
    async shareRpc(action, params, cleanup = false) {
      ensure(!identity && ["list", "create", "revoke"].includes(action) && !(cleanup && action === "create"),
        "不支持此分享命令或身份")
      let credential = token
      if (ordinary && action !== "list") {
        if (cleanup) {
          ensure(action === "revoke" && rollback?.id === params.share_id && rollback.content === params.content_id,
            "未能核对本次分享的撤销范围")
          credential = rollback.token
        } else credential = await confirm()
      }
      const rpc = new sdk.buckyos.kRPCClient(endpoint + "/kapi/control-panel", credential, null,
        { fetcher: limited(cleanup ? AbortSignal.timeout(30000) : signal, 30000) })
      const result = await rpc.call("apps.shelf.share." + action, params)
      if (ordinary && action === "create" && result?.share?.share_id) {
        rollback = { id: result.share.share_id, content: params.content_id, token: credential }
      }
      return result
    },
    files() {
      ensure(!identity, "文件分享需要 Control Panel 会话")
      return new sdk.NfspClient({
        baseUrl: endpoint, sessionToken: () => readFile(file, "utf8"), fetch: limited(signal, 120000),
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

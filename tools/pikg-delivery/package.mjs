import { createHash } from "node:crypto"
import { readFile, writeFile } from "node:fs/promises"
import { basename, join } from "node:path"
import { isDeepStrictEqual } from "node:util"

export class DeliveryError extends Error {}

export function ensure(ok, message) {
  if (!ok) throw new DeliveryError(message)
}

export const sha = bytes => "sha256:" + createHash("sha256").update(bytes).digest("hex")
export const matches = (value, digest) => typeof value === "string" &&
  /^(sha256:)?[0-9a-f]{64}$/.test(value) && value.replace(/^sha256:/, "") === digest.slice(7)

const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const host = value => typeof value === "string" && value.length <= 253 && value.split(".").every(x => label.test(x))
const bns = did => typeof did === "string" && did.startsWith("did:bns:") && host(did.slice(8))
const component = value => typeof value === "string" && /^[\p{L}\p{N}][\p{L}\p{N}._ -]{0,79}$/u.test(value) && value === value.trim()
const list = value => Array.isArray(value) && value.every(s => typeof s === "string" && s.trim()) &&
  new Set(value).size === value.length

export function validateConfig(cfg) {
  const keys = ["zone", "owner", "appDid", "appType", "subpackages", "grant", "folder", "deviceDid",
    "requireSigned", "requireAppDid", "probes", "serviceConfig"]
  ensure(cfg && typeof cfg === "object" && Object.keys(cfg).every(k => keys.includes(k)),
    "配置含未知字段，请对照示例")
  ensure(host(cfg.zone) && typeof cfg.owner === "string" && label.test(cfg.owner) && bns(cfg.appDid),
    "配置需要有效的 zone、owner 和 appDid")
  if ("deviceDid" in cfg) ensure(bns(cfg.deviceDid), "deviceDid 格式无效")
  if ("folder" in cfg) ensure(component(cfg.folder), "folder 只能是 Documents 下的单个目录名")
  if ("appType" in cfg) ensure(["web", "dapp"].includes(cfg.appType), "仅支持 web 和 dapp")
  for (const key of ["subpackages", "grant"]) {
    if (key in cfg) ensure(list(cfg[key]), key + " 应为无重复的字符串数组")
  }
  for (const key of ["requireSigned", "requireAppDid"]) {
    if (key in cfg) ensure(typeof cfg[key] === "boolean", key + " 必须为布尔值")
  }
  if ("serviceConfig" in cfg) {
    ensure(cfg.serviceConfig && typeof cfg.serviceConfig === "object" && !Array.isArray(cfg.serviceConfig),
      "serviceConfig 必须是要核对的服务配置对象")
  }
  if ("probes" in cfg) {
    ensure(Array.isArray(cfg.probes), "probes 必须为数组")
    for (const p of cfg.probes) {
      ensure(p && Object.keys(p).every(k => ["path", "status", "contains", "headers"].includes(k)) &&
        typeof p.path === "string" && /^\/(?!\/)[a-zA-Z0-9._/-]*$/.test(p.path) && !p.path.includes("..") &&
        Number.isInteger(p.status) && p.status >= 100 && p.status < 600 &&
        (p.contains === undefined || typeof p.contains === "string") &&
        (p.headers === undefined || (p.headers && typeof p.headers === "object" && !Array.isArray(p.headers) &&
          Object.entries(p.headers).every(([k, v]) => /^x-[a-z0-9-]+$/i.test(k) && v === "1"))),
      "探针需要站内路径、HTTP 状态和可选的内容或 X- 标记头")
    }
  }
  return cfg
}

function includesConfig(actual, expected) {
  if (!expected || typeof expected !== "object" || Array.isArray(expected)) return isDeepStrictEqual(actual, expected)
  return actual && typeof actual === "object" && !Array.isArray(actual) &&
    Object.keys(expected).every(k => Object.hasOwn(actual, k) && includesConfig(actual[k], expected[k]))
}

export function checkInfo(info, bytes, cfg) {
  const { app, app_doc: doc, signature_validation: signature } = info ?? {}
  const digest = sha(bytes)
  ensure(bytes.length && info?.valid === true && info.canonical_match === true &&
    info.offline_content_validation === "passed" && matches(info.pikg_digest, digest),
  "PIKG 离线校验、规范内容或 SHA-256 不匹配")
  ensure(bns(app?.did) && app.app_id === app.did.slice(8) + ".bns.did" &&
    component(app.name) && bns(app.owner) && ["web", "dapp"].includes(app.app_type) &&
    typeof app.version === "string" && /^[0-9][0-9A-Za-z.+-]{0,63}$/.test(app.version) &&
    /^appdoc:[0-9a-f]{64}$/.test(app.app_doc_object_id) &&
    ["did", "name", "owner", "app_type", "version"].every(k => app[k] === doc?.[k]),
  "仅支持身份、版本与 AppDoc 一致的 BNS web / dapp 包")
  const signer = info.signature?.signer_did ?? null
  ensure((signature === "verified" && typeof signer === "string" && signer.startsWith("did:")) ||
    (signature === "not-present" && !info.signature && !cfg?.requireSigned), "包内作者签名不符合要求")
  const parts = info.subpackages?.map(p => p.key)
  const declared = doc.permissions ?? []
  ensure(list(parts) && parts.length && Array.isArray(declared) &&
    list(declared.map(p => p.scope_path)), "无法确定子包或权限清单")
  if (cfg) {
    ensure(cfg.appDid === app.did && (!cfg.appType || cfg.appType === app.app_type), "目标 DID 或应用类型不符")
    ensure(!cfg.serviceConfig || includesConfig(doc.service_config_tips, cfg.serviceConfig),
      "service_config_tips 与配置要求不符")
    ensure(!cfg.subpackages || (parts.length === cfg.subpackages.length &&
      parts.every(k => cfg.subpackages.includes(k))), "子包清单不符")
  }
  return {
    app, doc, bytes, digest, signer, parts, declared,
    instance: cfg && app.app_id + "@" + cfg.owner,
    filename: app.name + "-" + app.version + ".pikg",
  }
}

export async function snapshot(file, dir, cli, cfg, pin) {
  ensure(file.endsWith(".pikg"), "请选择本地 .pikg 文件")
  const bytes = await readFile(file)
  const digest = sha(bytes)
  if (pin !== undefined) ensure(matches(pin, digest), "指定 SHA-256 与包不符")
  const sidecar = await readFile(file + ".sha256", "utf8").catch(e => {
    if (e.code !== "ENOENT") throw e
  })
  if (sidecar !== undefined) {
    const line = sidecar.trim()
    ensure(line === digest.slice(7) + "  " + basename(file) || matches(line, digest),
      "相邻 .sha256 记录与包摘要或文件名不符")
  }
  const path = join(dir, "candidate.pikg")
  await writeFile(path, bytes, { mode: 0o600, flag: "wx" })
  const pkg = checkInfo(await cli(["pikg", "info", path]), bytes, cfg)
  return { ...pkg, path }
}

export async function unchanged(pkg) {
  ensure(sha(await readFile(pkg.path)) === pkg.digest, "临时副本已变化，停止提交")
}

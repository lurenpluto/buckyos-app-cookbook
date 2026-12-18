import { randomUUID } from "node:crypto"
import { mkdir, writeFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { parseArgs } from "node:util"
import { DeliveryError, ensure, snapshot, validateConfig } from "./package.mjs"
import { anonymous, authenticate, probe, readJson, runner, temporary } from "./runtime.mjs"
import { deploy } from "./install.mjs"
import { registration, shelf } from "./shelf.mjs"
import { share, shelfLinks, validShareId, verifyReceipt } from "./share.mjs"

const writes = ["install", "upgrade", "publish", "share", "revoke"]
const commands = ["check", "plan", "status", "published", "links", "verify", ...writes]
const help = `node tools/pikg-delivery/cli.mjs 命令 FILE.pikg [--config FILE.json] [--sha256 HEX]
  check       本地检查 PIKG 与可选配置，不登录
  plan        登录，暂存并预检，不提交安装
  install     仅首次安装，需要 --apply
  upgrade     仅升级已有实例，需要 --apply
  status      回读目标版本、摘要、状态与可选 HTTPS 探针
  published   查询同版本货架和 App DID
  publish     上架并回读，不创建分享，需要 --apply
  links       只列出此版本的原生链接编号、状态与时间，不输出下载地址
  share       --apply 默认使用货架原生分享，--days 1|7|30，默认 7 天
              --via documents 显式使用旧版 Documents 文件分享，最长 7 天
  revoke      --share-id ID --apply 仅撤销此版本的一条原生链接并回读
  verify      用 --receipt FILE.json 匿名验证分享页和下载内容
除 check 外均需 --config。share 成功后写入当前目录的 .local/ 私有回执。
--auth temporary（默认）| password（按需二次确认）| identity（本机 CLI 私钥，不能管理分享）
check 和 verify 不登录。分享途径 --via shelf|documents 只用于 share，不自动切换。`

export function options(args) {
  let parsed
  try {
    parsed = parseArgs({
      args, allowPositionals: true, tokens: true, options: {
        config: { type: "string" }, sha256: { type: "string" },
        apply: { type: "boolean" }, receipt: { type: "string" }, auth: { type: "string" },
        via: { type: "string" }, days: { type: "string" }, "share-id": { type: "string" },
      },
    })
  } catch {
    throw new DeliveryError(help)
  }
  const { values, positionals, tokens } = parsed
  const flags = tokens.filter(t => t.kind === "option")
  ensure(flags.length === Object.keys(values).length && Object.values(values).every(Boolean), "选项不能重复或为空")
  const [intent, file] = positionals
  ensure(commands.includes(intent) && positionals.length === 2 && file.endsWith(".pikg"), help)
  ensure(intent === "check" || values.config, "需要 --config FILE.json")
  ensure(Boolean(values.apply) === writes.includes(intent), "写入命令必须带 --apply，其他命令不可带 --apply")
  ensure(Boolean(values.receipt) === (intent === "verify"), "仅 verify 需要 --receipt FILE.json")
  const { auth, via, days, "share-id": shareId, ...common } = values
  ensure(!auth || !["check", "verify"].includes(intent) && ["temporary", "password", "identity"].includes(auth), help)
  ensure(!via || intent === "share" && ["shelf", "documents"].includes(via), help)
  ensure(!days || intent === "share" && via !== "documents" && ["1", "7", "30"].includes(days), help)
  ensure(intent === "revoke" ? validShareId(shareId) : !shareId, "只有 revoke 需要 --share-id，必须指定一个完整编号")
  ensure(auth !== "identity" || !["share", "links", "revoke"].includes(intent),
    "管理分享需要本机 Control Panel 会话，请使用 --auth temporary 或 password")
  return { intent, file, ...common, auth: auth ?? "temporary", via: via ?? "shelf", days: Number(days ?? 7), shareId }
}

export function checkSession(session, cfg, auth = "temporary") {
  ensure(["temporary", "password", "identity"].includes(auth), "未知登录方式")
  const key = auth === "identity"
  const strict = key || auth === "password"
  ensure(session?.principal === cfg.owner && session.appid === (key ? "buckycli" : "control-panel") &&
    (session.principal_kind === "user" || !strict && session.principal_kind == null) &&
    (session.target_kind === "system" || !strict && session.target_kind == null) &&
    (key ? session.auth_method === "assertion" : auth === "password" ? session.sudo === false : session.sudo == null || session.sudo === true),
  "会话账号、身份类型、目标或授权方式不符，设备会话不能用于提交")
}

export async function deliver(intent, pkg, cfg, io) {
  if (intent === "verify") {
    await verifyReceipt(io.receipt, pkg, cfg, io.request)
    return { verified: true, expires: io.receipt.expires }
  }
  const session = await io.run(["auth", "whoami"])
  checkSession(session, cfg, io.auth)
  if (["plan", "install", "upgrade", "status"].includes(intent)) return deploy(intent, pkg, cfg, io)
  ensure(["published", "publish", "share", "links", "revoke"].includes(intent), "不支持的操作")
  const { entry, submitted, registered, alreadyPublished } = await shelf(intent, pkg, cfg, io.run)
  if (!entry) {
    ensure(intent === "published", "货架没有此包，请先单独上架")
    return { onShelf: false }
  }
  const result = { onShelf: true, submitted, content: entry.content_id }
  if (typeof alreadyPublished === "boolean") result.alreadyPublished = alreadyPublished
  io.notify?.(result)
  if (intent === "links" || intent === "revoke") {
    return { ...result, ...await shelfLinks(intent, pkg, cfg, entry, io) }
  }
  result.registration = await registration(pkg, cfg, entry.did_current || registered, io)
  if (intent === "share") {
    io.notify?.({ registration: result.registration })
    result.link = io.via === "documents"
      ? await share(pkg, cfg, entry, { ...io, client: io.files() })
      : await shelfLinks(intent, pkg, cfg, entry, io)
  }
  return result
}

const notify = progress => console.error(JSON.stringify(progress))

export async function main(args, signal) {
  if (args.length === 1 && ["--help", "-h"].includes(args[0])) return console.log(help)
  const opts = options(args)
  const cfg = opts.config ? validateConfig(await readJson(opts.config)) : undefined
  await temporary(async dir => {
    const cli = runner(dir, signal)
    const pkg = await snapshot(opts.file, dir, cli, cfg, opts.sha256)
    const meta = {
      did: pkg.app.did, version: pkg.app.version, type: pkg.app.app_type, packages: pkg.parts,
      appDoc: pkg.app.app_doc_object_id, digest: pkg.digest, bytes: pkg.bytes.length,
      authorSignature: pkg.signer ?? "not-present", permissions: pkg.declared.map(p => p.scope_path),
    }
    if (opts.intent === "check") return console.log(JSON.stringify(meta, null, 2))
    notify({ ...meta, operation: opts.intent, zone: cfg.zone, owner: cfg.owner, firstInstallGrants: cfg.grant ?? [] })
    if (opts.intent === "share") console.error("将向持链接者开放单个包的匿名下载，途径", opts.via, "最长天数", opts.days)
    if (opts.intent === "revoke") console.error("将撤销此版本的原生分享", opts.shareId)
    const receipt = opts.receipt && await readJson(opts.receipt)
    if (["share", "links", "revoke", "publish", "published"].includes(opts.intent)) {
      ensure(pkg.app.owner === "did:bns:" + cfg.owner, "包发布者与本地上架账号不符")
    }
    const session = opts.intent === "verify" ? {} : await authenticate(dir, cfg, cli, signal, opts.auth)
    const receiptFile = resolve(".local", "share-" + randomUUID() + ".json")
    const io = {
      ...anonymous(signal), ...session, signal, notify, receipt,
      via: opts.via, days: opts.days, shareId: opts.shareId,
      planFile: join(dir, "plan.json"), probe: () => probe(cfg, pkg, signal),
      async save(data) {
        await mkdir(dirname(receiptFile), { recursive: true, mode: 0o700 })
        await writeFile(receiptFile, JSON.stringify(data, null, 2) + "\n", { mode: 0o600, flag: "wx" })
      },
    }
    try {
      const result = await deliver(opts.intent, pkg, cfg, io)
      if (result.link) result.receipt = receiptFile
      console.log(JSON.stringify({ ...meta, ...result }, null, 2))
    } finally {
      if (session.close && !await session.close().catch(() => false)) {
        console.error("未能确认密码会话注销，请单独核对会话状态，不要重复提交")
        process.exitCode = 1
      }
    }
  })
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const controller = new AbortController()
  for (const event of ["SIGINT", "SIGTERM"]) process.once(event, () => controller.abort())
  main(process.argv.slice(2), controller.signal).catch(error => {
    console.error(error instanceof DeliveryError ? error.message :
      controller.signal.aborted ? "已取消" : "未完成，请核对文件、CLI、SDK 与目标服务")
    if (process.argv.includes("--apply")) console.error("若写入已提交，请先回读状态，勿盲目重试。")
    process.exitCode = 1
  })
}

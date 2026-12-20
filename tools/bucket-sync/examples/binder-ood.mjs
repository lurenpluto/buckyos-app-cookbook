import { randomUUID } from "node:crypto"
import { lstat, mkdir, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { snapshot } from "../../pikg-delivery/package.mjs"
import { password, readJson, runner, temporary } from "../../pikg-delivery/runtime.mjs"
import { exercise, validateBinder } from "../../test-grant/examples/binder.mjs"
import { requireValid } from "../../test-grant/grant.mjs"
import { loadSdk, openSession, target } from "../../test-grant/session.mjs"
import { plan, runProbe } from "./binder-probe.mjs"
import { binderSessions, readAs } from "./binder-session.mjs"

const dir = ".local/test-grant"
const usage = "binder-ood.mjs --check | --run [--probe head|range|rpc]"

export function options(args) {
  const [action, flag, method = "head"] = args
  requireValid((action === "--check" && args.length === 1) ||
    (action === "--run" && (args.length === 1 || (args.length === 3 && flag === "--probe" &&
      ["head", "range", "rpc"].includes(method)))))
  return { run: action === "--run", method }
}

export function binderConfig(app, gateway) {
  requireValid(app?.name === "binder" && /^\d+\.\d+\.\d+$/.test(app.version) &&
    app.owner?.startsWith("did:bns:") && app.did === "did:bns:binder." + app.owner.slice(8))
  const documents = app.service_config_tips?.buckets?.documents
  requireValid(documents?.kind === "object" && documents.data_policy === "documents" && documents.versioning === false)
  const config = { owner: app.owner.slice(8), appDid: app.did, zone: gateway.node_info.this_zone_host, task: {} }
  const site = target(config, gateway)
  config.task = { version: app.version, sha256: site.digest.replace(/^sha256:/, "") }
  validateBinder(config.task, plan, config.appDid, app)
  return { site, config }
}

export function checkDeployment({ app, doc, instance }, site, config) {
  requireValid(app.app_doc_object_id === site.appDoc && instance === site.instance &&
    doc.owner === "did:bns:" + site.owner && doc.version === config.task.version)
}

export function probeConfirmed({ method, http, stage, readerLoggedOut, grantResult }) {
  const hits = http.filter(row => row.method === method &&
    (row.status === 200 || (method === "range" && row.status === 206)))
  return stage === "cleanup_confirmed" && readerLoggedOut === true && grantResult?.loggedOut === true && hits.length >= 2
}

async function project(signal) {
  const root = process.env.BUCKYOS_ROOT || "/opt/buckyos"
  const app = await readJson("dapp_meta/app.json")
  const gateway = await readJson(join(root, "etc/node_gateway_info.json"))
  const { site, config } = binderConfig(app, gateway)
  await temporary(async folder => {
    const pkg = await snapshot("dapp_dist/binder-" + app.version + ".pikg", folder, runner(folder, signal), {
      appDid: app.did, owner: config.owner, appType: "web",
      serviceConfig: { buckets: { documents: app.service_config_tips.buckets.documents } },
    }, site.digest)
    checkDeployment(pkg, site, config)
  })
  const sdk = await loadSdk()
  const tool = process.env.BUCKYOS_TOOL_ROOT || join(root, "libexec/buckyos-tool")
  const sdkVersion = (await readJson(join(tool, "package.json"))).version
  const appId = site.instance.split("@")[0]
  const bucketId = sdk.bucket.userBucketId(appId, site.owner, "documents")
  const identity = { kind: "account", restricted: false, zone_host: config.zone, did: app.owner, user_id: site.owner }
  requireValid(typeof sdk.KEventClient === "function" && typeof sdk.bucket.BucketClient === "function")
  for (const name of ["storage/codec.ts", "storage/native.ts", "domain/model.ts", "domain/commands.ts", "sync/coordinator.ts"]) {
    requireValid((await lstat(join("src", name))).isFile())
  }
  return { sdk, appId, identity, bucketId, site, config, sdkVersion }
}

async function run(project, method, controller) {
  const { sdk, config, site, sdkVersion } = project
  const { signal } = controller
  const { nativeCodec } = await import(pathToFileURL(resolve("src/storage/codec.ts")))
  const codec = nativeCodec(sdk.ndn)
  const report = {
    version: config.task.version, generation: site.generation, sdk: sdkVersion, method,
    started: new Date().toISOString(), http: [],
  }
  const stage = name => { report.stage = name }
  const transports = binderSessions({ ...project, task: config.task, report })
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const info = await lstat(dir)
  requireValid(info.isDirectory() && info.uid === process.getuid() && !(info.mode & 0o077))
  const file = join(dir, "bucket-sync-" + randomUUID() + ".json")
  let secret, reader
  try {
    stage("login")
    secret = await password(site.owner, signal)
    const second = await openSession(config, signal, () => secret, transports.reader)
    reader = second.session
    await second.login()
    const writer = await openSession(config, signal, () => secret, transports.writer)
    const login = async () => {
      try { await writer.login() } finally { secret = undefined }
    }
    await runProbe({
      ...project, reader: readAs(reader), writer: { ...writer, login }, dir, controller, report, method, stage,
      play: (ctx, document) => exercise(ctx, document, codec),
    })
  } finally {
    secret = undefined
    if (reader) report.readerLoggedOut = await reader.close().catch(() => false)
    report.ended = new Date().toISOString()
    report.verified = probeConfirmed(report)
    await writeFile(file, JSON.stringify(report, null, 2) + "\n", { mode: 0o600, flag: "wx" })
    console.log("本机回执", file)
    console.log(JSON.stringify({
      verified: report.verified, stage: report.stage, method, createdMs: report.created?.ms,
      reconnectedMs: report.reconnected?.ms, removedMs: report.removed?.ms,
      observer: report.observer, cleanup: report.document?.cleanup,
      readerLoggedOut: report.readerLoggedOut, writerLoggedOut: report.grantResult?.loggedOut,
    }))
  }
  requireValid(report.verified)
}

async function main() {
  const controller = new AbortController()
  for (const name of ["SIGINT", "SIGTERM"]) process.once(name, () => controller.abort())
  let args, running = false
  try {
    args = options(process.argv.slice(2))
    const checked = await project(controller.signal)
    console.log("Binder", checked.config.task.version, "· 部署代次", checked.site.generation,
      "· 包、AppDoc 和文档桶匹配 · SDK", checked.sdkVersion)
    if (!args.run) return
    console.log("将开启两个普通 Binder 会话。限一批合成笔记，最多 15 次业务写入尝试，按随机前缀核对清理并注销。")
    console.log("探测方式", args.method, "· 不操作正式笔记，不调用 AI，底层对象由平台回收。")
    running = true
    await run(checked, args.method, controller)
  } catch {
    console.error(!args ? usage : running ? "验证未完成，请先核对本机回执和清理状态，不要直接重跑。" :
      "预检失败，请核对 Binder 工程、已部署 PIKG、应用身份、文档桶与本机 CLI 和 SDK。")
    process.exitCode = 1
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) await main()

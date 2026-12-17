import { createHash } from "node:crypto"
import { DeliveryError, ensure, matches, sha } from "./package.mjs"
import { checkEntry } from "./shelf.mjs"

const week = 7 * 86400
const now = () => Math.floor(Date.now() / 1000)
const fileId = value => /^cyfile:[0-9a-f]{64}$/.test(value)

export async function sameFile(response, pkg) {
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel()
    return false
  }
  let size = 0
  const hash = createHash("sha256")
  for await (const chunk of response.body) {
    size += chunk.length
    if (size > pkg.bytes.length) return false
    hash.update(chunk)
  }
  return size === pkg.bytes.length && "sha256:" + hash.digest("hex") === pkg.digest
}

export async function verifyReceipt(receipt, pkg, cfg, request) {
  const origin = "https://share." + cfg.zone
  ensure(receipt?.digest === pkg.digest && receipt.appDoc === pkg.app.app_doc_object_id &&
    receipt.owner === cfg.owner && receipt.zone === cfg.zone && fileId(receipt.object) &&
    Number.isSafeInteger(receipt.expires) && receipt.expires > now() && receipt.expires <= now() + week &&
    typeof receipt.url === "string" && receipt.url.startsWith(origin) &&
    /^\/s\/[A-Za-z0-9_-]+$/.test(receipt.url.slice(origin.length)) &&
    receipt.download === receipt.url + "/d?download=1", "分享回执的目标、内容或有效期不符")
  const page = await request(receipt.url)
  await page.body?.cancel()
  ensure(page.status === 200 && await sameFile(await request(receipt.download), pkg),
    "访客页面或下载内容未通过验证")
}

async function putFile(client, parent, entry, pkg) {
  const opts = { overwrite: false }
  let result
  try {
    result = await client.commitObject(parent, pkg.filename, entry.content_id, opts)
  } catch (error) {
    if (!["NEED_PULL", "UNSUPPORTED", "NOT_FOUND"].includes(error.code)) throw error
    result = await client.uploadFile(parent, pkg.filename, pkg.bytes, opts)
  }
  ensure((!result.name || result.name === pkg.filename) && matches(result.obj?.sha256, pkg.digest),
    "文件服务返回的包名或摘要不符")
}

export async function share(pkg, cfg, entry, { client, request, save, signal }) {
  checkEntry(entry, pkg, cfg)
  ensure(sha(pkg.bytes) === pkg.digest, "分享前安装包内容已变更")
  const origin = "https://share." + cfg.zone
  const folder = "/home/" + cfg.owner + "/Documents/" + (cfg.folder ?? pkg.app.name)
  const path = folder + "/" + pkg.filename
  const title = (pkg.doc.show_name || pkg.app.name) + " " + pkg.app.version + " 试用包"
  async function verify(item, reused) {
    const link = await client.shareGet(item.share_id)
    ensure(link.share_id === item.share_id && link.title === title && link.owner_user_id === cfg.owner &&
      link.kind === "link" && link.status === "active" && link.hidden === false && link.access === "holder" &&
      link.allow_download === true && link.retained === true && !link.has_password &&
      link.obj_id === item.obj_id && link.source_path === "cyfs://" + path &&
      link.item_count === 1 && link.name === pkg.filename, "分享对象或访问范围不符")
    const receipt = {
      zone: cfg.zone, owner: cfg.owner, digest: pkg.digest, appDoc: pkg.app.app_doc_object_id,
      object: link.obj_id, expires: link.expires_at, url: link.url, download: link.url + "/d?download=1",
    }
    await verifyReceipt(receipt, pkg, cfg, request)
    await save(receipt)
    return { reused, ...receipt }
  }
  try {
    ensure((await client.hello()).identity?.user_id === cfg.owner, "文件服务用户不符")
    ensure(client.features.includes("share") && (await client.shareCapabilities()).share_base_url === origin,
      "本区未启用预期的分享域名")
    const parent = await client.mkdir(folder)
    let node
    try {
      node = await client.stat(path)
    } catch (error) {
      if (error.code !== "NOT_FOUND") throw error
      await putFile(client, parent.ref, entry, pkg)
      node = await client.stat(path)
    }
    ensure(node.kind === "file" && node.ref?.type === "live" && node.size === pkg.bytes.length &&
      await sameFile(await client.readFile(node.ref.node_id), pkg), "同名文件与包不符，不覆盖或分享")
    const plan = await client.sharePlan(path)
    ensure(plan.plan_fingerprint && plan.source.path === "cyfs://" + path && plan.source.kind === "file" &&
      plan.estimate.total_size === pkg.bytes.length && plan.source_public.public_acl === false &&
      plan.source_public.in_publish_dir === false && Array.isArray(plan.existing), "分享预检的文件或公开范围异常")
    const links = plan.existing.filter(s => s.kind === "link" && s.status === "active")
    if (links.length) {
      ensure(links.length === 1 && links[0].title === title && !links[0].hidden, "存在其他有效分享，未另建链接")
      return await verify(links[0], true)
    }
    let result
    try {
      const operation = await client.shareCreate(path, {
        access: "holder", allow_download: true, expires_at: now() + week,
      }, { title, sourceHint: "cli", planFingerprint: plan.plan_fingerprint })
      result = await client.waitShareOperation(operation, { signal })
    } catch {
      throw new DeliveryError("分享提交结果未知，请在“我的内容”核查后再操作")
    }
    const item = result?.share
    ensure(result?.state === "completed" && item?.share_id && Number.isSafeInteger(item.revision),
      "未确认分享完成，请在“我的内容”核查")
    try {
      ensure(!result.source_changed, "分享过程中源文件已变更")
      return await verify(item, false)
    } catch {
      const stopped = await client.shareStop(item.share_id, item.revision, "PIKG verification failed").catch(() => null)
      ensure(stopped?.status === "stopped", "未能确认新分享已停止，请立即在“我的内容”核查")
      throw new DeliveryError("分享验证或回执保存失败，已停止本次新建链接")
    }
  } finally {
    await client.bye().catch(() => {})
  }
}

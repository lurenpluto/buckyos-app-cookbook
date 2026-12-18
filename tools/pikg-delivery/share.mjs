import { createHash } from "node:crypto"
import { DeliveryError, ensure, matches, sha } from "./package.mjs"
import { checkEntry } from "./shelf.mjs"

const day = 86400
const week = 7 * day
export const validShareId = id => typeof id === "string" && /^sh_[a-zA-Z0-9_-]{1,64}$/.test(id)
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
  const native = receipt?.via === "shelf"
  ensure(native || receipt?.via === undefined || receipt.via === "documents", "未知的分享回执类型")
  ensure(native || !["share_id", "appId", "version", "days", "created"].some(key => receipt?.[key] !== undefined),
    "货架回执缺少对应的分享类型")
  if (native) {
    ensure(validShareId(receipt.share_id) && receipt.appId === pkg.app.app_id && receipt.version === pkg.app.version &&
      [1, 7, 30].includes(receipt.days) && Number.isSafeInteger(receipt.created) &&
      receipt.created > 0 && receipt.created <= now() && receipt.created < receipt.expires &&
      receipt.expires - receipt.created <= 30 * day, "货架回执的版本、编号或期限不符")
  }
  ensure(receipt?.digest === pkg.digest && receipt.appDoc === pkg.app.app_doc_object_id &&
    receipt.owner === cfg.owner && receipt.zone === cfg.zone && fileId(receipt.object) &&
    Number.isSafeInteger(receipt.expires) && receipt.expires > now() && receipt.expires <= now() + (native ? receipt.days * day : week) &&
    typeof receipt.url === "string" && receipt.url.startsWith(origin) &&
    /^\/s\/[A-Za-z0-9_-]+$/.test(receipt.url.slice(origin.length)) &&
    receipt.download === receipt.url + "/d?download=1", "分享回执的目标、内容或有效期不符")
  const page = await request(receipt.url)
  await page.body?.cancel()
  ensure(page.status === 200, "访客页面未通过验证")
  if (native) {
    const response = await request(receipt.url + "/meta")
    if (response.status !== 200) {
      await response.body?.cancel()
      throw new DeliveryError("货架元数据不可用")
    }
    const meta = await response.json().catch(() => null)
    const data = meta?.install
    ensure(meta?.kind === "file" && meta.item_count === 1 && meta.requires_password === false &&
      meta.allow_download === true && meta.expires_at === receipt.expires && meta.created_at === receipt.created &&
      meta.total_size === pkg.bytes.length && meta.file?.size === pkg.bytes.length &&
      meta.file.name === pkg.app.app_id + ".pikg" && data?.source_zone === cfg.zone &&
      data.app_id === pkg.app.app_id && data.version === pkg.app.version && data.content_id === receipt.object &&
      data.app_doc_object_id === pkg.app.app_doc_object_id && data.size === pkg.bytes.length &&
      matches(data.pikg_digest, pkg.digest), "货架元数据、版本、内容或访问范围不符")
  }
  ensure(await sameFile(await request(receipt.download), pkg) && receipt.expires > now(),
    "下载内容或有效期未通过验证")
}

async function listLinks(rpc, content_id, cleanup = false) {
  const result = await rpc("list", { content_id }, cleanup)
  const rows = result?.items
  ensure(Array.isArray(rows) && rows.every(link => validShareId(link?.share_id) &&
    ["active", "expired", "stopped", "failed"].includes(link.status) &&
    Number.isSafeInteger(link.created_at) && Number.isSafeInteger(link.expires_at)) &&
    new Set(rows.map(s => s.share_id)).size === rows.length, "原生链接清单异常")
  return rows
}

async function revokeLink(rpc, content_id, share_id, cleanup = false) {
  let row
  try {
    const ack = await rpc("revoke", { content_id, share_id }, cleanup)
    ensure(ack?.ok === true, "原生链接撤销未确认，请用 links 复查")
    row = (await listLinks(rpc, content_id, cleanup)).find(s => s.share_id === share_id)
  } catch (error) {
    if (error instanceof DeliveryError) throw error
    throw new DeliveryError("原生链接撤销结果未知，请用 links 复查，勿重复提交")
  }
  ensure(row?.status === "stopped" && !row.url, "原生链接撤销未确认，请用 links 复查")
  return { share_id, status: row.status, revoked: true }
}

export async function shelfLinks(intent, pkg, cfg, entry, io) {
  checkEntry(entry, pkg, cfg)
  const { shareRpc: rpc, days = 7, shareId, request, save } = io
  const { content_id } = entry
  ensure(typeof rpc === "function", "缺少货架分享接口，请核对工具版本")
  let before
  try {
    before = await listLinks(rpc, content_id)
  } catch {
    throw new DeliveryError("无法读取原生链接，请检查 #846 服务支持和账号权限。未创建链接或写入 Documents")
  }
  if (intent === "links") {
    return { items: before.map(({ share_id, status, created_at, expires_at }) =>
      ({ share_id, status, created_at, expires_at })) }
  }
  if (intent === "revoke") {
    const item = before.find(s => s.share_id === shareId)
    ensure(item, "该版本没有指定的分享编号")
    if (item.status !== "active") return { share_id: shareId, status: item.status, revoked: false }
    return revokeLink(rpc, content_id, shareId)
  }
  ensure(intent === "share" && [1, 7, 30].includes(days) && sha(pkg.bytes) === pkg.digest, "分享参数或包摘要不符")
  const active = before.filter(s => s.status === "active")
  ensure(active.length <= 1, "存在多个有效链接，请用 links 核对，未新建或撤销链接")
  const reused = active.length === 1
  let link = active[0]
  if (!reused) {
    let result
    try {
      result = await rpc("create", { content_id, expires_in: days * day })
    } catch (error) {
      if (error instanceof DeliveryError) throw error
      throw new DeliveryError("原生分享提交结果未知，请先用 links 核对，勿重复创建")
    }
    link = result?.share
    ensure(validShareId(link?.share_id) && !before.some(row => row.share_id === link.share_id),
      "未获得唯一的新链接编号，请用 links 核对")
  }
  try {
    if (!reused) {
      const activeNow = (await listLinks(rpc, content_id)).filter(s => s.status === "active")
      const [found] = activeNow
      ensure(activeNow.length === 1 && found.share_id === link.share_id && link.status === "active" &&
        found.url === link.url &&
        found.created_at === link.created_at && found.expires_at === link.expires_at &&
        found.expires_at - found.created_at <= days * day, "原生链接回读不一致")
    }
    const receipt = {
      via: "shelf", share_id: link.share_id, appId: pkg.app.app_id, version: pkg.app.version,
      zone: cfg.zone, owner: cfg.owner, digest: pkg.digest, appDoc: pkg.app.app_doc_object_id,
      object: content_id, days, created: link.created_at, expires: link.expires_at,
      url: link.url, download: link.url + "/d?download=1",
    }
    await verifyReceipt(receipt, pkg, cfg, request)
    await save(receipt)
    return { reused, ...receipt }
  } catch (error) {
    if (reused) throw error
    try {
      await revokeLink(rpc, content_id, link.share_id, true)
    } catch {
      throw new DeliveryError("未能确认撤销新链接 " + link.share_id + "，请立即用 links 核查")
    }
    throw new DeliveryError("原生分享回读、匿名校验或回执保存失败，已撤销本次新链接")
  }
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
      via: "documents", object: link.obj_id, expires: link.expires_at, url: link.url, download: link.url + "/d?download=1",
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

import { createPublicKey, verify } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { DeliveryError, ensure, matches, unchanged } from "./package.mjs"

export function checkEntry(entry, pkg, cfg) {
  ensure(entry?.app_id === pkg.app.app_id && entry.version === pkg.app.version &&
    entry.published_by === cfg.owner && entry.app_doc_object_id === pkg.app.app_doc_object_id &&
    matches(entry.pikg_digest, pkg.digest) && /^cyfile:[0-9a-f]{64}$/.test(entry.content_id) &&
    (entry.signer_did ?? null) === pkg.signer, "货架身份、版本、内容或签名者不符，不覆盖或分享")
}

export async function shelf(intent, pkg, cfg, run) {
  ensure(pkg.app.owner === "did:bns:" + cfg.owner, "仅支持在发布者本区上架与分享")
  const find = async () => {
    const { entries } = await run(["app", "published", "--all"])
    ensure(Array.isArray(entries), "未获得有效的货架清单")
    const hits = entries.filter(e => e.app_id === pkg.app.app_id && e.version === pkg.app.version)
    ensure(hits.length <= 1, "货架存在多个同版本记录")
    if (hits.length) checkEntry(hits[0], pkg, cfg)
    return hits[0]
  }
  const existing = await find()
  if (intent !== "publish") return { entry: existing, submitted: false }
  if (existing?.did_current) return { entry: existing, submitted: false, alreadyPublished: true }
  await unchanged(pkg)
  const result = await run(["app", "publish", pkg.path])
  checkEntry(result.entry, pkg, cfg)
  const entry = await find()
  ensure(entry && entry.content_id === result.entry.content_id &&
    (!existing || existing.content_id === entry.content_id) &&
    (!result.did || result.did.app_did === pkg.app.did), "上架回读不一致，先检查货架")
  return { entry, submitted: true, registered: result.did?.published, alreadyPublished: result.already_published }
}

export function verifyAppDid(jwt, pkg, identity, deviceDid) {
  const decode = s => JSON.parse(Buffer.from(s, "base64url").toString("utf8"))
  const [header, body, signature, ...extra] = jwt.split(".")
  const { alg, kid } = decode(header)
  const jwk = identity.verificationMethod?.find(k => k.id === "#main_key")?.publicKeyJwk
  ensure(!extra.length && signature && identity.id === deviceDid && kid === deviceDid + "#main_key" &&
    alg === "EdDSA" && jwk?.kty === "OKP" && jwk.crv === "Ed25519" &&
    verify(null, Buffer.from(header + "." + body), createPublicKey({ key: jwk, format: "jwk" }),
      Buffer.from(signature, "base64url")) &&
    isDeepStrictEqual(decode(body), pkg.doc) && pkg.doc.did === pkg.app.did &&
    Number.isFinite(pkg.doc.exp) && pkg.doc.exp > Date.now() / 1000, "OOD 公钥、签名、文档或有效期不符")
  return { status: "verified", kid }
}

export async function registration(pkg, cfg, claimed, { resolveDid, identity }) {
  const response = await resolveDid(pkg.app.did)
  const envelope = await response.json()
  const state = envelope.didDocumentMetadata?.buckyos?.documentStatus
  if (response.status === 404 && state === "missing") {
    ensure(!(claimed || cfg.requireAppDid), "货架声明已登记或要求验签，但未获得 App DID")
    return { status: "missing" }
  }
  ensure(response.ok && state === "active" && typeof envelope.didDocument === "string",
    "未取得有效的 App DID 解析结果")
  const device = cfg.deviceDid ?? "did:bns:ood1." + cfg.owner
  try {
    return verifyAppDid(envelope.didDocument, pkg, await identity(device), device)
  } catch {
    throw new DeliveryError("App DID 验证失败，请核对目标 OOD 的公开身份、签名、文档和有效期")
  }
}

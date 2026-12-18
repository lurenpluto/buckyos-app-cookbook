import assert from "node:assert/strict"
import { generateKeyPairSync, sign } from "node:crypto"
import test from "node:test"
import { admin, bytes, candidate, fixture } from "./fixtures/pikg.mjs"
import { deliver } from "../tools/pikg-delivery/cli.mjs"
import { temporary } from "../tools/pikg-delivery/runtime.mjs"
import { registration, verifyAppDid } from "../tools/pikg-delivery/shelf.mjs"
import { sameFile, verifyReceipt } from "../tools/pikg-delivery/share.mjs"

function shelf(entry, before = [], after = [entry]) {
  let writes = 0
  return {
    writes: () => writes,
    async run([, cmd]) {
      if (cmd === "whoami") return admin
      if (cmd === "published") return { entries: writes ? after : before }
      assert.equal(cmd, "publish")
      writes++
      return { entry, already_published: before.length > 0 }
    },
    resolveDid: async () => Response.json({ didDocumentMetadata: { buckyos: { documentStatus: "missing" } } },
      { status: 404 }),
  }
}

test("PIKG · 本地测试密钥签署完整 AppDoc，拒绝错公钥、错内容、错误设备或过期", async () => {
  const { pkg, cfg } = fixture()
  const { publicKey, privateKey } = generateKeyPairSync("ed25519")
  const device = "did:bns:ood1.alice"
  const identity = { id: device, verificationMethod: [
    { id: "#main_key", publicKeyJwk: publicKey.export({ format: "jwk" }) },
  ] }
  const encode = value => Buffer.from(JSON.stringify(value)).toString("base64url")
  function make(doc) {
    const message = encode({ alg: "EdDSA", kid: device + "#main_key" }) + "." + encode(doc)
    return message + "." + sign(null, Buffer.from(message), privateKey).toString("base64url")
  }
  const jwt = make(pkg.doc)
  const result = await registration(pkg, cfg, true, {
    resolveDid: async () => Response.json({ didDocument: jwt,
      didDocumentMetadata: { buckyos: { documentStatus: "active" } } }),
    identity: async () => identity,
  })
  assert.equal(result.status, "verified")
  assert.throws(() => verifyAppDid(jwt, pkg, identity, "did:bns:other.alice"))
  assert.throws(() => verifyAppDid(make({ ...pkg.doc, name: "other" }), pkg, identity, device))
  const expired = { ...pkg.doc, exp: 1 }
  assert.throws(() => verifyAppDid(make(expired), { ...pkg, doc: expired }, identity, device))
  identity.verificationMethod[0].publicKeyJwk = generateKeyPairSync("ed25519").publicKey.export({ format: "jwk" })
  assert.throws(() => verifyAppDid(jwt, pkg, identity, device))
})

test("PIKG · 仅上架，回读货架同一对象，旧版缺少登记如实报告", () => temporary(async dir => {
  const { pkg, cfg, entry } = await candidate(dir)
  const io = shelf(entry)
  assert.deepEqual(await deliver("published", pkg, cfg, io), { onShelf: false })
  assert.equal(io.writes(), 0)
  const result = await deliver("publish", pkg, cfg, io)
  assert.equal(result.registration.status, "missing")
  assert.equal(io.writes(), 1)
  assert.equal(result.alreadyPublished, false)
  const existing = shelf(entry, [entry])
  const reused = await deliver("publish", pkg, cfg, existing)
  assert.equal(reused.submitted, true)
  assert.equal(reused.alreadyPublished, true)
  assert.equal(reused.registration.status, "missing")
  const registered = shelf(entry, [{ ...entry, did_current: true }])
  await assert.rejects(deliver("publish", pkg, cfg, registered), /登记/)
  assert.equal(registered.writes(), 0)
  await assert.rejects(deliver("publish", pkg, cfg, shelf(entry, [], [])), /回读/)
  const mismatch = { ...entry, content_id: "cyfile:" + "b".repeat(64) }
  await assert.rejects(deliver("publish", pkg, cfg, shelf(entry, [], [mismatch])), /回读/)
}))

test("PIKG · 错包、错发布者、重复上架记录、缺货或要求验签时都不创建链接", async () => {
  const { pkg, entry, cfg } = fixture()
  for (const rows of [
    [entry, entry], [{ ...entry, published_by: "bob" }], [{ ...entry, pikg_digest: "wrong" }],
    [{ ...entry, signer_did: "did:bns:bob" }], [{ ...entry, app_doc_object_id: "appdoc:other" }],
  ]) {
    const io = shelf(entry, rows)
    await assert.rejects(deliver("publish", pkg, cfg, io), /货架/)
    assert.equal(io.writes(), 0)
  }
  const io = shelf(entry)
  await assert.rejects(deliver("share", pkg, cfg, io), /先单独上架/)
  await assert.rejects(deliver("share", pkg, { ...cfg, requireAppDid: true }, shelf(entry, [entry])), /登记/)
  assert.equal(io.writes(), 0)
})

function files(pkg, cfg, entry, reuse = false) {
  const io = shelf(entry, [entry])
  const path = "/home/alice/Documents/" + cfg.folder + "/" + pkg.filename
  const link = {
    kind: "link", status: "active", title: "notebook 1.0.1 试用包",
    owner_user_id: "alice", share_id: "fixture", obj_id: entry.content_id, hidden: false,
    source_path: "cyfs://" + path, name: pkg.filename, item_count: 1, revision: 2,
    access: "holder", allow_download: true, retained: true, has_password: false,
    url: "https://share.alice.example.test/s/example", expires_at: Math.floor(Date.now() / 1000) + 600,
  }
  const plan = {
    plan_fingerprint: "plan", source: { kind: "file", path: link.source_path },
    source_public: { public_acl: false, in_publish_dir: false },
    estimate: { total_size: bytes.length }, existing: reuse ? [link] : [],
  }
  const log = []
  const client = {
    hello: async () => ({ identity: { user_id: cfg.owner } }), bye: async () => log.push("bye"),
    features: ["share"], shareCapabilities: async () => ({ share_base_url: "https://share.alice.example.test" }),
    mkdir: async () => ({ ref: "parent" }),
    stat: async () => ({ kind: "file", ref: { type: "live", node_id: "node" }, size: bytes.length }),
    readFile: async () => new Response(bytes), sharePlan: async () => plan, shareGet: async () => link,
    shareCreate: async (source, policy, opts) => {
      log.push("create")
      assert.equal(source, path)
      assert.equal(policy.access, "holder")
      assert.ok(policy.allow_download)
      assert.equal(opts.planFingerprint, "plan")
      assert.equal(opts.title, link.title)
      return "operation"
    },
    waitShareOperation: async () => ({ state: "completed", share: link }),
    shareStop: async (id, rev) => {
      assert.deepEqual([id, rev], ["fixture", 2])
      log.push("stop")
      return { status: "stopped" }
    },
  }
  io.request = async url => new Response(url === link.url ? "landing" : bytes)
  io.via = "documents"
  io.files = () => client
  io.save = async receipt => { io.receipt = receipt }
  return { io, log, client, plan, link }
}

test("PIKG · 分享先导入货架内容，缺少对象时上传原字节且不覆盖，匿名复验不登录", async () => {
  const { pkg, cfg, entry } = fixture()
  const { io, log, client } = files(pkg, cfg, entry)
  const stat = client.stat
  const missing = () => { throw Object.assign(Error(), { code: "NOT_FOUND" }) }
  client.stat = async () => { client.stat = stat; missing() }
  client.commitObject = async (...args) => { assert.equal(args[2], entry.content_id); missing() }
  client.uploadFile = async (_, name, data, opts) => {
    assert.deepEqual(opts, { overwrite: false })
    assert.deepEqual(data, bytes)
    return { name, obj: { sha256: pkg.digest.slice(7) } }
  }
  const result = await deliver("share", pkg, cfg, io)
  assert.deepEqual(log, ["create", "bye"])
  assert.equal(result.link.reused, false)
  assert.equal((await deliver("verify", pkg, cfg, { receipt: io.receipt, request: io.request })).verified, true)
  const { via, ...legacy } = io.receipt
  assert.equal(via, "documents")
  await verifyReceipt(legacy, pkg, cfg, io.request)
  assert.equal(io.writes(), 0)
  for (const change of [{ url: "https://other.invalid/s/test" }, { expires: 0 }, { digest: "bad" }]) {
    await assert.rejects(verifyReceipt({ ...io.receipt, ...change }, pkg, cfg, assert.fail), /回执/)
  }
})

test("PIKG · 复用通过核验的唯一链接，不覆盖同名错包，不停用已有分享", async () => {
  const { pkg, cfg, entry } = fixture()
  const good = files(pkg, cfg, entry, true)
  assert.equal((await deliver("share", pkg, cfg, good.io)).link.reused, true)
  assert.deepEqual(good.log, ["bye"])
  for (const alter of [
    f => f.plan.existing.push(f.link), f => f.link.hidden = true, f => f.link.owner_user_id = "bob",
    f => f.plan.source_public.public_acl = true, f => f.link.item_count = 2, f => f.link.has_password = true,
    f => f.client.readFile = async () => new Response("different"),
    f => f.io.request = async () => new Response(null, { status: 302 }),
  ]) {
    const f = files(pkg, cfg, entry, true)
    alter(f)
    await assert.rejects(deliver("share", pkg, cfg, f.io))
    assert.deepEqual(f.log, ["bye"])
  }
})

test("PIKG · 新链接验证或回执失败只停止本次链接，停止未确认时显式报错", async () => {
  const { pkg, cfg, entry } = fixture()
  for (const alter of [
    f => f.io.request = async () => new Response("different"),
    f => f.io.save = async () => { throw Error() },
    f => f.client.waitShareOperation = async () => ({ state: "completed", share: f.link, source_changed: true }),
  ]) {
    const f = files(pkg, cfg, entry)
    alter(f)
    await assert.rejects(deliver("share", pkg, cfg, f.io), /已停止本次/)
    assert.deepEqual(f.log, ["create", "stop", "bye"])
  }
  const f = files(pkg, cfg, entry)
  f.link.expires_at = 0
  f.client.shareStop = async () => ({ status: "stopping" })
  await assert.rejects(deliver("share", pkg, cfg, f.io), /未能确认/)
})

test("PIKG · 下载拒绝截断、等长替换、追加字节和 HTTP 错误", async () => {
  const { pkg } = fixture()
  for (const input of [bytes.slice(1), Buffer.alloc(bytes.length), Buffer.concat([bytes, bytes])]) {
    assert.equal(await sameFile(new Response(input), pkg), false)
  }
  assert.equal(await sameFile(new Response(bytes, { status: 401 }), pkg), false)
})

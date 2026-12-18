import test from "node:test"
import assert from "node:assert/strict"
import { admin, bytes, fixture } from "./fixtures/pikg.mjs"
import { deliver, options } from "../tools/pikg-delivery/cli.mjs"

const day = 86400
const id = "sh_0123456789abcdef"

function mock() {
  const { cfg, pkg, entry } = fixture()
  const calls = [], items = [], requests = [], saved = []
  const url = "https://share." + cfg.zone + "/s/SyntheticLink"
  const now = Math.floor(Date.now() / 1000)
  const row = { share_id: id, status: "active", created_at: now, expires_at: now + 7 * day, url }
  const install = {
    source_zone: cfg.zone, app_id: entry.app_id, version: entry.version, content_id: entry.content_id,
    app_doc_object_id: entry.app_doc_object_id, size: bytes.length, pikg_digest: entry.pikg_digest,
  }
  const meta = {
    kind: "file", item_count: 1, requires_password: false, allow_download: true, total_size: bytes.length,
    file: { name: entry.app_id + ".pikg", size: bytes.length }, install,
  }
  const io = {
    async run(args) {
      if (args[0] === "auth") return admin
      assert.deepEqual(args, ["app", "published", "--all"])
      return { entries: [entry] }
    },
    resolveDid: async () => Response.json({ didDocumentMetadata: { buckyos: { documentStatus: "missing" } } }, { status: 404 }),
    files: assert.fail,
    async shareRpc(action, input, cleanup) {
      const { content_id } = entry
      assert.equal(input.content_id, content_id)
      calls.push({ action, input, cleanup })
      if (action === "list") {
        assert.deepEqual(input, { content_id })
        return { items: structuredClone(items) }
      }
      if (action === "create") {
        assert.deepEqual(input, { content_id, expires_in: (io.days ?? 7) * day })
        row.expires_at = row.created_at + input.expires_in
        items.push(row)
        return { share: { ...row } }
      }
      assert.equal(action, "revoke")
      assert.deepEqual(input, { content_id, share_id: id })
      row.status = "stopped"
      delete row.url
      return { ok: true }
    },
    async request(path) {
      requests.push(path)
      if (path === url) return new Response("page")
      if (path === url + "/meta") return Response.json({ created_at: row.created_at, expires_at: row.expires_at, ...meta })
      assert.equal(path, url + "/d?download=1")
      return new Response(bytes)
    },
    save: async receipt => saved.push(receipt),
  }
  const run = (action = "share", extra = {}) => deliver(action, pkg, cfg, { ...io, ...extra })
  return { io, entry, cfg, pkg, requests, saved, row, items, meta, run, url, calls, actions: () => calls.map(x => x.action) }
}

test("PIKG · 仅显式申请写入，原生期限与分享编号不可错用于其他命令", () => {
  const parse = (cmd, ...flags) => options([cmd, "file.pikg", "--config", "test.json", ...flags])
  const opts = parse("share", "--apply")
  assert.deepEqual([opts.auth, opts.via, opts.days], ["temporary", "shelf", 7])
  assert.equal(parse("share", "--via", "documents", "--apply").via, "documents")
  assert.equal(parse("share", "--via", "shelf", "--apply", "--days", "30").days, 30)
  assert.equal(parse("revoke", "--apply", "--share-id", id).shareId, id)
  assert.equal(parse("plan", "--auth", "identity").auth, "identity")
  assert.equal(parse("publish", "--auth", "password", "--apply").auth, "password")
  for (const args of [
    ["revoke", "--share-id", id], ["revoke", "--apply"], ["revoke", "--apply", "--share-id", "../bad"],
    ["links", "--apply"], ["links", "--share-id", id], ["plan", "--via", "shelf"], ["plan", "--auth", "device"],
    ["share", "--apply", "--via", "auto"], ["share", "--days", "2", "--apply"],
    ["share", "--apply", "--via", "documents", "--days", "1"], ["share", "--auth", "identity", "--apply"],
    ["verify", "--auth", "temporary", "--receipt", "r"], ["links", "--auth", "identity"],
  ]) assert.throws(() => parse(...args))
})

test("PIKG · 按货架版本创建 1、7、30 天链接，回读后匿名核对页面、安装元数据与完整下载", async () => {
  for (const days of [1, 7, 30]) {
    const { io, run, actions, requests, saved, url, entry, row, cfg, pkg } = mock()
    io.days = days
    const { link } = await run()
    assert.equal(link.reused, false)
    assert.equal(link.via, "shelf")
    assert.equal(link.expires, row.created_at + days * day)
    assert.equal(link.object, entry.content_id)
    assert.equal(saved[0].share_id, id)
    assert.deepEqual(actions(), ["list", "create", "list"])
    const paths = [url, url + "/meta", url + "/d?download=1"]
    assert.deepEqual(requests, paths)
    const result = await deliver("verify", pkg, cfg, { receipt: saved[0], request: io.request })
    assert.equal(result.verified, true)
    assert.deepEqual(requests, [...paths, ...paths])
    for (const via of [undefined, "documents", "other"]) {
      await assert.rejects(deliver("verify", pkg, cfg, { receipt: { ...saved[0], via }, request: assert.fail }), /回执/)
    }
    const reused = await run()
    assert.equal(reused.link.reused, true)
    assert.equal(reused.link.expires, link.expires)
    assert.deepEqual(actions().slice(3), ["list"])
  }
})

test("PIKG · 原生清单不泄露 URL，撤销只针对本版本已知编号，已停止时不重复提交", async () => {
  const { io, run, items, row, actions } = mock()
  items.push(row)
  io.resolveDid = assert.fail
  const list = await run("links")
  assert.equal(list.items[0].share_id, id)
  assert.equal("url" in list.items[0], false)
  assert.ok(!JSON.stringify(list).includes("SyntheticLink"))
  await assert.rejects(run("revoke", { shareId: "sh_unknown" }), /没有指定/)
  assert.equal((await run("revoke", { shareId: id })).revoked, true)
  assert.equal((await run("revoke", { shareId: id })).revoked, false)
  assert.deepEqual(actions(), ["list", "list", "list", "revoke", "list", "list"])
})

test("PIKG · 复用遇到元数据、期限或下载异常时不再建、不撤销、不跨版本", async () => {
  for (const change of [
    m => m.meta.install.version = "2.0.0", m => m.meta.install.content_id = "other",
    m => m.meta.install.source_zone = "other.test", m => m.meta.install.app_doc_object_id = "other",
    m => m.meta.install.pikg_digest = "other", m => m.meta.install.app_id = "other",
    m => m.meta.file.name = "foreign.pikg", m => m.meta.expires_at = 0,
    m => m.meta.requires_password = true, m => m.meta.allow_download = false,
    m => m.io.days = 1, m => m.row.url = "https://example.test/s/other", m => m.row.expires_at = 0,
    m => m.items.push({ ...m.row, share_id: "sh_other" }), m => m.items.push({ ...m.row }),
  ]) {
    const m = mock()
    m.items.push(m.row)
    change(m)
    await assert.rejects(m.run())
    assert.deepEqual(m.actions(), ["list"])
    assert.equal(m.saved.length, 0)
  }
  const m = mock()
  m.entry.pikg_digest = "wrong"
  await assert.rejects(m.run("links"), /货架身份/)
  assert.deepEqual(m.actions(), [])
})

test("PIKG · 原生接口不可用、创建响应丢失或缺少编号不重试、不回退到文件分享", async () => {
  for (const failure of ["list", "create", "missing"]) {
    const m = mock()
    const rpc = m.io.shareRpc
    m.io.shareRpc = async (...args) => {
      const result = await rpc(...args)
      if (args[0] === failure) throw Error("unavailable")
      return failure === "missing" && args[0] === "create" ? {} : result
    }
    await assert.rejects(m.run(), /846|links/)
    assert.deepEqual(m.actions(), failure === "list" ? ["list"] : ["list", "create"])
    assert.equal(m.requests.length, 0)
  }
})

test("PIKG · 新链接回读、验包或存盘失败仅撤销本次编号，撤销状态未确认时提示复查", async () => {
  for (const failure of ["reread", "concurrent", "meta", "download", "save", "unconfirmed"]) {
    const m = mock()
    const { request, shareRpc } = m.io
    m.io.shareRpc = async (...args) => {
      const result = await shareRpc(...args)
      if (args[0] === "list" && m.calls.length === 3 && failure === "reread") result.items[0].url += "x"
      if (args[0] === "list" && m.calls.length === 3 && failure === "concurrent") {
        result.items.push({ ...m.row, share_id: "sh_concurrent" })
      }
      if (args[0] === "list" && m.calls.length === 5 && failure === "unconfirmed") result.items = []
      return result
    }
    if (failure === "meta") m.meta.install.size++
    if (failure === "download") m.io.request = url => url.includes("/d?") ? new Response("bad") : request(url)
    if (["save", "unconfirmed"].includes(failure)) m.io.save = async () => { throw Error("disk full") }
    await assert.rejects(m.run(), failure === "unconfirmed" ? /未能确认撤销/ : /已撤销本次/)
    assert.deepEqual(m.actions(), ["list", "create", "list", "revoke", "list"])
    assert.ok(m.calls.slice(-2).every(c => c.cleanup))
    assert.equal(m.row.status, "stopped")
  }
})

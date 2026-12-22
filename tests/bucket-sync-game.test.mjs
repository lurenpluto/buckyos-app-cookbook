import test from "node:test"
import assert from "node:assert/strict"
import { zone } from "../tools/bucket-sync/examples/memory.mjs"
import { readObject, writeJSON } from "../tools/bucket-sync/websdk.mjs"

const story = "play/v1/story.json"
const slot = id => "play/v1/slots/" + id + ".json"
const start = { map: "harbor", wave: 3, gold: 100, towers: [] }
const lease = 60

async function fixture() {
  const server = zone()
  const session = await server.connect({ appId: "puzzle.example.bns.did", bucketName: "saves" })
  const stats = { reads: 0, attempts: 0, conflicts: 0, writes: 0 }
  const clock = { now: 0 }
  const read = key => readObject(session, key, { limit: 4096 }, stats)
  async function write(key, before, doc) {
    const base = before?.version ?? null
    const version = await writeJSON(session, key, JSON.stringify(doc), base, base, stats)
    if (version === null) throw Error("conflict")
    return { version, doc }
  }
  async function create(key, frame, owner) {
    return write(key, null, {
      key, epoch: 1, owner, until: clock.now + lease, request: null, frame, last: null, closed: false,
    })
  }
  return { read, write, create, stats, clock, client: session.client }
}

function activeRequest(io, row) {
  return row.request?.until > io.clock.now ? row.request.token : null
}

function take(io, key, current, token, requestToken = null) {
  const row = current.doc
  const request = activeRequest(io, row)
  if (row.key !== key || row.closed || (row.owner && row.until > io.clock.now) ||
      (request && request !== requestToken)) throw Error("busy")
  return io.write(key, current, {
    ...row, epoch: row.epoch + 1, owner: token, until: io.clock.now + lease, request: null, last: null,
  })
}

function edit(key, before, frame, stamp, after = null) {
  const { epoch, owner, last } = before.doc
  return { key, epoch, owner, base: last, after, frame, stamp }
}

async function submit(io, current, draft, action = "save") {
  const row = current.doc
  if (row.key !== draft.key || row.closed || !row.owner || row.owner !== draft.owner || row.epoch !== draft.epoch ||
      (row.last !== draft.base && (!draft.after || row.last !== draft.after))) throw Error("fenced")
  const handing = activeRequest(io, row)
  if (handing && action === "save") throw Error("handoff")
  const closed = action === "finish"
  return io.write(draft.key, current, {
    ...row, closed, last: draft.stamp, frame: closed ? null : draft.frame,
    owner: action === "save" ? row.owner : null, until: action === "save" ? io.clock.now + lease : 0,
    request: handing && !closed ? row.request : null,
  })
}

test("正常交接，旧端保存最后一次布塔并释放，只有请求方能接手", async () => {
  const io = await fixture()
  const a = await io.create(story, start, "A1")
  const draft = edit(story, a, { ...start, gold: 20, towers: ["bow"] }, "move-1")
  const preview = await io.read(story)
  assert.equal(io.stats.attempts, 1)
  assert.throws(() => take(io, story, preview, "B1"), /busy/)
  await io.write(story, preview, { ...preview.doc, request: { token: "invite-B", until: io.clock.now + 12 } })
  const requested = await io.read(story)
  await assert.rejects(submit(io, requested, draft), /handoff/)
  await submit(io, requested, draft, "release")
  const released = await io.read(story)
  assert.equal(released.doc.owner, null)
  assert.throws(() => take(io, story, released, "C1"), /busy/)
  const b = await take(io, story, released, "B1", "invite-B")
  assert.equal(b.doc.epoch, 2)
  assert.deepEqual(b.doc.frame, draft.frame)
})

test("交出后请求方掉线，请求到期后第三端可继续，原请求方不能凭旧版本抢回", async () => {
  const io = await fixture()
  const a = await io.create(story, start, "A1")
  const request = { token: "invite-B", until: io.clock.now + 12 }
  const requested = await io.write(story, a, { ...a.doc, request })
  const released = await submit(io, requested, edit(story, a, start, "pause-1"), "release")
  assert.throws(() => take(io, story, released, "C1"), /busy/)
  io.clock.now = request.until
  const c = await take(io, story, await io.read(story), "C1")
  await assert.rejects(take(io, story, released, "B1", request.token), /conflict/)
  assert.deepEqual(await io.read(story), c)
})

test("原持有者失联，两个接管者读到同一版本，旧端重读后也不能保存或结算", async () => {
  const io = await fixture()
  const a = await io.create(story, start, "A1")
  const late = edit(story, a, { ...start, wave: 9 }, "offline-1")
  io.clock.now += lease
  const before = await io.read(story)
  const b = await take(io, story, before, "B1")
  await assert.rejects(take(io, story, before, "C1"), /conflict/)
  await assert.rejects(submit(io, a, late), /conflict/)
  assert.equal(io.stats.conflicts, 2)
  const attempts = io.stats.attempts
  for (const action of ["save", "release", "finish"]) {
    await assert.rejects(submit(io, await io.read(story), late, action), /fenced/)
  }
  assert.equal(io.stats.attempts, attempts)
  assert.deepEqual(await io.read(story), b)
})

test("同一地图另开新档，仅带走局内状态，原档与已结束的局保持原样", async () => {
  const io = await fixture()
  const original = slot("one"), copy = slot("two")
  const a = await io.create(original, start, "A1")
  const offline = edit(original, a, { ...start, gold: 30, towers: ["cannon"] }, "offline-2")
  io.clock.now += lease
  const b = await take(io, original, await io.read(original), "B1")
  await assert.rejects(submit(io, b, offline), /fenced/)
  const fork = await io.create(copy, offline.frame, "A2")
  assert.deepEqual((await io.read(copy)).doc.frame, offline.frame)
  assert.deepEqual(await io.read(original), b)
  const closed = await submit(io, fork, edit(copy, fork, offline.frame, "done"), "finish")
  assert.equal(closed.doc.closed, true)
  assert.equal(closed.doc.frame, null)
  await assert.rejects(io.create(copy, start, "A3"), /conflict/)
  assert.deepEqual(await io.read(copy), closed)
  assert.deepEqual(await io.read(original), b)
})

test("保存已成功但回执丢失，按修改标识回读，不重发也不清除更新的草稿", async () => {
  const io = await fixture()
  const a = await io.create(story, start, "A1")
  const first = edit(story, a, { ...start, wave: 4 }, "move-1")
  let pending = first
  const put = io.client.putBytes
  io.client.putBytes = async (...args) => {
    await put(...args)
    pending = edit(story, a, { ...start, wave: 5 }, "move-2", first.stamp)
    io.client.putBytes = put
    throw Error("timeout")
  }
  await assert.rejects(submit(io, a, first), /unconfirmed/)
  const latest = await io.read(story)
  assert.equal(latest.doc.last, first.stamp)
  assert.deepEqual(latest.doc.frame, first.frame)
  if (pending.stamp === latest.doc.last) pending = null
  assert.equal(pending?.stamp, "move-2")
  assert.equal(io.stats.attempts, 2)
  await assert.rejects(submit(io, latest, { ...pending, after: null }), /fenced/)
  await submit(io, latest, pending)
  assert.equal((await io.read(story)).doc.frame.wave, 5)
  assert.equal(io.stats.attempts, 3)
})

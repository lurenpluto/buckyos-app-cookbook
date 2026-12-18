import { open } from "node:fs/promises"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { isDeepStrictEqual as equal } from "node:util"
import { readJson } from "../../pikg-delivery/runtime.mjs"
import { cli } from "../cli.mjs"
import { requireValid } from "../grant.mjs"
import { loadSdk } from "../session.mjs"
import { binderTransport } from "./binder-bucket.mjs"

const read = path => import(pathToFileURL(resolve("src", path)).href)
const keyPath = key => key.replace("objects/jobj:", "objects/jobj-")
const code = e => /^(http_[45]\d\d|permission_denied|no_such_bucket|no_such_key|policy_violation|precondition_failed|content_not_available|quota_exceeded)$/.test(e?.code) ? e.code : "unconfirmed"

export function validateBinder(task, plan, appDid, manifest) {
  const { version, sha256, ...unknown } = task
  requireValid(!Object.keys(unknown).length && plan.batches <= 1 && manifest.name === "binder" &&
    /^did:bns:binder\./.test(appDid) && manifest.did === appDid && /^\d+\.\d+\.\d+$/.test(version) &&
    manifest.version === version && typeof sha256 === "string" && /^[a-f0-9]{64}$/.test(sha256))
}

export async function createDocument({ get, post }, report, codec) {
  const { NativeRepository } = await read("storage/native.ts")
  const { uid, createLibrary } = await read("domain/model.ts")
  const { textBlock } = await read("domain/commands.ts")
  const buckets = {
    get: (_, key) => get("/binding/" + keyPath(key)),
    put: (_, value) => post("/bind", value, 0),
    batch: (_, operations) => post("/commit", operations, 0),
    fetchObject: async (_, key) => new Response(await get("/content/" + keyPath(key))),
  }
  const repository = () => new NativeRepository({
    buckets, documents: "documents", assets: "assets", codec, localAsset: async () => undefined,
    register: (id, text) => post("/register", { id, text }, 0),
  })
  const a = repository(), b = repository()
  const submission = (library, baseVersion, sequence) => ({ id: uid(), library, draft: library, baseVersion, sequence })
  report.step = "create"
  requireValid(await a.read() === null)
  const book = createLibrary()
  const block = textBlock()
  block.content.content[0].content = [{ type: "text", text: "Cookbook · 临时文档" }]
  book.pages[0].blocks.push(block)
  const seed = submission(book, null, 1)
  const initial = await a.commit(seed)
  report.step = "read"
  const left = await a.read(), right = await b.read()
  requireValid(equal(left, right) && equal(initial, left) && equal(book, right.library))
  report.initialVersion = initial.version
  return { a, b, submission, initial, left, right, seed }
}

export async function exercise(ctx, report, codec) {
  const { applyCommand } = await read("domain/commands.ts")
  const { PreconditionFailed, SyncCoordinator } = await read("sync/coordinator.ts")
  const { a, b, submission, initial, left, right, seed } = await createDocument(ctx, report, codec)
  const rename = (snapshot, title) => applyCommand(snapshot.library, {
    kind: "rename", type: "page", id: snapshot.library.pages[0].id, title,
  })
  const winner = submission(rename(left, "编辑 A"), left.version, 2)
  const stale = submission(rename(right, "编辑 B"), right.version, 2)
  report.step = "update"
  const accepted = await a.commit(winner)
  requireValid(accepted.version > left.version && accepted.rootId !== left.rootId)
  report.updatedVersion = accepted.version
  report.step = "stale"
  try {
    await b.commit(stale)
    throw Error("Stale write accepted")
  } catch (error) {
    if (!(error instanceof PreconditionFailed)) throw error
    report.staleRejected = true
  }
  report.step = "receipts"
  requireValid(await b.receipt(stale.id) === null && equal(await b.read(), accepted))
  for (const [submission, result] of [[seed, initial], [winner, accepted]]) {
    const proof = await b.receipt(submission.id)
    requireValid(proof?.rootId === result.rootId && equal(proof.library, submission.library))
  }
  report.acceptedReceipts = 2
  report.staleReceiptAbsent = true
  report.step = "conflict"
  let local = { scope: "test", sequence: 2, syncedSequence: 1, library: stale.library,
    base: right.library, remoteVersion: right.version, remoteRootId: right.rootId, pending: null, conflict: null }
  const device = {
    read: async () => structuredClone(local),
    update: async change => structuredClone(local = change(structuredClone(local))),
  }
  await new SyncCoordinator(device, b).sync()
  requireValid(local.conflict?.conflicts.length && equal(local.conflict.local, stale.library) &&
    equal(local.library, stale.library) && equal(local.conflict.remote, accepted) && equal(await a.readHead(),
      { rootId: accepted.rootId, version: accepted.version }))
  report.conflicts = local.conflict.conflicts.length
  report.draftPreserved = true
  report.step = "verified"
}

export async function beginBinderReport(run, folder = ".local/test-grant") {
  const file = resolve(folder, "binder-" + run + ".json")
  const handle = await open(file, "wx", 0o600)
  return async report => {
    try {
      await handle.writeFile(JSON.stringify(report) + "\n")
    } finally {
      await handle.close()
    }
  }
}

export function writesPerDocument(items) {
  requireValid(items === 2 || items === 6)
  return items === 6 ? 5 : 9
}

export function binder(play, start = beginBinderReport) {
  let run
  return {
    name: "binder-conflict", writes: 27, cleanups: 1, modelRequests: 0,
    async check({ get }) {
      try {
        const id = await get("/inspect")
        requireValid(/^[a-f0-9-]{36}$/.test(id) && (!run || id === run))
        run = id
      } catch (error) {
        console.error("Binder 文档桶检查失败", code(error))
        throw error
      }
    },
    async run(ctx) {
      const record = await start(run)
      const report = { started: new Date().toISOString(), step: "start" }
      let writes = 0
      const post = (path, body, cost) => {
        if (path === "/commit") {
          report.batchItems ??= body.length
          requireValid(report.batchItems === body.length)
        }
        writes++
        return ctx.post(path, body, cost)
      }
      try {
        await play({ ...ctx, post }, report)
      } catch (error) {
        report.error = code(error)
        throw error
      } finally {
        try {
          report.cleanup = await ctx.cleanup("/release", { run })
          if (report.step === "verified") {
            requireValid(writes === 3 * writesPerDocument(report.batchItems))
            requireValid(report.cleanup.removed === (report.batchItems === 6 ? 11 : 15))
          }
        } finally {
          report.ended = new Date().toISOString()
          await record(report)
        }
      }
    },
  }
}

async function fromProject(task, plan, appDid) {
  validateBinder(task, plan, appDid, await readJson("dapp_meta/app.json"))
  const sdk = await loadSdk()
  const { nativeCodec } = await read("storage/codec.ts")
  const codec = nativeCodec(sdk.ndn)
  console.error("Binder", task.version, "check 仅检查 documents 桶和随机空前缀。")
  if (plan.batches) console.error("run 写入合成文档，模拟版本冲突并清理本批绑定。共享对象由平台回收。")
  return binder((ctx, report) => exercise(ctx, report, codec))
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  await cli(fromProject, process.argv.slice(2), binderTransport)
}

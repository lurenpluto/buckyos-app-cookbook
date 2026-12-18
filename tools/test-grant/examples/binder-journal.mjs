import { createHash, randomUUID } from "node:crypto"
import { once } from "node:events"
import { constants } from "node:fs"
import { lstat, mkdir, open, readdir, rename, unlink } from "node:fs/promises"
import { createServer } from "node:net"
import { join } from "node:path"
import { control, requireValid } from "../grant.mjs"

export const runId = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
const hash = value => createHash("sha256").update(JSON.stringify(value)).digest("hex")
const missing = error => {
  if (error.code !== "ENOENT") throw error
}

export function binderTarget(site, bucket) {
  return hash([site.host, site.owner, site.instance, site.appDoc, site.generation, site.digest, bucket])
}

function privateStat(stat) {
  requireValid(stat.uid === process.getuid() && !(stat.mode & 0o077))
}

async function directory(dir, create) {
  const folder = join(dir, "binder-recovery")
  for (const path of [dir, folder]) {
    const info = await lstat(path).catch(missing)
    if (!info) {
      if (!create) return
      requireValid(path === folder)
      await mkdir(folder, { mode: 0o700, recursive: true })
      const parent = await open(dir, "r")
      try { await parent.sync() } finally { await parent.close() }
    }
    const stat = info ?? await lstat(path)
    requireValid(stat.isDirectory())
    privateStat(stat)
  }
  return folder
}

async function acquire(run) {
  requireValid(runId.test(run) && process.platform === "linux")
  const lock = createServer(socket => socket.destroy())
  lock.listen("\0cookbook-binder-" + process.getuid() + "-" + run)
  await once(lock, "listening")
  lock.unref()
  return () => new Promise(resolve => lock.close(resolve))
}

async function store(folder, data) {
  const file = join(folder, data.run + ".json")
  const temp = join(folder, "." + randomUUID() + ".tmp")
  const handle = await open(temp, "wx", 0o600)
  try {
    try {
      await handle.writeFile(JSON.stringify({ data, checksum: hash(data) }) + "\n")
      await handle.sync()
    } finally {
      await handle.close()
    }
    await rename(temp, file)
    const parent = await open(folder, "r")
    try { await parent.sync() } finally { await parent.close() }
  } finally {
    await unlink(temp).catch(missing)
  }
}

async function load(folder, run) {
  requireValid(runId.test(run))
  const handle = await open(join(folder, run + ".json"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await handle.stat()
    privateStat(info)
    requireValid(info.isFile() && info.nlink === 1 && info.size <= 32768)
    const { data, checksum } = JSON.parse(await handle.readFile("utf8"))
    requireValid(data?.schema === 1 && data.run === run && hash(data) === checksum &&
      /^[a-f0-9]{64}$/.test(data.target) && Number.isSafeInteger(data.created) &&
      /^[a-f0-9]{16}$/.test(data.control) && /^[a-f0-9]{64}$/.test(data.socket) &&
      ["pending", "clean", "recovered"].includes(data.state))
    if (data.state === "pending") {
      requireValid(Array.isArray(data.entries) && data.entries.length <= 18)
      for (const { key, id, stamp, version } of data.entries) {
        requireValid(typeof id === "string" && /^jobj:[a-f0-9]{64}$/.test(id) && runId.test(stamp) &&
          (version === null || Number.isSafeInteger(version) && version > 0) &&
          typeof key === "string" && (key === "heads/library" || key === "objects/" + id ||
          key.startsWith("commits/") && runId.test(key.slice(8))))
      }
    }
    return data
  } finally {
    await handle.close()
  }
}

async function socketIdentity(dir, id) {
  requireValid(/^[a-f0-9]{16}$/.test(id))
  const info = await lstat(join(dir, id + ".sock"), { bigint: true }).catch(missing)
  if (!info) return
  requireValid(info.isSocket() && info.uid === BigInt(process.getuid()) && !(info.mode & 0o077n))
  return hash([info.dev, info.ino, info.ctimeNs].map(String))
}

async function staleSocket(dir, data, remove) {
  const current = await socketIdentity(dir, data.control)
  if (!current) return false
  requireValid(current === data.socket)
  const stopped = await control(dir, data.control, "status").then(() => false, error => error.code === "ECONNREFUSED")
  requireValid(stopped && await socketIdentity(dir, data.control) === data.socket)
  if (remove) await unlink(join(dir, data.control + ".sock"))
  return true
}

async function finish(folder, data, result, state) {
  requireValid(result.remaining === 0 && result.headAbsent === true)
  const { run, target, control, socket, created } = data
  await store(folder, { schema: 1, run, target, control, socket, created, state, finished: Date.now(), ...result })
}

export async function startJournal({ dir, id }, run, target) {
  const close = await acquire(run)
  try {
    const folder = await directory(dir, true)
    requireValid(!await lstat(join(folder, run + ".json")).catch(missing))
    const socket = await socketIdentity(dir, id)
    requireValid(socket)
    const data = { schema: 1, run, target, control: id, socket, created: Date.now(), state: "pending", entries: [] }
    await store(folder, data)
    return {
      save: entries => store(folder, { ...data, entries }),
      finish: result => finish(folder, data, result, "clean"),
      close,
    }
  } catch (error) {
    await close()
    throw error
  }
}

export async function pendingJournals(dir) {
  const folder = await directory(dir, false)
  if (!folder) return []
  const pending = []
  for (const file of await readdir(folder)) {
    const run = file.slice(0, -5)
    if (!file.endsWith(".json") || !runId.test(run)) continue
    try {
      const data = await load(folder, run)
      if (data.state === "pending") pending.push({ run, created: new Date(data.created).toISOString(), intents: data.entries.length })
    } catch {
      pending.push({ run, unreadable: true })
    }
  }
  return pending
}

export async function withJournal(dir, run, action) {
  const close = await acquire(run)
  try {
    const folder = await directory(dir, false)
    requireValid(folder)
    const data = await load(folder, run)
    if (data.state !== "pending") return { state: data.state, cached: true, remaining: data.remaining, removed: data.removed }
    await staleSocket(dir, data, false)
    return await action(data, async result => {
      const staleSocketRemoved = await staleSocket(dir, data, true)
      await finish(folder, data, { ...result, staleSocketRemoved }, "recovered")
      return staleSocketRemoved
    })
  } finally {
    await close()
  }
}

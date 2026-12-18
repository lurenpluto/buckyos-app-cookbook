import { randomBytes } from "node:crypto"
import { once } from "node:events"
import { chmod, lstat, mkdir } from "node:fs/promises"
import { createConnection, createServer } from "node:net"
import { join } from "node:path"

export const commands = ["status", "check", "run", "stop"]

export function requireValid(ok) {
  if (!ok) throw Error("Invalid grant")
}

const count = (n, max) => Number.isSafeInteger(n) && n >= 0 && n <= max

export function limits({ minutes, batches }, job) {
  requireValid(count(minutes, 1440) && minutes && count(batches, 9999))
  requireValid(typeof job.check === "function" && (!batches || typeof job.run === "function"))
  const { writes = 0, modelRequests = 0, cleanups = 0 } = job
  for (const cap of [writes, modelRequests, cleanups]) requireValid(count(cap, 1_000_000))
  return Object.freeze({ minutes, batches, writes: batches ? writes : 0,
    modelRequests: batches ? modelRequests : 0, cleanups: batches ? cleanups : 0 })
}

export function createGrant(plan, job, session, parent, now = Date.now, source) {
  const { minutes, batches, writes, modelRequests, cleanups } = limits(plan, job)
  const expires = now() + minutes * 60_000
  const controller = new AbortController()
  const { signal } = controller
  let remaining = batches
  let completed = 0, checks = 0, reserved = 0, attemptedWrites = 0, attemptedCleanups = 0
  let busy = false
  let failure
  let cleanupDeadline = Infinity
  function stop(reason) {
    if (!signal.aborted) {
      cleanupDeadline = Math.min(expires, now()) + 10_000
      controller.abort(reason)
    }
  }
  const interrupt = () => stop("interrupted")
  const timer = setTimeout(() => stop("expired"), minutes * 60_000)
  parent.addEventListener("abort", interrupt, { once: true })
  signal.addEventListener("abort", () => {
    clearTimeout(timer)
    parent.removeEventListener("abort", interrupt)
  }, { once: true })
  if (parent.aborted) interrupt()
  function expired() {
    if (now() >= expires) stop("expired")
    return signal.aborted
  }
  const status = () => ({
    expires: new Date(expires).toISOString(), remaining, completed, busy,
    checks, attemptedWrites, attemptedCleanups, reservedModelRequests: reserved, maxModelRequests: signal.aborted ? 0 : remaining * modelRequests,
    reason: signal.reason, failure,
  })
  async function dispatch(command) {
    if (!commands.includes(command)) return { error: "invalid_command" }
    if (expired()) return { error: "closed" }
    if (command === "status") return status()
    if (command === "stop") {
      stop("stopped")
      return { stopping: true }
    }
    if (busy) return { error: "busy" }
    const run = command === "run"
    if (run && !remaining) return { error: "read_only" }
    busy = true
    if (run) remaining--
    let writable = false, live = true, used = 0, posted = 0, cleaned = 0
    let stage = "refresh"
    const guard = () => requireValid(live && !expired() && !failure)
    const get = (path, extra) => {
      guard()
      return session.request(path, { signal: extra ? AbortSignal.any([signal, extra]) : signal, guard })
    }
    const post = async (path, body, cost) => {
      guard()
      if (!writable || !body || !count(cost, modelRequests - used) || posted >= writes) {
        failure = "budget"
        stop("failed")
        throw Error("Budget exceeded")
      }
      posted++
      attemptedWrites++
      used += cost
      reserved += cost
      return session.request(path, { body, signal, guard, source })
    }
    const cleanup = async (path, body) => {
      try {
        expired()
        requireValid(live && writable && body && cleaned < cleanups && now() < cleanupDeadline)
        cleaned++
        attemptedCleanups++
        return await session.request(path, {
          body, cleanup: true, signal: AbortSignal.timeout(Math.min(10_000, cleanupDeadline - now())),
          guard: () => requireValid(live && now() < cleanupDeadline),
        })
      } catch {
        failure = "cleanup"
        stop("failed")
        throw Error("Cleanup failed")
      }
    }
    try {
      await session.refresh(signal)
      guard()
      stage = "check"
      await job.check({ get, signal })
      guard()
      checks++
      if (run) {
        stage = "run"
        writable = true
        await job.run({ get, post, cleanup, signal })
        guard()
        completed++
        if (!remaining) stop("exhausted")
      }
      return { ok: true, remaining, completed, writes: posted, cleanups: cleaned, reservedModelRequests: used }
    } catch {
      if (!signal.aborted) {
        failure = stage
        stop("failed")
      }
      return { error: failure ?? signal.reason, remaining }
    } finally {
      live = false
      busy = false
    }
  }
  return { dispatch, signal, stop, status }
}

async function socketPath(dir, id, create) {
  requireValid(/^[0-9a-f]{16}$/.test(id) && typeof process.getuid === "function")
  if (create) await mkdir(dir, { mode: 0o700, recursive: true })
  const info = await lstat(dir)
  requireValid(info.isDirectory() && info.uid === process.getuid() && !(info.mode & 0o077))
  const path = join(dir, id + ".sock")
  requireValid(Buffer.byteLength(path) <= 100)
  return path
}

export async function control(dir, id, command) {
  requireValid(commands.includes(command))
  const path = await socketPath(dir, id, false)
  const stat = await lstat(path)
  requireValid(stat.isSocket() && stat.uid === process.getuid() && !(stat.mode & 0o077))
  const socket = createConnection(path, () => socket.end(command))
  let data = ""
  for await (const part of socket) {
    data += part
    requireValid(data.length <= 2048)
  }
  return JSON.parse(data)
}

export async function serve(dir, plan, job, session, parent, ready) {
  const id = randomBytes(8).toString("hex")
  const path = await socketPath(dir, id, true)
  const grant = createGrant(plan, job, session, parent, Date.now, { dir, id })
  const pending = new Set()
  const server = createServer({ allowHalfOpen: true }, socket => {
    let text = ""
    socket.setTimeout(3000, () => socket.destroy())
    socket.on("error", () => socket.destroy())
    socket.on("data", part => {
      text += part
      if (text.length > 12) socket.destroy()
    })
    socket.on("end", async () => {
      if (socket.destroyed) return
      socket.setTimeout(0)
      const work = grant.dispatch(text)
      pending.add(work)
      const reply = await work
      pending.delete(work)
      if (!socket.destroyed) socket.end(JSON.stringify(reply))
    })
  })
  try {
    server.listen(path)
    await once(server, "listening")
    await chmod(path, 0o600)
    if (!grant.signal.aborted) {
      const stopped = once(grant.signal, "abort")
      ready({ id, ...grant.status() })
      await stopped
    }
  } finally {
    grant.stop("closed")
    await new Promise(resolve => server.close(resolve))
    await Promise.all(pending)
  }
  return grant.status()
}

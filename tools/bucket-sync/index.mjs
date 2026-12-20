import { check, failure, principal, versioned, webSession } from "./websdk.mjs"
import { watchBucket } from "./events.mjs"
import { record } from "./record.mjs"

export { webSession }

const segment = value => typeof value === "string" && /^[\w-][\w.-]*$/.test(value)
const terminal = code => ["guest", "denied", "identity", "account-changed"].includes(code)

export function createBucketSync({
  appId, bucketName, records: specs, sdk, connect,
  storage, locks = globalThis.navigator?.locks,
  page = globalThis.window, onChange = () => {}, autoSave = true,
}) {
  check(segment(appId) && segment(bucketName) && Array.isArray(specs) && specs.length, "config")
  check(typeof autoSave === "boolean" && typeof onChange === "function", "config")
  const keys = new Set()
  const config = specs.map(spec => {
    check(typeof spec?.key === "string" && spec.key.split("/").every(segment) && !keys.has(spec.key) &&
      (spec.observeOnly === true
        ? spec.validate === undefined && spec.merge === undefined
        : !spec.observeOnly && typeof spec.validate === "function" && typeof spec.merge === "function" &&
          versioned(spec.maxBytes ?? 65536)), "config")
    check([undefined, true, false, "head", "range", "rpc"].includes(spec.probe), "config")
    keys.add(spec.key)
    return { ...spec }
  })
  if (connect === undefined) {
    check(sdk?.bucket?.BucketClient && sdk.bucket.userBucketId, "config")
    connect = webSession(sdk)
  }
  check(typeof connect === "function", "config")
  const stats = { reads: 0, httpHeads: 0, rpcHeads: 0, ranges: 0, fallbacks: 0,
    attempts: 0, writes: 0, conflicts: 0, rounds: 0 }
  const controller = new AbortController()
  const { signal } = controller
  const groups = new Map()
  let status = "idle", scope, watcher, interval, timer, suspended = false
  let tail = Promise.resolve(), last = null

  function diagnostics() {
    return {
      status, ...stats, last: last && { ...last },
      events: watcher?.diagnostics() ?? { state: "idle" },
      records: Array.from(groups.values(), item => item.summary()),
    }
  }

  function notify() {
    try { onChange(diagnostics()) } catch {}
  }

  function current() {
    check(!signal.aborted, "stopped")
  }

  function finish(reason) {
    if (signal.aborted) return
    status = reason
    controller.abort()
    clearInterval(interval)
    clearTimeout(timer)
    watcher?.pause("stopped")
    groups.clear()
    notify()
  }

  async function verify() {
    current()
    const session = await connect({ appId, bucketName, signal })
    current()
    const [zone, user, did] = principal(session?.identity)
    const next = JSON.stringify([zone, appId, user, did, bucketName])
    check(!scope || scope === next, "account-changed")
    check(session.bucketId === ["user", appId, user, bucketName].join("/"), "identity")
    if (!scope) {
      scope = next
      for (const spec of config) {
        groups.set(spec.key, record(spec, {
          scope, storage, locks, stats, current, verify,
          edited() {
            notify()
            if (autoSave) schedule("edit")
          },
          restore: (key, snapshot) => {
            current()
            return enqueue("restore", new Set([key]), snapshot)
          },
        }))
      }
      watcher = watchBucket({ bucketId: session.bucketId, records: groups, refresh: enqueue })
    }
    return session
  }

  const visible = () => !suspended && !page?.document?.hidden

  async function run(reason, wanted, restore) {
    if (signal.aborted || (!visible() && ["event", "timer", "reconnect"].includes(reason))) return diagnostics()
    stats.rounds++
    const started = performance.now()
    try {
      const session = await verify()
      if (visible()) await watcher.ensure(session.openEvents)
      current()
      for (const [key, item] of groups) {
        if (wanted && !wanted.has(key)) continue
        const writable = reason === "manual" || reason === "restore" || (autoSave && reason !== "event")
        const result = await item.run(session, restore, writable)
        current()
        if (terminal(result)) {
          finish(result)
          return diagnostics()
        }
      }
      status = Array.from(groups.values()).every(item =>
        ["empty", "dirty", "observed", "synced"].includes(item.summary().status)) ? "ready" : "attention"
    } catch (error) {
      if (signal.aborted) return diagnostics()
      status = failure(error)
      if (terminal(status)) {
        finish(status)
        return diagnostics()
      }
      watcher?.pause("fallback")
    }
    last = { reason, ms: Math.round(performance.now() - started) }
    notify()
    return diagnostics()
  }

  function enqueue(reason, wanted, restore) {
    tail = tail.then(() => run(reason, wanted, restore))
    return tail
  }

  function schedule(reason) {
    if (signal.aborted || timer) return
    timer = setTimeout(() => {
      timer = null
      enqueue(reason)
    }, 250)
  }

  function pause() {
    watcher?.pause()
    clearTimeout(timer)
    timer = null
  }

  function start() {
    check(status === "idle", "started")
    status = "pending"
    if (page) {
      page.addEventListener("offline", pause, { signal })
      page.addEventListener("online", () => schedule("online"), { signal })
      page.addEventListener("focus", () => schedule("focus"), { signal })
      page.addEventListener("pagehide", () => {
        suspended = true
        pause()
      }, { signal })
      page.addEventListener("pageshow", () => {
        if (suspended) schedule("focus")
        suspended = false
      }, { signal })
      page.document.addEventListener("visibilitychange", () => {
        if (visible()) schedule("focus")
        else pause()
      }, { signal })
      page.addEventListener("storage", event => {
        if (visible() && (!event.key || Array.from(groups.values()).some(g => g.name === event.key))) schedule("tab")
      }, { signal })
    }
    interval = setInterval(() => {
      if (visible()) enqueue("timer")
    }, 60000)
    return enqueue("startup")
  }

  return {
    start, diagnostics,
    view: key => groups.get(key)?.view(),
    refresh() {
      check(status !== "idle", "idle")
      clearTimeout(timer)
      timer = null
      return enqueue("manual")
    },
    stop: () => finish("stopped"),
  }
}

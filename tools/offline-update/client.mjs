async function bounded(run, ms, signal) {
  signal.throwIfAborted()
  const task = new AbortController()
  const stop = () => task.abort()
  const timer = setTimeout(stop, ms)
  signal.addEventListener("abort", stop, { once: true })
  try {
    const cancelled = new Promise((_, reject) => {
      task.signal.addEventListener("abort", () => reject(task.signal.reason), { once: true })
    })
    return await Promise.race([run(task.signal), cancelled])
  } finally {
    clearTimeout(timer)
    signal.removeEventListener("abort", stop)
  }
}

async function ask(worker, message, signal) {
  const { port1, port2 } = new MessageChannel()
  try {
    return await bounded(() => new Promise(resolve => {
      port1.onmessage = event => resolve(event.data)
      worker.postMessage({ ...message, expires: Date.now() + 5000 }, [port2])
    }), 5000, signal)
  } finally {
    port1.close()
  }
}

async function waitForControl(sw, worker, signal) {
  const events = new AbortController()
  try {
    await bounded(() => new Promise((resolve, reject) => {
      const changed = () => {
        if (worker.state === "redundant") reject(new Error("changed"))
        if (sw.controller === worker && worker.state === "activated") resolve()
      }
      const options = { signal: events.signal }
      sw.addEventListener("controllerchange", changed, options)
      worker.addEventListener("statechange", changed, options)
      changed()
    }), 8000, signal)
  } finally {
    events.abort()
  }
}

export async function watchOfflineUpdates({ app, scope = "./", prepare, onChange, reload = () => location.reload() }) {
  if (!app || typeof prepare !== "function" || typeof onChange !== "function") {
    throw new TypeError("需要 app、prepare 和 onChange")
  }
  const sw = navigator.serviceWorker
  if (!sw) throw new Error("unsupported")
  const base = new URL(scope, document.baseURI)
  if (!base.href.endsWith("/") || base.search || base.hash || base.origin !== location.origin) throw new Error("scope")
  const reg = await sw.register(new URL("sw.js", base).href, { scope: base.href, updateViaCache: "none" })
  const lifecycle = new AbortController()
  const { signal } = lifecycle
  let pending
  let applying = false
  let deferred = false
  let lastCheck = Date.now()
  const watched = new WeakSet()
  const emit = (error = "") => {
    if (!signal.aborted) onChange({ version: pending?.version, applying, deferred, error })
  }

  async function inspect(worker) {
    if (signal.aborted) return
    if (worker.state === "redundant") {
      if (pending?.worker === worker) pending = undefined
      if (!applying && !reg.installing && !reg.waiting) emit("incomplete")
      return
    }
    if (worker.state !== "installed" || !reg.active || worker !== reg.waiting) return
    try {
      const query = { app, type: "offline:info" }
      const [info, current] = await Promise.all([
        ask(worker, query, signal),
        sw.controller === reg.active ? ask(reg.active, query, signal).catch(() => undefined) : undefined
      ])
      if (worker !== reg.waiting || signal.aborted) return
      if (!info?.version || !info.build) return emit("changed")
      if (info.build === current?.build) {
        pending = undefined
        deferred = false
        return emit()
      }
      if (pending?.worker !== worker) deferred = false
      pending = { worker, version: info.version, build: info.build }
      emit()
    } catch {
      if (worker === reg.waiting) emit("unavailable")
    }
  }

  function watch() {
    const worker = reg.installing ?? reg.waiting
    if (!worker || watched.has(worker)) return
    watched.add(worker)
    worker.addEventListener("statechange", () => void inspect(worker), { signal })
    void inspect(worker)
  }

  async function check() {
    if (applying || signal.aborted) return
    lastCheck = Date.now()
    deferred = false
    emit()
    if (!navigator.onLine) return emit("offline")
    try {
      await reg.update()
      if (reg.waiting && !reg.installing) await inspect(reg.waiting)
    } catch {
      emit("unavailable")
    }
  }

  async function apply() {
    if (signal.aborted || !pending || applying || deferred) return false
    if (!navigator.onLine) {
      emit("offline")
      return false
    }
    const { worker, build } = pending
    applying = true
    emit()
    let error = "save"
    try {
      const saved = await bounded(task => prepare({ signal: task }), 15000, signal)
      if (saved !== true) return false
      error = "unavailable"
      await bounded(() => reg.update(), 15000, signal)
      error = "changed"
      if (reg.waiting !== worker || reg.installing || worker.state !== "installed") return false
      error = "unavailable"
      const reply = await ask(worker, { app, type: "offline:activate", build }, signal)
      if (reply !== "activating") {
        error = ["busy", "changed", "incomplete"].includes(reply) ? reply : "unavailable"
        return false
      }
      await waitForControl(sw, worker, signal)
      if (signal.aborted || sw.controller !== worker || worker.state !== "activated") return false
      reload()
      error = ""
      return true
    } catch {
      return false
    } finally {
      if (error) {
        applying = false
        if (reg.waiting !== pending?.worker) pending = undefined
        emit(error)
      }
    }
  }

  function refresh() {
    if (!applying && !document.hidden && navigator.onLine && Date.now() - lastCheck >= 60000) {
      lastCheck = Date.now()
      void reg.update().catch(() => {})
    }
  }

  reg.addEventListener("updatefound", watch, { signal })
  window.addEventListener("focus", refresh, { signal })
  window.addEventListener("online", refresh, { signal })
  document.addEventListener("visibilitychange", refresh, { signal })
  emit()
  watch()
  return {
    check, apply,
    defer() {
      if (pending && !applying) {
        deferred = true
        emit()
      }
    },
    dispose() { lifecycle.abort() }
  }
}

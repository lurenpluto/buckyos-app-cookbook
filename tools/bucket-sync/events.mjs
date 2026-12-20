export function watchBucket({ bucketId, records, refresh }) {
  const stats = { state: "idle", connections: 0, retries: 0, hints: 0, checks: 0, echoes: 0 }
  let link, retry, backoff = 3000, nextCheck = 0

  function pause(state = "paused") {
    clearTimeout(retry)
    retry = null
    const old = link
    link = null
    stats.state = state
    if (old) {
      clearTimeout(old.timer)
      clearTimeout(old.timeout)
      old.controller.abort()
      old.reader?.close().catch(() => {})
    }
  }

  function disconnected(source) {
    if (link !== source) return
    pause("fallback")
    if (source.started && Date.now() - source.started >= 30000) backoff = 3000
    retry = setTimeout(() => {
      retry = null
      stats.retries++
      refresh("reconnect")
    }, backoff)
    backoff = Math.min(60000, backoff * 2)
  }

  function schedule(source) {
    if (link !== source || source.timer || source.checking || !source.pending.size) return
    source.timer = setTimeout(async () => {
      source.timer = null
      if (link !== source) return
      const keys = source.pending
      source.pending = new Set()
      source.checking = true
      nextCheck = Date.now() + 1200
      stats.checks++
      try {
        await refresh("event", keys)
      } finally {
        source.checking = false
        schedule(source)
      }
    }, Math.max(150, nextCheck - Date.now()))
  }

  function hint(source, event) {
    const data = event?.data
    if (event?.eventid !== "/bucket/" + bucketId || data?.bucket_id !== bucketId ||
        data.type !== "object" || !records.has(data.key) ||
        !["object_created", "object_removed", "object_expired"].includes(data.event)) return
    stats.hints++
    if (data.event === "object_created" && records.get(data.key).confirmed(data.version)) {
      stats.echoes++
      return
    }
    source.pending.add(data.key)
    schedule(source)
  }

  async function pull(source, open) {
    try {
      const reader = await open(source.controller.signal)
      clearTimeout(source.timeout)
      if (link !== source) return await reader.close()
      source.reader = reader
      source.started = Date.now()
      stats.state = "active"
      stats.connections++
      source.ready()
      if (source.late) refresh("reconnect")
      while (link === source) {
        const event = await reader.pullEvent()
        if (!event || link !== source) break
        hint(source, event)
      }
    } catch {
    } finally {
      source.ready()
      disconnected(source)
    }
  }

  async function ensure(open) {
    if (!open) stats.state = "polling"
    if (!open || link || retry) return
    stats.state = "connecting"
    const { promise, resolve } = Promise.withResolvers()
    const source = { controller: new AbortController(), pending: new Set(), ready: resolve }
    link = source
    source.timeout = setTimeout(() => disconnected(source), 6000)
    const wait = setTimeout(() => {
      source.late = true
      resolve()
    }, 250)
    void pull(source, open)
    await promise
    clearTimeout(wait)
  }

  return { ensure, pause, diagnostics: () => ({ ...stats }) }
}

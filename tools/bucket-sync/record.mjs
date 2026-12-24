import { check, failure, readObject, SyncError, versioned, writeJSON } from "./websdk.mjs"

const fresh = () => ({ format: 1, base: null, version: null, draft: null, floor: null })

const plain = value => value && typeof value === "object" &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value))

function equal(a, b) {
  if (a === b) return true
  if (!a || !b || typeof a !== "object" || typeof b !== "object" ||
      Array.isArray(a) !== Array.isArray(b) || (!Array.isArray(a) && (!plain(a) || !plain(b)))) return false
  const keys = Object.keys(a)
  return keys.length === Object.keys(b).length &&
    keys.every(k => Object.hasOwn(b, k) && equal(a[k], b[k]))
}

function observer({ key, probe }, { current, stats, verify }) {
  let status = "pending", version = null
  const view = () => ({ status, version })
  return {
    view, summary: view,
    confirmed: other => status === "observed" && version === other,
    async run(session) {
      try {
        const remote = await readObject(session, key, { observeOnly: true, probe }, stats)
        current()
        if (remote) {
          check(remote.version >= (version ?? 0), "rollback")
          if (version !== remote.version) await verify()
          version = remote.version
          status = "observed"
        } else {
          status = version === null ? "empty" : "missing"
        }
      } catch (error) {
        status = failure(error)
      }
      return status
    },
  }
}

export function record(spec, env) {
  if (spec.observeOnly) return observer(spec, env)
  const { key, maxBytes = 65536 } = spec
  const { current, scope, storage, locks, stats } = env
  const name = "bucket-sync:" + JSON.stringify([scope, key])
  const context = Object.freeze({ scope, key })
  let row, status = "pending"

  function encode(doc) {
    try {
      check(plain(doc), "invalid")
      const raw = JSON.stringify(doc)
      check(new TextEncoder().encode(raw).length <= maxBytes, "size")
      const copy = JSON.parse(raw)
      check(equal(doc, copy) && spec.validate(copy, context) === true, "invalid")
      return raw
    } catch (error) {
      throw new SyncError(failure(error, "invalid"))
    }
  }

  function load() {
    current()
    try {
      const raw = (storage ?? globalThis.localStorage).getItem(name)
      if (raw === null) {
        check(!row || equal(row, fresh()), "local")
        return fresh()
      }
      const data = JSON.parse(raw)
      check(data?.format === 1 && Object.keys(data).length === 5 &&
        (data.version === null || versioned(data.version)) &&
        (data.floor === null || data.floor === 0 || versioned(data.floor)) &&
        (data.version === null ? data.base === null : data.floor >= data.version && data.base !== null) &&
        (!row || row.floor === null || data.floor !== null && data.floor >= row.floor), "local")
      if (data.base !== null) encode(data.base)
      if (data.draft !== null) encode(data.draft)
      return data
    } catch {
      throw new SyncError("local")
    }
  }

  function update(transform) {
    check(locks?.request, "locks")
    return locks.request(name, () => {
      const latest = load()
      const next = transform(latest)
      if (!equal(latest, next)) {
        try {
          const target = storage ?? globalThis.localStorage
          target.setItem(name, JSON.stringify(next))
        } catch {
          throw new SyncError("local")
        }
      }
      row = next
    })
  }

  function change(expect, next) {
    return update(latest => {
      check(equal(latest, expect), "changed")
      return next
    })
  }

  function view() {
    if (!row) return { status }
    const snapshot = row
    const value = snapshot.draft ?? snapshot.base
    const result = {
      status, value: structuredClone(value), version: snapshot.version, dirty: snapshot.draft !== null,
      async save(doc, { imported = false } = {}) {
        current()
        const draft = JSON.parse(encode(doc))
        const protect = imported || !["empty", "dirty"].includes(status)
        await change(snapshot, { ...snapshot, draft, floor: snapshot.floor ?? (protect ? 0 : null) })
        current()
        status = "dirty"
        env.edited()
      },
    }
    if (status === "missing" && value) {
      result.restore = () => env.restore(key, snapshot)
    }
    return result
  }

  function merge(local, remote) {
    if (!remote || equal(local.draft, remote.doc)) return local.draft
    try {
      const value = spec.merge(structuredClone({
        base: local.base, local: local.draft, remote: remote.doc,
      }), context)
      check(value !== null, "conflict")
      return JSON.parse(encode(value))
    } catch (error) {
      throw new SyncError(failure(error, "invalid"))
    }
  }

  async function read(session, before, restore) {
    const known = spec.probe && !before.draft && !restore && before.floor === before.version
      ? before.version : null
    let observed = 0
    try {
      const remote = await readObject(session, key, {
        limit: maxBytes, known, probe: spec.probe, minimum: before.floor,
        onVersion: version => { observed = version },
      }, stats)
      current()
      if (restore) check(!remote, "changed")
      if (!remote && !restore) check(before.floor === null, "missing")
      if (remote && !remote.unchanged) {
        encode(remote.doc)
        if (before.version === remote.version) check(equal(before.base, remote.doc), "invalid")
      }
      return remote
    } catch (error) {
      if (observed > (before.floor ?? 0) && failure(error) !== "denied") {
        await env.verify()
        await update(latest => observed > (latest.floor ?? 0) ? { ...latest, floor: observed } : latest)
      }
      throw error
    }
  }

  async function reconcile(session, restore, writable) {
    for (let round = 0; round < 4; round++) {
      row = load()
      const before = row
      if (restore) check(status === "missing" && equal(restore, before), "changed")
      const remote = await read(session, before, restore)
      if (remote?.unchanged) {
        await change(before, before)
        return "synced"
      }
      const version = remote?.version ?? null
      const draft = before.draft ?? (restore ? before.base : null)
      if (!draft) {
        if (remote && before.version !== version) await env.verify()
        await change(before, { ...fresh(), version, floor: version, base: remote?.doc ?? null })
        return remote ? "synced" : "empty"
      }
      if (!writable && !equal(draft, remote?.doc)) {
        if (remote) await change(before, { ...before, floor: version })
        return "dirty"
      }
      const guarded = { ...before, floor: version ?? before.floor ?? 0 }
      await change(before, guarded)
      const doc = merge({ ...before, draft }, remote)
      if (remote && equal(doc, remote.doc)) {
        await env.verify()
        await change(guarded, { ...fresh(), base: remote.doc, version, floor: version })
        return "synced"
      }
      const writeSession = await env.verify()
      current()
      check(equal(load(), guarded), "changed")
      const written = await writeJSON(writeSession, key, encode(doc), version, guarded.floor, stats)
      current()
      if (written === null) {
        check(!restore, "changed")
        continue
      }
      await env.verify()
      await change(guarded, { ...fresh(), base: doc, version: written, floor: written })
      return "synced"
    }
    return "busy"
  }

  return {
    name, view,
    confirmed: version => status === "synced" && row?.version === version,
    async run(session, restore, writable) {
      try {
        status = await reconcile(session, restore, writable)
      } catch (error) {
        status = failure(error)
        if (status === "changed") {
          try { row = load() } catch { status = "local" }
        }
      }
      return status
    },
    summary: () => ({ status, version: row?.version ?? null, dirty: !!row?.draft }),
  }
}

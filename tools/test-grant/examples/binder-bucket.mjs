import { randomUUID } from "node:crypto"
import { requireValid } from "../grant.mjs"
import { binderTarget, startJournal } from "./binder-journal.mjs"

const base = "http://127.0.0.1:3180"
const head = "heads/library"
const objectId = /^jobj:[a-f0-9]{64}$/
const receipt = /^commits\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const keyAllowed = key => typeof key === "string" && (key === head || receipt.test(key) ||
  key.startsWith("objects/") && objectId.test(key.slice(8)))

function bindings(bucket, run, entries, recovering = false) {
  let versions
  const prefix = "cookbook-tests/" + run + "/"
  const includes = key => entries.some(row => row.key === key)
  function owned(item) {
    if (item.bucket_id !== bucket || !item.key.startsWith(prefix) || item.metadata?.cookbook_run !== run ||
        item.is_current !== true || item.etag !== item.obj_id || !Number.isSafeInteger(item.version) || item.version <= 0) return false
    const key = item.key.slice(prefix.length)
    return keyAllowed(key) && (!receipt.test(key) || item.metadata.submission === key.slice(8)) &&
      entries.some(row => row.key === key && row.id === item.obj_id && row.stamp === item.metadata.cookbook_write &&
        (row.version === null || row.version === item.version))
  }
  async function list(client) {
    const page = await client.listObjects(bucket, { prefix, limit: 64 })
    requireValid(!page.next_start_after && !page.common_prefixes?.length && Array.isArray(page.items) &&
      page.items.length <= 64 && new Set(page.items.map(item => item.key)).size === page.items.length)
    return page.items
  }
  async function inspect(client) {
    const stat = await client.stat(bucket)
    requireValid(stat.bucket_id === bucket && stat.kind === "object" && stat.data_policy === "documents" && stat.versioning === false)
    const items = await list(client)
    const conflicts = items.filter(item => !owned(item)).length
    if (recovering && !conflicts) versions = new Map(items.map(item => [item.key, item.version]))
    return { found: items.length, conflicts }
  }
  async function release(client) {
    const before = await list(client)
    requireValid(before.every(owned))
    if (recovering) requireValid(versions?.size === before.length && before.every(item => versions.get(item.key) === item.version))
    const deletes = before.map(({ key, version, etag }) => ({ op: "delete", key, version, if_match: etag }))
    if (deletes.length) {
      const results = await client.batch(bucket, deletes)
      requireValid(results.length === deletes.length && results.every((r, i) => r.deleted === true && r.version === deletes[i].version))
    }
    const after = await list(client)
    requireValid(!after.length)
    try {
      await client.get(bucket, prefix + head)
      throw Error("Head still bound")
    } catch (error) {
      if (error.code !== "no_such_key") throw error
    }
    return { removed: deletes.length, remaining: after.length, headAbsent: true }
  }
  return { prefix, includes, owned, inspect, release }
}

export function binderScope(bucket, ndn, target) {
  const run = randomUUID()
  const objects = new Map()
  const entries = []
  const { prefix, includes, owned, inspect, release } = bindings(bucket, run, entries)
  let checked = false, closed = false, journal
  function put(key, id, condition, meta) {
    requireValid(keyAllowed(key) && objects.has(id))
    return { key: prefix + key, obj_id: id, ...condition, metadata: { ...meta, cookbook_run: run, cookbook_write: randomUUID() } }
  }
  async function write(client, ops) {
    const added = ops.map(op => ({
      key: op.key.slice(prefix.length), id: op.obj_id, stamp: op.metadata.cookbook_write, version: null,
    }))
    requireValid(entries.length + added.length <= 18)
    entries.push(...added)
    await journal?.save(entries)
    const results = ops.length === 1 ? [await client.put(bucket, ops[0])] : await client.batch(bucket, ops)
    requireValid(results.length === ops.length && results.every(r => Number.isSafeInteger(r.version) && r.version > 0))
    added.forEach((row, i) => { row.version = results[i].version })
    await journal?.save(entries)
    return ops.length === 1 ? results[0] : results
  }
  return async function request(client, register, path, body, source) {
    requireValid(!closed)
    if (path === "/inspect" && body === undefined) {
      requireValid(!entries.length && !(await inspect(client)).found)
      checked = true
      return run
    }
    requireValid(checked)
    if (body === undefined) {
      const [, action, relative] = /^\/(binding|content)\/(.+)$/.exec(path) ?? []
      requireValid(relative)
      const key = relative.replace("objects/jobj-", "objects/jobj:")
      requireValid(keyAllowed(key))
      if (action === "binding") {
        const item = await client.get(bucket, prefix + key)
        requireValid(item.key === prefix + key && owned(item))
        return item
      }
      requireValid(key.startsWith("objects/") && includes(key))
      const response = await client.fetchObject(bucket, prefix + key)
      requireValid(response.ok)
      return response.text()
    }
    if (path === "/register") {
      const { id, text } = body
      requireValid(typeof id === "string" && objectId.test(id) && typeof text === "string" && text.length <= 16384 && objects.size < 12)
      const value = JSON.parse(text)
      const [actual, encoded] = ndn.buildNamedObjectByJson("jobj", value)
      requireValid(value.format === "binder" && value.version === 1 && ["library", "notebook", "section", "page"].includes(value.kind) &&
        String(actual) === id && encoded === text && !objects.has(id))
      if (target && !journal) journal = await startJournal(source, run, target)
      await register(id, text)
      objects.set(id, value.kind)
      return
    }
    if (path === "/bind") {
      requireValid(body.key === "objects/" + body.obj_id && body.if_none_match === "*" && !includes(body.key))
      return write(client, [put(body.key, body.obj_id, { if_none_match: "*" })])
    }
    if (path === "/commit") {
      requireValid(Array.isArray(body) && (body.length === 2 || body.length === 6))
      const [entry, proof, ...bindings] = body
      const id = entry.obj_id
      const first = !includes(head)
      const staged = bindings.map(item => {
        requireValid(item.op === "put" && item.key === "objects/" + item.obj_id && !includes(item.key) &&
          item.if_none_match === "*" && item.if_version === undefined && item.if_match === undefined)
        return { op: "put", ...put(item.key, item.obj_id, { if_none_match: "*" }) }
      })
      if (bindings.length) {
        requireValid(new Set(bindings.map(item => objects.get(item.obj_id))).size === 4 &&
          bindings.some(item => item.obj_id === id))
      } else requireValid(includes("objects/" + id))
      requireValid(entry.op === "put" && proof.op === "put" && entry.key === head && proof.obj_id === id &&
        objects.get(id) === "library" &&
        receipt.test(proof.key) && proof.key === "commits/" + proof.metadata?.submission &&
        proof.if_none_match === "*" && !includes(proof.key) &&
        (first ? entry.if_none_match === "*" && entry.if_version === undefined :
          Number.isSafeInteger(entry.if_version) && entry.if_version > 0 && entry.if_none_match === undefined))
      return write(client, [
        { op: "put", ...put(head, id, first ? { if_none_match: "*" } : { if_version: entry.if_version }) },
        { op: "put", ...put(proof.key, id, { if_none_match: "*" }, { submission: proof.metadata.submission }) },
        ...staged,
      ])
    }
    requireValid(path === "/release" && body.run === run)
    closed = true
    try {
      const result = await release(client)
      await journal?.finish(result)
      return result
    } finally {
      await journal?.close()
    }
  }
}

export function binderTransport(sdk, site, task, send = fetch, recovery) {
  requireValid(/^binder\.[a-z0-9.-]+\.bns\.did@/.test(site.instance) && site.digest.replace(/^sha256:/, "") === task.sha256 && !site.marker)
  const id = sdk.bucket.userBucketId(site.instance.split("@")[0], site.owner, "documents")
  const fingerprint = binderTarget(site, id)
  if (recovery && recovery.target !== fingerprint) throw Object.assign(Error("Deployment changed"), { code: "BINDER_TARGET" })
  const scoped = recovery ? bindings(id, recovery.run, recovery.entries, true) : binderScope(id, sdk.ndn, fingerprint)
  return async (target, token, path, payload, signal, source) => {
    requireValid(target === site)
    const fetcher = (url, init) => {
      requireValid(new URL(url).origin === base)
      return send(url, { ...init, redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]) })
    }
    const rpc = new sdk.buckyos.kRPCClient(base + "/kapi/nfs-server", token, null, { fetcher })
    const client = new sdk.bucket.BucketClient(rpc, { dataPlaneBase: base, fetcher, sessionTokenProvider: () => token })
    if (recovery) {
      if (path === "/plan" && payload === undefined) return scoped.inspect(client)
      requireValid(path === "/release" && JSON.parse(payload).run === recovery.run)
      return scoped.release(client)
    }
    const register = async (obj_id, obj_data) => {
      const res = await fetcher(base + "/ndm/v1/store/put_object", {
        method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
        body: JSON.stringify({ obj_id, obj_data }),
      })
      await res.body?.cancel()
      if (!res.ok) throw Object.assign(Error("Registration failed"), { code: "http_" + res.status })
    }
    return scoped(client, register, path, payload === undefined ? undefined : JSON.parse(payload), source)
  }
}

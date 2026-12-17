import { randomUUID } from "node:crypto"
import { requireValid } from "../grant.mjs"

const base = "http://127.0.0.1:3180"
const head = "heads/library"
const objectId = /^jobj:[a-f0-9]{64}$/
const receipt = /^commits\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const keyAllowed = key => typeof key === "string" && (key === head || receipt.test(key) ||
  key.startsWith("objects/") && objectId.test(key.slice(8)))

export function binderScope(bucket, ndn) {
  const run = randomUUID()
  const prefix = "cookbook-tests/" + run + "/"
  const objects = new Map()
  const intended = new Map()
  let checked = false, closed = false
  function put(key, id, condition, meta) {
    requireValid(keyAllowed(key) && objects.has(id))
    if (!intended.has(key)) intended.set(key, new Set())
    intended.get(key).add(id)
    return { key: prefix + key, obj_id: id, ...condition, metadata: { ...meta, cookbook_run: run } }
  }
  function owned(item) {
    return item.bucket_id === bucket && item.key.startsWith(prefix) &&
      intended.get(item.key.slice(prefix.length))?.has(item.obj_id) &&
      item.metadata?.cookbook_run === run && item.is_current === true && item.etag === item.obj_id
  }
  async function list(client) {
    const page = await client.listObjects(bucket, { prefix, limit: 64 })
    requireValid(!page.next_start_after && !page.common_prefixes?.length && Array.isArray(page.items))
    return page.items
  }
  return async function request(client, register, path, body) {
    requireValid(!closed)
    if (path === "/inspect" && body === undefined) {
      requireValid(!intended.size)
      const stat = await client.stat(bucket)
      requireValid(stat.bucket_id === bucket && stat.kind === "object" && stat.data_policy === "documents" &&
        stat.versioning === false && !(await list(client)).length)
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
      requireValid(key.startsWith("objects/") && intended.has(key))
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
      await register(id, text)
      objects.set(id, value.kind)
      return
    }
    if (path === "/bind") {
      requireValid(body.key === "objects/" + body.obj_id && body.if_none_match === "*" && !intended.has(body.key))
      return client.put(bucket, put(body.key, body.obj_id, { if_none_match: "*" }))
    }
    if (path === "/commit") {
      requireValid(Array.isArray(body) && body.length === 2)
      const [entry, proof] = body
      const id = entry.obj_id
      const first = !intended.has(head)
      requireValid(entry.op === "put" && proof.op === "put" && entry.key === head && proof.obj_id === id &&
        objects.get(id) === "library" && intended.has("objects/" + id) &&
        receipt.test(proof.key) && proof.key === "commits/" + proof.metadata?.submission &&
        proof.if_none_match === "*" && !intended.has(proof.key) &&
        (first ? entry.if_none_match === "*" && entry.if_version === undefined :
          Number.isSafeInteger(entry.if_version) && entry.if_version > 0 && entry.if_none_match === undefined))
      return client.batch(bucket, [
        { op: "put", ...put(head, id, first ? { if_none_match: "*" } : { if_version: entry.if_version }) },
        { op: "put", ...put(proof.key, id, { if_none_match: "*" }, { submission: proof.metadata.submission }) },
      ])
    }
    requireValid(path === "/release" && body.run === run)
    closed = true
    const before = await list(client)
    const deletes = before.filter(owned).map(({ key, etag }) => ({ op: "delete", key, if_match: etag }))
    if (deletes.length) {
      const results = await client.batch(bucket, deletes)
      requireValid(results.length === deletes.length && results.every(r => r.deleted === true))
    }
    const after = await list(client)
    requireValid(before.length === deletes.length && !after.length)
    try {
      await client.get(bucket, prefix + head)
      throw Error("Head still bound")
    } catch (error) {
      if (error.code !== "no_such_key") throw error
    }
    return { removed: deletes.length, remaining: after.length, headAbsent: true }
  }
}

export function binderTransport(sdk, site, task, send = fetch) {
  requireValid(/^binder\.[a-z0-9.-]+\.bns\.did@/.test(site.instance) && site.digest.replace(/^sha256:/, "") === task.sha256 && !site.marker)
  const id = sdk.bucket.userBucketId(site.instance.split("@")[0], site.owner, "documents")
  const scoped = binderScope(id, sdk.ndn)
  return async (target, token, path, payload, signal) => {
    requireValid(target === site)
    const fetcher = (url, init) => {
      requireValid(new URL(url).origin === base)
      return send(url, { ...init, redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]) })
    }
    const rpc = new sdk.buckyos.kRPCClient(base + "/kapi/nfs-server", token, null, { fetcher })
    const client = new sdk.bucket.BucketClient(rpc, { dataPlaneBase: base, fetcher, sessionTokenProvider: () => token })
    const register = async (obj_id, obj_data) => {
      const res = await fetcher(base + "/ndm/v1/store/put_object", {
        method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
        body: JSON.stringify({ obj_id, obj_data }),
      })
      await res.body?.cancel()
      if (!res.ok) throw Object.assign(Error("Registration failed"), { code: "http_" + res.status })
    }
    return scoped(client, register, path, payload === undefined ? undefined : JSON.parse(payload))
  }
}

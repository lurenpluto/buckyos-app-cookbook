export function device() {
  const items = new Map()
  return {
    items,
    storage: {
      getItem: key => items.get(key) ?? null,
      setItem: (key, raw) => items.set(key, raw),
    },
    locks: { request: async (name, action) => action() },
  }
}

export function zone() {
  const objects = new Map()
  const calls = []
  let serial = 0
  const client = {
    async fetchObject(id, key, options) {
      calls.push({ method: "GET", id, key, ...options })
      const entry = objects.get(id + "/" + key)
      if (!entry) throw Object.assign(Error(), { code: "no_such_key", status: 404 })
      const body = JSON.stringify(entry.doc)
      return new Response(options?.range ? body.slice(0, 1) : body, {
        status: options?.range ? 206 : 200, headers: { "x-bucky-version": entry.version },
      })
    },
    async putBytes(id, key, raw, options) {
      calls.push({ method: "PUT", id, key, ...options })
      const prior = objects.get(id + "/" + key)
      if (prior ? options.if_version !== prior.version : options.if_none_match !== "*") {
        throw Object.assign(Error(), { status: 412 })
      }
      const version = ++serial
      objects.set(id + "/" + key, { doc: JSON.parse(raw), version })
      return { bucket_id: id, key, version, obj_id: "synthetic-" + version }
    },
  }
  const identity = {
    kind: "account", restricted: false, user_id: "alice",
    zone_host: "zone.test", did: "did:test:alice",
  }
  const connect = async ({ appId, bucketName }) => ({
    identity: { ...identity }, client,
    bucketId: ["user", appId, identity.user_id, bucketName].join("/"),
  })
  return { objects, calls, client, identity, connect }
}

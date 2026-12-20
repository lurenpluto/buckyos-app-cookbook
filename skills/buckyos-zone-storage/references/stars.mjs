const key = "journey/stars-v1.json"
const levels = ["grove", "harbor"]
const empty = { grove: 0, harbor: 0 }

function validate(doc, scope) {
  if (doc?.schema !== 1 || doc.scope !== scope || Object.keys(doc).length !== 3 ||
      !doc.stars || Object.keys(doc.stars).length !== levels.length ||
      !levels.every(id => Object.hasOwn(doc.stars, id) &&
        Number.isInteger(doc.stars[id]) && doc.stars[id] >= 0 && doc.stars[id] <= 3)) {
    throw Error("invalid-save")
  }
  return doc
}

export async function syncStars({ client, bucketId, scope, isCurrent, local, lastVersion }) {
  if (!bucketId || typeof scope !== "string" || !scope || (lastVersion !== null &&
      (!Number.isSafeInteger(lastVersion) || lastVersion < 1))) throw Error("invalid-base")
  const snapshot = validate(structuredClone(local), scope)
  async function check() {
    if (await isCurrent() !== true) throw Error("account-changed")
  }

  let floor = lastVersion
  for (let attempt = 0; attempt < 3; attempt++) {
    await check()
    let response
    try {
      response = await client.fetchObject(bucketId, key)
      if (!response) throw Error("invalid-response")
    } catch (error) {
      if (error.code !== "no_such_key") throw error
      if (floor !== null || attempt > 0) throw Error("remote-missing")
    }
    await check()
    let version = null
    let remote = empty
    if (response) {
      version = Number(response.headers.get("x-bucky-version"))
      if (response.status !== 200 || !Number.isSafeInteger(version) ||
          version < 1 || (floor !== null && version < floor)) throw Error("invalid-version")
      floor = version
      if (Number(response.headers.get("content-length")) > 4096) throw Error("size")
      const raw = await response.text()
      if (new TextEncoder().encode(raw).length > 4096) throw Error("size")
      remote = validate(JSON.parse(raw), scope).stars
    }
    await check()
    const stars = Object.fromEntries(levels.map(id => [id, Math.max(remote[id], snapshot.stars[id])]))
    const doc = { schema: 1, scope, stars }
    if (levels.every(id => stars[id] === remote[id])) return { doc, version, wrote: false }

    const body = JSON.stringify(doc)
    if (new TextEncoder().encode(body).length > 4096) throw Error("size")
    let receipt
    try {
      receipt = await client.putBytes(bucketId, key, body, {
        contentType: "application/json",
        ...(version === null ? { if_none_match: "*" } : { if_version: version }),
      })
    } catch (error) {
      if (error.code === "precondition_failed" || error.status === 412) continue
      throw error
    }
    await check()
    if (receipt?.bucket_id !== bucketId || receipt.key !== key || !receipt.obj_id ||
        !Number.isSafeInteger(receipt.version) || receipt.version <= (version ?? 0)) {
      throw Error("invalid-receipt")
    }
    return { doc, version: receipt.version, wrote: true }
  }
  throw Error("busy")
}

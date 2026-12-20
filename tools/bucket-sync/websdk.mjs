export class SyncError extends Error {}

export function check(condition, code) {
  if (!condition) throw new SyncError(code)
}

export function failure(error, fallback = "offline") {
  if (error instanceof SyncError) return error.message
  if ([401, 403].includes(error?.status)) return "denied"
  return fallback
}

const text = value => typeof value === "string" && value.trim() === value && value.length > 0
export const versioned = value => Number.isSafeInteger(value) && value > 0

export function principal(identity) {
  if (identity?.kind === "anonymous") throw new SyncError("guest")
  check(identity?.kind === "account" && identity.restricted === false, "denied")
  const { zone_host, user_id, did } = identity
  check([zone_host, user_id, did].every(text) && !user_id.includes("/"), "identity")
  return [zone_host, user_id, did]
}

export function webSession(sdk, fetcher = globalThis.fetch) {
  return async ({ appId, bucketName, signal }) => {
    const response = await fetcher("/sso_refresh", {
      method: "POST", credentials: "include", cache: "no-store", redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(6000)]),
    })
    check(response.status !== 401, "guest")
    check(response.status !== 403, "denied")
    check(response.ok, "offline")
    const { identity, session_token } = await response.json()
    const [, user] = principal(identity)
    check(text(session_token), "identity")
    const id = sdk.bucket.userBucketId(appId, user, bucketName)
    const options = {
      sessionTokenProvider: () => session_token,
      fetcher: (url, init = {}) => fetcher(url, {
        ...init, credentials: "omit", cache: "no-store", redirect: "error",
        signal: AbortSignal.any([signal, init.signal ?? AbortSignal.timeout(9000)]),
      }),
    }
    return {
      identity, bucketId: id,
      client: new sdk.bucket.BucketClient(null, { ...options, dataPlaneBase: "" }),
      openEvents: sdk.KEventClient && (cancel => {
        const events = new sdk.KEventClient({ ...options, mode: "browser", streamUrl: "/kapi/kevent" })
        return events.createEventReader("/bucket/" + id, { signal: cancel, keepaliveMs: 15000 })
      }),
    }
  }
}

async function bodyOf(response, limit) {
  if (Number(response.headers.get("content-length")) > limit) {
    await response.body?.cancel()
    throw new SyncError("size")
  }
  check(response.body, "invalid")
  const reader = response.body.getReader()
  const decoder = new TextDecoder("utf-8", { fatal: true })
  let raw = "", size = 0
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      size += value.byteLength
      check(size <= limit, "size")
      raw += decoder.decode(value, { stream: true })
    }
    return JSON.parse(raw + decoder.decode())
  } catch (error) {
    await reader.cancel().catch(() => {})
    throw new SyncError(failure(error, "invalid"))
  }
}

export async function readObject(session, key, { limit, known, observeOnly }, stats) {
  const { client, bucketId } = session
  stats.reads++
  let response
  try {
    response = await client.fetchObject(bucketId, key, known || observeOnly ? { range: "bytes=0-0" } : {})
  } catch (error) {
    if (error?.code === "no_such_key" && (error.status == null || error.status === 404)) return null
    throw error
  }
  const raw = response?.headers?.get("x-bucky-version")
  const version = Number(raw)
  const valid = versioned(version) && String(version) === raw
  const partial = response?.status === 206 && (known || observeOnly)
  if (!valid || !(response?.status === 200 || partial)) {
    await response?.body?.cancel()
    throw new SyncError("invalid")
  }
  if (observeOnly || partial) {
    await response.body?.cancel()
    if (observeOnly) return { version }
    check(version >= known, "rollback")
    if (version === known) return { version, unchanged: true }
    return readObject(session, key, { limit }, stats)
  }
  return { version, doc: await bodyOf(response, limit) }
}

export async function writeJSON(session, key, body, version, floor, stats) {
  const { client, bucketId } = session
  stats.attempts++
  let receipt
  try {
    receipt = await client.putBytes(bucketId, key, body, {
      contentType: "application/json",
      ...(version === null ? { if_none_match: "*" } : { if_version: version }),
    })
  } catch (error) {
    if (error?.status === 412 || (error?.code === "precondition_failed" && error.status == null)) {
      stats.conflicts++
      return null
    }
    throw new SyncError(failure(error, "unconfirmed"))
  }
  check(receipt?.bucket_id === bucketId && receipt.key === key && text(receipt.obj_id) &&
    versioned(receipt.version) && receipt.version > (floor ?? 0), "unconfirmed")
  stats.writes++
  return receipt.version
}

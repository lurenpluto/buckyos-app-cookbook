export class SyncError extends Error {}

export function check(condition, code) {
  if (!condition) throw new SyncError(code)
}

export function failure(error, fallback = "offline") {
  if (error instanceof SyncError) return error.message
  if ([401, 403].includes(error?.status ?? error?.data?.status) ||
      error?.code === "permission_denied") return "denied"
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
    const rpc = sdk.buckyos?.kRPCClient
      ? new sdk.buckyos.kRPCClient("/kapi/nfs-server", session_token, null, { fetcher: options.fetcher }) : null
    const client = new sdk.bucket.BucketClient(rpc, { ...options, dataPlaneBase: "" })
    return {
      identity, bucketId: id, client,
      headObject: typeof client.objectUrl === "function" ? (bucketId, key) => options.fetcher(
        client.objectUrl(bucketId, key), { method: "HEAD", headers: { Authorization: "Bearer " + session_token } },
      ) : undefined,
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

function headerVersion(response) {
  const raw = response?.headers?.get("x-bucky-version")
  const version = Number(raw)
  check(versioned(version) && String(version) === raw, "invalid")
  return version
}

async function metadata(session, key, probe, stats) {
  const { bucketId, client, headObject } = session
  if (probe === "rpc") {
    check(typeof client.head === "function", "unsupported")
    stats.reads++
    stats.rpcHeads++
    const info = await client.head(bucketId, key)
    const binding = info?.binding
    check(binding?.bucket_id === bucketId && binding.key === key && binding.is_current === true &&
      !binding.is_delete_marker && versioned(binding.version), "invalid")
    return binding.version
  }
  if (probe === "range" || probe === false || !headObject) {
    check(probe !== "head", "unsupported")
    return null
  }
  stats.reads++
  stats.httpHeads++
  const response = await headObject(bucketId, key)
  await response?.body?.cancel()
  const status = response?.status
  check(status !== 401 && status !== 403, "denied")
  if (status === 404 || ([405, 501].includes(status) && probe !== "head")) {
    stats.fallbacks++
    return null
  }
  check(status !== 405 && status !== 501, "unsupported")
  check(status === 200, status >= 500 ? "offline" : "invalid")
  return headerVersion(response)
}

export async function readObject(session, key, { limit, known, observeOnly, probe, minimum, onVersion }, stats) {
  const { client, bucketId } = session
  let floor = known ?? minimum
  function observe(version) {
    check(version >= (floor ?? 0), "rollback")
    floor = version
    onVersion?.(version)
  }
  try {
    const probing = observeOnly || !!known
    const hint = probing ? await metadata(session, key, probe, stats) : null
    if (hint !== null) {
      if (observeOnly) return { version: hint }
      observe(hint)
      if (hint === known) return { version: hint, unchanged: true }
    }
    const range = probing && hint === null
    stats.reads++
    if (range) stats.ranges++
    const response = await client.fetchObject(bucketId, key, range ? { range: "bytes=0-0" } : {})
    if (observeOnly || response?.status !== 200) {
      await response?.body?.cancel()
      check(range && [200, 206].includes(response?.status), "invalid")
      const version = headerVersion(response)
      if (observeOnly) return { version }
      observe(version)
      if (version === known) return { version, unchanged: true }
      return readObject(session, key, { limit, minimum: version, onVersion }, stats)
    }
    let version
    try {
      version = headerVersion(response)
      observe(version)
    } catch (error) {
      await response.body?.cancel()
      throw error
    }
    return { version, doc: await bodyOf(response, limit) }
  } catch (error) {
    const status = error?.status ?? error?.data?.status
    if (error?.code === "no_such_key" && (status == null || status === 404)) return null
    throw error
  }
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

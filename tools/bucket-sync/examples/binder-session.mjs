import { request } from "node:https"
import { Readable } from "node:stream"
import { isDeepStrictEqual } from "node:util"
import { binderTransport } from "../../test-grant/examples/binder-bucket.mjs"
import { runId } from "../../test-grant/examples/binder-journal.mjs"
import { requireValid } from "../../test-grant/grant.mjs"

const base = "http://127.0.0.1:3180"

function eventStream(sdk, host, bucketId, token, signal) {
  const topic = "/bucket/" + bucketId
  const events = new sdk.KEventClient({
    mode: "browser", streamUrl: "/kapi/kevent", sessionTokenProvider: () => token,
    fetcher: (path, options) => new Promise((done, fail) => {
      requireValid(path === "/kapi/kevent/stream" && isDeepStrictEqual(JSON.parse(options.body).patterns, [topic]))
      const req = request({
        hostname: "127.0.0.1", servername: host, agent: false, method: "POST", path,
        headers: { ...options.headers, Host: host },
        signal: AbortSignal.any([signal, options.signal, AbortSignal.timeout(55000)]),
      }, res => done(new Response(Readable.toWeb(res), { status: res.statusCode })))
      req.on("error", fail)
      req.end(options.body)
    }),
  })
  return events.createEventReader(topic, { keepaliveMs: 2000, signal })
}

export function binderSessions({ sdk, site, task, bucketId, report }, send = fetch) {
  requireValid(bucketId === sdk.bucket.userBucketId(site.instance.split("@")[0], site.owner, "documents"))
  const scoped = binderTransport(sdk, site, task, send)

  function check(current) {
    requireValid(isDeepStrictEqual(current, site))
  }

  const writer = (_, pinned) => {
    check(pinned)
    return (current, token, path, body, signal, source) => {
      check(current)
      return scoped(site, token, path, body, signal, source)
    }
  }
  const reader = (_, pinned) => {
    check(pinned)
    return (current, token, path, body, signal, source) => {
      check(current)
      requireValid(body === undefined && runId.test(report.run))
      if (/^\/(binding|content)\//.test(path)) return scoped(site, token, path, undefined, signal)
      const key = "cookbook-tests/" + report.run + "/heads/library"
      requireValid(source === key)
      if (path === "/listen") return eventStream(sdk, site.host, bucketId, token, signal)
      requireValid(["/head", "/range", "/rpc"].includes(path))
      const started = performance.now()
      const fetcher = async (url, init) => {
        if (path === "/rpc") {
          const { method, params } = JSON.parse(init.body)
          requireValid(url === base + "/kapi/nfs-server" && init.method === "POST" && method === "bucket.head" &&
            isDeepStrictEqual(params, { bucket_id: bucketId, key }))
        } else {
          requireValid(url === base + "/bucket/v1/" + bucketId + "/" + key &&
            (path === "/head" ? init.method === "HEAD" :
              (init.method ?? "GET") === "GET" && new Headers(init.headers).get("range") === "bytes=0-0"))
        }
        const response = await send(url, {
          ...init, credentials: "omit", cache: "no-store", redirect: "error",
          signal: AbortSignal.any([signal, AbortSignal.timeout(7500)]),
        })
        report.http.push({ method: path.slice(1), status: response.status, ms: Math.round(performance.now() - started) })
        return response
      }
      const rpc = new sdk.buckyos.kRPCClient(base + "/kapi/nfs-server", token, null, { fetcher })
      const client = new sdk.bucket.BucketClient(rpc, {
        dataPlaneBase: base, fetcher, sessionTokenProvider: () => token,
      })
      if (path === "/rpc") return client.head(bucketId, key)
      if (path === "/range") return client.fetchObject(bucketId, key, { range: "bytes=0-0" })
      return fetcher(client.objectUrl(bucketId, key), {
        method: "HEAD", headers: { Authorization: "Bearer " + token },
      })
    }
  }
  return { writer, reader }
}

export function readAs(session) {
  return (method, value, signal) => {
    const document = method === "document"
    requireValid(document ? /^\/(binding|content)\//.test(value) : ["head", "range", "rpc", "listen"].includes(method))
    return session.request(document ? value : "/" + method, {
      signal, source: document ? undefined : value, guard: () => signal.throwIfAborted(),
    })
  }
}

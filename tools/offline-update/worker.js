const scope = self.registration.scope
const prefix = OFFLINE.format + "/" + OFFLINE.app + "/" + encodeURIComponent(scope) + "/"
const cacheName = prefix + OFFLINE.build
const urls = new Map(Object.entries(OFFLINE.files).map(([path, integrity]) => [new URL(path, scope).href, integrity]))

function install(cache, paths) {
  return cache.addAll(paths.map(url => new Request(url, {
    credentials: "omit", redirect: "error", cache: "no-store", integrity: urls.get(url)
  })))
}

self.addEventListener("install", event => {
  event.waitUntil(caches.open(cacheName).then(cache => install(cache, [...urls.keys()])))
})

self.addEventListener("activate", event => {
  event.waitUntil((async () => {
    for (const name of await caches.keys()) {
      if (name.startsWith(prefix) && name !== cacheName && /^[a-f0-9]{64}$/.test(name.slice(prefix.length))) {
        await caches.delete(name)
      }
    }
    await self.clients.claim()
  })())
})

async function activate(source, { build, expires }) {
  if (build !== OFFLINE.build || !self.registration.waiting || !Number.isFinite(expires)) return "changed"
  const cache = await caches.open(cacheName)
  const stored = new Set((await cache.keys()).map(request => request.url))
  const missing = [...urls.keys()].filter(url => !stored.has(url))
  if (missing.length) {
    try { await install(cache, missing) }
    catch { return "incomplete" }
  }
  const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true })
  const peers = windows.filter(client => client.url.startsWith(scope))
  if (peers.length !== 1 || peers[0].id !== source.id) return "busy"
  if (Date.now() >= expires || !self.registration.waiting || self.registration.installing) return "changed"
  await self.skipWaiting()
  return "activating"
}

self.addEventListener("message", event => {
  const { data, source } = event
  const port = event.ports[0]
  if (!port || source?.type !== "window" || !source.url.startsWith(scope) || data?.app !== OFFLINE.app) return
  if (data.type === "offline:info") {
    port.postMessage({ version: OFFLINE.version, build: OFFLINE.build })
  } else if (data.type === "offline:activate") {
    event.waitUntil(activate(source, data).then(value => port.postMessage(value), () => port.postMessage("failed")))
  }
})

self.addEventListener("fetch", event => {
  const request = event.request
  if (request.method !== "GET" || request.headers.has("range") || request.headers.has("authorization")) return
  const url = request.mode === "navigate" && request.url === scope ? scope + "index.html" : request.url
  if (!urls.has(url)) return
  event.respondWith(caches.open(cacheName).then(cache => cache.match(url))
    .catch(() => undefined).then(hit => hit ?? fetch(request)))
})

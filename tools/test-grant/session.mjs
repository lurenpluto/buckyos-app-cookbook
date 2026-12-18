import { request } from "node:https"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { validateConfig } from "../pikg-delivery/package.mjs"
import { password, readJson, zoneCheck } from "../pikg-delivery/runtime.mjs"
import { requireValid } from "./grant.mjs"

const root = process.env.BUCKYOS_ROOT || "/opt/buckyos"
const tool = process.env.BUCKYOS_TOOL_ROOT || join(root, "libexec/buckyos-tool")
const gateway = () => readJson(join(root, "etc/node_gateway_info.json"))

export function target(config, info) {
  const { owner, appDid, zone, marker, task, ...other } = config
  requireValid(!Object.keys(other).length && task && typeof task === "object" && !Array.isArray(task))
  validateConfig({ owner, appDid, zone })
  zoneCheck(info, config)
  requireValid(marker === undefined || typeof marker === "string" && /^X-[A-Za-z0-9-]{1,50}$/.test(marker))
  const app = appDid.slice(8) + ".bns.did"
  const instance = app + "@" + owner
  const hits = Object.entries(info.app_info).filter(([, a]) => a.app_instance_id === instance && !a.service_id)
  requireValid(hits.length === 1)
  const [[label, entry]] = hits
  const d = entry.deployment
  requireValid(/^[a-z0-9-]{1,63}$/.test(label) && entry.app_id === app && entry.app_owner_user_id === owner &&
    d?.app_instance_id === instance && /^appdoc:[a-f0-9]{64}$/.test(d.app_doc_object_id) &&
    /^(sha256:)?[a-f0-9]{64}$/.test(d.pikg_digest) && Number.isSafeInteger(d.spec_generation))
  return Object.freeze({
    host: label + "." + zone, owner, instance, marker,
    generation: d.spec_generation, digest: d.pikg_digest, appDoc: d.app_doc_object_id,
  })
}

export function pathAllowed(path) {
  return typeof path === "string" && path.length <= 512 &&
    /^\/[a-zA-Z0-9_-][a-zA-Z0-9_./-]*(\?[a-zA-Z0-9_=&-]+)?$/.test(path) &&
    !path.includes("..") && !path.includes("//") && !path.includes("/./")
}

export function localRequest(site, token, path, body, signal) {
  return new Promise((done, fail) => {
    const headers = { Host: site.host, Authorization: "Bearer " + token, Accept: "application/json" }
    if (site.marker) headers[site.marker] = "1"
    if (body) headers["Content-Type"] = "application/json"
    const req = request({
      hostname: "127.0.0.1", servername: site.host, agent: false, path, headers,
      method: body ? "POST" : "GET", signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
    }, res => {
      let size = 0
      const parts = []
      res.on("error", fail)
      res.on("data", chunk => {
        size += chunk.length
        if (size > 2 ** 20) res.destroy(Error("Response too large"))
        else parts.push(chunk)
      })
      res.on("end", () => {
        try {
          requireValid([200, 201].includes(res.statusCode))
          done(JSON.parse(Buffer.concat(parts).toString("utf8")))
        } catch {
          fail(Error("Invalid app response"))
        }
      })
    })
    req.on("error", fail)
    req.end(body)
  })
}

export function verifyHub(sdk, fetcher = fetch) {
  const rpc = new sdk.buckyos.kRPCClient("http://127.0.0.1:3180/kapi/verify-hub", null, null, {
    fetcher: (url, init) => fetcher(url, { ...init, redirect: "error", signal: AbortSignal.timeout(20_000) }),
  })
  const client = new sdk.VerifyHubClient(rpc)
  return {
    login(owner, secret, target) {
      const nonce = Date.now()
      client.setSeq(nonce)
      return client.loginByPassword({
        username: owner, password: sdk.buckyos.hashPassword(owner, secret, nonce), login_nonce: nonce, target,
      })
    },
    verify: (session_token, expected_target) => client.verifyToken({ session_token, expected_target }),
    claims: sdk.parseSessionTokenClaims,
    rotate: refresh_token => client.refreshToken({ refresh_token }),
    logout: refresh_token => rpc.call("logout", { refresh_token }),
  }
}

export function appSession(site, hub, inspect, send = localRequest, now = Date.now) {
  const auth = { kind: "app", app_instance_id: site.instance }
  let refreshToken, token, until, pending, closed = false
  async function accept(pair, first) {
    requireValid(typeof pair?.refresh_token === "string" && pair.refresh_token.length)
    refreshToken = pair.refresh_token
    token = undefined
    requireValid(!first || pair.user_info?.user_id === site.owner)
    const next = pair.session_token
    requireValid(typeof next === "string" && next && await hub.verify(next, auth) === true)
    const c = hub.claims(next)
    requireValid(c?.principal_kind === "user" && c.sub === site.owner && !c.sudo && !c.external &&
      !c.restricted && !c.resource_share && Number.isSafeInteger(c.exp) && c.exp * 1000 > now() + 60_000)
    until = c.exp * 1000
    token = next
  }
  async function pin() {
    requireValid(!closed)
    const current = await inspect()
    requireValid(Object.keys(site).every(k => current[k] === site[k]))
  }
  async function refresh(signal) {
    if (pending) return pending
    requireValid(!closed && refreshToken && token)
    pending = (async () => {
      await pin()
      requireValid(!closed)
      signal.throwIfAborted()
      await accept(await hub.rotate(refreshToken), false)
    })().finally(() => { pending = undefined })
    return pending
  }
  return {
    async login(secret) {
      requireValid(!closed && !refreshToken)
      await accept(await hub.login(site.owner, secret, auth), true)
    },
    refresh,
    async request(path, { body, signal, guard, cleanup = false, source }) {
      requireValid(pathAllowed(path))
      const payload = body === undefined ? undefined : JSON.stringify(body)
      requireValid(body === undefined || payload && Buffer.byteLength(payload) <= 2 ** 20)
      guard()
      if (pending) await pending
      if (!cleanup && until <= now() + 60_000) await refresh(signal)
      await pin()
      guard()
      signal.throwIfAborted()
      requireValid(!closed && token && until > now())
      return send(site, token, path, payload, signal, source)
    },
    async close() {
      closed = true
      await pending?.catch(() => {})
      token = undefined
      const last = refreshToken
      refreshToken = undefined
      return last ? await hub.logout(last) === true : null
    },
  }
}

export const loadSdk = () => import(pathToFileURL(resolve(tool, "dist/node.mjs")).href)

export async function openSession(config, signal, prompt = password, transport) {
  const inspect = async () => target(config, await gateway())
  const site = await inspect()
  const sdk = await loadSdk()
  const send = transport === undefined ? localRequest : transport(sdk, site, config.task)
  requireValid(typeof send === "function")
  const session = appSession(site, verifyHub(sdk), inspect, send)
  return { session, login: async () => {
    const secret = await prompt(site.owner, signal)
    signal.throwIfAborted()
    await session.login(secret)
  } }
}

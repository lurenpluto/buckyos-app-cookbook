import { requireValid } from "./grant.mjs"
import { pathAllowed } from "./session.mjs"

function assertion({ path, field, equals, ...rest }) {
  requireValid(!Object.keys(rest).length && pathAllowed(path) && typeof field === "string" &&
    /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(field) && ["number", "boolean", "string"].includes(typeof equals))
  return async ({ get }) => {
    const data = await get(path)
    requireValid(data && Object.hasOwn(data, field) && data[field] === equals)
  }
}

export function readTask({ check, steps = [], ...other }) {
  requireValid(!Object.keys(other).length && Array.isArray(steps) && steps.length <= 32)
  const tests = steps.map(assertion)
  return {
    name: "read-json",
    check: assertion(check),
    run: tests.length ? async ctx => {
      for (const test of tests) await test(ctx)
    } : undefined,
  }
}

export function demo() {
  const labels = new Map()
  let open = false
  const session = {
    async login() { open = true },
    async refresh() { requireValid(open) },
    async request(path, { body, signal }) {
      signal.throwIfAborted()
      requireValid(open)
      if (path === "/api/fixture" && !body) return { version: 1 }
      if (path === "/api/labels" && !body) return { count: labels.size }
      requireValid(path === "/api/labels" && body)
      labels.set(body.document, body.label)
      return { saved: true }
    },
    async close() { open = false; labels.clear(); return true },
  }
  const job = {
    name: "offline-documents", writes: 2, modelRequests: 2,
    check: assertion({ path: "/api/fixture", field: "version", equals: 1 }),
    async run({ get, post }) {
      for (const [document, label] of [[1, "notes"], [2, "ideas"]]) {
        const result = await post("/api/labels", { document, label }, 1)
        requireValid(result.saved === true)
      }
      requireValid((await get("/api/labels")).count === 2)
    },
  }
  return { session, login: session.login, job }
}

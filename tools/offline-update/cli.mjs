import { readFile } from "node:fs/promises"
import { buildOffline } from "./build.mjs"

const [action, dist, config, ...extra] = process.argv.slice(2)
try {
  if (!["build", "check"].includes(action) || !dist || !config || extra.length) {
    throw new Error("node tools/offline-update/cli.mjs build|check <静态目录> <配置.json>")
  }
  const result = await buildOffline(dist, JSON.parse(await readFile(config, "utf8")), { check: action === "check" })
  console.log(JSON.stringify({ action, ...result }))
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}

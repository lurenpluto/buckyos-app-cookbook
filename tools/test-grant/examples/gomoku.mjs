import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { cli } from "../cli.mjs"
import { requireValid } from "../grant.mjs"

export function gomoku({ version, group, turns, autoTactics, ...other }, runPair) {
  requireValid(!Object.keys(other).length && typeof version === "string" && /^\d+\.\d+\.\d+$/.test(version) &&
    Number.isInteger(turns) && turns > 0 && turns <= 112 && typeof autoTactics === "boolean")
  requireValid((group === undefined && !runPair) ||
    (typeof group === "string" && /^([a-f0-9]{8}|[a-f0-9]{64})$/.test(group)))
  let selected
  return {
    name: "gomoku-pair", writes: 2 + 2 * turns, cleanups: 2, modelRequests: turns * 3,
    async prepare(ctx) { await this.check(ctx) },
    async check({ get }) {
      requireValid((await get("/api/config")).version === version)
      const { groups } = await get("/api/rooms/groups")
      requireValid(Array.isArray(groups))
      if (!group) return
      const ids = groups.map(g => g.id).filter(id => typeof id === "string" &&
        /^[a-f0-9]{64}$/.test(id) && id.startsWith(group))
      requireValid(ids.length === 1 && (!selected || selected === ids[0]))
      selected = ids[0]
    },
    run: runPair && (async ({ get, post, cleanup, signal }) => {
      const rooms = new Map()
      const api = async (path, body, abort) => {
        const url = "/api/" + path
        if (path === "rooms") {
          const opponent = ["ai", "xllm"][rooms.size]
          requireValid(opponent && body?.opponent === opponent)
          const result = await post(url, { opponent }, 0)
          const id = result.state?.id
          requireValid(result.source === "create" && /^[a-f0-9-]{36}$/.test(id) && !rooms.has(id))
          rooms.set(id, { cost: opponent === "ai" ? 1 : 2, moves: 0, done: false })
          return result
        }
        const match = /^rooms\/([a-f0-9-]{36})(\/play|\/analysis|\?after=\d+)$/.exec(path)
        const room = match && rooms.get(match[1])
        requireValid(room && !room.done)
        if (match[2] !== "/play") {
          requireValid(!body)
          return get(url, abort)
        }
        requireValid(Number.isSafeInteger(body?.revision))
        if (body.type === "end") {
          room.done = true
          const result = await cleanup(url, { type: "end", revision: body.revision })
          requireValid(result.state?.id === match[1] && result.state.winner === "ended")
          return result
        }
        requireValid(body.type === "move" && body.aiGroup === selected &&
          body.autoTactics === autoTactics && room.moves++ < turns)
        return post(url, body, room.cost)
      }
      await runPair(api, { version, turns, autoTactics, group: selected }, signal)
      requireValid(rooms.size === 2)
    }),
  }
}

async function fromProject(task, plan, appDid) {
  requireValid(typeof appDid === "string" && appDid.startsWith("did:bns:gomoku."))
  const play = plan.batches ? await import(pathToFileURL(resolve("scripts/play-ood.mjs")).href) : null
  const job = gomoku(task, play?.runPair)
  console.error("五子棋", task.version, "策略组", task.group?.slice(0, 8) ?? "仅查列表",
    "每盘轮数", task.turns, "战术接管", task.autoTactics)
  if (plan.batches) console.error("每批新建两局并消耗 AI 额度。测试记录保存在五子棋的 .local 目录。")
  return job
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) await cli(fromProject)

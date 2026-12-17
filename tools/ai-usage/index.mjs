import { isDeepStrictEqual } from "node:util"
import { gomokuDecisions } from "./gomoku.mjs"

function count(n) {
  if (!Number.isSafeInteger(n) || n < 0) throw new Error("次数与 Token 数必须为非负安全整数")
  return n
}

function milliseconds(value) {
  if (value == null) return null
  if (!Number.isFinite(value) || value < 0 || value > Number.MAX_SAFE_INTEGER) {
    throw new Error("耗时必须为非负毫秒数")
  }
  return value
}

function call(row) {
  if (!row || typeof row !== "object" || Array.isArray(row)) throw new Error("无效的请求记录")
  const { model, callMs, inputTokens, outputTokens, reasoningTokens, totalTokens } = row
  if (model != null && (typeof model !== "string" || !model.trim() ||
      model.length > 200 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(model))) {
    throw new Error("无效的模型标识")
  }
  const tokens = n => n == null ? null : count(n)
  return {
    model: model ?? null, callMs: milliseconds(callMs),
    inputTokens: tokens(inputTokens), outputTokens: tokens(outputTokens),
    reasoningTokens: tokens(reasoningTokens), totalTokens: tokens(totalTokens),
  }
}

function decision(row) {
  if (!row || typeof row.id !== "string" || !row.id.trim() ||
      !["model", "local", "fallback"].includes(row.source) ||
      !Array.isArray(row.calls) || (row.late !== undefined && typeof row.late !== "boolean")) {
    throw new Error("决策需要有效的 id、source、calls 和可选的 late 标记")
  }
  const { id, source, calls, late = false, tools = 0 } = row
  if ((source === "model" && !calls.length) || (source === "local" && calls.length) ||
      (late && (source !== "fallback" || !calls.length))) {
    throw new Error("决策来源、迟到标记与请求数不一致")
  }
  return {
    id, source, late, decisionMs: milliseconds(row.decisionMs),
    tools: count(tools), calls: calls.map(call),
  }
}

function times(values) {
  const ms = values.filter(Number.isFinite).sort((a, b) => a - b)
  const n = ms.length
  const median = n ? (ms[Math.floor((n - 1) / 2)] + ms[Math.floor(n / 2)]) / 2 : null
  return { samples: n, median, p95: n ? ms[Math.ceil(n * 0.95) - 1] : null }
}

function totals(calls, key) {
  let reported = 0, known = 0
  for (const item of calls) {
    if (item[key] == null) continue
    reported++
    known = count(known + item[key])
  }
  return { reported, known: reported || !calls.length ? known : null }
}

function usage(calls) {
  const { reported, known } = totals(calls, "totalTokens")
  return {
    calls: calls.length, reported, knownTokens: known,
    totalTokens: reported === calls.length ? known : null,
    callMs: times(calls.map(item => item.callMs)),
  }
}

export function analyze(log) {
  if (!log || typeof log !== "object") throw new Error("需要 JSON 对象")
  const generic = log.format === "ai-usage/v1"
  if (log.format !== undefined && !generic) throw new Error("未知的用量记录格式")
  const rows = generic ? log.decisions : gomokuDecisions(log)
  if (!Array.isArray(rows) || !rows.length) throw new Error("没有可统计的 AI 决策")
  const unique = new Map()
  for (const row of rows) {
    const d = decision(row)
    const previous = unique.get(d.id)
    if (previous && !isDeepStrictEqual(d, previous)) {
      if (generic || d.late === previous.late || d.source !== previous.source) {
        throw new Error("同一决策出现冲突记录")
      }
      if (previous.late) continue
    }
    unique.set(d.id, d)
  }
  const decisions = [...unique.values()]
  const calls = decisions.flatMap(d => d.calls)
  const models = Map.groupBy(calls, c => c.model)
  return {
    format: generic ? log.format : "gomoku-v" + log.schemaVersion,
    decisions: decisions.length,
    duplicates: rows.length - decisions.length,
    adopted: decisions.filter(d => d.source === "model").length,
    local: decisions.filter(d => d.source === "local").length,
    fallbacks: decisions.filter(d => d.source === "fallback").length,
    late: decisions.filter(d => d.late).length,
    tools: decisions.reduce((n, d) => count(n + d.tools), 0),
    decisionMs: times(decisions.filter(d => d.calls.length).map(d => d.decisionMs)),
    ...usage(calls),
    inputTokens: totals(calls, "inputTokens"),
    outputTokens: totals(calls, "outputTokens"),
    reasoningTokens: totals(calls, "reasoningTokens"),
    models: Array.from(models, ([model, group]) => ({ model, ...usage(group) })),
  }
}

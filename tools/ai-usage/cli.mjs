import { readFileSync } from "node:fs"
import { analyze } from "./index.mjs"

const help = [
  "node tools/ai-usage/cli.mjs [--json] FILE [FILE ...]",
  "每份文件独立统计。用 - 从标准输入读取一份 JSON。",
  "支持 ai-usage/v1 和五子棋 v2/v3。只在本地读取，不连接 OOD。",
].join("\n")

function read(input) {
  let raw
  try {
    raw = readFileSync(input === "-" ? 0 : input, "utf8")
  } catch {
    throw new Error("无法读取本地输入")
  }
  try {
    return JSON.parse(raw.replace(/^\uFEFF/, ""))
  } catch {
    throw new Error("JSON 解析失败")
  }
}

function latency(stats) {
  const round = n => +n.toFixed(2)
  return stats.samples
    ? [round(stats.median), round(stats.p95)].join(" / ") + " ms（n=" + stats.samples + "）"
    : "无样本"
}

function tokens(report) {
  if (!report.calls) return "无模型请求"
  const total = report.totalTokens ?? "未知"
  const partial = report.totalTokens == null && report.knownTokens != null
    ? " · 已知小计 " + report.knownTokens : ""
  return "Token 合计 " + total + " · 上报 " + report.reported + "/" + report.calls + partial
}

function render(r, index) {
  return [
    `输入 ${index + 1} · ${r.format} · ${r.decisions} 次决策 · 去重 ${r.duplicates} 条`,
    `采纳模型 ${r.adopted} · 本地 ${r.local} · 兜底 ${r.fallbacks} · 迟到 ${r.late}`,
    `模型请求 ${r.calls} · 工具调用 ${r.tools} · ${tokens(r)}`,
    "决策耗时中位数 / P95  " + latency(r.decisionMs),
    "请求耗时中位数 / P95  " + latency(r.callMs),
    ...r.models.map(m => `  ${m.model ?? "模型未知"} · ${m.calls} 次 · ${tokens(m)}`),
  ].join("\n")
}

function main(args) {
  if (args.length === 1 && ["--help", "-h"].includes(args[0])) return console.log(help)
  const json = args.includes("--json")
  const inputs = args.filter(arg => arg !== "--json")
  if (!inputs.length || inputs.some(arg => arg.startsWith("-") && arg !== "-") ||
      inputs.filter(arg => arg === "-").length > 1) {
    console.error(help)
    process.exitCode = 2
    return
  }
  const reports = []
  for (const input of inputs) {
    try {
      reports.push(analyze(read(input)))
    } catch (error) {
      console.error("输入", reports.length + 1, error.message)
      process.exitCode = 1
      return
    }
  }
  console.log(json ? JSON.stringify(reports, null, 2) : reports.map(render).join("\n\n"))
}

main(process.argv.slice(2))

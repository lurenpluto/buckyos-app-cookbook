const sources = new Map([
  ["aicc", "model"], ["tactic", "local"], ["local", "local"], ["fallback", "fallback"],
])

export function gomokuDecisions(log) {
  if (![2, 3].includes(log.schemaVersion) || !Array.isArray(log.events)) {
    throw new Error("需要 ai-usage/v1 或五子棋 v2/v3 JSON 记录")
  }
  const decisions = []
  for (const event of log.events) {
    const trace = event?.trace
    if (event?.kind !== "update" || trace?.transport !== "ai" ||
        trace.side !== "white" || trace.action !== "move" || !trace.ai) continue
    if (!Number.isSafeInteger(event.revision) || event.revision < 0 || trace.revision !== event.revision) {
      throw new Error("五子棋 AI 记录与事件版本不符")
    }
    const ai = trace.ai
    const late = ai.late != null
    if (late && (typeof ai.late !== "object" || Array.isArray(ai.late))) {
      throw new Error("五子棋迟到记录无效")
    }
    const result = late ? { ...ai, ...ai.late } : ai
    const loop = result.loop
    if (loop != null && (!Array.isArray(loop.calls) || !Array.isArray(loop.tools))) {
      throw new Error("五子棋工具调用记录不完整")
    }
    decisions.push({
      id: String(event.revision),
      source: sources.get(ai.source),
      decisionMs: ai.callMs,
      late,
      tools: loop?.tools.length ?? 0,
      calls: loop ? loop.calls : result.callMs == null ? [] : [result],
    })
  }
  return decisions
}

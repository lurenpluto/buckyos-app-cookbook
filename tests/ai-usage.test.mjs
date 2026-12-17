import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { analyze } from "../tools/ai-usage/index.mjs"

const path = file => fileURLToPath(new URL("../tools/ai-usage/" + file, import.meta.url))
const example = name => path("examples/" + name + ".json")
const sample = name => JSON.parse(readFileSync(example(name), "utf8"))
const generic = (...decisions) => ({ format: "ai-usage/v1", decisions })
const row = (id, ...calls) => ({ id, source: "model", calls })
const cli = (args, input) => spawnSync(process.execPath, [path("cli.mjs"), ...args], { input, encoding: "utf8" })

test("五子棋 v2 按版本去重，本地处理不请求，迟到回复仍计用量", () => {
  const r = analyze(sample("gomoku-v2"))
  assert.deepEqual([r.decisions, r.duplicates, r.adopted, r.local, r.fallbacks, r.late], [3, 1, 1, 1, 1, 1])
  assert.deepEqual([r.calls, r.tools, r.reported, r.totalTokens], [2, 0, 2, 100])
  assert.deepEqual(r.decisionMs, { samples: 2, median: 155, p95: 200 })
  assert.deepEqual(r.callMs, { samples: 2, median: 205, p95: 300 })
})

test("五子棋 v3 只统计分步请求，不重复计入整手汇总、工具或推理", () => {
  const r = analyze(sample("gomoku-v3"))
  assert.deepEqual([r.decisions, r.calls, r.tools, r.totalTokens], [1, 2, 1, 50])
  assert.equal(r.inputTokens.known, 35)
  assert.equal(r.outputTokens.known, 15)
  assert.deepEqual(r.reasoningTokens, { reported: 1, known: 3 })
  assert.deepEqual(r.models[0].callMs, { samples: 2, median: 15, p95: 20 })
  assert.equal(r.decisionMs.median, 32)
})

test("忽略非 AI 事件，拒绝无可统计数据或版本错配的棋局", () => {
  const log = sample("gomoku-v2")
  const unrelated = { ...log.events[0], trace: { ...log.events[0].trace, side: "black" } }
  log.events = [unrelated, { kind: "fallback" }]
  assert.throws(() => analyze(log), /没有可统计/)
  const event = sample("gomoku-v2").events[0]
  log.events.push(event)
  assert.equal(analyze(log).calls, 1)
  event.trace.revision++
  assert.throws(() => analyze(log), /版本/)
})

test("迟到的 xLLM 完整记录替换部分记录，两种顺序都只统计一次", () => {
  const log = sample("gomoku-v3")
  const event = log.events[0]
  const late = event.trace.ai
  event.trace.ai = { source: "fallback", callMs: 15, loop: { calls: [late.loop.calls[0], {}], tools: [{}] } }
  const pending = analyze(log)
  assert.deepEqual([pending.calls, pending.knownTokens, pending.totalTokens], [2, 20, null])
  const complete = structuredClone(event)
  complete.trace.ai.late = late
  log.events.push(complete)
  const report = analyze(log)
  log.events.reverse()
  assert.deepEqual(report, analyze(log))
  assert.deepEqual([report.adopted, report.late, report.calls, report.totalTokens], [0, 1, 2, 50])
})

test("通用格式区分未上报、零用量和零请求", () => {
  const report = analyze(sample("documents"))
  assert.deepEqual([report.calls, report.reported, report.knownTokens, report.totalTokens], [3, 2, 50, null])
  assert.equal(report.models[0].totalTokens, 50)
  assert.equal(report.models[1].model, null)
  assert.equal(report.models[1].knownTokens, null)
  const zero = analyze(generic(row("a", { totalTokens: 0, callMs: 0 })))
  assert.deepEqual([zero.reported, zero.totalTokens, zero.callMs.median], [1, 0, 0])
  const local = analyze(generic({ id: "b", source: "local", calls: [] }))
  assert.deepEqual([local.totalTokens, local.calls, local.callMs.median], [0, 0, null])
})

test("相同决策只计一次，ID 冲突报错，按实际模型分组", () => {
  const a = row("a", { model: "m1", totalTokens: 1 }, { model: "m2", totalTokens: 3 })
  const r = analyze(generic(a, a, row("b", { model: "m1", totalTokens: 4 })))
  assert.deepEqual(r.models.map(m => [m.model, m.calls, m.totalTokens]), [["m1", 2, 5], ["m2", 1, 3]])
  assert.equal(r.duplicates, 1)
  assert.throws(() => analyze(generic(a, row("a", {}))), /冲突/)
})

test("按最近秩算 P95，缺失耗时不参与分位数", () => {
  const calls = Array.from({ length: 20 }, (_, i) => ({ callMs: 20 - i }))
  const r = analyze(generic(row("a", ...calls, {})))
  assert.deepEqual(r.callMs, { samples: 20, median: 10.5, p95: 19 })
})

test("错误格式、非法计数、溢出、控制字符和矛盾来源都拒绝", () => {
  for (const bad of [
    null, { format: "v0" }, { schemaVersion: 8, events: [] }, generic(),
    generic(row("x", { model: "bad\nmodel" })), generic(row("x", { totalTokens: -1 })),
    generic(row("x", { totalTokens: Number.MAX_SAFE_INTEGER }, { totalTokens: 1 })),
    generic(row("x", { callMs: "1" })), generic(row("x", { inputTokens: 1.2 })),
    generic({ id: "x", source: "local", calls: [{}] }),
    generic({ id: "x", source: "model", calls: [] }),
  ]) assert.throws(() => analyze(bad))
})

test("CLI 可比较两份文件，标签相同也不跨文件去重", () => {
  const r = cli(["--json", example("gomoku-v2"), example("gomoku-v3")])
  assert.equal(r.status, 0)
  assert.deepEqual(JSON.parse(r.stdout).map(s => s.totalTokens), [100, 50])
  const text = cli([example("documents")])
  assert.equal(text.status, 0)
  assert.match(text.stdout, /合计 未知.*2\/3.*小计 50/)
})

test("CLI 支持标准输入，成功和失败均不回显原文，出错不输出半份报告", () => {
  const body = JSON.stringify(generic(row("private-id", { prompt: "private-content" })))
  const ok = cli(["--json", "-"], body)
  assert.equal(ok.status, 0)
  assert.equal(JSON.parse(ok.stdout)[0].calls, 1)
  assert.doesNotMatch(ok.stdout, /private-/)
  const broken = cli(["--json", example("documents"), "-"], "invalid private-content")
  assert.equal(broken.status, 1)
  assert.equal(broken.stdout, "")
  assert.doesNotMatch(broken.stderr, /private-/)
  assert.equal(cli(["--invalid"]).status, 2)
})

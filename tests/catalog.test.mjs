import test from "node:test"
import assert from "node:assert/strict"
import { globSync, readFileSync, statSync } from "node:fs"
import { dirname, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("../", import.meta.url))
const read = path => readFileSync(resolve(root, path), "utf8")
const files = pattern => globSync(pattern, { cwd: root }).map(path => path.replaceAll("\\", "/"))
const headings = text => Array.from(text.matchAll(/^#{1,6} (.+)$/gm), match =>
  match[1].toLowerCase().replace(/[^\p{L}\p{N}_ -]/gu, "").replaceAll(" ", "-"))

test("文档的相对引用和章节可达，技能目录可独立复制", () => {
  const paths = files(["*.md", "apps/**/*.md", "recipes/**/*.md", "skills/**/*.md", "tools/**/*.md", "templates/**/*.md"])
  for (const path of paths) {
    const source = resolve(root, path)
    const boundary = path.startsWith("skills/") ? resolve(root, ...path.split("/").slice(0, 2)) : root
    const prose = read(path).replace(/```[^]*?```/g, "")
    for (const [, link] of prose.matchAll(/\]\(([^)\s]+)\)/g)) {
      if (/^(https?:|mailto:)/.test(link)) continue
      const [file, fragment] = decodeURIComponent(link).split("#")
      const target = file ? resolve(dirname(source), file) : source
      const label = path + " → " + link
      assert.ok(!relative(boundary, target).startsWith(".."), label)
      assert.ok(statSync(target, { throwIfNoEntry: false }), label)
      if (fragment) assert.ok(headings(read(target)).includes(fragment), label)
    }
  }
})

test("首页列出应用与技能，工具清单列出可用工具", () => {
  const home = read("README.md")
  const tools = read("tools/README.md")
  for (const file of files(["apps/*/README.md", "skills/*/SKILL.md"])) {
    assert.ok(home.includes("](" + file + ")"), file)
  }
  for (const file of files("tools/*/README.md")) {
    assert.ok(tools.includes("](" + file.slice(6) + ")"), file)
  }
})

test("工具用法中的通用 JSON 示例可以直接分析", async () => {
  const { analyze } = await import("../tools/ai-usage/index.mjs")
  const example = read("tools/ai-usage/README.md").match(/```json\n([^]*?)\n```/)
  const r = analyze(JSON.parse(example[1]))
  assert.deepEqual([r.decisions, r.calls, r.local, r.totalTokens], [2, 1, 1, 40])
})

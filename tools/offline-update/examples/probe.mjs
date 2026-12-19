import assert from "node:assert/strict"
import { once } from "node:events"
import { copyFile, cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { buildOffline } from "../build.mjs"

async function fixture(root, version) {
  const dir = join(root, version)
  const config = JSON.parse(await readFile(new URL("./offline.json", import.meta.url)))
  await cp(new URL("./web", import.meta.url), dir, { recursive: true })
  await copyFile(new URL("../client.mjs", import.meta.url), join(dir, "client.mjs"))
  const index = join(dir, "index.html")
  await writeFile(index, (await readFile(index, "utf8")).replace(config.version, version))
  const info = await buildOffline(dir, { ...config, version })
  const files = new Map()
  for (const name of [...config.files, "sw.js"]) files.set("/demo/" + name, await readFile(join(dir, name)))
  files.set("/demo/", files.get("/demo/index.html"))
  return { ...info, files }
}

export async function probeOfflineUpdates(browser) {
  const root = await mkdtemp(join(tmpdir(), "offline-demo-"))
  let server, context
  try {
    const [first, next, broken] = await Promise.all(["1.0.0", "1.0.1", "1.0.2"].map(version => fixture(root, version)))
    let release = first
    let damaged = false
    server = createServer((req, res) => {
      const path = req.url
      if (!release.files.has(path)) return res.writeHead(404).end()
      const type = path.endsWith("js") ? "application/javascript" : "text/html; charset=utf-8"
      res.writeHead(200, { "content-type": type, "cache-control": "no-store" })
      res.end(damaged && path.endsWith("/main.js") ? "<!doctype html>login" : release.files.get(path))
    })
    server.listen(0, "127.0.0.1")
    await once(server, "listening")
    const url = "http://127.0.0.1:" + server.address().port + "/demo/"
    context = await browser.newContext()
    context.setDefaultTimeout(10000)
    const page = await context.newPage()
    const status = hasText => page.locator("#status", { hasText }).waitFor()
    const ready = tab => tab.waitForFunction(() =>
      navigator.serviceWorker.controller?.state === "activated" && document.querySelector("#check")?.disabled === false)
    const offline = async () => {
      await context.setOffline(true)
      await page.reload()
      await ready(page)
      assert.equal(await page.inputValue("#draft"), "synthetic draft")
      await context.setOffline(false)
    }
    const switchTo = async target => {
      await page.click("#apply")
      await page.locator("h1", { hasText: target.version }).waitFor()
      await ready(page)
      assert.equal(await page.inputValue("#draft"), "synthetic draft")
      const names = await page.evaluate(() => caches.keys())
      assert.equal(names.length, 1)
      assert.ok(names[0].endsWith(target.build))
    }

    await page.goto(url)
    await ready(page)
    await page.fill("#draft", "synthetic draft")
    await offline()
    release = broken
    damaged = true
    await page.click("#check")
    await status("资源不完整")
    release = next
    damaged = false
    await page.click("#check")
    await status("可更新至 1.0.1")
    await page.evaluate(() => { window.stillEditing = true })
    release = first
    await page.click("#apply")
    await status("暂无待切换版本")
    assert.equal(await page.evaluate(() => window.stillEditing), true)
    assert.equal(await page.inputValue("#draft"), "synthetic draft")
    release = next
    await page.click("#check")
    await status("可更新至 1.0.1")
    await page.click("#later")
    await status("已推迟")
    await page.click("#check")
    await status("可更新至 1.0.1")
    await page.check("#conflict")
    await page.click("#apply")
    await status("草稿未保存")
    await page.uncheck("#conflict")
    const other = await context.newPage()
    await other.goto(url)
    await ready(other)
    assert.match(await other.textContent("h1"), /1\.0\.0/)
    await page.click("#apply")
    await status("请关闭其他")
    await other.close()
    await page.bringToFront()
    assert.ok(await page.evaluate(async build => {
      const name = (await caches.keys()).find(key => key.endsWith(build))
      return name && (await caches.open(name)).delete("./main.js")
    }, next.build))
    damaged = true
    await page.click("#apply")
    await status("资源不完整")
    damaged = false
    await switchTo(next)
    release = first
    await page.click("#check")
    await status("可更新至 1.0.0")
    await switchTo(first)
    await offline()
    return { browser: browser.version(), versions: [first.version, next.version, first.version], draft: "retained" }
  } finally {
    try { await context?.close() }
    finally {
      server?.close()
      await rm(root, { recursive: true, force: true })
    }
  }
}

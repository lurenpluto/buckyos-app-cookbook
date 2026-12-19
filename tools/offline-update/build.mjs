import { createHash, randomUUID } from "node:crypto"
import { lstat, readFile, realpath, rename, unlink, writeFile } from "node:fs/promises"
import { join } from "node:path"

const format = "cookbook/offline-v1"
const digest = (bytes, encoding = "hex") => createHash("sha256").update(bytes).digest(encoding)

function validate({ app, version, files, ...rest }) {
  if (Object.keys(rest).length || typeof app !== "string" || !/^[a-z][a-z0-9-]{0,62}$/.test(app)) {
    throw new Error("需要 app、version 和 files，app 使用小写字母开头的短名")
  }
  if (typeof version !== "string" || !/^[0-9][a-zA-Z0-9.+-]{0,63}$/.test(version)) {
    throw new Error("缺少有效的 version")
  }
  if (!Array.isArray(files) || !files.includes("index.html") || new Set(files).size !== files.length) {
    throw new Error("files 必须包含 index.html 且不能重复")
  }
  for (const path of files) {
    if (typeof path !== "string" || !path.split("/").every(part => /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(part)) ||
        path.toLowerCase() === "sw.js" || (path !== "index.html" && !/\.(m?js|css|svg|png|webp|jpe?g|ico|avif|woff2?|wasm|webmanifest)$/.test(path))) {
      throw new Error("files 只允许静态资源相对路径，不能包含 sw.js")
    }
  }
}

export async function buildOffline(dist, config, { check = false } = {}) {
  validate(config)
  const root = await realpath(dist)
  const { app, version } = config
  const files = {}
  for (const path of [...config.files].sort()) {
    const file = join(root, path)
    if (await realpath(file) !== file || !(await lstat(file)).isFile()) {
      throw new Error("资源必须是构建目录内的常规文件，不能使用符号链接")
    }
    files[path] = "sha256-" + digest(await readFile(file), "base64")
  }
  const worker = await readFile(new URL("./worker.js", import.meta.url), "utf8")
  const manifest = { format, app, version, files }
  const build = digest(JSON.stringify(manifest) + "\n" + worker)
  const source = "const OFFLINE = " + JSON.stringify({ ...manifest, build }) + "\n" + worker
  const target = join(root, "sw.js")
  const stat = await lstat(target).catch(error => {
    if (error.code !== "ENOENT") throw error
  })
  if (stat && !stat.isFile()) throw new Error("sw.js 必须是常规文件")
  const current = stat && await readFile(target, "utf8")
  if (source !== current) {
    if (check) throw new Error("sw.js 缺失或与当前资源、配置、模板不一致")
    const prefix = "const OFFLINE = " + JSON.stringify({ format, app }).slice(0, -1) + ","
    if (stat && !current.startsWith(prefix)) throw new Error("拒绝覆盖其他应用或已有的自定义 sw.js")
    const temp = target + "." + randomUUID()
    await writeFile(temp, source, { flag: "wx" })
    try {
      await rename(temp, target)
    } catch (error) {
      await unlink(temp)
      throw error
    }
  }
  return { app, version, files: config.files.length, build }
}

import { watchOfflineUpdates } from "./client.mjs"

const element = id => document.getElementById(id)
const draft = element("draft")
const key = "draft-demo:" + location.pathname.replace(/index\.html$/, "")
const messages = {
  busy: "请关闭其他草稿窗口，再重试。",
  save: "草稿未保存或有冲突，请先处理。",
  changed: "待更新版本已变化，请重新检查。",
  incomplete: "离线资源不完整，请联网重试。",
  offline: "离线中，请联网后重试。",
  unavailable: "未能确认更新，请稍后重试。"
}

try {
  draft.value = localStorage.getItem(key) ?? ""
  const save = () => localStorage.setItem(key, draft.value)
  draft.addEventListener("input", () => {
    try { save() }
    catch { element("status").textContent = "无法保存到本机，请备份草稿。" }
  })
  const updater = await watchOfflineUpdates({
    app: "draft-demo",
    prepare() {
      if (element("conflict").checked) return false
      save()
      return localStorage.getItem(key) === draft.value
    },
    onChange({ version, applying, deferred, error }) {
      draft.disabled = element("conflict").disabled = element("check").disabled = applying
      element("apply").hidden = element("later").hidden = !version || deferred || applying
      element("status").textContent = messages[error] ?? (applying ? "正在保存和切换版本…" :
        version ? (deferred ? "已推迟 " : "可更新至 ") + version : "暂无待切换版本")
    }
  })
  element("check").onclick = updater.check
  element("apply").onclick = updater.apply
  element("later").onclick = updater.defer
} catch {
  element("status").textContent = "本机存储或离线更新不可用，请检查浏览器设置。"
}

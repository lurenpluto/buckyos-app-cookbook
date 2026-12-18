import { setTimeout as delay } from "node:timers/promises"
import { DeliveryError, ensure, matches, unchanged } from "./package.mjs"

function grants(items = []) {
  ensure(Array.isArray(items) && items.every(p => typeof p?.scope_path === "string"), "无法识别权限清单")
  const scopes = items.map(p => p.scope_path)
  ensure(new Set(scopes).size === scopes.length, "权限清单有重复项")
  return scopes
}

function sameGrants(expected, actual) {
  const names = grants(actual)
  return expected.length === names.length && expected.every(p =>
    actual.some(q => p.scope_path === q.scope_path && (p.exp ?? null) === (q.exp ?? null)))
}

function freshPermissions(pkg, cfg) {
  const names = cfg.grant ?? []
  const selected = pkg.declared.filter(p => names.includes(p.scope_path))
  ensure(selected.length === names.length && pkg.declared.every(p => !p.required || names.includes(p.scope_path)),
    "首次安装 grant 含包外权限或缺少必需权限，请核对后重试")
  return selected
}

function sameDeployment(deployment, pkg) {
  return deployment?.app_doc_object_id === pkg.app.app_doc_object_id &&
    matches(deployment.pikg_digest, pkg.digest) &&
    (!deployment.app_instance_id || deployment.app_instance_id === pkg.instance)
}

async function current(run, pkg) {
  const { details, status } = await run(["app", "get", pkg.app.did])
  ensure(details?.app_instance_id === pkg.instance && details.spec, "详情返回的安装实例不符")
  const permissions = details.spec.permission ?? []
  grants(permissions)
  const version = details.summary?.version
  const deployment = details.spec.deployment ?? status?.desired_deployment
  const matchesPackage = version === pkg.app.version && sameDeployment(deployment, pkg) &&
    (!status || (status.app_instance_id === pkg.instance && status.app_did === pkg.app.did &&
      status.app_version === version && sameDeployment(status.desired_deployment, pkg)))
  return { version, permissions, matchesPackage }
}

function inspectPreflight(result, cfg) {
  const value = result?.preflight
  if (value === undefined) return
  ensure(value && Array.isArray(value.blockers) && value.blockers.every(s =>
    typeof s === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(s)), "预检阻断信息格式无效")
  const actor = value.actor
  if (actor == null) return { actor: null, blockers: value.blockers }
  const { kind, needs_password, owner_user_id } = actor
  ensure(["admin", "cli", "agent", "none"].includes(kind) && typeof needs_password === "boolean" &&
    (kind === "none" || owner_user_id === cfg.owner), "预检会话类型或账号不符")
  return { actor: { kind, needs_password, owner_user_id: kind === "none" ? null : cfg.owner }, blockers: value.blockers }
}

function preflight(fetch, dry) {
  if (fetch?.actor && dry?.actor) {
    ensure(fetch.actor.kind === dry.actor.kind && fetch.actor.needs_password === dry.actor.needs_password,
      "生成计划和最终预检的身份或密码要求发生变化，请重新核对")
  }
  const actor = dry?.actor ?? fetch?.actor ?? null
  const blockers = fetch || dry ? [...new Set([...(fetch?.blockers ?? []), ...(dry?.blockers ?? [])])] : null
  const state = blockers?.length || actor?.kind === "none" ? "blocked" :
    !actor ? "unreported" : actor.needs_password ? "confirmation" : "clear"
  return { state, actor, blockers }
}

function allowSubmission({ state, actor, blockers }, auth) {
  const hints = {
    session_not_allowed: "请用管理员密码或已配置的管理员私钥，设备会话只能预检",
    admin_required: "需要 Zone 管理员",
    password_required: "需要所有者确认高风险包",
    version_rejected: "请检查版本冲突并在应用项目升版",
  }
  if (state === "blocked") {
    const codes = blockers.length ? blockers : ["session_not_allowed"]
    throw new DeliveryError("预检阻止提交，" + codes.map(code => Object.hasOwn(hints, code) ?
      code + "（" + hints[code] + "）" : code).join("、"))
  }
  if (actor) ensure(actor.kind === (auth === "identity" ? "cli" : "admin"), "预检身份与登录方式不符")
  ensure(state !== "confirmation" || auth === "password", "需要二次密码确认，请用 --auth password 重新预检")
}

export async function prepare(run, pkg, cfg, planFile, intent) {
  const args = ["app", "install", pkg.path]
  const inspect = () => run([...args, "--dry-run"])
  let checked, requested, fetched
  try {
    checked = await inspect()
  } catch (error) {
    if (error.code !== "PLAN_REQUIRED") throw error
    ensure(intent !== "upgrade", "没有已安装实例，upgrade 不执行首次安装")
    requested = freshPermissions(pkg, cfg)
    const result = await run(["app", "fetch", pkg.path, "--owner", cfg.owner, "--plan", planFile],
      { install_params: { permissions: requested } })
    fetched = inspectPreflight(result, cfg)
    args.push("--plan", planFile)
    checked = await inspect()
  }
  const review = preflight(fetched, inspectPreflight(checked, cfg))
  const { plan, source } = checked
  const kind = plan?.plan_use
  const checks = {
    did: plan?.app?.did === pkg.app.did,
    owner: plan?.owner_user_id === cfg.owner,
    instance: plan?.app_instance_id === pkg.instance,
    version: plan?.app?.version === pkg.app.version,
    appDoc: plan?.app?.object_id === pkg.app.app_doc_object_id,
    sha256: matches(source?.pikg_digest, pkg.digest),
    plan_use: requested ? kind === "FRESH_INSTALL" : ["UPGRADE", "SATISFIED"].includes(kind),
  }
  const failed = Object.keys(checks).filter(key => !checks[key])
  ensure(!failed.length, "预检字段不符，停止提交 " + failed.join("、"))
  const installed = requested ? null : await current(run, pkg)
  const alreadyInstalled = kind === "SATISFIED" || installed?.matchesPackage === true
  ensure(intent !== "install" || kind !== "UPGRADE" || alreadyInstalled, "已有实例，请使用 upgrade")
  const expected = requested ?? installed.permissions
  const planned = plan.install_params?.permissions ?? []
  ensure(sameGrants(expected, planned), "预检权限与首次明确授权或升级前的授权不一致")
  return { args, kind, expected, summary: {
    plan: kind, alreadyInstalled, preflight: review, permissions: grants(planned), newPermissions: grants(checked.status?.new_permissions),
  } }
}

export async function readiness(run, pkg, probe, expected, { attempts = 24, wait = delay, signal } = {}) {
  let last = "等待目标版本和摘要"
  for (let i = 0; i < attempts; i++) {
    if (i) await wait(4000, undefined, { signal })
    const status = await run(["app", "status", pkg.app.did])
    ensure(status.app_instance_id === pkg.instance && status.app_did === pkg.app.did, "状态中的安装实例不符")
    if (status.app_version !== pkg.app.version ||
        !matches(status.desired_deployment?.pikg_digest, pkg.digest)) continue
    if (status.desired_deployment?.app_doc_object_id) {
      ensure(sameDeployment(status.desired_deployment, pkg), "运行目标 AppDoc 或实例与包不符")
    }
    const state = status.deployment?.state
    if (["start_failed", "deploy_failed", "stopped"].includes(state)) {
      throw new DeliveryError("目标版本未运行，状态为 " + state)
    }
    last = "等待运行状态"
    if (state !== "running") continue
    const { version, permissions } = await current(run, pkg)
    ensure(version === pkg.app.version, "运行中的版本与详情不符")
    ensure(!expected || sameGrants(expected, permissions), "安装后实际权限与预检结果不符")
    try {
      const url = await probe()
      return { state, permissions: grants(permissions), web: url ?? "未配置探针" }
    } catch {
      last = "应用运行中，HTTPS 探针未通过"
    }
  }
  throw new DeliveryError("未确认就绪，请用 status 复核，不要重复安装。" + last)
}

export async function deploy(intent, pkg, cfg, io) {
  const { run, planFile, probe, notify } = io
  if (intent === "status") return readiness(run, pkg, probe, null, { attempts: 1 })
  const { args, expected, summary } = await prepare(run, pkg, cfg, planFile, intent)
  if (intent === "plan") return summary
  ensure(["install", "upgrade"].includes(intent), "未识别的交付操作")
  notify?.(summary)
  if (!summary.alreadyInstalled) {
    allowSubmission(summary.preflight, io.auth)
    await unchanged(pkg)
    try {
      const result = await run(args)
      notify?.({ submitted: true, task: result.task_id ?? null })
    } catch (error) {
      if (error.code === "VERSION_REJECTED" &&
          error.details?.version_rejection?.code === "same_version_different_content") {
        throw new DeliveryError("同版本内容不同，请在应用项目升版重建再预检。本工具不修改版本")
      }
      throw error
    }
  }
  return { ...summary, ...await readiness(run, pkg, probe, expected, io) }
}

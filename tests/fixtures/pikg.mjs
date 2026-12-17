import { readFileSync } from "node:fs"
import { join } from "node:path"
import { writeFile } from "node:fs/promises"
import { checkInfo, sha, validateConfig } from "../../tools/pikg-delivery/package.mjs"

export const bytes = Buffer.from("synthetic-package")
export const admin = { principal: "alice", appid: "control-panel" }

export function fixture(type = "web") {
  const cfg = validateConfig(JSON.parse(readFileSync(new URL(
    "../../tools/pikg-delivery/examples/" + type + ".json", import.meta.url
  ), "utf8")))
  const name = cfg.appDid.split(":").at(-1).split(".")[0]
  const doc = {
    name, did: cfg.appDid, owner: "did:bns:alice", version: "1.0.1", app_type: cfg.appType,
    exp: 4102444800, permissions: cfg.grant.map(scope_path => ({ scope_path, required: false, exp: null })),
    service_config_tips: structuredClone(cfg.serviceConfig),
  }
  const info = {
    valid: true, canonical_match: true, offline_content_validation: "passed",
    pikg_digest: sha(bytes), signature_validation: "not-present",
    app: { ...doc, app_id: name + ".alice.bns.did", app_doc_object_id: "appdoc:" + "a".repeat(64) },
    app_doc: doc, subpackages: [{ key: type }],
  }
  const pkg = checkInfo(info, bytes, cfg)
  const entry = {
    app_id: pkg.app.app_id, version: doc.version, published_by: cfg.owner,
    app_doc_object_id: pkg.app.app_doc_object_id, pikg_digest: pkg.digest, content_id: "cyfile:" + "c".repeat(64),
  }
  return { cfg, info, pkg, entry }
}

export async function candidate(dir, type = "web") {
  const f = fixture(type)
  f.pkg.path = join(dir, "checked.pikg")
  await writeFile(f.pkg.path, bytes)
  return f
}

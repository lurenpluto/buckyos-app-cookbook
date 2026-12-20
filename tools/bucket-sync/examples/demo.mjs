import assert from "node:assert/strict"
import { createBucketSync } from "../index.mjs"
import { device, zone } from "./memory.mjs"
import { stars } from "./stars.mjs"

const bucket = zone()
const make = () => createBucketSync({
  appId: "puzzle.example.bns.did", bucketName: "saves",
  records: [stars], connect: bucket.connect, ...device(), autoSave: false,
})
const a = make(), b = make(), c = make()
const key = stars.key

try {
  await Promise.all([a.start(), b.start()])
  await a.view(key).save({ schema: 1, grove: 2, harbor: 0 })
  await b.view(key).save({ schema: 1, grove: 0, harbor: 3 })
  await Promise.all([a.refresh(), b.refresh()])
  await Promise.all([a.refresh(), b.refresh(), c.start()])
  const conflicts = a.diagnostics().conflicts + b.diagnostics().conflicts
  assert.equal(conflicts, 1)
  for (const sync of [a, b, c]) {
    assert.deepEqual(sync.view(key).value, { schema: 1, grove: 2, harbor: 3 })
    assert.equal(sync.view(key).status, "synced")
  }
  console.log("两端并发首写，冲突重算", conflicts, "次。空设备恢复", c.view(key).value)
  bucket.objects.clear()
  await a.refresh()
  assert.equal(a.view(key).status, "missing")
  assert.equal(bucket.objects.size, 0)
  console.log("模拟远端删除，自动写回已暂停")
  await a.view(key).restore()
  assert.equal(a.view(key).status, "synced")
  await b.refresh()
  assert.equal(b.view(key).version, a.view(key).version)
  console.log("模拟用户确认恢复，另一端已回读版本", b.view(key).version)
} finally {
  for (const sync of [a, b, c]) sync.stop()
}

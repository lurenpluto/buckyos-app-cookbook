import { setTimeout as delay } from "node:timers/promises"
import { createBucketSync } from "../index.mjs"
import { operate } from "../../test-grant/cli.mjs"
import { control, requireValid } from "../../test-grant/grant.mjs"
import { binder, beginBinderReport } from "../../test-grant/examples/binder.mjs"
import { runId } from "../../test-grant/examples/binder-journal.mjs"

export const plan = Object.freeze({ command: "open", minutes: 1, batches: 1 })
const now = () => Math.round(performance.now())

async function until(test, signal) {
  const deadline = now() + 7500
  while (!test()) {
    requireValid(now() < deadline)
    await delay(20, undefined, { signal })
  }
}

export function observationJob({ appId, identity, bucketId, reader, play, method, dir, report, stage }) {
  let key, observer, stream
  const stats = () => observer.diagnostics()
  async function verify(name, version, reason, started, signal) {
    await until(() => {
      const state = observer.view(key)
      return state?.status === (version ? "observed" : "missing") &&
        (!version || state.version === version) && stats().last?.reason === reason
    }, signal)
    const { events, reads, attempts, last } = stats()
    requireValid(attempts === 0)
    report[name] = { version, reason, ms: now() - started, reads, checkMs: last.ms, ...events }
  }

  const job = binder(async (ctx, document) => {
    const { signal } = ctx
    stage("subscribe")
    const started = now()
    observer = createBucketSync({
      appId, bucketName: "documents", records: [{ key, observeOnly: true, probe: method }],
      connect: async () => ({
        identity, bucketId,
        headObject: () => reader("head", key, signal),
        client: {
          head: () => reader("rpc", key, signal),
          fetchObject: () => reader("range", key, signal),
        },
        openEvents: async cancel => {
          const opened = await reader("listen", key, AbortSignal.any([signal, cancel]))
          if (!cancel.aborted) stream = opened
          return opened
        },
      }),
    })
    await observer.start()
    await until(() => stats().events.state === "active" && observer.view(key)?.status === "empty", signal)
    report.subscribeAndReadMs = now() - started
    let commits = 0
    stage("create")
    const post = async (path, body, cost) => {
      if (path !== "/commit") return ctx.post(path, body, cost)
      commits++
      requireValid(body.length === 6 && commits <= 3)
      if (commits === 2) {
        stage("disconnect")
        await stream.close()
        await until(() => stats().events.state === "fallback", signal)
        requireValid(stats().events.connections === 1)
      }
      const start = now()
      const results = await ctx.post(path, body, cost)
      const version = results[0].version
      if (commits === 1) {
        stage("created_event")
        await verify("created", version, "event", start, signal)
        requireValid(report.created.connections === 1 && report.created.hints > 0 && report.created.checks > 0)
      } else if (commits === 2) {
        stage("offline_update")
        requireValid(stats().events.state === "fallback")
        await verify("reconnected", version, "reconnect", start, signal)
        requireValid(report.reconnected.connections === 2 && report.reconnected.state === "active" &&
          report.reconnected.hints === report.created.hints)
        stage("conflict")
      } else throw Error("Stale write accepted")
      return results
    }
    await play({ ...ctx, post, get: path => reader("document", path, signal) }, document)
    requireValid(commits === 3 && document.initialVersion === report.created.version &&
      document.updatedVersion === report.reconnected.version && document.draftPreserved &&
      document.staleRejected && document.staleReceiptAbsent && document.acceptedReceipts === 2)
    stage("cleanup")
  }, async run => {
    requireValid(runId.test(run))
    key = "cookbook-tests/" + run + "/heads/library"
    report.run = run
    const record = await beginBinderReport(run, dir)
    return async document => {
      report.document = document
      await record(document)
    }
  })
  job.writes = 15
  job.name = "binder-bucket-sync"
  const run = job.run
  job.run = async ctx => {
    let released
    try {
      await run({ ...ctx, cleanup: (...args) => {
        released = now()
        return ctx.cleanup(...args)
      } })
      stage("removed_event")
      await verify("removed", null, "event", released, ctx.signal)
      requireValid(report.removed.hints > report.reconnected.hints &&
        report.removed.checks > report.reconnected.checks)
    } finally {
      if (observer) {
        report.observer = stats()
        observer.stop()
      }
    }
  }
  return job
}

export async function runProbe(options) {
  const { writer, controller, dir, report, stage } = options
  let trigger, timer
  try {
    stage("writer")
    const job = observationJob(options)
    await operate(plan, { ...writer, job }, controller.signal, row => {
      if (row.ready) {
        report.grant = row.id
        timer = setTimeout(() => controller.abort(), 48000)
        trigger = control(dir, row.id, "run").catch(() => controller.abort())
      }
      if (row.ended) report.grantResult = row
    }, dir)
    const receipt = report.grantResult
    requireValid((await trigger)?.completed === 1 && receipt.loggedOut && receipt.completed === 1 &&
      receipt.reason === "exhausted" && receipt.attemptedWrites === 15 && receipt.attemptedCleanups === 1 &&
      receipt.reservedModelRequests === 0 && report.document.cleanup.remaining === 0 &&
      report.document.cleanup.headAbsent && report.document.cleanup.removed === 11)
    stage("cleanup_confirmed")
  } finally {
    clearTimeout(timer)
  }
}

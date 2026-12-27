import { setTimeout as delay } from 'node:timers/promises'
import { createSessionClient } from './client.js'

// Only the owner may run the simulator and recovery workers.
// Use a dedicated PostgreSQL session. Prisma pool queries can switch sessions.
export async function acquireSimulatorLock(onLost, client = createSessionClient(), {
  waitMs = 0, retryMs = 250, onBusy, onAcquired, signal,
} = {}) {
  let held = false
  let ended = false
  let heartbeat
  function lost() {
    ended = true
    if (!held) return
    held = false
    clearInterval(heartbeat)
    onLost()
  }
  client.on('error', lost)
  client.on('end', lost)
  try {
    await client.connect()
    const deadline = performance.now() + waitMs
    do {
      signal?.throwIfAborted()
      const { rows } = await client.query({
        text: 'SELECT pg_try_advisory_lock(1263683660, 1) AS acquired',
        query_timeout: 5_000,
      })
      if (ended) break
      if (rows[0]?.acquired) {
        await onAcquired?.(client)
        if (ended) break
        held = true
        break
      }
      if (performance.now() >= deadline) break
      await onBusy?.(client)
      const remaining = deadline - performance.now()
      if (remaining <= 0) break
      await delay(Math.min(retryMs, remaining), undefined, { signal })
    } while (!ended && performance.now() < deadline)
    if (!held) {
      const error = new Error('Simulator lock unavailable after bounded wait')
      error.code = 'SIMULATOR_LOCK_UNAVAILABLE'
      throw error
    }
  } catch (error) {
    await client.end().catch(() => {})
    throw error
  }

  // Check ownership as well as reachability, in case the session was recycled.
  heartbeat = setInterval(() => {
    void client.query({
      text: `SELECT EXISTS (
        SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND granted
          AND pid = pg_backend_pid() AND classid = 1263683660 AND objid = 1 AND objsubid = 2
      ) AS held`,
      query_timeout: 5_000,
    }).then(({ rows }) => { if (!rows[0]?.held) lost() }, lost)
  }, 15_000)
  heartbeat.unref()
  return async () => {
    clearInterval(heartbeat)
    const unlock = held
    held = false
    try {
      if (unlock) await client.query({ text: 'SELECT pg_advisory_unlock(1263683660, 1)', query_timeout: 5_000 })
    } finally {
      await client.end()
    }
  }
}

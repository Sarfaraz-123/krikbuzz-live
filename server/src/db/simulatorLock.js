import { createSessionClient } from './client.js'

// The process serving demo owns the simulator, recovery workers and socket hub.
// Use a dedicated PostgreSQL session. Prisma pool queries can switch sessions.
export async function acquireSimulatorLock(onLost, client = createSessionClient()) {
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
    const { rows } = await client.query('SELECT pg_try_advisory_lock(1263683660, 1) AS acquired')
    if (ended || !rows[0]?.acquired) {
      const error = new Error('Another process owns the demo simulator or the database session was lost')
      error.code = 'SIMULATOR_LOCK_UNAVAILABLE'
      throw error
    }
    held = true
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

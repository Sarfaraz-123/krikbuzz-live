import { logDiagnostic, monotonicNow, safeErrorCategory } from '../diagnostics.js'
import { getPrismaClient } from '../db/client.js'
import { logSafeError } from '../logging.js'
import { waitForRecoverySlot } from './recoveryPriority.js'
import { deterministicCommentary } from './commentaryQueue.js'
import { publishMatchEvent } from './ballBus.js'
import { subscribeToCommentary } from './commentaryBus.js'

const DEFAULT_RECOVERY_LIMIT = 6
const MAX_RECOVERY_LIMIT = 24
const RETRY_DELAY_MS = 250
const RECOVERY_RETRY_MS = 15_000
const MAX_PERSISTENCE_CONCURRENCY = 1
const PERSISTENCE_QUEUE_CAPACITY = 200

function recoveryLimit(env) {
  const value = Number.parseInt(env.AI_COMMENTARY_RECOVERY_LIMIT, 10)
  return Number.isSafeInteger(value) && value > 0
    ? Math.min(value, MAX_RECOVERY_LIMIT)
    : DEFAULT_RECOVERY_LIMIT
}

function validResult(result) {
  return Boolean(result?.type === 'commentary' && typeof result.matchId === 'string' && result.matchId.length > 0 &&
    Number.isSafeInteger(result.seq) && result.seq > 0 && Number.isSafeInteger(result.cycle) && result.cycle > 0 &&
    Number.isSafeInteger(result.innings) && result.innings > 0 && Number.isSafeInteger(result.over) && result.over > 0 &&
    Number.isSafeInteger(result.ball) && result.ball > 0 && typeof result.text === 'string' && result.text.trim().length > 0 &&
    result.text.length <= 180 && ['ai', 'fallback'].includes(result.source) &&
    typeof result.createdAt === 'string' && Number.isFinite(Date.parse(result.createdAt)) &&
    (result.source === 'ai' ? result.fallbackReason == null : typeof result.fallbackReason === 'string' && result.fallbackReason.length <= 80))
}

// Never copy arbitrary provider error strings into diagnostics.
export function fallbackCategory(reason) {
  if (['ungrounded_or_malformed', 'malformed_response', 'missing_result', 'sequence_mismatch',
    'restart_recovery', 'queue_overflow', 'source_sequence_gap'].includes(reason)) return reason
  for (const category of ['rate_limited', 'provider_cooldown', 'invalid_response', 'timeout', 'not_configured']) {
    if (reason?.includes(category)) return category
  }
  return 'other'
}

function toUpdateFrame(result) {
  return {
    type: 'commentary_update',
    matchId: result.matchId,
    seq: result.seq,
    cycle: result.cycle,
    innings: result.innings,
    over: result.over,
    ball: result.ball,
    commentary: {
      text: result.text,
      source: result.source,
      fallbackReason: result.fallbackReason,
      generatedAt: result.createdAt,
    },
  }
}

export function createCommentaryPersistence({
  prismaProvider,
  recoverySlot = waitForRecoverySlot,
  subscribe = subscribeToCommentary,
  publish = publishMatchEvent,
  env = process.env,
  pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  if (typeof prismaProvider !== 'function') throw new TypeError('prismaProvider is required')
  const pageSize = recoveryLimit(env)
  const inFlightWrites = new Set()
  const pendingResults = []
  const scheduledKeys = new Set()
  let unsubscribe = null
  let recoveryTimer = null
  let recovering = null
  let recoveryMatchId = 'demo'
  let stopped = false

  function scheduleRecovery() {
    if (stopped || recoveryTimer !== null) return
    recoveryTimer = setTimeout(() => {
      recoveryTimer = null
      if (recovering) return scheduleRecovery()
      void recoverPending(recoveryMatchId).catch((error) => logSafeError('Commentary recovery failed', error))
    }, RECOVERY_RETRY_MS)
    recoveryTimer.unref?.()
  }

  async function persist(result) {
    if (!validResult(result)) return false
    const prisma = prismaProvider()
    const data = {
      commentary: result.text.trim(),
      commentarySource: result.source,
      commentaryFallbackReason: result.source === 'fallback' ? result.fallbackReason : null,
      commentaryGeneratedAt: new Date(result.createdAt),
    }
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const startedAt = monotonicNow()
      try {
        const update = await prisma.ball.updateMany({
          where: {
            matchId: result.matchId,
            seq: result.seq,
            cycle: result.cycle,
            commentarySource: null,
            innings: { number: result.innings },
          },
          data,
        })
        const persistenceDurationMs = Number((monotonicNow() - startedAt).toFixed(2))
        if (update.count !== 1) return false
        try {
          publish(toUpdateFrame(result))
        } catch (error) {
          logSafeError('Persisted commentary broadcast failed', error)
        }
        logDiagnostic({
          event: 'commentary.persisted', matchId: result.matchId, seq: result.seq,
          cycle: result.cycle, innings: result.innings, source: result.source,
          reason: result.source === 'fallback' ? fallbackCategory(result.fallbackReason) : null, persistenceDurationMs,
        })
        return true
      } catch (error) {
        if (attempt === 0) {
          await pause(RETRY_DELAY_MS)
          continue
        }
        logDiagnostic({
          event: 'commentary.persistence_failed', matchId: result.matchId, seq: result.seq,
          cycle: result.cycle, innings: result.innings,
          prismaCode: typeof error?.code === 'string' ? error.code : null,
          errorCategory: safeErrorCategory(error),
        })
        throw error
      }
    }
    return false
  }

  function onCommentary(result) {
    if (!validResult(result)) return
    const key = `${result.matchId}:${result.seq}`
    if (scheduledKeys.has(key)) return
    if (pendingResults.length + inFlightWrites.size >= PERSISTENCE_QUEUE_CAPACITY) {
      logDiagnostic({ event: 'commentary.persistence_queue_overflow', matchId: result.matchId, seq: result.seq, capacity: PERSISTENCE_QUEUE_CAPACITY })
      scheduleRecovery()
      return
    }
    scheduledKeys.add(key)
    pendingResults.push(result)
    pumpPersistence()
  }

  function pumpPersistence() {
    while (inFlightWrites.size < MAX_PERSISTENCE_CONCURRENCY && pendingResults.length > 0) {
      const result = pendingResults.shift()
      const key = `${result.matchId}:${result.seq}`
      const task = persist(result).catch((error) => {
        logSafeError('Commentary persistence failed', error)
        scheduleRecovery()
      }).finally(() => {
        inFlightWrites.delete(task)
        scheduledKeys.delete(key)
        pumpPersistence()
      })
      inFlightWrites.add(task)
    }
  }

  async function recoverPending(matchId = 'demo') {
    if (stopped) return 0
    if (recovering) return recovering
    recovering = (async () => {
      const prisma = prismaProvider()
      const latest = await prisma.ball.findMany({
        where: { matchId }, orderBy: { seq: 'desc' }, take: 1, select: { seq: true },
      })
      const highWaterSeq = latest[0]?.seq ?? 0
      let cursor = 0
      let selected = 0
      let recovered = 0
      let pages = 0
      const cancelled = () => stopped
      while (cursor < highWaterSeq && await recoverySlot(cancelled)) {
        // One joined read per page. Historical fallback generation never
        // flushes or competes for the live provider queue.
        const rows = await prisma.$queryRaw`
          SELECT b."matchId", b.seq, b.cycle, i.number AS innings,
                 b."overNumber" AS "over", b."ballNumber" AS ball,
                 striker.name AS batsman, bowler.name AS bowler, b."batRuns",
                 b.extras, b."extraType", b."isWicket", b."inningsRuns" AS "totalRuns",
                 b."inningsWickets" AS "totalWickets"
          FROM "Ball" b
          JOIN "Innings" i ON i.id = b."inningsId"
          JOIN "Player" striker ON striker.id = b."strikerId"
          JOIN "Player" bowler ON bowler.id = b."bowlerId"
          WHERE b."matchId" = ${matchId} AND b."commentarySource" IS NULL
            AND b.seq > ${cursor} AND b.seq <= ${highWaterSeq}
          ORDER BY b.seq LIMIT ${pageSize}
        `
        if (!rows.length) break
        selected += rows.length
        pages++
        const results = rows.map((row) => deterministicCommentary(row, 'restart_recovery'))
        if (!results.every(validResult)) throw new Error('Invalid stored commentary inputs')
        if (!await recoverySlot(cancelled)) break
        // Never replace an existing live result if it arrived during the scan.
        const updates = await prisma.$queryRaw`
          UPDATE "Ball" b SET commentary = r.text, "commentarySource" = 'fallback',
            "commentaryFallbackReason" = 'restart_recovery', "commentaryGeneratedAt" = r."createdAt"
          FROM jsonb_to_recordset(${JSON.stringify(results)}::jsonb)
            AS r(seq int, cycle int, text text, "createdAt" timestamp)
          WHERE b."matchId" = ${matchId} AND b.seq = r.seq AND b.cycle = r.cycle
            AND b."commentarySource" IS NULL
          RETURNING b.seq
        `
        const updated = new Set(updates.map((row) => row.seq))
        for (const item of results) {
          if (!updated.has(item.seq)) continue
          try { publish(toUpdateFrame(item)) } catch (error) { logSafeError('Recovered commentary broadcast failed', error) }
        }
        recovered += updated.size
        cursor = rows.at(-1).seq
        logDiagnostic({ event: 'commentary.recovery_page', matchId, recovered: updated.size, seq: cursor })
        if (rows.length < pageSize) break
      }
      logDiagnostic({ event: 'commentary.recovery_scan', matchId, selected, recovered, pages, pageSize, highWaterSeq })
      return recovered
    })().catch((error) => {
      logDiagnostic({
        event: 'commentary.recovery_failed', matchId,
        prismaCode: typeof error?.code === 'string' ? error.code : null,
        errorCategory: safeErrorCategory(error),
      })
      scheduleRecovery()
      throw error
    }).finally(() => {
      recovering = null
    })
    return recovering
  }

  async function start(matchId = 'demo') {
    if (stopped) throw new Error('Commentary persistence has been stopped')
    recoveryMatchId = matchId
    if (!unsubscribe) unsubscribe = subscribe(onCommentary)
    // Recovery is durable background work. The simulator can start promptly;
    // each page is still processed sequentially and boundedly.
    void recoverPending(matchId).catch((error) => logSafeError('Initial commentary recovery failed', error))
    return 0
  }

  // The generator can finish while its subscriber still has queued writes.
  // Each write's finally handler starts the next item before it resolves.
  async function waitForIdle() {
    while (inFlightWrites.size) await Promise.allSettled(inFlightWrites)
  }

  async function stop() {
    stopped = true
    unsubscribe?.()
    unsubscribe = null
    if (recoveryTimer !== null) clearTimeout(recoveryTimer)
    recoveryTimer = null
    if (recovering) await Promise.allSettled([recovering])
    await waitForIdle()
  }

  return { start, stop, waitForIdle, recoverPending, persist, get inFlightCount() { return inFlightWrites.size } }
}

export const commentaryPersistence = createCommentaryPersistence({ prismaProvider: getPrismaClient })

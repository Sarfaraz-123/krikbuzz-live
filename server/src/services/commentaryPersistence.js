import { logDiagnostic, monotonicNow, safeErrorCategory } from '../diagnostics.js'
import { getPrismaClient } from '../db/client.js'
import { logSafeError } from '../logging.js'
import { serializeBallEvent } from './ballEvent.js'
import { commentaryQueue } from './commentaryQueue.js'
import { publishMatchEvent } from './ballBus.js'
import { subscribeToCommentary } from './commentaryBus.js'

const DEFAULT_RECOVERY_LIMIT = 6
const MAX_RECOVERY_LIMIT = 500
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
  queue = commentaryQueue,
  subscribe = subscribeToCommentary,
  publish = publishMatchEvent,
  env = process.env,
  pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  if (typeof prismaProvider !== 'function') throw new TypeError('prismaProvider is required')
  const limit = recoveryLimit(env)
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
          fallbackReason: result.fallbackReason, persistenceDurationMs,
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
    while (!stopped && inFlightWrites.size < MAX_PERSISTENCE_CONCURRENCY && pendingResults.length > 0) {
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
      const rows = await prismaProvider().ball.findMany({
        where: { matchId, commentarySource: null },
        orderBy: { seq: 'desc' },
        take: limit,
        include: {
          innings: { select: { number: true } },
          striker: { select: { id: true, name: true } },
          nonStriker: { select: { id: true, name: true } },
          bowler: { select: { id: true, name: true } },
        },
      })
      let enqueued = 0
      for (const ball of rows.reverse()) {
        const event = serializeBallEvent(ball)
        if (queue.enqueueRecovered(event)) enqueued += 1
      }
      logDiagnostic({ event: 'commentary.recovery_scan', matchId, selected: rows.length, enqueued, limit })
      return enqueued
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
    try {
      return await recoverPending(matchId)
    } catch (error) {
      logSafeError('Initial commentary recovery failed', error)
      return 0
    }
  }

  async function stop() {
    stopped = true
    unsubscribe?.()
    unsubscribe = null
    if (recoveryTimer !== null) clearTimeout(recoveryTimer)
    recoveryTimer = null
    while (pendingResults.length > 0 || inFlightWrites.size > 0) {
      if (inFlightWrites.size > 0) await Promise.allSettled([...inFlightWrites])
      else {
        const result = pendingResults.shift()
        if (result) await persist(result).catch((error) => logSafeError('Commentary persistence failed during shutdown', error))
      }
    }
  }

  return { start, stop, recoverPending, persist, get inFlightCount() { return inFlightWrites.size } }
}

export const commentaryPersistence = createCommentaryPersistence({ prismaProvider: getPrismaClient })

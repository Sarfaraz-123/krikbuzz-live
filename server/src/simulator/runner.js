import { getPrismaClient } from '../db/client.js'
import { logSafeError } from '../logging.js'
import { publishBall, publishMatchEvent } from '../services/ballBus.js'
import { serializeBallEvent } from '../services/ballEvent.js'
import { enqueueDeliveryCommentary } from '../services/commentaryQueue.js'
import { enqueueInningsSummary } from '../services/inningsSummary.js'
import { settleOverPredictions } from '../services/predictions.js'
import { createRequestId, logDiagnostic, measureDatabaseOperation, monotonicNow, monotonicNs, runMeasuredTransaction } from '../diagnostics.js'
import { applyDelivery } from './scoring.js'
import { createInningsState } from './state.js'

const DEFAULT_DELIVERY_INTERVAL_MS = 2_000
const MIN_DELIVERY_INTERVAL_MS = 500
const MAX_DELIVERY_INTERVAL_MS = 3_000
const DEFAULT_MATCH_INTERVAL_MS = 500
const MIN_MATCH_INTERVAL_MS = 500
const MAX_MATCH_INTERVAL_MS = 3_000
const MIN_RETRY_DELAY_MS = 1_000
const MAX_RETRY_DELAY_MS = 30_000
const runners = new Map()

export function publishCommittedBall(event, enqueueCommentary = enqueueDeliveryCommentary, broadcast = publishBall) {
  try { broadcast(event) } catch (error) { logSafeError('Committed ball broadcast failed', error) }
  queueMicrotask(() => {
    try {
      Promise.resolve(enqueueCommentary(event)).catch((error) => logSafeError('Commentary enqueue failed', error))
    } catch (error) {
      logSafeError('Commentary enqueue failed', error)
    }
  })
}

function scheduleRetry(runner, matchId, operation, error) {
  runner.retryAttempt += 1
  const retryDelayMs = Math.min(MAX_RETRY_DELAY_MS, MIN_RETRY_DELAY_MS * (2 ** (runner.retryAttempt - 1)))
  logDiagnostic({
    event: 'simulator.retry_scheduled', matchId, operation,
    retryAttempt: runner.retryAttempt,
    retryDelayMs,
    errorName: typeof error?.name === 'string' ? error.name : 'Error',
    prismaCode: typeof error?.code === 'string' ? error.code : null,
  })
  return retryDelayMs
}

export function readMatchInterval(value = process.env.MATCH_INTERVAL_MS) {
  if (value === undefined || value === '') return DEFAULT_MATCH_INTERVAL_MS
  const interval = Number(value)
  if (!Number.isSafeInteger(interval) || interval < MIN_MATCH_INTERVAL_MS || interval > MAX_MATCH_INTERVAL_MS) {
    throw new RangeError(`MATCH_INTERVAL_MS must be an integer between ${MIN_MATCH_INTERVAL_MS} and ${MAX_MATCH_INTERVAL_MS}`)
  }
  return interval
}

export function readDeliveryInterval(value = process.env.DELIVERY_INTERVAL_MS) {
  if (value === undefined || value === '') return DEFAULT_DELIVERY_INTERVAL_MS
  const interval = Number(value)
  if (!Number.isSafeInteger(interval) || interval < MIN_DELIVERY_INTERVAL_MS || interval > MAX_DELIVERY_INTERVAL_MS) {
    throw new RangeError(`DELIVERY_INTERVAL_MS must be an integer between ${MIN_DELIVERY_INTERVAL_MS} and ${MAX_DELIVERY_INTERVAL_MS}`)
  }
  return interval
}

function pickDelivery() {
  const roll = Math.floor(Math.random() * 100)
  if (roll < 30) return { batRuns: 0, extras: 0, isLegal: true, isWicket: false }
  if (roll < 60) return { batRuns: 1, extras: 0, isLegal: true, isWicket: false }
  if (roll < 72) return { batRuns: 2, extras: 0, isLegal: true, isWicket: false }
  if (roll < 74) return { batRuns: 3, extras: 0, isLegal: true, isWicket: false }
  if (roll < 86) return { batRuns: 4, extras: 0, isLegal: true, isWicket: false }
  if (roll < 92) return { batRuns: 6, extras: 0, isLegal: true, isWicket: false }
  if (roll < 97) return { batRuns: 0, extras: 0, isLegal: true, isWicket: true }
  if (roll < 99) return { batRuns: 0, extras: 1, extraType: 'wide', isLegal: false, isWicket: false }
  return { batRuns: 0, extras: 1, extraType: 'no_ball', isLegal: false, isWicket: false }
}

function nextBattingState(state, delivery, score) {
  let strikerId = state.strikerId
  let nonStrikerId = state.nonStrikerId
  let nextBatterIndex = state.nextBatterIndex
  let bowlerId = state.bowlerId
  let bowlerIndex = state.bowlerIndex

  if (delivery.isWicket && nextBatterIndex < state.batterIds.length) {
    strikerId = state.batterIds[nextBatterIndex]
    nextBatterIndex += 1
  }

  if (score.runRotation) {
    ;[strikerId, nonStrikerId] = [nonStrikerId, strikerId]
  }

  if (score.overComplete) {
    ;[strikerId, nonStrikerId] = [nonStrikerId, strikerId]
    bowlerIndex = (bowlerIndex + 1) % state.bowlerIds.length
    bowlerId = state.bowlerIds[bowlerIndex]
  }

  return { strikerId, nonStrikerId, nextBatterIndex, bowlerId, bowlerIndex }
}

async function loadPlayers(tx, teamId, diagnosticsContext) {
  return measureDatabaseOperation(() => tx.player.findMany({
    where: { teamId },
    orderBy: { battingOrder: 'asc' },
  }), { ...diagnosticsContext, step: `players_read_${teamId === diagnosticsContext.battingTeamId ? 'batting' : 'bowling'}` })
}

async function beginInnings(tx, { match, cycle, inningsNumber, battingTeamId, bowlingTeamId, target, operationId, operation, playersByTeam }) {
  const diagnosticsContext = { operation, operationId, matchId: match.id, battingTeamId }
  const battingPlayers = playersByTeam?.get(battingTeamId) ?? await loadPlayers(tx, battingTeamId, diagnosticsContext)
  const bowlingPlayers = playersByTeam?.get(bowlingTeamId) ?? await loadPlayers(tx, bowlingTeamId, diagnosticsContext)
  const innings = await measureDatabaseOperation(() => tx.innings.create({
    data: {
      matchId: match.id,
      cycle,
      number: inningsNumber,
      battingTeamId,
      target,
    },
  }), { operation, operationId, step: 'innings_create', matchId: match.id })

  return createInningsState({
    cycle,
    inningsNumber,
    inningsId: innings.id,
    battingTeamId,
    bowlingTeamId,
    target,
    battingPlayers,
    bowlingPlayers,
  })
}

async function lockAndReadMatch(tx, matchId, operationId, operation) {
  const rows = await measureDatabaseOperation(() => tx.$queryRaw`
    SELECT m."id", m."teamAId", m."teamBId", m."currentCycle", m."lastSeq", m."status",
           m."simulatorState", a."name" AS "teamAName", b."name" AS "teamBName"
    FROM "Match" AS m
    JOIN "Team" AS a ON a."id" = m."teamAId"
    JOIN "Team" AS b ON b."id" = m."teamBId"
    WHERE m."id" = ${matchId}
    FOR UPDATE OF m
  `, { operation, operationId, step: 'match_lock_and_read', matchId })
  const row = rows[0]
  if (!row) return null
  return {
    id: row.id,
    teamAId: row.teamAId,
    teamBId: row.teamBId,
    currentCycle: row.currentCycle,
    lastSeq: row.lastSeq,
    status: row.status,
    simulatorState: row.simulatorState,
    teamA: { id: row.teamAId, name: row.teamAName },
    teamB: { id: row.teamBId, name: row.teamBName },
  }
}

export function calculateMatchResult(state, score, match) {
  if (!Number.isSafeInteger(state.target)) throw new TypeError('A completed second innings requires a target')
  const battingTeam = state.battingTeamId === match.teamAId ? match.teamA : match.teamB
  const bowlingTeam = state.bowlingTeamId === match.teamAId ? match.teamA : match.teamB
  const plural = (value, unit) => `${value} ${unit}${value === 1 ? '' : 's'}`

  if (state.target != null && score.runs >= state.target) {
    return `${battingTeam.name} won by ${plural(10 - score.wickets, 'wicket')}`
  }
  if (score.runs === state.target - 1) return 'Match tied'
  return `${bowlingTeam.name} won by ${plural(state.target - 1 - score.runs, 'run')}`
}

async function persistNextDelivery(matchId, deliveryPicker, playerNames, playersByTeam) {
  const prisma = getPrismaClient()
  const operationId = createRequestId()
  return runMeasuredTransaction(prisma, async (tx) => {
    const match = await lockAndReadMatch(tx, matchId, operationId, 'simulator.delivery')
    if (!match) throw new Error(`Match ${matchId} does not exist; seed the demo match first`)
    if (match.status === 'completed') return { event: null, matchCompleted: true }
    const state = match.simulatorState
    if (!state || !state.inningsId) throw new Error(`Match ${matchId} has no saved simulator state`)

    const delivery = deliveryPicker()
    const score = applyDelivery(state, delivery)
    const nextPlayers = nextBattingState(state, delivery, score)
    const seq = match.lastSeq + 1
    const generatedAtNs = monotonicNs()
    logDiagnostic({
      event: 'simulator.delivery_generated', matchId, seq,
      cycle: state.cycle, innings: state.inningsNumber, generatedAtNs,
    })
    const ball = await measureDatabaseOperation(() => tx.ball.create({
      data: {
        matchId,
        seq,
        cycle: state.cycle,
        inningsId: state.inningsId,
        overNumber: score.overNumber,
        ballNumber: score.ballNumber,
        strikerId: state.strikerId,
        nonStrikerId: state.nonStrikerId,
        bowlerId: state.bowlerId,
        batRuns: delivery.batRuns,
        extras: delivery.extras,
        extraType: delivery.extraType,
        isLegal: delivery.isLegal,
        isWicket: delivery.isWicket,
        inningsRuns: score.runs,
        inningsWickets: score.wickets,
        legalBalls: score.legalBalls,
      },
    }), { operation: 'simulator.delivery', operationId, step: 'delivery_insert', matchId })

    await measureDatabaseOperation(() => tx.innings.update({
      where: { id: state.inningsId },
      data: { runs: score.runs, wickets: score.wickets, legalBalls: score.legalBalls },
    }), { operation: 'simulator.delivery', operationId, step: 'innings_score_update', matchId })

    let nextState = {
      ...state,
      ...nextPlayers,
      runs: score.runs,
      wickets: score.wickets,
      legalBalls: score.legalBalls,
    }
    let currentCycle = state.cycle
    let matchCompleted = false
    let matchStatus = 'live'

    if (score.inningsComplete) {
      const completedAt = new Date()
      const result = state.inningsNumber === 2 ? calculateMatchResult(state, score, match) : 'Innings completed'
      await measureDatabaseOperation(() => tx.innings.update({
        where: { id: state.inningsId },
        data: { status: 'completed', result, completedAt },
      }), { operation: 'simulator.delivery', operationId, step: 'innings_complete_update', matchId })

      if (state.inningsNumber === 1) {
        nextState = await beginInnings(tx, {
          match,
          cycle: state.cycle,
          inningsNumber: 2,
          battingTeamId: state.bowlingTeamId,
          bowlingTeamId: state.battingTeamId,
          target: score.runs + 1,
          operationId,
          operation: 'simulator.delivery',
          playersByTeam,
        })
      } else {
        matchCompleted = true
        matchStatus = 'completed'
      }
    }

    let leaderboardEvent = null
    if (score.overComplete || score.inningsComplete) {
      const settlement = await measureDatabaseOperation(() => settleOverPredictions(tx, {
        matchId,
        inningsId: state.inningsId,
        cycle: state.cycle,
        innings: state.inningsNumber,
        overNumber: score.overNumber,
        inningsComplete: score.inningsComplete,
      }), { operation: 'simulator.delivery', operationId, step: 'prediction_settlement', matchId })
      leaderboardEvent = settlement.leaderboard
    }

    await measureDatabaseOperation(() => tx.match.update({
      where: { id: matchId },
      data: { lastSeq: seq, currentCycle, simulatorState: nextState, status: matchStatus },
    }), { operation: 'simulator.delivery', operationId, step: 'match_sequence_state_update', matchId })

    return {
      event: serializeBallEvent({
        ...ball,
        striker: { id: state.strikerId, name: playerNames.get(state.strikerId) },
        nonStriker: { id: state.nonStrikerId, name: playerNames.get(state.nonStrikerId) },
        bowler: { id: state.bowlerId, name: playerNames.get(state.bowlerId) },
      }, state.inningsNumber),
      matchCompleted,
      inningsCompleted: score.inningsComplete,
      leaderboardEvent,
      seq,
      cycle: state.cycle,
      innings: state.inningsNumber,
      generatedAtNs,
    }
  }, { operation: 'simulator.delivery', operationId, matchId })
}

async function persistNextCycle(matchId, playersByTeam) {
  const prisma = getPrismaClient()
  const operationId = createRequestId()
  return runMeasuredTransaction(prisma, async (tx) => {
    const match = await lockAndReadMatch(tx, matchId, operationId, 'simulator.cycle_init')
    if (!match) throw new Error(`Match ${matchId} does not exist; seed the demo match first`)
    if (match.status !== 'completed') return false

    const cycle = match.currentCycle + 1
    const simulatorState = await beginInnings(tx, {
      match,
      cycle,
      inningsNumber: 1,
      battingTeamId: match.teamAId,
      bowlingTeamId: match.teamBId,
      target: null,
      operationId,
      operation: 'simulator.cycle_init',
      playersByTeam,
    })
    await measureDatabaseOperation(() => tx.match.update({
      where: { id: matchId },
      data: { currentCycle: cycle, simulatorState, status: 'live' },
    }), { operation: 'simulator.cycle_init', operationId, step: 'match_cycle_state_update', matchId })
    return cycle
  }, { operation: 'simulator.cycle_init', operationId, matchId })
}

export async function startSimulator(matchId = 'demo', options = {}) {
  if (runners.has(matchId)) return false
  const matchIntervalMs = options.matchIntervalMs ?? readMatchInterval()
  if (!Number.isSafeInteger(matchIntervalMs) || matchIntervalMs < MIN_MATCH_INTERVAL_MS || matchIntervalMs > MAX_MATCH_INTERVAL_MS) {
    throw new RangeError(`matchIntervalMs must be an integer between ${MIN_MATCH_INTERVAL_MS} and ${MAX_MATCH_INTERVAL_MS}`)
  }
  const deliveryIntervalMs = options.deliveryIntervalMs ?? readDeliveryInterval()
  if (!Number.isSafeInteger(deliveryIntervalMs) || deliveryIntervalMs < 1) throw new RangeError('deliveryIntervalMs must be a positive integer')
  const clock = options.clock ?? monotonicNow
  const deliveryPicker = options.deliveryPicker ?? pickDelivery

  const runner = {
    stopped: false,
    timer: undefined,
    busy: false,
    inFlight: null,
    waitingForNextCycle: false,
    lastCommittedAt: undefined,
    lastSuccessfulTickStartedAt: undefined,
    lastCommittedMeta: undefined,
    failureSinceLastCommit: false,
    retryAttempt: 0,
    enqueueSummary: options.enqueueSummary ?? enqueueInningsSummary,
  }
  runners.set(matchId, runner)
  let initialMatch
  let initialLoad
  try {
    const prisma = getPrismaClient()
    const queryStartedAt = clock()
    initialLoad = prisma.match.findUnique({
      where: { id: matchId },
      include: {
        teamA: { select: { players: { select: { id: true, name: true, battingOrder: true, isBowler: true } } } },
        teamB: { select: { players: { select: { id: true, name: true, battingOrder: true, isBowler: true } } } },
        innings: {
          where: { number: 2, status: 'completed' },
          orderBy: { cycle: 'desc' },
          take: 1,
          select: { cycle: true, completedAt: true },
        },
      },
    })
    runner.inFlight = initialLoad
    initialMatch = await initialLoad
    logDiagnostic({
      event: 'db.query', operation: 'simulator.startup', matchId,
      durationMs: Number((clock() - queryStartedAt).toFixed(2)), success: true,
    })
    if (!initialMatch?.simulatorState) throw new Error(`Match ${matchId} has no simulator state; run the seed first`)
  runner.playerNames = new Map([
    ...initialMatch.teamA.players.map((player) => [player.id, player.name]),
    ...initialMatch.teamB.players.map((player) => [player.id, player.name]),
  ])
  runner.playersByTeam = new Map([
    [initialMatch.teamAId, initialMatch.teamA.players],
    [initialMatch.teamBId, initialMatch.teamB.players],
  ])
  } catch (error) {
    runners.delete(matchId)
    throw error
  } finally {
    if (runner.inFlight === initialLoad) runner.inFlight = null
  }
  if (runner.stopped) {
    runners.delete(matchId)
    return false
  }

  let tick
  let beginNextCycle

  const scheduleDeliveryTick = (minimumDelayMs = 0) => {
    const dueAt = runner.lastSuccessfulTickStartedAt == null
      ? clock()
      : runner.lastSuccessfulTickStartedAt + deliveryIntervalMs
    const pacingDelayMs = Math.max(0, dueAt - clock())
    const delay = Math.max(minimumDelayMs, pacingDelayMs)
    if (delay === 0) {
      void tick()
      return
    }
    runner.timer = setTimeout(() => tick(), delay)
  }

  beginNextCycle = async () => {
    if (runner.stopped || runner.busy) return
    runner.busy = true
    const operationStartedAt = clock()
    const completedAt = runner.lastCompletionAt
    let retryDelayMs = null
    try {
      const transitionedCycle = await persistNextCycle(matchId, runner.playersByTeam)
      runner.retryAttempt = 0
      if (transitionedCycle) {
        runner.waitingForNextCycle = false
        logDiagnostic({
          event: 'simulator.cycle_initialized', matchId,
          cycle: transitionedCycle,
          cycleInitializationMs: Number((clock() - operationStartedAt).toFixed(2)),
          timeSinceCompletionMs: completedAt == null ? null : Number((operationStartedAt - completedAt).toFixed(2)),
          configuredIntervalMs: matchIntervalMs,
        })
      } else {
        runner.waitingForNextCycle = false
      }
    } catch (error) {
      runner.failureSinceLastCommit = true
      retryDelayMs = scheduleRetry(runner, matchId, 'simulator.cycle_init', error)
      logSafeError(`Simulator ${matchId} cycle start failed`, error)
    } finally {
      runner.busy = false
      runner.inFlight = null
      if (!runner.stopped) {
        if (runner.waitingForNextCycle) runner.timer = setTimeout(beginNextCycle, retryDelayMs ?? matchIntervalMs)
        else scheduleDeliveryTick(retryDelayMs ?? 0)
      }
    }
  }

  tick = async () => {
    if (runner.stopped || runner.busy) return
    const startedAt = clock()
    runner.busy = true
    let result
    let succeeded = false
    let failureCode = null
    let retryDelayMs = null
    try {
      result = await persistNextDelivery(matchId, deliveryPicker, runner.playerNames, runner.playersByTeam)
      succeeded = true
      runner.retryAttempt = 0
      if (result.event) {
        runner.lastSuccessfulTickStartedAt = startedAt
        const committedAt = clock()
        const gapMs = runner.lastCommittedAt === undefined ? null : committedAt - runner.lastCommittedAt
        const previous = runner.lastCommittedMeta
        const gapPhase = previous && previous.cycle !== result.cycle
          ? 'cycle_transition'
          : previous && previous.innings !== result.innings
            ? 'innings_transition'
            : 'active_play'
        if (gapMs !== null) {
          const diagnostic = {
            event: 'simulator.delivery_gap',
            matchId,
            seq: result.seq,
            cycle: result.cycle,
            innings: result.innings,
            previousCycle: previous?.cycle ?? null,
            previousInnings: previous?.innings ?? null,
            deliveryGapMs: Number(gapMs.toFixed(2)),
            gapPhase,
            failureSinceLastCommit: runner.failureSinceLastCommit,
          }
          logDiagnostic(diagnostic)
          if (gapMs > 3_000) {
            console.warn(`Simulator ${matchId} persisted-delivery gap was ${Math.round(gapMs)}ms phase=${gapPhase} cycle=${result.cycle} innings=${result.innings} afterTransactionFailure=${runner.failureSinceLastCommit}`)
          }
        }
        runner.lastCommittedAt = committedAt
        runner.lastCommittedMeta = { cycle: result.cycle, innings: result.innings }
        runner.failureSinceLastCommit = false
        const commitAcknowledgedAtNs = monotonicNs()
        logDiagnostic({
          event: 'simulator.commit_acknowledged', matchId, seq: result.seq,
          cycle: result.cycle, innings: result.innings,
          generatedAtNs: result.generatedAtNs,
          commitAcknowledgedAtNs,
          transactionDurationMs: Number((committedAt - startedAt).toFixed(2)),
        })
        const publishStartedAt = clock()
        const publishedAtNs = monotonicNs()
        publishCommittedBall(result.event)
        if (result.inningsCompleted) {
          queueMicrotask(() => {
            try {
              Promise.resolve(runner.enqueueSummary({ matchId, cycle: result.cycle, innings: result.innings }))
                .catch((error) => logSafeError('Innings summary enqueue failed', error))
            } catch (error) {
              logSafeError('Innings summary enqueue failed', error)
            }
          })
        }
        if (result.leaderboardEvent) publishMatchEvent({ ...result.leaderboardEvent, lastSeq: result.seq })
        logDiagnostic({
          event: 'simulator.event_published', matchId, seq: result.seq,
          cycle: result.cycle, innings: result.innings, publishedAtNs,
          durationMs: Number((clock() - publishStartedAt).toFixed(2)),
        })
      }
      runner.waitingForNextCycle = result.matchCompleted
      if (result.matchCompleted) runner.lastCompletionAt = clock()
    } catch (error) {
      runner.failureSinceLastCommit = true
      failureCode = typeof error?.code === 'string' ? error.code : null
      retryDelayMs = scheduleRetry(runner, matchId, 'simulator.delivery', error)
      logSafeError(`Simulator ${matchId} tick failed`, error)
    } finally {
      const elapsed = clock() - startedAt
      logDiagnostic({
        event: 'simulator.tick', matchId,
        ...(result?.seq ? { seq: result.seq } : {}),
        ...(result?.cycle ? { cycle: result.cycle } : {}),
        ...(result?.innings ? { innings: result.innings } : {}),
        phase: failureCode
          ? 'transaction_error'
          : result?.event && result.matchCompleted
            ? 'match_completion'
            : result?.event
              ? 'active_play'
              : 'completed_state',
        success: succeeded,
        ...(failureCode ? { prismaCode: failureCode } : {}),
        durationMs: Number(elapsed.toFixed(2)),
        deliveryIntervalMs,
      })
      runner.busy = false
      runner.inFlight = null
      if (!runner.stopped) {
        if (runner.waitingForNextCycle) runner.lastCompletionAt = clock()
        if (runner.waitingForNextCycle) runner.timer = setTimeout(beginNextCycle, retryDelayMs ?? matchIntervalMs)
        else scheduleDeliveryTick(retryDelayMs ?? 0)
      }
    }
  }

  const originalTick = tick
  tick = () => {
    const operation = originalTick()
    if (runner.busy) runner.inFlight = operation
    return operation
  }
  const originalBeginNextCycle = beginNextCycle
  beginNextCycle = () => {
    const operation = originalBeginNextCycle()
    if (runner.busy) runner.inFlight = operation
    return operation
  }

  const completedInnings = initialMatch.innings?.find((innings) => innings.cycle === initialMatch.currentCycle)
  if (initialMatch.status === 'completed') {
    runner.waitingForNextCycle = true
    const completedAt = completedInnings?.completedAt ? new Date(completedInnings.completedAt).getTime() : Date.now()
    const remaining = Math.max(0, matchIntervalMs - Math.max(0, Date.now() - completedAt))
    runner.timer = setTimeout(beginNextCycle, remaining)
  } else {
    void tick()
  }
  return true
}

export async function stopSimulator(matchId = 'demo') {
  const runner = runners.get(matchId)
  if (!runner) return false
  runner.stopped = true
  clearTimeout(runner.timer)
  const inFlight = runner.inFlight
  if (inFlight) await inFlight
  if (runners.get(matchId) === runner) runners.delete(matchId)
  return true
}

export function isSimulatorRunning(matchId = 'demo') {
  return runners.has(matchId)
}

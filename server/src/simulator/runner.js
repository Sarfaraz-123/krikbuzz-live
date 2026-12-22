import { getPrismaClient } from '../db/client.js'
import { logSafeError } from '../logging.js'
import { publishBall } from '../services/ballBus.js'
import { serializeBallEvent } from '../services/ballEvent.js'
import { applyDelivery } from './scoring.js'
import { createInningsState } from './state.js'

const DELIVERY_INTERVAL_MS = 2_000
const DEFAULT_MATCH_INTERVAL_MS = 2_000
const MAX_MATCH_INTERVAL_MS = 3_000
const runners = new Map()

export function readMatchInterval(value = process.env.MATCH_INTERVAL_MS) {
  if (value === undefined || value === '') return DEFAULT_MATCH_INTERVAL_MS
  const interval = Number(value)
  if (!Number.isSafeInteger(interval) || interval < 1_000 || interval > MAX_MATCH_INTERVAL_MS) {
    throw new RangeError(`MATCH_INTERVAL_MS must be an integer between 1000 and ${MAX_MATCH_INTERVAL_MS}`)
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

async function loadPlayers(tx, teamId) {
  return tx.player.findMany({
    where: { teamId },
    orderBy: { battingOrder: 'asc' },
  })
}

async function beginInnings(tx, { match, cycle, inningsNumber, battingTeamId, bowlingTeamId, target }) {
  const battingPlayers = await loadPlayers(tx, battingTeamId)
  const bowlingPlayers = await loadPlayers(tx, bowlingTeamId)
  const innings = await tx.innings.create({
    data: {
      matchId: match.id,
      cycle,
      number: inningsNumber,
      battingTeamId,
      target,
    },
  })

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

async function persistNextDelivery(matchId, deliveryPicker) {
  const prisma = getPrismaClient()
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "Match" WHERE "id" = ${matchId} FOR UPDATE`
    const match = await tx.match.findUnique({
      where: { id: matchId },
      include: {
        teamA: { select: { id: true, name: true, code: true } },
        teamB: { select: { id: true, name: true, code: true } },
      },
    })
    if (!match) throw new Error(`Match ${matchId} does not exist; seed the demo match first`)
    if (match.status === 'completed') return { event: null, matchCompleted: true }
    const state = match.simulatorState
    if (!state || !state.inningsId) throw new Error(`Match ${matchId} has no saved simulator state`)

    const delivery = deliveryPicker()
    const score = applyDelivery(state, delivery)
    const nextPlayers = nextBattingState(state, delivery, score)
    const seq = match.lastSeq + 1
    const ball = await tx.ball.create({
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
      include: { striker: true, nonStriker: true, bowler: true },
    })

    await tx.innings.update({
      where: { id: state.inningsId },
      data: { runs: score.runs, wickets: score.wickets, legalBalls: score.legalBalls },
    })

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
      await tx.innings.update({
        where: { id: state.inningsId },
        data: { status: 'completed', result, completedAt },
      })

      if (state.inningsNumber === 1) {
        nextState = await beginInnings(tx, {
          match,
          cycle: state.cycle,
          inningsNumber: 2,
          battingTeamId: state.bowlingTeamId,
          bowlingTeamId: state.battingTeamId,
          target: score.runs + 1,
        })
      } else {
        matchCompleted = true
        matchStatus = 'completed'
      }
    }

    await tx.match.update({
      where: { id: matchId },
      data: { lastSeq: seq, currentCycle, simulatorState: nextState, status: matchStatus },
    })

    return { event: serializeBallEvent(ball, state.inningsNumber), matchCompleted }
  })
}

async function persistNextCycle(matchId) {
  const prisma = getPrismaClient()
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "Match" WHERE "id" = ${matchId} FOR UPDATE`
    const match = await tx.match.findUnique({
      where: { id: matchId },
      include: {
        teamA: { select: { id: true, name: true, code: true } },
        teamB: { select: { id: true, name: true, code: true } },
      },
    })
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
    })
    await tx.match.update({
      where: { id: matchId },
      data: { currentCycle: cycle, simulatorState, status: 'live' },
    })
    return true
  })
}

export async function startSimulator(matchId = 'demo', options = {}) {
  if (runners.has(matchId)) return false
  const matchIntervalMs = options.matchIntervalMs ?? readMatchInterval()
  if (!Number.isSafeInteger(matchIntervalMs) || matchIntervalMs < 1_000 || matchIntervalMs > MAX_MATCH_INTERVAL_MS) {
    throw new RangeError(`matchIntervalMs must be an integer between 1000 and ${MAX_MATCH_INTERVAL_MS}`)
  }
  const deliveryIntervalMs = options.deliveryIntervalMs ?? DELIVERY_INTERVAL_MS
  if (!Number.isSafeInteger(deliveryIntervalMs) || deliveryIntervalMs < 1) throw new RangeError('deliveryIntervalMs must be a positive integer')
  const deliveryPicker = options.deliveryPicker ?? pickDelivery

  const runner = { stopped: false, timer: undefined, busy: false, waitingForNextCycle: false, lastCommittedAt: undefined }
  runners.set(matchId, runner)
  let initialMatch
  try {
    initialMatch = await getPrismaClient().match.findUnique({
      where: { id: matchId },
      include: {
        innings: {
          where: { number: 2, status: 'completed' },
          orderBy: { cycle: 'desc' },
          take: 1,
          select: { cycle: true, completedAt: true },
        },
      },
    })
    if (!initialMatch?.simulatorState) throw new Error(`Match ${matchId} has no simulator state; run the seed first`)
  } catch (error) {
    runners.delete(matchId)
    throw error
  }

  let tick
  let beginNextCycle

  beginNextCycle = async () => {
    if (runner.stopped || runner.busy) return
    runner.busy = true
    try {
      const transitioned = await persistNextCycle(matchId)
      if (transitioned) {
        runner.waitingForNextCycle = false
        runner.lastCommittedAt = undefined
      } else {
        runner.waitingForNextCycle = false
      }
    } catch (error) {
      logSafeError(`Simulator ${matchId} cycle start failed`, error)
    } finally {
      runner.busy = false
      if (!runner.stopped) {
        if (runner.waitingForNextCycle) runner.timer = setTimeout(beginNextCycle, matchIntervalMs)
        else void tick()
      }
    }
  }

  tick = async () => {
    if (runner.stopped || runner.busy) return
    const startedAt = Date.now()
    runner.busy = true
    try {
      const result = await persistNextDelivery(matchId, deliveryPicker)
      if (result.event) {
        const committedAt = Date.now()
        if (runner.lastCommittedAt && committedAt - runner.lastCommittedAt > 3_000) {
          console.warn(`Simulator ${matchId} delivery gap was ${committedAt - runner.lastCommittedAt}ms`)
        }
        runner.lastCommittedAt = committedAt
        publishBall(result.event)
      }
      runner.waitingForNextCycle = result.matchCompleted
    } catch (error) {
      logSafeError(`Simulator ${matchId} tick failed`, error)
    } finally {
      runner.busy = false
      if (!runner.stopped) {
        const elapsed = Date.now() - startedAt
        const callback = runner.waitingForNextCycle ? beginNextCycle : tick
        const delay = runner.waitingForNextCycle ? matchIntervalMs : Math.max(0, deliveryIntervalMs - elapsed)
        runner.timer = setTimeout(callback, delay)
      }
    }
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

export function stopSimulator(matchId = 'demo') {
  const runner = runners.get(matchId)
  if (!runner) return false
  runner.stopped = true
  clearTimeout(runner.timer)
  runners.delete(matchId)
  return true
}

export function isSimulatorRunning(matchId = 'demo') {
  return runners.has(matchId)
}

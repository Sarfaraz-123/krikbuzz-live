import { getPrismaClient } from '../db/client.js'
import { logSafeError } from '../logging.js'
import { publishBall } from '../services/ballBus.js'
import { applyDelivery } from './scoring.js'
import { createInningsState } from './state.js'

const DELIVERY_INTERVAL_MS = 2_000
const runners = new Map()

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

function gameOverResult(state, score, match) {
  if (state.target != null && score.runs >= state.target) {
    return `Chasing team won by ${10 - score.wickets} wickets`
  }
  const defendingTeamId = state.bowlingTeamId
  return `Defending team ${defendingTeamId === match.teamAId ? 'A' : 'B'} won by ${state.target - 1 - score.runs} runs`
}

async function persistNextDelivery(matchId) {
  const prisma = getPrismaClient()
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "Match" WHERE "id" = ${matchId} FOR UPDATE`
    const match = await tx.match.findUnique({ where: { id: matchId } })
    if (!match) throw new Error(`Match ${matchId} does not exist; seed the demo match first`)
    const state = match.simulatorState
    if (!state || !state.inningsId) throw new Error(`Match ${matchId} has no saved simulator state`)

    const delivery = pickDelivery()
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
      include: { striker: true, bowler: true },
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

    if (score.inningsComplete) {
      const result = state.inningsNumber === 2 ? gameOverResult(state, score, match) : 'Innings completed'
      await tx.innings.update({
        where: { id: state.inningsId },
        data: { status: 'completed', result, completedAt: new Date() },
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
        currentCycle = state.cycle + 1
        nextState = await beginInnings(tx, {
          match,
          cycle: currentCycle,
          inningsNumber: 1,
          battingTeamId: match.teamAId,
          bowlingTeamId: match.teamBId,
          target: null,
        })
      }
    }

    await tx.match.update({
      where: { id: matchId },
      data: { lastSeq: seq, currentCycle, simulatorState: nextState, status: 'live' },
    })

    return {
      type: 'ball',
      matchId,
      seq,
      innings: state.inningsNumber,
      cycle: state.cycle,
      over: score.overNumber,
      ball: score.ballNumber,
      batsman: ball.striker.name,
      bowler: ball.bowler.name,
      batRuns: delivery.batRuns,
      extras: delivery.extras,
      extraType: delivery.extraType ?? null,
      runs: score.teamRuns,
      isLegal: delivery.isLegal,
      isWicket: delivery.isWicket,
      totalRuns: score.runs,
      totalWickets: score.wickets,
      legalBalls: score.legalBalls,
      committedAt: ball.createdAt.toISOString(),
    }
  })
}

export async function startSimulator(matchId = 'demo') {
  if (runners.has(matchId)) return false

  const runner = { stopped: false, timer: undefined, busy: false, lastCommittedAt: undefined }
  runners.set(matchId, runner)
  try {
    const match = await getPrismaClient().match.findUnique({ where: { id: matchId } })
    if (!match?.simulatorState) throw new Error(`Match ${matchId} has no simulator state; run the seed first`)
  } catch (error) {
    runners.delete(matchId)
    throw error
  }

  const tick = async () => {
    if (runner.stopped || runner.busy) return
    const startedAt = Date.now()
    runner.busy = true
    try {
      const ball = await persistNextDelivery(matchId)
      const committedAt = Date.now()
      if (runner.lastCommittedAt && committedAt - runner.lastCommittedAt > 3_000) {
        console.warn(`Simulator ${matchId} delivery gap was ${committedAt - runner.lastCommittedAt}ms`)
      }
      runner.lastCommittedAt = committedAt
      publishBall(ball)
    } catch (error) {
      logSafeError(`Simulator ${matchId} tick failed`, error)
    } finally {
      runner.busy = false
      if (!runner.stopped) {
        const elapsed = Date.now() - startedAt
        runner.timer = setTimeout(tick, Math.max(0, DELIVERY_INTERVAL_MS - elapsed))
      }
    }
  }

  void tick()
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

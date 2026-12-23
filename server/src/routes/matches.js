import { Router } from 'express'
import { requireAuth, requireRole } from '../middleware/auth.js'
import { asyncHandler, HttpError } from '../errors.js'
import { readMatchInterval, startSimulator } from '../simulator/runner.js'
import { serializeBallEvent } from '../services/ballEvent.js'
import { parseSequence } from '../services/sequence.js'

const teamSelection = { id: true, name: true, code: true }

function readSnapshot(prismaProvider, callback) {
  return prismaProvider().$transaction(callback, { isolationLevel: 'RepeatableRead' })
}

function oversFromLegalBalls(legalBalls) {
  return `${Math.floor(legalBalls / 6)}.${legalBalls % 6}`
}

function ratePerOver(runs, legalBalls) {
  return legalBalls === 0 ? 0 : Number(((runs * 6) / legalBalls).toFixed(2))
}

function formatInningsScore(innings, match) {
  const bowlingTeam = innings.battingTeamId === match.teamAId ? match.teamB : match.teamA
  return {
    id: innings.id,
    cycle: innings.cycle,
    number: innings.number,
    status: innings.status,
    battingTeam: innings.battingTeam,
    bowlingTeam: {
      id: bowlingTeam.id,
      name: bowlingTeam.name,
      code: bowlingTeam.code,
    },
    runs: innings.runs,
    wickets: innings.wickets,
    legalBalls: innings.legalBalls,
    overs: oversFromLegalBalls(innings.legalBalls),
    runRate: ratePerOver(innings.runs, innings.legalBalls),
    target: innings.target,
    result: innings.result,
    completedAt: innings.completedAt,
  }
}

function formatCycleSummary(innings, match) {
  const ordered = [...innings].sort((a, b) => a.number - b.number)
  const firstInnings = ordered.find((item) => item.number === 1)
  const finalInnings = ordered.find((item) => item.number === 2)
  if (!firstInnings || finalInnings?.status !== 'completed' || !finalInnings.result) return null
  return {
    cycle: finalInnings.cycle,
    status: 'completed',
    result: finalInnings.result,
    completedAt: finalInnings.completedAt,
    innings: ordered.map((item) => formatInningsScore(item, match)),
  }
}

function currentInningsFor(match) {
  const inCurrentCycle = match.innings.filter((innings) => innings.cycle === match.currentCycle)
  return inCurrentCycle.find((innings) => innings.status === 'live') ??
    [...inCurrentCycle].sort((a, b) => b.number - a.number)[0] ?? null
}

function formatMatch(match, includeInnings = false) {
  const current = currentInningsFor(match)
  const response = {
    id: match.id,
    status: match.status,
    currentCycle: match.currentCycle,
    lastSeq: match.lastSeq,
    createdAt: match.createdAt,
    updatedAt: match.updatedAt,
    teamA: match.teamA,
    teamB: match.teamB,
    scoreboard: current ? formatInningsScore(current, match) : null,
  }
  if (includeInnings) {
    response.innings = match.innings
      .filter((innings) => innings.cycle === match.currentCycle)
      .sort((a, b) => a.number - b.number)
      .map((innings) => formatInningsScore(innings, match))
    response.recentCycleSummaries = match.recentCycleSummaries ?? []
    const completion = response.innings.find((innings) => innings.number === 2 && innings.status === 'completed' && innings.completedAt)
    response.nextCycleAt = completion
      ? new Date(new Date(completion.completedAt).getTime() + readMatchInterval()).toISOString()
      : null
  }
  return response
}

function parseSince(value) {
  if (value === undefined) return 0
  try {
    return parseSequence(value)
  } catch {
    throw new HttpError(400, 'since must be a non-negative integer')
  }
}

function round2(value) {
  return Number(value.toFixed(2))
}

function createBattingRows(players, balls) {
  const rows = new Map(players.map((player) => [player.id, {
    player: { id: player.id, name: player.name },
    battingOrder: player.battingOrder,
    runs: 0,
    ballsFaced: 0,
    fours: 0,
    sixes: 0,
    dismissals: 0,
  }]))

  for (const ball of balls) {
    const batter = rows.get(ball.strikerId)
    if (!batter) continue
    batter.runs += ball.batRuns
    if (ball.extraType !== 'wide') batter.ballsFaced += 1
    if (ball.batRuns === 4) batter.fours += 1
    if (ball.batRuns === 6) batter.sixes += 1
    if (ball.isWicket) batter.dismissals += 1
  }

  return [...rows.values()].map((batter) => ({
    ...batter,
    strikeRate: batter.ballsFaced === 0 ? 0 : round2((batter.runs * 100) / batter.ballsFaced),
  }))
}

function createBowlingRows(players, balls) {
  const rows = new Map(players.filter((player) => player.isBowler).map((player) => [player.id, {
    player: { id: player.id, name: player.name },
    overs: 0,
    legalBalls: 0,
    runsConceded: 0,
    wickets: 0,
  }]))

  for (const ball of balls) {
    const bowler = rows.get(ball.bowlerId)
    if (!bowler) continue
    bowler.runsConceded += ball.batRuns + ball.extras
    if (ball.isLegal) bowler.legalBalls += 1
    if (ball.isWicket) bowler.wickets += 1
  }

  return [...rows.values()].map((bowler) => ({
    ...bowler,
    overs: oversFromLegalBalls(bowler.legalBalls),
    economy: ratePerOver(bowler.runsConceded, bowler.legalBalls),
  }))
}

export function createMatchRouter({ prismaProvider, simulatorStarter = startSimulator }) {
  const router = Router()

  router.get('/', asyncHandler(async (_req, res) => {
    const matches = await readSnapshot(prismaProvider, (tx) => tx.match.findMany({
      orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }],
      include: {
        teamA: { select: teamSelection },
        teamB: { select: teamSelection },
        innings: {
          orderBy: [{ cycle: 'desc' }, { number: 'desc' }],
          take: 2,
          include: { battingTeam: { select: teamSelection } },
        },
      },
    }))
    return res.json({ matches: matches.map((match) => formatMatch(match)) })
  }))

  router.get('/:id/scorecard', asyncHandler(async (req, res) => {
    const result = await readSnapshot(prismaProvider, async (tx) => {
      const match = await tx.match.findUnique({
        where: { id: req.params.id },
        include: {
          teamA: { select: { ...teamSelection, players: { orderBy: { battingOrder: 'asc' } } } },
          teamB: { select: { ...teamSelection, players: { orderBy: { battingOrder: 'asc' } } } },
        },
      })
      if (!match) throw new HttpError(404, 'Match not found')

      const innings = await tx.innings.findMany({
        where: { matchId: match.id, cycle: match.currentCycle },
        orderBy: { number: 'asc' },
        include: {
          battingTeam: { select: teamSelection },
          balls: {
            orderBy: { seq: 'asc' },
          },
        },
      })

      return { match, innings }
    })

    return res.json({
      matchId: result.match.id,
      status: result.match.status,
      cycle: result.match.currentCycle,
      lastSeq: result.match.lastSeq,
      innings: result.innings.map((innings) => {
        const battingTeam = innings.battingTeamId === result.match.teamAId ? result.match.teamA : result.match.teamB
        const bowlingTeam = innings.battingTeamId === result.match.teamAId ? result.match.teamB : result.match.teamA
        return {
          id: innings.id,
          number: innings.number,
          status: innings.status,
          battingTeam: { id: battingTeam.id, name: battingTeam.name, code: battingTeam.code },
          bowlingTeam: { id: bowlingTeam.id, name: bowlingTeam.name, code: bowlingTeam.code },
          runs: innings.runs,
          wickets: innings.wickets,
          legalBalls: innings.legalBalls,
          overs: oversFromLegalBalls(innings.legalBalls),
          runRate: ratePerOver(innings.runs, innings.legalBalls),
          target: innings.target,
          result: innings.result,
          batting: createBattingRows(battingTeam.players, innings.balls),
          bowling: createBowlingRows(bowlingTeam.players, innings.balls),
        }
      }),
    })
  }))

  router.get('/:id/balls', asyncHandler(async (req, res) => {
    const since = parseSince(req.query.since)
    const balls = await readSnapshot(prismaProvider, async (tx) => {
      const match = await tx.match.findUnique({
        where: { id: req.params.id },
        select: { id: true },
      })
      if (!match) throw new HttpError(404, 'Match not found')

      return tx.ball.findMany({
        where: { matchId: match.id, seq: { gt: since } },
        orderBy: { seq: 'asc' },
        include: {
          innings: { select: { number: true } },
          striker: { select: { id: true, name: true } },
          nonStriker: { select: { id: true, name: true } },
          bowler: { select: { id: true, name: true } },
        },
      })
    })
    return res.json({ balls: balls.map((ball) => serializeBallEvent(ball)) })
  }))

  router.get('/:id', asyncHandler(async (req, res) => {
    const result = await readSnapshot(prismaProvider, async (tx) => {
      const match = await tx.match.findUnique({
        where: { id: req.params.id },
        include: {
          teamA: { select: teamSelection },
          teamB: { select: teamSelection },
        },
      })
      if (!match) throw new HttpError(404, 'Match not found')
      const innings = await tx.innings.findMany({
        where: { matchId: match.id, cycle: { lte: match.currentCycle } },
        orderBy: [{ cycle: 'desc' }, { number: 'desc' }],
        take: 42,
        include: { battingTeam: { select: teamSelection } },
      })
      const currentInnings = innings.filter((item) => item.cycle === match.currentCycle)
      const previousByCycle = new Map()
      for (const item of innings) {
        if (item.cycle >= match.currentCycle) continue
        const cycleInnings = previousByCycle.get(item.cycle) ?? []
        cycleInnings.push(item)
        previousByCycle.set(item.cycle, cycleInnings)
      }
      const recentCycleSummaries = [...previousByCycle.values()]
        .map((cycleInnings) => formatCycleSummary(cycleInnings, match))
        .filter(Boolean)
        .sort((a, b) => b.cycle - a.cycle)
      return { ...match, innings: currentInnings, recentCycleSummaries }
    })

    return res.json(formatMatch(result, true))
  }))

  router.post('/:id/simulate', requireAuth(prismaProvider), requireRole('admin'), asyncHandler(async (req, res) => {
    const started = await simulatorStarter(req.params.id)
    if (!started) throw new HttpError(409, 'Simulator is already running')
    return res.status(202).json({ status: 'started', matchId: req.params.id })
  }))

  return router
}

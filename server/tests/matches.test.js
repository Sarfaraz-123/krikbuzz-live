import { describe, expect, it, vi } from 'vitest'
import request from 'supertest'
import { createApp } from '../src/app.js'

const date = new Date('2026-12-22T12:00:00.000Z')

function makeApp(tx) {
  const transaction = vi.fn((callback) => callback(tx))
  const app = createApp({
    prismaProvider: () => ({ $transaction: transaction }),
    simulatorStarter: vi.fn(),
  })
  return { app, transaction }
}

function team(id, name, code, players = []) {
  return { id, name, code, players }
}

function matchFixture(overrides = {}) {
  const india = team(1, 'India', 'IND')
  const australia = team(2, 'Australia', 'AUS')
  return {
    id: 'demo',
    status: 'live',
    currentCycle: 1,
    lastSeq: 2,
    createdAt: date,
    updatedAt: date,
    teamAId: india.id,
    teamBId: australia.id,
    teamA: india,
    teamB: australia,
    ...overrides,
  }
}

function inningsFixture(overrides = {}) {
  return {
    id: 10,
    matchId: 'demo',
    cycle: 1,
    number: 1,
    battingTeamId: 1,
    battingTeam: team(1, 'India', 'IND'),
    runs: 5,
    wickets: 0,
    legalBalls: 3,
    target: null,
    status: 'live',
    result: null,
    ...overrides,
  }
}

describe('match read APIs', () => {
  it('lists persisted matches and derives the live scoreboard from persisted innings', async () => {
    const match = matchFixture({
      innings: [inningsFixture()],
    })
    const tx = { match: { findMany: vi.fn().mockResolvedValue([match]) } }
    const { app, transaction } = makeApp(tx)

    const response = await request(app).get('/api/matches')

    expect(response.status).toBe(200)
    expect(response.body.matches).toHaveLength(1)
    expect(response.body.matches[0]).toMatchObject({
      id: 'demo',
      lastSeq: 2,
      teamA: { name: 'India' },
      teamB: { name: 'Australia' },
      scoreboard: {
        cycle: 1,
        number: 1,
        runs: 5,
        wickets: 0,
        legalBalls: 3,
        overs: '0.3',
        runRate: 10,
      },
    })
    expect(tx.match.findMany).toHaveBeenCalledOnce()
    expect(transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: 'RepeatableRead' })
  })

  it('returns match details with current-cycle innings and synchronization sequence', async () => {
    const match = matchFixture()
    const tx = {
      match: { findUnique: vi.fn().mockResolvedValue(match) },
      innings: { findMany: vi.fn().mockResolvedValue([inningsFixture()]) },
    }
    const { app } = makeApp(tx)

    const response = await request(app).get('/api/matches/demo')

    expect(response.status).toBe(200)
    expect(response.body).toMatchObject({
      id: 'demo',
      currentCycle: 1,
      lastSeq: 2,
      innings: [{ number: 1, runs: 5, overs: '0.3' }],
      scoreboard: { runs: 5, legalBalls: 3, runRate: 10 },
    })
    expect(tx.innings.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { matchId: 'demo', cycle: { lte: 1 } },
      orderBy: [{ cycle: 'desc' }, { number: 'desc' }],
      take: 42,
    }))
  })

  it('returns authoritative prior-cycle results and the current cycle deadline', async () => {
    const priorFirst = inningsFixture({
      id: 11, cycle: 1, number: 1, battingTeamId: 1, battingTeam: team(1, 'India', 'IND'),
      runs: 168, wickets: 7, legalBalls: 120, status: 'completed', result: 'India set a target of 169',
      completedAt: new Date('2026-12-22T11:50:00.000Z'),
    })
    const priorSecond = inningsFixture({
      id: 12, cycle: 1, number: 2, battingTeamId: 2, battingTeam: team(2, 'Australia', 'AUS'),
      runs: 151, wickets: 10, legalBalls: 114, target: 169, status: 'completed',
      result: 'India won by 17 runs', completedAt: new Date('2026-12-22T12:00:00.000Z'),
    })
    const current = inningsFixture({
      id: 21, cycle: 2, number: 1, battingTeamId: 2, battingTeam: team(2, 'Australia', 'AUS'),
      runs: 0, wickets: 0, legalBalls: 0,
    })
    const match = matchFixture({ currentCycle: 2 })
    const tx = {
      match: { findUnique: vi.fn().mockResolvedValue(match) },
      innings: { findMany: vi.fn().mockResolvedValue([current, priorSecond, priorFirst]) },
    }
    const { app } = makeApp(tx)

    const response = await request(app).get('/api/matches/demo')

    expect(response.status).toBe(200)
    expect(response.body).toMatchObject({
      currentCycle: 2,
      nextCycleAt: null,
      innings: [{ id: 21, cycle: 2, number: 1 }],
      recentCycleSummaries: [{
        cycle: 1,
        status: 'completed',
        result: 'India won by 17 runs',
        innings: [
          { number: 1, battingTeam: { code: 'IND' }, runs: 168, wickets: 7, overs: '20.0' },
          { number: 2, battingTeam: { code: 'AUS' }, runs: 151, wickets: 10, overs: '19.0' },
        ],
      }],
    })
    expect(response.body.recentCycleSummaries[0].completedAt).toBe('2026-12-22T12:00:00.000Z')
  })

  it('does not emit a partial lifecycle summary if a bounded history page splits a cycle', async () => {
    const current = inningsFixture({ id: 21, cycle: 2 })
    const onlyPreviousFinalInnings = inningsFixture({
      id: 12, cycle: 1, number: 2, battingTeamId: 2, battingTeam: team(2, 'Australia', 'AUS'),
      status: 'completed', result: 'India won by 17 runs',
    })
    const tx = {
      match: { findUnique: vi.fn().mockResolvedValue(matchFixture({ currentCycle: 2 })) },
      innings: { findMany: vi.fn().mockResolvedValue([current, onlyPreviousFinalInnings]) },
    }
    const { app } = makeApp(tx)

    const response = await request(app).get('/api/matches/demo')

    expect(response.status).toBe(200)
    expect(response.body.recentCycleSummaries).toEqual([])
  })

  it('derives the completed-cycle countdown from the persisted completion time', async () => {
    const completedAt = new Date('2026-12-22T12:00:00.000Z')
    const first = inningsFixture({ number: 1, status: 'completed', completedAt })
    const second = inningsFixture({ number: 2, battingTeamId: 2, battingTeam: team(2, 'Australia', 'AUS'),
      status: 'completed', result: 'Match tied', completedAt })
    const tx = {
      match: { findUnique: vi.fn().mockResolvedValue(matchFixture({ status: 'completed' })) },
      innings: { findMany: vi.fn().mockResolvedValue([second, first]) },
    }
    const { app } = makeApp(tx)

    const response = await request(app).get('/api/matches/demo')

    expect(response.status).toBe(200)
    expect(Date.parse(response.body.nextCycleAt) - completedAt.getTime()).toBeGreaterThanOrEqual(1_000)
    expect(Date.parse(response.body.nextCycleAt) - completedAt.getTime()).toBeLessThanOrEqual(3_000)
  })

  it('keeps a completed match on its final innings and exposes the persisted result', async () => {
    const first = inningsFixture({ cycle: 4, number: 1, battingTeamId: 1, runs: 120, wickets: 5, legalBalls: 120, status: 'completed', result: 'Innings completed' })
    const second = inningsFixture({ cycle: 4, number: 2, battingTeamId: 2, runs: 101, wickets: 3, legalBalls: 80, target: 121, status: 'completed', result: 'Australia won by 7 wickets' })
    const match = matchFixture({ status: 'completed', currentCycle: 4, lastSeq: 333 })
    const tx = {
      match: { findUnique: vi.fn().mockResolvedValue(match) },
      innings: { findMany: vi.fn().mockResolvedValue([second, first]) },
    }
    const { app } = makeApp(tx)

    const response = await request(app).get('/api/matches/demo')

    expect(response.status).toBe(200)
    expect(response.body).toMatchObject({
      status: 'completed', currentCycle: 4, lastSeq: 333,
      scoreboard: { number: 2, runs: 101, target: 121, status: 'completed', result: 'Australia won by 7 wickets' },
      innings: [{ number: 1 }, { number: 2, result: 'Australia won by 7 wickets' }],
    })
  })

  it('builds batting and bowling figures from persisted deliveries', async () => {
    const indiaPlayers = [
      { id: 11, name: 'Batter One', battingOrder: 1, isBowler: false },
      { id: 12, name: 'Batter Two', battingOrder: 2, isBowler: false },
    ]
    const australiaPlayers = [
      { id: 21, name: 'Bowler One', battingOrder: 1, isBowler: true },
      { id: 22, name: 'Bowler Two', battingOrder: 2, isBowler: false },
    ]
    const match = matchFixture({
      teamA: team(1, 'India', 'IND', indiaPlayers),
      teamB: team(2, 'Australia', 'AUS', australiaPlayers),
    })
    const innings = inningsFixture({
      balls: [
        { seq: 1, strikerId: 11, bowlerId: 21, batRuns: 4, extras: 0, extraType: null, isLegal: true, isWicket: false },
        { seq: 2, strikerId: 11, bowlerId: 21, batRuns: 0, extras: 1, extraType: 'wide', isLegal: false, isWicket: false },
        { seq: 3, strikerId: 11, bowlerId: 21, batRuns: 1, extras: 1, extraType: 'no_ball', isLegal: false, isWicket: true },
      ],
    })
    const tx = {
      match: { findUnique: vi.fn().mockResolvedValue(match) },
      innings: { findMany: vi.fn().mockResolvedValue([innings]) },
    }
    const { app } = makeApp(tx)

    const response = await request(app).get('/api/matches/demo/scorecard')

    expect(response.status).toBe(200)
    expect(response.body).toMatchObject({ matchId: 'demo', status: 'live', cycle: 1, lastSeq: 2 })
    expect(response.body.innings[0].batting[0]).toMatchObject({
      player: { name: 'Batter One' },
      runs: 5,
      ballsFaced: 2,
      fours: 1,
      dismissals: 1,
      strikeRate: 250,
    })
    expect(response.body.innings[0].bowling[0]).toMatchObject({
      player: { name: 'Bowler One' },
      legalBalls: 1,
      overs: '0.1',
      runsConceded: 7,
      wickets: 1,
      economy: 42,
    })
    expect(tx.innings.findMany).toHaveBeenCalledWith(expect.objectContaining({
      include: expect.objectContaining({ balls: { orderBy: { seq: 'asc' } } }),
    }))
  })

  it('returns ordered deliveries strictly after the requested sequence', async () => {
    const rows = [
      { matchId: 'demo', seq: 3, cycle: 1, innings: { number: 1 }, overNumber: 1, ballNumber: 3,
        striker: { id: 11, name: 'Batter' }, nonStriker: { id: 12, name: 'Partner' }, bowler: { id: 21, name: 'Bowler' },
        batRuns: 2, extras: 0, extraType: null, isLegal: true, isWicket: false, inningsRuns: 6, inningsWickets: 0,
        legalBalls: 3, createdAt: date },
      { matchId: 'demo', seq: 4, cycle: 1, innings: { number: 1 }, overNumber: 1, ballNumber: 4,
        striker: { id: 11, name: 'Batter' }, nonStriker: { id: 12, name: 'Partner' }, bowler: { id: 21, name: 'Bowler' },
        batRuns: 0, extras: 0, extraType: null, isLegal: true, isWicket: false, inningsRuns: 6, inningsWickets: 0,
        legalBalls: 4, createdAt: date },
    ]
    const tx = {
      match: { findUnique: vi.fn().mockResolvedValue({ id: 'demo' }) },
      ball: { findMany: vi.fn().mockResolvedValue(rows) },
    }
    const { app } = makeApp(tx)

    const response = await request(app).get('/api/matches/demo/balls?since=2')

    expect(response.status).toBe(200)
    expect(response.body.balls.map((ball) => ball.seq)).toEqual([3, 4])
    expect(response.body.balls[0]).toMatchObject({
      type: 'ball', matchId: 'demo', innings: 1, over: 1, ball: 3,
      batsman: { name: 'Batter' }, runs: 2, totalRuns: 6,
    })
    expect(tx.ball.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { matchId: 'demo', seq: { gt: 2 } },
      orderBy: { seq: 'asc' },
    }))
  })

  it('defaults ball retrieval to sequence zero and returns an empty list for an empty history', async () => {
    const tx = {
      match: { findUnique: vi.fn().mockResolvedValue({ id: 'demo' }) },
      ball: { findMany: vi.fn().mockResolvedValue([]) },
    }
    const { app } = makeApp(tx)

    const response = await request(app).get('/api/matches/demo/balls')

    expect(response.status).toBe(200)
    expect(response.body).toEqual({ balls: [] })
    expect(tx.ball.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { matchId: 'demo', seq: { gt: 0 } },
    }))
  })

  it.each(['-1', '1.2', 'abc', '2147483648'])('rejects invalid since value %s', async (since) => {
    const tx = { match: { findUnique: vi.fn() }, ball: { findMany: vi.fn() } }
    const { app } = makeApp(tx)

    const response = await request(app).get(`/api/matches/demo/balls?since=${since}`)

    expect(response.status).toBe(400)
    expect(response.body).toEqual({ error: 'since must be a non-negative integer' })
    expect(tx.match.findUnique).not.toHaveBeenCalled()
  })

  it('rejects repeated since parameters', async () => {
    const tx = { match: { findUnique: vi.fn() }, ball: { findMany: vi.fn() } }
    const { app } = makeApp(tx)
    const response = await request(app).get('/api/matches/demo/balls?since=1&since=2')

    expect(response.status).toBe(400)
    expect(tx.match.findUnique).not.toHaveBeenCalled()
  })

  it.each([
    ['/api/matches/missing', 'match'],
    ['/api/matches/missing/scorecard', 'match'],
    ['/api/matches/missing/balls?since=0', 'match'],
  ])('returns 404 when %s refers to a missing %s', async (path) => {
    const tx = {
      match: { findUnique: vi.fn().mockResolvedValue(null) },
      innings: { findMany: vi.fn() },
      ball: { findMany: vi.fn() },
    }
    const { app } = makeApp(tx)

    const response = await request(app).get(path)

    expect(response.status).toBe(404)
    expect(response.body).toEqual({ error: 'Match not found' })
  })

  it('turns database failures into the existing generic server error response', async () => {
    const tx = { match: { findMany: vi.fn().mockRejectedValue(new Error('private database failure')) } }
    const { app } = makeApp(tx)

    const response = await request(app).get('/api/matches')

    expect(response.status).toBe(500)
    expect(response.body).toEqual({ error: 'Internal server error' })
    expect(JSON.stringify(response.body)).not.toContain('private database failure')
  })
})

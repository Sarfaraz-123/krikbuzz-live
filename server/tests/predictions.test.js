import { afterEach, describe, expect, it, vi } from 'vitest'
import request from 'supertest'
import jwt from 'jsonwebtoken'
import { createApp } from '../src/app.js'
import { formatPredictionHistory, settleOverPredictions } from '../src/services/predictions.js'

const secret = 'prediction-tests-secret-with-more-than-32-characters'

function makePredictionApp({ match = null, innings = null, startedBall = null, createError = null } = {}) {
  process.env.JWT_SECRET = secret
  const user = { id: 7, role: 'fan' }
  const tx = {
    $queryRaw: vi.fn().mockResolvedValue(match ? [match] : []),
    innings: { findUnique: vi.fn().mockResolvedValue(innings) },
    ball: { findFirst: vi.fn().mockResolvedValue(startedBall) },
    prediction: {
      create: vi.fn().mockImplementation(async (args) => {
        if (createError) throw createError
        return { id: 31, points: 0, settledAt: null, ...args.data }
      }),
    },
  }
  const prisma = {
    user: { findUnique: vi.fn().mockResolvedValue(user) },
    $transaction: vi.fn((callback) => callback(tx)),
    $queryRaw: tx.$queryRaw,
  }
  const app = createApp({ prismaProvider: () => prisma, simulatorStarter: vi.fn() })
  const token = jwt.sign({ sub: String(user.id) }, secret, { expiresIn: '1h' })
  return { app, tx, token }
}

const liveMatch = {
  id: 'demo', currentCycle: 4, status: 'live',
  simulatorState: { cycle: 4, inningsNumber: 1, inningsId: 40, legalBalls: 12 },
}
const liveInnings = { id: 40, matchId: 'demo', cycle: 4, number: 1, status: 'live' }

describe('prediction submission API', () => {
  afterEach(() => vi.restoreAllMocks())

  it('requires authentication and validates the exact request contract', async () => {
    const { app, token, tx } = makePredictionApp({ match: liveMatch, innings: liveInnings })
    const anonymous = await request(app).post('/api/matches/demo/predictions').send({ innings: 1, over: 3, bucket: '0-5' })
    expect(anonymous.status).toBe(401)
    const invalid = await request(app).post('/api/matches/demo/predictions')
      .set('Authorization', `Bearer ${token}`).send({ innings: 1, over: 3, bucket: '5-10' })
    expect(invalid.status).toBe(400)
    expect(tx.prediction.create).not.toHaveBeenCalled()
  })

  it('accepts one prediction for the next over and persists the mapped bucket', async () => {
    // 12 legal balls means over 3 is currently open; no delivery in it yet.
    const { app, token, tx } = makePredictionApp({ match: liveMatch, innings: liveInnings })
    const response = await request(app).post('/api/matches/demo/predictions')
      .set('Authorization', `Bearer ${token}`).send({ innings: 1, over: 3, bucket: '6-10' })
    expect(response.status).toBe(201)
    expect(response.body).toEqual({ prediction: {
      id: 31, innings: 1, over: 3, bucket: '6-10', points: 0, settled: false,
    } })
    expect(tx.prediction.create).toHaveBeenCalledWith(expect.objectContaining({
      data: { userId: 7, inningsId: 40, overNumber: 3, bucket: 'six_to_ten' },
    }))
  })

  it('locks a prediction once the target over has started, including on an illegal delivery', async () => {
    const { app, token, tx } = makePredictionApp({
      match: liveMatch, innings: liveInnings, startedBall: { id: 55 },
    })
    const response = await request(app).post('/api/matches/demo/predictions')
      .set('Authorization', `Bearer ${token}`).send({ innings: 1, over: 3, bucket: '0-5' })
    expect(response.status).toBe(409)
    expect(tx.prediction.create).not.toHaveBeenCalled()
  })

  it('rejects predictions for another innings, a missing match, and a duplicate user/over', async () => {
    const wrongInnings = makePredictionApp({
      match: liveMatch, innings: { ...liveInnings, number: 2 },
    })
    const stale = await request(wrongInnings.app).post('/api/matches/demo/predictions')
      .set('Authorization', `Bearer ${wrongInnings.token}`).send({ innings: 1, over: 3, bucket: '11+' })
    expect(stale.status).toBe(409)

    const missing = makePredictionApp()
    const notFound = await request(missing.app).post('/api/matches/demo/predictions')
      .set('Authorization', `Bearer ${missing.token}`).send({ innings: 1, over: 1, bucket: '0-5' })
    expect(notFound.status).toBe(404)

    const duplicate = makePredictionApp({ match: liveMatch, innings: liveInnings,
      createError: Object.assign(new Error('unique constraint'), { code: 'P2002' }) })
    const conflict = await request(duplicate.app).post('/api/matches/demo/predictions')
      .set('Authorization', `Bearer ${duplicate.token}`).send({ innings: 1, over: 3, bucket: '0-5' })
    expect(conflict.status).toBe(409)
    expect(conflict.body.error).toMatch(/already exists/)
  })
})

describe('prediction settlement', () => {
  it('scores persisted over runs once and closes unused future predictions at innings end', async () => {
    const tx = {
      ball: { aggregate: vi.fn().mockResolvedValue({ _sum: { batRuns: 8, extras: 2 } }) },
      $queryRaw: vi.fn().mockResolvedValue([{ id: 1 }]),
      prediction: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
    }
    await settleOverPredictions(tx, { inningsId: 40, overNumber: 3, inningsComplete: true })

    expect(tx.ball.aggregate).toHaveBeenCalledWith({
      where: { inningsId: 40, overNumber: 3 }, _sum: { batRuns: true, extras: true },
    })
    const [query, ...values] = tx.$queryRaw.mock.calls[0]
    expect(query.join('')).toContain('"settledAt" IS NULL')
    // 10 runs is the middle bucket: exact 10, adjacent 3, distant 0.
    expect(values).toEqual([3, 10, 3, new Date(values[3]), 40, 3])
    expect(tx.prediction.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { inningsId: 40, settledAt: null }, data: { points: 0, settledAt: expect.any(Date) },
    }))
  })

  it('settles ordinary over boundaries without closing later innings predictions', async () => {
    const tx = {
      ball: { aggregate: vi.fn().mockResolvedValue({ _sum: { batRuns: 4, extras: 0 } }) },
      $queryRaw: vi.fn().mockResolvedValue([]),
      prediction: { updateMany: vi.fn() },
    }
    await settleOverPredictions(tx, { inningsId: 41, overNumber: 1 })
    expect(tx.$queryRaw).toHaveBeenCalledOnce()
    expect(tx.prediction.updateMany).not.toHaveBeenCalled()
  })

  it('returns a committed leaderboard snapshot after points have been persisted', async () => {
    const tx = {
      ball: { aggregate: vi.fn().mockResolvedValue({ _sum: { batRuns: 6, extras: 0 } }) },
      $queryRaw: vi.fn()
        .mockResolvedValueOnce([{ id: 18, userId: 7, points: 10 }])
        .mockResolvedValueOnce([
          { matchId: 'demo', userId: 7, name: 'Fan A', points: 10, predictionCount: 1, rank: 1 },
          { matchId: 'demo', userId: 8, name: 'Fan B', points: 10, predictionCount: 1, rank: 1 },
        ]),
      prediction: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
    }
    const result = await settleOverPredictions(tx, {
      matchId: 'demo', inningsId: 40, cycle: 3, innings: 1, overNumber: 2,
    })
    expect(result).toMatchObject({ settledCount: 1, leaderboard: {
      type: 'leaderboard_update', matchId: 'demo', cycle: 3, innings: 1, over: 2,
      leaderboard: [
        { rank: 1, user: { id: 7, name: 'Fan A' }, points: 10 },
        { rank: 1, user: { id: 8, name: 'Fan B' }, points: 10 },
      ],
    } })
    expect(tx.$queryRaw).toHaveBeenCalledTimes(2)
  })
})

describe('prediction history and leaderboard APIs', () => {
  afterEach(() => vi.restoreAllMocks())

  it('returns the authenticated user’s pending and settled predictions with actual over results', async () => {
    const { app, token, tx } = makePredictionApp()
    tx.$queryRaw.mockResolvedValue([
      {
        matchId: 'demo', predictionId: 12, cycle: 4, innings: 1, overNumber: 3,
        bucket: '6-10', points: 10, createdAt: new Date('2026-12-23T10:00:00Z'),
        settledAt: new Date('2026-12-23T10:02:00Z'), deliveryCount: 6, actualRuns: 6,
      },
      {
        matchId: 'demo', predictionId: 13, cycle: 4, innings: 1, overNumber: 4,
        bucket: '11+', points: 0, createdAt: new Date('2026-12-23T10:03:00Z'),
        settledAt: null, deliveryCount: 0, actualRuns: 0,
      },
    ])
    const response = await request(app).get('/api/matches/demo/predictions')
      .set('Authorization', `Bearer ${token}`)
    expect(response.status).toBe(200)
    expect(response.body.predictions).toMatchObject([
      { id: 12, innings: 1, cycle: 4, over: 3, bucket: '6-10', status: 'settled', actual: { runs: 6, bucket: '6-10' }, points: 10 },
      { id: 13, innings: 1, cycle: 4, over: 4, bucket: '11+', status: 'pending', actual: null, points: 0 },
    ])
    expect(formatPredictionHistory([{ matchId: 'demo', predictionId: null }])).toEqual([])
  })

  it('returns match-scoped competition ranks, preserving equal ranks for ties', async () => {
    const { app, tx } = makePredictionApp()
    tx.$queryRaw.mockResolvedValue([
      { matchId: 'demo', userId: 7, name: 'Fan A', points: 20, predictionCount: 3, rank: 1 },
      { matchId: 'demo', userId: 8, name: 'Fan B', points: 20, predictionCount: 4, rank: 1 },
      { matchId: 'demo', userId: 9, name: 'Fan C', points: 10, predictionCount: 2, rank: 3 },
    ])
    const response = await request(app).get('/api/matches/demo/leaderboard')
    expect(response.status).toBe(200)
    expect(response.body).toEqual({ matchId: 'demo', leaderboard: [
      { rank: 1, user: { id: 7, name: 'Fan A' }, points: 20, predictions: 3 },
      { rank: 1, user: { id: 8, name: 'Fan B' }, points: 20, predictions: 4 },
      { rank: 3, user: { id: 9, name: 'Fan C' }, points: 10, predictions: 2 },
    ] })
    expect(tx.$queryRaw).toHaveBeenCalledOnce()
  })
})

import { afterEach, describe, expect, it, vi } from 'vitest'

const { getPrismaClient } = vi.hoisted(() => ({ getPrismaClient: vi.fn() }))
vi.mock('../src/db/client.js', () => ({ getPrismaClient }))

const { readDeliveryInterval, readMatchInterval, startSimulator, stopSimulator } = await import('../src/simulator/runner.js')
const { subscribeToBalls, subscribeToMatchEvents } = await import('../src/services/ballBus.js')

afterEach(async () => {
  await stopSimulator('demo')
  vi.clearAllMocks()
  vi.useRealTimers()
})

describe('simulator delivery publication', () => {
  it('uses the cadence-safe inter-match interval and validates configured limits', () => {
    expect(readMatchInterval('')).toBe(500)
    expect(readMatchInterval('500')).toBe(500)
    expect(readMatchInterval('1000')).toBe(1_000)
    expect(readMatchInterval('3000')).toBe(3_000)
    expect(() => readMatchInterval('499')).toThrow('between 500 and 3000')
    expect(() => readMatchInterval('3001')).toThrow('between 500 and 3000')
  })

  it('defaults delivery scheduling to 2000ms and validates configured cadence', () => {
    expect(readDeliveryInterval('')).toBe(2_000)
    expect(readDeliveryInterval('2000')).toBe(2_000)
    expect(readDeliveryInterval('3000')).toBe(3_000)
    expect(() => readDeliveryInterval('499')).toThrow('between 500 and 3000')
    expect(() => readDeliveryInterval('3001')).toThrow('between 500 and 3000')
  })

  it('accounts for transaction work in the elapsed-time active tick schedule', async () => {
    vi.useFakeTimers()
    const simulatorState = {
      cycle: 1, inningsNumber: 1, inningsId: 10, battingTeamId: 1, bowlingTeamId: 2,
      target: null, runs: 0, wickets: 0, legalBalls: 0,
      strikerId: 11, nonStrikerId: 12, bowlerId: 21,
      batterIds: [11, 12], bowlerIds: [21], nextBatterIndex: 2, bowlerIndex: 0,
    }
    const match = {
      id: 'demo', status: 'live', currentCycle: 1, lastSeq: 0, teamAId: 1, teamBId: 2,
      teamA: { players: [{ id: 11, name: 'Batter', battingOrder: 1, isBowler: true }, { id: 12, name: 'Partner', battingOrder: 2, isBowler: false }] },
      teamB: { players: [{ id: 21, name: 'Bowler', battingOrder: 1, isBowler: true }] },
      simulatorState,
    }
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([{
        id: 'demo', teamAId: 1, teamBId: 2, currentCycle: 1, lastSeq: 0, status: 'live',
        simulatorState, teamAName: 'India', teamBName: 'Australia',
      }]),
      ball: { create: vi.fn().mockImplementation(async ({ data }) => ({
        ...data, id: 1, createdAt: new Date('2026-12-24T06:00:00.000Z'),
        striker: { id: data.strikerId, name: 'Batter' }, nonStriker: { id: data.nonStrikerId, name: 'Partner' }, bowler: { id: data.bowlerId, name: 'Bowler' },
      })) },
      innings: { update: vi.fn().mockResolvedValue(undefined) },
      match: { update: vi.fn().mockResolvedValue(undefined) },
    }
    const starts = []
    const prisma = {
      match: { findUnique: vi.fn().mockResolvedValue(match) },
      $transaction: vi.fn(async (callback) => {
        starts.push(Date.now())
        const result = await callback(tx)
        if (starts.length === 1) await new Promise((resolve) => setTimeout(resolve, 250))
        return result
      }),
    }
    getPrismaClient.mockReturnValue(prisma)
    await startSimulator('demo', { deliveryIntervalMs: 1_000, clock: () => Date.now() })
    for (let index = 0; index < 12; index += 1) await Promise.resolve()
    expect(starts).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(249)
    expect(prisma.$transaction).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(prisma.$transaction).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(749)
    expect(prisma.$transaction).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(prisma.$transaction).toHaveBeenCalledTimes(2)
    expect(starts[1] - starts[0]).toBe(1_000)
    await stopSimulator('demo')
  })

  it('publishes the shared ball event only after the database transaction resolves', async () => {
    let transactionCommitted = false
    const simulatorState = {
      cycle: 1,
      inningsNumber: 1,
      inningsId: 10,
      battingTeamId: 1,
      bowlingTeamId: 2,
      target: null,
      runs: 0,
      wickets: 0,
      legalBalls: 0,
      strikerId: 11,
      nonStrikerId: 12,
      bowlerId: 21,
      batterIds: [11, 12, 13],
      bowlerIds: [21],
      nextBatterIndex: 2,
      bowlerIndex: 0,
    }
    const match = {
      id: 'demo',
      teamAId: 1,
      teamBId: 2,
      teamA: { players: [{ id: 11, name: 'Batter' }, { id: 12, name: 'Partner' }] },
      teamB: { players: [{ id: 21, name: 'Bowler' }] },
      lastSeq: 12,
      simulatorState,
    }
    const tx = {
      $queryRaw: vi.fn().mockImplementation(async () => [{
        id: 'demo', teamAId: 1, teamBId: 2, currentCycle: 1, lastSeq: 12, status: 'live',
        simulatorState, teamAName: 'India', teamBName: 'Australia',
      }]),
      match: {
        findUnique: vi.fn().mockResolvedValue(match),
        update: vi.fn().mockResolvedValue(undefined),
      },
      ball: {
        create: vi.fn().mockImplementation(async ({ data }) => ({
          ...data,
          id: 99,
          createdAt: new Date('2026-12-22T12:00:00.000Z'),
          striker: { id: data.strikerId, name: 'Batter' },
          nonStriker: { id: data.nonStrikerId, name: 'Partner' },
          bowler: { id: data.bowlerId, name: 'Bowler' },
        })),
      },
      innings: { update: vi.fn().mockResolvedValue(undefined) },
    }
    const prisma = {
      match: { findUnique: vi.fn().mockResolvedValue(match) },
      $transaction: vi.fn(async (callback) => {
        const result = await callback(tx)
        await new Promise((resolve) => setTimeout(resolve, 5))
        transactionCommitted = true
        return result
      }),
    }
    getPrismaClient.mockReturnValue(prisma)

    let unsubscribe
    const publishedPromise = new Promise((resolve) => {
      unsubscribe = subscribeToBalls((event) => resolve({ event, transactionCommitted }))
    })

    await expect(startSimulator('demo')).resolves.toBe(true)
    const { event, transactionCommitted: committedAtPublish } = await publishedPromise
    unsubscribe()

    expect(committedAtPublish).toBe(true)
    expect(event).toMatchObject({
      type: 'ball',
      matchId: 'demo',
      seq: 13,
      cycle: 1,
      innings: 1,
      batsman: { id: 11, name: 'Batter' },
      nonStriker: { id: 12, name: 'Partner' },
      bowler: { id: 21, name: 'Bowler' },
    })
    expect(prisma.$transaction).toHaveBeenCalledOnce()
  })

  it('backs off transient transaction failures and resumes from the persisted sequence without overlap', async () => {
    vi.useFakeTimers()
    const simulatorState = {
      cycle: 3, inningsNumber: 1, inningsId: 30, battingTeamId: 1, bowlingTeamId: 2,
      target: null, runs: 4, wickets: 0, legalBalls: 2,
      strikerId: 11, nonStrikerId: 12, bowlerId: 21,
      batterIds: [11, 12], bowlerIds: [21], nextBatterIndex: 2, bowlerIndex: 0,
    }
    const match = {
      id: 'demo', status: 'live', currentCycle: 3, lastSeq: 40,
      teamAId: 1, teamBId: 2,
      teamA: { players: [{ id: 11, name: 'Batter' }, { id: 12, name: 'Partner' }] },
      teamB: { players: [{ id: 21, name: 'Bowler' }] },
      simulatorState,
    }
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([{
        id: 'demo', teamAId: 1, teamBId: 2, currentCycle: 3, lastSeq: 40, status: 'live',
        simulatorState, teamAName: 'India', teamBName: 'Australia',
      }]),
      ball: { create: vi.fn().mockImplementation(async ({ data }) => ({
        ...data,
        createdAt: new Date('2026-12-23T00:00:00.000Z'),
        striker: { id: data.strikerId, name: 'Batter' },
        nonStriker: { id: data.nonStrikerId, name: 'Partner' },
        bowler: { id: data.bowlerId, name: 'Bowler' },
      })) },
      innings: { update: vi.fn().mockResolvedValue(undefined) },
      match: { update: vi.fn().mockResolvedValue(undefined) },
    }
    let transactionCalls = 0
    let activeTransactions = 0
    let maxActiveTransactions = 0
    const prisma = {
      match: { findUnique: vi.fn().mockResolvedValue({
        ...match,
        teamA: { players: [{ id: 11, name: 'Batter', battingOrder: 1, isBowler: true }, { id: 12, name: 'Partner', battingOrder: 2, isBowler: false }] },
        teamB: { players: [{ id: 21, name: 'Bowler', battingOrder: 1, isBowler: true }] },
      }) },
      $transaction: vi.fn(async (callback) => {
        transactionCalls += 1
        if (transactionCalls <= 2) {
          const error = new Error('transient database failure')
          error.code = transactionCalls === 1 ? 'P2028' : 'ENETUNREACH'
          throw error
        }
        activeTransactions += 1
        maxActiveTransactions = Math.max(maxActiveTransactions, activeTransactions)
        try {
          return await callback(tx)
        } finally {
          activeTransactions -= 1
        }
      }),
    }
    getPrismaClient.mockReturnValue(prisma)

    const events = []
    const unsubscribe = subscribeToBalls((event) => events.push(event))
    await expect(startSimulator('demo', {
      deliveryIntervalMs: 1,
      clock: () => Date.now(),
      deliveryPicker: () => ({ batRuns: 1, extras: 0, isLegal: true, isWicket: false }),
    })).resolves.toBe(true)
    for (let i = 0; i < 8; i += 1) await Promise.resolve()
    expect(transactionCalls).toBe(1)
    await vi.advanceTimersByTimeAsync(999)
    expect(transactionCalls).toBe(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(transactionCalls).toBe(2)
    await vi.advanceTimersByTimeAsync(1_999)
    expect(transactionCalls).toBe(2)
    await vi.advanceTimersByTimeAsync(1)
    for (let i = 0; i < 8; i += 1) await Promise.resolve()

    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ seq: 41, cycle: 3, innings: 1, totalRuns: 5 })
    expect(transactionCalls).toBe(3)
    expect(maxActiveTransactions).toBe(1)
    unsubscribe()
  })

  it('waits for an in-flight delivery transaction on shutdown and schedules no later ticks', async () => {
    vi.useFakeTimers()
    let releaseTransaction
    const transactionPending = new Promise((resolve) => { releaseTransaction = resolve })
    const match = {
      id: 'demo', status: 'live', currentCycle: 1, lastSeq: 0,
      teamA: { players: [{ id: 11, name: 'India Batter' }] },
      teamB: { players: [{ id: 21, name: 'Australia Bowler' }] },
      simulatorState: { cycle: 1, inningsId: 10 }, innings: [],
    }
    const prisma = {
      match: { findUnique: vi.fn().mockResolvedValue(match) },
      $transaction: vi.fn(() => transactionPending),
    }
    getPrismaClient.mockReturnValue(prisma)

    await expect(startSimulator('demo', { deliveryIntervalMs: 10, clock: () => Date.now() })).resolves.toBe(true)
    expect(prisma.$transaction).toHaveBeenCalledOnce()

    let stopCompleted = false
    const stopPromise = stopSimulator('demo').then(() => { stopCompleted = true })
    await Promise.resolve()
    expect(stopCompleted).toBe(false)

    releaseTransaction({ event: null, matchCompleted: false })
    await stopPromise
    await vi.advanceTimersByTimeAsync(100)

    expect(stopCompleted).toBe(true)
    expect(prisma.$transaction).toHaveBeenCalledOnce()
  })

  it('persists the final result, holds the completed cycle, then starts the next cycle without resetting seq', async () => {
    vi.useFakeTimers()
    const simulatorState = {
      cycle: 1,
      inningsNumber: 2,
      inningsId: 20,
      battingTeamId: 2,
      bowlingTeamId: 1,
      target: 10,
      runs: 9,
      wickets: 0,
      legalBalls: 119,
      strikerId: 21,
      nonStrikerId: 22,
      bowlerId: 11,
      batterIds: [21, 22, 23],
      bowlerIds: [11],
      nextBatterIndex: 2,
      bowlerIndex: 0,
    }
    const match = {
      id: 'demo', status: 'live', currentCycle: 1, lastSeq: 9,
      teamAId: 1, teamBId: 2,
      teamA: { id: 1, name: 'India', code: 'IND', players: [{ id: 11, name: 'India Batter', battingOrder: 1, isBowler: true }, { id: 12, name: 'India Partner', battingOrder: 2, isBowler: true }] },
      teamB: { id: 2, name: 'Australia', code: 'AUS', players: [{ id: 21, name: 'Australia Batter', battingOrder: 1, isBowler: true }, { id: 22, name: 'Australia Partner', battingOrder: 2, isBowler: false }] },
      simulatorState,
      innings: [],
    }
    const inningsUpdates = []
    const tx = {
      $queryRaw: vi.fn().mockImplementation(async (strings) => {
        if (strings.join('').includes('UPDATE "Prediction"')) return [{ id: 19, userId: 9, points: 10 }]
        if (strings.join('').includes('WITH totals')) return [{
          matchId: 'demo', userId: 9, name: 'Fan', points: 10, predictionCount: 1, rank: 1,
        }]
        return [{
          id: 'demo', teamAId: 1, teamBId: 2, currentCycle: match.currentCycle, lastSeq: match.lastSeq,
          status: match.status, simulatorState: match.simulatorState,
          teamAName: 'India', teamBName: 'Australia',
        }]
      }),
      match: {
        findUnique: vi.fn().mockImplementation(async () => match),
        update: vi.fn().mockImplementation(async ({ data }) => Object.assign(match, data)),
      },
      innings: {
        update: vi.fn().mockImplementation(async ({ data }) => { inningsUpdates.push(data) }),
        create: vi.fn().mockImplementation(async ({ data }) => ({ id: 30, ...data })),
      },
      player: {
        findMany: vi.fn().mockImplementation(async ({ where }) => where.teamId === 1
          ? [{ id: 11, battingOrder: 1, isBowler: true }, { id: 12, battingOrder: 2, isBowler: true }]
          : [{ id: 21, battingOrder: 1, isBowler: true }, { id: 22, battingOrder: 2, isBowler: false }]),
      },
      ball: {
        aggregate: vi.fn().mockResolvedValue({ _sum: { batRuns: 1, extras: 0 } }),
        create: vi.fn().mockImplementation(async ({ data }) => ({
          ...data,
          createdAt: new Date('2026-12-23T00:00:00.000Z'),
          striker: { id: data.strikerId, name: `Player ${data.strikerId}` },
          nonStriker: { id: data.nonStrikerId, name: `Player ${data.nonStrikerId}` },
          bowler: { id: data.bowlerId, name: `Player ${data.bowlerId}` },
        })),
      },
      prediction: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
    }
    const prisma = {
      match: { findUnique: vi.fn().mockResolvedValue(match) },
      $transaction: vi.fn((callback) => callback(tx)),
    }
    getPrismaClient.mockReturnValue(prisma)
    const events = []
    const summaries = []
    let resolveFirstEvent
    const firstEvent = new Promise((resolve) => { resolveFirstEvent = resolve })
    const unsubscribe = subscribeToBalls((event) => {
      events.push(event)
      if (events.length === 1) resolveFirstEvent(event)
    })
    const leaderboardEvents = []
    let resolveLeaderboard
    const firstLeaderboard = new Promise((resolve) => { resolveLeaderboard = resolve })
    const unsubscribeLeaderboard = subscribeToMatchEvents((event) => {
      leaderboardEvents.push(event)
      resolveLeaderboard(event)
    })

    await expect(startSimulator('demo', {
      matchIntervalMs: 2_000,
      deliveryIntervalMs: 1_000,
      clock: () => Date.now(),
      enqueueSummary: (job) => summaries.push({ job, publishedBallCount: events.length }),
      deliveryPicker: () => ({ batRuns: 1, extras: 0, isLegal: true, isWicket: false }),
    })).resolves.toBe(true)
    await firstEvent
    await firstLeaderboard
    await vi.runAllTicks()

    expect(events[0]).toMatchObject({ seq: 10, cycle: 1, innings: 2, totalRuns: 10 })
    expect(summaries).toEqual([{ job: { matchId: 'demo', cycle: 1, innings: 2 }, publishedBallCount: 1 }])
    expect(match).toMatchObject({ status: 'completed', currentCycle: 1, lastSeq: 10 })
    expect(inningsUpdates.at(-1)).toMatchObject({ status: 'completed', result: 'Australia won by 10 wickets' })
    expect(tx.ball.aggregate).toHaveBeenCalledWith({
      where: { inningsId: 20, overNumber: 20 }, _sum: { batRuns: true, extras: true },
    })
    expect(tx.$queryRaw.mock.calls.some(([strings]) => strings.join('').includes('UPDATE "Prediction"'))).toBe(true)
    expect(leaderboardEvents[0]).toMatchObject({
      type: 'leaderboard_update', matchId: 'demo', cycle: 1, innings: 2, over: 20,
      leaderboard: [{ rank: 1, user: { id: 9, name: 'Fan' }, points: 10 }],
    })
    expect(tx.innings.create).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(1_999)
    expect(events).toHaveLength(1)
    expect(match).toMatchObject({ status: 'completed', currentCycle: 1, lastSeq: 10 })

    let resolveSecondEvent
    const secondEvent = new Promise((resolve) => { resolveSecondEvent = resolve })
    const secondUnsubscribe = subscribeToBalls((event) => {
      if (event.seq === 11) {
        secondUnsubscribe()
        resolveSecondEvent(event)
      }
    })
    await vi.advanceTimersByTimeAsync(1)
    await secondEvent
    expect(events[1]).toMatchObject({ seq: 11, cycle: 2, innings: 1, totalRuns: 1 })
    expect(match).toMatchObject({ status: 'live', currentCycle: 2, lastSeq: 11 })
    expect(match.simulatorState).toMatchObject({ cycle: 2, inningsNumber: 1, runs: 1, wickets: 0, legalBalls: 1 })

    unsubscribe()
    unsubscribeLeaderboard()
  })
})

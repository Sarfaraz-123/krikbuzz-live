import { afterEach, describe, expect, it, vi } from 'vitest'

const { getPrismaClient } = vi.hoisted(() => ({ getPrismaClient: vi.fn() }))
vi.mock('../src/db/client.js', () => ({ getPrismaClient }))

const { readDeliveryInterval, startSimulator, stopSimulator } = await import('../src/simulator/runner.js')
const { subscribeToBalls, subscribeToMatchEvents } = await import('../src/services/ballBus.js')
const { createCommentaryQueue } = await import('../src/services/commentaryQueue.js')

// Model the two SQL results while leaving the transaction boundary under the
// test's control. Keep a copy of every write so rollback can be simulated.
function deliveryTx(match) {
  const writes = []
  const tx = {
    writes,
    ball: { findUnique: vi.fn() },
    match: { update: vi.fn(async ({ data }) => Object.assign(match, data)) },
    innings: { create: vi.fn(async ({ data }) => ({ id: 30, ...data })) },
    $queryRaw: vi.fn(async (strings, ...values) => {
      const sql = strings.join('?')
      if (!sql.includes('INSERT INTO "Ball"') && sql.includes('FOR UPDATE OF m')) return [{
        ...match, currentCycle: match.currentCycle ?? match.simulatorState.cycle,
        teamAName: 'India', teamBName: 'Australia',
      }]
      if (!sql.includes('INSERT INTO "Ball"')) throw new Error('Unexpected statement')
      const state = JSON.parse(values.findLast((value) => typeof value === 'string' && value.startsWith('{')))
      const saved = {
        id: 100 + writes.length, createdAt: new Date('2026-12-24T06:00:00.000Z'),
        settled: values.some((value) => value?.sql?.includes('UPDATE "Prediction"')),
      }
      writes.push({ sql, values, state, saved })
      match.lastSeq++
      match.status = values.includes('completed') && state.inningsNumber === 2 ? 'completed' : 'live'
      match.simulatorState = state
      return [saved]
    }),
  }
  return tx
}

afterEach(async () => {
  await stopSimulator('demo')
  vi.clearAllMocks()
  vi.useRealTimers()
})

describe('simulator delivery publication', () => {
  it('commits and publishes the next score while a complete commentary batch is stalled', async () => {
    vi.useFakeTimers()
    const match = {
      id: 'demo', status: 'live', currentCycle: 1, lastSeq: 0, teamAId: 1, teamBId: 2,
      teamA: { players: [{ id: 11, name: 'Batter' }, { id: 12, name: 'Partner' }] },
      teamB: { players: [{ id: 21, name: 'Bowler' }] },
      simulatorState: {
        cycle: 1, inningsNumber: 1, inningsId: 10, battingTeamId: 1, bowlingTeamId: 2,
        runs: 0, wickets: 0, legalBalls: 0, strikerId: 11, nonStrikerId: 12, bowlerId: 21,
        batterIds: [11, 12], bowlerIds: [21], nextBatterIndex: 2, bowlerIndex: 0,
      },
    }
    const tx = deliveryTx(match)
    getPrismaClient.mockReturnValue({ match: { findUnique: async () => match }, $transaction: (work) => work(tx), $queryRaw: tx.$queryRaw })
    const stalled = Promise.withResolvers()
    const ai = { generateText: vi.fn(() => stalled.promise) }
    const queue = createCommentaryQueue({ env: {}, ai, publish: vi.fn() })
    const scores = []
    const unsubscribe = subscribeToBalls((event) => scores.push([event.seq, Date.now()]))
    try {
      await startSimulator('demo', {
        clock: () => Date.now(), deliveryIntervalMs: 2000, enqueueCommentary: queue.enqueue,
        deliveryPicker: () => ({ batRuns: 1, extras: 0, isWicket: false, isLegal: true }),
      })
      await vi.advanceTimersByTimeAsync(6000)
      expect(ai.generateText).toHaveBeenCalledOnce()
      expect(queue.getStats()).toMatchObject({ inFlight: 4, queued: 0 })
      await vi.advanceTimersByTimeAsync(2000)
      expect(scores.map(([seq]) => seq)).toEqual([1, 2, 3, 4, 5])
      expect(scores[4][1] - scores[3][1]).toBe(2000)
      expect(tx.writes).toHaveLength(5)
      expect(queue.getStats()).toMatchObject({ inFlight: 4, queued: 1, fallback: 0 })
      stalled.resolve({ ok: false, reason: 'timeout' })
      await vi.advanceTimersByTimeAsync(1)
      // The old four-ball batch's deadline cannot force ball five out early.
      expect(queue.getStats()).toMatchObject({ inFlight: 0, queued: 1, fallback: 4 })
      expect(ai.generateText).toHaveBeenCalledOnce()
    } finally {
      unsubscribe()
      stalled.resolve({ ok: false, reason: 'timeout' })
      await stopSimulator('demo')
      await queue.flush()
    }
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
    const tx = deliveryTx(match)
    const starts = []
    const prisma = {
      match: { findUnique: vi.fn().mockResolvedValue(match) },
      $queryRaw: vi.fn((...args) => {
        starts.push(Date.now())
        return tx.$queryRaw(...args)
      }),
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
    expect(prisma.$transaction).toHaveBeenCalledOnce()
    expect(prisma.$queryRaw).toHaveBeenCalledOnce()
    expect(tx.writes[1].sql).toContain('FOR UPDATE OF m')
    expect(tx.writes[1].sql).toContain('m."simulatorState" = ?::jsonb')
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
    const tx = deliveryTx(match)
    const prisma = {
      match: { findUnique: vi.fn().mockResolvedValue(match) },
      $queryRaw: vi.fn().mockResolvedValue([{ ageMs: 5_000 }]),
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
    expect(tx.$queryRaw).toHaveBeenCalledTimes(2)
    expect(tx.writes[0].sql).toContain('UPDATE "Innings"')
    expect(tx.writes[0].sql).toContain('UPDATE "Match"')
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
    const tx = deliveryTx(match)
    let transactionCalls = 0
    let activeTransactions = 0
    let maxActiveTransactions = 0
    const prisma = {
      match: { findUnique: vi.fn().mockResolvedValue({
        ...match,
        teamA: { players: [{ id: 11, name: 'Batter', battingOrder: 1, isBowler: true }, { id: 12, name: 'Partner', battingOrder: 2, isBowler: false }] },
        teamB: { players: [{ id: 21, name: 'Bowler', battingOrder: 1, isBowler: true }] },
      }) },
      $queryRaw: vi.fn().mockResolvedValue([{ ageMs: 5_000 }]),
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

  it.each(['committed', 'rolled back', 'read failed', 'conflict'])(
    'reconciles an ambiguous commit before another write (%s)', async (outcome) => {
      vi.useFakeTimers()
      const state = {
        cycle: 1, inningsNumber: 1, inningsId: 10, battingTeamId: 1, bowlingTeamId: 2,
        runs: 0, wickets: 0, legalBalls: 0, strikerId: 11, nonStrikerId: 12, bowlerId: 21,
        batterIds: [11, 12], bowlerIds: [21], nextBatterIndex: 2, bowlerIndex: 0,
      }
      const match = {
        id: 'demo', status: 'live', currentCycle: 1, lastSeq: 7, teamAId: 1, teamBId: 2,
        teamA: { players: [{ id: 11, name: 'A' }, { id: 12, name: 'B' }] },
        teamB: { players: [{ id: 21, name: 'C' }] }, simulatorState: state,
      }
      const tx = deliveryTx(match)
      const lostAck = Object.assign(new Error('Connection lost in COMMIT'), { code: 'P2028' })
      tx.ball.findUnique.mockResolvedValue({
        id: outcome === 'conflict' ? 111 : 100, inningsRuns: 1, inningsWickets: 0, legalBalls: 1,
        matchId: 'demo', seq: 8, cycle: 1, inningsId: 10, overNumber: 1, ballNumber: 1,
        strikerId: 11, nonStrikerId: 12, bowlerId: 21, batRuns: 1, extras: 0,
        extraType: null, isLegal: true, isWicket: false, createdAt: new Date(),
      })
      if (outcome === 'read failed') tx.ball.findUnique.mockRejectedValueOnce(lostAck)
      const transaction = vi.fn((work) => work(tx)).mockImplementationOnce(async (work) => {
        await work(tx)
        if (outcome === 'rolled back') Object.assign(match, { lastSeq: 7, simulatorState: state })
        throw lostAck
      })
      getPrismaClient.mockReturnValue({ match: { findUnique: async () => match }, $transaction: transaction, $queryRaw: vi.fn().mockResolvedValueOnce([{ ageMs: 5_000 }]) })
      const received = []
      const unsubscribe = subscribeToBalls((event) => received.push(event.seq))
      const commentary = vi.fn()
      try {
        await startSimulator('demo', {
          clock: () => Date.now(), enqueueCommentary: commentary,
          deliveryPicker: () => ({ batRuns: 1, extras: 0, isLegal: true, isWicket: false }),
        })
        expect(await startSimulator('demo')).toBe(false)
        await vi.advanceTimersByTimeAsync(999)
        expect(received).toEqual([])
        expect(tx.writes).toHaveLength(1)
        await vi.advanceTimersByTimeAsync(1)
        if (outcome === 'read failed' || outcome === 'conflict') {
          expect(received).toEqual([])
          expect(tx.writes).toHaveLength(1)
          await vi.advanceTimersByTimeAsync(2000)
        }
        expect(received).toEqual(outcome === 'conflict' ? [] : [8])
        expect(commentary).toHaveBeenCalledTimes(received.length)
        expect(tx.writes).toHaveLength(outcome === 'rolled back' ? 2 : 1)
        expect(match.simulatorState.runs).toBe(1)
        expect(tx.ball.findUnique).toHaveBeenCalledTimes(
          outcome === 'rolled back' ? 0 : outcome === 'committed' ? 1 : 2,
        )
      } finally {
        unsubscribe()
      }
    },
  )

  it('recovers a lost implicit commit response from the stored ball without awaiting AI', async () => {
    vi.useFakeTimers()
    const match = {
      id: 'demo', status: 'live', currentCycle: 4, lastSeq: 79, teamAId: 1, teamBId: 2,
      teamA: { players: [{ id: 11, name: 'A' }, { id: 12, name: 'B' }] },
      teamB: { players: [{ id: 21, name: 'C' }] },
      simulatorState: {
        cycle: 4, inningsNumber: 1, inningsId: 40, battingTeamId: 1, bowlingTeamId: 2,
        runs: 0, wickets: 0, legalBalls: 0, strikerId: 11, nonStrikerId: 12, bowlerId: 21,
        batterIds: [11, 12], bowlerIds: [21], nextBatterIndex: 2, bowlerIndex: 0,
      },
    }
    const tx = deliveryTx(match)
    const prisma = {
      match: { findUnique: async () => match },
      $transaction: vi.fn((work) => work(tx)),
      $queryRaw: vi.fn(async (...args) => {
        const [row] = await tx.$queryRaw(...args)
        tx.ball.findUnique.mockResolvedValue({
          ...row, matchId: 'demo', seq: 81, cycle: 4, inningsId: 40, ballNumber: 2, overNumber: 1,
          strikerId: 11, nonStrikerId: 12, bowlerId: 21, batRuns: 2, extras: 0, extraType: null,
          isLegal: true, isWicket: false, inningsRuns: 4, inningsWickets: 0, legalBalls: 2,
        })
        throw Object.assign(new Error('Lost query response'), { code: 'P2010' })
      }).mockResolvedValueOnce([{ ageMs: 5_000 }]),
    }
    getPrismaClient.mockReturnValue(prisma)
    const received = []
    const unsubscribe = subscribeToBalls((event) => received.push(event.seq))
    const commentary = vi.fn(() => new Promise(() => {}))
    const picker = vi.fn(() => ({ batRuns: 2, extras: 0, isLegal: true, isWicket: false }))
    try {
      await startSimulator('demo', {
        clock: () => Date.now(), deliveryPicker: picker, enqueueCommentary: commentary,
      })
      await vi.advanceTimersByTimeAsync(2_999)
      expect(received).toEqual([80])
      expect(match.lastSeq).toBe(81)
      await vi.advanceTimersByTimeAsync(1)
      expect(received).toEqual([80, 81])
      expect(tx.ball.findUnique).toHaveBeenCalledOnce()
      expect(tx.writes).toHaveLength(2)
      expect(picker).toHaveBeenCalledTimes(2)
      expect(commentary).toHaveBeenCalledTimes(2)
    } finally {
      unsubscribe()
    }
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

  it.each([false, true])('keeps the first ball of the new cycle on schedule (restart at completion: %s)', async (restart) => {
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
    const tx = deliveryTx(match)
    const prisma = {
      match: { findUnique: vi.fn().mockResolvedValue(match) },
      $queryRaw: vi.fn(async (query, ...args) => query.join('?').includes('INSERT INTO "Ball"')
        ? tx.$queryRaw(query, ...args)
        : [{ matchId: 'demo', userId: 9, name: 'Fan', points: 10, predictionCount: 1, rank: 1 }]).mockResolvedValueOnce([{ ageMs: 1_250 }]),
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

    const options = {
      deliveryIntervalMs: 2_000,
      clock: () => Date.now(),
      enqueueSummary: (job) => summaries.push({ job, publishedBallCount: events.length }),
      deliveryPicker: () => ({ batRuns: 1, extras: 0, isLegal: true, isWicket: false }),
    }
    await expect(startSimulator('demo', options)).resolves.toBe(true)
    await vi.advanceTimersByTimeAsync(749)
    expect(events).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(1)
    await firstEvent
    await firstLeaderboard
    await vi.runAllTicks()

    expect(events[0]).toMatchObject({ seq: 10, cycle: 1, innings: 2, totalRuns: 10 })
    expect(summaries).toEqual([{ job: { matchId: 'demo', cycle: 1, innings: 2 }, publishedBallCount: 1 }])
    expect(match).toMatchObject({ status: 'completed', currentCycle: 1, lastSeq: 10 })
    expect(tx.writes[0].values).toContain('Australia won by 10 wickets')
    expect(tx.writes[0].saved.settled).toBe(true)
    expect(tx.$queryRaw).toHaveBeenCalledTimes(2)
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(2)
    expect(prisma.$queryRaw.mock.invocationCallOrder[1]).toBeGreaterThan(tx.$queryRaw.mock.invocationCallOrder[1])
    expect(leaderboardEvents[0]).toMatchObject({
      type: 'leaderboard_update', matchId: 'demo', cycle: 1, innings: 2, over: 20,
      leaderboard: [{ rank: 1, user: { id: 9, name: 'Fan' }, points: 10 }],
    })
    expect(tx.innings.create).not.toHaveBeenCalled()

    if (restart) {
      await stopSimulator('demo')
      await vi.advanceTimersByTimeAsync(800)
      expect(match.status).toBe('completed')
      prisma.$queryRaw.mockResolvedValueOnce([{ ageMs: 800 }])
      await expect(startSimulator('demo', options)).resolves.toBe(true)
    }
    await vi.advanceTimersByTimeAsync(restart ? 1_199 : 1_999)
    expect(events).toHaveLength(1)
    expect(match).toMatchObject({ status: 'live', currentCycle: 2, lastSeq: 10 })
    expect(tx.innings.create).toHaveBeenCalledOnce()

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
    expect(summaries).toHaveLength(1)
    expect(tx.innings.create).toHaveBeenCalledOnce()
    expect(match).toMatchObject({ status: 'live', currentCycle: 2, lastSeq: 11 })
    expect(match.simulatorState).toMatchObject({ cycle: 2, inningsNumber: 1, runs: 1, wickets: 0, legalBalls: 1 })

    unsubscribe()
    unsubscribeLeaderboard()
  })
})

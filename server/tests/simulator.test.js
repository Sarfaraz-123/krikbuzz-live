import { afterEach, describe, expect, it, vi } from 'vitest'

const { getPrismaClient } = vi.hoisted(() => ({ getPrismaClient: vi.fn() }))
vi.mock('../src/db/client.js', () => ({ getPrismaClient }))

const { readMatchInterval, startSimulator, stopSimulator } = await import('../src/simulator/runner.js')
const { subscribeToBalls } = await import('../src/services/ballBus.js')

afterEach(() => {
  stopSimulator('demo')
  vi.clearAllMocks()
  vi.useRealTimers()
})

describe('simulator delivery publication', () => {
  it('uses a two-second inter-match interval and validates configured limits', () => {
    expect(readMatchInterval('')).toBe(2_000)
    expect(readMatchInterval('1000')).toBe(1_000)
    expect(readMatchInterval('3000')).toBe(3_000)
    expect(() => readMatchInterval('999')).toThrow('between 1000 and 3000')
    expect(() => readMatchInterval('3001')).toThrow('between 1000 and 3000')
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
      lastSeq: 12,
      simulatorState,
    }
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([]),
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
      teamA: { id: 1, name: 'India', code: 'IND' },
      teamB: { id: 2, name: 'Australia', code: 'AUS' },
      simulatorState,
      innings: [],
    }
    const inningsUpdates = []
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([]),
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
        create: vi.fn().mockImplementation(async ({ data }) => ({
          ...data,
          createdAt: new Date('2026-12-23T00:00:00.000Z'),
          striker: { id: data.strikerId, name: `Player ${data.strikerId}` },
          nonStriker: { id: data.nonStrikerId, name: `Player ${data.nonStrikerId}` },
          bowler: { id: data.bowlerId, name: `Player ${data.bowlerId}` },
        })),
      },
    }
    const prisma = {
      match: { findUnique: vi.fn().mockResolvedValue(match) },
      $transaction: vi.fn((callback) => callback(tx)),
    }
    getPrismaClient.mockReturnValue(prisma)
    const events = []
    let resolveFirstEvent
    const firstEvent = new Promise((resolve) => { resolveFirstEvent = resolve })
    const unsubscribe = subscribeToBalls((event) => {
      events.push(event)
      if (events.length === 1) resolveFirstEvent(event)
    })

    await expect(startSimulator('demo', {
      matchIntervalMs: 2_000,
      deliveryIntervalMs: 1_000,
      deliveryPicker: () => ({ batRuns: 1, extras: 0, isLegal: true, isWicket: false }),
    })).resolves.toBe(true)
    await firstEvent

    expect(events[0]).toMatchObject({ seq: 10, cycle: 1, innings: 2, totalRuns: 10 })
    expect(match).toMatchObject({ status: 'completed', currentCycle: 1, lastSeq: 10 })
    expect(inningsUpdates.at(-1)).toMatchObject({ status: 'completed', result: 'Australia won by 10 wickets' })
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
  })
})

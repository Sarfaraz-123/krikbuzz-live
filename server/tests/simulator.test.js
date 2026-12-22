import { afterEach, describe, expect, it, vi } from 'vitest'

const { getPrismaClient } = vi.hoisted(() => ({ getPrismaClient: vi.fn() }))
vi.mock('../src/db/client.js', () => ({ getPrismaClient }))

const { startSimulator, stopSimulator } = await import('../src/simulator/runner.js')
const { subscribeToBalls } = await import('../src/services/ballBus.js')

afterEach(() => {
  stopSimulator('demo')
  vi.clearAllMocks()
})

describe('simulator delivery publication', () => {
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
})

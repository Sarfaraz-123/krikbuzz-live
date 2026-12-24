import { describe, expect, it, vi } from 'vitest'
import { createCommentaryPersistence } from '../src/services/commentaryPersistence.js'

function result(overrides = {}) {
  return {
    type: 'commentary', matchId: 'demo', seq: 12, cycle: 2, innings: 1, over: 3, ball: 4,
    text: 'A single.', source: 'ai', fallbackReason: null, createdAt: '2026-12-24T12:00:00.000Z',
    ...overrides,
  }
}

describe('commentary persistence', () => {
  it('persists source metadata idempotently and publishes only after a successful write', async () => {
    let saved = false
    const calls = []
    const prisma = { ball: { updateMany: vi.fn(async (query) => {
      calls.push('database')
      if (saved) return { count: 0 }
      saved = true
      expect(query.where).toMatchObject({ matchId: 'demo', seq: 12, cycle: 2, commentarySource: null, innings: { number: 1 } })
      expect(query.data).toMatchObject({ commentary: 'A single.', commentarySource: 'ai', commentaryFallbackReason: null })
      return { count: 1 }
    }) } }
    const publish = vi.fn(() => calls.push('broadcast'))
    const persistence = createCommentaryPersistence({ prismaProvider: () => prisma, publish })

    await Promise.all([persistence.persist(result()), persistence.persist(result())])

    expect(calls).toEqual(['database', 'database', 'broadcast'])
    expect(publish).toHaveBeenCalledOnce()
    expect(publish).toHaveBeenCalledWith(expect.objectContaining({
      type: 'commentary_update', matchId: 'demo', seq: 12, cycle: 2, innings: 1,
      commentary: expect.objectContaining({ text: 'A single.', source: 'ai', fallbackReason: null }),
    }))
  })

  it('persists deterministic fallback provenance without adding a migration-time backfill', async () => {
    const updateMany = vi.fn().mockResolvedValue({ count: 1 })
    const publish = vi.fn()
    const persistence = createCommentaryPersistence({
      prismaProvider: () => ({ ball: { updateMany } }), publish,
    })

    await persistence.persist(result({ source: 'fallback', fallbackReason: 'quota_exhausted', text: 'Dot ball for Batter.' }))

    expect(updateMany.mock.calls[0][0].data).toMatchObject({
      commentarySource: 'fallback', commentaryFallbackReason: 'quota_exhausted',
    })
    expect(publish).toHaveBeenCalledOnce()
  })

  it('recovers only a bounded recent set in ascending sequence order', async () => {
    const rows = [18, 17, 16].map((seq) => ({
      matchId: 'demo', seq, cycle: 2, innings: { number: 1 }, overNumber: 3, ballNumber: seq - 14,
      striker: { id: 1, name: 'Batter' }, nonStriker: { id: 2, name: 'Partner' }, bowler: { id: 3, name: 'Bowler' },
      batRuns: 1, extras: 0, extraType: null, isLegal: true, isWicket: false,
      inningsRuns: seq, inningsWickets: 0, legalBalls: seq, createdAt: new Date('2026-12-24T12:00:00.000Z'),
    }))
    const findMany = vi.fn().mockResolvedValue(rows)
    const queue = { enqueueRecovered: vi.fn(() => true) }
    const persistence = createCommentaryPersistence({
      prismaProvider: () => ({ ball: { findMany } }), queue, env: { AI_COMMENTARY_RECOVERY_LIMIT: '3' },
    })

    await expect(persistence.start('demo')).resolves.toBe(3)

    expect(findMany.mock.calls[0][0]).toMatchObject({ where: { matchId: 'demo', commentarySource: null }, orderBy: { seq: 'desc' }, take: 3 })
    expect(queue.enqueueRecovered.mock.calls.map(([event]) => event.seq)).toEqual([16, 17, 18])
    await persistence.stop()
  })

  it('serializes persistence writes so commentary cannot create unbounded database concurrency', async () => {
    let listener
    let active = 0
    let maximumActive = 0
    let releaseFirst
    const firstWrite = new Promise((resolve) => { releaseFirst = resolve })
    const calls = []
    const persistence = createCommentaryPersistence({
      prismaProvider: () => ({ ball: { updateMany: async ({ where }) => {
        active += 1
        maximumActive = Math.max(maximumActive, active)
        calls.push(where.seq)
        if (where.seq === 12) await firstWrite
        active -= 1
        return { count: 1 }
      } } }),
      subscribe: (callback) => { listener = callback; return () => { listener = null } },
      publish: vi.fn(),
    })
    await persistence.start('demo')
    listener(result({ seq: 12 }))
    listener(result({ seq: 13 }))
    await Promise.resolve()
    expect(calls).toEqual([12])
    expect(maximumActive).toBe(1)
    releaseFirst()
    await new Promise((resolve) => setImmediate(resolve))
    await persistence.stop()
    expect(calls).toEqual([12, 13])
    expect(maximumActive).toBe(1)
  })

  it('does not persist malformed or mismatched results', async () => {
    const updateMany = vi.fn()
    const persistence = createCommentaryPersistence({ prismaProvider: () => ({ ball: { updateMany } }) })
    await expect(persistence.persist(result({ seq: 0 }))).resolves.toBe(false)
    await expect(persistence.persist(result({ source: 'paid-provider' }))).resolves.toBe(false)
    expect(updateMany).not.toHaveBeenCalled()
  })
})

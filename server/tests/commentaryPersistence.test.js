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

  it('recovers only missing rows in ordered batches without overwriting a concurrent writer', async () => {
    const results = [16, 17, 18, 19, 20, 21].map((seq) => ({
      matchId: 'demo', seq, cycle: 2, innings: 1, over: 3, ball: seq - 15,
      batsman: 'Batter', bowler: 'Bowler', batRuns: 1, extras: 0, extraType: null, isWicket: false,
      totalRuns: seq, totalWickets: 0,
    }))
    const reads = []
    const writes = []
    const findMany = vi.fn(async () => [{ seq: 20 }])
    const prisma = {
      ball: { findMany },
      $queryRaw: vi.fn(async (strings, ...values) => {
        if (strings.join('').includes('UPDATE "Ball"')) {
          const page = JSON.parse(values[0])
          writes.push(page)
          expect(strings.join('')).toContain('"commentarySource" IS NULL')
          return page.filter((r) => r.seq !== 18).reverse()
        }
        const [matchId, cursor, highWater, limit] = values
        reads.push({ matchId, cursor, highWater, limit })
        return results.filter((row) => row.seq > cursor && row.seq <= highWater).slice(0, limit)
      }),
    }
    const publish = vi.fn()
    const recoverySlot = vi.fn(async () => true)
    const persistence = createCommentaryPersistence({
      prismaProvider: () => prisma, recoverySlot, publish, env: { AI_COMMENTARY_RECOVERY_LIMIT: '2' },
    })
    await expect(persistence.start('demo')).resolves.toBe(0)
    await expect(persistence.recoverPending('demo')).resolves.toBe(4)
    expect(reads.map((read) => read.cursor)).toEqual([0, 17, 19])
    expect(reads.every((read) => read.limit === 2 && read.highWater === 20)).toBe(true)
    expect(writes.flat().map((item) => item.seq)).toEqual([16, 17, 18, 19, 20])
    expect(recoverySlot).toHaveBeenCalledTimes(6)
    expect(publish.mock.calls.map(([event]) => event.seq)).toEqual([16, 17, 19, 20])
    expect(publish.mock.calls[0][0].commentary).toMatchObject({ source: 'fallback', fallbackReason: 'restart_recovery' })
    await persistence.stop()
  })

  it('leaves an interrupted page pending and retries a failed write from persisted state', async () => {
    const row = { matchId: 'demo', seq: 7, cycle: 2, innings: 1, over: 1, ball: 1,
      batsman: 'Batter', bowler: 'Bowler', batRuns: 1, extras: 0, totalRuns: 1, totalWickets: 0 }
    const prisma = {
      ball: { findMany: async () => [{ seq: 7 }] },
      $queryRaw: vi.fn().mockResolvedValueOnce([row]).mockResolvedValueOnce([row])
        .mockRejectedValueOnce(new Error('interrupted')).mockResolvedValueOnce([row]).mockResolvedValueOnce([{ seq: 7 }]),
    }
    const publish = vi.fn()
    const recoverySlot = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false).mockResolvedValue(true)
    const persistence = createCommentaryPersistence({ prismaProvider: () => prisma, publish, recoverySlot })
    await expect(persistence.recoverPending()).resolves.toBe(0)
    await expect(persistence.recoverPending()).rejects.toThrow('interrupted')
    expect(publish).not.toHaveBeenCalled()
    await expect(persistence.recoverPending()).resolves.toBe(1)
    expect(publish).toHaveBeenCalledOnce()
    await persistence.stop()
  })

  it('keeps restart recovery off the simulator startup path while the database query is pending', async () => {
    let resolveHead
    const findMany = vi.fn(() => new Promise((resolve) => { resolveHead = resolve }))
    const persistence = createCommentaryPersistence({
      prismaProvider: () => ({ ball: { findMany } }),
    })

    await expect(persistence.start('demo')).resolves.toBe(0)
    expect(findMany).toHaveBeenCalledOnce()
    resolveHead([])
    await persistence.recoverPending('demo')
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
      prismaProvider: () => ({ ball: { findMany: async () => [], updateMany: async ({ where }) => {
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
    const idle = persistence.waitForIdle()
    await Promise.resolve()
    expect(calls).toEqual([12])
    expect(maximumActive).toBe(1)
    releaseFirst()
    await idle
    expect(calls).toEqual([12, 13])
    expect(persistence.inFlightCount).toBe(0)
    expect(maximumActive).toBe(1)
    await persistence.stop()
  })

  it('does not persist malformed or mismatched results', async () => {
    const updateMany = vi.fn()
    const persistence = createCommentaryPersistence({ prismaProvider: () => ({ ball: { updateMany } }) })
    await expect(persistence.persist(result({ seq: 0 }))).resolves.toBe(false)
    await expect(persistence.persist(result({ source: 'paid-provider' }))).resolves.toBe(false)
    expect(updateMany).not.toHaveBeenCalled()
  })
})

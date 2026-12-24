import { describe, expect, it, vi } from 'vitest'
import { buildInningsSummaryFacts, createInningsSummaryService } from '../src/services/inningsSummary.js'

function completedInnings(overrides = {}) {
  return {
    id: 81,
    matchId: 'demo',
    cycle: 4,
    number: 1,
    status: 'completed',
    battingTeam: { name: 'India' },
    runs: 168,
    wickets: 8,
    legalBalls: 120,
    target: null,
    balls: [
      { seq: 1, striker: { id: 10, name: 'Asha Batter' }, bowler: { id: 20, name: 'Ravi Bowler' }, batRuns: 4, extras: 0, isLegal: true, isWicket: false },
      { seq: 2, striker: { id: 10, name: 'Asha Batter' }, bowler: { id: 20, name: 'Ravi Bowler' }, batRuns: 1, extras: 0, isLegal: true, isWicket: true },
      { seq: 3, striker: { id: 11, name: 'Mina Batter' }, bowler: { id: 21, name: 'Casey Bowler' }, batRuns: 6, extras: 1, isLegal: false, isWicket: false },
    ],
    ...overrides,
  }
}

function providerResult(prompt, ids = ['score', 'top_batter', 'bowling']) {
  return { ok: true, text: JSON.stringify({ highlightIds: ids }) }
}

describe('grounded AI innings summaries', () => {
  it('calculates persisted score, rate, top performers, extras and boundary candidates', () => {
    const facts = buildInningsSummaryFacts(completedInnings())
    expect(facts).toMatchObject({ matchId: 'demo', cycle: 4, innings: 1, runs: 168, wickets: 8, legalBalls: 120, runRate: 8.4 })
    expect(facts.candidates.map(({ id }) => id)).toEqual(['score', 'top_batter', 'bowling', 'boundaries', 'extras'])
    expect(facts.candidates[1].text).toContain('Mina Batter')
    expect(facts.candidates[2].text).toContain('Ravi Bowler')
    expect(facts.candidates[3].text).toContain('1 four and 1 six')
    expect(facts.candidates[4].text).toContain('1 extra')
    expect(buildInningsSummaryFacts(completedInnings({ status: 'live' }))).toBeNull()
  })

  it('derives batter milestones only from the persisted delivery progression', () => {
    const row = completedInnings({ balls: [
      ...completedInnings().balls,
      { seq: 4, striker: { id: 11, name: 'Mina Batter' }, bowler: { id: 20, name: 'Ravi Bowler' }, batRuns: 44, extras: 0, isLegal: true, isWicket: false },
      { seq: 5, striker: { id: 11, name: 'Mina Batter' }, bowler: { id: 20, name: 'Ravi Bowler' }, batRuns: 50, extras: 0, isLegal: true, isWicket: false },
    ] })
    const facts = buildInningsSummaryFacts(row)
    expect(facts.milestones).toEqual(['Mina Batter reached 50 runs in the innings.', 'Mina Batter reached 100 runs in the innings.'])
    expect(facts.candidates.find(({ id }) => id === 'milestones')?.text).toContain('reached 100 runs')
  })

  it('persists exactly three validated AI highlights before broadcasting an independent event', async () => {
    const calls = []
    const row = completedInnings()
    const stored = {
      id: 17, matchId: row.matchId, cycle: row.cycle, inningsNumber: row.number,
      highlights: [
        'India finished on 168/8 after 20.0 overs, at 8.40 runs per over.',
        'Asha Batter led the scoring for India with 5 runs.',
        'Ravi Bowler led the bowling with 1 wicket.',
      ], source: 'ai', fallbackReason: null, generatedAt: new Date('2026-12-24T12:00:00.000Z'),
    }
    const prisma = {
      innings: { findUnique: vi.fn().mockResolvedValue(row), findMany: vi.fn() },
      inningsSummary: {
        findUnique: vi.fn().mockResolvedValue(null),
        create: vi.fn(async ({ data }) => { calls.push('persist'); return { ...stored, ...data, generatedAt: stored.generatedAt } }),
      },
    }
    const ai = { generateText: vi.fn(async ({ prompt, priority, provider, model }) => {
      calls.push('ai')
      expect(priority).toBe('background')
      expect(provider).toBe('groq')
      expect(model).toBe('openai/gpt-oss-20b')
      return providerResult(prompt)
    }) }
    const publish = vi.fn(() => calls.push('broadcast'))
    const service = createInningsSummaryService({ prismaProvider: () => prisma, ai, publish, env: {} })
    expect(service.enqueue({ matchId: 'demo', cycle: 4, innings: 1 })).toBe(true)
    await service.waitForIdle()

    expect(calls).toEqual(['ai', 'persist', 'broadcast'])
    expect(publish).toHaveBeenCalledWith(expect.objectContaining({
      type: 'innings_summary', matchId: 'demo', cycle: 4, innings: 1,
      source: 'ai', highlights: expect.arrayContaining([expect.stringContaining('India finished')]),
    }))
    expect(publish.mock.calls[0][0].highlights).toHaveLength(3)
    expect(prisma.inningsSummary.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ matchId: 'demo', cycle: 4, inningsNumber: 1, inningsId: 81, source: 'ai' }),
    }))
    await service.stop()
  })

  it('does not regenerate or rebroadcast an already persisted match-cycle-innings summary', async () => {
    const row = completedInnings()
    const existing = {
      id: 19, matchId: 'demo', cycle: 4, inningsNumber: 1, inningsId: row.id,
      highlights: ['One.', 'Two.', 'Three.'], source: 'fallback', fallbackReason: 'provider_unavailable',
      generatedAt: new Date('2026-12-24T12:00:00.000Z'),
    }
    const prisma = {
      innings: { findUnique: vi.fn().mockResolvedValue(row), findMany: vi.fn() },
      inningsSummary: { findUnique: vi.fn().mockResolvedValue(existing), create: vi.fn() },
    }
    const ai = { generateText: vi.fn() }
    const publish = vi.fn()
    const service = createInningsSummaryService({ prismaProvider: () => prisma, ai, publish, env: {} })
    service.enqueue({ matchId: 'demo', cycle: 4, innings: 1 })
    await service.waitForIdle()

    expect(ai.generateText).not.toHaveBeenCalled()
    expect(prisma.inningsSummary.create).not.toHaveBeenCalled()
    expect(publish).not.toHaveBeenCalled()
    await service.stop()
  })

  it('falls back on malformed model selections and uses only the configured free OpenRouter route', async () => {
    const row = completedInnings()
    const created = []
    const prisma = {
      innings: { findUnique: vi.fn().mockResolvedValue(row), findMany: vi.fn() },
      inningsSummary: {
        findUnique: vi.fn().mockResolvedValue(null),
        create: vi.fn(async ({ data }) => {
          const saved = { ...data, generatedAt: new Date('2026-12-24T12:00:00.000Z') }
          created.push(saved)
          return saved
        }),
      },
    }
    const ai = { generateText: vi.fn()
      .mockResolvedValueOnce({ ok: true, text: '{"highlightIds":["score","score","fake"]}' })
      .mockResolvedValueOnce({ ok: false, reason: 'rate_limited' }) }
    const publish = vi.fn()
    const service = createInningsSummaryService({
      prismaProvider: () => prisma, ai, publish,
      env: { OPENROUTER_API_KEY: 'configured-in-test' },
    })
    service.enqueue({ matchId: 'demo', cycle: 4, innings: 1 })
    await service.waitForIdle()

    expect(ai.generateText.mock.calls.map(([request]) => [request.provider, request.model, request.priority])).toEqual([
      ['groq', 'openai/gpt-oss-20b', 'background'], ['openrouter', 'openrouter/free', 'background'],
    ])
    expect(created[0]).toMatchObject({ source: 'fallback', fallbackReason: 'rate_limited' })
    expect(created[0].highlights).toHaveLength(3)
    expect(publish).toHaveBeenCalledWith(expect.objectContaining({ source: 'fallback', fallbackReason: 'rate_limited' }))
    await service.stop()
  })

  it('deduplicates queued innings and recovers completed unsummarized innings in bounded pages', async () => {
    const rows = [
      { id: 1, matchId: 'demo', cycle: 1, number: 1 },
      { id: 2, matchId: 'demo', cycle: 1, number: 2 },
      { id: 3, matchId: 'demo', cycle: 2, number: 1 },
    ]
    const findMany = vi.fn(async (query) => {
      if (query.select?.id && query.take === 1) return [{ id: 3 }]
      return rows.filter((row) => row.id > query.where.id.gt && row.id <= query.where.id.lte).slice(0, query.take)
    })
    const prisma = {
      innings: { findMany, findUnique: vi.fn().mockResolvedValue(completedInnings()) },
      inningsSummary: {
        findUnique: vi.fn().mockResolvedValue(null),
        create: vi.fn(async ({ data }) => ({ ...data, generatedAt: new Date('2026-12-24T12:00:00.000Z') })),
      },
    }
    const ai = { generateText: vi.fn().mockResolvedValue({ ok: false, reason: 'not_configured' }) }
    const publish = vi.fn()
    const service = createInningsSummaryService({ prismaProvider: () => prisma, ai, publish, env: { AI_INNINGS_SUMMARY_RECOVERY_PAGE_SIZE: '2' } })
    expect(service.enqueue({ matchId: 'demo', cycle: 1, innings: 1 })).toBe(true)
    expect(service.enqueue({ matchId: 'demo', cycle: 1, innings: 1 })).toBe(false)
    await service.waitForIdle()
    await service.recover('demo')
    expect(findMany).toHaveBeenCalledTimes(3)
    expect(ai.generateText).toHaveBeenCalledOnce()
    expect(service.getStats()).toMatchObject({ duplicate: 1, fallback: 4 })
    expect(publish).toHaveBeenCalledWith(expect.objectContaining({ type: 'innings_summary', source: 'fallback', fallbackReason: 'restart_recovery' }))
    await service.stop()
  })
})

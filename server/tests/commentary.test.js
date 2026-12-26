import { afterEach, describe, expect, it, vi } from 'vitest'
import { createCommentaryGenerator, createCommentaryQueue, deterministicCommentary, readCommentaryQueueConfig } from '../src/services/commentaryQueue.js'
import { publishCommittedBall } from '../src/simulator/runner.js'

function ball(seq = 1, overrides = {}) {
  return {
    type: 'ball', matchId: 'demo', seq, cycle: 3, innings: 1, over: 2, ball: seq,
    batsman: { id: 10, name: 'Batter A' }, bowler: { id: 20, name: 'Bowler B' },
    batRuns: 1, extras: 0, extraType: null, runs: 1, isLegal: true, isWicket: false,
    totalRuns: seq, totalWickets: 0, legalBalls: seq, committedAt: '2026-12-24T00:00:00.000Z',
    ...overrides,
  }
}

function promptDeliveries(prompt) {
  const source = prompt.slice(prompt.indexOf('Deliveries: ') + 'Deliveries: '.length)
  return JSON.parse(source)
}

function validTextFor(delivery) {
  const batOutcome = ({ 0: 'a dot ball', 1: 'a single', 2: 'two runs', 3: 'three runs', 4: 'four', 5: 'five', 6: 'six' })[delivery.batRuns]
  const extraCount = ({ 0: 'zero', 1: 'one', 2: 'two', 3: 'three', 4: 'four', 5: 'five', 6: 'six' })[delivery.extras]
  if (delivery.extraType) {
    const extraType = delivery.extraType.replaceAll('_', '-')
    const line = `${delivery.bowler} concedes a ${extraType} worth ${extraCount} ${delivery.extras === 1 ? 'extra' : 'extras'}`
    const batRuns = delivery.batRuns > 0 ? `; ${delivery.batsman} scores ${batOutcome}` : ''
    return `${line}${batRuns}${delivery.isWicket ? '; a wicket falls' : ''}.`
  }
  if (delivery.isWicket) {
    return delivery.batRuns > 0
      ? `${delivery.batsman} scores ${batOutcome} off ${delivery.bowler}; a wicket falls.`
      : `${delivery.bowler} bowls to ${delivery.batsman}; a wicket falls.`
  }
  if (delivery.batRuns === 0) return `${delivery.batsman} faces a dot ball from ${delivery.bowler}.`
  return `${delivery.batsman} scores ${batOutcome} off ${delivery.bowler}.`
}

function aiWithText(makeText) {
  return {
    generateText: vi.fn(async ({ prompt }) => ({
      ok: true,
      provider: 'groq',
      model: 'openai/gpt-oss-20b',
      text: makeText(prompt),
    })),
  }
}

describe('non-blocking delivery commentary', () => {
  afterEach(() => vi.useRealTimers())

  it('accepts a grounded dot ball and rejects the same claim for a scoring delivery', async () => {
    const events = []
    const ai = aiWithText((prompt) => JSON.stringify({
      commentaries: promptDeliveries(prompt).map(({ seq }) => ({ seq, text: 'Batter A faces a dot ball from Bowler B.' })),
    }))
    const queue = createCommentaryQueue({ ai, publish: (event) => events.push(event), env: {} })
    queue.enqueue(ball(1, { batRuns: 0, totalRuns: 0, runs: 0 }))
    queue.enqueue(ball(2))
    await queue.flush()
    expect(events.map((event) => event.source)).toEqual(['ai', 'fallback'])
  })

  it('uses bounded queue configuration values', () => {
    expect(readCommentaryQueueConfig({
      AI_COMMENTARY_BATCH_SIZE: '200', AI_COMMENTARY_FLUSH_MS: '-1',
      AI_COMMENTARY_CONCURRENCY: '99', AI_COMMENTARY_QUEUE_CAPACITY: '0',
    })).toEqual({ batchSize: 20, flushMs: 6_500, concurrency: 8, capacity: 1 })
  })

  it('groups 30 deliveries at two-second intervals into eight calls under the free-tier defaults', async () => {
    vi.useFakeTimers()
    const ai = aiWithText((prompt) => JSON.stringify({
      commentaries: promptDeliveries(prompt).map((d) => ({ seq: d.seq, text: validTextFor(d) })),
    }))
    const events = []
    const queue = createCommentaryQueue({ ai, env: {}, publish: (e) => events.push(e) })
    for (let seq = 1; seq <= 30; seq++) {
      queue.enqueue(ball(seq))
      await vi.advanceTimersByTimeAsync(2000)
    }
    await vi.advanceTimersByTimeAsync(6500)
    expect(ai.generateText.mock.calls.map(([req]) => promptDeliveries(req.prompt).length)).toEqual([4, 4, 4, 4, 4, 4, 4, 2])
    expect(events).toHaveLength(30)
    expect(events.every((event, i) => event.seq === i + 1 && event.source === 'ai')).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('gives only rejected Groq lines a single free alternate attempt and retains sequence order', async () => {
    const events = []
    const ai = { generateText: vi.fn(async ({ provider, prompt }) => ({
      ok: true, provider,
      text: JSON.stringify({ commentaries: promptDeliveries(prompt).map((d) => ({
        seq: d.seq, text: d.seq === 2 || (provider === 'openrouter' && d.seq === 1) ? validTextFor(d) : 'Incorrect shot',
      })) }),
    })) }
    const queue = createCommentaryQueue({ ai, env: { OPENROUTER_API_KEY: 'configured' }, publish: (e) => events.push(e) })
    for (let i = 1; i <= 3; i++) queue.enqueue(ball(i))
    await queue.flush()
    expect(ai.generateText).toHaveBeenCalledTimes(2)
    const [[primary], [alternate]] = ai.generateText.mock.calls
    expect(primary.responseSchema).toMatchObject({ strict: true, name: 'delivery_commentary' })
    expect(alternate).toMatchObject({ provider: 'openrouter', model: 'openrouter/free' })
    expect(alternate.responseSchema).toBeUndefined()
    expect(promptDeliveries(alternate.prompt).map((d) => d.seq)).toEqual([1, 3])
    expect(events.map((e) => [e.seq, e.source])).toEqual([[1, 'ai'], [2, 'ai'], [3, 'fallback']])
    expect(events[2].fallbackReason).toBe('ungrounded_or_malformed')
  })

  it('uses a labelled deterministic line after malformed Groq JSON and a rate-limited alternate', async () => {
    const ai = { generateText: vi.fn().mockResolvedValueOnce({ ok: true, provider: 'groq', text: 'broken' })
      .mockResolvedValueOnce({ ok: false, reason: 'rate_limited' }) }
    const publish = vi.fn()
    const queue = createCommentaryQueue({ ai, publish, env: { OPENROUTER_API_KEY: 'configured' } })
    queue.enqueue(ball(1))
    await queue.flush()
    expect(ai.generateText).toHaveBeenCalledTimes(2)
    expect(publish).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      source: 'fallback', fallbackReason: 'groq_validation_openrouter_rate_limited',
    }))
  })

  it('batches stored deliveries and maps reordered provider results back by sequence', async () => {
    const ai = aiWithText((prompt) => {
      const deliveries = promptDeliveries(prompt)
      expect(deliveries[0]).toMatchObject({ seq: 1, batRuns: 1, totalRuns: 1, batsman: 'Batter A', bowler: 'Bowler B' })
      expect(prompt).toContain('Never invent aggregate scores, teams, shot types or directions')
      expect(prompt).toContain('Avoid bare labels such as "Four runs"')
      expect(prompt).toContain('the exact extras and extra type')
      return JSON.stringify({ commentaries: [...deliveries].reverse().map((delivery) => ({ seq: delivery.seq, text: validTextFor(delivery) })) })
    })
    const events = []
    const queue = createCommentaryQueue({ ai, publish: (event) => events.push(event), env: {}, config: { batchSize: 2, flushMs: 10_000, concurrency: 1, capacity: 8 } })
    queue.enqueue(ball(1))
    queue.enqueue(ball(2, { batRuns: 2, totalRuns: 3, legalBalls: 2 }))
    await queue.flush()

    expect(ai.generateText).toHaveBeenCalledTimes(1)
    expect(events.map(({ seq }) => seq)).toEqual([1, 2])
    expect(events.map(({ text, source }) => [text, source])).toEqual([
      ['Batter A scores a single off Bowler B.', 'ai'],
      ['Batter A scores two runs off Bowler B.', 'ai'],
    ])
  })

  it('requires both recorded player names and rejects generic or ungrammatical run labels', async () => {
    const lines = ['Four runs.', 'Single runs.', 'Batter A scores a single off Bowler B.']
    let index = 0
    const ai = aiWithText((prompt) => {
      const [delivery] = promptDeliveries(prompt)
      return JSON.stringify({ commentaries: [{ seq: delivery.seq, text: lines[index++] }] })
    })
    const events = []
    const queue = createCommentaryQueue({ ai, publish: (event) => events.push(event), env: {}, config: { batchSize: 1, flushMs: 0, concurrency: 1, capacity: 8 } })

    for (let turn = 0; turn < lines.length; turn += 1) {
      queue.enqueue(ball(turn + 1))
      await queue.flush()
    }

    expect(events.map(({ source }) => source)).toEqual(['fallback', 'fallback', 'ai'])
    expect(events[2].text).toContain('Batter A')
    expect(events[2].text).toContain('Bowler B')
  })

  it('requires the recorded extras count and type while retaining bat runs and wicket facts', async () => {
    const events = []
    const ai = aiWithText(() => JSON.stringify({ commentaries: [{
      seq: 1,
      text: 'Bowler B concedes a no-ball worth one extra; Batter A scores two runs; a wicket falls.',
    }] }))
    const queue = createCommentaryQueue({ ai, publish: (event) => events.push(event), env: {}, config: { batchSize: 1, flushMs: 0, concurrency: 1, capacity: 8 } })
    queue.enqueue(ball(1, { batRuns: 2, extras: 1, extraType: 'no_ball', isLegal: false, isWicket: true, totalRuns: 3, totalWickets: 1 }))
    await queue.flush()

    expect(events[0]).toMatchObject({ source: 'ai', seq: 1 })

    const incorrectEvents = []
    const incorrectAi = aiWithText(() => JSON.stringify({ commentaries: [{
      seq: 2,
      text: 'Bowler B concedes a no-ball worth two extras; Batter A scores a single.',
    }] }))
    const incorrectQueue = createCommentaryQueue({ ai: incorrectAi, publish: (event) => incorrectEvents.push(event), env: {}, config: { batchSize: 1, flushMs: 0, concurrency: 1, capacity: 8 } })
    incorrectQueue.enqueue(ball(2, { batRuns: 1, extras: 1, extraType: 'no_ball', isLegal: false, totalRuns: 2 }))
    await incorrectQueue.flush()
    expect(incorrectEvents[0]).toMatchObject({ source: 'fallback', fallbackReason: 'ungrounded_or_malformed' })
  })

  it('flushes a partial batch when the configured timer expires', async () => {
    vi.useFakeTimers()
    const ai = aiWithText((prompt) => JSON.stringify({ commentaries: promptDeliveries(prompt).map((delivery) => ({ seq: delivery.seq, text: validTextFor(delivery) })) }))
    const events = []
    const queue = createCommentaryQueue({ ai, publish: (event) => events.push(event), env: {}, config: { batchSize: 4, flushMs: 50, concurrency: 1, capacity: 8 } })
    queue.enqueue(ball())
    await vi.advanceTimersByTimeAsync(50)
    await queue.flush()
    expect(ai.generateText).toHaveBeenCalledTimes(1)
    expect(events).toHaveLength(1)
    expect(events[0].source).toBe('ai')
  })

  it('caps active generation batches at the configured concurrency', async () => {
    const calls = []
    const ai = { generateText: vi.fn(({ prompt }) => new Promise((resolve) => calls.push({ prompt, resolve }))) }
    const events = []
    const queue = createCommentaryQueue({ ai, publish: (event) => events.push(event), env: {}, config: { batchSize: 1, flushMs: 30_000, concurrency: 2, capacity: 8 } })
    for (let seq = 1; seq <= 4; seq += 1) queue.enqueue(ball(seq))
    await Promise.resolve()
    expect(queue.getStats()).toMatchObject({ activeBatches: 2, queued: 2 })
    expect(calls).toHaveLength(2)

    const resolveCall = (call) => {
      const delivery = promptDeliveries(call.prompt)[0]
      call.resolve({ ok: true, provider: 'groq', model: 'test', text: JSON.stringify({ commentaries: [{ seq: delivery.seq, text: validTextFor(delivery) }] }) })
    }
    const flushing = queue.flush()
    resolveCall(calls[0])
    resolveCall(calls[1])
    await new Promise((resolve) => setImmediate(resolve))
    expect(calls).toHaveLength(4)
    expect(queue.getStats().activeBatches).toBeLessThanOrEqual(2)
    resolveCall(calls[2])
    resolveCall(calls[3])
    await flushing
    expect(events).toHaveLength(4)
  })

  it('rejects unsupported shot claims and uses a deterministic, score-grounded fallback', async () => {
    const ai = aiWithText(() => JSON.stringify({ commentaries: [{ seq: 1, text: 'A single cover drive beats the field.' }] }))
    const events = []
    const delivery = ball(1, { totalRuns: 42, totalWickets: 2 })
    const queue = createCommentaryQueue({ ai, publish: (event) => events.push(event), env: {}, config: { batchSize: 1, flushMs: 0, concurrency: 1, capacity: 8 } })
    queue.enqueue(delivery)
    await queue.flush()
    expect(events[0]).toMatchObject({ seq: 1, source: 'fallback', fallbackReason: 'ungrounded_or_malformed' })
    expect(events[0].text).toContain('Score 42/2')
    expect(events[0].text).not.toContain('cover')
  })

  it('does not confuse bat runs with an extras total', async () => {
    const ai = aiWithText(() => JSON.stringify({ commentaries: [{ seq: 1, text: 'A four.' }] }))
    const events = []
    const queue = createCommentaryQueue({ ai, publish: (event) => events.push(event), env: {}, config: { batchSize: 1, flushMs: 0, concurrency: 1, capacity: 8 } })
    queue.enqueue(ball(1, { batRuns: 1, extras: 4, extraType: 'wide', isLegal: false, totalRuns: 5 }))
    await queue.flush()
    expect(events[0]).toMatchObject({ source: 'fallback', fallbackReason: 'ungrounded_or_malformed' })
    expect(events[0].text).toContain('wide')
    expect(events[0].text).toContain('adds 1 off the bat')
  })

  it('distinguishes missing, duplicate and mismatched sequence results', async () => {
    const events = []
    const ai = aiWithText(() => JSON.stringify({ commentaries: [
      { seq: 1, text: 'A single.' },
      { seq: 1, text: 'A second single.' },
      { seq: 900, text: 'A six.' },
    ] }))
    const queue = createCommentaryQueue({ ai, publish: (event) => events.push(event), env: {}, config: { batchSize: 2, flushMs: 10_000, concurrency: 1, capacity: 8 } })
    queue.enqueue(ball(1))
    queue.enqueue(ball(2, { batRuns: 2 }))
    queue.enqueue(ball(2, { batRuns: 2 }))
    await queue.flush()
    expect(queue.getStats().duplicate).toBe(1)
    expect(events).toHaveLength(2)
    expect(events.every((event) => event.source === 'fallback' && event.fallbackReason === 'sequence_mismatch')).toBe(true)

    const missingEvents = []
    const missingAi = aiWithText(() => JSON.stringify({ commentaries: [{ seq: 1, text: 'A single.' }] }))
    const missingQueue = createCommentaryQueue({ ai: missingAi, publish: (event) => missingEvents.push(event), env: {}, config: { batchSize: 2, flushMs: 10_000, concurrency: 1, capacity: 8 } })
    missingQueue.enqueue(ball(1))
    missingQueue.enqueue(ball(2, { batRuns: 2 }))
    await missingQueue.flush()
    expect(missingEvents[1]).toMatchObject({ seq: 2, source: 'fallback', fallbackReason: 'missing_result' })
  })

  it('falls back when the provider response is not parseable JSON', async () => {
    const ai = aiWithText(() => 'Here is the commentary: A single.')
    const events = []
    const queue = createCommentaryQueue({ ai, publish: (event) => events.push(event), env: {}, config: { batchSize: 1, flushMs: 0, concurrency: 1, capacity: 8 } })
    queue.enqueue(ball())
    await queue.flush()
    expect(events[0]).toMatchObject({ source: 'fallback', fallbackReason: 'malformed_response' })
  })

  it('uses deterministic fallback when Groq fails and OpenRouter is unavailable', async () => {
    const ai = { generateText: vi.fn().mockResolvedValue({ ok: false, reason: 'rate_limited' }) }
    const events = []
    const queue = createCommentaryQueue({ ai, publish: (event) => events.push(event), env: {}, config: { batchSize: 1, flushMs: 0, concurrency: 1, capacity: 8 } })
    queue.enqueue(ball(1, { batRuns: 4, totalRuns: 4 }))
    await queue.flush()
    expect(ai.generateText).toHaveBeenCalledTimes(1)
    expect(events[0]).toMatchObject({ source: 'fallback', fallbackReason: 'rate_limited', text: 'Four for Batter A. Score 4/0.' })
  })

  it('accepts bounded restart recovery in delivery order even when old comments are sparse', async () => {
    const ai = aiWithText((prompt) => JSON.stringify({ commentaries: promptDeliveries(prompt).map((delivery) => ({ seq: delivery.seq, text: validTextFor(delivery) })) }))
    const events = []
    const queue = createCommentaryQueue({ ai, publish: (event) => events.push(event), env: {}, config: { batchSize: 2, flushMs: 10_000, concurrency: 1, capacity: 8 } })
    queue.enqueue(ball(10))
    expect(queue.enqueueRecovered(ball(7))).toBe(true)
    expect(queue.enqueueRecovered(ball(7))).toBe(false)
    await queue.flush()

    expect(events.map(({ seq }) => seq).sort((a, b) => a - b)).toEqual([7, 10])
    expect(events.find(({ seq }) => seq === 7)).toMatchObject({ source: 'fallback', fallbackReason: 'restart_recovery' })
    expect(ai.generateText).toHaveBeenCalledTimes(1)
    expect(queue.getStats().duplicate).toBe(1)
  })

  it('falls back to OpenRouter after a Groq failure without involving Gemini', async () => {
    const ai = { generateText: vi.fn()
      .mockResolvedValueOnce({ ok: false, reason: 'provider_unavailable' })
      .mockResolvedValueOnce({ ok: true, provider: 'openrouter', model: 'openrouter/free', text: 'ignored by this test' }) }
    const generate = createCommentaryGenerator({ ai, env: { OPENROUTER_API_KEY: 'configured' } })
    const result = await generate({ prompt: 'batch' })
    expect(result).toMatchObject({ ok: true, provider: 'openrouter' })
    expect(ai.generateText.mock.calls.map(([request]) => request.provider)).toEqual(['groq', 'openrouter'])
    expect(ai.generateText.mock.calls[1][0].model).toBe('openrouter/free')
  })

  it('uses a deterministic fallback on bounded queue overflow', async () => {
    let resolveAi
    const ai = { generateText: vi.fn(() => new Promise((resolve) => { resolveAi = resolve })) }
    const events = []
    const queue = createCommentaryQueue({ ai, publish: (event) => events.push(event), env: {}, config: { batchSize: 1, flushMs: 0, concurrency: 1, capacity: 1 } })
    queue.enqueue(ball(1))
    queue.enqueue(ball(2, { batRuns: 2 }))
    expect(events[0]).toMatchObject({ seq: 2, source: 'fallback', fallbackReason: 'queue_overflow' })
    const flushing = queue.flush()
    await Promise.resolve()
    resolveAi({ ok: true, provider: 'groq', model: 'openai/gpt-oss-20b', text: JSON.stringify({ commentaries: [{ seq: 1, text: 'A single.' }] }) })
    await flushing
    expect(events.map(({ seq }) => seq)).toContain(1)
    expect(queue.getStats()).toMatchObject({ overflow: 1, queued: 0, inFlight: 0 })
  })

  it('keeps extras and wickets in deterministic fallback without inventing a dismissal', () => {
    const result = deterministicCommentary(ball(7, {
      batRuns: 2, extras: 1, extraType: 'no_ball', isLegal: false, isWicket: true,
      totalRuns: 3, totalWickets: 1,
    }), 'provider_unavailable')
    expect(result.text).toContain('no-ball')
    expect(result.text).toContain('adds 2 off the bat')
    expect(result.text).toContain('a wicket falls')
    expect(result.text).not.toMatch(/caught|bowled|run out|stumped/i)
  })

  it('does not await commentary enqueue after broadcasting a committed delivery', async () => {
    const order = []
    let resolveEnqueue
    const pendingEnqueue = new Promise((resolve) => { resolveEnqueue = resolve })
    const result = publishCommittedBall(ball(), () => { order.push('enqueue'); return pendingEnqueue }, () => order.push('broadcast'))
    expect(result).toBeUndefined()
    expect(order).toEqual(['broadcast'])
    await Promise.resolve()
    expect(order).toEqual(['broadcast', 'enqueue'])
    resolveEnqueue()
  })
})

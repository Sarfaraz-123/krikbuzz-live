import { aiCoordinator } from './aiCoordinator.js'
import { publishCommentary } from './commentaryBus.js'

const DEFAULTS = Object.freeze({ batchSize: 3, flushMs: 1_000, concurrency: 1, capacity: 100 })
const MAXIMUMS = Object.freeze({ batchSize: 20, flushMs: 30_000, concurrency: 8, capacity: 5_000 })

function boundedInt(value, fallback, max) {
  const parsed = Number.parseInt(value, 10)
  return Number.isSafeInteger(parsed) && parsed >= 0 ? Math.min(parsed, max) : fallback
}

export function readCommentaryQueueConfig(env = process.env) {
  return {
    batchSize: Math.max(1, boundedInt(env.AI_COMMENTARY_BATCH_SIZE, DEFAULTS.batchSize, MAXIMUMS.batchSize)),
    flushMs: boundedInt(env.AI_COMMENTARY_FLUSH_MS, DEFAULTS.flushMs, MAXIMUMS.flushMs),
    concurrency: Math.max(1, boundedInt(env.AI_COMMENTARY_CONCURRENCY, DEFAULTS.concurrency, MAXIMUMS.concurrency)),
    capacity: Math.max(1, boundedInt(env.AI_COMMENTARY_QUEUE_CAPACITY, DEFAULTS.capacity, MAXIMUMS.capacity)),
  }
}

export function createCommentaryGenerator({ ai = aiCoordinator, env = process.env } = {}) {
  return async function generateCommentaryBatch(request) {
    let primary
    try {
      primary = await ai.generateText({
        ...request,
        provider: 'groq',
        model: env.AI_COMMENTARY_GROQ_MODEL || 'openai/gpt-oss-20b',
        priority: 'normal',
      })
    } catch {
      primary = { ok: false, reason: 'provider_error' }
    }
    if (primary?.ok || !env.OPENROUTER_API_KEY) return primary

    try {
      const fallback = await ai.generateText({
        ...request,
        provider: 'openrouter',
        model: env.AI_COMMENTARY_OPENROUTER_MODEL || 'openrouter/free',
        priority: 'normal',
      })
      if (fallback?.ok) return fallback
      return { ok: false, reason: `groq_${primary.reason ?? 'failed'}_openrouter_${fallback?.reason ?? 'failed'}` }
    } catch {
      return { ok: false, reason: `groq_${primary.reason ?? 'failed'}_openrouter_provider_error` }
    }
  }
}

function normalizeDelivery(event) {
  const integerFields = ['seq', 'cycle', 'innings', 'over', 'ball', 'batRuns', 'extras', 'totalRuns', 'totalWickets', 'legalBalls']
  if (event?.type !== 'ball' || typeof event.matchId !== 'string' || !event.matchId.trim()) return null
  if (!integerFields.every((field) => Number.isSafeInteger(event[field]) && event[field] >= 0)) return null
  if (event.seq < 1 || event.cycle < 1 || event.innings < 1 || event.over < 1 || event.ball < 1) return null
  if (typeof event.batsman?.name !== 'string' || typeof event.bowler?.name !== 'string') return null
  if (typeof event.isWicket !== 'boolean' || typeof event.isLegal !== 'boolean') return null
  return {
    type: 'ball',
    matchId: event.matchId,
    seq: event.seq,
    cycle: event.cycle,
    innings: event.innings,
    over: event.over,
    ball: event.ball,
    batsman: event.batsman.name,
    bowler: event.bowler.name,
    batRuns: event.batRuns,
    extras: event.extras,
    extraType: event.extraType ?? null,
    isLegal: event.isLegal,
    isWicket: event.isWicket,
    totalRuns: event.totalRuns,
    totalWickets: event.totalWickets,
    legalBalls: event.legalBalls,
  }
}

function nameAppears(words, name) {
  const nameWords = name.toLowerCase().match(/[a-z]+(?:-[a-z]+)?/g) ?? []
  if (nameWords.length === 0) return false
  return words.some((_, index) => nameWords.every((word, offset) => words[index + offset] === word))
}

function outcomeTokens(delivery) {
  const tokens = new Set([
    'a', 'an', 'the', 'and', 'adds', 'concedes', 'is', 'from', 'of', 'for', 'this', 'delivery',
    'extra', 'extras', 'run', 'runs', 'batter', 'bowler', 'bowls', 'delivers', 'scores', 'takes',
    'to', 'off', 'faces', 'falls', 'worth', 'gets', 'finds',
  ])
  for (const name of [delivery.batsman, delivery.bowler]) {
    for (const word of name.toLowerCase().match(/[a-z]+/g) ?? []) tokens.add(word)
  }
  const words = ['zero', 'one', 'two', 'three', 'four', 'five', 'six']
  if (delivery.batRuns <= 6) tokens.add(words[delivery.batRuns])
  if (delivery.extras <= 6) tokens.add(words[delivery.extras])

  if (delivery.extraType === 'wide') tokens.add('wide')
  else if (delivery.extraType === 'no_ball') {
    tokens.add('no-ball')
    tokens.add('no')
    tokens.add('ball')
  } else if (delivery.extraType) {
    const safeType = String(delivery.extraType).toLowerCase().replaceAll('_', '-')
    if (/^[a-z-]{1,24}$/.test(safeType)) {
      tokens.add(safeType)
      for (const part of safeType.split('-')) tokens.add(part)
    }
  }

  if (delivery.batRuns === 0) {
    tokens.add('dot')
    if (!delivery.extras && !delivery.isWicket) tokens.add('ball')
  } else if (delivery.batRuns === 1) {
    tokens.add('single')
  } else if (delivery.batRuns === 2) {
    tokens.add('double')
  } else if (delivery.batRuns === 3) {
    tokens.add('triple')
  } else if (delivery.batRuns === 4) {
    tokens.add('boundary')
  } else if (delivery.batRuns === 6) {
    tokens.add('maximum')
  }
  if (delivery.isWicket) {
    tokens.add('wicket')
    tokens.add('out')
  }
  return tokens
}

function isGroundedCommentary(text, delivery) {
  if (typeof text !== 'string') return false
  const line = text.trim()
  if (!line || line.length > 180 || /[\r\n\d]/.test(line) || /\b(?:single|one)\s+runs\b/i.test(line)) return false
  const words = line.toLowerCase().match(/[a-z]+(?:-[a-z]+)?/g) ?? []
  if (words.length === 0 || words.some((word) => !outcomeTokens(delivery).has(word))) return false
  if (!nameAppears(words, delivery.batsman) || !nameAppears(words, delivery.bowler)) return false
  const runValueWords = new Map([
    ['zero', 0], ['dot', 0], ['one', 1], ['single', 1], ['two', 2], ['double', 2],
    ['three', 3], ['triple', 3], ['four', 4], ['boundary', 4], ['five', 5],
    ['six', 6], ['maximum', 6],
  ])
  for (let index = 0; index < words.length; index += 1) {
    const value = runValueWords.get(words[index])
    if (value === undefined) continue
    const describesExtras = ['extra', 'extras'].includes(words[index + 1])
    if (describesExtras ? value !== delivery.extras : value !== delivery.batRuns) return false
  }
  if (delivery.extraType === 'wide' && !words.includes('wide')) return false
  if (delivery.extraType === 'no_ball' && !words.some((word) => word === 'no-ball' || word === 'no')) return false
  if (delivery.extras > 0) {
    const extraCount = words.some((word, index) => {
      const value = runValueWords.get(word)
      const next = words[index + 1]
      const isExtraAmount = next === 'extra' || next === 'extras'
      return isExtraAmount && value === delivery.extras
    })
    if (!extraCount) return false
  }
  if (delivery.isWicket && !words.some((word) => word === 'wicket' || word === 'out')) return false
  if (delivery.batRuns === 0 && delivery.extras === 0 && !delivery.isWicket && !words.includes('dot')) return false
  if (delivery.batRuns > 0) {
    const runWords = {
      1: ['one', 'single'],
      2: ['two', 'double'],
      3: ['three', 'triple'],
      4: ['four', 'boundary'],
      5: ['five'],
      6: ['six', 'maximum'],
    }[delivery.batRuns] ?? []
    if (!runWords.some((word) => words.includes(word))) return false
  }
  return true
}

export function deterministicCommentary(delivery, fallbackReason) {
  let outcome
  if (delivery.extraType === 'wide') outcome = `${delivery.bowler} concedes a wide`
  else if (delivery.extraType === 'no_ball') outcome = `${delivery.bowler} concedes a no-ball`
  else if (delivery.extraType && delivery.extras > 0) outcome = `${delivery.bowler} concedes ${delivery.extras} ${delivery.extraType.replaceAll('_', '-')}${delivery.extras === 1 ? '' : 's'}`
  else if (delivery.batRuns === 0) outcome = `Dot ball for ${delivery.batsman}`
  else if (delivery.batRuns === 4) outcome = `Four for ${delivery.batsman}`
  else if (delivery.batRuns === 6) outcome = `Six for ${delivery.batsman}`
  else outcome = `${delivery.batsman} scores ${delivery.batRuns} ${delivery.batRuns === 1 ? 'run' : 'runs'}`

  if (delivery.extraType && delivery.batRuns > 0) {
    outcome += `; ${delivery.batsman} adds ${delivery.batRuns} off the bat`
  }
  if (delivery.extras > 1) outcome += `; ${delivery.extras} extras`
  if (delivery.isWicket) outcome += '; a wicket falls'
  return {
    type: 'commentary',
    matchId: delivery.matchId,
    seq: delivery.seq,
    cycle: delivery.cycle,
    innings: delivery.innings,
    over: delivery.over,
    ball: delivery.ball,
    text: `${outcome}. Score ${delivery.totalRuns}/${delivery.totalWickets}.`,
    source: 'fallback',
    fallbackReason,
    createdAt: new Date().toISOString(),
  }
}

function commentaryPrompt(deliveries) {
  return [
    'Write one natural, concise, plain-text cricket commentary sentence for each delivery in this JSON input.',
    'Use full player names. For a legal scoreless non-wicket delivery use "[batter] faces a dot ball from [bowler]." For runs use "[batter] scores two runs off [bowler]." Substitute the exact recorded run count in words.',
    'Use the recorded batter and bowler names, then describe the exact bat runs and, when present, the exact extras and extra type. Mention a wicket only when isWicket is true; never guess how the batter was dismissed.',
    'Use correct cricket phrasing and singular/plural grammar. Avoid bare labels such as "Four runs" and incorrect phrases such as "Single runs"; name the batter and bowler in every line.',
    'Use only supplied fields. Never invent aggregate scores, teams, shot types or directions, fielding positions, fielders, bowling speed, match context, dismissal details, or any other absent fact.',
    'Do not include digits or aggregate scores. For extras, state the exact extras count and recorded type. For a wicket, say only that a wicket falls unless the supplied data supports more.',
    'Return exactly one JSON object: {"commentaries":[{"seq":integer,"text":"one line"}]}. Include each supplied seq exactly once, unchanged, with no additional fields or prose.',
    `Deliveries: ${JSON.stringify(deliveries)}`,
  ].join('\n')
}

function parseCommentaries(text, deliveries) {
  let parsed
  try { parsed = JSON.parse(text) } catch { return deliveries.map((delivery) => deterministicCommentary(delivery, 'malformed_response')) }
  if (!Array.isArray(parsed?.commentaries)) return deliveries.map((delivery) => deterministicCommentary(delivery, 'malformed_response'))

  const expected = new Map(deliveries.map((delivery) => [delivery.seq, delivery]))
  const mapped = new Map()
  for (const item of parsed.commentaries) {
    if (!Number.isSafeInteger(item?.seq) || !expected.has(item.seq) || mapped.has(item.seq)) {
      return deliveries.map((delivery) => deterministicCommentary(delivery, 'sequence_mismatch'))
    }
    mapped.set(item.seq, item.text)
  }

  return deliveries.map((delivery) => {
    if (!mapped.has(delivery.seq)) return deterministicCommentary(delivery, 'missing_result')
    const text = mapped.get(delivery.seq)
    if (!isGroundedCommentary(text, delivery)) return deterministicCommentary(delivery, 'ungrounded_or_malformed')
    return {
      type: 'commentary',
      matchId: delivery.matchId,
      seq: delivery.seq,
      cycle: delivery.cycle,
      innings: delivery.innings,
      over: delivery.over,
      ball: delivery.ball,
      text: text.trim(),
      source: 'ai',
      fallbackReason: null,
      createdAt: new Date().toISOString(),
    }
  })
}

export function createCommentaryQueue({
  ai = aiCoordinator,
  publish = publishCommentary,
  env = process.env,
  config = readCommentaryQueueConfig(env),
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  scheduleMicrotask = queueMicrotask,
} = {}) {
  const pending = []
  const generate = createCommentaryGenerator({ ai, env })
  const active = new Set()
  const lastSeqByMatch = new Map()
  const queuedKeys = new Set()
  const stats = { enqueued: 0, generated: 0, fallback: 0, overflow: 0, duplicate: 0, sequenceGaps: 0, malformedInput: 0 }
  let timer = null
  let flushRequested = false
  let pumpScheduled = false
  let activeDeliveries = 0

  function safePublish(result) {
    try { publish(result) } catch { /* Commentary consumers are isolated from the queue. */ }
    if (result.source === 'ai') stats.generated += 1
    else stats.fallback += 1
  }

  function enqueueFallback(delivery, reason) {
    safePublish(deterministicCommentary(delivery, reason))
  }

  function clearFlushTimer() {
    if (timer !== null) {
      clearTimer(timer)
      timer = null
    }
  }

  function scheduleFlush() {
    if (config.flushMs === 0) {
      flushRequested = true
      schedulePump()
      return
    }
    if (timer !== null) return
    timer = setTimer(() => {
      timer = null
      flushRequested = true
      pump()
    }, config.flushMs)
    timer?.unref?.()
  }

  function schedulePump() {
    if (pumpScheduled) return
    pumpScheduled = true
    scheduleMicrotask(() => {
      pumpScheduled = false
      pump()
    })
  }

  async function generateBatch(batch) {
    const deliveries = batch.map(({ delivery }) => delivery)
    let generated
    try {
      generated = await generate({
        system: 'You are a cricket commentator. Ground every line strictly in the supplied stored delivery fields.',
        prompt: commentaryPrompt(deliveries),
        maxTokens: Math.min(2_048, Math.max(512, deliveries.length * 160)),
        reasoningEffort: 'low',
        temperature: 0.15,
      })
    } catch {
      generated = { ok: false, reason: 'provider_error' }
    }
    const results = generated?.ok
      ? parseCommentaries(generated.text, deliveries)
      : deliveries.map((delivery) => deterministicCommentary(delivery, generated?.reason ?? 'provider_error'))
    results.forEach(safePublish)
  }

  function pump() {
    while (active.size < config.concurrency && pending.length > 0 && (flushRequested || pending.length >= config.batchSize)) {
      const batch = pending.splice(0, Math.min(config.batchSize, pending.length))
      activeDeliveries += batch.length
      const task = generateBatch(batch).catch(() => batch.forEach(({ delivery }) => enqueueFallback(delivery, 'provider_error'))).finally(() => {
        for (const { delivery } of batch) queuedKeys.delete(`${delivery.matchId}:${delivery.seq}`)
        active.delete(task)
        activeDeliveries -= batch.length
        if (pending.length === 0) {
          flushRequested = false
          clearFlushTimer()
        }
        if (pending.length > 0) schedulePump()
      })
      active.add(task)
    }
    if (pending.length === 0 && active.size === 0) {
      flushRequested = false
      clearFlushTimer()
    }
  }

  function enqueue(event, { recovery = false } = {}) {
    const delivery = normalizeDelivery(event)
    if (!delivery) {
      stats.malformedInput += 1
      return false
    }
    const key = `${delivery.matchId}:${delivery.seq}`
    if (queuedKeys.has(key)) {
      stats.duplicate += 1
      return false
    }
    const previousSeq = lastSeqByMatch.get(delivery.matchId)
    if (!recovery && previousSeq !== undefined && delivery.seq <= previousSeq) {
      stats.duplicate += 1
      return false
    }
    if (!recovery) lastSeqByMatch.set(delivery.matchId, delivery.seq)
    stats.enqueued += 1
    if (recovery) {
      // Restart recovery is intentionally quota-free. The stored delivery is
      // authoritative, so publish a labelled fallback rather than spending
      // shared free-provider quota on old commentary backlog.
      queuedKeys.add(key)
      enqueueFallback(delivery, 'restart_recovery')
      scheduleMicrotask(() => queuedKeys.delete(key))
      return true
    }
    if (!recovery && previousSeq !== undefined && delivery.seq !== previousSeq + 1) {
      stats.sequenceGaps += 1
      enqueueFallback(delivery, 'source_sequence_gap')
      return true
    }
    if (pending.length + activeDeliveries >= config.capacity) {
      stats.overflow += 1
      enqueueFallback(delivery, 'queue_overflow')
      return true
    }
    queuedKeys.add(key)
    pending.push({ delivery })
    scheduleFlush()
    if (pending.length >= config.batchSize) schedulePump()
    return true
  }

  async function flush() {
    clearFlushTimer()
    flushRequested = true
    pump()
    while (pending.length > 0 || active.size > 0) {
      if (active.size > 0) await Promise.all(active)
      else pump()
    }
    flushRequested = false
    return getStats()
  }

  function getStats() {
    return { ...stats, queued: pending.length, activeBatches: active.size, inFlight: activeDeliveries, capacity: config.capacity }
  }

  return { enqueue, enqueueRecovered: (event) => enqueue(event, { recovery: true }), flush, getStats }
}

export const commentaryQueue = createCommentaryQueue()
export function enqueueDeliveryCommentary(event) {
  return commentaryQueue.enqueue(event)
}

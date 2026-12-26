// Explicit opt-in. This runs the real simulator, appends 30 demo deliveries
// and uses the configured free providers. No provider text goes to the logs.
import 'dotenv/config'
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { isDeepStrictEqual } from 'node:util'
import { setTimeout as wait } from 'node:timers/promises'
import WebSocket from 'ws'
import { startServer } from '../src/server.js'
import { getPrismaClient, disconnectPrisma } from '../src/db/client.js'
import { flushDiagnosticLog } from '../src/diagnostics.js'
import { startSimulator, stopSimulator } from '../src/simulator/runner.js'
import { aiCoordinator } from '../src/services/aiCoordinator.js'
import { aiService } from '../src/services/aiService.js'
import { serializeBallEvent } from '../src/services/ballEvent.js'
import { subscribeToBalls } from '../src/services/ballBus.js'
import { subscribeToCommentary } from '../src/services/commentaryBus.js'
import { commentaryPersistence } from '../src/services/commentaryPersistence.js'
import { inningsSummaryService } from '../src/services/inningsSummary.js'
import {
  createCommentaryQueue, deterministicCommentary, isGroundedCommentary, parseCommentaries, readCommentaryQueueConfig,
} from '../src/services/commentaryQueue.js'

const target = 30
const matchId = 'demo'
const now = () => process.hrtime.bigint()
const ms = (a, b) => Number(BigInt(b) - BigInt(a)) / 1e6
const round = (v) => Number(v.toFixed(2))
const details = new Map()
const calls = []
const candidates = new Map()
const errors = new Set()
const received = []
const config = readCommentaryQueueConfig()
let since, socket, server, app, phase = 'configuration'

function stats(samples, limit) {
  const sorted = samples.filter(Number.isFinite).sort((a, b) => a - b)
  const n = sorted.length
  if (!n) return { n }
  return {
    n, min: round(sorted[0]), avg: round(sorted.reduce((s, v) => s + v, 0) / n),
    p95: round(sorted[Math.ceil(n * 0.95) - 1]), max: round(sorted.at(-1)),
    ...(limit ? { violations: sorted.filter((v) => v > limit).length } : {}),
  }
}

function tally(values) {
  const totals = {}
  for (const value of values) totals[value] = (totals[value] ?? 0) + 1
  return totals
}

// Observe the existing coordinator. Re-parse the actual returned lines for
// attribution, keeping the raw response in memory only until parsing finishes.
const ai = {
  async generateText(request) {
    const facts = JSON.parse(request.prompt.split('Deliveries: ').at(-1))
    const call = { provider: request.provider, start: now(), size: facts.length }
    calls.push(call)
    const result = await aiCoordinator.generateText(request)
    call.end = now()
    call.outcome = result.ok ? 'response' : result.reason
    if (result.ok) {
      const parsed = parseCommentaries(result.text, facts)
      call.rejections = parsed.filter((r) => r.source !== 'ai').map((r) => r.fallbackReason)
      for (const item of parsed) {
        if (item.source === 'ai') candidates.set(item.seq, { provider: result.provider, text: item.text })
      }
    }
    return result
  },
}
const queue = createCommentaryQueue({ ai })

async function until(check, seconds) {
  const deadline = Date.now() + seconds * 1000
  while (!check()) {
    if (Date.now() >= deadline || errors.has('socket_closed')) throw new Error('Observation incomplete')
    await wait(25)
  }
}

async function start(id) {
  phase = 'subscribe'
  const match = await getPrismaClient().match.findUniqueOrThrow({ where: { id }, select: { lastSeq: true } })
  since = match.lastSeq
  for (let i = 1; i <= target; i++) details.set(since + i, {})
  const port = server.address().port
  let synced = false
  socket = new WebSocket('ws://127.0.0.1:' + port + '/ws?matchId=demo&since=' + since + '&commentarySince=' + since)
  socket.on('error', () => errors.add('socket_closed'))
  socket.on('close', () => errors.add('socket_closed'))
  socket.on('message', (raw) => {
    const time = now()
    const frame = JSON.parse(raw)
    if (frame.type === 'sync_complete') synced = frame.lastSeq === since
    if (frame.type === 'error') errors.add('socket_error')
    if (!['ball', 'commentary_update'].includes(frame.type)) return
    const detail = details.get(frame.seq)
    if (!detail) return
    if (detail[frame.type]) errors.add('duplicate_' + frame.type)
    detail[frame.type] = { time, frame }
    if (frame.type === 'ball') received.push(frame.seq)
  })
  await until(() => synced, 20)
  phase = 'scoring'
  return startSimulator(id, { enqueueCommentary: queue.enqueue })
}

function checkRow(row) {
  const detail = details.get(row.seq)
  const expected = serializeBallEvent(row)
  if (!isDeepStrictEqual(expected, detail.ball?.frame)) errors.add('score_mismatch')
  if (row.commentarySource == null) return 'pending'
  const frame = detail.commentary_update?.frame
  if (!frame || !['matchId', 'seq', 'cycle', 'innings', 'over', 'ball'].every((k) => frame[k] === expected[k]) ||
      frame.commentary.text !== row.commentary || frame.commentary.source !== row.commentarySource ||
      frame.commentary.fallbackReason !== row.commentaryFallbackReason ||
      frame.commentary.generatedAt !== row.commentaryGeneratedAt?.toISOString()) errors.add('commentary_mismatch')
  const delivery = { ...expected, batsman: expected.batsman.name, bowler: expected.bowler.name }
  const fallback = deterministicCommentary(delivery, row.commentaryFallbackReason)
  if (row.commentarySource === 'fallback') {
    if (!row.commentaryFallbackReason || row.commentary !== fallback.text) errors.add('invalid_fallback')
    return 'fallback'
  }
  const proof = candidates.get(row.seq)
  if (!proof || proof.text !== row.commentary || row.commentaryFallbackReason !== null || row.commentary === fallback.text ||
      !isGroundedCommentary(row.commentary, delivery)) {
    errors.add('unverified_ai')
    return 'unverified'
  }
  return proof.provider
}

async function report() {
  const rows = await getPrismaClient().ball.findMany({
    where: { matchId, seq: { gt: since, lte: since + target } }, orderBy: { seq: 'asc' },
    include: { innings: { select: { number: true } }, striker: true, nonStriker: true, bowler: true },
  })
  if (rows.length !== target || received.length !== target || received.some((s, i) => s !== since + 1 + i)) errors.add('sequence')
  const sources = tally(rows.map(checkRow))
  const genuine = (sources.groq || 0) + (sources.openrouter || 0)
  await flushDiagnosticLog()
  const records = (await readFile(process.env.DIAGNOSTICS_LOG_FILE, 'utf8')).trim().split('\n').map(JSON.parse)
  const retries = records.filter((e) => e.event === 'simulator.retry_scheduled').length
  for (const e of records) {
    const d = details.get(e.seq)
    if (!d) continue
    if (e.event === 'simulator.commit_acknowledged') Object.assign(d, { generated: e.generatedAtNs, commit: e.commitAcknowledgedAtNs })
    if (e.event === 'websocket.broadcast') d.sent = e.broadcastCompletedAtNs
  }
  const events = [...details.values()]
  const intervals = [], pauses = []
  for (const [i, d] of events.entries()) {
    if (!d.commit || !d.sent || !d.ball || !d.commentary_update || !d.ready) errors.add('incomplete_timing')
    if (d.ready && d.sent && d.ready < BigInt(d.sent)) errors.add('commentary_before_score')
    if (i && d.commit && events[i - 1].commit) {
      const gap = ms(events[i - 1].commit, d.commit)
      if (rows[i]?.cycle !== rows[i - 1]?.cycle) pauses.push(round(gap))
      else intervals.push(gap)
    }
  }
  const timings = (from, to, limit) => stats(events.map((d) => {
    const a = d[from]?.time ?? d[from], b = d[to]?.time ?? d[to]
    return a && b ? ms(a, b) : NaN
  }), limit)
  const providers = {}
  for (const [provider, usage] of Object.entries(aiService.getUsageSnapshot())) {
    const attempts = calls.filter((c) => c.provider === provider)
    providers[provider] = {
      httpRequestsIncludingSummaries: usage.requests, rateLimited: usage.rateLimited,
      commentaryCalls: tally(attempts.map((c) => c.outcome)), batchSizes: attempts.map((c) => c.size),
      validationFailures: tally(attempts.flatMap((c) => c.rejections ?? [])),
      verifiedLines: sources[provider] || 0,
    }
  }
  console.log(JSON.stringify({
    since, lastSeq: rows.at(-1)?.seq, deliveries: rows.length, receipts: received.length, genuine,
    percent: round(genuine * 100 / rows.length), fallback: sources.fallback || 0, pending: sources.pending || 0,
    unverified: sources.unverified || 0, providers, retries,
    scoresWhileAwaitingAI: events.filter((d) => calls.some((c) => c.start < d.sent && d.sent < c.end)).length,
    activeIntervalsMs: stats(intervals, 3000), cyclePausesMs: pauses,
    generationToCommitMs: timings('generated', 'commit'), commitToBroadcastMs: timings('commit', 'sent'),
    generationToBroadcastMs: timings('generated', 'sent', 1000), commitToReceiptMs: timings('commit', 'ball'),
    generationToReceiptMs: timings('generated', 'ball', 1000),
    commitToCommentaryGeneratedMs: timings('commit', 'ready'),
    commitToCommentaryReceiptMs: timings('commit', 'commentary_update'),
    checksFailed: [...errors],
  }, null, 2))
  if (errors.size || sources.pending || retries) process.exitCode = 1
}

async function run() {
  if (!process.argv.includes('--live') || !process.env.GROQ_API_KEY || !process.env.OPENROUTER_API_KEY ||
      config.batchSize < 4 || config.flushMs < 6000 || config.concurrency !== 1 ||
      Number(process.env.DELIVERY_INTERVAL_MS || 2000) !== 2000 || Number(process.env.MATCH_INTERVAL_MS || 10000) !== 10000) {
    throw new Error('Check live opt-in, keys, batching and pacing')
  }
  process.env.DIAGNOSTICS_ENABLED = 'true'
  process.env.DIAGNOSTICS_LOG_FILE = 'logs/commentary-live-' + Date.now() + '.jsonl'
  const offBall = subscribeToBalls((event) => {
    if (event.matchId === matchId && event.seq === since + target) void stopSimulator(matchId)
  })
  const offCommentary = subscribeToCommentary((event) => {
    const detail = details.get(event.seq)
    if (detail) detail.ready = now()
  })
  try {
    phase = 'startup'
    app = await startServer({
      host: '127.0.0.1', port: 0, installSignalHandlers: false,
      httpServerFactory: (handler) => { server = createServer(handler); return server },
      simulatorStarter: start,
    })
    await until(() => received.length >= target, 180)
    await stopSimulator(matchId)
    phase = 'drain'
    // Let the last partial batch use its real timer, without a forced flush.
    await until(() => queue.getStats().generated + queue.getStats().fallback >= target, 120)
    await commentaryPersistence.waitForIdle()
    await inningsSummaryService.waitForIdle()
    for (let i = 0; i < 80 && [...details.values()].some((d) => !d.commentary_update); i++) await wait(25)
    phase = 'verification'
    await report()
  } finally {
    offBall()
    offCommentary()
    await stopSimulator(matchId)
    await queue.flush()
    socket?.close()
    await app?.shutdown()
    await disconnectPrisma()
  }
}

run().catch((error) => {
  console.error('Live commentary check failed during', phase, error.name, error.code === 'SIMULATOR_LOCK_UNAVAILABLE' ? 'simulator already running' : '')
  process.exitCode = 1
})
